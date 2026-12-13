"""Pilot: progressive repair versus the certified preservation-first MILP on generated trips.

For every generated instance and disruption family, run both methods on identical inputs
with the same request-derived day config and the same independent PlanEvaluator (request
requirements, the daily driving cap and the daily rest rule included; computed travel times
are recorded as unvalidated road evidence), then score both children with one shared function:
the FULL_REOPTIMIZATION master model's lexicographic components (the MILP's own objective)
plus travel minutes, and PlanDiff's weighted edit cost. Writes one JSONL row per run and a
summary JSON.

The generated trips are 3-4 days long with a new hotel each night and no pace, so they hold
no rest days; rest days are checked by the planner and the unit fixtures, not by the gap
instances.

    python scripts/run_gap_pilot.py --seeds 0-9 --out gap_runs/pilot_v1
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from dataclasses import replace
from pathlib import Path
from time import monotonic

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from itinerary_system.benchmark.gap_instances import generate_gap_instance  # noqa: E402
from itinerary_system.daily_limits import anchors_at_own_hotels  # noqa: E402
from itinerary_system.pipeline_runner import (  # noqa: E402
    _day_route_config_for_repair,
    _evaluator_config_for_repair,
    _evaluator_config_from_day_route_config,
    _PipelineRepairEvaluator,
)
from itinerary_system.plans import compute_plan_diff  # noqa: E402
from itinerary_system.plans.repository import PlanRepository  # noqa: E402
from itinerary_system.repair.context import (  # noqa: E402
    PlannerContextMode,
    context_evaluation_requirements,
    contextualize_plan_for_evaluation,
)
from itinerary_system.repair.day_route_solver import evaluate_route_sequence, trip_days  # noqa: E402
from itinerary_system.repair.exact_baselines import _route_ids_for_sequences, _stop_lookup  # noqa: E402
from itinerary_system.repair.exact_preservation_milp import (  # noqa: E402
    EXACT_PRESERVATION_FIRST_REPAIR,
    plan_exact_preservation_first_repair,
)
from itinerary_system.repair.master_model import RepairSolution, build_repair_master_model  # noqa: E402
from itinerary_system.repair.neighborhood import (  # noqa: E402
    REPAIR_RADIUS_ORDER,
    RepairRadius,
    build_repair_neighborhood,
)
from itinerary_system.repair.progressive import repair_progressively  # noqa: E402

TOL = 1e-6
PROGRESSIVE_METHOD = "progressive_sequential_lexicographic_repair"


def request_day_config(instance, request):
    """The pipeline's request-to-config path: the request's tolerance sets the driving cap."""
    return _day_route_config_for_repair(instance.day_route_config, request)


def independent_evaluator(instance, request, method_id):
    """Return the pipeline's independent evaluator for one method on one generated request.

    Required and excluded stops, closed roads, unavailable hotels and the daily driving cap
    come from the request, through the same functions the pipeline uses.
    """
    parent = instance.parent
    evaluator_config = _evaluator_config_for_repair(
        _evaluator_config_from_day_route_config(request_day_config(instance, request), parent_plan=parent), request
    )
    evaluator_config = replace(
        evaluator_config,
        strict_routes=False,
        allow_unvalidated_route_matrix=True,
        # Confirmed cross-day moves: the moved stop must stay, on its destination day.
        moved_stop_days=context_evaluation_requirements(request).moved_stop_days,
    )
    return _PipelineRepairEvaluator(
        route_matrix=instance.route_matrix,
        config=evaluator_config,
        method_id=method_id,
        reference_plan=contextualize_plan_for_evaluation(parent, request),
    )


def score(parent, request, matrix, config, child):
    """Shared scoring of a child plan under the full-radius master model.

    Each day starts and ends at the child's own hotels (anchors_at_own_hotels), as in the
    evaluator and both methods' rechecks, over every trip day.
    """
    neighborhood = build_repair_neighborhood(parent, request, RepairRadius.FULL_REOPTIMIZATION)
    model = build_repair_master_model(
        parent, request, neighborhood, matrix, planner_context_mode=PlannerContextMode.AWARE
    )
    days = tuple(sorted(set(neighborhood.editable_days) | set(trip_days(model, config))))
    config = anchors_at_own_hotels(config, child.lodging_assignments)
    sequences = {
        str(day): tuple(sid for sid in child.sequence if int(child.day_assignments.get(sid, -1)) == day) for day in days
    }
    routes = _route_ids_for_sequences(model, matrix, sequences)
    solution = RepairSolution(
        selected_stop_ids=tuple(child.sequence),
        day_assignments={sid: int(day) for sid, day in child.day_assignments.items() if sid in set(child.sequence)},
        lodging_assignments={str(k): v for k, v in child.lodging_assignments.items()},
        route_ids_by_day=routes,
        metadata={"day_sequences": sequences},
    )
    values = model.variable_values(solution)
    components = sorted(model.objective_components, key=lambda c: c.priority)
    vector = [float(c.evaluate(values)) for c in components]
    lookup = tuple(_stop_lookup(model).values())
    travel, violations = 0.0, []
    for day in days:
        ev = evaluate_route_sequence(
            matrix, day=day, stop_sequence=sequences[str(day)], stop_records=lookup, config=config
        )
        travel += ev.travel_minutes
        violations.extend(ev.violations)
    violations.extend(model.validate_solution(solution))
    diff = compute_plan_diff(parent, child)
    return {
        "component_names": [c.name for c in components],
        "vector": vector + [round(travel, 6)],
        "plan_diff_weighted_edit_cost": float(diff.weighted_edit_cost),
        "shared_check_violations": list(violations),
    }


def lex_compare(a, b):
    for x, y in zip(a, b, strict=True):
        if x < y - TOL:
            return -1
        if x > y + TOL:
            return 1
    return 0


def run_one(instance, scenario, time_limit_s):
    request = scenario.request
    parent, matrix, config = instance.parent, instance.route_matrix, request_day_config(instance, request)
    progressive_evaluator = independent_evaluator(instance, request, PROGRESSIVE_METHOD)
    exact_evaluator = independent_evaluator(instance, request, EXACT_PRESERVATION_FIRST_REPAIR)
    row = {
        "instance_id": instance.instance_id,
        "seed": instance.seed,
        "family": scenario.family.value,
        "affected_days": list(scenario.affected_days),
    }
    if out_of_scope_reason(request):
        # Neither method can repair an unavailable hotel without a backup, so neither runs.
        row["comparison"] = {"outcome": "out_of_scope", "reason": out_of_scope_reason(request)}
        return row
    with tempfile.TemporaryDirectory() as tmp:
        repo = PlanRepository(Path(tmp) / "plans")
        repo.save(parent)
        started = monotonic()
        outcome = repair_progressively(
            request, repo, progressive_evaluator, route_matrix=matrix, day_route_config=config
        )
        row["progressive"] = {
            "status": outcome.status,
            "accepted_radius": outcome.accepted_radius.value if outcome.accepted_radius else None,
            "attempted_radii": [a.radius.value for a in outcome.attempts],
            # Each radius's own failure reasons, so a failed rung is never read as stopping loss.
            "attempts": [
                {"radius": a.radius.value, "status": a.status, "failure_reasons": list(a.failure_reasons)}
                for a in outcome.attempts
            ],
            "seconds": round(monotonic() - started, 3),
        }
        if outcome.child_plan is not None:
            row["progressive"].update(score(parent, request, matrix, config, outcome.child_plan))
    started = monotonic()
    exact = plan_exact_preservation_first_repair(
        parent, request, matrix, day_route_config=config, evaluator=exact_evaluator, time_limit_s=time_limit_s
    )
    row["exact"] = {
        "status": exact.status,
        "certification": exact.planner_run.solver_certification,
        "solver_status_raw": exact.planner_run.solver_status_raw,
        "search_complete": bool(exact.search_complete),
        "failure_reasons": list(exact.failure_reasons),
        "seconds": round(monotonic() - started, 3),
    }
    if exact.child_plan is not None:
        row["exact"].update(score(parent, request, matrix, config, exact.child_plan))
    # Certified optimum inside each radius: separates pool loss (progressive vs exact at the
    # accepted radius) from stopping loss (exact at that radius vs global exact).
    row["exact_by_radius"] = {}
    for radius in REPAIR_RADIUS_ORDER:
        result = plan_exact_preservation_first_repair(
            parent,
            request,
            matrix,
            day_route_config=config,
            evaluator=exact_evaluator,
            time_limit_s=time_limit_s,
            radius=radius,
        )
        row["exact_by_radius"][radius.value] = {
            "status": result.status,
            "certification": result.planner_run.solver_certification,
            "search_complete": bool(result.search_complete),
            "failure_reasons": list(result.failure_reasons),
            "vector": score(parent, request, matrix, config, result.child_plan)["vector"]
            if result.child_plan
            else None,
        }
    row["comparison"] = classify(row)
    return row


def out_of_scope_reason(request):
    constraints = request.confirmed_constraints
    if constraints.get("unavailable_lodging_ids") and not constraints.get("replacement_lodging_candidates"):
        return "out of scope: no backup hotels available"
    return None


CERTIFIED_INFEASIBLE_REASON = "no_feasible_complete_candidate"
TIME_LIMIT_REASON = "solver_time_limit"


def exact_failure_kind(exact):
    """Why the exact method returned no child: certified infeasible, time limit, or other.

    Certified infeasibility needs a complete search whose only reason is the solver's proof
    that no complete candidate exists; a time limit or any other reason certifies nothing.
    """
    reasons = list(exact.get("failure_reasons") or ())
    if exact.get("search_complete") and reasons == [CERTIFIED_INFEASIBLE_REASON]:
        return "certified_infeasible"
    if TIME_LIMIT_REASON in reasons:
        return "time_limit"
    return "uncertified"


def classify(row):
    p, e = row["progressive"], row["exact"]
    # A child that fails the shared check is never compared or counted as a gap, even
    # when the evaluator passed it; the two checks must agree before a gap is reported.
    invalid = [name for name, side in (("progressive", p), ("exact", e)) if side.get("shared_check_violations")]
    if invalid:
        return {
            "outcome": "both_children_invalid" if len(invalid) == 2 else invalid[0] + "_child_invalid",
            "shared_check_violations": {name: row[name]["shared_check_violations"] for name in invalid},
        }
    if "vector" not in e:
        kind = exact_failure_kind(e)
        detail = {"exact_failure_kind": kind, "exact_failure_reasons": list(e.get("failure_reasons") or ())}
        if "vector" not in p:
            return {"outcome": f"both_failed_exact_{kind}", **detail}
        if kind == "certified_infeasible":
            # Progressive's child passed the independent evaluator, yet the exact search
            # claims no complete candidate exists: the two cannot both be right.
            return {"outcome": "CONTRADICTION_progressive_valid_exact_certified_infeasible", **detail}
        return {"outcome": f"exact_failed_{kind}", **detail}
    certified = e["certification"] == "OPTIMALITY_CERTIFIED"
    if "vector" not in p:
        return {"outcome": "progressive_failed_exact_found" if certified else "progressive_failed_exact_uncertified"}
    order = lex_compare(p["vector"], e["vector"])
    first = next((i for i, (x, y) in enumerate(zip(p["vector"], e["vector"], strict=True)) if abs(x - y) > TOL), None)
    gaps = [round(x - y, 6) for x, y in zip(p["vector"], e["vector"], strict=True)]
    outcome = {0: "equal", 1: "progressive_worse", -1: "exact_worse_CHECK"}[order]
    return {
        "outcome": outcome,
        "first_differing_component": first,
        "component_gaps": gaps,
        "plan_diff_gap": round(p["plan_diff_weighted_edit_cost"] - e["plan_diff_weighted_edit_cost"], 6),
    }


def parse_seeds(text):
    seeds = []
    for part in text.split(","):
        lo, _, hi = part.partition("-")
        seeds.extend(range(int(lo), int(hi or lo) + 1))
    return seeds


def output_dir(text):
    """The run directory: a relative path resolves against the current directory."""
    return Path(text).resolve()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seeds", default="0-9")
    # A relative --out resolves against the current directory, as for any CLI; the default
    # stays under the repository.
    parser.add_argument("--out", default=str(ROOT / "gap_runs" / "pilot_v1"))
    parser.add_argument("--time-limit", type=float, default=120.0)
    args = parser.parse_args()
    out = output_dir(args.out)
    out.mkdir(parents=True, exist_ok=True)
    rows_path = out / "rows.jsonl"
    counts, rows = {}, []
    with rows_path.open("w", encoding="utf-8") as handle:
        for seed in parse_seeds(args.seeds):
            instance = generate_gap_instance(seed)
            (out / f"{instance.instance_id}_summary.json").write_text(json.dumps(instance.summary(), indent=2))
            for scenario in instance.scenarios:
                try:
                    row = run_one(instance, scenario, args.time_limit)
                except Exception as exc:  # retained, never hidden
                    row = {
                        "instance_id": instance.instance_id,
                        "family": scenario.family.value,
                        "comparison": {"outcome": "harness_error"},
                        "error": f"{type(exc).__name__}: {exc}",
                    }
                rows.append(row)
                handle.write(json.dumps(row) + "\n")
                handle.flush()
                outcome = row["comparison"]["outcome"]
                counts[outcome] = counts.get(outcome, 0) + 1
                print(
                    instance.instance_id,
                    row["family"],
                    outcome,
                    row.get("progressive", {}).get("seconds"),
                    row.get("exact", {}).get("seconds"),
                    flush=True,
                )
    summary = {"seeds": args.seeds, "time_limit_s": args.time_limit, "row_count": len(rows), "outcomes": counts}
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
