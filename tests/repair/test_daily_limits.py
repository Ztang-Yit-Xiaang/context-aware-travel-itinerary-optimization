"""The traveller's driving cap and the daily rest rule bind every repair method."""

from __future__ import annotations

import sys
import tempfile
from dataclasses import replace
from pathlib import Path

import pytest

from itinerary_system.benchmark.gap_instances import generate_gap_instance
from itinerary_system.daily_limits import break_minutes, daily_limit_violations, max_daily_active_minutes
from itinerary_system.pipeline_runner import _day_route_config_for_repair
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair.day_route_solver import evaluate_route_sequence
from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair
from itinerary_system.repair.progressive import repair_progressively

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402


def _reduced_driving():
    instance = generate_gap_instance(0)
    scenario = next(row for row in instance.scenarios if row.family.value == "reduced_driving_tolerance")
    return instance, scenario.request


def _day_minutes(instance, plan, config):
    days = sorted({int(day) for day in plan.day_assignments.values()})
    return {
        day: evaluate_route_sequence(
            instance.route_matrix,
            day=day,
            stop_sequence=tuple(sid for sid in plan.sequence if int(plan.day_assignments[sid]) == day),
            stop_records=tuple(plan.selected_stops),
            config=config,
        )
        for day in days
    }


def test_limits_are_separate_from_the_day_window():
    assert max_daily_active_minutes(600) == 840
    assert daily_limit_violations(
        2, travel_minutes=181, visit_minutes=0, max_daily_travel_minutes=180, min_daily_rest_minutes=600
    ) == ["daily_travel_exceeded:2"]
    assert daily_limit_violations(
        2, travel_minutes=100, visit_minutes=741, max_daily_travel_minutes=None, min_daily_rest_minutes=600
    ) == ["daily_rest_violated:2"]
    # With a pace, 180 driving minutes earn one 15-minute break: 180 + 645 + 15 = 840 fits exactly.
    limits = {"max_daily_travel_minutes": 180, "min_daily_rest_minutes": 600, "pace": "balanced"}
    assert daily_limit_violations(2, travel_minutes=180, visit_minutes=645, **limits) == []
    # The same day with one more visit minute exceeds the limit only because of the break.
    assert daily_limit_violations(2, travel_minutes=180, visit_minutes=646, **limits) == ["daily_rest_violated:2"]
    # Without a pace there are no break minutes, so that day fits.
    assert daily_limit_violations(2, travel_minutes=180, visit_minutes=646, **{**limits, "pace": None}) == []
    assert [break_minutes(m, "relaxed") for m in (119, 120, 239, 240, 300)] == [0, 15, 15, 30, 30]
    assert break_minutes(300, None) == 0


def test_the_request_tolerance_caps_driving_and_keeps_the_day_window():
    instance, request = _reduced_driving()
    config = _day_route_config_for_repair(instance.day_route_config, request)
    assert config.max_day_minutes == instance.day_route_config.max_day_minutes == 540
    assert config.max_daily_travel_minutes == 180
    assert config.min_daily_rest_minutes == 600


def test_the_route_evaluator_reports_each_limit():
    instance, request = _reduced_driving()
    config = _day_route_config_for_repair(instance.day_route_config, request)
    by_day = _day_minutes(instance, instance.parent, config)
    over = {day for day, ev in by_day.items() if ev.travel_minutes > 180}
    assert over, "the generated parent must drive more than the reduced cap on some day"
    for day, ev in by_day.items():
        assert (f"daily_travel_exceeded:{day}" in ev.violations) == (day in over)
    rested = _day_minutes(instance, instance.parent, replace(config, min_daily_rest_minutes=1440))
    assert all(f"daily_rest_violated:{day}" in ev.violations for day, ev in rested.items())


