"""Read-only answers to trip questions, and reason sentences before an edit."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from itinerary_system.product_app.conversations import ConversationRepository
from itinerary_system.product_app.copilot import (
    CopilotContractError,
    DeterministicCopilotAdapter,
    request_semantic_guard,
    validate_copilot_interpretation,
)
from itinerary_system.product_app.copilot_answers import (
    TripAnswerSchemaV1,
    _stop_weather_facts,
    answer_plan_question,
    answered,
    build_trip_facts,
    demo_visit_turn,
    dialogue_edit,
    local_answer,
    looks_like_plan_question,
)
from itinerary_system.product_app.models import CopilotIntentV1, CopilotInterpretationV1
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.service import ProductService
from itinerary_system.product_app.travel_preferences import TravelProfile, is_trip_pick, preference_reply

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def workspace(tmp_path_factory):
    service = ProductService(
        ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
        tmp_path_factory.mktemp("copilot_answers"),
        copilot=DeterministicCopilotAdapter(),
    )
    session, _, _ = service.create_session(service.registry.default.run_id)
    view = service.workspace_view_for_session(session)
    context = service.copilot_context(session, view=view)
    return context, build_trip_facts(view, context, repository_root=ROOT)


@pytest.mark.parametrize(
    "message",
    (
        "Which day has the most driving?",
        "What is Bixby Creek Bridge and what should I do there?",
        "How much will this trip cost roughly?",
        "Tell me about day 4",
        "Where do we sleep on day 3?",
        "Any tips for Yosemite?",
        "What alternatives are registered if we skip Bixby Creek Bridge Viewpoint on day 5?",
        "请问第3天去Yosemite National Park那天晚上住哪个酒店？开车要多久？",
        "第6天去Stearns Wharf要开多少分钟的车？",
    ),
)
def test_questions_are_routed_to_answers(message):
    assert looks_like_plan_question(message)


@pytest.mark.parametrize(
    "message",
    (
        "Can you replace Bixby Creek Bridge Viewpoint with Point Lobos?",
        "Replace Bixby Creek Bridge Viewpoint with Pfeiffer Big Sur State Park.",
        "Could you move Stearns Wharf to day 7?",
        "I'd like to spend 2 hours at Bixby Creek Bridge Viewpoint",
        "Plan a 5-day relaxed trip with at most 180 minutes of driving per day",
        "Please shorten the Yosemite visit?",
        "第5天去Bixby Creek Bridge Viewpoint的行程能不能稍微调整一下？",
        "请把第5天的Bixby Creek Bridge Viewpoint替换成Point Lobos State Natural Reserve。",
        "Which alternative do you recommend for Bixby?",
        "Can we spend 90 minutes at Bixby Creek Bridge Viewpoint?",
        "Could we swap Bixby Creek Bridge Viewpoint with Point Lobos State Natural Reserve?",
        "What if I visit Hearst Castle on Day 4?",
    ),
)
def test_edit_requests_stay_on_the_edit_pipeline(message):
    assert not looks_like_plan_question(message)


def test_named_demo_swap_uses_the_registered_route_only_for_the_matching_stop(workspace):
    context, facts = workspace
    message = "Replace Bixby Creek Bridge Viewpoint with Pfeiffer Big Sur State Park"
    request = demo_visit_turn(context, (), message)
    proposal = dialogue_edit(context, request, facts, message)
    assert proposal.state == "proposal_ready"
    assert proposal.intents[0].type == "replace_nearby"
    assert proposal.intents[0].candidate_id in context.allowed_candidate_ids
    assert demo_visit_turn(context, (), message + " for 60 minutes").action == "replace_visit"
    other = message.replace("Bixby Creek Bridge Viewpoint", "Golden Gate Bridge")
    assert demo_visit_turn(context, (), other).action == "replace_visit"
    assert demo_visit_turn(context, (), "Swap Bixby for Point Lobos").action == "replace_registered"
    for text in (
        "Swap Golden Gate Bridge for Point Lobos",
        "Swap Bixby for Point Lobos for 60 minutes",
        "Swap Bixby for Point Lobos north entrance",
        "Swap Bixby for Point Lobos and check today's hours",
    ):
        result = demo_visit_turn(context, (), text)
        assert not result or result.action == "replace_visit"


def test_only_a_day_matching_a_named_registered_pair_can_skip_triage(workspace):
    from itinerary_system.product_app.copilot_answers import registered_day_swap

    context, _ = workspace
    assert registered_day_swap(context, "Swap Bixby for Point Lobos on day 5.")
    for message in (
        "Swap Bixby for Point Lobos on Day 4.",
        "Swap Bixby for Point Lobos.",
        "Replace it with Point Lobos on Day 5.",
        "Don't swap Bixby for Point Lobos on day 5.",
        "Day 5: swap Bixby for another beach.",
        "Swap Bixby for Point Lobos on day 5 if it rains.",
        "On Day 5, swap Bixby for Point Lobos for 30 minutes.",
        "On Day 5, swap Bixby for Point Lobos and move Griffith.",
        "On Day 5, should we swap Bixby for Point Lobos?",
    ):
        assert not registered_day_swap(context, message), message


def test_facts_cover_every_day_with_drive_and_budget(workspace):
    context, facts = workspace
    assert [row["day"] for row in facts["days"]] == list(context.allowed_days)
    # Per-day values are rounded separately, so allow one minute per day.
    assert abs(facts["trip"]["total_drive_minutes"] - sum(row["drive_minutes"] for row in facts["days"])) <= len(
        facts["days"]
    )
    assert all(row["drive_minutes"] > 0 for row in facts["days"])
    budget = facts["budget_estimate_usd"]
    assert budget["total"] == sum(budget[key] for key in ("lodging", "food", "attractions", "fuel", "local_transport"))
    assert "lodging" in budget["assumptions"]


def test_stop_weather_facts_tell_map_stops_from_checked_stops():
    # A stop added on the map has no forecast: its weather is unknown, not unsafe.
    assert _stop_weather_facts(
        {"source_list": "confirmed_map_interaction", "weather_risk": None, "weather_feasible": None}, True
    ) == {"added_on_map": True, "weather_checked": False, "weather_risk": None, "weather_feasible": None}
    # A replacement without its own flag passed the trip's weather check.
    assert _stop_weather_facts({"weather_risk": 0.18, "weather_feasible": None}, True) == {
        "added_on_map": False,
        "weather_checked": True,
        "weather_risk": 0.18,
        "weather_feasible": True,
    }
    # A trip that failed its check does not vouch for any stop.
    assert _stop_weather_facts({"weather_risk": 0.18, "weather_feasible": None}, False)["weather_feasible"] is None
    assert _stop_weather_facts({"weather_risk": 0.9, "weather_feasible": False}, True)["weather_feasible"] is False


def test_local_answers_are_grounded_in_the_fact_sheet(workspace):
    context, facts = workspace
    top = max(facts["days"], key=lambda row: row["drive_minutes"])
    result = local_answer(context, facts, "Which day has the most driving?")
    assert result.state == "answered" and f"Day {top['day']}" in result.assistant_message
    assert result.highlights.day_ids == (top["day"],)
    budget = local_answer(context, facts, "How much will this cost?")
    assert f"${facts['budget_estimate_usd']['total']:,}" in budget.assistant_message
    validate_copilot_interpretation(context=context, interpretation=result)


def test_answered_state_is_read_only_and_persistable(workspace):
    context, _ = workspace
    answer = answered(context, "Day 4 has the most driving.", stop_ids=["not_a_stop"], day_ids=[4, 99])
    assert answer.highlights.stop_ids == () and answer.highlights.day_ids == (4,)
    validate_copilot_interpretation(context=context, interpretation=answer)
    restored = ConversationRepository._validate_interpretation(answer.as_dict())
    assert restored.state == "answered"
    smuggled = CopilotInterpretationV1(
        state="answered",
        assistant_message="x",
        intents=(CopilotIntentV1(type="answer_question"), CopilotIntentV1(type="keep_original")),
    )
    with pytest.raises(CopilotContractError):
        validate_copilot_interpretation(context=context, interpretation=smuggled)


def test_answer_text_cannot_claim_an_external_action(workspace):
    context, _ = workspace
    result = answered(context, "I have booked the Comfort Inn for you.")
    assert "booked" not in result.assistant_message.lower()


def _provider(parsed):
    async def parse(**kwargs):
        return SimpleNamespace(output_parsed=parsed)

    return OpenAICopilotAdapter(
        model="test",
        api_key="synthetic-unusable-test-key",
        client=SimpleNamespace(responses=SimpleNamespace(parse=parse)),
    )


def test_provider_answer_and_edit_fallthrough(workspace):
    context, facts = workspace
    reply = TripAnswerSchemaV1(kind="answer", answer="Day 4 is the longest drive.", stop_ids=[], day_ids=[4])
    result = asyncio.run(
        answer_plan_question(
            _provider(reply), context=context, history=(), message="Which day is longest?", facts=facts
        )
    )
    assert result.state == "answered" and result.highlights.day_ids == (4,)
    edit = TripAnswerSchemaV1(kind="edit_request", answer="", stop_ids=[], day_ids=[])
    assert (
        asyncio.run(
            answer_plan_question(
                _provider(edit), context=context, history=(), message="What if we swap Bixby?", facts=facts
            )
        )
        is None
    )
    off = TripAnswerSchemaV1(kind="off_topic", answer="I can help with this trip.", stop_ids=[], day_ids=[])
    result = asyncio.run(
        answer_plan_question(
            _provider(off), context=context, history=(), message="What's the capital of France?", facts=facts
        )
    )
    assert result.state == "unsupported"


@pytest.mark.parametrize(
    "message",
    (
        "Bixby is too risky in this weather. Replace Bixby Creek Bridge Viewpoint with Pfeiffer Big Sur State Park.",
        "Day 5 has too much driving. Can you replace Bixby Creek Bridge Viewpoint with Point Lobos State Natural Reserve?",
    ),
)
def test_a_reason_sentence_is_not_a_second_edit(workspace, message):
    context, _ = workspace
    guarded = request_semantic_guard(context, message)
    assert guarded is None or "additional details" not in guarded.assistant_message


def test_a_reason_sentence_does_not_hide_a_negation(workspace):
    context, _ = workspace
    guarded = request_semantic_guard(context, "Bixby is too risky. Don't replace Bixby Creek Bridge Viewpoint.")
    assert guarded is not None and guarded.state != "proposal_ready"


def test_spend_time_question_is_not_a_budget_answer(workspace):
    context, facts = workspace
    result = local_answer(context, facts, "How long do we spend at Bixby Creek Bridge Viewpoint?")
    assert result is not None and "Estimated total" not in result.assistant_message
    assert "Bixby" in result.assistant_message
    money = local_answer(context, facts, "How much will we spend in total?")
    assert money is not None and "Estimated total" in money.assistant_message


def test_generic_first_word_does_not_pick_a_stop(workspace):
    context, facts = workspace
    result = local_answer(context, facts, "What is the point of this trip?")
    assert result is None or "Point Lobos" not in result.assistant_message


@pytest.mark.parametrize("message", ["明天会下雨吗？", "Will it rain tomorrow?", "What's the forecast for Day 5?"])
def test_forecast_does_not_turn_saved_exposure_into_live_rain(workspace, message):
    context, facts = workspace
    assert looks_like_plan_question(message)
    reply = local_answer(context, facts, message)
    assert reply.state == "answered"
    assert "即時天氣預報" in reply.assistant_message or "live forecast" in reply.assistant_message
    assert "%" not in reply.assistant_message
    assert [intent.type for intent in reply.intents] == ["answer_question"]


def test_weather_question_names_the_actual_stop_and_missing_data(workspace):
    context, facts = workspace
    result = local_answer(context, facts, "Which stop has the highest weather risk?")
    assert result.state == "answered"
    assert result.highlights.day_ids == (5,)
    assert "Bixby" in result.assistant_message and "0.86" in result.assistant_message
    assert "not a forecast or a probability" in result.assistant_message
    validate_copilot_interpretation(context=context, interpretation=result)
    for row in facts["days"]:
        if row["day"] == 5:
            row = {**row, "stops": [{**s, "weather_checked": False, "weather_risk": None} for s in row["stops"]]}
            missing = {**facts, "days": [row]}
            reply = local_answer(context, missing, "Which stop has the highest weather risk?")
            assert "no matching saved weather" in reply.assistant_message
            assert not reply.highlights.day_ids


@pytest.mark.parametrize(
    "question", ["How long do we drive on Day 2?", "How much driving is there on this day?", "第2天開車多久？"]
)
def test_driving_question_respects_the_requested_day(workspace, question):
    context, facts = workspace
    assert looks_like_plan_question(question)
    result = local_answer(context, facts, question)
    day = context.selected_day if "this day" in question else 2
    assert result.highlights.day_ids == (day,)
    assert str(facts["days"][day - 1]["drive_miles"]) in result.assistant_message
    if "開車" in question:
        assert "4 小時 31 分鐘" in result.assistant_message


@pytest.mark.parametrize(
    "question", ["Which stop has the highest weather risk on Day 4?", "第四天天氣風險最高的是哪一站？"]
)
def test_weather_comparison_stays_on_the_requested_day(workspace, question):
    context, facts = workspace
    assert looks_like_plan_question(question)
    result = local_answer(context, facts, question)
    assert result.highlights.day_ids == (4,)
    assert "Bixby" not in result.assistant_message
    highest = max(facts["days"][3]["stops"], key=lambda stop: stop["weather_risk"])
    assert highest["name"] in result.assistant_message


def test_day_weather_lists_saved_records_without_promising_a_forecast(workspace):
    context, facts = workspace
    reply = local_answer(context, facts, "What is the weather on Day 4?")
    assert reply.highlights.day_ids == (4,)
    for stop in facts["days"][3]["stops"]:
        assert stop["name"] in reply.assistant_message
    assert "not a forecast" in reply.assistant_message
    outside = local_answer(context, facts, "How long do we drive on day 12?")
    assert "outside" in outside.assistant_message
    assert not outside.highlights.day_ids


def test_unqualified_drive_duration_uses_trip_total_instead_of_longest_day(workspace):
    context, facts = workspace
    reply = local_answer(context, facts, "How much driving is there on this trip?")
    assert "Total recorded driving" in reply.assistant_message
    assert str(facts["trip"]["total_drive_miles"]) in reply.assistant_message
    assert not reply.highlights.day_ids


@pytest.mark.parametrize(
    "message",
    [
        "Which stop on my current itinerary best matches my tastes, and why?",
        "Based on my preferences, which stop do you recommend?",
        "按你记得的我的旅行偏好，现有行程里你最推荐哪个景点？请给出理由，不要改动行程。",
        "這趟行程裡，哪一站最適合我？",
    ],
)
def test_personalized_trip_pick_uses_only_checked_stops(workspace, message):
    context, facts = workspace
    assert looks_like_plan_question(message) and is_trip_pick(message)
    profile = TravelProfile(signals={"short_drives": 1}, version="copilot_turn_" + "a" * 32)
    checked = [s for d in facts["days"] for s in d["stops"] if s["weather_checked"] and s["weather_feasible"]]
    failed = next(s for d in facts["days"] for s in d["stops"] if s["weather_feasible"] is False)

    async def parse(**kwargs):
        payload = json.loads(kwargs["input"].split("<trip_facts>\n")[1].split("\n</trip_facts>")[0])
        assert payload["travel_preferences"]["topics"] == {"short_drives": 1}
        assert {o["stop_id"] for o in payload["checked_stops"]} == {s["stop_id"] for s in checked}
        assert all(
            stop["weather_checked"] is True and stop["weather_feasible"] is True for stop in payload["checked_stops"]
        )
        assert failed["name"] not in kwargs["input"]
        # A provider that still highlights an excluded stop must not override the shortlist.
        return SimpleNamespace(
            output_parsed=TripAnswerSchemaV1(
                kind="answer",
                answer=failed["name"],
                stop_ids=[failed["stop_id"]],
                day_ids=[5],
            )
        )

    adapter = OpenAICopilotAdapter(
        model="test", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    assert asyncio.run(preference_reply(adapter, context, profile, message, None)) == (None, None)
    result = asyncio.run(
        answer_plan_question(
            adapter,
            context=context,
            history=(),
            message=message,
            facts=facts,
            profile=profile,
        )
    )
    assert result.state == "answered" and result.highlights.stop_ids[0] in {s["stop_id"] for s in checked}
    assert failed["name"] not in result.assistant_message
    assert profile.signals == {"short_drives": 1} and not profile.ratings


def test_personalized_answer_keeps_catalog_ids_in_map_highlights(workspace):
    context, facts = workspace
    message = "這趟行程裡，哪一站最適合我？"
    stop_id = "yosemite_national_park"

    async def parse(**kwargs):
        return SimpleNamespace(
            output_parsed=TripAnswerSchemaV1(
                kind="answer",
                answer=f"{stop_id}：步道很適合你，全天開車約4小時10分鐘。",
                stop_ids=[stop_id],
                day_ids=[3],
            )
        )

    adapter = OpenAICopilotAdapter(
        model="test", api_key="unused", client=SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    result = asyncio.run(answer_plan_question(adapter, context=context, history=(), message=message, facts=facts))
    assert result.assistant_message == "Yosemite National Park：步道很適合你，全天開車約4小時10分鐘。"
    assert list(result.highlights.stop_ids) == [stop_id]
    assert list(result.highlights.day_ids) == [3]


def test_trip_pick_respects_day_exclusions_and_leaves_other_questions_alone(workspace):
    for other in (
        "What are my travel preferences?",
        "Recommend a nearby beach for my trip.",
        "Which alternative do you recommend for Bixby?",
        "Recommend a 14-day itinerary in Japan.",
        "去日本玩14天",
        "你记得我的旅行偏好吗？",
        "我想让你推荐附近的景点。",
    ):
        assert not is_trip_pick(other)
    context, facts = workspace
    result = asyncio.run(
        answer_plan_question(
            DeterministicCopilotAdapter(),
            context=context,
            history=(),
            message="On Day 5, which stop best matches my tastes?",
            facts=facts,
        )
    )
    assert not result.highlights.stop_ids and "no eligible stop" in result.assistant_message
    stop = dict(facts["days"][0]["stops"][0], weather_checked=False, weather_feasible=None)
    assert not TravelProfile().itinerary_choices([dict(facts["days"][0], stops=[stop])])


@pytest.mark.parametrize(
    "question",
    [
        "Which stops are currently planned for Day 6, and how much time do I have at each?",
        "第六天的景點各停留多久？只算停留時間，總共多少分鐘？",
        "How long do the stops on Day 6 take in total?",
    ],
)
def test_openai_visit_totals_use_the_accepted_stop_rows(workspace, question):
    from types import SimpleNamespace

    context, base = workspace
    facts = {
        **base,
        "days": [
            {
                "day": 6,
                "visit_minutes": 180,
                "drive_minutes": 312,
                "stops": [
                    {"stop_id": context.allowed_stop_ids[0], "name": "Hearst Castle", "visit_minutes": 120},
                    {"stop_id": context.allowed_stop_ids[1], "name": "Downtown", "visit_minutes": 60},
                ],
            }
        ],
    }
    result = asyncio.run(
        answer_plan_question(
            SimpleNamespace(provider_name="openai"),
            context=context,
            history=(),
            message=question,
            facts=facts,
        )
    )
    assert all(value in result.assistant_message for value in ("180", "120", "60", "Hearst Castle", "Downtown"))
    assert "312" not in result.assistant_message
    assert result.highlights.day_ids == (6,)


def test_dialogue_followup_uses_accepted_whole_minutes_and_typed_parameters(workspace):
    from dataclasses import replace

    from itinerary_system.product_app.copilot_answers import TravelTurn, dialogue_edit

    context, facts = workspace
    stop = next(s for d in facts["days"] for s in d["stops"] if s["stop_id"] == "stearns_wharf")
    assert stop["visit_minutes"] == 45
    reading = TravelTurn(
        answer="That gives you time for dinner.",
        action="adjust_minutes",
        target_stop_id=stop["stop_id"],
        day_ids=[6],
        stop_ids=[],
        minutes=30,
        destination_day=None,
        place_name=None,
        radius_km=None,
        requested_topic=None,
        another=False,
        tastes=[],
    )
    result = dialogue_edit(context, reading, facts, "就多留半小時")
    assert result.state == "proposal_ready"
    assert result.intents[0].target_stop_id == stop["stop_id"]
    assert result.intents[0].parameters["duration"] == {
        "mode": "exact",
        "preferred_minutes": 75,
        "minimum_minutes": 75,
        "maximum_minutes": 75,
    }
    assert result.highlights.day_ids == (6,)
    for invalid in ({"target_stop_id": "invented"}, {"minutes": -45}, {"destination_day": 5}):
        assert dialogue_edit(context, reading.model_copy(update=invalid), facts, "more").state == "answered"
    staged = replace(context, draft_operations=({"type": "set_stop_duration", "target": stop["stop_id"]},))
    assert dialogue_edit(staged, reading, facts, "more").state == "answered"


@pytest.mark.parametrize("state", ["eligible", "ineligible", None])
def test_route_comparison_scopes_an_added_stop_to_the_visible_trip(workspace, monkeypatch, state):
    from copy import deepcopy

    from itinerary_system.product_app import copilot_answers as answers

    context, initial = workspace
    facts = deepcopy(initial)
    question = "Could you find different ways to add Point Lobos while keeping our hotels?"
    facts["days"][0]["stops"][0]["name"] = "Point Lobos"
    if state:
        facts["draft_changes"] = [{"type": "replan_trip"}]
        facts["current_preview"] = {
            "status": state,
            "can_accept": state == "eligible",
            "days": [{"day": 1, "stops": [{"name": "UC Berkeley"}]}],
        }

    async def inspect(adapter, payload, history, message, instructions, schema):
        assert message == question and question not in instructions
        assert payload["days"][0]["stops"][0]["name"] == "Point Lobos"
        assert ("compare additions against current_preview.days" in instructions) is (state == "eligible")
        if state:
            assert payload["current_preview"]["days"][0]["stops"][0]["name"] == "UC Berkeley"
        return answers.TravelTurn.model_construct(action="discuss", routes=SimpleNamespace())

    monkeypatch.setattr(answers, "_ask_trip", inspect)
    asyncio.run(answers.read_travel_turn(None, context, (), question, facts, TravelProfile()))


def test_dialogue_separates_accepted_draft_and_preview_and_omits_private_map_data(workspace):
    from dataclasses import replace

    from itinerary_system.product_app.copilot_answers import draft_facts

    context, _ = workspace
    context = replace(
        context,
        draft_operations=(
            {
                "type": "add_custom_waypoint",
                "target": "opaque",
                "parameters": {
                    "name": "Monterey",
                    "day": 6,
                    "raw_coordinate": "private",
                    "snap_preview_id": "secret",
                },
            },
        ),
    )
    proposal = {
        "parent_plan_id": context.accepted_plan_id,
        "acceptance_eligible": False,
        "repair": {"changed": {"lodging_change_count": 0}},
        "geography_plan": {
            "stops": {"features": [{"properties": {"day": 6, "name": "Monterey", "visit_duration_minutes": 75}}]},
            "validated_legs": {
                "features": [
                    {
                        "properties": {
                            "day": 6,
                            "duration_s": 7200,
                            "destination_id": "hotel_milo",
                        }
                    }
                ]
            },
        },
    }
    facts = draft_facts(context, proposal)
    assert facts["draft_changes"] == [{"type": "add_custom_waypoint", "day": 6, "target": "Monterey"}]
    assert facts["current_preview"]["lodging_change_count"] == 0
    assert facts["current_preview"]["days"][0]["drive_minutes"] == 120
    assert facts["current_preview"]["days"][0]["stops"][0]["weather_checked"] is False
    assert "private" not in str(facts) and "secret" not in str(facts)
    assert "current_preview" not in draft_facts(context, {**proposal, "parent_plan_id": "old"})
    geo = proposal["geography_plan"]
    geo["coverage"] = {"complete": True}
    geo["validated_legs"]["features"] = [
        {"properties": {"day": 5, "duration_s": 367 * 60 + 20}},
        {"properties": {"day": 6, "duration_s": 295 * 60 + 20}},
    ]
    proposal["repair"]["plan_assessment"] = {"weather": {"mean": 0.1975, "mean_change": -0.085}}
    preview = draft_facts(context, proposal, {"total_drive_minutes": 622})["current_preview"]
    assert preview["total_drive_minutes"] == 663 and preview["drive_change_minutes"] == 41
    assert preview["weather_mean"] == 0.1975 and preview["weather_mean_change"] == -0.085


def test_day_visit_edits_clarify_only_when_draft_changes_that_days_stops(workspace):
    from dataclasses import replace

    from itinerary_system.product_app.copilot import explicit_visit_change

    context, _ = workspace

    def change(kind, target, **parameters):
        draft = ({"type": kind, "target": target, "parameters": parameters},)
        return explicit_visit_change(
            replace(context, draft_operations=draft), "Set every visit on Day 4 to 60 minutes."
        )

    assert change("remove_stop", "sequoia_national_park").state == "clarification_required"
    assert change("set_stop_day", "yosemite_national_park", day=4).state == "clarification_required"
    assert change("remove_stop", "yosemite_national_park").state == "proposal_ready"


def test_visit_ceiling_uses_only_the_matching_evaluated_day_before_rounding():
    from itinerary_system.product_app.copilot_answers import _elapsed_facts

    plan = {"plan_id": "day-trip", "content_hash": "this-route"}
    check = {
        "plan_id": plan["plan_id"],
        "plan_content_hash": plan["content_hash"],
        "metrics": {"day_4_total_minutes": 724.035, "day_4_visit_minutes": 120.0, "day_4_limit_minutes": 720.0},
    }
    assessment = {"certificate": check}
    assert _elapsed_facts(plan, assessment, 4, []) == {"same_route_visit_ceiling_minutes": 115}
    assert not _elapsed_facts(plan, assessment, 3, [])
    assert not _elapsed_facts({**plan, "content_hash": "other"}, assessment, 4, [])
    assert not _elapsed_facts({**plan, "plan_id": "other"}, assessment, 4, [])
    check["metrics"]["day_4_limit_minutes"] = None
    assert not _elapsed_facts(plan, assessment, 4, [])


def test_dialogue_requires_both_subject_and_reaction_in_the_current_message():
    from types import SimpleNamespace

    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import PreferenceEvent, dialogue_evidence

    evidence = TasteEvidence(
        topic="coast",
        sentiment="like",
        quote="海邊總能吹一下午風",
        source="experience",
        subject="海邊",
        reaction="總能吹一下午風",
    )
    explicit = TasteEvidence(
        topic="culture",
        sentiment="dislike",
        quote="我不愛博物館",
        source="stated",
        subject="博物館",
        reaction="不愛",
    )
    reading = SimpleNamespace(tastes=[evidence, explicit])
    event = dialogue_evidence(reading, "我不愛博物館，在海邊總能吹一下午風。你怎麼建議")
    assert event == PreferenceEvent(signals={"culture": -1}, experience={"coast": 1})
    assert dialogue_evidence(reading, "給它再多半小時") is None
    evidence.quote = "給它再多半小時"
    assert dialogue_evidence(reading, evidence.quote) is None


@pytest.mark.parametrize(
    "message,quote,subject,reaction",
    [
        (
            "Day 3 needs a different stop. Could we visit a museum about local history?",
            "visit a museum",
            "museum",
            "visit",
        ),
        ("I'd like to see a museum on Day 2.", "like to see a museum", "museum", "like"),
        ("第三天可以去博物馆吗？", "去博物馆", "博物馆", "去"),
        ("想參觀歷史博物館。", "參觀歷史博物館", "歷史博物館", "參觀"),
    ],
)
def test_a_venue_request_is_not_a_standing_taste_even_when_the_model_reports_one(message, quote, subject, reaction):
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    request = TasteEvidence(
        topic="culture",
        source="stated",
        sentiment="like",
        subject=subject,
        quote=quote,
        reaction=reaction,
    )
    taste = TasteEvidence(
        topic="coast",
        source="stated",
        sentiment="like",
        subject="coast",
        quote="I love the coast",
        reaction="love",
    )
    assert dialogue_evidence(SimpleNamespace(tastes=[request]), message) is None
    event = dialogue_evidence(SimpleNamespace(tastes=[request, taste]), message + " I love the coast.")
    assert event.signals == {"coast": 1} and not event.interests


def test_clipped_quotes_cannot_turn_temporary_or_companion_tastes_into_account_memory():
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    tastes = [
        TasteEvidence(
            source="stated",
            topic="other",
            subject=subject,
            quote=quote,
            sentiment="like",
            reaction=verb,
        )
        for subject, quote, verb in (
            ("an indoor museum", "I'd rather visit an indoor museum", "rather"),
            ("shopping", "loves shopping", "loves"),
            ("quiet morning walks", "I love quiet morning walks", "love"),
        )
    ]
    message = (
        "Just for today I'd rather visit an indoor museum. My friend loves shopping but I love quiet morning walks."
    )
    event = dialogue_evidence(SimpleNamespace(tastes=tastes), message)
    assert event.interests == {"quiet morning walks": 1}


def test_pointing_at_a_pick_is_not_a_permanent_interest():
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import Offer, dialogue_evidence, reaction_event

    quote = "That harbor sounds too busy for my taste."
    item = TasteEvidence(
        topic="other", source="stated", subject="that harbor", sentiment="dislike", reaction="too busy", quote=quote
    )
    reading = SimpleNamespace(tastes=[item], pick_response=None)
    message = quote + " Could we try something else nearby?"
    assert dialogue_evidence(reading, message) is None
    offer = Offer(
        place_id="harbor", day=6, plan_id="plan", focus="pier", features=[0.0] * 5, name="Santa Barbara Harbor"
    )
    profile = TravelProfile(latest=("copilot_turn_" + "a" * 32, offer))
    assert reaction_event(profile, "plan", reading, message, None).reaction.value == -1
    assert reaction_event(profile, "different", reading, message, None) is None
    offer.name = "East Beach"
    assert reaction_event(profile, "plan", reading, message, None) is None


def test_explicit_long_drive_aversion_overrides_inverted_model_sign():
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    item = TasteEvidence(
        topic="short_drives",
        source="stated",
        subject="long drives",
        sentiment="dislike",
        reaction="avoid",
        quote="I usually avoid long drives",
    )
    assert dialogue_evidence(SimpleNamespace(tastes=[item]), item.quote).signals == {"short_drives": 1}


def test_shared_reaction_needs_a_contiguous_list_with_the_same_speaker():
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    first = TasteEvidence(
        topic="culture",
        source="stated",
        subject="old buildings",
        sentiment="like",
        reaction="love",
        quote="We love old buildings",
    )
    second = first.model_copy(update={"subject": "street art", "quote": "street art"})
    reading = SimpleNamespace(tastes=[first, second])
    result = dialogue_evidence(reading, "We love old buildings and street art.")
    assert result.interests == {"old buildings": 1, "street art": 1} and not result.signals
    for text in ("We love old buildings and hate street art.", "We love old buildings. Friends like street art."):
        assert dialogue_evidence(reading, text).interests == {"old buildings": 1}


def test_scoped_dislike_never_downranks_a_whole_topic_and_can_be_corrected():
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    def record(quote, reaction, sentiment, label):
        taste = TasteEvidence(
            subject="indoor museums",
            topic="culture",
            quote=quote,
            reaction=reaction,
            sentiment=sentiment,
            specific_interest=label,
            source="stated",
        )
        return dialogue_evidence(SimpleNamespace(tastes=[taste]), quote)

    profile = TravelProfile()
    event = record("I avoid indoor museums", "avoid", "dislike", "indoor museums")
    assert not event.signals and not event.experience
    profile.learn_topics(event)
    assert not profile.matching_interests({"name": "Street Art Walk", "place_categories": ["culture"]})
    point = {"name": "Indoor Museum", "place_categories": ["culture"]}
    assert profile.matching_interests(point) == {"indoor museums": -1}
    assert record("Just for today I prefer indoor museums", "prefer", "like", "indoor museums") is None
    profile.learn_topics(record("Actually I now love indoor museums", "love", "like", "indoor museums"))
    assert profile.matching_interests(point) == {"indoor museums": 1}


def test_personal_fit_can_include_a_map_visit_without_relabeling_its_weather():
    from types import SimpleNamespace

    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.service_places import COAST_VISITS
    from itinerary_system.product_app.travel_preferences import dialogue_evidence

    phrase = "Campus architecture is my favorite part of traveling."
    taste = TasteEvidence(
        topic="culture",
        sentiment="like",
        quote=phrase,
        subject="Campus architecture",
        reaction="my favorite",
        source="stated",
        specific_interest="Campus architecture",
    )
    event = dialogue_evidence(SimpleNamespace(tastes=[taste]), phrase)
    assert event.interests == {"campus architecture": 1}
    taste.specific_interest = "opera houses"
    assert not dialogue_evidence(SimpleNamespace(tastes=[taste]), phrase).interests
    taste.quote = '"Campus architecture is my favorite part of traveling."'
    taste.subject = "campus architecture"
    taste.specific_interest = "campus architecture"
    taste.reaction = "my favorite ... traveling"
    assert dialogue_evidence(SimpleNamespace(tastes=[taste]), phrase).interests == event.interests
    taste.subject, taste.reaction, taste.quote = "校园里的老建筑", "喜欢", "喜欢看老建筑"
    taste.specific_interest = "校园建筑"
    assert dialogue_evidence(SimpleNamespace(tastes=[taste]), "我喜欢看老建筑，最喜欢校园建筑。").interests == {
        "校园建筑": 1
    }
    assert not dialogue_evidence(SimpleNamespace(tastes=[taste]), "我喜欢看老建筑。朋友最喜欢校园建筑。")
    assert not dialogue_evidence(SimpleNamespace(tastes=[taste]), "我喜欢看老建筑，但是不喜欢校园建筑。")
    profile = TravelProfile()
    profile.learn_topics(event)
    campus = COAST_VISITS["uc_berkeley"]
    stops = [
        dict(
            stop_id="park",
            name="Park",
            place_categories=["nature"],
            weather_checked=True,
            weather_feasible=True,
            visit_minutes=45,
        ),
        dict(
            stop_id="map",
            name=campus["name"],
            place_categories=campus["place_categories"],
            weather_checked=False,
            weather_feasible=None,
            visit_minutes=90,
        ),
    ]
    stops.append(dict(stops[1], stop_id="conflict", weather_checked=True, weather_feasible=False))
    days = [dict(day=2, drive_minutes=120, stops=stops)]
    assert [r["stop_id"] for r in profile.itinerary_choices(days)] == ["park"]
    advice = profile.itinerary_choices(days, include_unchecked=True)
    assert [r["stop_id"] for r in advice] == ["map", "park"]
    assert not advice[0]["weather_checked"] and advice[0]["weather_feasible"] is None


def test_open_interests_are_bounded_reversible_and_independent_from_five_scores():
    from types import SimpleNamespace

    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import (
        PreferenceEvent,
        SavedPreferences,
        TravelProfile,
        dialogue_evidence,
    )

    profile = TravelProfile()
    text = "我總是喜歡逛獨立書店。請把第六天的碼頭多留半小時。"
    evidence = TasteEvidence(
        topic="other",
        subject="獨立書店",
        reaction="喜歡",
        quote="我總是喜歡逛獨立書店",
        source="stated",
        sentiment="like",
    )
    event = dialogue_evidence(SimpleNamespace(tastes=[evidence]), text)
    assert event.interests == {"獨立書店": 1} and not event.signals
    turn = SimpleNamespace(
        turn_id="copilot_turn_" + "a" * 32,
        state="completed",
        completed_at="2026-12-13T12:00:00Z",
        preference_event=event.model_dump(),
    )
    assert profile.observe(turn)
    saved = profile.snapshot(turn.completed_at).model_dump_json()
    assert SavedPreferences.model_validate_json(saved).interests == event.interests
    assert text not in saved and evidence.quote not in saved
    profile.learn_topics(PreferenceEvent(interests={"獨立書店": -1}))
    assert profile.summary()["interests"] == {"獨立書店": -1}
    turn.preference_event = PreferenceEvent(reset=True).model_dump()
    assert profile.observe(turn)
    assert not profile.interests


@pytest.mark.parametrize("has_match", [True, False])
def test_nearby_match_only_receives_the_place_part_of_a_mixed_question(workspace, has_match):
    from itinerary_system.product_app.copilot_answers import NearbyMatch
    from itinerary_system.product_app.travel_preferences import nearby_reply

    context, _ = workspace
    captured = []

    async def parse(**kwargs):
        captured.append(kwargs["input"])
        reply = NearbyMatch(index=0 if has_match else None, explanation="可以考慮海濱散步。")
        return SimpleNamespace(output_parsed=reply)

    async def inventory(day, radius, area):
        return {
            "poi_predictions": [
                {
                    "place_id": "pier",
                    "name": "Waterfront Pier",
                    "place_categories": ["pier"],
                    "distance_from_focus_km": 1.2,
                    "interest_probability_mean": 0.7,
                }
            ]
            if has_match
            else [],
            "search_context": {"stop_id": "stearns_wharf", "name": "Stearns Wharf"},
            "place_data": {"status": "bundled_fallback"},
        }

    adapter = SimpleNamespace(
        model="test",
        timeout_seconds=5,
        _require_client=lambda: SimpleNamespace(responses=SimpleNamespace(parse=parse)),
    )
    result, event = asyncio.run(
        nearby_reply(
            context,
            TravelProfile(),
            "海灘排了多久？附近有別的海濱散步區嗎？",
            inventory,
            6,
            5,
            "visitor_area",
            False,
            "coast",
            None,
            adapter=adapter,
            criteria="海濱散步區",
        )
    )
    assert len(captured) == 1 and "海濱散步區" in captured[0] and "排了多久" not in captured[0]
    assert "可以考慮海濱散步" in result.assistant_message
    if has_match:
        assert event.offer.name == "Waterfront Pier"
    else:
        assert event is None


def _nearby_run(context, *, places, radius=1, found=True, criteria="art museum"):
    """One nearby request with a model and a public search; returns the reply and both counts."""
    from itinerary_system.product_app.copilot_answers import NearbyMatch, answered
    from itinerary_system.product_app.travel_preferences import nearby_reply

    model, web = [], []

    async def parse(**kwargs):
        model.append(json.loads(kwargs["input"].split("<trip_facts>")[1].split("</trip_facts>")[0])["options"])
        reply = NearbyMatch(index=0 if places else None, explanation="No museum is listed; try the old town.")
        return SimpleNamespace(output_parsed=reply)

    async def inventory(*_):
        return {
            "poi_predictions": [
                dict(
                    place_id=name,
                    name=name,
                    place_categories=["museum"],
                    distance_from_focus_km=0.6,
                    interest_probability_mean=0.8,
                )
                for name in places
            ],
            "search_context": {"stop_id": "stearns_wharf", "name": "Stearns Wharf"},
            "place_data": {"status": "bundled_fallback"},
        }

    async def search(event):
        web.append(event)
        return (answered(context, "The Museum of Contemporary Art is on State Street."), event) if found else None

    adapter = SimpleNamespace(
        model="test", timeout_seconds=5, _require_client=lambda: SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )
    result, event = asyncio.run(
        nearby_reply(
            context,
            TravelProfile(),
            "Is there an art museum nearby?",
            inventory,
            6,
            radius,
            "visitor_area",
            False,
            None,
            None,
            adapter=adapter,
            criteria=criteria,
            search=search,
        )
    )
    return result.assistant_message, event, len(model), len(web)


def test_an_empty_local_list_is_searched_before_the_model_is_asked_about_nothing(workspace):
    # The model was asked to match an empty list, and the search result then replaced its reply.
    context, _ = workspace
    text, event, model, web = _nearby_run(context, places=[])
    assert "Museum of Contemporary Art" in text and event is None
    assert (model, web) == (0, 1)
    # The search found nothing: the model still gives its general suggestion, once, and the
    # search is not repeated after it.
    text, event, model, web = _nearby_run(context, places=[], found=False)
    assert "try the old town" in text and event is None
    assert (model, web) == (1, 1)


def test_local_places_are_still_ranked_by_the_model_and_an_offer_needs_no_search(workspace):
    context, _ = workspace
    text, event, model, web = _nearby_run(context, places=["City Art Museum"])
    assert event.offer.name == "City Art Museum" and "Museum of Contemporary Art" not in text
    assert (model, web) == (1, 0)


@pytest.mark.parametrize("radius", [0, 35])
def test_a_radius_the_traveler_must_correct_is_not_searched(workspace, radius):
    # 35 km already needed a new radius from the traveler, and a public search still ran.
    context, _ = workspace
    text, event, model, web = _nearby_run(context, places=[], radius=radius)
    assert "Choose a radius from 1 to 25 km" in text and event is None
    assert (model, web) == (0, 0)


def test_reranking_gets_only_relevant_reactions_and_general_picks_avoid_repeats(workspace):
    from itinerary_system.product_app.copilot_answers import NearbyMatch
    from itinerary_system.product_app.travel_preferences import RatedPlace, nearby_reply

    context, _ = workspace
    names = ["Harbor", "Shoreline Park", "Other trip"]
    profile = TravelProfile(interests={"watching boats": 1})
    for name, sign in zip(names, (-1, 1, 1), strict=True):
        place = RatedPlace(place_id=name, name=name, reward=sign, via_chat=True, features=[0.0] * 5)
        profile.ratings.append((place, sign))

    captured = []

    async def parse(**kwargs):
        captured.append(json.loads(kwargs["input"].split("<trip_facts>")[1].split("</trip_facts>")[0])["options"])
        return SimpleNamespace(output_parsed=NearbyMatch(index=0, explanation="On the water."))

    async def inventory(*_):
        return {
            "poi_predictions": [
                dict(
                    place_id=name,
                    name=name,
                    place_categories=["outdoor"],
                    distance_from_focus_km=1.0,
                    interest_probability_mean=0.8,
                )
                for name in names[:2]
            ],
            "search_context": {"stop_id": "pier", "name": "Pier"},
            "place_data": {"status": "bundled_fallback"},
        }

    adapter = SimpleNamespace(
        model="test", timeout_seconds=5, _require_client=lambda: SimpleNamespace(responses=SimpleNamespace(parse=parse))
    )

    def choose(criteria, basis=None):
        _, event = asyncio.run(
            nearby_reply(
                context,
                profile,
                "Near the pier",
                inventory,
                6,
                5,
                "visitor_area",
                False,
                None,
                None,
                adapter=adapter,
                criteria=criteria,
                basis=basis,
            )
        )
        return event.offer.name if event else None

    assert choose(None) == "Shoreline Park"
    assert choose("watching boats", "personalized") == "Shoreline Park"
    assert choose(None, "prior_positive") == "Shoreline Park"
    assert not captured
    assert choose("a harbor") == "Harbor"
    assert [(row[1], row[-1]) for row in captured.pop()] == [("Harbor", -1), ("Shoreline Park", 1)]
    names[:] = ["Harbor"]
    assert choose(None, "prior_positive") is None
    assert choose(None) == "Harbor"
    assert [(row[1], row[-1]) for row in captured.pop()] == [("Harbor", -1)]


def test_optional_visits_follow_route_geometry_and_accepted_overnights(workspace):
    from itinerary_system.product_app.copilot_answers import _possible_detours

    _, facts = workspace
    gaps = {row["optional_visit"]: row for row in facts["possible_detours_not_scheduled"]}
    castle = gaps["Hearst Castle · Visitor Center"]
    assert castle["suggested_day"] == 6
    assert (castle["after"], castle["before"]) == ("Portola Hotel Monterey", "Stearns Wharf")
    assert castle["overnight"] == "Hotel Milo Santa Barbara"
    assert gaps["Elephant Seal Vista Point"]["suggested_day"] == 6
    assert gaps["Santa Barbara · Downtown"]["suggested_day"] == 6
    assert gaps["Channel Islands · Ventura Harbor ferry"]["suggested_day"] == 7

    # A changed route and hotel must override both the original day and the map's focus.
    leg = {
        "properties": {"day": 2, "origin_id": "hotel", "destination_id": "pier"},
        "geometry": {"type": "LineString", "coordinates": [[-121.9, 36.6], [-119.7, 34.4]]},
    }
    plan = {"validated_legs": {"features": [leg]}}
    day = {"day": 2, "lodging": "Changed hotel", "stops": [{"stop_id": "pier", "name": "Harbor"}]}
    moved = _possible_detours(plan, [day])
    assert moved and all(row["suggested_day"] == 2 and row["overnight"] == "Changed hotel" for row in moved)
    assert all(row["before"] == "Harbor" for row in moved)
    day["stops"].append({"stop_id": "visit", "name": castle["optional_visit"]})
    assert not any(row["optional_visit"] == castle["optional_visit"] for row in _possible_detours(plan, [day]))
    leg["geometry"]["coordinates"][0] = [None, None]
    assert _possible_detours(plan, [day]) == []
