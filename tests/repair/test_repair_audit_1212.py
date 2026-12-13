"""Regressions for the 2026-12-12 repair audit.

Travel tie-break, rest days outside the neighbourhood, confirmed moves, duplicate
candidates, harness errors, booked stops, constraint pricing and day anchors. Each test
fails when its fix is removed.
"""

from __future__ import annotations

import sys
import tempfile
from dataclasses import replace
from pathlib import Path

import pytest

from itinerary_system.benchmark.gap_instances import generate_gap_instance
from itinerary_system.daily_limits import anchors_at_own_hotels, required_rest_days, rest_days
from itinerary_system.plans import (
    ConstraintOrigin,
    ConstraintScope,
    ConstraintStrength,
    OwnedConstraint,
    RelaxationPolicy,
)
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair.day_route_solver import (
    _parent_day_sequence,
    _solution_for_sequence,
    candidate_travel_minutes,
    evaluate_route_sequence,
    solve_day_route_subproblem,
)
from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair
from itinerary_system.repair.lexicographic import TRAVEL_STAGE, _parent_baseline_solution, solve_lexicographically
from itinerary_system.repair.master_model import build_repair_master_model
from itinerary_system.repair.neighborhood import RepairRadius, build_repair_neighborhood
from itinerary_system.repair.progressive import _generate_candidates, repair_progressively

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402


def _scenario(instance, family):
    return next(row for row in instance.scenarios if row.family.value == family)


def _model(parent, request, matrix, radius):
    neighborhood = build_repair_neighborhood(parent, request, radius)
    return build_repair_master_model(parent, request, neighborhood, matrix)


def _vector(model, solution):
    components = sorted(model.objective_components, key=lambda c: c.priority)
    return tuple(round(c.evaluate(model.variable_values(solution)), 6) for c in components)


def _progressive(instance, request, parent=None):
    parent = parent or instance.parent
    config = run_gap_pilot.request_day_config(instance, request)
    evaluator = run_gap_pilot.independent_evaluator(instance, request, run_gap_pilot.PROGRESSIVE_METHOD)
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(parent)
        return repair_progressively(
            request, repo, evaluator, route_matrix=instance.route_matrix, day_route_config=config
        )


def _exact(instance, request, parent=None, **kwargs):
    config = kwargs.pop("day_route_config", run_gap_pilot.request_day_config(instance, request))
    evaluator = run_gap_pilot.independent_evaluator(instance, request, "exact_preservation_first_repair")
    return plan_exact_preservation_first_repair(
        parent or instance.parent,
        request,
        instance.route_matrix,
        day_route_config=config,
        evaluator=evaluator,
        time_limit_s=kwargs.pop("time_limit_s", 60),
        **kwargs,
    )


# Fix 1: travel is the last lexicographic stage of progressive repair, as of the MILP.


def test_equal_component_vectors_are_ranked_by_travel():
    instance = generate_gap_instance(3)
    request = _scenario(instance, "road_closure").request
    config = run_gap_pilot.request_day_config(instance, request)
    model = _model(instance.parent, request, instance.route_matrix, RepairRadius.SAME_STOP_TIME_SHIFT)
    _, candidates = _generate_candidates(model, instance.route_matrix, config)

    def travel(solution):
        return candidate_travel_minutes(model, solution, instance.route_matrix, config)

    result = solve_lexicographically(model, candidate_solutions=candidates, travel_minutes=travel)
    best = _vector(model, result.selected_solution)
    tied = [c for c in candidates if not model.validate_solution(c) and _vector(model, c) == best]
    travels = sorted(travel(c) for c in tied)
    # The audit's case: two candidates with one 4-vector and different driving.
    assert len(tied) > 1 and travels[0] < travels[-1]
    assert travel(result.selected_solution) == pytest.approx(travels[0])
    assert result.stage_results[-1].stage == TRAVEL_STAGE
    assert result.selected_components[TRAVEL_STAGE] == pytest.approx(travels[0])


def test_progressive_and_exact_rank_the_audit_case_with_one_vector():
    instance = generate_gap_instance(3)
    request = _scenario(instance, "road_closure").request
    config = run_gap_pilot.request_day_config(instance, request)
    progressive = _progressive(instance, request).child_plan
    exact = _exact(instance, request).child_plan
    scored = [
        run_gap_pilot.score(instance.parent, request, instance.route_matrix, config, child)["vector"]
        for child in (progressive, exact)
    ]
    assert scored[0] == pytest.approx(scored[1])


