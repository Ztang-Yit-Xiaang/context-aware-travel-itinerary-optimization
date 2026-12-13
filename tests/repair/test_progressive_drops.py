"""Progressive repair may drop one optional stop from SAME_DAY_REPLACEMENT up (gap option 3a)."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

from itinerary_system.benchmark.gap_instances import generate_gap_instance
from itinerary_system.plans.repository import PlanRepository
from itinerary_system.repair.exact_preservation_milp import plan_exact_preservation_first_repair
from itinerary_system.repair.master_model import build_repair_master_model, rest_day_fixed_stop_ids
from itinerary_system.repair.neighborhood import REPAIR_RADIUS_ORDER, RepairRadius, build_repair_neighborhood
from itinerary_system.repair.progressive import _optional_stop_drops, repair_progressively

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402


def _scenario(family, seed=0):
    instance = generate_gap_instance(seed)
    scenario = next(row for row in instance.scenarios if row.family.value == family)
    return instance, scenario.request


def test_drops_start_at_same_day_replacement_and_never_touch_fixed_stops():
    instance, request = _scenario("reduced_driving_tolerance")
    for radius in REPAIR_RADIUS_ORDER:
        neighborhood = build_repair_neighborhood(instance.parent, request, radius)
        model = build_repair_master_model(instance.parent, request, neighborhood, instance.route_matrix)
        fixed = rest_day_fixed_stop_ids(model)
        for day in neighborhood.editable_days:
            drops = _optional_stop_drops(model, day)
            if radius == RepairRadius.SAME_STOP_TIME_SHIFT:
                assert drops == ()
                continue
            parent_day = tuple(
                sid for sid in instance.parent.sequence if int(instance.parent.day_assignments[sid]) == day
            )
            for drop in drops:
                (dropped,) = set(parent_day) - set(drop)
                assert dropped not in fixed
                assert len(drop) == len(parent_day) - 1


def test_progressive_repair_drops_a_stop_when_that_is_the_cheapest_repair():
    # Seed 0's lower driving cap cannot be met by shifts or replacements; exact drops a stop.
    instance, request = _scenario("reduced_driving_tolerance")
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
    exact = plan_exact_preservation_first_repair(
        instance.parent,
        request,
        instance.route_matrix,
        day_route_config=config,
        evaluator=run_gap_pilot.independent_evaluator(instance, request, "exact"),
        time_limit_s=180,
    )
    assert progressive.child_plan is not None, progressive.diagnosis
    assert exact.child_plan is not None, exact.failure_reasons
    assert set(instance.parent.sequence) - set(progressive.child_plan.sequence)
    vectors = [
        run_gap_pilot.score(instance.parent, request, instance.route_matrix, config, child)["vector"]
        for child in (progressive.child_plan, exact.child_plan)
    ]
    assert vectors[0] == vectors[1]