def test_the_pilot_evaluator_refuses_a_parent_over_the_driving_cap():
    instance, request = _reduced_driving()
    evaluator = run_gap_pilot.independent_evaluator(instance, request, "probe_method")
    codes = {failure.code for failure in evaluator.evaluate(instance.parent).failures}
    assert "daily_travel_exceeded" in codes
    assert "day_time_exceeded" not in codes


@pytest.mark.parametrize("method", ["progressive", "exact"])
def test_no_repair_child_drives_past_the_cap(method):
    instance, request = _reduced_driving()
    config = _day_route_config_for_repair(instance.day_route_config, request)
    evaluator = run_gap_pilot.independent_evaluator(instance, request, method)
    if method == "progressive":
        with tempfile.TemporaryDirectory() as tmp:
            repo = PlanRepository(Path(tmp) / "plans")
            repo.save(instance.parent)
            child = repair_progressively(
                request, repo, evaluator, route_matrix=instance.route_matrix, day_route_config=config
            ).child_plan
    else:
        child = plan_exact_preservation_first_repair(
            instance.parent,
            request,
            instance.route_matrix,
            day_route_config=config,
            evaluator=evaluator,
            time_limit_s=180,
        ).child_plan
    if method == "progressive" and child is None:
        # Progressive day candidates swap or append stops but never drop one, so on this
        # instance (days 3 and 4 drive 196 and 187 min) it may find no child; it must
        # never return one that drives past the cap.
        return
    assert child is not None
    for ev in _day_minutes(instance, child, config).values():
        assert ev.travel_minutes <= 180 + 1e-6
        assert not ev.violations


def test_the_exact_model_finds_no_child_when_no_day_may_hold_any_activity():
    instance, request = _reduced_driving()
    config = replace(_day_route_config_for_repair(instance.day_route_config, request), min_daily_rest_minutes=1440)
    evaluator = run_gap_pilot.independent_evaluator(instance, request, "exact")
    result = plan_exact_preservation_first_repair(
        instance.parent, request, instance.route_matrix, day_route_config=config, evaluator=evaluator, time_limit_s=60
    )
    assert result.child_plan is None


def test_the_limits_are_keyed_by_the_chosen_pace(monkeypatch):
    from itinerary_system import daily_limits

    instance, request = _reduced_driving()
    assert set(daily_limits.DAILY_LIMITS_BY_PACE) == {"relaxed", "balanced", "active"}
    assert daily_limits.daily_limits_for_pace(None) is None
    assert daily_limits.daily_limits_for_pace(" Balanced ") == daily_limits.DAILY_LIMITS_BY_PACE["balanced"]
    with pytest.raises(ValueError, match="unknown pace profile"):
        daily_limits.daily_limits_for_pace("leisurely")
    monkeypatch.setitem(
        daily_limits.DAILY_LIMITS_BY_PACE,
        "relaxed",
        daily_limits.DailyLimits(max_daily_travel_minutes=120, rest_day_every_days=4, min_daily_rest_minutes=720),
    )
    relaxed = replace(request, confirmed_constraints={**request.confirmed_constraints, "pace": "relaxed"})
    config = _day_route_config_for_repair(instance.day_route_config, relaxed)
    assert (config.max_daily_travel_minutes, config.min_daily_rest_minutes) == (120, 720)
    # Without a pace only the stated tolerance and the configured daily rest apply.
    config = _day_route_config_for_repair(instance.day_route_config, request)
    assert (config.max_daily_travel_minutes, config.min_daily_rest_minutes, config.pace) == (180, 600, None)
    unknown = replace(request, confirmed_constraints={**request.confirmed_constraints, "pace": "leisurely"})
    with pytest.raises(ValueError, match="unknown pace profile"):
        _day_route_config_for_repair(instance.day_route_config, unknown)


def _without_tolerance(request):
    profile = {k: v for k, v in request.tolerance_profile.items() if k != "max_daily_travel_minutes"}
    constraints = {
        k: v for k, v in request.confirmed_constraints.items() if k not in {"reduced_driving_tolerance_minutes", "pace"}
    }
    return replace(request, tolerance_profile=profile, confirmed_constraints=constraints)


