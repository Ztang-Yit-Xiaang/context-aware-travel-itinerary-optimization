"""Road evidence for edits made after a plan was accepted.

A new stop order gets its roads at preview. A road that replaces a registered one must still
start and end at the plan's places. A one-stop round trip is a route when both of its roads
were checked. The roads are offline simulated networks, so a passing case says the product
handles the evidence consistently, not that a real road is open.
"""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

import pytest

from itinerary_system.product_app import trip_replanner as replanner
from itinerary_system.product_app.geography_v2 import build_geographic_workspace_v2
from itinerary_system.product_app.routing_runtime import RuntimeRoutingService
from itinerary_system.product_app.trip_planning import PersonalTripParameters
from itinerary_system.product_app.workspace import WorkspaceError
from tests.product_app.test_accepted_plan_rules import _CoastRoads, _official
from tests.product_app.test_hosted_storage_bounds import _StraightRoads
from tests.product_app.test_plan_rules_after_edits import GOLDEN_GATE, KINGS_CANYON, Trip, dated_trip, stay


class _CountedRoads(_StraightRoads):
    def __init__(self):
        self.routed = 0

    def fetch(self, url, **kwargs):
        self.routed += "/route/" in url
        return super().fetch(url, **kwargs)


@pytest.mark.parametrize("extra", [(), (stay(KINGS_CANYON, 45),)], ids=["order", "order and stay"])
def test_a_new_stop_order_gets_its_roads_at_preview_and_acceptance_fetches_none(monkeypatch, extra):
    roads = _CountedRoads()
    trip = dated_trip("2026-12-17", roads)
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    assert _day_stops(trip, 4) == ["sequoia_national_park", KINGS_CANYON]
    planned = roads.routed
    first = {"type": "set_stop_order", "target": KINGS_CANYON, "parameters": {"day": 4, "sequence_index": 0}}
    # The plan keeps road geometry only for the legs it drives, so the three legs of the new
    # order were missing and this edit used to fail with draft_candidate_route_evidence_missing.
    preview = trip.preview(first, *extra)
    assert preview["state"] == "eligible", preview["message"]
    checked = preview["route_validation"]
    assert checked["required_leg_count"] == checked["road_validated_leg_count"] > 0
    fetched = roads.routed - planned
    assert fetched == 3
    trip.accept()
    assert roads.routed - planned == fetched
    assert _day_stops(trip, 4) == [KINGS_CANYON, "sequoia_national_park"]


def _day_stops(trip, day):
    return next(row["stop_ids"] for row in trip.plan["ordered_days"] if row["day"] == day)


def _road(latitude, *, avoid, ids=("monterey_test", "south_test")):
    """A checked road from the Monterey coast to Santa Barbara on the simulated coast network."""
    from dataclasses import asdict, fields

    from itinerary_system.routing.matrix import RouteMatrixCell

    router = RuntimeRoutingService(base_url="http://127.0.0.1:5000", transport=_CoastRoads())
    places = dict(zip(ids, ((latitude, -121.902), (34.445, -119.68)), strict=True))
    row = asdict(replanner._road_leg(router, *ids, places, avoid))
    row.update(route_leg_id=f"leg_{ids[0]}_{ids[1]}", context_snapshot_id="test_ctx")
    return {field.name: row[field.name] for field in fields(RouteMatrixCell)}


def _registered(*cells):
    return {
        "matrix_id": "testid",
        "source_content_sha256": "a" * 64,
        "context_snapshot_id": "test_ctx",
        "cells": list(cells),
        "entity_ids": ["monterey_test", "south_test"],
    }


def _merge(base, *cells):
    from itinerary_system.product_app.route_delta import apply_edit_route_evidence, edit_route_evidence

    return apply_edit_route_evidence(base, edit_route_evidence(base, list(cells)))


def test_a_detour_must_start_and_end_where_the_road_it_replaces_did():
    through_big_sur = _road(36.622, avoid=False)
    assert replanner._crosses_big_sur(through_big_sur["geometry"])
    detour = _road(36.622, avoid=True)
    assert not replanner._crosses_big_sur(detour["geometry"])
    merged = _merge(_registered(through_big_sur), detour)
    assert len(merged["cells"]) == 1 and not replanner._crosses_big_sur(merged["cells"][0]["geometry"])
    # The same detour drawn from a point 11 km north was accepted under the same place ids.
    moved = _road(36.722, avoid=True)
    with pytest.raises(WorkspaceError) as refused:
        _merge(_registered(through_big_sur), moved)
    assert refused.value.code == "route_edit_evidence_invalid"


def test_a_road_for_a_table_only_pair_must_meet_the_places_other_checked_roads():
    # The plan has only a table time for this pair, and a checked road back from the south.
    table_only = {**_road(36.622, avoid=True), "geometry": []}
    back = _road(36.622, avoid=True)
    back = {
        **back,
        "origin_id": "south_test",
        "destination_id": "monterey_test",
        "route_leg_id": "leg_south_test_monterey_test",
        "geometry": back["geometry"][::-1],
    }
    base = _registered(table_only, back)
    merged = _merge(base, _road(36.622, avoid=True))
    assert len(merged["cells"]) == 2 and all(len(cell["geometry"]) >= 2 for cell in merged["cells"])
    with pytest.raises(WorkspaceError) as refused:
        _merge(base, _road(36.722, avoid=True))
    assert refused.value.code == "route_edit_evidence_invalid"


