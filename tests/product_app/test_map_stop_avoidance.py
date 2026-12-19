"""A stop placed on the map of a plan that avoids Big Sur is routed around the corridor.

The map step checks the direct road to the new stop. The plan's avoidance rule then routes the
same directed pair again through Highway 101. Both roads used to reach the route evidence, and
the preview failed with route_edit_evidence_invalid. These cases run the real API on a simulated
coast network: one road around the corridor that fits the day, one that makes the day too long,
and one stop inside the corridor that no road can reach without crossing it.
"""

from __future__ import annotations

import uuid

import pytest
from starlette.testclient import TestClient

from itinerary_system.product_app import trip_replanner as replanner
from itinerary_system.product_app.api import create_product_app
from itinerary_system.product_app.config import ProductRuntimeConfig
from itinerary_system.product_app.routing_runtime import RuntimeRoutingService
from itinerary_system.product_app.runtime import ProductRuntime
from itinerary_system.product_app.trip_planning import BIXBY, POINT_LOBOS, TripPlanParameters
from tests.product_app.test_accepted_plan_rules import ROOT, _CoastRoads, _official

MONTEREY_COAST = (36.622, -121.902)
INSIDE_BIG_SUR = (36.16, -121.67)


class Visitor:
    def __init__(self, state_root):
        config = ProductRuntimeConfig.from_environment(
            repository_root=ROOT,
            registry_path=ROOT / "configs/product_app_registry.json",
            state_root=state_root,
            additional_allowed_authorities=("testserver",),
        )
        routing = RuntimeRoutingService(base_url="http://127.0.0.1:5000", transport=_CoastRoads())
        self.client = TestClient(
            create_product_app(runtime=ProductRuntime(config, routing=routing)), raise_server_exceptions=False
        )
        self.client.__enter__()
        created = self.client.post("/api/sessions", json={}).json()
        self.session = created["session"]
        self.headers = {"X-Session-Token": created["mutation_token"]}
        self.url = "/api/sessions/" + self.session["session_id"]

    def post(self, path, **body):
        response = self.client.post(
            self.url + path, headers=self.headers, json={"expected_revision": self.session["revision"], **body}
        )
        payload = response.json()
        if isinstance(payload.get("session"), dict):
            self.session = payload["session"]
        return response.status_code, payload

    def plan(self):
        view = self.client.get(self.url, headers=self.headers).json()
        self.session = view["session"]
        plans = view["workspace"]["geography"]["plans"]
        return next(plan for plan in plans if plan["plan_id"] == self.session["accepted_plan_id"])

    def accept(self):
        return self.post("/accept", confirmation="accept_evaluated_repair", idempotency_key="idem-" + uuid.uuid4().hex)

    def place_stop(self, point, minutes):
        """Pick a point on the day-6 road to Stearns Wharf, confirm it and preview the draft."""
        leg = next(
            leg["properties"]
            for leg in self.plan()["validated_legs"]["features"]
            if leg["properties"]["destination_id"] == "stearns_wharf"
        )
        status, snap = self.post(
            "/map/snap-preview",
            latitude=point[0],
            longitude=point[1],
            operation_intent="add_custom_waypoint",
            selected_day=6,
            selected_route_segment_id=leg["route_leg_id"],
            travel_mode="driving",
        )
        assert status == 200, snap
        exact = {"mode": "exact", "preferred_minutes": minutes, "minimum_minutes": minutes, "maximum_minutes": minutes}
        status, confirmed = self.post(
            f"/map/snap-previews/{snap['snap_preview_id']}/confirm",
            name="Test stop",
            role="scenic_stop",
            duration=exact,
            warning_acknowledged=False,
        )
        assert status == 200, confirmed
        return self.post("/preview")

    def clear(self):
        status, _payload = self.post("/draft/undo")
        assert status == 200


@pytest.fixture
def avoiding(tmp_path, monkeypatch):
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    visitor = Visitor(tmp_path / "state")
    stops = [stop["properties"]["stop_id"] for stop in visitor.plan()["stops"]["features"]]
    parameters = TripPlanParameters(
        required_place_ids=sorted(set(stops) - {BIXBY} | {POINT_LOBOS}),
        excluded_place_ids=[BIXBY],
        avoid_regions=["big_sur"],
        verify_official=True,
    )
    status, _payload = visitor.post(
        "/draft/operations",
        type="replan_trip",
        target="trip",
        source="map",
        parameters=parameters.model_dump(),
        evidence_refs=[],
    )
    assert status == 200
    status, preview = visitor.post("/preview")
    assert status == 200 and (preview.get("proposal") or preview)["state"] == "eligible"
    assert visitor.accept()[0] == 200
    yield visitor
    visitor.client.__exit__(None, None, None)


def _day_six_roads(plan):
    roads = []
    for leg in plan["validated_legs"]["features"]:
        if leg["properties"]["day"] == 6:
            line = [(latitude, longitude) for longitude, latitude in leg["geometry"]["coordinates"]]
            roads.append((leg["properties"], replanner._crosses_big_sur(line)))
    return roads


def _failures(proposal):
    return {row["code"] for row in ((proposal.get("repair") or {}).get("certificate") or {}).get("failures") or ()}


def test_a_map_stop_before_the_corridor_is_previewed_and_saved_on_the_highway_101_detour(avoiding):
    before = avoiding.plan()["content_hash"]
    status, payload = avoiding.place_stop(MONTEREY_COAST, 30)
    proposal = payload.get("proposal") or payload
    assert status == 200, payload
    assert proposal["state"] == "eligible"
    roads = _day_six_roads(proposal["geography_plan"])
    assert len(roads) == 3 and not any(crosses for _leg, crosses in roads)
    onward = next(leg for leg, _crosses in roads if leg["destination_id"] == "stearns_wharf")
    assert onward["origin_id"].startswith("waypoint_")
    assert onward["geometry_source"] == "runtime_osrm_geojson_via_highway_101"
    assert avoiding.plan()["content_hash"] == before  # Nothing is saved before acceptance.
    assert avoiding.accept()[0] == 200
    saved = _day_six_roads(avoiding.plan())
    assert len(saved) == 3 and not any(crosses for _leg, crosses in saved)


def test_a_map_stop_whose_detour_makes_the_day_too_long_is_refused_for_that_reason(avoiding):
    before = avoiding.plan()["content_hash"]
    # 2 + 225 minutes of driving, a 470-minute stay and the 45-minute wharf visit pass 720 minutes.
    status, payload = avoiding.place_stop(MONTEREY_COAST, 470)
    proposal = payload.get("proposal") or payload
    assert status == 200, payload
    assert proposal["state"] == "ineligible"
    assert _failures(proposal) == {"day_time_exceeded"}
    assert not any(crosses for _leg, crosses in _day_six_roads(proposal["geography_plan"]))
    assert avoiding.accept()[0] == 409
    assert avoiding.plan()["content_hash"] == before


def test_a_map_stop_inside_the_corridor_is_refused_and_the_plan_stays(avoiding):
    before = avoiding.plan()["content_hash"]
    status, payload = avoiding.place_stop(INSIDE_BIG_SUR, 30)
    assert status == 409
    assert payload["detail"] == "trip_planning_avoidance_route_unavailable"
    assert avoiding.plan()["content_hash"] == before
    avoiding.clear()
    # The same visitor can still place a stop the detour can reach.
    status, payload = avoiding.place_stop(MONTEREY_COAST, 30)
    assert status == 200 and (payload.get("proposal") or payload)["state"] == "eligible"
