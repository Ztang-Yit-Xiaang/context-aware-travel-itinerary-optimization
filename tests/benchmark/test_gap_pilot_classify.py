"""The gap pilot never counts a child plan that fails the shared independent check."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import run_gap_pilot  # noqa: E402


def _row(progressive_violations=(), exact_violations=()):
    return {
        "progressive": {
            "vector": [0.0, 2.0, 30.0],
            "plan_diff_weighted_edit_cost": 2.0,
            "shared_check_violations": list(progressive_violations),
        },
        "exact": {
            "certification": "OPTIMALITY_CERTIFIED",
            "failure_reasons": [],
            "vector": [0.0, 1.0, 30.0],
            "plan_diff_weighted_edit_cost": 1.0,
            "shared_check_violations": list(exact_violations),
        },
    }


def test_valid_children_are_compared():
    assert run_gap_pilot.classify(_row())["outcome"] == "progressive_worse"


def test_a_child_that_fails_the_shared_check_is_not_compared():
    result = run_gap_pilot.classify(_row(progressive_violations=["day_time_exceeded:1"]))
    assert result == {
        "outcome": "progressive_child_invalid",
        "shared_check_violations": {"progressive": ["day_time_exceeded:1"]},
    }
    assert "component_gaps" not in result


def test_the_pilot_evaluator_refuses_a_plan_that_ignores_the_disruption():
    from itinerary_system.benchmark.gap_instances import generate_gap_instance

    instance = generate_gap_instance(0)
    scenario = next(row for row in instance.scenarios if row.family.value == "attraction_closure")
    evaluator = run_gap_pilot.independent_evaluator(instance, scenario.request, "probe_method")
    # The unrepaired parent still visits the closed attraction.
    certificate = evaluator.evaluate(instance.parent)
    assert certificate.comparison_eligibility == "ineligible"
    assert certificate.failures
    assert all(failure.code != "route_matrix_not_publication_ready" for failure in certificate.failures)


def test_both_invalid_children_are_reported_together():
    result = run_gap_pilot.classify(_row(["a"], ["b"]))
    assert result["outcome"] == "both_children_invalid"
    assert result["shared_check_violations"] == {"progressive": ["a"], "exact": ["b"]}


def _failed_exact(search_complete, failure_reasons):
    return {
        "certification": "NO_CERTIFICATE",
        "search_complete": search_complete,
        "failure_reasons": list(failure_reasons),
        "shared_check_violations": [],
    }


def _progressive_failed():
    return {"status": "infeasible", "shared_check_violations": []}


CERTIFIED = (True, ["no_feasible_complete_candidate"])
TIME_LIMIT = (False, ["solver_time_limit"])
NO_GOOD_LIMIT = (False, ["no_good_limit_reached"])
CRASH = (False, ["ValueError:boom"])


@pytest.mark.parametrize(
    ("exact", "outcome", "kind"),
    [
        (CERTIFIED, "both_failed_exact_certified_infeasible", "certified_infeasible"),
        (TIME_LIMIT, "both_failed_exact_time_limit", "time_limit"),
        (NO_GOOD_LIMIT, "both_failed_exact_uncertified", "uncertified"),
        (CRASH, "both_failed_exact_uncertified", "uncertified"),
    ],
)
def test_both_failed_separates_certified_infeasibility_from_time_limits(exact, outcome, kind):
    row = {"progressive": _progressive_failed(), "exact": _failed_exact(*exact)}
    result = run_gap_pilot.classify(row)
    assert result["outcome"] == outcome
    assert result["exact_failure_kind"] == kind
    assert result["exact_failure_reasons"] == exact[1]


@pytest.mark.parametrize(
    ("exact", "outcome"),
    [
        (CERTIFIED, "CONTRADICTION_progressive_valid_exact_certified_infeasible"),
        (TIME_LIMIT, "exact_failed_time_limit"),
        (NO_GOOD_LIMIT, "exact_failed_uncertified"),
        (CRASH, "exact_failed_uncertified"),
    ],
)
def test_progressive_child_against_a_failed_exact_run(exact, outcome):
    row = _row()
    row["exact"] = _failed_exact(*exact)
    assert run_gap_pilot.classify(row)["outcome"] == outcome


def test_incomplete_search_is_never_certified_infeasible():
    # The certified reason without a complete search certifies nothing.
    row = _row()
    row["exact"] = _failed_exact(False, ["no_feasible_complete_candidate"])
    assert run_gap_pilot.classify(row)["outcome"] == "exact_failed_uncertified"


@pytest.mark.parametrize(
    ("certification", "outcome"),
    [
        ("OPTIMALITY_CERTIFIED", "progressive_failed_exact_found"),
        ("FEASIBILITY_CERTIFIED", "progressive_failed_exact_uncertified"),
    ],
)
def test_progressive_failed_exact_found(certification, outcome):
    row = _row()
    row["progressive"] = _progressive_failed()
    row["exact"]["certification"] = certification
    assert run_gap_pilot.classify(row)["outcome"] == outcome


def test_equal_vectors_and_an_exact_worse_vector_are_reported():
    row = _row()
    row["progressive"]["vector"] = list(row["exact"]["vector"])
    assert run_gap_pilot.classify(row)["outcome"] == "equal"
    row["progressive"]["vector"] = [0.0, 0.0, 30.0]
    assert run_gap_pilot.classify(row)["outcome"] == "exact_worse_CHECK"


def test_relative_out_resolves_against_the_current_directory(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert run_gap_pilot.output_dir("runs/x") == (tmp_path / "runs" / "x").resolve()
    assert (
        run_gap_pilot.output_dir(str(run_gap_pilot.ROOT / "gap_runs" / "pilot_v1"))
        == (run_gap_pilot.ROOT / "gap_runs" / "pilot_v1").resolve()
    )
