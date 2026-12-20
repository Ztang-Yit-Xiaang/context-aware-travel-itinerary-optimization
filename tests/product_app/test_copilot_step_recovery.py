"""A retry of a chat message never sends a model step that already finished.

"Lock Golden Gate Bridge" needs two model requests: A reads the request, B writes the edit.
The provider is a counting fake behind the real adapter, so every count below is a request
the application would have sent.
"""

from __future__ import annotations

import asyncio
import json
import shutil
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from copilot_fixture import travel_turn

from itinerary_system.product_app.copilot_steps import StepJournal, StepRecordUnavailable
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter, OpenAIInterpretationSchemaV2
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.service import CopilotServiceError, ProductService

ROOT = Path(__file__).resolve().parents[2]
MESSAGE = "Lock Golden Gate Bridge"
A, B = "TravelTurn", "OpenAIInterpretationSchemaV2"


class Provider:
    """Counts requests by output schema. ``fail`` maps a schema name to errors raised in turn."""

    def __init__(self, **fail):
        self.sent: list[str] = []
        self.bodies: list[str] = []
        self.fail = {name: list(errors) for name, errors in fail.items()}
        self.responses = self

    def count(self, name: str) -> int:
        return self.sent.count(name)

    async def parse(self, **kwargs):
        name = kwargs["text_format"].__name__
        self.sent.append(name)
        self.bodies.append(json.dumps([name, kwargs["instructions"], kwargs["input"]], default=str, sort_keys=True))
        if self.fail.get(name):
            error = self.fail[name].pop(0)
            if error == "hang":
                await asyncio.sleep(3600)
            raise error
        if name == A:
            return SimpleNamespace(output_parsed=travel_turn("edit_request", ""), output=[], status="completed")
        assert name == B
        return SimpleNamespace(
            output_parsed=OpenAIInterpretationSchemaV2(
                schema_version="copilot-interpretation-v2",
                state="proposal_ready",
                assistant_message="Preview the lock.",
                intents=[
                    dict(type="lock_stop", target_stop_id="golden_gate_bridge", candidate_id=None, parameters=None)
                ],
            ),
            output=[],
            status="completed",
        )


def _service(state: Path, provider: Provider) -> ProductService:
    registry = ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json")
    service = ProductService(registry, state)
    service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=provider)
    return service


@pytest.fixture
def chat(tmp_path):
    provider = Provider(**{B: [TimeoutError()]})
    service = _service(tmp_path / "state", provider)
    session, token, _ = service.create_session(service.registry.default.run_id)
    return service, session, token, provider


def _id() -> str:
    return f"client_message_{uuid4().hex}"


def _send(service, session, token, message_id, **retry):
    return asyncio.run(
        service.interpret_copilot_message(
            session_id=session.session_id,
            mutation_token=token,
            expected_revision=session.revision,
            client_message_id=message_id,
            message=MESSAGE,
            **retry,
        )
    )


def _states(status) -> dict[str, tuple[str, int]]:
    return {step["name"]: (step["state"], step["attempts"]) for step in status["steps"]}


def test_a_confirmed_retry_sends_only_the_step_that_did_not_finish(chat) -> None:
    service, session, token, provider = chat
    first = _id()
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, first)
    assert (provider.count(A), provider.count(B)) == (1, 1)

    # Looking at the message, and sending the same request again, sends nothing.
    status = service.copilot_message_status(session, first)
    assert status["state"] == "unknown" and status["can_retry"] and status["generation"] == 0
    assert _states(status) == {A: ("completed", 1), B: ("unknown", 1)}
    assert status["steps"][0]["reusable"] and not status["steps"][1]["reusable"]
    replay = _send(service, session, token, first)
    assert replay["turn"]["state"] == "failed" and replay["turn"]["error_code"] == "openai_timeout"
    assert service.copilot_message_status(session, first) == status
    assert (provider.count(A), provider.count(B)) == (1, 1)

    # The traveler confirms: only B is sent again, and A's stored reading is used.
    done = _send(service, session, token, _id(), retry_of=first, retry_generation=status["generation"])
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert [intent["type"] for intent in done["turn"]["interpretation"]["intents"]] == ["lock_stop"]
    assert (provider.count(A), provider.count(B)) == (1, 2)
    after = service.copilot_message_status(session, first)
    assert after["generation"] == 1 and _states(after) == {A: ("completed", 1), B: ("completed", 2)}
    # The retried step was the same request, byte for byte: nothing else was asked of the model.
    assert provider.bodies[1] == provider.bodies[2]


