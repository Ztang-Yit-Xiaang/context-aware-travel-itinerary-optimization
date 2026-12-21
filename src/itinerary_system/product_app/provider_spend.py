"""A rolling weekly cap on paid model spend, kept in the product state root.

The hosted service persists the state root in PostgreSQL, so the ledger survives
restarts. Each model call is checked before it is sent and charged afterwards from
the token usage the provider reports. Each call reserves a conservative amount
while it is in flight, so concurrent calls cannot all pass the same check; the
reservation is released once the actual cost is recorded.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager, nullcontext
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

from .copilot_steps import current_operation
from .persistence import LocalStateLayout, run_to_completion

SCHEMA_VERSION = "openai-spend-v1"
WEEK_SECONDS = 7 * 24 * 3600
# Token rates of the default Copilot model, as used for the recorded live evidence.
INPUT_USD_PER_MILLION = Decimal("0.75")
CACHED_INPUT_USD_PER_MILLION = Decimal("0.075")
OUTPUT_USD_PER_MILLION = Decimal("4.50")
# Held per in-flight call: well above one Copilot call (the recorded live call cost USD 0.0066).
RESERVATION_USD = Decimal("0.10")
# OpenAI web search is billed in addition to reported token usage.
WEB_CALL_USD = Decimal("0.01")


class SpendLimitReached(RuntimeError):
    """The cap for the current window is used up; no new paid call may start."""


def usage_cost(usage: Any) -> Decimal:
    """USD for one response's reported usage (uncached input, cached input, output)."""

    def number(owner: Any, name: str) -> int:
        value = getattr(owner, name, None) if not isinstance(owner, dict) else owner.get(name)
        return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0

    input_tokens = number(usage, "input_tokens")
    details = (
        getattr(usage, "input_tokens_details", None)
        if not isinstance(usage, dict)
        else usage.get("input_tokens_details")
    )
    cached = min(number(details, "cached_tokens"), input_tokens) if details is not None else 0
    output_tokens = number(usage, "output_tokens")
    cost = (
        Decimal(input_tokens - cached) * INPUT_USD_PER_MILLION
        + Decimal(cached) * CACHED_INPUT_USD_PER_MILLION
        + Decimal(output_tokens) * OUTPUT_USD_PER_MILLION
    ) / Decimal(1_000_000)
    return cost.quantize(Decimal("0.000001"))


