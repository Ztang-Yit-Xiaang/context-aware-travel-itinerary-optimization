"""A shared identity must not widen a repair or parking override."""

from datetime import date
from pathlib import Path

from itinerary_system.product_app import california_places as ca
from itinerary_system.product_app import official_visit_hours, route_delta, service_places, trip_brief, trip_planning
from itinerary_system.product_app.choice_learning import Arm
from itinerary_system.product_app.trip_replanner import discovery_places


def test_each_alias_resolves_to_one_id_within_its_request_scope():
    assert ca.PLACE_ALIASES.keys() < ca.TRIP_PLACE_IDS < ca.PERSONAL_VISITS == trip_brief.PLACES.keys()
    assert ca.CITY_VISITS.isdisjoint(ca.TRIP_PLACE_IDS)
    assert ca.FORECAST_TAGS.keys() <= ca.PERSONAL_VISITS
    assert ca.COAST_VISITS.keys() == ca.VISIT_ALIASES.keys() <= ca.PERSONAL_VISITS
    seen = {}
    for key, names in trip_brief.PLACES.items():
        for name in names:
            normal = "".join(c for c in name.casefold() if c.isalnum())
            assert normal and seen.setdefault(normal, key) == key
    assert "uc_berkeley" not in trip_planning.TripPlanParameters.supported_places
    assert service_places.map_visit_key("Berkeley") is None
    assert service_places.map_visit_key("UC Berkley") == "uc_berkeley"
    assert service_places.map_visit_key("加州大學柏克萊分校") == "uc_berkeley"


def test_same_venue_in_brief_discovery_learning_and_weekday_filter():
    places = {p["place_id"] for p in discovery_places(Path(__file__).resolve().parents[2])}
    assert ca.INDOOR_VISITS.keys() <= places
    assert ca.INDOOR_VISITS.keys().isdisjoint(ca.OUTDOOR_VISITS)
    brief = trip_brief._local_brief("Day 1: MOXI\n第2天：舊金山現代藝術博物館")
    assert [(v.day, v.place_id) for v in brief.visits] == [
        (1, "interest_poi_681c39995fa57dba"),
        (2, "sf_museum_of_modern_art"),
    ]
    moxi, art = brief.visits
    assert Arm.from_point(dict(place_id=moxi.place_id)).topic == "science"
    assert Arm.from_point(dict(place_id=art.place_id)).indoor is True
    assert trip_planning.indoor_closed(date(2027, 1, 6), *ca.INDOOR_VISITS[art.place_id])
    assert not trip_planning.indoor_closed(date(2027, 1, 6), *ca.INDOOR_VISITS[moxi.place_id])
    assert Arm.from_point(dict(place_id="golden_gate_bridge", place_categories=[])).indoor is False
    assert Arm.from_point(dict(place_id="griffith_observatory", place_categories=["museum"])).indoor is None


def test_dated_parking_and_edit_overrides_are_separate():
    assert set(ca.DRIVING_ACCESS) == {"stearns_wharf", "griffith_observatory", "los_angeles_international_airport"}
    assert ca.DATED_ACCESS_POINTS == {
        "golden_gate_bridge": official_visit_hours.GOLDEN_GATE_PARKING,
        "kings_canyon_national_park": official_visit_hours.GRANT_GROVE_PARKING,
    }
    assert ca.DATED_ACCESS_POINTS.keys().isdisjoint(route_delta.DRIVING_ACCESS)
    for key, (original, parking) in route_delta.DRIVING_ACCESS.items():
        assert ca.PARKING[key].source.startswith("https://")
        assert route_delta.at_parking(key, parking)
        assert not route_delta.at_parking(key, original)