def test_two_confirmations_of_the_same_view_create_one_new_attempt(chat) -> None:
    # A double click or a second tab confirms with the count it saw. Only the first may resend.
    service, session, token, provider = chat
    provider.fail[B].append(TimeoutError())
    first = _id()
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, first)
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, _id(), retry_of=first, retry_generation=0)
    assert (provider.count(A), provider.count(B)) == (1, 2)
    # The second confirmation of the old view: the step is still unknown and is not sent.
    stale = _id()
    with pytest.raises(CopilotServiceError, match="copilot_outcome_unknown") as refused:
        _send(service, session, token, stale, retry_of=first, retry_generation=0)
    assert refused.value.status_code == 409
    assert (provider.count(A), provider.count(B)) == (1, 2)
    # Sending that refused request again does not turn it into a permission either.
    with pytest.raises(CopilotServiceError, match="copilot_outcome_unknown"):
        _send(service, session, token, stale, retry_of=first, retry_generation=0)
    assert (provider.count(A), provider.count(B)) == (1, 2)
    # A fresh look gives the current count, and that confirmation is honoured once.
    status = service.copilot_message_status(session, first)
    assert status["generation"] == 1 and _states(status)[B] == ("unknown", 2)
    done = _send(service, session, token, _id(), retry_of=first, retry_generation=1)
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 3)
    # A late confirmation of an old view is refused: the request has its reply already.
    with pytest.raises(CopilotServiceError, match="copilot_operation_completed") as late:
        _send(service, session, token, _id(), retry_of=first, retry_generation=0)
    assert late.value.status_code == 409
    assert (provider.count(A), provider.count(B)) == (1, 3)
    finished = service.copilot_message_status(session, first)
    assert finished["state"] == "completed" and not finished["can_retry"]
    assert finished["completed_by"] == done["turn"]["client_message_id"]


def test_a_retry_after_the_trip_context_changed_reads_the_trip_again(chat) -> None:
    # A stored step is the reply to one exact request. The traveler picks another day before
    # confirming, so the first request is no longer the one to make: it is sent with the
    # current context, and the old reading is not written onto the changed trip.
    service, session, token, provider = chat
    first = _id()
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, first)
    assert (provider.count(A), provider.count(B)) == (1, 1)
    status = service.copilot_message_status(session, first)

    other_day = 2 if session.selected_day != 2 else 3
    service.select(session, {"expected_revision": session.revision, "selected_day": other_day}, token)
    session = service.workspace.get(session.session_id)
    assert session.selected_day == other_day
    done = _send(service, session, token, _id(), retry_of=first, retry_generation=status["generation"])
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (2, 2)
    assert provider.bodies[0] != provider.bodies[2], "the reading was asked again with the current day"
    assert done["turn"]["context_revision"] == session.revision


