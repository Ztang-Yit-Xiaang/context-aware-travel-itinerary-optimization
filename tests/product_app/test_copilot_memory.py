from __future__ import annotations

import asyncio
import json
import os
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from copilot_fixture import travel_turn

from itinerary_system.product_app.copilot import (
    CopilotContractError,
    DeterministicCopilotAdapter,
    validate_copilot_interpretation,
)
from itinerary_system.product_app.copilot_memory import bound_records
from itinerary_system.product_app.models import CopilotInterpretationV1, ProductSession
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter
from itinerary_system.product_app.persistence import LocalStateLayout
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.service import ProductService

ROOT = Path(__file__).resolve().parents[2]


@dataclass
class Runtime:
    service: ProductService
    session: ProductSession
    token: str = field(repr=False)
    transcript: list = field(default_factory=list)

    def send(self, message, message_id=None):
        context = self.service.copilot_context(self.session).as_dict()
        result = asyncio.run(
            self.service.interpret_copilot_message(
                session_id=self.session.session_id,
                mutation_token=self.token,
                expected_revision=self.session.revision,
                client_message_id=message_id or "client_message_" + uuid4().hex,
                message=message,
            )
        )["turn"]
        self.transcript.append({"input": message, "context": context, "output": result})
        return result


class FakeClient:
    def __init__(self, interpretation=None):
        self.responses = self
        self.calls = []
        self.action = "edit_request" if interpretation else "discuss"
        self.output = interpretation or {
            "schema_version": "copilot-interpretation-v1",
            "state": "clarification_required",
            "assistant_message": "Untrusted provider wording.",
            "intents": [
                {"type": "request_clarification", "clarification_question": "Which registered stop should I review?"}
            ],
        }

    async def parse(self, **kwargs):
        self.calls.append(kwargs)
        schema = kwargs["text_format"]
        if schema.__name__ == "TravelTurn":
            return SimpleNamespace(
                output=[],
                output_parsed=travel_turn(self.action, "I can explain the route and prepare a change for review."),
            )
        output = {
            **self.output,
            "schema_version": "copilot-interpretation-v2"
            if schema.__name__ == "OpenAIInterpretationSchemaV2"
            else "copilot-interpretation-v1",
        }
        return SimpleNamespace(output=[], output_parsed=schema(**output))


def evidence(name, runtime, **extra):
    directory = os.environ.get("COPILOT_MEMORY_EVIDENCE_DIR")
    if directory:
        destination = Path(directory)
        destination.mkdir(parents=True, exist_ok=True)
        destination.joinpath(name + ".json").write_text(
            json.dumps(
                {
                    "provider_calls": 0,
                    "mode": "deterministic_or_fake_transport",
                    "turns": runtime.transcript,
                    "final_context": runtime.service.copilot_context(runtime.session).as_dict(),
                    **extra,
                },
                indent=2,
            ),
            encoding="utf-8",
        )


@pytest.fixture
def runtime(tmp_path):
    registry = ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json")
    service = ProductService(registry, tmp_path / "state", copilot=DeterministicCopilotAdapter())
    session, token, _ = service.create_session(registry.default.run_id)

    return Runtime(service, session, token)


def test_context_v2_contains_current_capabilities_and_empty_plan_bound_memory(runtime):
    service, session = runtime.service, runtime.session
    context = service.copilot_context(session).as_dict()
    assert context["schema_version"] == "copilot-context-v2"
    assert context["accepted_plan_content_hash"]
    assert context["capabilities"]["operations"]["move_day"]["preview_executable"] is True
    assert context["capabilities"]["operations"]["mark_flexible"]["preview_executable"] is False
    assert context["conversation_memory"]["plan_id"] == session.accepted_plan_id
    assert context["conversation_memory"]["pending_clarification"] is None


@pytest.mark.parametrize(
    "message",
    [
        "I prefer nature and less driving.",
        "I prefer less driving and museums.",
    ],
)
def test_mixed_driving_preferences_require_a_complete_enforceable_request(runtime, message):
    response = runtime.send(message)
    assert response["interpretation"]["state"] == "clarification_required"
    copy = response["assistant_message"].lower()
    assert "maximum daily driving time" in copy and "complete request" in copy
    assert runtime.session.draft == [] and runtime.session.proposal is None
    memory = runtime.service.copilot_context(runtime.session).conversation_memory
    assert [row["preference"] for row in memory["proposed_preferences"]] == (
        ["reduce_driving"] if "driving" in message else []
    )


@pytest.mark.parametrize("provider", ["deterministic", "openai"])
@pytest.mark.parametrize("message", ["Keep the original plan", "Please retain the current itinerary unchanged."])
def test_whole_plan_preservation_is_not_a_stop_edit_or_a_provider_call(runtime, provider, message):
    runtime.send("Replace Bixby Creek Bridge.")
    before = deepcopy(runtime.session.public_dict())
    client = FakeClient()
    if provider == "openai":
        runtime.service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=client)
    turn = runtime.send(message)
    evidence(
        "whole_plan_" + provider + "_" + str(len(message)),
        runtime,
        provider_calls=client.calls,
        before_session=before,
        after_session=runtime.session.public_dict(),
    )
    assert turn["interpretation"]["state"] == "proposal_ready"
    assert [row["type"] for row in turn["interpretation"]["intents"]] == ["keep_original"]
    assert runtime.session.public_dict() == before
    assert runtime.service.copilot_context(runtime.session).conversation_memory["pending_clarification"] is None
    assert client.calls == []


@pytest.mark.parametrize("provider", ["deterministic", "openai"])
@pytest.mark.parametrize(
    "message",
    [
        "Do not keep the original plan.",
        "Keep the original plan and replace Bixby Creek Bridge with Pfeiffer Big Sur State Park.",
        "Keep the original plan; email it to me.",
    ],
)
def test_whole_plan_shortcut_does_not_discard_negation_or_other_clauses(runtime, provider, message):
    client = FakeClient()
    if provider == "openai":
        runtime.service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=client)
    turn = runtime.send(message)
    assert turn["interpretation"]["state"] in {"answered", "clarification_required", "unsupported"}
    assert not any(row["type"] == "keep_original" for row in turn["interpretation"]["intents"])
    assert runtime.session.draft == []
    assert len(client.calls) == (1 if provider == "openai" else 0)


