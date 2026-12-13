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
