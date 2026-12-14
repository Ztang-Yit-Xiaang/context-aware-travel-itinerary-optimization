"""A hotel-unavailable scenario's backup hotels are usable by both methods at the hotel rungs."""

from __future__ import annotations

import sys
import tempfile
from dataclasses import replace
from pathlib import Path

from itinerary_system.benchmark.gap_instances import generate_gap_instance
from itinerary_system.plans import OwnershipPolicy, compute_plan_diff
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair import exact_preservation_milp as milp
from itinerary_system.repair.context import PlannerContextMode
from itinerary_system.repair.exact_baselines import _lodging_choices
from itinerary_system.repair.master_model import build_repair_master_model
from itinerary_system.repair.neighborhood import REPAIR_RADIUS_ORDER, RepairRadius, build_repair_neighborhood
from itinerary_system.repair.progressive import repair_progressively

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402

HOTEL_RUNGS = {RepairRadius.HOTEL_CHANGING_REPAIR, RepairRadius.FULL_REOPTIMIZATION}


def _hotel_scenario(seed=0):
    instance = generate_gap_instance(seed)
    scenario = next(row for row in instance.scenarios if row.family.value == "hotel_unavailability")
    return instance, scenario.request


def test_backup_hotels_join_the_lodging_domain_only_at_hotel_rungs():
    instance, request = _hotel_scenario()
    (backup,) = request.confirmed_constraints["replacement_lodging_candidates"]
    (night,) = request.confirmed_constraints["affected_days"]
    for radius in REPAIR_RADIUS_ORDER:
        neighborhood = build_repair_neighborhood(instance.parent, request, radius)
        model = build_repair_master_model(
            instance.parent,
            request,
            neighborhood,
            instance.route_matrix,
            planner_context_mode=PlannerContextMode.AWARE,
        )
        # The exact MILP and the exact baselines read this domain.
        assert (backup in _lodging_choices(model)[night]) == (radius in HOTEL_RUNGS), radius.value


def test_progressive_repair_books_the_backup_hotel():
    instance, request = _hotel_scenario()
    (backup,) = request.confirmed_constraints["replacement_lodging_candidates"]
    (unavailable,) = request.confirmed_constraints["unavailable_lodging_ids"]
    (night,) = request.confirmed_constraints["affected_days"]
    evaluator = run_gap_pilot.independent_evaluator(instance, request, "progressive")
    config = run_gap_pilot.request_day_config(instance, request)
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(instance.parent)
        outcome = repair_progressively(
            request, repo, evaluator, route_matrix=instance.route_matrix, day_route_config=config
        )
    assert outcome.accepted_radius in HOTEL_RUNGS
    assert outcome.child_plan.lodging_assignments[str(night)] == backup
    assert unavailable not in outcome.child_plan.lodging_assignments.values()


def test_a_hotel_scenario_without_backups_is_out_of_scope_for_both_methods():
    instance, request = _hotel_scenario()
    constraints = {**request.confirmed_constraints, "replacement_lodging_candidates": ()}
    scenario = next(row for row in instance.scenarios if row.family.value == "hotel_unavailability")
    scenario = replace(scenario, request=replace(request, confirmed_constraints=constraints))
    row = run_gap_pilot.run_one(instance, scenario, time_limit_s=5)
    assert row["comparison"] == {"outcome": "out_of_scope", "reason": "out of scope: no backup hotels available"}
    assert "progressive" not in row and "exact" not in row
    # A hotel scenario with backups, and every other family, stays in scope.
    assert run_gap_pilot.out_of_scope_reason(request) is None
    assert all(run_gap_pilot.out_of_scope_reason(row.request) is None for row in instance.scenarios)


def test_a_night_never_takes_another_nights_hotel():
    # Day routes start and end at each night's own anchors, so the models would not see the
    # extra driving of sleeping at another night's hotel; it is not a candidate.
    from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair

    instance, request = _hotel_scenario()
    (backup,) = request.confirmed_constraints["replacement_lodging_candidates"]
    (night,) = request.confirmed_constraints["affected_days"]
    parent_hotels = {int(day): hotel for day, hotel in instance.parent.lodging_assignments.items()}
    neighborhood = build_repair_neighborhood(instance.parent, request, RepairRadius.FULL_REOPTIMIZATION)
    model = build_repair_master_model(
        instance.parent, request, neighborhood, instance.route_matrix, planner_context_mode=PlannerContextMode.AWARE
    )
    for day, choices in _lodging_choices(model).items():
        assert set(choices) <= {parent_hotels[day], backup}, day
    result = plan_exact_preservation_first_repair(
        instance.parent,
        request,
        instance.route_matrix,
        day_route_config=run_gap_pilot.request_day_config(instance, request),
        evaluator=run_gap_pilot.independent_evaluator(instance, request, "exact"),
        time_limit_s=60,
    )
    assert result.child_plan is not None, result.failure_reasons
    assert result.child_plan.lodging_assignments[str(night)] == backup


