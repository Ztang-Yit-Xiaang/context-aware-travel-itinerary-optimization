from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest

from itinerary_system.product_app.copilot import (
    CopilotAdapter,
    CopilotContractError,
    DeterministicCopilotAdapter,
    validate_copilot_interpretation,
)
from itinerary_system.product_app.models import (
    CopilotContextV1,
    CopilotHighlightsV1,
    CopilotIntentV1,
    CopilotInterpretationV1,
)


def context() -> CopilotContextV1:
    return CopilotContextV1(
        run_id="run_demo",
        trip_id="trip_demo",
        session_id="session_demo",
        session_revision=3,
        accepted_plan_id="plan_original",
        selected_day=2,
        selected_stop_id="stop_a",
        selected_segment_id="segment_a_b",
        selected_candidate_id="candidate_b",
        selected_alternative_id=None,
        draft_operations=(),
        evaluated_proposal=None,
        allowed_stop_ids=("stop_a", "stop_b"),
        allowed_candidate_ids=("candidate_b",),
        allowed_days=(1, 2, 3),
        allowed_segment_ids=("segment_a_b",),
    )


def test_deterministic_adapter_satisfies_async_typed_protocol() -> None:
    adapter: CopilotAdapter = DeterministicCopilotAdapter()

    interpretation = asyncio.run(
        adapter.interpret(
            context=context(),
            history=(),
            message="Review a safer weather repair",
        )
    )

    assert adapter.provider_name == "deterministic"
    assert interpretation.state == "proposal_ready"
    assert interpretation.intents == (
        CopilotIntentV1(
            type="review_registered_repair",
            preference="reduce_contextual_risk",
        ),
    )
    assert interpretation.highlights == CopilotHighlightsV1(
        day_ids=(2,),
        stop_ids=("stop_a",),
        segment_ids=("segment_a_b",),
        candidate_ids=("candidate_b",),
    )
    assert "deterministic adapter" in interpretation.assistant_message
    assert "nothing was activated" not in interpretation.assistant_message


def test_deterministic_states_are_safe_and_explicit() -> None:
    adapter = DeterministicCopilotAdapter()

    empty = asyncio.run(adapter.interpret(context=context(), history=(), message="   "))
    booking = asyncio.run(
        adapter.interpret(
            context=context(),
            history=(),
            message="Cancel reservation",
        )
    )
    removal = asyncio.run(
        adapter.interpret(
            context=context(),
            history=(),
            message="I do not want to go to Stearns Wharf.",
        )
    )
    too_large = asyncio.run(
        adapter.interpret(
            context=context(),
            history=(),
            message="x" * 2_001,
        )
    )

    assert empty.state == "clarification_required"
    assert empty.intents[0].type == "request_clarification"
    assert booking.state == "permission_required"
    assert booking.permission == "external_booking_change"
    assert booking.intents == (CopilotIntentV1(type="external_action_not_supported"),)
    assert "will not be executed" in booking.assistant_message
    assert removal.state == "unsupported"
    assert removal.intents == (CopilotIntentV1(type="unsupported_request"),)
    assert "Removing or excluding" in removal.assistant_message
    assert too_large.state == "failed"
    assert too_large.intents == ()


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("Keep this stop", CopilotIntentV1(type="keep_stop", target_stop_id="stop_a")),
        ("Lock it", CopilotIntentV1(type="lock_stop", target_stop_id="stop_a")),
        (
            "Mark it flexible",
            CopilotIntentV1(type="mark_flexible", target_stop_id="stop_a"),
        ),
        (
            "Move it to day 3",
            CopilotIntentV1(type="move_day", target_stop_id="stop_a", destination_day=3),
        ),
        (
            "Replace it with the selected candidate",
            CopilotIntentV1(
                type="replace_nearby",
                target_stop_id="stop_a",
                candidate_id="candidate_b",
            ),
        ),
        (
            "Add the selected candidate",
            CopilotIntentV1(
                type="add_candidate",
                destination_day=2,
                candidate_id="candidate_b",
            ),
        ),
        (
            "Reduce route driving",
            CopilotIntentV1(type="route_feedback", preference="reduce_driving"),
        ),
    ],
)
def test_deterministic_operations_are_typed_without_activation(
    message: str,
    expected: CopilotIntentV1,
) -> None:
    result = asyncio.run(
        DeterministicCopilotAdapter().interpret(
            context=context(),
            history=(),
            message=message,
        )
    )

    assert result.state == "proposal_ready"
    assert result.intents == (expected,)
    assert "nothing was activated automatically" in result.assistant_message


