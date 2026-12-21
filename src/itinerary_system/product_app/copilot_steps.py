"""A record of every model request one chat operation sent.

One traveler message can need several model requests: read the request, then write the edit.
When a later request fails, the earlier ones are already paid for and answered. This journal
registers each request before it is sent and keeps the validated result of each finished one,
so that:

- a retry of the same operation reuses a finished step instead of sending it again;
- a request whose result is unknown (a timeout, a cancelled wait, a process that died) is
  never sent again on its own. Only a retry the traveler confirmed creates a new attempt;
- the record is written before the request leaves, in storage of its own, so a rolled-back
  workspace transaction or a restart cannot erase it.

A step is identified by a fingerprint of the complete request (model, instructions, input,
output schema, tools). The input carries the trip, the draft, the history and the preferences
the model sees, so a change in any of them is a different step. The journal stores that
fingerprint and the parsed result. It never stores the traveler's message or the prompt.

An application cannot make a provider execute a request exactly once. This record only decides
what the application sends.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import threading
import time
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

from .persistence import LocalStateLayout, run_blocking_to_completion

SCHEMA_VERSION = "copilot-steps-v1"
# A finished operation is kept this long, so a reply lost after the model answered can be
# rebuilt without another request. Older records are removed when a new operation starts.
RETENTION_SECONDS = 24 * 3600
MAX_STEPS = 40
MAX_ATTEMPTS = 8
MAX_MESSAGES = 32
MAX_RESULT_BYTES = 200_000
MAX_RECORD_BYTES = 1_000_000
MAX_OPERATIONS = 400
MAX_TOTAL_BYTES = 16_000_000

_LOG = logging.getLogger(__name__)


class StepOutcomeUnknown(BaseException):
    """An earlier attempt of this request has no known result, and no retry was confirmed.

    Not an ``Exception``: the call sites that turn a provider failure into a fallback answer
    must not swallow it and carry on as if the step had simply returned nothing.
    """


class StepRecordUnavailable(BaseException):
    """The request could not be registered, so it was not sent.

    Not an ``Exception`` for the same reason: a call site must not report it as a provider
    failure, whose outcome would count as unknown.
    """


def request_fingerprint(request: dict[str, Any]) -> str:
    """Identity of one model request. The transport deadline is not part of the request."""
    schema = request.get("text_format")
    described = {key: value for key, value in request.items() if key not in {"text_format", "timeout"}}
    if schema is not None:
        try:
            shape = schema.model_json_schema()
        except Exception:  # Not a pydantic model: its name is the best identity there is.
            shape = None
        described["text_format"] = [getattr(schema, "__name__", str(schema)), shape]
    encoded = json.dumps(described, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _digest(*parts: str, length: int) -> str:
    return hashlib.sha256("\0".join(parts).encode("utf-8")).hexdigest()[:length]


@dataclass(frozen=True)
class StepScope:
    """Where an operation belongs. Both parts are hashes; neither names a user or a session."""

    group: str  # Everything one "delete all conversations" removes.
    conversation: str  # One conversation of one session. A deleted conversation has a new id.

    @classmethod
    def of(cls, namespace: str, group: str, session_id: str, conversation_id: str) -> StepScope:
        return cls(
            _digest(namespace, group, length=16),
            _digest(namespace, session_id, conversation_id, length=24),
        )


def _stored_result(request: dict[str, Any], response: Any) -> dict[str, Any] | None:
    """What a later run needs in place of this response, or None when it cannot stand in."""
    schema = request.get("text_format")
    parsed = getattr(response, "output_parsed", None)
    status = getattr(response, "status", None)
    if schema is None or type(parsed) is not schema or status not in {None, "completed"}:
        return None
    searches = []
    for item in getattr(response, "output", ()) or ():
        if getattr(item, "type", None) != "web_search_call":
            continue
        sources = getattr(getattr(item, "action", None), "sources", None) or ()
        urls = [url for source in sources if isinstance(url := getattr(source, "url", None), str)]
        searches.append({"status": getattr(item, "status", None), "urls": urls})
    try:
        result = {"parsed": parsed.model_dump(mode="json"), "searches": searches}
        size = len(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    except Exception:
        return None
    return result if size <= MAX_RESULT_BYTES else None


def _restored_response(request: dict[str, Any], result: Any) -> Any | None:
    try:
        parsed = request["text_format"].model_validate(result["parsed"])
        output = [
            SimpleNamespace(
                type="web_search_call",
                status=search["status"],
                action=SimpleNamespace(sources=[SimpleNamespace(url=url) for url in search["urls"]]),
            )
            for search in result["searches"]
        ]
    except Exception:
        return None
    # No usage: nothing was sent, so nothing is charged for a restored step.
    return SimpleNamespace(output_parsed=parsed, output=output, status="completed", usage=None)


class StepJournal:
    """Files under ``root``, one per operation. ``transaction`` commits them (hosted storage)."""

    def __init__(
        self,
        root: Path,
        *,
        transaction: Callable[[], Any] = nullcontext,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.root = Path(root)
        self._transaction = transaction
        self._clock = clock
        self._lock = threading.Lock()
        self._live: set[str] = set()

    # -- storage ---------------------------------------------------------------------------

    def _path(self, scope: StepScope, message_id: str) -> Path:
        name = _digest(scope.conversation, message_id, length=24)
        return self.root / f"operation_{scope.group}_{scope.conversation}_{name}.json"

    def _read(self, path: Path) -> dict[str, Any] | None:
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if not isinstance(record, dict) or record.get("schema_version") != SCHEMA_VERSION:
            raise ValueError("copilot_step_record_invalid")
        return record

    def _write(self, path: Path, record: dict[str, Any]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        record["updated_at"] = self._clock()
        LocalStateLayout._atomic_json_write(path, record)

    def _operation(self, scope: StepScope, message_id: str) -> tuple[Path, dict[str, Any] | None]:
        """The operation a message belongs to: its own, or the one it retries."""
        path = self._path(scope, message_id)
        record = self._read(path)
        if record is not None and "retries" in record:
            path = self._path(scope, record["retries"])
            record = self._read(path)
        return path, record

    def _remove_old(self) -> None:
        if not self.root.is_dir():
            return
        now = self._clock()
        kept: list[tuple[float, int, Path]] = []
        for path in self.root.glob("operation_*.json"):
            try:
                updated = float(self._read(path)["updated_at"])
                size = path.stat().st_size
            except (OSError, ValueError, TypeError, KeyError):
                updated = None  # Unreadable: it can no longer protect or restore anything.
            if updated is None or now - updated >= RETENTION_SECONDS:
                path.unlink(missing_ok=True)
            else:
                kept.append((updated, size, path))
        kept.sort(reverse=True)  # Newest first: the oldest go when there are too many.
        total = 0
        for index, (_updated, size, path) in enumerate(kept):
            total += size
            if index >= MAX_OPERATIONS or total > MAX_TOTAL_BYTES:
                path.unlink(missing_ok=True)

    def _guarded(self, work: Callable[[], Any]) -> Any:
        """Run ``work`` in one committed transaction.

        A refusal is returned by ``work`` as an exception instance and raised here, after the
        transaction has ended: an exception inside a hosted transaction marks the whole store
        as failed, and a refusal is an ordinary answer.
        """
        try:
            with self._lock, self._transaction():
                outcome = work()
        except Exception as error:
            _LOG.warning("The Copilot step record is unavailable (%s).", type(error).__name__)
            raise StepRecordUnavailable("copilot_step_record_unavailable") from None
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    # -- the record ------------------------------------------------------------------------

    def join(self, scope: StepScope, message_id: str, retries: str | None, generation: int | None) -> tuple[str, bool]:
        """Bind a message to its operation: (the operation's first message id, may it resend).

        A retry names the message it retries and the number of retries confirmed when the
        traveler looked. It may resend an unfinished step only if that number still holds, so
        two confirmations of the same view (a double click, two tabs) create one new attempt.
        """

        def work() -> tuple[str, bool] | BaseException:
            own = self._read(self._path(scope, message_id))
            if own is not None:
                if "retries" in own:
                    return own["retries"], bool(own["granted"])
                return own["root"], False
            if retries is None or retries == message_id:
                return message_id, False
            path, original = self._operation(scope, retries)
            if original is None:
                return message_id, False  # Nothing was sent for it: this is a first attempt.
            if len(original["messages"]) >= MAX_MESSAGES:
                return StepRecordUnavailable("copilot_step_limit_reached")
            granted = original["confirmations"] == generation
            original["confirmations"] += granted
            original["messages"].append(message_id)
            self._write(path, original)
            alias = {"schema_version": SCHEMA_VERSION, "retries": original["root"], "granted": granted}
            self._write(self._path(scope, message_id), alias)
            return original["root"], granted

        return self._guarded(work)

    def claim(
        self, scope: StepScope, root_id: str, message_id: str, run: str, fingerprint: str, name: str, *, resend: bool
    ) -> tuple[str, Any]:
        """Register one request before it is sent: ("reuse", result) or ("send", attempt number)."""

        def work() -> tuple[str, Any] | BaseException:
            path, record = self._operation(scope, root_id)
            if record is None:
                self._remove_old()
                record = {
                    "schema_version": SCHEMA_VERSION,
                    "root": root_id,
                    "messages": [root_id],
                    "confirmations": 0,
                    "created_at": self._clock(),
                    "steps": [],
                }
            step = next((row for row in record["steps"] if row["fingerprint"] == fingerprint), None)
            if step is not None and step.get("result") is not None:
                return "reuse", step["result"]
            if step is None:
                if len(record["steps"]) >= MAX_STEPS:
                    return StepRecordUnavailable("copilot_step_limit_reached")
                step = {"fingerprint": fingerprint, "name": name[:80], "attempts": [], "result": None}
                record["steps"].append(step)
            # The session lock lets one request of a conversation run at a time, so an attempt
            # of another run is never still in flight here: it ended, or its process is gone.
            if any(row["run"] != run for row in step["attempts"]) and not resend:
                return StepOutcomeUnknown(name)
            if len(step["attempts"]) >= MAX_ATTEMPTS:
                return StepRecordUnavailable("copilot_step_limit_reached")
            attempt = len(step["attempts"]) + 1
            step["attempts"].append(
                {"attempt": attempt, "message": message_id, "run": run, "state": "sent", "sent_at": self._clock()}
            )
            self._write(path, record)
            return "send", attempt

        return self._guarded(work)

    def finish(
        self, scope: StepScope, root_id: str, fingerprint: str, attempt: int, *, state: str, result: Any = None
    ) -> None:
        """Record how a sent request ended, and its result when a later run can reuse it."""

        def work() -> None:
            path, record = self._operation(scope, root_id)
            step = next((row for row in (record or {}).get("steps", ()) if row["fingerprint"] == fingerprint), None)
            entry = next((row for row in (step or {}).get("attempts", ()) if row["attempt"] == attempt), None)
            if entry is None:
                return  # The conversation was deleted while the request was out.
            entry["state"] = state
            if state == "completed" and result is not None:
                step["result"] = result
                if len(json.dumps(record, ensure_ascii=False).encode("utf-8")) > MAX_RECORD_BYTES:
                    step["result"] = None
            self._write(path, record)

        self._guarded(work)

    def discard_result(self, scope: StepScope, root_id: str, fingerprint: str) -> None:
        """Drop a stored result that no longer reads as the step's output."""

        def work() -> None:
            path, record = self._operation(scope, root_id)
            for step in (record or {}).get("steps", ()):
                if step["fingerprint"] == fingerprint and step.get("result") is not None:
                    step["result"] = None
                    self._write(path, record)

        self._guarded(work)

    def forget(self, scope: StepScope, *, whole_group: bool = False) -> None:
        """Remove the records of a deleted conversation, or of every conversation of its group."""
        pattern = f"operation_{scope.group}_*.json" if whole_group else f"operation_*_{scope.conversation}_*.json"

        def work() -> None:
            if self.root.is_dir():
                for path in self.root.glob(pattern):
                    path.unlink(missing_ok=True)

        self._guarded(work)

    def status(self, scope: StepScope, message_id: str) -> dict[str, Any] | None:
        """What was sent for a message's operation. Reads only; sends and writes nothing.

        ``messages`` are the operation's first message and every retry of it.
        """
        with self._lock:
            try:
                _path, record = self._operation(scope, message_id)
            except (OSError, ValueError):
                raise StepRecordUnavailable("copilot_step_record_unavailable") from None
            live = set(self._live)
        if record is None:
            return None
        steps = []
        for step in record["steps"]:
            last = step["attempts"][-1] if step["attempts"] else None
            if step.get("result") is not None or any(row["state"] == "completed" for row in step["attempts"]):
                state = "completed"
            elif last is None:
                state = "not_sent"
            elif last["state"] == "failed":
                state = "failed"
            else:
                state = "executing" if last["run"] in live else "unknown"
            steps.append(
                {
                    "name": step["name"],
                    "attempts": len(step["attempts"]),
                    "state": state,
                    "reusable": step.get("result") is not None,
                }
            )
        return {"generation": record["confirmations"], "messages": list(record["messages"]), "steps": steps}

    def running(self, run: str, alive: bool) -> None:
        with self._lock:
            (self._live.add if alive else self._live.discard)(run)


@dataclass
class StepOperation:
    """The operation the current task is working on. Model requests are routed through it."""

    journal: StepJournal
    scope: StepScope
    root: str
    message: str
    resend: bool
    run: str = field(default_factory=lambda: uuid4().hex)
    sent: list[str] = field(default_factory=list)
    reused: list[str] = field(default_factory=list)

    async def request(self, request: dict[str, Any], send: Callable[[], Awaitable[Any]]) -> Any:
        schema = request.get("text_format")
        name = getattr(schema, "__name__", "response")
        fingerprint = request_fingerprint(request)

        def claim() -> Awaitable[tuple[str, Any]]:
            return run_blocking_to_completion(
                self.journal.claim, self.scope, self.root, self.message, self.run, fingerprint, name, resend=self.resend
            )

        action, value = await claim()
        if action == "reuse":
            response = _restored_response(request, value)
            if response is not None:
                self.reused.append(name)
                return response
            # The stored result no longer reads as this step's output. Without it the step is
            # an earlier attempt with no usable result, and the rule for those applies.
            await run_blocking_to_completion(self.journal.discard_result, self.scope, self.root, fingerprint)
            action, value = await claim()
        self.sent.append(name)

        async def finish(state: str, result: Any = None) -> None:
            try:
                await run_blocking_to_completion(
                    self.journal.finish, self.scope, self.root, fingerprint, value, state=state, result=result
                )
            except StepRecordUnavailable:
                # The request's own outcome stands. The step stays "sent" in the record, so a
                # later run treats it as unknown and does not send it again on its own.
                pass

        try:
            response = await send()
        except (asyncio.CancelledError, TimeoutError):
            raise  # The request may have reached the provider: its attempt stays "sent".
        except Exception as error:
            if not any(cls.__name__ == "APITimeoutError" for cls in type(error).__mro__):
                await finish("failed")
            raise
        await finish("completed", _stored_result(request, response))
        return response


_CURRENT: ContextVar[StepOperation | None] = ContextVar("copilot_step_operation", default=None)


def current_operation() -> StepOperation | None:
    return _CURRENT.get()


class running_operation:
    """Route the model requests of the enclosed block through ``operation``."""

    def __init__(self, operation: StepOperation | None) -> None:
        self._operation = operation

    def __enter__(self) -> StepOperation | None:
        self._token = _CURRENT.set(self._operation)
        if self._operation is not None:
            self._operation.journal.running(self._operation.run, True)
        return self._operation

    def __exit__(self, *_error: Any) -> None:
        if self._operation is not None:
            self._operation.journal.running(self._operation.run, False)
        _CURRENT.reset(self._token)
