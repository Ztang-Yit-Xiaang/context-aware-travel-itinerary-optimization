"""A later edit of an accepted whole-trip plan keeps the rules that plan was checked under.

The planner avoids Big Sur when asked or when the highway is closed, schedules visits inside
reviewed official hours, keeps required stops off rest days and plans under the traveler's
driving cap. Edits and follow-up requests made afterwards used to drop each of these.
"""

from __future__ import annotations

import tempfile
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

import pytest

from itinerary_system.evaluation import PlanEvaluator
from itinerary_system.product_app import official_travel
from itinerary_system.product_app import trip_replanner as replanner
from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.official_travel import OFFICIAL_URLS
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.routing_runtime import RuntimeRoutingService
from itinerary_system.product_app.service import ProductService
from itinerary_system.product_app.trip_planning import (
    BIXBY,
    POINT_LOBOS,
    DatedBigSurParameters,
    IndividualizedTripParameters,
    PersonalTripParameters,
    TripPlanParameters,
    YosemiteExtensionParameters,
    pace_limits,
    resolve_trip_profile,
)
from itinerary_system.product_app.workspace import WorkspaceError
from tests.product_app.test_hosted_storage_bounds import _StraightRoads
from tests.repair import test_rest_days as rest

ROOT = Path(__file__).resolve().parents[2]
BIG_SUR_COAST = (36.1, -121.6)


class _CoastRoads(_StraightRoads):
    """Roads from the Monterey coast to the south follow Highway 1 through Big Sur."""

    def fetch(self, url, **kwargs):
        reply = super().fetch(url, **kwargs)
        if "/route/" not in url or reply.get("code") != "Ok":
            return reply
        line = reply["routes"][0]["geometry"]["coordinates"]
        (lon_a, lat_a), (lon_b, lat_b) = line[0], line[-1]
        coast = min((lon_a, lat_a), (lon_b, lat_b), key=lambda point: point[0])
        south = min(lat_a, lat_b)
        if coast[0] < -121.75 and coast[1] > 36.45 and south < 35.7:
            middle = [BIG_SUR_COAST[1], BIG_SUR_COAST[0]]
            reply["routes"][0]["geometry"]["coordinates"] = [line[0], middle, line[-1]]
        return reply


def _official(
    *, big_sur, hearst, channel_islands=False, redwood=False, yosemite=False, visitor_access=False, highway=False
):
    names = (["big_sur_park"] if big_sur else []) + (["highway_1"] if big_sur or visitor_access or highway else [])
    names += ["hearst_castle"] if hearst else []
    names += list(official_travel.VISITOR_ACCESS_URLS) if visitor_access else []
    assert not (channel_islands or redwood or yosemite)
    return [
        {
            "source_id": name,
            "url": OFFICIAL_URLS[name],
            "retrieved_at": datetime.now(UTC).isoformat(),
            "body_sha256": "0" * 64,
            "excerpt": "",
            "source_dates": [],
            "scope": "",
            "status": "retrieved",
            "park_access": "open",
            "big_sur_highway_closure": False,
            "private_vehicle_to_castle": None,
        }
        for name in names
    ]


def _compiler(transport):
    service = ProductService(
        ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
        Path(tempfile.mkdtemp(prefix="accepted-rules-")),
        copilot=DeterministicCopilotAdapter(),
    )
    session, _token, _view = service.create_session(service.registry.default.run_id)
    compiler = service.compiler_for_session(session)
    compiler.planning_router = RuntimeRoutingService(base_url="http://127.0.0.1:5000", transport=transport)
    return compiler


def _replan(compiler, parameters):
    compiled = compiler.compile(
        [{"type": "replan_trip", "target": "trip", "parameters": parameters.model_dump()}],
        accepted_plan_id=compiler.parent_plan_id,
    )
    assert compiled.state == "eligible", compiled.reason
    bundle = compiled.runtime_execution["planning_bundle"]
    return compiler.for_parent(compiled.child_plan, planning_bundle=bundle), bundle