def test_supported_replacement_clarifies_one_slot_and_binds_short_answer(runtime):
    service, session, send = runtime.service, runtime.session, runtime.send
    first = send("Replace Bixby Creek Bridge.")
    assert first["interpretation"]["state"] == "clarification_required"
    pending = service.copilot_context(session).conversation_memory["pending_clarification"]
    assert pending["intent_type"] == "replace_nearby"
    assert pending["target_stop_id"] == "bixby_creek_bridge_viewpoint"
    assert pending["missing_slots"] == ("candidate_id",)
    second = send("Pfeiffer Big Sur State Park.")
    assert second["interpretation"]["state"] == "proposal_ready"
    intent = second["interpretation"]["intents"][0]
    assert intent["type"] == "replace_nearby"
    assert intent["target_stop_id"] == "bixby_creek_bridge_viewpoint"
    assert intent["candidate_id"] == "pfeiffer_big_sur_state_park"
    assert service.copilot_context(session).conversation_memory["pending_clarification"] is None
    assert session.draft == []
    evidence("replacement_slot_answer", runtime)


def test_enabled_move_asks_for_the_missing_day(runtime):
    turn = runtime.send("Move Golden Gate Bridge.")
    assert turn["interpretation"]["state"] == "clarification_required"
    assert runtime.session.draft == []


def test_disabled_flexible_explains_capability_instead_of_staging(runtime):
    turn = runtime.send("Mark Golden Gate Bridge as flexible.")
    assert turn["interpretation"]["state"] == "unsupported"
    assert runtime.session.draft == []
    assert runtime.service.copilot_context(runtime.session).conversation_memory["pending_clarification"] is None


def test_explicit_preference_survives_beyond_six_turns_as_proposed_only(runtime):
    service, session, send = runtime.service, runtime.session, runtime.send
    first = send("I prefer less driving.")
    for _ in range(7):
        send("Review the safer repair.")
    memory = service.copilot_context(session).conversation_memory
    assert memory["proposed_preferences"] == (
        {
            "preference": "reduce_driving",
            "source_turn_id": first["turn_id"],
            "disposition": "proposed_only",
        },
    )
    assert session.draft == []
    response = send("What preferences do you remember?")
    assert "reduce driving" in response["assistant_message"]
    assert "not accepted" in response["assistant_message"]
    evidence("long_preference", runtime)


def test_pending_target_correction_and_reset_use_existing_conversation(runtime):
    service, session, send = runtime.service, runtime.session, runtime.send
    send("Replace Bixby Creek Bridge.")
    corrected = send("Actually, Golden Gate Bridge.")
    assert corrected["interpretation"]["state"] == "unsupported"
    assert "No registered replacement" in corrected["assistant_message"]
    pending = service.copilot_context(session).conversation_memory["pending_clarification"]
    assert pending is None
    service.delete_conversation(session, session.revision)
    memory = service.copilot_context(session).conversation_memory
    assert memory["pending_clarification"] is None
    assert memory["proposed_preferences"] == ()
    evidence("correction_reset", runtime)


@pytest.mark.parametrize("selected", [False, True], ids=["no_selection", "selected_stop"])
def test_preference_correction_replaces_proposed_memory_not_constraints(runtime, selected):
    if selected:
        runtime.service.select(
            runtime.session,
            {
                "expected_revision": runtime.session.revision,
                "selected_day": 5,
                "selected_stop_id": "bixby_creek_bridge_viewpoint",
            },
            runtime.token,
        )
    runtime.send("I prefer less driving.")
    corrected = runtime.send("Actually, I prefer preserving the experience instead.")
    assert "not supported" not in corrected["assistant_message"]
    assert runtime.transcript[-1]["context"]["selected_stop_id"] == (
        "bixby_creek_bridge_viewpoint" if selected else None
    )
    assert not (corrected.get("preference_event") or {}).get("visit")
    assert "preserve experience" in corrected["assistant_message"]
    memory = runtime.service.copilot_context(runtime.session).conversation_memory
    assert memory["proposed_preferences"] == (
        {
            "preference": "preserve_experience",
            "source_turn_id": corrected["turn_id"],
            "disposition": "proposed_only",
        },
    )
    assert runtime.session.draft == []


def test_same_for_other_stop_requests_the_missing_target(runtime):
    runtime.send("Replace Bixby Creek Bridge.")
    runtime.send("Pfeiffer Big Sur State Park.")
    response = runtime.send("Do the same for the other stop.")
    assert response["interpretation"]["state"] == "clarification_required"
    assert "Which accepted stop" in response["assistant_message"]
    pending = runtime.service.copilot_context(runtime.session).conversation_memory["pending_clarification"]
    assert pending["target_stop_id"] is None
    assert pending["candidate_id"] == "pfeiffer_big_sur_state_park"


def test_pending_clarification_survives_service_restart(runtime, tmp_path):
    runtime.send("Replace Bixby Creek Bridge.")
    runtime.service = ProductService(
        runtime.service.registry, tmp_path / "state", copilot=DeterministicCopilotAdapter()
    )
    runtime.session = runtime.service.workspace.get(runtime.session.session_id)
    response = runtime.send("Pfeiffer Big Sur State Park.")
    assert response["interpretation"]["intents"][0]["target_stop_id"] == "bixby_creek_bridge_viewpoint"
    evidence("pending_restart", runtime)


def test_old_unbound_journal_is_recoverable_but_never_seeds_memory(runtime, monkeypatch):
    original = runtime.send("I prefer less driving.")
    repository = runtime.service.conversations
    conversation = runtime.service.read_conversation(runtime.session)
    path = repository._dispatch_path(conversation.conversation_id)
    ledger = repository._files.read(path)
    ledger["schema_version"] = "copilot-dispatch-ledger-v1"
    ledger.pop("context_bindings")
    repository._save_dispatch_ledger(ledger)
    assert runtime.service.copilot_context(runtime.session).conversation_memory["proposed_preferences"] == ()

    async def forbidden(**kwargs):
        raise AssertionError("recovery must not dispatch")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.service.copilot, "interpret", forbidden)
        replay = runtime.send("I prefer less driving.", original["client_message_id"])
    assert replay == original
    runtime.send("Review the safer repair.")
    upgraded = repository._files.read(path)
    assert upgraded["schema_version"] == "copilot-dispatch-ledger-v2"
    assert original["client_message_id"] not in upgraded["context_bindings"]