# Fix 2: every trip day counts for rest days in the radius-restricted MILP.


def _paced_parent_with_empty_rest_day():
    """Seed 0 without its day-3 stops and with night 2 in night 3's hotel: day 3 can rest."""
    instance = generate_gap_instance(0)
    parent = instance.parent
    keep = tuple({k: v for k, v in s.items() if k != "lodging_id"} for s in parent.selected_stops if s["day"] != 3)
    ids = {s["stop_id"] for s in keep}
    lodging = dict(parent.lodging_assignments)
    lodging["2"] = lodging["3"]
    return instance, replace(
        parent,
        selected_stops=keep,
        day_assignments={k: v for k, v in parent.day_assignments.items() if k in ids},
        sequence=tuple(s for s in parent.sequence if s in ids),
        lodging_assignments=lodging,
        ordered_days=tuple(
            {"day": row["day"], "stop_ids": tuple(x for x in row["stop_ids"] if x in ids)}
            for row in parent.ordered_days
        ),
        owned_constraints=tuple(c for c in parent.owned_constraints if c["target_id"] in ids),
    )


def test_radius_restricted_milp_counts_an_empty_day_outside_the_neighbourhood_as_rest():
    instance, parent = _paced_parent_with_empty_rest_day()
    request = _scenario(instance, "weather_deterioration").request
    assert tuple(request.confirmed_constraints["affected_days"]) == (2,)
    config = replace(instance.day_route_config, pace="relaxed")
    result = plan_exact_preservation_first_repair(
        parent,
        request,
        instance.route_matrix,
        day_route_config=config,
        time_limit_s=60,
        radius=RepairRadius.SAME_DAY_REPLACEMENT,
    )
    assert result.status == "completed", result.failure_reasons
    child = result.child_plan
    anchored = anchors_at_own_hotels(config, child.lodging_assignments)
    sequences = {row["day"]: tuple(row["stop_ids"]) for row in child.ordered_days}
    lodging = {int(k): v for k, v in child.lodging_assignments.items()}
    days = {
        day: (
            evaluate_route_sequence(
                instance.route_matrix,
                day=day,
                stop_sequence=sequences.get(day, ()),
                stop_records=child.selected_stops,
                config=anchored,
            ).travel_minutes,
            sequences.get(day, ()),
        )
        for day in sorted(set(lodging) | set(sequences))
    }
    assert len(rest_days(days, lodging, set(), "relaxed")) >= required_rest_days("relaxed", len(days)) >= 1


# Fix 4: a confirmed cross-day move keeps the stop, on its destination day.


def _move_request():
    instance = generate_gap_instance(1)
    parent = instance.parent
    owned = {c["target_id"] for c in parent.owned_constraints}
    stop_id = next(s for s, d in parent.day_assignments.items() if d == 1 and s not in owned)
    base = instance.scenarios[0].request
    constraints = {"parent_plan_id": base.confirmed_constraints["parent_plan_id"], "move_stops": {stop_id: 2}}
    return instance, replace(base, confirmed_constraints=constraints, candidate_pois=()), stop_id


def test_moved_stop_lands_on_its_destination_day_under_both_methods():
    instance, request, stop_id = _move_request()
    progressive = _progressive(instance, request)
    assert progressive.child_plan is not None
    assert progressive.child_plan.day_assignments.get(stop_id) == 2
    exact = _exact(instance, request)
    assert exact.status == "completed", exact.failure_reasons
    assert exact.child_plan.day_assignments.get(stop_id) == 2


def test_day_candidate_lists_an_arriving_stop_once_and_shortens_its_source_day():
    instance, request, stop_id = _move_request()
    model = _model(instance.parent, request, instance.route_matrix, RepairRadius.SAME_STOP_TIME_SHIFT)
    sequence = (*_parent_day_sequence(model, 2), stop_id)
    solution = _solution_for_sequence(model, 2, sequence, instance.route_matrix)
    assert solution.selected_stop_ids.count(stop_id) == 1
    assert solution.day_assignments[stop_id] == 2
    assert stop_id not in solution.metadata["day_sequences"]["1"]
    assert solution.route_ids_by_day[1] != instance.parent.route_ids_by_day[1]
    assert not model.validate_solution(solution)