def _booked_child(instance, request):
    """The parent with every night of the booked, unavailable hotel moved to its backup."""
    (hotel,) = request.confirmed_constraints["unavailable_lodging_ids"]
    parent = instance.parent
    nights = {day: f"{hotel}_backup" for day, value in parent.lodging_assignments.items() if value == hotel}
    tagged = {stop["stop_id"] for stop in parent.selected_stops if stop.get("lodging_id") == hotel}
    return replace(
        parent,
        plan_id="booked_child",
        parent_plan_id=parent.plan_id,
        lodging_assignments={**parent.lodging_assignments, **nights},
        selected_stops=tuple(
            {**stop, "lodging_id": nights[str(stop["day"])]} if stop["stop_id"] in tagged else stop
            for stop in parent.selected_stops
        ),
    )


def _without_permission(request):
    constraints = {**request.confirmed_constraints, "allow_booked_relaxation": False}
    return replace(request, confirmed_constraints=constraints)


def test_a_booked_unavailable_hotel_can_move_to_its_backup_with_permission():
    # Seed 1 books the unavailable hotel (seed 0 does not) and its request grants booked relaxation.
    instance, request = _hotel_scenario(seed=1)
    (hotel,) = request.confirmed_constraints["unavailable_lodging_ids"]
    assert request.confirmed_constraints["allow_booked_relaxation"] is True
    parent = instance.parent
    (booked,) = (
        row for row in parent.owned_constraints if row.get("target_id") == hotel and row.get("strength") == "booked"
    )
    child = _booked_child(instance, request)
    evaluation = run_gap_pilot.independent_evaluator(instance, request, "booked_probe").evaluate(child)
    codes = {failure.code for failure in evaluation.failures}
    assert not codes & {"booked_lodging_missing", "lodging_mismatch", "owned_constraints_changed_from_parent"}
    assert "booked_lodging_relaxed" in {warning.code for warning in evaluation.warnings}
    # Without the permission the booking stays a hard failure.
    strict = run_gap_pilot.independent_evaluator(instance, _without_permission(request), "booked_probe")
    assert "booked_lodging_missing" in {failure.code for failure in strict.evaluate(child).failures}
    # PlanDiff prices each night at the booked owner's strength instead of refusing the diff.
    policy = OwnershipPolicy()
    diff = compute_plan_diff(parent, child)
    assert diff.lodging_changes
    for change in diff.lodging_changes:
        assert change.owner_strength == "booked"
        assert change.cost == policy.weight_for_change("lodging_change") * policy.weight_for_strength("booked")
    # The shared score counts the broken booking in the first lexicographic component.
    config = run_gap_pilot.request_day_config(instance, request)
    scored = run_gap_pilot.score(parent, request, instance.route_matrix, config, child)
    assert scored["vector"][0] == policy.weight_for_strength("booked")
    assert booked["constraint_id"]


def test_the_exact_model_prices_leaving_a_booked_hotel_in_its_first_stage():
    instance, request = _hotel_scenario(seed=1)
    neighborhood = build_repair_neighborhood(instance.parent, request, RepairRadius.FULL_REOPTIMIZATION)
    model = build_repair_master_model(
        instance.parent, request, neighborhood, instance.route_matrix, planner_context_mode=PlannerContextMode.AWARE
    )
    program, objectives, _ = milp._build(
        model, request, instance.route_matrix, run_gap_pilot.request_day_config(instance, request)
    )
    status, values = milp.HighsBackend().solve(program, objectives[0], 60)
    assert status == "Optimal"
    optimum = sum(value * round(values[index]) for index, value in objectives[0].items())
    assert optimum == OwnershipPolicy().weight_for_strength("booked")


def test_both_methods_repair_a_booked_unavailable_hotel_with_permission():
    instance, request = _hotel_scenario(seed=1)
    config = run_gap_pilot.request_day_config(instance, request)
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(instance.parent)
        progressive = repair_progressively(
            request,
            repo,
            run_gap_pilot.independent_evaluator(instance, request, "progressive"),
            route_matrix=instance.route_matrix,
            day_route_config=config,
        )
    exact = milp.plan_exact_preservation_first_repair(
        instance.parent,
        request,
        instance.route_matrix,
        day_route_config=config,
        evaluator=run_gap_pilot.independent_evaluator(instance, request, "exact"),
        time_limit_s=60,
    )
    assert progressive.child_plan is not None
    assert exact.child_plan is not None, exact.failure_reasons
    vectors = [
        run_gap_pilot.score(instance.parent, request, instance.route_matrix, config, child)["vector"]
        for child in (progressive.child_plan, exact.child_plan)
    ]
    assert vectors[0] == vectors[1]
    assert vectors[1][0] == OwnershipPolicy().weight_for_strength("booked")
