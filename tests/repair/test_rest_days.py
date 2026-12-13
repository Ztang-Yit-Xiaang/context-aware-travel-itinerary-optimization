"""The pace's rest days bind the evaluator, the exact MILP and progressive repair."""

from __future__ import annotations

import sys
import tempfile
from dataclasses import replace
from pathlib import Path

import pytest

from itinerary_system.benchmark.gap_instances import GapInstanceSpec, generate_gap_instance
from itinerary_system.daily_limits import required_rest_days, rest_days
from itinerary_system.evaluation import PlanEvaluatorConfig
from itinerary_system.pipeline_runner import _PipelineRepairEvaluator
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair.day_route_solver import DayRouteSolverConfig, evaluate_route_sequence
from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair
from itinerary_system.repair.progressive import repair_progressively
from itinerary_system.repair_planner import RepairRequest
from itinerary_system.research_artifacts import PlanArtifactV2
from itinerary_system.routing import RouteMatrix, RouteMatrixCell

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402

START = {1: "h0", 2: "h1", 3: "h2", 4: "h2"}
END = {1: "h1", 2: "h2", 3: "h2", 4: "h3"}
LODGING = {"1": "h1", "2": "h2", "3": "h2", "4": "h3"}
STOPS = {"a": 1, "b": 2, "far1": 3, "far2": 3, "d": 4}


def _minutes(origin, destination):
    if "near" in (origin, destination):
        return 10
    return 45


def _matrix():
    ids = ("h0", "h1", "h2", "h3", *STOPS, "near")
    cells = {
        (u, v): RouteMatrixCell(
            origin_id=u, destination_id=v, distance_m=1000, duration_s=60 * _minutes(u, v), road_validated=True
        )
        for u in ids
        for v in ids
        if u != v
    }
    return RouteMatrix(matrix_id="rest_matrix", context_snapshot_id="rest_ctx", entity_ids=ids, cells=cells)


def _parent():
    stops = tuple({"stop_id": sid, "name": sid, "day": day, "utility": 5} for sid, day in STOPS.items())
    return PlanArtifactV2(
        plan_id="rest_parent",
        source_run_id="rest_run",
        planning_request_id="rest_request",
        catalog_snapshot_id="rest_catalog",
        context_snapshot_id="rest_ctx",
        selected_stops=stops,
        day_assignments=dict(STOPS),
        sequence=tuple(STOPS),
        lodging_assignments=dict(LODGING),
        ordered_days=tuple(
            {"day": day, "stop_ids": tuple(s for s, d in STOPS.items() if d == day)} for day in range(1, 5)
        ),
        route_ids_by_day={day: f"route_{day}" for day in range(1, 5)},
        created_at="2026-12-08T00:00:00+00:00",
    )


def _request(pace):
    return RepairRequest(
        request_id="rest_repair",
        baseline_route=_parent().selected_stops,
        user_intent="plan a rest day",
        confirmed_constraints={"parent_plan_id": "rest_parent", "affected_days": (3,), "pace": pace},
        candidate_pois=({"stop_id": "near", "name": "near", "day": 3, "utility": 1},),
    )


def _config(pace):
    return DayRouteSolverConfig(
        max_day_minutes=600,
        default_visit_minutes=30,
        start_anchor_by_day=dict(START),
        end_anchor_by_day=dict(END),
        strict_route_matrix=True,
        pace=pace,
    )


def _evaluator(pace):
    return _PipelineRepairEvaluator(
        route_matrix=_matrix(),
        config=PlanEvaluatorConfig(
            max_day_minutes=600,
            default_visit_minutes=30,
            start_anchor_by_day=dict(START),
            end_anchor_by_day=dict(END),
            pace=pace,
        ),
        method_id="rest_day_test",
        reference_plan=_parent(),
    )


def _codes(evaluator, plan):
    return {failure.code for failure in evaluator.evaluate(plan).failures}