def test_named_operation_highlights_resolved_stop_instead_of_prior_selection() -> None:
    named_context = replace(
        context(),
        known_places=(
            {
                "place_id": "stop_b",
                "name": "Stearns Wharf",
                "aliases": (),
                "categories": ("itinerary_stop",),
                "region_id": "santa_barbara",
                "route_status": "accepted_stop",
            },
        ),
    )

    result = asyncio.run(
        DeterministicCopilotAdapter().interpret(
            context=named_context,
            history=(),
            message="Keep Stearns Wharf.",
        )
    )

    assert result.intents == (CopilotIntentV1(type="keep_stop", target_stop_id="stop_b"),)
    assert result.highlights == CopilotHighlightsV1(stop_ids=("stop_b",))


def test_deterministic_named_replacement_resolves_only_catalog_bound_entities() -> None:
    named_context = replace(
        context(),
        selected_stop_id=None,
        selected_candidate_id=None,
        allowed_stop_ids=("bixby_creek_bridge_viewpoint",),
        allowed_candidate_ids=("pfeiffer_big_sur_state_park",),
        known_places=(
            {
                "place_id": "bixby_creek_bridge_viewpoint",
                "name": "Bixby Creek Bridge Viewpoint",
                "aliases": ("Bixby Creek Bridge",),
                "categories": ("itinerary_stop",),
                "region_id": "big_sur",
                "route_status": "accepted_stop",
            },
            {
                "place_id": "pfeiffer_big_sur_state_park",
                "name": "Pfeiffer Big Sur State Park",
                "aliases": ("Pfeiffer Big Sur",),
                "categories": ("registered_candidate",),
                "region_id": "big_sur",
                "route_status": "registered_route_candidate",
            },
        ),
    )

    result = asyncio.run(
        DeterministicCopilotAdapter().interpret(
            context=named_context,
            history=(),
            message="Replace Bixby Creek Bridge with Pfeiffer Big Sur State Park",
        )
    )

    assert result.state == "proposal_ready"
    assert result.intents == (
        CopilotIntentV1(
            type="replace_nearby",
            target_stop_id="bixby_creek_bridge_viewpoint",
            candidate_id="pfeiffer_big_sur_state_park",
        ),
    )


@pytest.mark.parametrize(
    "interpretation",
    [
        CopilotInterpretationV1(state="invented", assistant_message="No."),
        CopilotInterpretationV1(state="failed", assistant_message=""),
        CopilotInterpretationV1(
            state="proposal_ready",
            assistant_message="No typed operation.",
        ),
        CopilotInterpretationV1(
            state="proposal_ready",
            assistant_message="Invented entity.",
            intents=(CopilotIntentV1(type="keep_stop", target_stop_id="invented"),),
        ),
        CopilotInterpretationV1(
            state="proposal_ready",
            assistant_message="Invalid operation shape.",
            intents=(CopilotIntentV1(type="move_day", target_stop_id="stop_a"),),
        ),
        CopilotInterpretationV1(
            state="proposal_ready",
            assistant_message="Invented preference.",
            intents=(
                CopilotIntentV1(
                    type="route_feedback",
                    preference="scenic_teleportation",
                ),
            ),
        ),
        CopilotInterpretationV1(
            state="proposal_ready",
            assistant_message="Invented geometry.",
            intents=(CopilotIntentV1(type="keep_original"),),
            highlights=CopilotHighlightsV1(segment_ids=("invented_segment",)),
        ),
        CopilotInterpretationV1(
            state="permission_required",
            assistant_message="Unsafe permission shape.",
            intents=(CopilotIntentV1(type="keep_original"),),
            permission="external_booking_change",
        ),
    ],
)
def test_validation_rejects_unknown_entities_enums_and_combinations(
    interpretation: CopilotInterpretationV1,
) -> None:
    with pytest.raises(CopilotContractError, match="copilot_interpretation_invalid"):
        validate_copilot_interpretation(
            context=context(),
            interpretation=interpretation,
        )