def test_dialogue_provider_receives_recent_memory_and_preview_capabilities(runtime):
    runtime.send("I prefer less driving.")
    client = FakeClient()
    runtime.service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=client)
    response = runtime.send("Can you explain what you can help me with?")
    assert len(client.calls) == 1
    request = client.calls[0]
    facts = json.loads(request["input"].split("<trip_facts>\n")[1].split("\n</trip_facts>")[0])
    recent = json.loads(request["input"].split("<recent_conversation>\n")[1].split("\n</recent_conversation>")[0])
    assert recent[-1]["user"] == "I prefer less driving."
    assert facts["available_previews"]["mark_flexible"] is False
    assert facts["days"][0]["stops"] and "session_id" not in facts
    assert response["interpretation"]["state"] == "answered"
    from openai.lib._pydantic import to_strict_json_schema

    evidence(
        "fake_provider_v2",
        runtime,
        fake_request={
            **request,
            "text_format": {
                "python_type": request["text_format"].__name__,
                "strict_json_schema": to_strict_json_schema(request["text_format"]),
            },
        },
        fake_provider_output=client.output,
    )


def test_fake_provider_cannot_override_disabled_capability(runtime):
    client = FakeClient(
        {
            "schema_version": "copilot-interpretation-v1",
            "state": "proposal_ready",
            "assistant_message": "Do this edit.",
            "intents": [{"type": "mark_flexible", "target_stop_id": "golden_gate_bridge"}],
        }
    )
    runtime.service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=client)
    response = runtime.send("Help me decide.")
    assert [req["text_format"].__name__ for req in client.calls] == ["TravelTurn", "OpenAIInterpretationSchemaV2"]
    assert response["interpretation"]["state"] == "unsupported"
    assert runtime.session.draft == []


def test_local_journal_file_lock_retry_never_repeats_interpretation(runtime, monkeypatch):
    from itinerary_system.product_app import persistence

    original_replace = persistence.os.replace
    writes = []
    calls = []
    original_interpret = runtime.service.copilot.interpret

    async def counted(**kwargs):
        calls.append(kwargs["message"])
        return await original_interpret(**kwargs)

    def transient(source, destination):
        if Path(destination).name.startswith("dispatch_"):
            writes.append(str(destination))
            if len(writes) == 2:
                error = PermissionError("injected sharing violation")
                error.winerror = 32
                raise error
        return original_replace(source, destination)

    monkeypatch.setattr(runtime.service.copilot, "interpret", counted)
    monkeypatch.setattr(persistence.os, "replace", transient)
    monkeypatch.setattr(LocalStateLayout, "_fsync_directory", staticmethod(lambda path: None))
    response = runtime.send("Review the safer repair.")
    assert response["state"] == "completed"
    assert len(writes) == 3 and calls == ["Review the safer repair."]


@pytest.mark.parametrize(
    "fault",
    ["plan_hash", "extra_key", "capability_bool", "duplicate_day", "accepted_memory", "unknown_id", "oversized_memory"],
)
def test_v2_context_extensions_fail_closed(runtime, fault):
    context = runtime.service.copilot_context(runtime.session)
    memory = deepcopy(context.conversation_memory)
    caps = deepcopy(context.capabilities)
    if fault == "plan_hash":
        memory["plan_content_hash"] = "0" * 16
    elif fault == "extra_key":
        memory["private_path"] = "forbidden"
    elif fault == "capability_bool":
        caps["operations"]["add_candidate"]["enabled"] = 1
    elif fault == "duplicate_day":
        caps["candidate_day_readiness"] += (caps["candidate_day_readiness"][0],)
    elif fault == "accepted_memory":
        memory["proposed_preferences"] = (
            {"preference": "reduce_driving", "source_turn_id": "copilot_turn_" + "0" * 32, "disposition": "accepted"},
        )
    elif fault == "unknown_id":
        memory["resolved_ids"]["stop_ids"] = ("unknown_stop",)
    else:
        caps["operations"]["add_candidate"]["blocking_code"] = "x" * 14001
    with pytest.raises(CopilotContractError):
        validate_copilot_interpretation(
            context=replace(context, capabilities=caps, conversation_memory=memory),
            interpretation=CopilotInterpretationV1(state="failed", assistant_message="Context check."),
        )


def test_pending_question_and_preview_disposition_cannot_be_forged(runtime):
    runtime.send("Replace Bixby Creek Bridge.")
    context = runtime.service.copilot_context(runtime.session)
    memory = deepcopy(context.conversation_memory)
    memory["pending_clarification"]["question"] = "Which destination day should I use?"
    with pytest.raises(CopilotContractError):
        validate_copilot_interpretation(
            context=replace(context, conversation_memory=memory),
            interpretation=CopilotInterpretationV1(state="failed", assistant_message="Context check."),
        )
    runtime.send("Pfeiffer Big Sur State Park.")
    context = runtime.service.copilot_context(runtime.session)
    memory = deepcopy(context.conversation_memory)
    memory["last_proposal"]["disposition"] = "previewed"
    with pytest.raises(CopilotContractError):
        validate_copilot_interpretation(
            context=replace(context, conversation_memory=memory),
            interpretation=CopilotInterpretationV1(state="failed", assistant_message="Context check."),
        )