def test_master_model_rejects_and_evaluator_fails_a_child_that_dropped_a_moved_stop():
    instance, request, stop_id = _move_request()
    model = _model(instance.parent, request, instance.route_matrix, RepairRadius.SAME_STOP_TIME_SHIFT)
    # Required plus a fixed destination day: neither selection nor day is a free decision.
    selection = {v.target_id: v for v in model.variables.selection_variables}
    days = {v.target_id: v for v in model.variables.day_assignment_variables}
    assert selection[stop_id].fixed_value == 1
    assert days[stop_id].fixed_value == 2
    dropped = tuple(s for s in _parent_day_sequence(model, 1) if s != stop_id)
    solution = _solution_for_sequence(model, 1, dropped, instance.route_matrix)
    assert stop_id not in solution.selected_stop_ids
    assert model.validate_solution(solution)
    child = model.extract_plan(solution)
    evaluator = run_gap_pilot.independent_evaluator(instance, request, "probe_method")
    certificate = evaluator.evaluate(child)
    assert certificate.comparison_eligibility == "ineligible"
    assert "confirmed_move_unsatisfied" in {failure.code for failure in certificate.failures}


# Fix 5: a candidate that repeats a parent stop is dropped.


def test_parent_stop_offered_again_as_candidate_leaves_the_unchanged_parent_unpriced():
    instance = generate_gap_instance(1)
    parent = instance.parent
    request = replace(instance.scenarios[3].request, candidate_pois=(dict(parent.selected_stops[-1]),))
    model = _model(parent, request, instance.route_matrix, RepairRadius.FULL_REOPTIMIZATION)
    assert _vector(model, _parent_baseline_solution(model)) == (0.0, 0.0, 0.0, 0.0)
    assert model.metadata["candidate_stops"] == ()


# Fix 6: only route-matrix failures fail a radius; other exceptions are harness errors.


class _RaisesOnFirstCall:
    def __init__(self, inner):
        self.inner, self.calls = inner, 0

    def evaluate(self, child):
        self.calls += 1
        if self.calls == 1:
            raise RuntimeError("evaluator crashed")
        return self.inner.evaluate(child)


def test_an_evaluator_crash_at_radius_one_is_not_accepted_at_radius_two():
    instance = generate_gap_instance(0)
    request = _scenario(instance, "weather_deterioration").request
    config = run_gap_pilot.request_day_config(instance, request)
    evaluator = _RaisesOnFirstCall(run_gap_pilot.independent_evaluator(instance, request, "probe_method"))
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(instance.parent)
        with pytest.raises(RuntimeError, match="evaluator crashed"):
            repair_progressively(request, repo, evaluator, route_matrix=instance.route_matrix, day_route_config=config)


# Fix 7: the booked-relaxation permission covers booked hotels only.


def _booked_stop(instance):
    return next(
        c["target_id"]
        for c in instance.parent.owned_constraints
        if c["strength"] == "booked" and c["scope"] in {"stop", "poi"}
    )


def _with_booked_permission(request):
    return replace(request, confirmed_constraints={**request.confirmed_constraints, "allow_booked_relaxation": True})


def test_booked_stop_stays_fixed_with_the_booked_relaxation_permission():
    instance = generate_gap_instance(0)
    booked = _booked_stop(instance)
    request = _with_booked_permission(_scenario(instance, "reduced_driving_tolerance").request)
    model = _model(instance.parent, request, instance.route_matrix, RepairRadius.FULL_REOPTIMIZATION)
    assert model.allow_booked_relaxation
    selection = {v.target_id: v for v in model.variables.selection_variables}
    assert selection[booked].fixed_value == 1
    deleted = replace(
        _parent_baseline_solution(model),
        selected_stop_ids=tuple(s for s in _parent_baseline_solution(model).selected_stop_ids if s != booked),
    )
    assert f"booked_stop_deleted:{booked}" in model.validate_solution(deleted)
    exact = _exact(instance, request)
    assert exact.child_plan is None or booked in exact.child_plan.sequence
    progressive = _progressive(instance, request)
    assert progressive.child_plan is None or booked in progressive.child_plan.sequence


# Fix 8: each constraint's relaxation is priced by its own strength.