@dataclass
class SpendReservations:
    """One set of in-flight calls across all clients charging the same ledger."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    held: Decimal = Decimal(0)
    # Cost of calls that were sent but whose ledger write failed. It counts toward the cap in
    # this process and is written with the next charge that succeeds.
    unsettled: Decimal = Decimal(0)


class WeeklySpendBudget:
    """Paid spend over the last seven days, capped at ``limit_usd``."""

    def __init__(
        self,
        path: Path,
        *,
        limit_usd: Decimal,
        window_seconds: int = WEEK_SECONDS,
        clock: Callable[[], float] = time.time,
        transaction: Callable = nullcontext,
        reservations: SpendReservations | None = None,
        settlement_lock: AbstractAsyncContextManager | None = None,
    ) -> None:
        if not isinstance(limit_usd, Decimal) or not limit_usd > 0:
            raise ValueError("spend_limit_invalid")
        self.path = path
        self.limit_usd = limit_usd
        self.window_seconds = window_seconds
        self.clock = clock
        self._reservations = reservations or SpendReservations()
        self._settlement_lock = settlement_lock
        self._transaction = transaction

    def _entries(self, now: float) -> list[list[Any]]:
        if not self.path.exists():
            return []
        record = json.loads(self.path.read_text(encoding="utf-8"))
        entries = record.get("entries") if isinstance(record, dict) else None
        if not isinstance(entries, list) or record.get("schema_version") != SCHEMA_VERSION:
            raise ValueError("spend_ledger_invalid")
        return [entry for entry in entries if now - float(entry[0]) < self.window_seconds]

    def _spent_locked(self) -> Decimal:
        recorded = sum((Decimal(entry[1]) for entry in self._entries(self.clock())), Decimal(0))
        return recorded + self._reservations.unsettled

    def spent_usd(self) -> Decimal:
        with self._reservations.lock:
            return self._spent_locked()

    def ensure_available(self) -> None:
        if self.spent_usd() >= self.limit_usd:
            raise SpendLimitReached("weekly_spend_limit_reached")

    def reserve(self) -> Decimal:
        """Hold room for one call, or refuse when spent plus held amounts reach the cap."""
        with self._reservations.lock:
            spent, held = self._spent_locked(), self._reservations.held
            # A lone call may start while any budget is left, as before. A call that starts
            # while others are in flight must fit under the cap together with what they hold:
            # the check used to run before this call's own amount was added, so a USD 0.25
            # cap admitted three calls holding USD 0.10 each.
            if spent + held >= self.limit_usd or (held > 0 and spent + held + RESERVATION_USD > self.limit_usd):
                raise SpendLimitReached("weekly_spend_limit_reached")
            self._reservations.held += RESERVATION_USD
            return RESERVATION_USD

    def release(self, amount: Decimal) -> None:
        with self._reservations.lock:
            self._reservations.held = max(Decimal(0), self._reservations.held - amount)

    async def settle(self, usage: Any, web_calls: int) -> None:
        await self.settle_cost(usage_cost(usage) + WEB_CALL_USD * web_calls)

    async def settle_cost(self, cost: Decimal) -> None:
        # Queue only the charge, never the provider wait. The owner is already
        # inside its transaction. Private callers need the owner's FIFO first.
        async with self._settlement_lock or nullcontext():
            await asyncio.to_thread(self.charge, cost)

    def record(self, usage: Any, web_calls: int = 0) -> Decimal:
        return self.charge(usage_cost(usage) + WEB_CALL_USD * web_calls)

    def defer(self, cost: Decimal) -> None:
        """Keep a charge that could not be written, so the cap still counts it."""
        if cost > 0:
            with self._reservations.lock:
                self._reservations.unsettled += cost

    def charge(self, cost: Decimal) -> Decimal:
        if cost <= 0:
            return cost
        with self._transaction(), self._reservations.lock:
            now = self.clock()
            owed = self._reservations.unsettled
            entries = [*self._entries(now), [now, str(cost + owed)]]
            self.path.parent.mkdir(parents=True, exist_ok=True)
            LocalStateLayout._atomic_json_write(self.path, {"schema_version": SCHEMA_VERSION, "entries": entries})
            self._reservations.unsettled -= owed
        return cost


class BudgetedClient:
    """Wraps an OpenAI client so every ``responses.parse`` call is checked and charged."""

    def __init__(self, client: Any, budget: WeeklySpendBudget, on_limit: Callable[[], Exception]) -> None:
        self._client = client
        self._budget = budget
        self._on_limit = on_limit
        self.responses = self

    async def parse(self, *, local_timeout: float | None = None, **kwargs: Any) -> Any:
        """Send one call. ``local_timeout`` bounds the provider wait only, never the charge."""
        try:
            held = self._budget.reserve()
        except SpendLimitReached:
            raise self._on_limit() from None
        try:
            try:
                async with asyncio.timeout(local_timeout):
                    response = await self._client.responses.parse(**kwargs)
            except BaseException as error:
                if isinstance(error, (asyncio.CancelledError, TimeoutError)) or _provider_timed_out(error):
                    # The request may already have reached the provider, which bills it even
                    # though no usage comes back. Charge the held amount so a cancelled or
                    # timed-out call still counts toward the cap. The SDK reports its own
                    # timeout as APITimeoutError, which is not the built-in TimeoutError.
                    await self._charge(held)
                raise
            usage = getattr(response, "usage", None)
            web_calls = sum(
                getattr(item, "type", None) == "web_search_call" for item in getattr(response, "output", ()) or ()
            )
            if web_calls or usage is not None:
                # Once usage is known, finish even if the browser disconnects in the queue.
                await self._charge(usage_cost(usage) + WEB_CALL_USD * web_calls)
            return response
        finally:
            self._budget.release(held)

    async def _charge(self, cost: Decimal) -> None:
        """Record a charge. A ledger failure never replaces the call's own outcome.

        A reply that was paid for is still returned, and a cancellation or timeout is still
        raised as itself. The amount stays counted in this process and is written with the
        next charge, so a failed ledger write is not a reason to call the model again.
        """

        async def settle() -> None:
            try:
                await self._budget.settle_cost(cost)
            except Exception:
                self._budget.defer(cost)
                logging.getLogger(__name__).warning("A model charge could not be recorded and stays pending.")

        await run_to_completion(settle())


def _provider_timed_out(error: BaseException) -> bool:
    # Matched by name: the OpenAI SDK is optional here and is never imported for this check.
    return any(cls.__name__ == "APITimeoutError" for cls in type(error).__mro__)


async def parse_within(client: Any, seconds: float, **kwargs: Any) -> Any:
    """Call ``client.responses.parse`` with a local deadline on the provider wait.

    With a spend budget the charge is settled after the response arrives. That step is not
    under the deadline, so a paid response that arrived in time is never thrown away as a
    timeout while it waits for the ledger.

    Inside a chat operation the request is registered before it is sent, and a step the
    operation already finished is returned from its record without a request.
    """
    operation = current_operation()
    if operation is None:
        return await _parse_within(client, seconds, kwargs)
    return await operation.request(kwargs, lambda: _parse_within(client, seconds, kwargs))


async def _parse_within(client: Any, seconds: float, kwargs: dict[str, Any]) -> Any:
    responses = client.responses
    if isinstance(responses, BudgetedClient):
        return await responses.parse(local_timeout=seconds, **kwargs)
    async with asyncio.timeout(seconds):
        return await responses.parse(**kwargs)