def test_staging_preview_and_acceptance_have_distinct_memory_dispositions(runtime):
    service, session = runtime.service, runtime.session
    runtime.send("I prefer less driving.")
    runtime.send("Replace Bixby Creek Bridge.")
    runtime.send("Pfeiffer Big Sur State Park.")
    before = service.copilot_context(session)
    assert before.conversation_memory["last_proposal"]["disposition"] == "suggested"
    service.workspace.add_operation(
        session,
        {
            "expected_revision": session.revision,
            "type": "replace_nearby",
            "target": "bixby_creek_bridge_viewpoint",
            "parameters": {"candidate_id": "pfeiffer_big_sur_state_park"},
            "source": "copilot",
        },
        valid_stop_ids=service.valid_stops(session.run_id),
        day_count=7,
    )
    assert service.copilot_context(session).conversation_memory["last_proposal"]["disposition"] == "staged"
    proposal = service.preview(session.session_id, session.revision)
    assert proposal["state"] == "eligible"
    assert service.copilot_context(session).conversation_memory["last_proposal"]["disposition"] == "previewed"
    service.accept_evaluated(
        session,
        expected_revision=session.revision,
        confirmation="accept_evaluated_repair",
        idempotency_key="r14-memory-transition",
        mutation_token=runtime.token,
    )
    current = service.copilot_context(session)
    assert current.accepted_plan_id != before.accepted_plan_id
    assert current.conversation_memory["last_proposal"] is None
    assert current.conversation_memory["pending_clarification"] is None
    assert current.conversation_memory["proposed_preferences"] == ()
    records = service.conversations.dispatch_history(session.conversation_id, session.session_id)
    assert bound_records(current, records) == ()
    client = FakeClient()
    service.copilot = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=client)
    runtime.send("Can you explain what you can help me with?")
    assert len(client.calls) == 1
    history = json.loads(
        client.calls[0]["input"].split("<recent_conversation>\n")[1].split("\n</recent_conversation>")[0]
    )
    assert history == []
    evidence("accepted_plan_transition", runtime, preview=proposal)


def test_nearby_feedback_updates_map_but_never_stages_an_edit(runtime):
    from itinerary_system.product_app.travel_preferences import TravelProfile

    service, session = runtime.service, runtime.session
    context = service.copilot_context(session)
    view = service.workspace_view_for_session(session)
    baseline = service._nearby_picks(session, view, context, None, 5)
    assert len(baseline["poi_predictions"]) > 1
    reply = runtime.send("我喜欢自然风景和海边，不喜欢博物馆。")
    assert reply["preference_event"]["signals"] == {"nature": 1, "coast": 1, "culture": -1}
    offer = runtime.send("Recommend a nearby place for me on day 5.")
    place = offer["preference_event"]["offer"]
    assert place["day"] == 5
    first = service._nearby_picks(session, view, context, None, 5)

    def score(response):
        return next(
            p["interest_probability_mean"] for p in response["poi_predictions"] if p["place_id"] == place["place_id"]
        )

    assert score(first) > score(baseline)
    negative = runtime.send("I don't like this recommendation.")
    assert runtime.send("I don't like this recommendation.", negative["client_message_id"]) == negative
    assert "preference_event" not in runtime.send("I like this recommendation.")
    changed = service._nearby_picks(session, view, context, None, 5)
    assert changed["personalization"]["feedback_count"] == 1
    assert score(changed) < score(first)
    second = runtime.send("再推薦一個。")
    assert second["preference_event"]["offer"]["day"] == 5
    assert second["preference_event"]["offer"]["place_id"] != place["place_id"]
    runtime.send("我喜欢这个推荐。")
    profile = TravelProfile.replay(service._conversation_for(session).turns)
    assert [r for _, r in profile.ratings] == [-1, 1]
    assert runtime.send("Actually I dislike nature.")["preference_event"]["signals"]["nature"] == -1
    runtime.send("Reset travel preferences.")
    reset = service._nearby_picks(session, view, context, None, 5)
    assert "personalization" not in reset
    assert score(reset) == score(baseline)
    assert session.draft == [] and session.proposal is None
    assert session.accepted_plan_id == context.accepted_plan_id


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("Actually, I like coastal views and dislike museums.", {"coast": 1, "culture": -1}),
        ("I don't like beaches but love museums.", {"coast": -1, "culture": 1}),
        ("I like nature and trails and I hate museums.", {"nature": 1, "hiking": 1, "culture": -1}),
        ("我喜欢海边和自然风景但不喜欢博物馆。", {"coast": 1, "nature": 1, "culture": -1}),
        ("我平常很喜歡走步道，也偏好少開車，請記住我的偏好。先不用改行程。", {"hiking": 1, "short_drives": 1}),
        ("我不喜歡長途開車，希望每天開車時間短一點。", {"short_drives": 1}),
        ("我不喜欢长途开车。", {"short_drives": 1}),
        ("I dislike long drives.", {"short_drives": 1}),
        ("I love long drives.", {"short_drives": -1}),
        ("I don't like short drives.", {"short_drives": -1}),
        ("我不喜歡博物館卻喜歡步道。", {"culture": -1, "hiking": 1}),
        ("我喜歡海邊也不喜歡博物館。", {"coast": 1, "culture": -1}),
        ("我喜歡不擁擠的海邊。", {"coast": 1}),
        ("我喜欢不拥挤的海边和不太热的公园。", {"coast": 1, "nature": 1}),
        ("我不太喜歡博物館。", {"culture": -1}),
        # "No longer like" is a dislike, in both scripts and with other opinions beside it.
        ("我不再喜欢海边了。", {"coast": -1}),
        ("我不再喜歡海邊了。", {"coast": -1}),
        ("我不再喜欢海边了，但还是喜欢博物馆。", {"coast": -1, "culture": 1}),
        ("我没那么喜欢博物馆。", {"culture": -1}),
        ("我再也不喜欢博物馆了。", {"culture": -1}),
        ("我不想長途開車。", {"short_drives": 1}),
        ("Do I like museums?", {}),
        ("Do I like beaches and dislike museums?", {}),
        ("My friend likes beaches and hates museums.", {}),
    ],
)
def test_offline_preferences_keep_each_opinions_polarity(message, expected):
    from itinerary_system.product_app.travel_preferences import _local_signals

    assert _local_signals(message) == expected