def test_an_empty_rest_day_survives_the_independent_check_and_replay(monkeypatch):
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    compiler = _compiler(_StraightRoads())
    pins = {"golden_gate_bridge": 1, "uc_berkeley": 3, "stanford_university_main_quad": 4}
    request = PersonalTripParameters(
        start_city="San Francisco",
        end_city="San Francisco",
        pace="relaxed",
        total_days=4,
        required_place_ids=list(pins),
        visit_days=pins,
        visit_minutes={},
        verify_official=True,
    )
    accepted, bundle = _replan(compiler, request)
    assert [row["stop_ids"] for row in bundle["days"]] == [
        [key] if key else [] for key in ("golden_gate_bridge", None, "uc_berkeley", "stanford_university_main_quad")
    ]
    assert bundle["plan"]["lodging_assignments"]["1"] == bundle["plan"]["lodging_assignments"]["2"]
    assert accepted.parent_plan["ordered_days"][1]["stop_ids"] == []
    assert replanner.validate_planning_bundle(compiler.parent_plan, bundle)
    duration = {"mode": "exact", "preferred_minutes": 75, "minimum_minutes": 75, "maximum_minutes": 75}
    edit = accepted.compile(
        [{"type": "set_stop_duration", "target": "uc_berkeley", "parameters": {"duration": duration}}],
        accepted_plan_id=accepted.parent_plan_id,
    )
    assert edit.state == "eligible"
    assert edit.child_plan["ordered_days"][1] == {"day": 2, "stop_ids": []}
    assert {leg["day"] for leg in edit.route_legs} == {1, 3, 4}
    assert edit.child_plan["lodging_assignments"] == bundle["plan"]["lodging_assignments"]
    bundle["days"][1]["end_anchor_id"] = "different_hotel"
    with pytest.raises(WorkspaceError):
        replanner.validate_planning_bundle(compiler.parent_plan, bundle)


def _swap(compiler):
    stops = sorted(set(compiler.parent_stop_ids) - {BIXBY} | {POINT_LOBOS})
    return dict(required_place_ids=stops, excluded_place_ids=[BIXBY], avoid_regions=["big_sur"], verify_official=True)


@pytest.fixture(scope="module")
def avoiding_big_sur():
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _official)
        compiler = _compiler(_CoastRoads())
        child, bundle = _replan(compiler, TripPlanParameters(**_swap(compiler)))
        assert bundle["enforced_avoid_big_sur"]
        yield child


def test_an_added_visit_prices_changes_separately_from_checked_driving(avoiding_big_sur):
    request = TripPlanParameters(required_place_ids=["hearst_castle"], verify_official=True)
    revised, bundle = _replan(avoiding_big_sur, request)
    parent = avoiding_big_sur.parent_plan
    assert "hearst_castle" in revised.parent_plan["sequence"]
    assert set(parent["sequence"]) <= set(revised.parent_plan["sequence"])
    _, _, _, cert = replanner.validate_planning_bundle(parent, bundle)
    travel = sum(cert["metrics"][f"day_{day}_travel_minutes"] for day in range(1, 8))
    solver = bundle["solver"]
    assert solver["solver_backend"] == "daily_path_dp"
    assert solver["driving_minutes"] == pytest.approx(travel)
    assert solver["optional_visit_penalty_minutes"] == 0
    # The directed fixture changes one night, one visit day and one pair.
    assert solver["preservation_penalty_minutes"] == 45 + 20 + 5
    assert bundle["planner_run"]["objective_value"] == pytest.approx(travel + 70)


def test_a_later_edit_keeps_the_accepted_plans_big_sur_avoidance(avoiding_big_sur):
    child = avoiding_big_sur
    # Point Lobos on day 6 adds a new road from the Monterey coast south to Santa Barbara.
    moved = child.compile(
        [{"type": "set_stop_day", "target": POINT_LOBOS, "parameters": {"day": 6}}],
        accepted_plan_id=child.parent_plan_id,
    )
    # The edit is checked on the Highway 101 detour; that longer day may then be ineligible.
    assert moved.state in {"eligible", "ineligible"}
    cells = {(c["origin_id"], c["destination_id"]): c for c in moved.source_bundle.route_matrix["cells"]}
    legs = [(leg["origin_id"], leg["destination_id"]) for leg in moved.route_legs]
    new_roads = [pair for pair in legs if POINT_LOBOS in pair]
    assert len(new_roads) == 2
    assert not any(replanner._crosses_big_sur(cells[pair]["geometry"]) for pair in legs)
    assert all(cells[pair]["geometry_source"].endswith("_via_highway_101") for pair in new_roads)


@pytest.fixture(scope="module")
def dated_trip():
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _official)
        compiler = _compiler(_StraightRoads())
        yield _replan(compiler, DatedBigSurParameters(**_swap(compiler), start_date="2026-12-18"))


