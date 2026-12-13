"""Chat edits apply the pace the accepted plan was planned under (option A: none without one).

A whole-trip plan keeps its parameters in its planning bundle, which travels with every
accepted child and is restored after a restart. The demo package stands in for such a plan:
it is given a planning bundle whose only difference is the traveller's profile. Its days drive
up to 604 minutes and no two nights share a hotel, so under a relaxed pace (210 driving
minutes a day, one rest day per four days) every edited child breaks both limits.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from itinerary_system.product_app.draft_compiler import FrozenDraftCompiler
from itinerary_system.product_app.product_demo import load_product_demo_package
from itinerary_system.product_app.trip_planning import IndividualizedTripParameters, TripPlanParameters

ROOT = Path(__file__).resolve().parents[2]
BIXBY = "bixby_creek_bridge_viewpoint"
PFEIFFER = "pfeiffer_big_sur_state_park"
# Bixby carries a weather finding of its own, so the typed edit targets another day.
STEARNS = "stearns_wharf"
DURATION = {
    "type": "set_stop_duration",
    "target": STEARNS,
    "parameters": {
        "duration": {"mode": "exact", "preferred_minutes": 60, "minimum_minutes": 60, "maximum_minutes": 60}
    },
    "source": "typed_stop_editor",
}
REPLACE = {"type": "replace_nearby", "target": BIXBY, "parameters": {"candidate_id": PFEIFFER}}


@pytest.fixture(scope="module")
def demo():
    package = load_product_demo_package(ROOT, ROOT / "runs/california-coast-coherent-demo-v1")
    return FrozenDraftCompiler(package.primary_bundle.parent_plan, package.evidence_bundles, repository_root=ROOT)


def _with_profile(compiler, parameters):
    scenario = compiler._base_bundle.run_manifest["scenario"]
    bundle = {
        "route_matrix": compiler._base_bundle.route_matrix,
        "plan": compiler.parent_plan,
        "excluded_stop_ids": [],
        "required_stop_ids": [],
        "days": scenario["days"],
        "place_sources": scenario["place_sources"],
        "parameters": parameters.model_dump(),
        "effective_parameters": parameters.model_dump(),
    }
    return compiler.for_parent(compiler.parent_plan, planning_bundle=bundle)


def _codes(preview):
    return {row["code"] for row in (preview.certificate or {}).get("failures") or ()}


RELAXED = IndividualizedTripParameters(total_days=7, pace="relaxed")
NO_PACE = TripPlanParameters()


def test_the_accepted_pace_reaches_the_runtime_config_and_later_children(demo):
    _, config, _ = _with_profile(demo, RELAXED)._runtime_inputs()
    assert (config.pace, config.max_daily_travel_minutes, config.min_daily_rest_minutes) == ("relaxed", 210, 600)
    # A child compiler of the accepted plan keeps the same bundle and so the same limits.
    child = _with_profile(demo, RELAXED).for_parent(demo.parent_plan)
    assert child._runtime_inputs()[1].pace == "relaxed"
    # Option A: without a profile, only the stated cap (720 by default) binds; no pace.
    _, config, _ = _with_profile(demo, NO_PACE)._runtime_inputs()
    assert (config.pace, config.max_daily_travel_minutes) == (None, 720)
    _, config, _ = demo._runtime_inputs()
    assert (config.pace, config.max_daily_travel_minutes) == (None, None)


def test_a_typed_edit_on_a_relaxed_plan_is_refused_for_the_relaxed_limits(demo):
    # Any typed edit of the demo keeps the parent's Bixby weather finding (weather_infeasible),
    # so the pace shows in the added findings, not in the state alone.
    plain = demo.compile([DURATION], accepted_plan_id=demo.parent_plan_id)
    assert _codes(plain) == {"weather_infeasible"}
    relaxed = _with_profile(demo, RELAXED)
    refused = relaxed.compile([DURATION], accepted_plan_id=relaxed.parent_plan_id)
    assert refused.state == "ineligible"
    assert _codes(refused) == {"weather_infeasible", "daily_travel_exceeded", "rest_days_insufficient"}
    # The edited day itself (day 6, 295 driving minutes) breaks the relaxed driving cap.
    assert any(
        row["code"] == "daily_travel_exceeded" and "6" in row["evidence_refs"]
        for row in refused.certificate["failures"]
    )
    no_pace = _with_profile(demo, NO_PACE)
    assert _codes(no_pace.compile([DURATION], accepted_plan_id=no_pace.parent_plan_id)) == {"weather_infeasible"}


def test_a_repair_edit_on_a_relaxed_plan_finds_no_child_within_the_relaxed_limits(demo):
    assert demo.compile([REPLACE], accepted_plan_id=demo.parent_plan_id).state == "eligible"
    no_pace = _with_profile(demo, NO_PACE)
    assert no_pace.compile([REPLACE], accepted_plan_id=no_pace.parent_plan_id).state == "eligible"
    relaxed = _with_profile(demo, RELAXED)
    assert relaxed.compile([REPLACE], accepted_plan_id=relaxed.parent_plan_id).state != "eligible"


def test_the_copilot_reads_the_nights_of_the_plan_the_compiler_holds(demo):
    # The Copilot's rest days come from the accepted plan's own hotels, not the view's
    # baseline timeline (service_copilot passes accepted_lodging_by_day to build_trip_facts).
    nights = demo.accepted_lodging_by_day()
    assert nights == {int(day): hotel for day, hotel in demo.parent_plan["lodging_assignments"].items()}
    assert len(nights) >= 6
