"""A closed route bars the parent's order on that day, for the exact model and progressive repair.

A closure leaves the route matrix unchanged, so keeping the parent's order on a closed day
drives the closed road under a new name. Both methods must change the day's order or stops.
"""

from __future__ import annotations

import sys
from pathlib import Path

from itinerary_system.benchmark.gap_instances import generate_gap_instance
from itinerary_system.repair.exact_baselines import _route_ids_for_sequences
from itinerary_system.repair.master_model import RepairSolution, build_repair_master_model
from itinerary_system.repair.neighborhood import RepairRadius, build_repair_neighborhood

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402


def _road_closure(seed):
    instance = generate_gap_instance(seed)
    return instance, next(row for row in instance.scenarios if row.family.value == "road_closure")


def test_the_parent_order_on_a_closed_day_keeps_the_closed_route():
    instance, scenario = _road_closure(3)
    parent, request = instance.parent, scenario.request
    neighborhood = build_repair_neighborhood(parent, request, radius=RepairRadius.FULL_REOPTIMIZATION)
    model = build_repair_master_model(parent, request, neighborhood, instance.route_matrix)
    days = sorted({int(day) for day in parent.day_assignments.values()})
    sequences = {str(day): tuple(s for s in parent.sequence if int(parent.day_assignments[s]) == day) for day in days}
    routes = _route_ids_for_sequences(model, instance.route_matrix, sequences)
    (closed,) = request.confirmed_constraints["closed_route_ids"]
    assert closed in routes.values()
    solution = RepairSolution(
        selected_stop_ids=tuple(parent.sequence),
        day_assignments={sid: int(day) for sid, day in parent.day_assignments.items()},
        lodging_assignments={str(day): hotel for day, hotel in parent.lodging_assignments.items()},
        route_ids_by_day=routes,
        metadata={"day_sequences": sequences},
    )
    assert f"context_closed_route_selected:{closed}" in model.validate_solution(solution)


def test_both_methods_reroute_a_closed_day_at_the_same_edit_cost():
    instance, scenario = _road_closure(3)
    row = run_gap_pilot.run_one(instance, scenario, 60.0)
    assert row["exact"]["certification"] == "OPTIMALITY_CERTIFIED"
    assert row["progressive"]["status"] == "accepted"
    # Road change (3) plus one swap of two stops (2 x 0.5): the cheapest reroute either can make.
    assert row["exact"]["plan_diff_weighted_edit_cost"] == 4.0
    assert row["progressive"]["plan_diff_weighted_edit_cost"] == 4.0
    assert row["progressive"]["vector"][:4] == row["exact"]["vector"][:4]