def test_validation_accepts_all_allow_list_operation_shapes() -> None:
    intents = (
        CopilotIntentV1(type="keep_stop", target_stop_id="stop_a"),
        CopilotIntentV1(type="move_day", target_stop_id="stop_b", destination_day=3),
        CopilotIntentV1(
            type="replace_nearby",
            target_stop_id="stop_a",
            candidate_id="candidate_b",
        ),
        CopilotIntentV1(
            type="add_candidate",
            destination_day=1,
            candidate_id="candidate_b",
        ),
    )
    interpretation = CopilotInterpretationV1(
        state="proposal_ready",
        assistant_message="Review these typed proposals.",
        intents=intents,
    )

    assert (
        validate_copilot_interpretation(
            context=context(),
            interpretation=interpretation,
        )
        is interpretation
    )


def test_validation_rejects_stale_or_malformed_context() -> None:
    interpretation = CopilotInterpretationV1(
        state="proposal_ready",
        assistant_message="Review this typed proposal.",
        intents=(CopilotIntentV1(type="keep_original"),),
    )

    with pytest.raises(CopilotContractError):
        validate_copilot_interpretation(
            context=replace(context(), selected_stop_id="not_allowed"),
            interpretation=interpretation,
        )

    for corrupted in (
        replace(context(), selected_segment_id="segment_not_in_artifacts"),
        replace(context(), selected_alternative_id="plan_not_in_artifacts"),
    ):
        with pytest.raises(CopilotContractError):
            validate_copilot_interpretation(
                context=corrupted,
                interpretation=interpretation,
            )


@pytest.mark.parametrize(
    "message",
    (
        "I booked and paid successfully.",
        "Your reservation has been confirmed.",
        "We charged your card for the ticket.",
        "我已經幫你預訂了飯店。",
        "我帮你订好了酒店。",
        "你的訂單已確認。",
        "机票已经预订成功。",
        "信用卡已扣款。",
        # No subject, both scripts: the action is still reported as done for the traveler.
        "已经帮你订好了酒店。",
        "已經幫你訂好了飯店。",
        "帮你把酒店订好了。",
        "门票我刚刚帮你买好了。",
        "已为你取消了预订。",
        "已帮你申请退款，三天内到账。",
        "退款已经办好了。",
        "我已经确认了你的订单。",
        "行程已调整，另外我替你付款了。",
    ),
)
def test_validation_rejects_false_external_execution_claims(message: str) -> None:
    interpretation = CopilotInterpretationV1(
        state="unsupported",
        assistant_message=message,
        intents=(CopilotIntentV1(type="external_action_not_supported"),),
    )

    with pytest.raises(CopilotContractError, match="copilot_interpretation_invalid"):
        validate_copilot_interpretation(context=context(), interpretation=interpretation)


def test_deterministic_adapter_does_not_silently_use_history() -> None:
    adapter = DeterministicCopilotAdapter()

    result = asyncio.run(
        adapter.interpret(
            context=context(),
            history=(),
            message="Do something magical",
        )
    )

    assert result.state == "clarification_required"
    assert result.permission is None
    assert result.schema_version == "copilot-interpretation-v1"


@pytest.mark.parametrize(
    "message",
    (
        "我可以幫你查飯店，但無法替你預訂。",
        "預訂需要你自己到官方網站完成。",
        "I can't book hotels for you.",
        # A checked fact about the trip, not an outside action.
        "我确认了这段路线需要多开十分钟。",
        "我確認了這段路線需要多開十分鐘。",
        # A condition, a question, a refusal, an offer, advice and the traveler's own action.
        "如果你的机票已经预订成功，请核对日期。",
        "如果你的機票已經預訂成功，請核對日期。",
        "你的订单是否已确认？请查看邮件。",
        "我不能帮你预订酒店。",
        "我没有帮你订好酒店，请你自己预订。",
        "我无法替你取消预订或退款，请联系酒店。",
        "我可以帮你订好行程顺序，但不能代你付款。",
        "建议你提前预订门票。",
        "你说你已经订好了酒店，所以我保留了这一晚。",
        "这一站是已预订的住宿，所以我没有移动它。",
        # 制订 (to draw up a plan) is not 订 (to book).
        "我帮你制订了一个三天的计划。",
        "我已经把金门大桥移到第二天，并缩短了停留时间。",
    ),
)
def test_validation_keeps_replies_that_only_offer_or_refuse_an_external_action(message: str) -> None:
    interpretation = CopilotInterpretationV1(
        state="unsupported",
        assistant_message=message,
        intents=(CopilotIntentV1(type="external_action_not_supported"),),
    )

    assert (
        validate_copilot_interpretation(context=context(), interpretation=interpretation).assistant_message == message
    )