def test_a_new_message_with_the_same_words_is_a_new_request(chat) -> None:
    # Reuse belongs to one operation. Typing the words again asks the model again.
    service, session, token, provider = chat
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, _id())
    again = _send(service, session, token, _id())
    assert again["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (2, 2)


def test_a_retry_cannot_attach_to_a_message_the_conversation_does_not_hold(chat) -> None:
    service, session, token, provider = chat
    with pytest.raises(CopilotServiceError, match="copilot_retry_target_unknown"):
        _send(service, session, token, _id(), retry_of=_id(), retry_generation=0)
    assert provider.sent == []
    # A message the conversation never received is an ordinary answer, and offers no retry.
    absent = service.copilot_message_status(session, _id())
    assert (absent["state"], absent["can_retry"], absent["steps"]) == ("not_received", False, [])
    assert provider.sent == []


def _roll_back_workspace(state: Path, saved: Path) -> None:
    """Put the conversation files back as they were before the request, like a hosted rollback."""
    shutil.rmtree(state / "conversations")
    shutil.copytree(saved, state / "conversations")


def test_a_restarted_service_reuses_the_finished_step_and_does_not_resend_the_unknown_one(tmp_path) -> None:
    # The first process dies while B is out. Nothing of that request reached the workspace
    # (a hosted rollback), but the step record was written before each request left.
    state = tmp_path / "state"
    provider = Provider(**{B: ["hang"]})
    first_run = _service(state, provider)
    session, token, _ = first_run.create_session(first_run.registry.default.run_id)
    first_run.read_conversation(session)
    shutil.copytree(state / "conversations", tmp_path / "saved")
    message_id = _id()

    async def die_while_b_is_out():
        call = asyncio.create_task(
            first_run.interpret_copilot_message(
                session_id=session.session_id,
                mutation_token=token,
                expected_revision=session.revision,
                client_message_id=message_id,
                message=MESSAGE,
            )
        )
        while provider.count(B) == 0:
            await asyncio.sleep(0.01)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call

    asyncio.run(die_while_b_is_out())
    assert (provider.count(A), provider.count(B)) == (1, 1)
    _roll_back_workspace(state, tmp_path / "saved")

    second_run = _service(state, provider)
    status = second_run.copilot_message_status(session, message_id)
    assert status["state"] == "unknown" and _states(status) == {A: ("completed", 1), B: ("unknown", 1)}
    # The page sends the same request again after the restart: A is read back, B is not sent.
    with pytest.raises(CopilotServiceError, match="copilot_outcome_unknown"):
        _send(second_run, session, token, message_id)
    assert (provider.count(A), provider.count(B)) == (1, 1)
    # Only the confirmed retry sends B, once.
    done = _send(second_run, session, token, _id(), retry_of=message_id, retry_generation=status["generation"])
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 2)


def test_a_process_that_dies_before_the_second_step_sends_it_once_on_resume(tmp_path) -> None:
    # A finished and was recorded; the process died before B was registered. Nothing of B is
    # unknown, so the same request continues without a confirmation: A is read back, B is sent.
    state = tmp_path / "state"
    provider = Provider()
    first_run = _service(state, provider)
    session, token, _ = first_run.create_session(first_run.registry.default.run_id)
    first_run.read_conversation(session)
    shutil.copytree(state / "conversations", tmp_path / "saved")
    message_id = _id()
    claim = first_run.copilot_steps.claim

    def die_before_b(*args, **kwargs):
        if args[5] == B:
            raise KeyboardInterrupt  # The process is gone: no handler of the request runs.
        return claim(*args, **kwargs)

    first_run.copilot_steps.claim = die_before_b
    with pytest.raises(KeyboardInterrupt):
        _send(first_run, session, token, message_id)
    assert (provider.count(A), provider.count(B)) == (1, 0)
    _roll_back_workspace(state, tmp_path / "saved")

    second_run = _service(state, provider)
    assert _states(second_run.copilot_message_status(session, message_id)) == {A: ("completed", 1)}
    done = _send(second_run, session, token, message_id)
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 1)


def _killed_before(state, provider, step):
    """A first process that dies when it is about to register ``step``. Nothing is rolled back."""
    first_run = _service(state, provider)
    session, token, _ = first_run.create_session(first_run.registry.default.run_id)
    first_run.read_conversation(session)
    message_id = _id()
    claim = first_run.copilot_steps.claim

    def die(*args, **kwargs):
        if args[5] == step:
            raise KeyboardInterrupt
        return claim(*args, **kwargs)

    first_run.copilot_steps.claim = die
    # The process is gone: no handler of the request runs, so its record stays pending.
    first_run._abandon_copilot_dispatch = lambda *_args, **_kwargs: None
    with pytest.raises(KeyboardInterrupt):
        _send(first_run, session, token, message_id)
    return session, token, message_id