AIRPORT = "san_francisco_international_airport"


def _one_stop_round_trip(monkeypatch):
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    trip = Trip()
    parameters = PersonalTripParameters(
        start_city="San Francisco",
        end_city="San Francisco",
        total_days=1,
        required_place_ids=[GOLDEN_GATE],
        visit_days={GOLDEN_GATE: 1},
        visit_minutes={GOLDEN_GATE: 45},
        pace="active",
        max_daily_drive_minutes=300,
        verify_official=True,
    )
    return trip, {"type": "replan_trip", "target": "trip", "parameters": parameters.model_dump()}


def test_a_one_stop_round_trip_is_previewed_saved_and_reloaded(monkeypatch):
    trip, replan = _one_stop_round_trip(monkeypatch)
    # Both roads were checked, and the map layer still refused every one-stop plan with
    # draft_geography_evidence_mismatch because it asked for two stops.
    preview = trip.preview(replan)
    assert preview["state"] == "eligible", preview["message"]
    shown = preview["geography_plan"]
    assert [
        (leg["properties"]["origin_id"], leg["properties"]["destination_id"])
        for leg in shown["validated_legs"]["features"]
    ] == [(AIRPORT, GOLDEN_GATE), (GOLDEN_GATE, AIRPORT)]
    assert shown["coverage"]["complete"] is True and shown["coverage"]["gap_count"] == 0
    assert preview["route_validation"]["required_leg_count"] == 2
    trip.accept()
    assert trip.plan["sequence"] == [GOLDEN_GATE]
    assert [row["stop_ids"] for row in trip.plan["ordered_days"]] == [[GOLDEN_GATE]]


def _one_stop_geography(trip, legs, drop=()):
    """The map layer's view of the accepted one-stop plan with these declared day roads."""
    compiler = trip.compiler
    plan = compiler.parent_plan
    matrix = deepcopy(compiler._base_bundle.route_matrix)
    matrix["cells"] = [row for row in matrix["cells"] if (row["origin_id"], row["destination_id"]) not in drop]
    other = {**plan, "plan_id": plan["plan_id"] + "_shown"}
    workspace = build_geographic_workspace_v2(
        SimpleNamespace(route_matrix=matrix, parent_plan=plan, child_plan=other),
        route_legs_by_plan={
            other["plan_id"]: [
                {"day": 1, "origin_id": origin, "destination_id": destination} for origin, destination in legs
            ]
        }
        | {
            plan["plan_id"]: [
                {"day": 1, "origin_id": AIRPORT, "destination_id": GOLDEN_GATE},
                {"day": 1, "origin_id": GOLDEN_GATE, "destination_id": AIRPORT},
            ]
        },
    )
    return workspace, next((row for row in workspace.get("plans", ()) if row["plan_id"] == other["plan_id"]), None)


def test_one_stop_geography_needs_every_declared_road(monkeypatch):
    trip, replan = _one_stop_round_trip(monkeypatch)
    assert trip.preview(replan)["state"] == "eligible"
    trip.accept()
    out, back = (AIRPORT, GOLDEN_GATE), (GOLDEN_GATE, AIRPORT)

    _workspace, shown = _one_stop_geography(trip, [out, back])
    assert shown["coverage"]["complete"] is True and shown["coverage"]["required_leg_count"] == 2

    # The day ends somewhere else. The road to that end is its own directed pair: a checked
    # road to the hotel passes, and a table time with no road to Los Angeles is a gap.
    _workspace, shown = _one_stop_geography(trip, [out, (GOLDEN_GATE, "hotel_zephyr_san_francisco")])
    assert shown["coverage"]["complete"] is True
    assert [leg["properties"]["destination_id"] for leg in shown["validated_legs"]["features"]] == [
        GOLDEN_GATE,
        "hotel_zephyr_san_francisco",
    ]
    _workspace, shown = _one_stop_geography(trip, [out, (GOLDEN_GATE, "the_line_la")])
    assert shown["coverage"]["complete"] is False
    assert (shown["coverage"]["required_leg_count"], shown["coverage"]["gap_count"]) == (2, 1)

    # The return road has no evidence: a gap, never a silent pass.
    _workspace, shown = _one_stop_geography(trip, [out, back], drop={back})
    assert shown["coverage"]["complete"] is False and shown["coverage"]["gap_count"] == 1
    assert [gap["properties"]["origin_id"] for gap in shown["gaps"]["features"]] == [GOLDEN_GATE]

    # One stop with no declared roads is not a route, and neither is one with only the road in.
    for declared in ([], [out]):
        workspace, shown = _one_stop_geography(trip, declared)
        assert shown is None
        assert (workspace["status"], workspace["code"]) == ("unavailable", "plan_geography_invalid")