def test_model_only_learns_quoted_preferences_and_never_from_a_lookup():
    from itinerary_system.product_app.travel_preferences import PreferenceReading, TravelProfile, preference_reply

    async def parse(**kwargs):
        assert kwargs["store"] is False and kwargs["tools"] == []
        assert kwargs["text_format"] is PreferenceReading
        return SimpleNamespace(
            output_parsed=PreferenceReading.model_validate(
                {
                    "action": "state",
                    "signals": [
                        {"topic": "culture", "sentiment": "dislike", "quote": "I dislike museums"},
                        {"topic": "coast", "sentiment": "like", "quote": "I love coastal views"},
                    ],
                    "requested_topic": None,
                }
            )
        )

    adapter = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    profile = TravelProfile()
    context = SimpleNamespace(allowed_days=(1,), allowed_stop_ids=())
    _, event = asyncio.run(preference_reply(adapter, context, profile, "I dislike museums.", None))
    assert event.signals == {"culture": -1}
    _, event = asyncio.run(preference_reply(adapter, context, profile, "What are my travel preferences?", None))
    assert event is None
    assert profile.signals == {"culture": -1}
    _, event = asyncio.run(preference_reply(adapter, context, profile, "我不喜歡長途開車。", None))
    assert event.signals == {"short_drives": 1}


def test_ratings_transfer_to_similar_unseen_places_and_expire_with_the_offer():
    import numpy as np

    from itinerary_system.product_app.travel_preferences import Offer, PreferenceEvent, TravelProfile, preference_reply

    def row(name, categories):
        return {"name": name, "place_id": name, "place_categories": categories}

    offer = Offer(
        day=1, plan_id="plan", focus="stop", place_id="old", name="Old beach", features=[1.0, 0.0, 1.0, 0.0, 0.0]
    )
    turn_id = "copilot_turn_" + "1" * 32
    original = SimpleNamespace(
        state="completed", turn_id=turn_id, preference_event=PreferenceEvent(offer=offer).model_dump()
    )
    rating = SimpleNamespace(
        state="completed",
        turn_id="copilot_turn_" + "2" * 32,
        preference_event=PreferenceEvent(reward=1, reward_for=turn_id).model_dump(),
    )
    from itinerary_system.product_app.travel_preferences import place_features

    assert place_features(row("Bay Area Discovery Museum", ["culture"]))[2] == 0
    profile = TravelProfile.replay([original, rating, rating])
    assert len(profile.ratings) == 1
    points = [row("New beach", ["nature"]), row("Park", ["nature"]), row("Museum", ["museum"])]
    draws = np.full((3, 32), 0.5)
    profile.personalize(points, draws)
    assert draws[0, 0] > draws[1, 0] > draws[2, 0] == 0.5
    assert points[0]["rank_score"] > points[1]["rank_score"] > points[2]["rank_score"]
    assert all(point["feedback"] is None for point in points)
    unrelated = SimpleNamespace(state="completed", preference_event=None)
    assert not TravelProfile.replay([original, unrelated, rating]).ratings
    context = SimpleNamespace(allowed_days=(1,), allowed_stop_ids=(), accepted_plan_id="plan")
    _, event = asyncio.run(
        preference_reply(
            None, context, TravelProfile.replay([original]), "I like this recommendation. · Other beach", None
        )
    )
    assert event is None
    _, event = asyncio.run(
        preference_reply(
            None, context, TravelProfile.replay([original]), "I like this recommendation. · Old beach", None
        )
    )
    assert event.reward == 1 and event.reward_for == turn_id


@pytest.mark.parametrize("account", [False, True])
def test_preferences_survive_new_chat_and_are_scoped_to_verified_storage(runtime, tmp_path, account):
    from itinerary_system.product_app.conversations import ConversationRepository
    from itinerary_system.product_app.service import CopilotServiceError

    service, session = runtime.service, runtime.session
    root = tmp_path / "state"
    service.conversations = ConversationRepository(root, account_preferences=account)
    runtime.send("I like hiking. I dislike museums.")
    runtime.send("Recommend a nearby beach on Day 1 within 5 km.")
    rating = runtime.send("I like this recommendation.")
    assert runtime.send("I like this recommendation.", rating["client_message_id"]) == rating
    old = service.read_conversation(session)
    original_revision = session.revision
    fresh = asyncio.run(service.new_chat(session, session.revision, old.conversation_id))
    assert fresh["session"]["conversation_id"] != old.conversation_id
    assert not fresh["conversation"]["turns"]
    assert fresh["preferences"]["feedback_count"] == 1
    assert fresh["preferences"]["topics"] == {"hiking": 1, "culture": -1}
    assert fresh["preferences"]["scope"] == ("account" if account else "session")
    assert session.revision == original_revision
    assert service.conversations.get(old.conversation_id, session.session_id) == old
    with pytest.raises(CopilotServiceError, match="conversation_session_mismatch"):
        asyncio.run(service.new_chat(session, session.revision, old.conversation_id))
    with pytest.raises(CopilotServiceError, match="conversation_session_mismatch"):
        asyncio.run(
            service.interpret_copilot_message(
                session_id=session.session_id,
                mutation_token=runtime.token,
                expected_revision=session.revision,
                expected_conversation_id=old.conversation_id,
                message="I like it.",
                client_message_id="client_message_" + uuid4().hex,
            )
        )
    assert "preference_event" not in runtime.send("I like it.")
    # Rebuild the repository and make a new session with no transcript.
    service.conversations = ConversationRepository(root, account_preferences=account)
    second, token, _ = service.create_session(session.run_id)
    assert second.conversation_id != session.conversation_id
    assert not service.read_conversation(second).turns
    profile = service.conversations.travel_profile(second.session_id)
    assert bool(profile.signals) == account
    assert len(profile.ratings) == int(account)
    assert not profile.latest and not profile.last_pick
    assert "hiking" not in json.dumps(fresh["conversation"])
    record = (root / "preferences" / ("account.json" if account else f"{session.session_id}.json")).read_text()
    assert not any(key in record for key in ["user_message", "assistant_message", "plan_id", "session_id", "longitude"])
    if account:
        other = Runtime(service, second, token)
        assert "trails" in other.send("What are my travel preferences?")["assistant_message"]
        other.send("Reset travel preferences.")
        assert not service.conversations.travel_profile(session.session_id, old).ratings
        assert not service.conversations.travel_profile(session.session_id, old).signals
    else:
        assert service.conversations.travel_profile(session.session_id).signals
        assert not (root / "preferences" / "account.json").exists()