def test_a_trip_without_a_pace_gets_no_pace_limits():
    from itinerary_system.evaluation import PlanEvaluatorConfig
    from itinerary_system.pipeline_runner import _evaluator_config_for_repair

    instance, request = _reduced_driving()
    bare = _without_tolerance(request)
    day_config = _day_route_config_for_repair(instance.day_route_config, bare)
    evaluator_config = _evaluator_config_for_repair(PlanEvaluatorConfig(), bare)
    for config in (day_config, evaluator_config):
        # No pace: no driving cap, no rest days, no breaks; only the configured daily rest.
        assert (config.max_daily_travel_minutes, config.pace) == (None, None)
        assert config.min_daily_rest_minutes == 600
    # A day of 400 driving minutes is allowed; the 840-minute day still binds.
    assert daily_limit_violations(1, travel_minutes=400, visit_minutes=440, **_limits(day_config)) == []
    assert daily_limit_violations(1, travel_minutes=400, visit_minutes=441, **_limits(day_config)) == [
        "daily_rest_violated:1"
    ]


@pytest.mark.parametrize(("pace", "cap", "breaks"), [("relaxed", 210, 45), ("balanced", 300, 45), ("active", 420, 45)])
def test_a_trip_with_a_pace_gets_that_pace_limits(pace, cap, breaks):
    from itinerary_system.daily_limits import required_rest_days
    from itinerary_system.evaluation import PlanEvaluatorConfig
    from itinerary_system.pipeline_runner import _evaluator_config_for_repair

    instance, request = _reduced_driving()
    paced = _without_tolerance(request)
    paced = replace(paced, confirmed_constraints={**paced.confirmed_constraints, "pace": pace})
    day_config = _day_route_config_for_repair(instance.day_route_config, paced)
    evaluator_config = _evaluator_config_for_repair(PlanEvaluatorConfig(), paced)
    for config in (day_config, evaluator_config):
        assert (config.max_daily_travel_minutes, config.pace) == (cap, pace)
    assert break_minutes(360, pace) == breaks
    assert required_rest_days(pace, 14) > 0 == required_rest_days(None, 14)
    assert daily_limit_violations(1, travel_minutes=cap + 1, visit_minutes=0, **_limits(day_config)) == [
        "daily_travel_exceeded:1"
    ]


def test_the_pipeline_evaluator_checks_confirmed_moves():
    from itinerary_system.evaluation import PlanEvaluatorConfig
    from itinerary_system.pipeline_runner import _evaluator_config_for_repair

    _, request = _reduced_driving()
    moved = replace(request, confirmed_constraints={**request.confirmed_constraints, "move_stops": {"stop_a": 2}})
    assert _evaluator_config_for_repair(PlanEvaluatorConfig(), moved).moved_stop_days == {"stop_a": 2}


def _limits(config):
    return {
        "max_daily_travel_minutes": config.max_daily_travel_minutes,
        "min_daily_rest_minutes": config.min_daily_rest_minutes,
        "pace": config.pace,
    }


def test_a_repair_keeps_the_accepted_plans_pace_when_the_request_names_none():
    # A chat edit's request carries no pace; the accepted plan's pace arrives in the config.
    instance, request = _reduced_driving()
    bare = _without_tolerance(request)
    accepted = replace(instance.day_route_config, pace="relaxed", max_daily_travel_minutes=210.0)
    config = _day_route_config_for_repair(accepted, bare)
    assert (config.pace, config.max_daily_travel_minutes, config.min_daily_rest_minutes) == ("relaxed", 210, 600)
    # A pace the request does name wins over the accepted one.
    active = replace(bare, confirmed_constraints={**bare.confirmed_constraints, "pace": "active"})
    assert _day_route_config_for_repair(accepted, active).pace == "active"