def test_weaker_constraint_on_a_stronger_owned_hotel_keeps_its_own_strength():
    instance = generate_gap_instance(0)
    hotel = instance.parent.lodging_assignments["1"]

    def owned(constraint_id, strength):
        return OwnedConstraint(
            constraint_id=constraint_id,
            origin=ConstraintOrigin.USER_BOOKING,
            strength=strength,
            scope=ConstraintScope.LODGING,
            target_id=hotel,
            relation="protect",
            value=True,
            confirmed=True,
            relaxation_policy=RelaxationPolicy.EXPLICIT_ONLY,
        ).to_record()

    parent = replace(
        instance.parent,
        owned_constraints=(owned("lock_h", ConstraintStrength.LOCKED), owned("book_h", ConstraintStrength.BOOKED)),
    )
    request = _with_booked_permission(_scenario(instance, "weather_deterioration").request)
    model = _model(parent, request, instance.route_matrix, RepairRadius.FULL_REOPTIMIZATION)
    change = next(c for c in model.variables.change_variables if c.name == "constraint_relaxation[book_h]")
    assert change.owner_strength == "booked"
    hard = next(c for c in model.objective_components if c.priority == 0)
    assert "constraint_relaxation[book_h]" in {term.variable_name for term in hard.terms}


# Fix 9: the pilot's shared score anchors each day at the child's own hotels.


def test_pilot_score_drives_from_the_childs_own_hotels():
    instance = generate_gap_instance(0)
    request = _scenario(instance, "weather_deterioration").request
    config = run_gap_pilot.request_day_config(instance, request)
    lodging = dict(instance.parent.lodging_assignments)
    lodging["1"] = lodging["2"]
    child = replace(instance.parent, lodging_assignments=lodging)
    sequences = {row["day"]: tuple(row["stop_ids"]) for row in child.ordered_days}

    def total(day_config):
        return sum(
            evaluate_route_sequence(
                instance.route_matrix, day=day, stop_sequence=seq, stop_records=child.selected_stops, config=day_config
            ).travel_minutes
            for day, seq in sequences.items()
        )

    own = total(anchors_at_own_hotels(config, lodging))
    assert own != pytest.approx(total(config))
    scored = run_gap_pilot.score(instance.parent, request, instance.route_matrix, config, child)
    assert scored["vector"][-1] == pytest.approx(own)


# Audit suspicion: the day solver anchors only at configured anchors, as the evaluator does.


def test_day_solver_ignores_route_start_fields_of_stop_records():
    instance = generate_gap_instance(0)
    request = _scenario(instance, "weather_deterioration").request
    parent = replace(
        instance.parent,
        selected_stops=tuple(
            {**s, "route_start_name": "Hotel display name", "route_end_name": "Hotel display name"}
            for s in instance.parent.selected_stops
        ),
    )
    config = replace(instance.day_route_config, start_anchor_by_day={}, end_anchor_by_day={}, lodging_anchor_ids={})
    model = _model(parent, request, instance.route_matrix, RepairRadius.SAME_STOP_TIME_SHIFT)
    day = model.neighborhood.editable_days[0]
    result = solve_day_route_subproblem(model, instance.route_matrix, day=day, config=config)
    for candidate in result.candidates:
        assert candidate.route_sequence == candidate.stop_sequence
        assert not any(v.startswith("missing_or_invalid_route") for v in candidate.violations)


def test_exact_never_deletes_an_unreachable_booked_stop_with_the_hotel_permission():
    """The booked stop's window has closed before the day starts, so only deletion repairs it."""
    instance = generate_gap_instance(0)
    booked = _booked_stop(instance)
    parent = replace(
        instance.parent,
        selected_stops=tuple(
            {**s, "opening_start": "06:00", "opening_end": "06:30"} if s["stop_id"] == booked else s
            for s in instance.parent.selected_stops
        ),
    )
    request = _with_booked_permission(_scenario(instance, "weather_deterioration").request)
    config = run_gap_pilot.request_day_config(instance, request)
    result = plan_exact_preservation_first_repair(
        parent, request, instance.route_matrix, day_route_config=config, time_limit_s=60
    )
    assert result.child_plan is None or booked in result.child_plan.sequence
    assert result.status == "failed" and result.search_complete, result.failure_reasons