@pytest.mark.parametrize("account", [False, True])
def test_a_withdrawn_liking_is_stored_as_a_dislike_and_survives_a_new_chat(runtime, tmp_path, account):
    from itinerary_system.product_app.conversations import ConversationRepository

    service, session = runtime.service, runtime.session
    root = tmp_path / "state"
    service.conversations = ConversationRepository(root, account_preferences=account)
    runtime.send("我喜歡不擁擠的海邊。")
    assert service.conversations.travel_profile(session.session_id).signals == {"coast": 1}
    # This sentence was read as another liking, so the saved preference stayed positive.
    runtime.send("我不再喜欢海边了。")
    assert service.conversations.travel_profile(session.session_id).signals == {"coast": -1}
    # A limit for this trip only is not an opinion and does not touch the saved preference.
    runtime.send("这次行程每天最多开三小时。")
    assert service.conversations.travel_profile(session.session_id).signals == {"coast": -1}
    old = service.read_conversation(session)
    fresh = asyncio.run(service.new_chat(session, session.revision, old.conversation_id))
    assert fresh["preferences"]["topics"] == {"coast": -1}
    # A rebuilt repository reads the same stored direction.
    service.conversations = ConversationRepository(root, account_preferences=account)
    assert service.conversations.travel_profile(session.session_id).signals == {"coast": -1}
    assert session.draft == [] and session.proposal is None


def test_nearby_question_and_reaction_use_only_the_actual_map_pick(runtime):
    from itinerary_system.product_app.copilot_answers import PickResponse

    reading = travel_turn("discuss", "First-pass guess").model_copy(update={"action": "nearby", "destination_day": 6})

    async def parse(**kwargs):
        return SimpleNamespace(output=[], output_parsed=reading)

    runtime.service.copilot = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    turn = runtime.send("Pick one place near Stearns Wharf on Day 6.")
    offer = turn["preference_event"]["offer"]
    assert offer["name"] in turn["interpretation"]["assistant_message"]
    assert "First-pass guess" not in turn["interpretation"]["assistant_message"]

    message = "That sounds exactly like my kind of outing!"
    reaction = PickResponse(sentiment="enjoy", quote=message)
    reading = travel_turn("discuss").model_copy(update={"pick_response": reaction})
    reply = runtime.send(message)
    assert reply["preference_event"]["reaction"] == {"turn_id": turn["turn_id"], "value": 1}
    assert "good fit" in reply["interpretation"]["assistant_message"]

    reading = travel_turn("discuss", "Your hotel is Hotel Milo.").model_copy(
        update={"action": "nearby", "destination_day": 6, "separate_question": True}
    )
    second = runtime.send("Where are we staying on Day 6? Also suggest one nearby stop.")
    text = second["interpretation"]["assistant_message"]
    assert "Hotel Milo" in text and second["preference_event"]["offer"]["name"] in text


def test_another_pick_after_a_reaction_does_not_require_a_previous_favorite(runtime):
    from itinerary_system.product_app.copilot_answers import PickResponse

    reading = travel_turn("discuss").model_copy(update={"action": "nearby", "destination_day": 6})

    async def parse(**kwargs):
        return SimpleNamespace(output=[], output_parsed=reading)

    runtime.service.copilot = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    first = runtime.send("Pick one place near Stearns Wharf on Day 6.")
    quote = "That sounds too busy for my taste."
    # The classifier mistook feedback on this pick for a request to recall a favorite.
    reading = reading.model_copy(
        update={
            "another": True,
            "pick_response": PickResponse(sentiment="avoid", quote=quote),
            "nearby_basis": "personalized",
            "previous_favorite_quote": "somewhere I enjoyed before",
        }
    )
    reply = runtime.send(quote + " Could we try something else nearby?")
    event = reply["preference_event"]
    assert event["reaction"] == {"turn_id": first["turn_id"], "value": -1}
    assert event["offer"]["place_id"] != first["preference_event"]["offer"]["place_id"]
    assert event["offer"]["name"] in reply["interpretation"]["assistant_message"]
    assert event["offer"]["day"] == 6

    # A real request to revisit a favorite must never invent one.
    request = "somewhere I enjoyed before"
    recall = runtime.send(quote + f" Can you suggest {request}?")
    assert "positive response" in recall["interpretation"]["assistant_message"]
    assert not recall["preference_event"].get("offer")


def test_habits_are_not_skip_commands_and_conditional_edits_still_need_confirmation(runtime):
    from itinerary_system.product_app.copilot_answers import TasteEvidence

    habit = "Whenever we go on vacation, we usually skip indoor museums."
    reading = travel_turn("discuss", "Consider a self-guided walk through a historic district.")
    tastes = [
        TasteEvidence(
            source="stated",
            topic="culture",
            subject="indoor museums",
            sentiment="dislike",
            quote=habit,
            reaction="usually skip",
        )
    ]
    reading = reading.model_copy(update={"tastes": tastes})

    async def parse(**kwargs):
        return SimpleNamespace(output=[], output_parsed=reading)

    runtime.service.copilot = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    turn = runtime.send(habit)
    assert turn["interpretation"]["state"] == "answered"
    assert turn["preference_event"]["interests"] == {"indoor museums": -1}
    assert not turn["preference_event"]["signals"]

    # A stale quote cannot explain away an actual conditional request. Even an
    # otherwise well-formed model edit cannot override the clarification.
    conditional = "Skip Kings Canyon if roads are closed."
    for action in ("discuss", "remove"):
        reading = reading.model_copy(update={"action": action})
        turn = runtime.send(conditional)
        assert turn["interpretation"]["state"] == "clarification_required"
        assert "preference_event" not in turn
    assert not runtime.service.copilot_context(runtime.session).draft_operations