def test_a_later_edit_keeps_the_reviewed_official_hours(dated_trip):
    child, bundle = dated_trip
    assert bundle["official_visit_access"]["kings_canyon_national_park"]["closes"] == 990
    six_hours = {
        "duration": {"mode": "exact", "preferred_minutes": 360, "minimum_minutes": 360, "maximum_minutes": 360}
    }
    longer = child.compile(
        [{"type": "set_stop_duration", "target": "kings_canyon_national_park", "parameters": six_hours}],
        accepted_plan_id=child.parent_plan_id,
    )
    assert longer.state == "ineligible"
    assert "official_visit_ends_after_close" in {failure["code"] for failure in longer.certificate["failures"]}


def test_a_rest_day_cannot_hold_a_stop_the_accepted_plan_required():
    parent = rest._parent()
    rested = replace(
        parent,
        selected_stops=(*(s for s in parent.selected_stops if s["day"] != 3), {"stop_id": "near", "day": 3}),
        day_assignments={**{s: d for s, d in rest.STOPS.items() if d != 3}, "near": 3},
        sequence=("a", "b", "near", "d"),
    )
    config = rest._evaluator("relaxed").config

    def codes(evaluator_config):
        report = PlanEvaluator(route_matrix=rest._matrix(), config=evaluator_config, reference_plan=parent)
        return {failure.code for failure in report.evaluate_final_plan(rested).failures}

    assert "rest_days_insufficient" not in codes(config)
    assert "hotel_stay_changed" in codes(replace(config, stay_days=(3,)))
    assert "rest_days_insufficient" in codes(replace(config, rest_day_fixed_stop_ids=("near",)))


def test_edit_checks_carry_the_accepted_plans_required_stops_and_hours(dated_trip):
    child, bundle = dated_trip
    assert bundle["solver"]["place_catalog_version"] == "california-v1"
    _, day_config, _ = child._runtime_inputs()
    fields = child._evaluator_rule_fields(day_config)
    assert set(fields["rest_day_fixed_stop_ids"]) == set(bundle["required_stop_ids"])
    assert fields["official_visit_access"] == bundle["official_visit_access"]


def test_a_dated_swap_keeps_the_stated_driving_cap():
    previous = TripPlanParameters(max_daily_drive_minutes=180).model_dump()
    dated = DatedBigSurParameters(
        required_place_ids=[POINT_LOBOS],
        excluded_place_ids=[BIXBY],
        avoid_regions=["big_sur"],
        verify_official=True,
        start_date="2027-03-03",
    )
    assert resolve_trip_profile(dated, {"effective_parameters": previous}).max_daily_drive_minutes == 180


def test_a_yosemite_extension_keeps_a_lower_cap_and_asks_before_dropping_rest_days():
    extension = YosemiteExtensionParameters(
        additional_yosemite_days=3, required_place_ids=["yosemite_national_park"], verify_official=True
    )
    capped = TripPlanParameters(max_daily_drive_minutes=300).model_dump()
    assert pace_limits(resolve_trip_profile(extension, {"effective_parameters": capped}))[0] == 300
    personalized = IndividualizedTripParameters(total_days=7, pace="balanced").model_dump()
    with pytest.raises(WorkspaceError) as refused:
        resolve_trip_profile(extension, {"effective_parameters": personalized})
    assert refused.value.code == "trip_planning_extension_profile_requires_clarification"


def test_the_bixby_swap_keeps_the_days_after_a_personalized_plan_with_exclusions():
    days = [["golden_gate_bridge"], [BIXBY, "stanford_university_main_quad"], ["stearns_wharf"]]
    parent = {
        "sequence": [s for day in days for s in day],
        "ordered_days": [{"day": i + 1, "stop_ids": d} for i, d in enumerate(days)],
    }
    requested = sorted(set(parent["sequence"]) - {BIXBY} | {POINT_LOBOS})
    personalized = IndividualizedTripParameters(
        total_days=3,
        pace="active",
        required_place_ids=requested,
        excluded_place_ids=[BIXBY, "hearst_castle"],
        avoid_regions=["big_sur"],
        verify_official=True,
    )
    fixed = replanner._fixed_replacement(personalized, parent)
    assert fixed == [["golden_gate_bridge"], [POINT_LOBOS, "stanford_university_main_quad"], ["stearns_wharf"]]
    # An excluded stop that is still on the trip is a real change, so the days are re-planned.
    removing = personalized.model_copy(update={"excluded_place_ids": [BIXBY, "stearns_wharf"]})
    assert replanner._fixed_replacement(removing, parent) is None