def test_required_rest_days_follow_the_pace():
    assert [required_rest_days("relaxed", n) for n in (3, 4, 7, 14)] == [0, 1, 1, 3]
    assert [required_rest_days("balanced", n) for n in (5, 6, 7, 14)] == [0, 1, 1, 2]
    assert [required_rest_days("active", n) for n in (6, 7, 14)] == [0, 1, 2]
    # Every pace gives a 7-day trip one rest day.
    assert {required_rest_days(pace, 7) for pace in ("relaxed", "balanced", "active")} == {1}
    days = {1: (20, ()), 2: (50, ("x",)), 3: (61, ()), 4: (10, ("fixed",))}
    lodging = {1: "h", 2: "h", 3: "h", 4: "h"}
    # Day 1 has no night before; day 3 drives too long; day 4 holds a fixed sight.
    assert rest_days(days, lodging, {"fixed"}, "balanced") == (2,)
    assert rest_days(days, {**lodging, 2: "other"}, {"fixed"}, "balanced") == ()


def test_a_plan_with_too_few_rest_days_fails_evaluation():
    parent = _parent()
    assert "rest_days_insufficient" in _codes(_evaluator("relaxed"), parent)
    assert "rest_days_insufficient" not in _codes(_evaluator("balanced"), parent)
    assert "rest_days_insufficient" not in _codes(_evaluator(None), parent)
    rested = replace(
        parent,
        selected_stops=(*(s for s in parent.selected_stops if s["day"] != 3), {"stop_id": "near", "day": 3}),
        day_assignments={**{s: d for s, d in STOPS.items() if d != 3}, "near": 3},
        sequence=("a", "b", "near", "d"),
    )
    assert "rest_days_insufficient" not in _codes(_evaluator("relaxed"), rested)


def test_a_plan_over_the_paces_driving_cap_fails_evaluation():
    # Slower roads: some parent days drive between the relaxed (210) and balanced (300) caps.
    instance = generate_gap_instance(0, GapInstanceSpec(speed_kmh=40.0))
    scenario = next(row for row in instance.scenarios if row.family.value == "weather_deterioration")

    def codes(pace):
        request = replace(
            scenario.request,
            confirmed_constraints={**scenario.request.confirmed_constraints, "pace": pace},
            tolerance_profile={},
        )
        evaluator = run_gap_pilot.independent_evaluator(instance, request, "probe")
        return {failure.code for failure in evaluator.evaluate(instance.parent).failures}

    assert "daily_travel_exceeded" in codes("relaxed")
    assert "daily_travel_exceeded" not in codes("balanced")


def test_the_exact_model_plans_the_relaxed_rest_day():
    evaluator = _evaluator("relaxed")
    result = plan_exact_preservation_first_repair(
        _parent(),
        _request("relaxed"),
        _matrix(),
        day_route_config=_config("relaxed"),
        evaluator=evaluator,
        time_limit_s=60,
    )
    assert result.child_plan is not None, result.failure_reasons
    # The rest day is a model row: the first optimum already has it, with no evaluator cut.
    assert [record.selected for record in result.decision_records] == [True]
    child = result.child_plan
    assert "rest_days_insufficient" not in _codes(evaluator, child)
    day3 = tuple(s for s in child.sequence if child.day_assignments[s] == 3)
    driving = evaluate_route_sequence(
        _matrix(), day=3, stop_sequence=day3, stop_records=(*child.selected_stops,), config=_config("relaxed")
    ).travel_minutes
    assert driving <= 60


@pytest.mark.parametrize("pace", ["relaxed", "balanced"])
def test_progressive_repair_never_proposes_a_child_short_of_rest_days(pace):
    evaluator = _evaluator(pace)
    seen = []
    evaluate = evaluator.evaluate

    def recording(plan, *args, **kwargs):
        certificate = evaluate(plan, *args, **kwargs)
        seen.append({failure.code for failure in certificate.failures})
        return certificate

    evaluator.evaluate = recording
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(_parent())
        outcome = repair_progressively(
            _request(pace), repo, evaluator, route_matrix=_matrix(), day_route_config=_config(pace)
        )
    # Candidates short of rest days are filtered before ranking, so the evaluator never sees one.
    # Relaxed: progressive swaps or appends one stop and cannot clear both far stops, so no
    # candidate has a rest day and none reaches the evaluator. Balanced (4 days) needs none.
    assert bool(seen) == (pace == "balanced")
    assert all("rest_days_insufficient" not in codes for codes in seen)
    if outcome.child_plan is not None:
        assert "rest_days_insufficient" not in _codes(_evaluator(pace), outcome.child_plan)