def test_opposite_chat_reactions_move_identical_unseen_choices_in_opposite_directions():
    import numpy as np

    from itinerary_system.product_app.copilot_answers import PickResponse
    from itinerary_system.product_app.travel_preferences import Offer, TravelProfile, place_features, reaction_event

    def point(name):
        return {"place_id": name, "name": name, "place_categories": ["outdoor", "nature"]}

    def difference(profile):
        rows = [point("South Beach"), point("City Park")]
        scores = np.full((2, 8), 0.5)
        profile.personalize(rows, scores)
        assert all(row["feedback"] is None for row in rows)
        return scores[0, 0] - scores[1, 0]

    for sentiment, sign, quote in (
        ("enjoy", 1, "That sounds exactly like my kind of outing."),
        ("avoid", -1, "That sounds too crowded for me."),
    ):
        profile = TravelProfile()
        assert difference(profile) == 0
        margins = []
        for name in ("North Beach", "West Beach"):
            offer = Offer(
                place_id=name, name=name, features=place_features(point(name)), day=1, focus="pier", plan_id="trip"
            )
            profile.latest = ("copilot_turn_" + uuid4().hex, offer)
            reading = SimpleNamespace(pick_response=PickResponse(sentiment=sentiment, quote=quote))
            event = reaction_event(profile, "trip", reading, quote, None)
            assert event and profile.observe(
                SimpleNamespace(
                    state="completed", turn_id="copilot_turn_" + uuid4().hex, preference_event=event.model_dump()
                )
            )
            margins.append(sign * difference(profile))
        assert 0 < margins[0] < margins[1]
        assert profile.summary()["chat_reaction_count"] == 2
        assert not profile.signals


def test_coastal_feedback_generalizes_beyond_business_name_keywords():
    import numpy as np

    from itinerary_system.product_app.travel_preferences import Place, TravelProfile, place_features

    def point(name):
        return {"name": name, "place_id": name, "place_categories": ["nature", "outdoor"]}

    profile = TravelProfile()
    for name in ("North Beach", "West Beach (public access)"):
        profile.ratings.append((Place(name=name, place_id=name, features=place_features(point(name))), 1))
    rows = [point(name) for name in ("South Beach", "Coastal Park", "Beach House", "Coast Adventures")]
    draws = np.full((len(rows), 32), 0.5)
    profile.personalize(rows, draws)
    assert draws[0, 0] > draws[1, 0] > draws[2, 0] == draws[3, 0]
    assert all(row["feedback"] is None for row in rows)
    assert profile.learned_topics()["coast"] == 1

    # A vote against an unrelated museum shouldn't favor beaches over parks
    # merely because the beach has more tags.
    neutral = TravelProfile(ratings=[(Place(name="Museum", place_id="museum", features=[0.0, 1.0, 0.0, 0.0, 0.0]), -1)])
    pair = [point("Unseen Beach"), point("Unseen Park")]
    neutral.personalize(pair, np.full((2, 32), 0.5))
    assert pair[0]["rank_score"] == pair[1]["rank_score"]


def test_implicit_travel_stories_change_ranking_without_place_ratings():
    import numpy as np

    from itinerary_system.product_app.travel_preferences import (
        PreferenceEvent,
        PreferenceReading,
        SavedPreferences,
        TravelProfile,
        preference_reply,
    )

    message = "每次我都沿著海邊走到日落。"

    async def parse(**kwargs):
        return SimpleNamespace(
            output_parsed=PreferenceReading.model_validate(
                {
                    "action": "experience",
                    "requested_topic": None,
                    "signals": [
                        {"topic": "coast", "sentiment": "like", "quote": message},
                        {"topic": "culture", "sentiment": "dislike", "quote": "made up"},
                    ],
                }
            )
        )

    adapter = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    context = SimpleNamespace(allowed_days=(1,), allowed_stop_ids=())
    profile = TravelProfile()
    _, event = asyncio.run(preference_reply(adapter, context, profile, message, None))
    assert event.experience == {"coast": 1} and not profile.signals and not profile.ratings

    def rank():
        items = [{"place_id": "b", "name": "West Beach", "place_categories": ["beach"]}]
        profile.personalize(items, np.full((1, 1), 0.5))
        return items[0]["rank_score"]

    before = rank()
    profile.learn_topics(event)
    assert 0.5 < before < rank()
    profile.version = "copilot_turn_" + "a" * 32
    saved = SavedPreferences.model_validate_json(profile.snapshot("2026-12-13T12:00:00Z").model_dump_json())
    assert saved.chat_scores == {"coast": 2} and not saved.ratings
    profile.learn_topics(PreferenceEvent(experience={"coast": -1}))
    assert rank() == before
    profile.learn_topics(PreferenceEvent(signals={"coast": -1}))
    profile.learn_topics(event)
    assert rank() < 0.5 and not profile.chat_scores
    profile.observe(
        SimpleNamespace(
            state="completed",
            preference_event={"reset": True},
            completed_at="2026-12-13T12:01:00Z",
            turn_id=profile.version,
        )
    )
    assert rank() == 0.5


def test_chat_visits_resolve_on_the_accepted_plan_without_learning_an_opinion():
    from itinerary_system.product_app.service_copilot import CopilotServiceMixin
    from itinerary_system.product_app.travel_preferences import TravelProfile

    context = SimpleNamespace(
        allowed_days=tuple(range(1, 8)), selected_day=1, allowed_stop_ids=("old",), accepted_plan_id="plan"
    )
    stops = [{"properties": {"day": 6, "name": "Stearns Wharf", "stop_id": "old"}}]
    view = {"geography": {"plans": [{"plan_id": "plan", "stops": {"features": stops}}]}}
    for text, minutes, target in [
        ("請在目前這條七天行程的第六天加上 Hearst Castle，停留 90 分鐘，保留其他景點和酒店。", 90, None),
        ("Replace Stearns Wharf with Elephant Seal Vista Point for 30 minutes.", 30, "old"),
        ("Add Channel Island on Day 6.", 480, None),
        ("Add Santa Barbara to Day 6 for 1.5 hours.", 90, None),
    ]:
        answer, event = CopilotServiceMixin._visit_offer(context, view, text)
        assert answer.state == "answered"
        assert (event.visit.day, event.visit.minutes, event.visit.replace_id) == (6, minutes, target)
        assert not TravelProfile().observe(SimpleNamespace(state="completed", preference_event=event.model_dump()))
    for text in ("What is Hearst Castle?", "Replan my whole trip to include Hearst Castle", "我不想去看海象"):
        assert CopilotServiceMixin._visit_offer(context, view, text) == (None, None)


