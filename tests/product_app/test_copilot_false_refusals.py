"""Messages the local guards refused although they carried one clear request.

Found by the 2026-11-26 message probe (.duck/reports/2026-11-26-probe.md).
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from itinerary_system.product_app.copilot import (
    CopilotIntentV1,
    CopilotInterpretationV1,
    DeterministicCopilotAdapter,
    explicit_visit_change,
    is_stop_removal_request,
    known_place_clarification,
    request_semantic_guard,
)
from itinerary_system.product_app.openai_copilot import _canonicalize_provider_copy
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.service import ProductService

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def context(tmp_path_factory):
    service = ProductService(
        ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
        tmp_path_factory.mktemp("copilot_false_refusals"),
        copilot=DeterministicCopilotAdapter(),
    )
    session, _, _ = service.create_session(service.registry.default.run_id)
    return service.copilot_context(session)


@pytest.mark.parametrize(
    "message",
    (
        "I don't want to remove Kings Canyon, just make it shorter.",
        "I do not want to remove Kings Canyon National Park, but shorten it to 90 minutes",
        "Don't skip Kings Canyon, only make it shorter",
    ),
)
def test_negated_removal_does_not_block_the_real_edit(context, message):
    guarded = request_semantic_guard(context, message)
    assert guarded is None or guarded.state == "proposal_ready", guarded
    assert not is_stop_removal_request(message)


def test_negated_removal_alone_still_proposes_keep_stop(context):
    guarded = request_semantic_guard(context, "I don't want to remove Kings Canyon National Park")
    assert guarded is not None and guarded.state == "proposal_ready"
    assert [intent.type for intent in guarded.intents] == ["keep_stop"]


def test_real_removal_next_to_another_edit_is_resolved_per_clause(context):
    combined = request_semantic_guard(
        context,
        "Remove Stanford University Main Quad and move Kings Canyon National Park to day 5",
    )
    assert combined is not None and combined.state == "proposal_ready", combined
    assert [intent.type for intent in combined.intents] == ["remove_stop", "move_day"]
    assert combined.intents[0].target_stop_id == "stanford_university_main_quad"
    # A clause that is still missing a value asks; the removal is not refused.
    vague = request_semantic_guard(context, "Remove Stanford University Main Quad and make Kings Canyon shorter")
    assert vague is not None and vague.state == "clarification_required"
    assert "not enabled" not in vague.assistant_message


@pytest.mark.parametrize(
    "message",
    (
        "Remove Stanford University Main Quad",
        "I do not want to visit Stanford University Main Quad",
        "Drop Stanford University Main Quad from the trip",
        "Skip Stanford University Main Quad",
    ),
)
def test_single_removal_becomes_one_remove_stop_intent(context, message):
    guarded = request_semantic_guard(context, message)
    assert guarded is not None and guarded.state == "proposal_ready", guarded
    assert [(intent.type, intent.target_stop_id) for intent in guarded.intents] == [
        ("remove_stop", "stanford_university_main_quad")
    ]
    assert "Your trip changes only after you accept" in guarded.assistant_message


@pytest.mark.parametrize(
    "message",
    (
        "Not visit Yosemite",
        "Don't visit Yosemite",
        "Let's not go to Yosemite",
        "优胜美地不去",
        "不要去優勝美地",
        "不去优胜美地国家公园",
        "Skip day 3 stop 1",
        "第3天第1站不去",
    ),
)
def test_skip_visit_uses_the_named_day_even_when_another_day_is_open(context, message):
    guarded = request_semantic_guard(replace(context, selected_day=5), message)
    assert [(i.type, i.target_stop_id) for i in guarded.intents] == [("remove_stop", "yosemite_national_park")]
    assert "3" in guarded.assistant_message


@pytest.mark.parametrize("message", ("斯坦福不去", "Skip Stanford", "别去斯坦福大学了", "史丹佛大學不去"))
def test_skip_campus_by_short_name(context, message):
    result = explicit_visit_change(context, message)
    assert [(i.type, i.target_stop_id) for i in result.intents] == [("remove_stop", "stanford_university_main_quad")]


@pytest.mark.parametrize(
    "message",
    (
        "那斯坦福也不去了",
        "我这次就不去斯坦福了",
        "帮我把斯坦福从行程里删掉吧",
        "Let's skip Stanford too",
        "I'd rather skip Stanford",
        "Also skip Stanford",
    ),
)
def test_follow_up_preserves_the_other_skip(context, message):
    previous = {"type": "remove_stop", "target": "yosemite_national_park", "parameters": {}}
    result = explicit_visit_change(replace(context, draft_operations=(previous,)), message)
    assert [(i.type, i.target_stop_id) for i in result.intents] == [
        ("remove_stop", "yosemite_national_park"),
        ("remove_stop", "stanford_university_main_quad"),
    ]


@pytest.mark.parametrize(
    "message",
    (
        "优胜美地还是去吧",
        "把优胜美地加回来",
        "Actually, keep Yosemite",
        "Don't skip Yosemite",
    ),
)
def test_changing_mind_revises_only_the_named_visit(context, message):
    draft = tuple(
        {"type": "remove_stop", "target": target, "parameters": {}}
        for target in ("stanford_university_main_quad", "yosemite_national_park")
    )
    result = explicit_visit_change(replace(context, draft_operations=draft), message)
    assert [(i.type, i.target_stop_id) for i in result.intents] == [
        ("remove_stop", "stanford_university_main_quad"),
        ("keep_stop", "yosemite_national_park"),
    ]


def test_change_of_mind_preserves_chosen_weather_swap(context):
    draft = (
        {"type": "remove_stop", "target": "yosemite_national_park", "parameters": {}},
        {
            "type": "replace_nearby",
            "target": "bixby_creek_bridge_viewpoint",
            "parameters": {"candidate_id": "pfeiffer_big_sur_state_park"},
        },
    )
    result = explicit_visit_change(replace(context, draft_operations=draft), "优胜美地还是去吧")
    assert [(i.type, i.target_stop_id, i.candidate_id) for i in result.intents] == [
        ("keep_stop", "yosemite_national_park", None),
        ("replace_nearby", "bixby_creek_bridge_viewpoint", "pfeiffer_big_sur_state_park"),
    ]
    assert "Pfeiffer" in result.assistant_message


def test_mixed_visit_decisions_are_atomic(context):
    for message in ("斯坦福不去，优胜美地保留", "Skip Stanford but keep Yosemite"):
        result = explicit_visit_change(context, message)
        assert [i.type for i in result.intents] == ["remove_stop", "keep_stop"]
    for message in ("Skip Yosemite but keep Yosemite", "斯坦福不去，保留斯坦福"):
        assert explicit_visit_change(context, message).state == "clarification_required"
    for message in ("斯坦福不去，酒店也换了吧", "Skip Stanford and keep nowhere", "我还没想好要不要去斯坦福"):
        assert explicit_visit_change(context, message) is None


@pytest.mark.parametrize(
    "message",
    (
        "Skip Stanford and Yosemite",
        "Skip Stanford, Yosemite",
        "斯坦福和优胜美地都不去",
        "斯坦福不去，优胜美地也不去",
    ),
)
def test_skip_two_visits_as_one_request(context, message):
    result = explicit_visit_change(context, message)
    assert [(i.type, i.target_stop_id) for i in result.intents] == [
        ("remove_stop", "stanford_university_main_quad"),
        ("remove_stop", "yosemite_national_park"),
    ]


def test_explicit_skip_rejects_ambiguous_or_partial_targets(context):
    for message in ("Don't skip Yosemite", "别删优胜美地", "不要跳过斯坦福"):
        assert explicit_visit_change(context, message).intents[0].type == "keep_stop"
    for message in (
        "Skip Yosemite if it rains",
        "如果下雨就不去斯坦福",
        "Skip Stanford and unknown",
        "Not visit Yosemite on day 2",
        "Don't visit Yosemite for 45 minutes",
        "不去优胜美地的话会省多久",
        "Skip day 3 stop 9",
        "Skip this stop",
    ):
        result = explicit_visit_change(replace(context, selected_stop_id=None), message)
        assert result is None or result.state == "clarification_required"
    current = replace(context, selected_stop_id="yosemite_national_park")
    assert explicit_visit_change(current, "Skip this stop").intents[0].target_stop_id == current.selected_stop_id
    duplicate = dict(next(row for row in context.known_places if row["place_id"] == "stanford_university_main_quad"))
    duplicate["aliases"] = ("Yosemite",)
    assert (
        explicit_visit_change(replace(context, known_places=(*context.known_places, duplicate)), "Skip Yosemite")
        is None
    )


@pytest.mark.parametrize(
    "message",
    (
        "Could we visit Monterey instead of Bixby?",
        "Visit Monterey rather than Bixby Creek Bridge Viewpoint",
    ),
)
def test_instead_of_is_one_swap_not_two_places(context, message):
    guarded = request_semantic_guard(context, message)
    assert guarded is None or "multiple places" not in guarded.assistant_message


def test_two_places_without_a_swap_still_ask_which_one(context):
    for message in ("Visit Monterey and Bixby Creek Bridge Viewpoint", "Visit Monterey, Bixby Creek Bridge Viewpoint"):
        guarded = request_semantic_guard(context, message)
        assert guarded is not None and guarded.state == "clarification_required", message


def test_unvalidated_swap_explains_the_route_gap(context):
    message = "Could we visit Monterey instead of Bixby Creek Bridge Viewpoint?"
    copy = known_place_clarification(context, message)
    assert copy is not None
    assistant_message, question = copy
    assert "Monterey" in question and "Bixby Creek Bridge Viewpoint" in question
    assert "not validated" in question
    refused = CopilotInterpretationV1(
        state="unsupported",
        assistant_message="x",
        intents=(CopilotIntentV1(type="unsupported_request"),),
    )
    result = _canonicalize_provider_copy(refused, context=context, message=message)
    assert result.state == "clarification_required" and "Monterey" in result.assistant_message


def test_provider_question_about_minutes_is_kept(context):
    question = "How many minutes should Kings Canyon National Park be set to?"
    asked = CopilotInterpretationV1(
        state="clarification_required",
        assistant_message="x",
        intents=(CopilotIntentV1(type="request_clarification", clarification_question=question),),
    )
    message = "I don't want to remove Kings Canyon, just make it shorter."
    result = _canonicalize_provider_copy(asked, context=context, message=message)
    assert result.assistant_message == question + " Nothing was changed."


def test_place_named_as_a_day_label_is_not_a_place_request(context):
    assert known_place_clarification(context, "Make the Big Sur day shorter") is None
    assert known_place_clarification(context, "Add Big Sur on day 5") is not None


def test_not_driving_so_much_asks_for_the_daily_cap(context):
    guarded = request_semantic_guard(context, "I'd rather not drive so much on the Big Sur day.")
    assert guarded is not None and guarded.state == "clarification_required"
    assert "maximum daily driving time" in guarded.assistant_message
    assert "discovery catalog" not in guarded.assistant_message
