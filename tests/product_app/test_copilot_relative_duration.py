"""Relative visit-length requests ("30 more minutes at X") resolve to an exact total."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from itinerary_system.product_app.api import create_product_app
from itinerary_system.product_app.copilot_memory import empty_memory, project_capabilities
from itinerary_system.product_app.copilot_relative_duration import (
    parse_relative_duration,
    planned_visit_minutes,
    relative_duration_mismatch,
    resolve_relative_duration,
)
from itinerary_system.product_app.interaction_contracts import typed_edit_capabilities
from itinerary_system.product_app.models import (
    ComponentHealthV1,
    CopilotContextV2,
    CopilotIntentV2,
    CopilotInterpretationV2,
)
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter
from itinerary_system.product_app.runtime import ProductRuntime

ROOT = Path(__file__).resolve().parents[2]


def _context(draft_operations: tuple = (), minutes: int | None = 75) -> CopilotContextV2:
    return CopilotContextV2(
        run_id="review_run",
        trip_id="review_trip",
        session_id="review_session",
        session_revision=0,
        accepted_plan_id="review_parent",
        accepted_plan_content_hash="a" * 64,
        selected_day=6,
        selected_stop_id="stearns_wharf",
        selected_segment_id=None,
        selected_candidate_id=None,
        selected_alternative_id=None,
        draft_operations=draft_operations,
        evaluated_proposal=None,
        allowed_stop_ids=("stearns_wharf",),
        allowed_candidate_ids=(),
        allowed_days=(1, 2, 3, 4, 5, 6, 7),
        known_places=(
            {
                "place_id": "stearns_wharf",
                "name": "Stearns Wharf",
                "aliases": (),
                "categories": ("itinerary_stop",),
                "region_id": None,
                "route_status": "accepted_stop",
            },
        ),
        capabilities=project_capabilities(
            {"operations": {}, "candidate_choices": ()},
            registered_repair_current=False,
            typed_capabilities=typed_edit_capabilities(),
            stop_positions=({"stop_id": "stearns_wharf", "day": 6, "sequence_index": 0, "visit_minutes": minutes},),
        ),
        conversation_memory=empty_memory("review_parent", "a" * 64),
    )


def _resolve(message: str, *, context: CopilotContextV2 | None = None):
    return asyncio.run(resolve_relative_duration(context or _context(), (), message))


@pytest.mark.parametrize(
    ("message", "total"),
    [
        ("Spend 30 more minutes at Stearns Wharf", 105),
        ("Spend 30 more minutes at Stearns Wharf on day 6.", 105),
        ("Please spend 30 more minutes at Stearns Wharf on Day 6. Keep everything else.", 105),
        ("請把第六天的 Stearns Wharf 多停留 30 分鐘，其他不變。", 105),
        ("我想在Stearns Wharf少待15分钟", 60),
        ("Add 30 minutes to Stearns Wharf", 105),
        ("Can you please give Stearns Wharf an extra half an hour?", 105),
        ("Extend Stearns Wharf by 1 hour", 135),
        ("Stay an hour longer at Stearns Wharf", 135),
        ("Shorten Stearns Wharf by 15 minutes", 60),
        ("Spend 30 minutes less at Stearns Wharf", 45),
        ("Cut 20 minutes from the visit at Stearns Wharf", 55),
    ],
)
def test_relative_request_becomes_the_exact_total(message: str, total: int) -> None:
    output = _resolve(message)

    assert output.state == "proposal_ready", output.as_dict()
    assert [(intent.type, intent.target_stop_id) for intent in output.intents] == [
        ("set_stop_duration", "stearns_wharf")
    ]
    assert output.intents[0].parameters == {
        "duration": {"mode": "exact", "preferred_minutes": total, "minimum_minutes": total, "maximum_minutes": total}
    }
    if "分钟" in message or "分鐘" in message:
        assert f"調整後為 {total} 分鐘" in output.assistant_message
    else:
        assert "75 minutes now" in output.assistant_message and f"exactly {total} minutes" in output.assistant_message


@pytest.mark.parametrize(
    "message",
    [
        "Spend 90 minutes at Stearns Wharf",
        "Spend 30 more minutes at Stearns Wharf if it rains",
        "Spend 1.5 more hours at Stearns Wharf",
        "Spend 30 more minutes at Stearns Wharf and move it to Day 7",
        "How long do I spend at Stearns Wharf?",
    ],
)
def test_other_wording_is_left_to_the_normal_pipeline(message: str) -> None:
    assert parse_relative_duration(_context(), message) is None
    assert _resolve(message) is None


@pytest.mark.parametrize(
    ("message", "context", "expected"),
    [
        ("Cut 70 minutes from Stearns Wharf", None, "would make 5 minutes"),
        ("Add 500 minutes to Stearns Wharf", None, "would make 575 minutes"),
        ("Spend 30 more minutes at Stearns Wharf on day 5", None, "is on Day 6, not Day 5"),
        ("Spend 30 more minutes at Stearns Wharf", _context(minutes=None), "cannot see a planned visit length"),
        (
            "Spend 30 more minutes at Stearns Wharf",
            _context(({"type": "set_stop_duration", "target": "stearns_wharf", "parameters": {}},)),
            "already has a staged visit-length edit",
        ),
    ],
)
def test_unresolvable_relative_request_asks_for_a_total(message, context, expected) -> None:
    output = _resolve(message, context=context)

    assert output.state == "clarification_required"
    assert [intent.type for intent in output.intents] == ["request_clarification"]
    assert expected in output.assistant_message
    assert "Nothing was staged or changed." in output.assistant_message


def test_planned_visit_minutes_keeps_only_whole_known_lengths() -> None:
    view = {
        "geography": {
            "plans": [
                {
                    "plan_id": "review_parent",
                    "stops": {
                        "features": [
                            {"properties": {"stop_id": "a", "visit_duration_minutes": 45.0}},
                            {"properties": {"stop_id": "b", "visit_duration_minutes": 37.5}},
                            {"properties": {"stop_id": "c", "visit_duration_minutes": None}},
                            {"properties": {"stop_id": "d", "visit_duration_minutes": True}},
                        ]
                    },
                }
            ]
        }
    }

    assert planned_visit_minutes(view, "review_parent") == {"a": 45, "b": None, "c": None, "d": None}


class _FakeClient:
    """Stands in for the OpenAI SDK client; records each request and returns one typed reply."""

    def __init__(self, minutes: int):
        self.responses = self
        self.calls = []
        self.output = {
            "schema_version": "copilot-interpretation-v2",
            "state": "proposal_ready",
            "assistant_message": "Synthetic provider reply.",
            "intents": [
                {
                    "type": "set_stop_duration",
                    "target_stop_id": "stearns_wharf",
                    "parameters": {
                        "duration": {
                            "mode": "exact",
                            "preferred_minutes": minutes,
                            "minimum_minutes": minutes,
                            "maximum_minutes": minutes,
                        },
                    },
                }
            ],
        }

    async def parse(self, **kwargs):
        schema = kwargs["text_format"]
        self.calls.append(kwargs)
        return SimpleNamespace(output=[], output_parsed=schema(**self.output))


_LINGER = "I want to linger at Stearns Wharf for half an hour beyond what is planned."


@pytest.mark.parametrize(
    ("minutes", "context", "accepted"),
    [
        (105, _context(), True),
        (30, _context(), False),
        (90, _context(), False),
        (105, _context(minutes=None), False),
    ],
)
def test_model_total_must_follow_from_the_planned_length(minutes, context, accepted) -> None:
    fake = _FakeClient(minutes)
    adapter = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=fake)

    output = asyncio.run(adapter.interpret(context=context, history=(), message=_LINGER))

    assert len(fake.calls) == 1
    planned = context.capabilities["stop_positions"][0]["visit_minutes"]
    assert f'"visit_minutes":{"null" if planned is None else planned}' in fake.calls[0]["input"]
    if accepted:
        assert output.state == "proposal_ready", output.as_dict()
        assert output.intents[0].parameters["duration"]["preferred_minutes"] == 105
    else:
        assert output.state == "clarification_required", output.as_dict()
        assert [intent.type for intent in output.intents] == ["request_clarification"]


@pytest.fixture
def api(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("PRODUCT_COPILOT_ADAPTER", raising=False)
    monkeypatch.setattr(
        ProductRuntime,
        "_probe_map",
        lambda self: ComponentHealthV1("map", "ready", False, "maplibre_ready"),
    )
    app = create_product_app(
        repository_root=ROOT,
        registry_path=ROOT / "configs" / "product_app_registry.json",
        state_root=tmp_path / "state",
        additional_allowed_authorities=("testserver",),
    )
    with TestClient(app) as client:
        yield client, app.state.product_service


def test_chat_resolves_a_relative_request_from_the_accepted_plan(api) -> None:
    client, service = api
    body = client.post("/api/sessions", json={}).json()
    session, headers = body["session"], {"X-Session-Token": body["mutation_token"]}
    plan = next(
        row
        for row in service.workspace_view(session["run_id"])["geography"]["plans"]
        if row["plan_id"] == session["accepted_plan_id"]
    )
    stop = next(
        row["properties"] for row in plan["stops"]["features"] if row["properties"]["stop_id"] == "stearns_wharf"
    )
    total = int(stop["visit_duration_minutes"]) + 30

    response = client.post(
        f"/api/sessions/{session['session_id']}/copilot/messages",
        headers=headers,
        json={
            "expected_revision": session["revision"],
            "client_message_id": f"client_message_{uuid4().hex}",
            "message": "Spend 30 more minutes at Stearns Wharf",
        },
    )

    assert response.status_code == 200, response.text
    interpretation = response.json()["turn"]["interpretation"]
    assert interpretation["state"] == "proposal_ready"
    assert [(row["type"], row["target_stop_id"], row["parameters"]) for row in interpretation["intents"]] == [
        (
            "set_stop_duration",
            "stearns_wharf",
            {
                "duration": {
                    "mode": "exact",
                    "preferred_minutes": total,
                    "minimum_minutes": total,
                    "maximum_minutes": total,
                }
            },
        )
    ]
    assert f"exactly {total} minutes" in interpretation["assistant_message"]


def _proposal(minutes: int) -> CopilotInterpretationV2:
    return CopilotInterpretationV2(
        state="proposal_ready",
        assistant_message="x",
        intents=(
            CopilotIntentV2(
                type="set_stop_duration",
                target_stop_id="stearns_wharf",
                parameters={
                    "duration": {
                        "mode": "exact",
                        "preferred_minutes": minutes,
                        "minimum_minutes": minutes,
                        "maximum_minutes": minutes,
                    }
                },
            ),
        ),
    )


@pytest.mark.parametrize(
    ("message", "minutes", "flagged"),
    [
        ("Stay at Stearns Wharf 20 minutes past the planned time.", 20, True),
        ("Stay at Stearns Wharf 20 minutes past the planned time.", 95, False),
        ("Shave a quarter of an hour off what is planned at Stearns Wharf.", 15, True),
        ("Shave a quarter of an hour off what is planned at Stearns Wharf.", 60, False),
        ("Give Stearns Wharf 30 extra minutes.", 30, True),
        ("Give Stearns Wharf 30 extra minutes.", 105, False),
        ("Spend 90 minutes at Stearns Wharf.", 90, False),
        ("Spend no more than 90 minutes at Stearns Wharf.", 90, False),
        ("Spend 90 minutes at Stearns Wharf, not more than that.", 90, False),
    ],
)
def test_relative_wording_holds_any_total_to_the_planned_length(message, minutes, flagged) -> None:
    output = relative_duration_mismatch(_context(), message, _proposal(minutes))

    if flagged:
        assert output is not None and output.state == "clarification_required"
        assert "Stearns Wharf has 75 minutes now." in output.assistant_message
    else:
        assert output is None


def test_local_mode_does_not_read_minutes_past_the_plan_as_the_total(api) -> None:
    client, _ = api
    body = client.post("/api/sessions", json={}).json()
    session, headers = body["session"], {"X-Session-Token": body["mutation_token"]}

    response = client.post(
        f"/api/sessions/{session['session_id']}/copilot/messages",
        headers=headers,
        json={
            "expected_revision": session["revision"],
            "client_message_id": f"client_message_{uuid4().hex}",
            "message": "Stay at Stearns Wharf 20 minutes past the planned time.",
        },
    )

    assert response.status_code == 200, response.text
    interpretation = response.json()["turn"]["interpretation"]
    durations = [
        row["parameters"]["duration"]["preferred_minutes"]
        for row in interpretation["intents"]
        if row["type"] == "set_stop_duration"
    ]
    assert 20 not in durations, interpretation


def test_a_misread_local_parse_does_not_bind_the_model() -> None:
    # The local parser reads "20 minutes past the planned time" as a 20-minute total; the model's 95 is right.
    fake = _FakeClient(95)
    adapter = OpenAICopilotAdapter(model="fake-model", api_key="unused", client=fake)

    output = asyncio.run(
        adapter.interpret(
            context=_context(), history=(), message="Stay at Stearns Wharf 20 minutes past the planned time."
        )
    )

    assert len(fake.calls) == 1
    assert '"resolved_stop_edit_intents"' not in fake.calls[0]["input"]
    assert output.state == "proposal_ready", output.as_dict()
    assert output.intents[0].parameters["duration"]["preferred_minutes"] == 95


@pytest.mark.parametrize(
    "message",
    [
        "請把第六天的 Hearst Castle 多停留 30 分鐘，其他不變。",
        "Please spend 30 more minutes at Hearst Castle · Visitor Center on Day 6. Keep everything else.",
    ],
)
def test_extend_accepted_castle_visit_does_not_start_a_new_trip(message):
    from dataclasses import replace

    old = _context(minutes=90)
    # Hosted workspaces enable whole-trip planning, unlike the default fixture.
    operations = old.capabilities["operations"]
    operations["replan_trip"] = dict(operations["set_stop_duration"], enabled=True, preview_executable=True)
    stop_id = "waypoint_" + "a" * 32
    context = replace(
        old,
        selected_day=7,
        selected_stop_id=None,
        allowed_stop_ids=(stop_id,),
        known_places=({**old.known_places[0], "place_id": stop_id, "name": "Hearst Castle · Visitor Center"},),
        capabilities={
            **old.capabilities,
            "stop_positions": ({**old.capabilities["stop_positions"][0], "stop_id": stop_id},),
        },
    )
    result = _resolve(message, context=context)
    assert result.state == "proposal_ready", result.assistant_message
    (intent,) = result.intents
    assert (intent.type, intent.target_stop_id) == ("set_stop_duration", stop_id)
    assert intent.parameters["duration"]["preferred_minutes"] == 120