def test_chat_replaces_the_declined_stop_even_after_map_selection_moves(runtime):
    first = runtime.send("I do not want to visit Stanford")
    assert first["interpretation"]["state"] == "proposal_ready"
    assert [(i["type"], i["target_stop_id"]) for i in first["interpretation"]["intents"]] == [
        ("remove_stop", "stanford_university_main_quad"),
    ]
    assert "Day 2" in first["assistant_message"]
    assert not runtime.session.draft
    runtime.session.selected_day = 5
    second = runtime.send("I want to visit UC berkley instead")
    offer = second["preference_event"]["visit"]
    assert (offer["place_id"], offer["replace_id"], offer["day"], offer["minutes"]) == (
        "uc_berkeley",
        "stanford_university_main_quad",
        2,
        45,
    )
    assert "Stanford" in second["assistant_message"] and "UC Berkeley" in second["assistant_message"]
    assert not runtime.session.draft and not runtime.session.proposal
    updated = runtime.send("Make that 90 minutes")["preference_event"]["visit"]
    assert updated == {**offer, "minutes": 90}
    service, session = runtime.service, runtime.session
    old = service.read_conversation(session)
    asyncio.run(service.new_chat(session, session.revision, old.conversation_id))
    unrelated = runtime.send("UC Berkeley instead")
    assert not (unrelated.get("preference_event") or {}).get("visit")


def test_chat_map_edits_do_not_treat_a_question_or_a_negated_edit_as_a_swap(runtime):
    from itinerary_system.product_app.copilot_answers import demo_visit_turn, replacement_question
    from itinerary_system.product_app.service_places import map_visit_key

    context = runtime.service.copilot_context(runtime.session)
    assert map_visit_key("University of California, Berkeley") == "uc_berkeley"
    assert map_visit_key("Berkeley") is None
    for text in (
        "Don't remove Stanford",
        "I don't want to visit Stanford for 45 minutes",
        "If it rains, I do not want to visit Stanford",
    ):
        assert not replacement_question(context, text)
    decline = "我不想去斯坦福了"
    prior = replacement_question(context, decline)
    history = (SimpleNamespace(user_message=decline, interpretation=prior, preference_event=None),)
    assert demo_visit_turn(context, history, "跳过这站").action == "remove"
    for text in ("Visit Santa Barbara instead for 75 minutes", "Visit Santa Barbara for 75 minutes instead"):
        visit = demo_visit_turn(context, history, text)
        assert (visit.target_stop_id, visit.place_name, visit.minutes) == (
            "stanford_university_main_quad",
            "Santa Barbara",
            75,
        )
    for text in (
        "What about UC Berkeley?",
        "Actually, I prefer less driving instead.",
        "Less driving instead.",
        "我偏好少開車 instead.",
        "Keep Stanford",
        "Do not replace Stanford with UC Berkeley",
        "Visit UC Berkeley and skip Yosemite",
        "How long would it take to visit UC Berkeley instead?",
    ):
        assert not demo_visit_turn(context, history, text)
    for text in ("改去伯克利大学，停留90分钟", "换成 UC Berkeley", "UC berkley instead"):
        request = demo_visit_turn(context, history, text)
        assert request.target_stop_id == "stanford_university_main_quad"
        assert map_visit_key(request.place_name) == "uc_berkeley"
    assert (
        demo_visit_turn(context, (), "Replace Yosemite with a quiet lakeside park").target_stop_id
        == "yosemite_national_park"
    )
    # A verb can still nominate an unregistered place for map review.
    request = demo_visit_turn(context, history, "Visit a quiet lakeside park instead")
    assert request.target_stop_id == "stanford_university_main_quad"
    assert request.place_name == "a quiet lakeside park"
    campus = runtime.send("Replace Stanford with Lawrence Hall of Science")["preference_event"]["visit"]
    assert campus["replace_id"] == "stanford_university_main_quad"
    assert campus["pin"]["name"] == "Lawrence Hall of Science"
    assert campus["pin"]["latitude"] == pytest.approx(37.87942)
    unknown = runtime.send("Replace Stanford with My Favorite Little Cafe for 75 minutes")
    offer = unknown["preference_event"]["visit"]
    assert offer["manual_name"] == "My Favorite Little Cafe" and not offer.get("pin")
    assert offer["day"] == 2 and offer["minutes"] == 75 and offer["replace_id"] == "stanford_university_main_quad"


def test_map_lookup_preserves_replacement_context_and_keeps_ambiguous_names_open(runtime):
    first = runtime.send("Replace Bixby with Natural Bridges State Beach for 75 minutes")
    beach = first["preference_event"]["visit"]
    assert beach["day"] == 5 and beach["minutes"] == 75 and beach["replace_id"]
    assert beach["pin"]["name"] == "Natural Bridges State Beach"
    assert beach["pin"]["latitude"] == pytest.approx(36.95225)
    question = runtime.send("Replace Bixby with Redwood Forest for 90 minutes")
    forest = question["preference_event"]["visit"]
    assert forest["day"] == 5 and forest["minutes"] == 90
    assert forest["manual_name"] == "Redwood Forest" and not forest.get("pin")
    assert forest["replace_id"] == beach["replace_id"]
    assert not runtime.session.draft and not runtime.session.proposal


def test_community_search_keeps_the_requested_day_and_never_selects_a_distant_namesake(runtime):
    reply = runtime.send("Replace Bixby with Aptos CA for 75 minutes")
    visit = reply["preference_event"]["visit"]
    assert visit["day"] == 5 and visit["minutes"] == 75 and visit["replace_id"]
    assert visit["pin"]["name"] == "Aptos"
    assert visit["pin"]["latitude"] == pytest.approx(36.99115)
    assert "U.S. Census Bureau" in str(reply)
    question = runtime.send("Replace Bixby with Burbank for 60 minutes")
    offer = question["preference_event"]["visit"]
    assert offer["manual_name"] == "Burbank" and not offer.get("pin")
    assert offer["replace_id"] == visit["replace_id"]
    assert not runtime.session.draft and not runtime.session.proposal
