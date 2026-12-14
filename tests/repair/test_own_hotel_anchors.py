"""A candidate's driving and rest days follow its own hotels, not the parent's.

Day d starts at the hotel of night d-1 and ends at the hotel of night d
(daily_limits.anchors_at_own_hotels). The places sit on a line; a leg takes as many
minutes as the distance between its ends.

The parent sleeps in hx on night 3 and in hz on night 4, so it has no rest day, and a
4-day relaxed trip needs one. The repair makes hx unavailable and offers hz for night 3.
With hz on nights 3 and 4, day 4 runs hz -> d -> hz (10 minutes): a rest day. Read with
the parent's anchors, day 4 would still run hx -> d -> hz (105 minutes): no rest day.
"""

from __future__ import annotations

import tempfile
from dataclasses import replace
from pathlib import Path

import pytest

from itinerary_system.evaluation import PlanEvaluatorConfig
from itinerary_system.pipeline_runner import _PipelineRepairEvaluator
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair.day_route_solver import DayRouteSolverConfig
from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair
from itinerary_system.repair.progressive import repair_progressively
from itinerary_system.repair_planner import RepairRequest
from itinerary_system.research_artifacts import PlanArtifactV2
from itinerary_system.routing import RouteMatrix, RouteMatrixCell

POSITION = {"h0": 0, "a": 10, "h1": 20, "b": 30, "h2": 40, "c": 45, "hx": 100, "d": 200, "hz": 205}
HOTELS = ("h1", "h2", "hx", "hz")
STOPS = {"a": 1, "b": 2, "c": 3, "d": 4}
LODGING = {"1": "h1", "2": "h2", "3": "hx", "4": "hz"}
START = {1: "h0", 2: "h1", 3: "h2", 4: "hx"}
END = {1: "h1", 2: "h2", 3: "hx", 4: "hz"}
OWN_HOTELS = {hotel: hotel for hotel in HOTELS}


def _matrix():
    cells = {
        (u, v): RouteMatrixCell(
            origin_id=u,
            destination_id=v,
            distance_m=1000,
            duration_s=60 * abs(POSITION[u] - POSITION[v]),
            road_validated=True,
        )
        for u in POSITION
        for v in POSITION
        if u != v
    }
    return RouteMatrix(matrix_id="own_matrix", context_snapshot_id="own_ctx", entity_ids=tuple(POSITION), cells=cells)


def _parent():
    stops = tuple({"stop_id": sid, "name": sid, "day": day, "utility": 5} for sid, day in STOPS.items())
    return PlanArtifactV2(
        plan_id="own_parent",
        source_run_id="own_run",
        planning_request_id="own_request",
        catalog_snapshot_id="own_catalog",
        context_snapshot_id="own_ctx",
        selected_stops=stops,
        day_assignments=dict(STOPS),
        sequence=tuple(STOPS),
        lodging_assignments=dict(LODGING),
        ordered_days=tuple({"day": day, "stop_ids": (sid,)} for sid, day in STOPS.items()),
        route_ids_by_day={day: f"route_{day}" for day in range(1, 5)},
        created_at="2026-12-09T00:00:00+00:00",
    )


def _request():
    return RepairRequest(
        request_id="own_repair",
        baseline_route=_parent().selected_stops,
        user_intent="hx is unavailable",
        confirmed_constraints={
            "parent_plan_id": "own_parent",
            "affected_days": (3,),
            "pace": "relaxed",
            "unavailable_lodging_ids": ("hx",),
            "replacement_lodging_candidates": ("hz",),
        },
    )


def _config(nodes):
    return DayRouteSolverConfig(
        max_day_minutes=600,
        default_visit_minutes=30,
        start_anchor_by_day=dict(START),
        end_anchor_by_day=dict(END),
        lodging_anchor_ids=dict(nodes),
        strict_route_matrix=True,
        pace="relaxed",
        max_daily_travel_minutes=210,
    )


def _evaluator(nodes):
    return _PipelineRepairEvaluator(
        route_matrix=_matrix(),
        config=PlanEvaluatorConfig(
            max_day_minutes=600,
            default_visit_minutes=30,
            start_anchor_by_day=dict(START),
            end_anchor_by_day=dict(END),
            lodging_anchor_ids=dict(nodes),
            pace="relaxed",
            max_daily_travel_minutes=210,
            unavailable_lodging_ids=("hx",),
        ),
        method_id="own_hotel_test",
        reference_plan=_parent(),
    )


def _codes(evaluator, plan):
    return {failure.code for failure in evaluator.evaluate(plan).failures}


def _backup_child():
    return replace(
        _parent(), plan_id="own_child", parent_plan_id="own_parent", lodging_assignments={**LODGING, "3": "hz"}
    )


def test_the_evaluator_judges_a_hotel_change_by_the_new_hotels():
    # The parent has no rest day under either reading.
    assert "rest_days_insufficient" in _codes(_evaluator(OWN_HOTELS), _parent())
    # Moving night 3 to hz creates the day-4 rest day; only the plan's own hotels show it.
    assert "rest_days_insufficient" not in _codes(_evaluator(OWN_HOTELS), _backup_child())
    assert "rest_days_insufficient" in _codes(_evaluator({}), _backup_child())
    # The reverse: a child that moves night 4 away from hz loses the rest day it would have.
    moved = replace(_backup_child(), lodging_assignments={**LODGING, "3": "hz", "4": "h2"})
    assert "rest_days_insufficient" in _codes(_evaluator(OWN_HOTELS), moved)


def test_the_exact_model_finds_the_rest_day_the_new_hotel_creates():
    result = plan_exact_preservation_first_repair(
        _parent(),
        _request(),
        _matrix(),
        day_route_config=_config(OWN_HOTELS),
        evaluator=_evaluator(OWN_HOTELS),
        time_limit_s=60,
    )
    assert result.child_plan is not None, result.failure_reasons
    assert result.child_plan.lodging_assignments["3"] == "hz"
    # The MILP's own driving rows already see the rest day: its first optimum passes.
    assert [record.selected for record in result.decision_records] == [True]


def test_progressive_repair_keeps_the_backup_hotel_that_creates_a_rest_day():
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(_parent())
        outcome = repair_progressively(
            _request(), repo, _evaluator(OWN_HOTELS), route_matrix=_matrix(), day_route_config=_config(OWN_HOTELS)
        )
    assert outcome.child_plan is not None, outcome.status
    assert outcome.child_plan.lodging_assignments["3"] == "hz"
    assert "rest_days_insufficient" not in _codes(_evaluator(OWN_HOTELS), outcome.child_plan)


@pytest.mark.parametrize("night_3", ["hx", "hz"])
def test_without_hotel_nodes_the_configured_anchors_stay(night_3):
    # A config without lodging_anchor_ids keeps its configured anchors for any hotels.
    from itinerary_system.daily_limits import anchors_at_own_hotels

    config = _config({})
    assert anchors_at_own_hotels(config, {**LODGING, "3": night_3}) is config
