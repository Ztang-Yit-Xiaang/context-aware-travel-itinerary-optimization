"""Forecast snapshots stay independent of the route certificate and of each traveler."""

import asyncio
from copy import deepcopy
from datetime import date
from types import SimpleNamespace

import pytest
import requests

from itinerary_system.product_app import trip_forecast as wx
from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.travel_preferences import TravelProfile
from itinerary_system.product_app.trip_brief import plan_from_text
from itinerary_system.product_app.trip_planning import PersonalTripParameters, validate_trip_parameters
from itinerary_system.product_app.workspace import WorkspaceError

TODAY = date(2027, 1, 2)


def _bundle():
    days = {"golden_gate_bridge": 1, "griffith_observatory": 2}
    p = PersonalTripParameters(
        start_city="San Francisco",
        end_city="Los Angeles",
        departure_date="2027-01-02",
        total_days=2,
        required_place_ids=list(days),
        excluded_place_ids=["santa_barbara"],
        visit_days=days,
        visit_minutes={"golden_gate_bridge": 60},
        max_daily_drive_minutes=300,
        verify_official=True,
    )
    return {
        "parameters": p.model_dump(),
        "plan": {
            "plan_id": "plan_1",
            "sequence": list(days),
            "day_assignments": days,
            "selected_stops": [{"poi_id": key, "visit_duration_minutes": 60} for key in days],
        },
        "place_sources": [
            {"entity_id": key, "name": key, "latitude": lat, "longitude": lon}
            for key, lat, lon in (
                ("golden_gate_bridge", 37.81, -122.48),
                ("griffith_observatory", 34.12, -118.30),
                ("stearns_wharf", 34.41, -119.69),
            )
        ],
    }


def _rain(points, window):
    calm = dict(chance=9, mm=0, high=20, low=8, gust=15, issues=[])
    return "2027-01-02T16:00:00Z", [
        {
            f"2027-01-0{i}": {**calm, "issues": ["Precipitation"], "chance": 80}
            if -118.6 < lon < -118.1 and i == 3
            else calm
            for i in range(2, 8)
        }
        for _, lon in points
    ]


def test_open_meteo_grid_never_substitutes_a_different_place_date_or_unit(monkeypatch):
    calls = []

    def get(url, params, timeout, allow_redirects):
        assert url == "https://api.open-meteo.com/v1/forecast" and not allow_redirects
        assert params["timezone"] == "America/Los_Angeles" and max(timeout) <= 5
        assert set(params) == {"latitude", "longitude", "daily", "timezone", "forecast_days"}
        calls.append(params)
        ok = {
            "daily_units": dict(wx.UNITS),
            "daily": {
                "time": ["2027-01-02", "2027-01-03"],
                **{k: [v, None] for k, v in zip(wx.UNITS, (95, 70, 12, 70, 24, 12), strict=True)},
            },
            "latitude": 34.12,
            "longitude": -118.30,
            "timezone": params["timezone"],
        }
        return SimpleNamespace(
            raise_for_status=lambda: None,
            json=lambda: [
                ok,
                {**ok, "latitude": 36.2},
                {**ok, "daily_units": {**ok["daily_units"], "precipitation_sum": "inch"}},
            ],
        )

    monkeypatch.setattr(requests, "get", get)
    points = ((34.12, -118.30),) * 3
    stamp, rows = wx._fetch(points, -101)
    assert rows[0]["2027-01-02"]["issues"] == ["Thunderstorms", "Precipitation", "Strong gusts"]
    assert rows[0]["2027-01-03"] is None and rows[1:] == [{}, {}]
    assert wx._fetch(points, -101) == (stamp, rows)
    assert len(calls) == 1


def test_forecast_reranks_same_weather_without_dropping_the_other_visits(monkeypatch):
    monkeypatch.setattr(wx, "_fetch", _rain)
    bundle = _bundle()
    before = deepcopy(bundle)
    coast = wx.trip_forecast(bundle, TravelProfile(signals={"coast": 1}), today=TODAY)
    culture = wx.trip_forecast(bundle, TravelProfile(chat_scores={"culture": 3}), today=TODAY)
    assert bundle == before
    assert len(coast["options"]) == len(culture["options"]) == 3
    assert coast["options"][0]["parameters"]["required_place_ids"][-1] == "stearns_wharf"
    assert culture["options"][0]["name"] == "Santa Barbara County Courthouse"
    assert culture["options"][1]["kind"] == "shift"
    assert culture["visits"][1]["date"] == "2027-01-03"
    proposal = {"state": "eligible", "runtime_execution": {"planning_bundle": bundle}}
    for option in culture["options"]:
        request = option["parameters"]
        wx.validate_weather_revision(proposal, bundle["parameters"], request)
        params = validate_trip_parameters(request)
        assert params.visit_days["golden_gate_bridge"] == 1 and params.visit_minutes["golden_gate_bridge"] == 60
        assert params.excluded_place_ids == ["santa_barbara"] and params.max_daily_drive_minutes == 300
        assert params.verify_official
        if option["kind"] == "swap":
            assert params.departure_date == "2027-01-02" and params.visit_days[params.required_place_ids[-1]] == 2
        else:
            assert params.departure_date == "2027-01-03" and params.visit_days == bundle["plan"]["day_assignments"]
        for tampered in (
            {"verify_official": False},
            {"max_daily_drive_minutes": 400},
            {"visit_minutes": {}},
            {"excluded_place_ids": []},
        ):
            with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
                wx.validate_weather_revision(proposal, bundle["parameters"], {**request, **tampered})
        with pytest.raises(WorkspaceError):
            wx.validate_weather_revision({**proposal, "state": "ineligible"}, bundle["parameters"], request)


def test_outage_partial_and_out_of_range_never_turn_into_clear_weather(monkeypatch):
    bundle = _bundle()

    def fail(*args):
        raise requests.Timeout

    monkeypatch.setattr(wx, "_fetch", fail)
    profile = TravelProfile()
    result = wx.trip_forecast(bundle, profile, today=TODAY)
    assert result["status"] == "unavailable" and not result["options"] and result["visits"][1]["weather"] is None
    assert wx.trip_forecast(bundle, profile, today=date(2027, 1, 4))["status"] == "outside"
    assert wx.trip_forecast(bundle, profile, today=date(2026, 11, 30))["status"] == "outside"
    monkeypatch.setattr(wx, "_fetch", _rain)
    result = wx.trip_forecast(bundle, profile, today=date(2027, 1, 3))
    assert result["status"] == "partial" and not result["options"]
    bundle["parameters"].pop("departure_date")
    assert validate_trip_parameters(bundle["parameters"]).departure_date is None
    result = wx.trip_forecast(bundle, profile, today=TODAY)
    assert result["status"] == "undated"
    wx.validate_weather_revision(
        {"state": "eligible", "runtime_execution": {"planning_bundle": bundle}},
        bundle["parameters"],
        {**result["base"], "departure_date": "2027-02-03"},
    )


@pytest.mark.parametrize("stamp,valid", [("2028-02-29", True), ("2027-02-29", False), ("2027-13-01", False)])
def test_calendar_is_reviewed_before_planning(stamp, valid):
    request = (
        f"Departure: {stamp}\nSan Francisco to Los Angeles\nDay 1: Golden Gate Bridge\nDay 2: Griffith Observatory"
    )
    suggestion, _ = asyncio.run(plan_from_text(DeterministicCopilotAdapter(), TravelProfile(), request))
    if valid:
        assert suggestion.intents[0].parameters["departure_date"] == stamp
    else:
        assert suggestion.state == "clarification_required"