def test_a_local_crash_leaves_the_message_pending_and_one_confirmation_continues_it(tmp_path) -> None:
    # A local store has no rollback: the killed process leaves the message's own record
    # pending for ever. The new process reports what is known and waits for the traveler.
    state = tmp_path / "state"
    provider = Provider()
    session, token, message_id = _killed_before(state, provider, B)
    assert (provider.count(A), provider.count(B)) == (1, 0)

    second_run = _service(state, provider)
    status = second_run.copilot_message_status(session, message_id)
    assert (status["state"], status["can_retry"], status["received"]) == ("unknown", True, True)
    assert _states(status) == {A: ("completed", 1)}
    assert (provider.count(A), provider.count(B)) == (1, 0)
    done = _send(second_run, session, token, _id(), retry_of=message_id, retry_generation=status["generation"])
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 1)
    status = second_run.copilot_message_status(session, message_id)
    assert (status["state"], status["can_retry"]) == ("completed", False)


def test_a_message_whose_process_died_before_any_step_is_not_reported_as_running(tmp_path) -> None:
    # The dead process had registered no step. "Still running" would hold the message for ever,
    # because no request of the new process will ever finish it.
    state = tmp_path / "state"
    provider = Provider()
    session, token, message_id = _killed_before(state, provider, A)
    assert provider.sent == []

    second_run = _service(state, provider)
    status = second_run.copilot_message_status(session, message_id)
    assert (status["state"], status["can_retry"], status["steps"]) == ("unknown", True, [])

    async def while_a_request_of_this_process_works():
        async with second_run._copilot_locks.setdefault(session.session_id, asyncio.Lock()):
            return second_run.copilot_message_status(session, message_id)

    live = asyncio.run(while_a_request_of_this_process_works())
    assert (live["state"], live["can_retry"]) == ("executing", False)

    done = _send(second_run, session, token, _id(), retry_of=message_id, retry_generation=status["generation"])
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 1)


def test_a_finished_operation_is_rebuilt_without_a_request_when_its_reply_was_lost(tmp_path) -> None:
    # Both steps finished, then the workspace write was rolled back. The same message arrives
    # again and is answered from the step record: A=1, B=1.
    state = tmp_path / "state"
    provider = Provider()
    service = _service(state, provider)
    session, token, _ = service.create_session(service.registry.default.run_id)
    service.read_conversation(session)
    shutil.copytree(state / "conversations", tmp_path / "saved")
    message_id = _id()
    finish = service._finish_copilot_turn

    def lost(*args, **kwargs):
        raise OSError("workspace write lost")

    service._finish_copilot_turn = lost
    with pytest.raises(OSError):
        _send(service, session, token, message_id)
    assert (provider.count(A), provider.count(B)) == (1, 1)
    _roll_back_workspace(state, tmp_path / "saved")

    service._finish_copilot_turn = finish
    done = _send(service, session, token, message_id)
    assert done["turn"]["interpretation"]["state"] == "proposal_ready"
    assert (provider.count(A), provider.count(B)) == (1, 1)


def test_a_request_that_cannot_be_registered_is_not_sent(chat) -> None:
    service, session, token, provider = chat

    def broken():
        raise OSError("record storage unavailable")

    service.copilot_steps = StepJournal(service.copilot_steps.root, transaction=broken)
    with pytest.raises(CopilotServiceError, match="copilot_step_record_unavailable") as refused:
        _send(service, session, token, _id())
    assert refused.value.status_code == 503 and provider.sent == []
    with pytest.raises(StepRecordUnavailable):
        service.copilot_steps.join(service._copilot_step_scope(session, "c"), _id(), None, None)


def test_deleting_the_conversation_removes_its_step_results(chat) -> None:
    service, session, token, provider = chat
    first = _id()
    with pytest.raises(CopilotServiceError, match="openai_timeout"):
        _send(service, session, token, first)
    assert list(service.copilot_steps.root.glob("operation_*.json"))
    current = service.workspace.authenticate(session.session_id, token)
    assert service.delete_conversation(current, current.revision)
    assert list(service.copilot_steps.root.glob("operation_*.json")) == []
    # The stored record holds a fingerprint and the parsed reply, never the traveler's words.
    current = service.workspace.authenticate(session.session_id, token)
    with pytest.raises(CopilotServiceError, match="openai_timeout|copilot"):
        provider.fail[B].append(TimeoutError())
        _send(service, current, token, _id())
    stored = "".join(path.read_text(encoding="utf-8") for path in service.copilot_steps.root.glob("operation_*.json"))
    assert stored and MESSAGE not in stored and "Golden Gate" not in stored