def test_the_exact_model_counts_break_minutes_toward_the_daily_limit():
    # 200 active minutes a day: parent day 3 drives 135 and visits 60 (195), but its one
    # 15-minute break (balanced pace; a 4-day balanced trip needs no rest day) makes 210,
    # so the first MILP optimum must already lighten day 3.
    config = replace(_config("balanced"), min_daily_rest_minutes=1240)
    evaluator = _PipelineRepairEvaluator(
        route_matrix=_matrix(),
        config=PlanEvaluatorConfig(
            max_day_minutes=600,
            default_visit_minutes=30,
            start_anchor_by_day=dict(START),
            end_anchor_by_day=dict(END),
            min_daily_rest_minutes=1240,
            pace="balanced",
        ),
        method_id="break_test",
        reference_plan=_parent(),
    )
    assert "daily_rest_violated" in _codes(evaluator, _parent())
    result = plan_exact_preservation_first_repair(
        _parent(), _request("balanced"), _matrix(), day_route_config=config, evaluator=evaluator, time_limit_s=60
    )
    assert result.child_plan is not None, result.failure_reasons
    assert [record.selected for record in result.decision_records] == [True]
    assert "daily_rest_violated" not in _codes(evaluator, result.child_plan)


@pytest.mark.parametrize("driving", [120, 240])
def test_the_exact_model_counts_a_break_at_exactly_a_block_boundary(driving):
    # One day drives exactly `driving` minutes (s -> x -> y -> e, a third each) and visits 60.
    # The evaluator counts driving // 120 breaks of 15 minutes. The active limit leaves one
    # minute too few for them, so only the breaks make the parent fail, and the MILP must
    # count them too: its first optimum is not the parent but a plan without y.
    leg = driving / 3
    minutes = {("s", "x"): leg, ("x", "y"): leg, ("y", "e"): leg, ("x", "e"): leg, ("s", "y"): 2 * leg}
    minutes[("s", "e")] = 2 * leg
    ids = ("s", "x", "y", "e")
    cells = {
        (u, v): RouteMatrixCell(
            origin_id=u,
            destination_id=v,
            distance_m=1000,
            duration_s=60 * minutes.get((u, v), minutes.get((v, u), 0)),
            road_validated=True,
        )
        for u in ids
        for v in ids
        if u != v
    }
    matrix = RouteMatrix(matrix_id="boundary", context_snapshot_id="boundary_ctx", entity_ids=ids, cells=cells)
    parent = PlanArtifactV2(
        plan_id="boundary_parent",
        source_run_id="boundary_run",
        planning_request_id="boundary_request",
        catalog_snapshot_id="boundary_catalog",
        context_snapshot_id="boundary_ctx",
        selected_stops=tuple({"stop_id": sid, "name": sid, "day": 1, "utility": 5} for sid in ("x", "y")),
        day_assignments={"x": 1, "y": 1},
        sequence=("x", "y"),
        lodging_assignments={"1": "e"},
        ordered_days=({"day": 1, "stop_ids": ("x", "y")},),
        route_ids_by_day={1: "route_1"},
        created_at="2026-12-09T00:00:00+00:00",
    )
    breaks = 15 * (driving // 120)
    rest = 1440 - (driving + 60 + breaks - 1)
    anchors = {"start_anchor_by_day": {1: "s"}, "end_anchor_by_day": {1: "e"}}
    config = DayRouteSolverConfig(
        max_day_minutes=600, default_visit_minutes=30, strict_route_matrix=True, pace="balanced", **anchors
    )
    config = replace(config, min_daily_rest_minutes=rest)
    evaluator = _PipelineRepairEvaluator(
        route_matrix=matrix,
        config=PlanEvaluatorConfig(
            max_day_minutes=600, default_visit_minutes=30, min_daily_rest_minutes=rest, pace="balanced", **anchors
        ),
        method_id="boundary_test",
        reference_plan=parent,
    )
    assert "daily_rest_violated" in _codes(evaluator, parent)
    request = RepairRequest(
        request_id="boundary_repair",
        baseline_route=parent.selected_stops,
        user_intent="fit the day",
        confirmed_constraints={"parent_plan_id": "boundary_parent", "affected_days": (1,), "pace": "balanced"},
    )
    result = plan_exact_preservation_first_repair(
        parent, request, matrix, day_route_config=config, evaluator=evaluator, time_limit_s=60
    )
    assert result.child_plan is not None, result.failure_reasons
    assert [record.selected for record in result.decision_records] == [True]
    assert "daily_rest_violated" not in _codes(evaluator, result.child_plan)
