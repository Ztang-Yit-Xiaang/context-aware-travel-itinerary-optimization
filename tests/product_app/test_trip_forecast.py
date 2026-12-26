"""Forecast snapshots stay independent of the route certificate and of each traveler."""

import asyncio
from copy import deepcopy
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

from itinerary_system.product_app import indoor_options as indoor
from itinerary_system.product_app import trip_forecast as wx
from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.copilot_answers import IndoorRequest
from itinerary_system.product_app.travel_preferences import TravelProfile
from itinerary_system.product_app.trip_brief import plan_from_text
from itinerary_system.product_app.trip_planning import PersonalTripParameters, validate_trip_parameters
from itinerary_system.product_app.trip_replanner import IndoorTimeConflict, check_indoor_time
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


def test_personal_planning_weather_matches_only_known_locations_and_local_dates(monkeypatch):
    today = wx.datetime.now(wx.ZoneInfo(wx.ZONE)).date()
    sunny = dict(issues=[], code=0, chance=10, mm=0)
    wet = dict(issues=["Precipitation"], code=61, chance=80, mm=8)
    for item in (
        None,
        {**sunny, "code": 3},
        {**sunny, "chance": 40},
        {**wet, "issues": ["Strong gusts", "Precipitation"]},
    ):
        assert wx.weather_context(item) is None
    calls = []

    def forecast(points, window):
        calls.append(points)
        return "now", [{today.isoformat(): wet, (today + timedelta(days=1)).isoformat(): sunny} for _ in points]

    monkeypatch.setattr(wx, "_fetch", forecast)
    keys = {"golden_gate_bridge", "stearns_wharf", "interest_poi_628faa9a926ed7e1"}
    root = Path(__file__).resolve().parents[2]
    assert wx.suggestion_contexts(root, today.isoformat(), [1, 2, 3, 50], keys) == {
        1: dict.fromkeys(keys, "rain"),
        2: dict.fromkeys(keys, "sun"),
        3: dict.fromkeys(keys),
    }
    assert len(calls) == 1 and len(calls[0]) == 3
    monkeypatch.setattr(wx, "_fetch", lambda *args: (_ for _ in ()).throw(requests.Timeout()))
    assert wx.suggestion_contexts(root, today.isoformat(), [1], keys) == {}


def test_undated_forecast_does_not_open_chat_but_dated_rain_uses_the_profile(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from itinerary_system.product_app.api import create_product_app

    app = create_product_app(state_root=tmp_path, additional_allowed_authorities=("testserver",))
    bundle = _bundle()
    departure = bundle["parameters"].pop("departure_date")
    forecast = wx.trip_forecast
    monkeypatch.setattr(wx, "_fetch", _rain)
    monkeypatch.setattr(wx, "trip_forecast", lambda b, profile: forecast(b, profile, today=TODAY))
    with TestClient(app) as client:
        created = client.post("/api/sessions", json={}).json()
        path = "/api/sessions/" + created["session"]["session_id"] + "/forecast"
        client.headers["X-Session-Token"] = created["mutation_token"]
        plan_id = created["session"]["accepted_plan_id"]
        bundle["plan"]["plan_id"] = plan_id
        service = app.state.product_runtime.require_service()
        monkeypatch.setattr(
            service, "compiler_for_session", lambda _: SimpleNamespace(_planning_baseline_bundle=bundle)
        )
        reads = []
        read = service.read_conversation
        monkeypatch.setattr(service, "read_conversation", lambda s: reads.append(s.session_id) or read(s))
        monkeypatch.setattr(
            service.conversations, "travel_profile", lambda *_: TravelProfile(chat_scores={"culture": 3})
        )
        result = client.get(path, params={"plan_id": plan_id}).json()
        assert result["status"] == "undated" and result["base"]["visit_days"] == bundle["plan"]["day_assignments"]
        assert not reads
        bundle["parameters"]["departure_date"] = departure
        rainy = client.get(path, params={"plan_id": plan_id}).json()
        assert reads == [created["session"]["session_id"]]
        assert rainy["options"][0]["name"] == "Santa Barbara County Courthouse"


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


def test_equal_forecast_swaps_are_independent_of_catalog_order(monkeypatch):
    candidates = ["hollywood_walk_of_fame", "tcl_chinese_theatre"]
    places = {k: dict(name=k, latitude=34.12, longitude=-118.3) for k in [*candidates, "griffith_observatory"]}
    when = "2027-01-03"
    visits = [
        dict(
            id="griffith_observatory",
            day=2,
            name="Griffith",
            date=when,
            weather={"issues": ["Precipitation"], "chance": 80},
        )
    ]
    grids = {k: {when: dict(issues=[], chance=5)} for k in candidates}
    for order in (candidates, reversed(candidates)):
        monkeypatch.setattr(wx, "TAGS", {k: wx.TAGS[k] for k in order})
        swaps = wx._alternatives(_bundle(), places, TravelProfile(), grids, TODAY, TODAY, visits)
        assert [opt["place_id"] for opt in swaps] == candidates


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


ART = "interest_poi_628faa9a926ed7e1"
SCIENCE = "interest_poi_681c39995fa57dba"


def _indoor_context():
    bundle = _bundle()
    bundle.update(
        excluded_stop_ids=[],
        days=[
            dict(day=1, start_anchor_id="sfo", stop_ids=["golden_gate_bridge"], end_anchor_id="monterey"),
            dict(day=2, start_anchor_id="monterey", stop_ids=["griffith_observatory"], end_anchor_id="lax"),
        ],
    )
    compiler = SimpleNamespace(
        repository_root=Path(__file__).resolve().parents[2],
        _planning_baseline_bundle=bundle,
        planning_state_root="untouched",
    )
    session = SimpleNamespace(accepted_plan_id="plan_1", selected_day=1, draft=[], proposal=None)
    request = IndoorRequest(
        target_quote=None,
        day=None,
        replace_id=None,
        keep_hotels=True,
        drive_minutes=240,
        total_minutes=300,
        visit_minutes=60,
        daily_scope_quote=None,
        theme=None,
        other_requirement=None,
    )
    forecast = {"visits": [dict(day=2, id="griffith_observatory", weather={"issues": ["Precipitation"], "chance": 78})]}
    return compiler, session, request, forecast


def _indoor_params(bundle):
    data = wx._change(bundle, "2027-01-02", "griffith_observatory", ART)
    data["visit_minutes"][ART] = 60
    return validate_trip_parameters(
        dict(data, indoor_id=ART, day_drive_limit=240, day_time_limit=300, every_day=False, overnight_ids=["monterey"])
    )


def test_indoor_revision_protects_other_days_stays_and_dates():
    bundle = _indoor_context()[0]._planning_baseline_bundle
    params = _indoor_params(bundle)
    proposal = {"state": "eligible", "runtime_execution": {"planning_bundle": bundle}}
    data = params.model_dump()
    wx.validate_weather_revision(proposal, bundle["parameters"], data)
    for edit in (
        dict(visit_minutes={ART: 60, "golden_gate_bridge": 40}),
        dict(visit_days={ART: 1, "golden_gate_bridge": 2}),
        dict(departure_date="2027-01-05"),
        dict(overnight_ids=["another"]),
        dict(max_daily_drive_minutes=480),
        dict(excluded_place_ids=[]),
        dict(indoor_id="golden_gate_bridge"),
    ):
        with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
            wx.validate_weather_revision(proposal, bundle["parameters"], {**data, **edit})
    with pytest.raises(WorkspaceError):
        wx.validate_weather_revision({**proposal, "state": "ineligible"}, bundle["parameters"], data)


def test_indoor_time_uses_unrounded_road_minutes_visits_and_rest():
    bundle = _indoor_context()[0]._planning_baseline_bundle
    params = _indoor_params(bundle)
    day = dict(day=2, stop_ids=[ART])
    assert check_indoor_time(params, day, 225) == 300
    with pytest.raises(IndoorTimeConflict) as failure:
        check_indoor_time(params, day, 225.01)
    assert failure.value.active == 301 and failure.value.driving == 226
    params = params.model_copy(update={"day_time_limit": None})
    with pytest.raises(IndoorTimeConflict):
        check_indoor_time(params, day, 240.01)
    assert check_indoor_time(params, bundle["days"][0], 245) > 245
    params = params.model_copy(update={"every_day": True})
    with pytest.raises(IndoorTimeConflict):
        check_indoor_time(params, bundle["days"][0], 245)


def test_indoor_choices_rank_tastes_filter_hazards_and_never_mutate_trip(monkeypatch):
    compiler, session, request, forecast = _indoor_context()
    original = deepcopy(compiler._planning_baseline_bundle)

    def readings(pool, stamp):
        assert stamp == date(2027, 1, 3)
        for p in pool:
            p["weather"] = dict(chance=45, issues=[] if p["place_id"] in {ART, SCIENCE} else ["Thunderstorms"])
        return "2027-01-02T15:00:00Z"

    monkeypatch.setattr(indoor, "_readings", readings)
    paths = []

    def evaluate(probe, params):
        paths.append(probe.planning_state_root)
        assert paths[-1].is_dir()
        assert params.overnight_ids == ["monterey"] and params.visit_days[params.indoor_id] == 2
        assert params.day_drive_limit == 240 and params.day_time_limit == 300
        bundle = deepcopy(original)
        key = params.indoor_id
        bundle["days"][1]["stop_ids"] = [key]
        bundle["place_sources"] += [dict(entity_id=k, name=k) for k in (key, "lax", "monterey")]
        bundle["route_matrix"] = dict(
            cells=[dict(origin_id=a, destination_id=b, duration_s=6600) for a, b in [("monterey", key), (key, "lax")]]
        )
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})

    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    for favorite, expected in (("science", SCIENCE), ("art", ART)):
        msg, event = indoor.indoor_choices(
            compiler, session, TravelProfile(interests={favorite: 1}), request, forecast, None, False
        )
        assert "78%" in msg and "All overnight" in msg
        cards = event.indoor.alternatives
        assert len(cards) == 2 and cards[0].parameters.indoor_id == expected
        assert cards[0].active == 295 and cards[0].chance == 45 and cards[0].days[0] == "golden_gate_bridge → monterey"
        assert cards[0].days[1].endswith(" → lax")
    # The workspace pytest fixture retains temp directories. The two calls
    # must still use distinct scratch paths outside of the user's plan cache.
    assert len(paths) == 4 and paths[0] == paths[1] != paths[2] == paths[3]
    assert compiler.planning_state_root == "untouched" and compiler._planning_baseline_bundle == original
    assert not session.draft and session.proposal is None


def test_indoor_choices_decline_stale_drafts_unknown_limits_and_ineligible_roads(monkeypatch):
    compiler, session, request, forecast = _indoor_context()

    def ask():
        msg, event = indoor.indoor_choices(compiler, session, TravelProfile(), request, forecast, None, False)
        assert event is None
        return msg

    session.draft = [SimpleNamespace(type="replan_trip")]
    assert "current edit" in ask()
    session.draft = []
    request = request.model_copy(update={"other_requirement": "deadline"})
    assert "flexible" in ask()
    request = request.model_copy(update={"other_requirement": None})
    request = request.model_copy(update={"replace_id": "wrong"})
    assert "Which day" in ask()
    request = request.model_copy(update={"replace_id": None})
    monkeypatch.setattr(indoor, "_readings", lambda *a: None)
    monkeypatch.setattr(indoor, "_evaluate", lambda *a: SimpleNamespace(state="ineligible"))
    assert "No checked route" in ask()

    def fail(*a):
        raise IndoorTimeConflict(2, 218.8, 293.8)

    monkeypatch.setattr(indoor, "_evaluate", fail)
    assert "219 min driving and 294 min" in ask()
    session.accepted_plan_id = "another"
    assert "Plan my own" in ask()


def test_edited_budget_follows_moved_stop_and_checks_each_night_against_the_new_plan():
    bundle = _indoor_context()[0]._planning_baseline_bundle
    bundle["parameters"] = {**_indoor_params(bundle).model_dump(), "day_time_limit": 620}
    bundle["plan"]["content_hash"] = "before"
    plan = dict(
        plan_id="edited",
        content_hash="after",
        lodging_assignments={"1": "monterey"},
        day_assignments={ART: 1},
        ordered_days=[{"day": 1}, {"day": 2}],
    )
    metrics = {
        "day_1_travel_minutes": 30.2,
        "day_1_visit_minutes": 60,
        "day_1_break_minutes": 0,
        "day_1_waiting_minutes": 525,
        "day_2_travel_minutes": 220,
        "day_2_visit_minutes": 45,
        "day_2_waiting_minutes": 0,
    }
    cert = dict(
        plan_id="edited",
        plan_content_hash="after",
        comparison_eligibility="eligible",
        evaluation_status="PASSED",
        metrics=metrics,
    )
    before = deepcopy(bundle)
    budget = indoor.checked_day_budget(bundle, plan, cert)
    assert budget["checked_days"] == [
        dict(day=1, drive=30, active=616, evening=True),
        dict(day=2, drive=220, active=280, evening=False),
    ]
    assert budget["base"]["overnight_ids"] == ["monterey"]
    plan["lodging_assignments"]["1"] = "another_hotel"
    plan["day_assignments"].clear()
    removed = indoor.checked_day_budget(bundle, plan, cert)
    assert removed["base"]["overnight_ids"] == []
    assert removed["checked_days"] == budget["checked_days"][1:]
    all_days = {**bundle, "effective_parameters": {**bundle["parameters"], "every_day": True}}
    with_wait = {**metrics, "day_2_waiting_minutes": 4.2, "day_2_access_transfer_minutes": 8}
    expanded = indoor.checked_day_budget(all_days, plan, {**cert, "metrics": with_wait})
    assert expanded["checked_days"] == [budget["checked_days"][0], {**budget["checked_days"][1], "extra": 13}]
    assert bundle == before
    for invalid in (
        dict(plan_id="different"),
        dict(plan_content_hash="different"),
        dict(comparison_eligibility="ineligible"),
        dict(evaluation_status="FAILED"),
        dict(metrics={}),
        dict(metrics={**metrics, "day_2_travel_minutes": float("nan")}),
        dict(metrics={**metrics, "day_2_visit_minutes": 400}),
        dict(metrics={**metrics, "day_2_travel_minutes": 241}),
    ):
        assert indoor.checked_day_budget(bundle, plan, {**cert, **invalid}) is None


def test_saved_indoor_budget_survives_new_chat_and_forecast_outage(monkeypatch):
    compiler, _, request, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    params = _indoor_params(bundle)
    bundle["parameters"] = params.model_dump()
    bundle["plan"].update(
        sequence=params.required_place_ids,
        day_assignments=params.visit_days,
        selected_stops=[dict(poi_id=k, visit_duration_minutes=60) for k in params.required_place_ids],
    )
    bundle["days"][1]["stop_ids"] = [ART]
    bundle["place_sources"].append(dict(entity_id=ART, name="Museum", latitude=34.42, longitude=-119.7))
    bundle["route_matrix"] = dict(
        cells=[dict(origin_id=a, destination_id=b, duration_s=6600) for a, b in [("monterey", ART), (ART, "lax")]]
    )

    plan = bundle["plan"]
    plan["content_hash"] = "checked-plan"
    before = deepcopy(bundle)
    budget = indoor.checked_day_budget(bundle, plan)
    assert bundle == before
    assert indoor.checked_day_budget(bundle, dict(plan, content_hash="different")) is None
    assert indoor.checked_day_budget(bundle, dict(plan, plan_id="edit-with-inherited-bundle")) is None
    assert indoor.checked_day_budget(_bundle(), plan) is None
    assert indoor.checked_day_budget(None, plan) is None

    def offline(*args):
        raise requests.Timeout

    monkeypatch.setattr(wx, "_fetch", offline)
    check = wx.trip_forecast(bundle, TravelProfile(), today=TODAY)
    assert check["status"] == "unavailable" and check["timing"] == dict(drive=220, active=295)
    assert budget["timing"] == check["timing"]
    assert budget["base"]["indoor_id"] == ART
    assert budget["base"]["visit_days"][ART] == 2
    assert budget["base"]["day_time_limit"] == 300
    assert budget["base"]["overnight_ids"] == ["monterey"]
    assert "route_matrix" not in budget and "place_sources" not in budget
    assert check["base"]["overnight_ids"] == ["monterey"]
    fresh = request.model_copy(update={"total_minutes": None, "drive_minutes": None})
    assert indoor._limits(bundle, ART, fresh) == dict(day_drive_limit=240, day_time_limit=300, every_day=False)
    assert indoor._limits(bundle, ART, fresh.model_copy(update={"total_minutes": 320}))["day_time_limit"] == 320
    assert indoor._limits(bundle, "golden_gate_bridge", fresh)["day_time_limit"] is None
    bundle["parameters"]["every_day"] = True
    assert indoor._limits(bundle, "golden_gate_bridge", fresh) == dict(
        day_drive_limit=240, day_time_limit=300, every_day=True
    )


def test_a_forecast_outage_is_not_requested_again_for_every_chat_turn(monkeypatch):
    # Three questions in a row built the chat facts three times and sent three identical
    # requests to a forecast service that had just timed out.
    bundle, profile = _bundle(), TravelProfile()
    requests_sent = []

    def down(points, window):
        requests_sent.append(points)
        raise requests.Timeout

    monkeypatch.setattr(wx, "_fetch", down)
    for _question in ("driving", "budget", "stops"):
        result = wx.trip_forecast(bundle, profile, today=TODAY, wait_after_failure=True)
        # Unavailable weather is said to be unavailable; it never reads as clear weather.
        assert result["status"] == "unavailable" and all(visit["weather"] is None for visit in result["visits"])
    assert len(requests_sent) == 1
    # The weather panel is the traveler's own request: it asks at once.
    assert wx.trip_forecast(bundle, profile, today=TODAY)["status"] == "unavailable"
    assert len(requests_sent) == 2
    # Another trip's grid is a different request and is not held back.
    other = _bundle()
    other["place_sources"][0]["latitude"] = 37.5
    wx.trip_forecast(other, profile, today=TODAY, wait_after_failure=True)
    assert len(requests_sent) == 3 and requests_sent[2] != requests_sent[0]
    # After the wait the chat asks again, and a reply ends the wait.
    clock = [wx.monotonic() + wx.FAILURE_BACKOFF_SECONDS + 1]
    monkeypatch.setattr(wx, "monotonic", lambda: clock[0])
    monkeypatch.setattr(wx, "_fetch", lambda points, window: (requests_sent.append(points), _rain(points, window))[1])
    assert wx.trip_forecast(bundle, profile, today=TODAY, wait_after_failure=True)["status"] == "complete"
    assert len(requests_sent) == 4 and requests_sent[0] not in wx._recent_failures


def test_identical_forecast_requests_in_flight_share_one_call(monkeypatch):
    import threading

    bundle, profile = _bundle(), TravelProfile()
    started, release, sent = threading.Event(), threading.Event(), []
    wx._fetch.cache_clear()

    class Reply:
        def raise_for_status(self):
            pass

        def json(self):
            raise ValueError("unreadable")  # Every waiting caller must see this one failure.

    def slow_get(*args, **kwargs):
        sent.append(kwargs["params"])
        started.set()
        assert release.wait(10)
        return Reply()

    monkeypatch.setattr(wx.requests, "get", slow_get)
    results = []
    first = threading.Thread(target=lambda: results.append(wx.trip_forecast(bundle, profile, today=TODAY)))
    first.start()
    assert started.wait(10)
    second = threading.Thread(
        target=lambda: results.append(wx.trip_forecast(bundle, profile, today=TODAY, wait_after_failure=True))
    )
    second.start()
    release.set()
    first.join(10)
    second.join(10)
    assert [result["status"] for result in results] == ["unavailable", "unavailable"]
    assert len(sent) == 1


@pytest.mark.parametrize(
    "favorite,expected",
    [("美术馆", ART), ("藝術展", ART), ("art galleries", ART), ("科技館", SCIENCE), ("science museum", SCIENCE)],
)
def test_saved_indoor_interests_cross_languages_without_personalizing_every_museum(monkeypatch, favorite, expected):
    compiler, _, request, _ = _indoor_context()
    monkeypatch.setattr(indoor, "_readings", lambda *args: None)

    def ranked(sign):
        profile = TravelProfile(interests={favorite: sign}, signals={"culture": 1, "short_drives": 1})
        pool, _ = indoor._ranked(
            compiler.repository_root,
            compiler._planning_baseline_bundle,
            "griffith_observatory",
            date(2027, 1, 3),
            profile,
            request,
        )
        return [item["place_id"] for item in pool]

    assert ranked(1)[0] == expected
    excluded = ranked(-1)
    assert expected not in excluded and (SCIENCE if expected == ART else ART) in excluded


def test_trip_wide_time_limit_needs_the_travelers_words():
    request = _indoor_context()[2]
    msg = "下雨了想去室内，不想换酒店，车程别超过四小时。"
    assert not request.grounded(msg, ()).every_day
    daily = request.model_copy(update={"daily_scope_quote": "每天"})
    assert daily.grounded(msg, ()).other_requirement == "multiple_days"
    assert daily.grounded("每天最多开车四小时", ()).every_day
    assert daily.grounded("换成室内呢？", (SimpleNamespace(user_message="每天四小时车程以内"),)).every_day


def test_visible_pin_cannot_override_rain_without_a_grounded_target():
    request = _indoor_context()[2].model_copy(update={"day": 1, "replace_id": "golden_gate_bridge"})
    generic = "下雨了想去室内，又不想换酒店。"
    for quote in (None, "Golden Gate Bridge"):
        choice = request.model_copy(update={"target_quote": quote}).grounded(generic, ())
        assert choice.day is None and choice.replace_id is None
    explicit = request.model_copy(update={"target_quote": "第一天"}).grounded("第一天就去室内吧", ())
    assert explicit.day == 1 and explicit.replace_id == "golden_gate_bridge"


def _discovery(name="Motor Museum", theme="other", tags=("cars", "汽车")):
    from itinerary_system.product_app.trip_planning import SourcedVisit

    return SourcedVisit(
        name=name,
        address="100 Main St, Los Angeles, CA 90012",
        source="https://venue.example.org/visit",
        checked="2027-01-01",
        latitude=34.06,
        longitude=-118.28,
        categories=["indoor", theme, "museum", *tags],
    )


@pytest.mark.parametrize("adding", [False, True])
def test_checked_search_cards_bind_real_visit_and_source_to_active_session(adding):
    compiler, session, _, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    venue = _discovery()
    key = venue.place_id
    old = "griffith_observatory"
    base = wx._change(bundle, "2027-01-02", None if adding else old, key, add_day=2 if adding else None, source=venue)
    base["visit_minutes"][key] = 45
    data = dict(
        base, indoor_id=key, day_drive_limit=250, day_time_limit=330, every_day=False, overnight_ids=["monterey"]
    )
    params = validate_trip_parameters(data)
    assert params.model_dump() == data
    assert params.visit_days[key] == 2 and (old in params.visit_days) == adding
    proposal = {"state": "eligible", "runtime_execution": {"planning_bundle": bundle}}
    wx.validate_weather_revision(proposal, bundle["parameters"], data)
    turn = SimpleNamespace(
        preference_event=dict(indoor=dict(plan_id="plan_1", parent_id="plan_1", alternatives=[dict(parameters=data)]))
    )
    service = SimpleNamespace(
        compiler_for_session=lambda _: compiler, read_conversation=lambda _: SimpleNamespace(turns=[turn])
    )
    indoor.require_sourced_offer(service, session, data)
    for attr, value in [
        ("address", "100 Other St, Los Angeles, CA 90012"),
        ("latitude", 35.1),
        ("source", "https://fake.example.org"),
    ]:
        forged = deepcopy(data)
        forged["web_visits"][0][attr] = value
        with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
            indoor.require_sourced_offer(service, session, forged)
    with pytest.raises(WorkspaceError):
        indoor.require_sourced_offer(service, session, {**data, "overnight_ids": []})
    turn.preference_event["indoor"]["parent_id"] = "another_plan"
    with pytest.raises(WorkspaceError):
        indoor.require_sourced_offer(service, session, data)
    # A saved route can be rescheduled in a new conversation without replaying a card.
    bundle["parameters"] = data
    bundle["plan"].update(
        sequence=data["required_place_ids"],
        day_assignments=data["visit_days"],
        selected_stops=[dict(poi_id=k, visit_duration_minutes=m) for k, m in data["visit_minutes"].items()],
    )
    later = wx._change(bundle, "2027-01-05")
    assert later["web_visits"] == data["web_visits"] and later["overnight_ids"] == ["monterey"]
    indoor.require_sourced_offer(service, session, later)
    assert "web_visits" not in wx._change(bundle, "2027-01-05", key, ART)
    with pytest.raises(ValueError):
        validate_trip_parameters({**later, "web_visits": []})


def test_discovered_places_use_saved_tastes_and_screen_weather_and_duplicates(monkeypatch):
    compiler, _, request, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    auto = _discovery()
    film = _discovery("Cinema Museum", "other", ("film", "电影"))
    unsafe = _discovery("Film Archive", "other", ("film", "电影"))

    def weather(pool, _):
        for p in pool:
            p["weather"] = dict(chance=80, issues=["Thunderstorms"] if p["name"] == unsafe.name else ["Precipitation"])

    monkeypatch.setattr(indoor, "_readings", weather)
    for interest, expected in [("电影", film), ("汽车", auto)]:
        pool, _ = indoor._ranked(
            compiler.repository_root,
            bundle,
            "griffith_observatory",
            None,
            TravelProfile(interests={interest: 1}),
            request,
            [auto, film, unsafe, auto, _discovery("Griffith Observatory")],
            True,
        )
        assert len(pool) == 2 and pool[0]["source"] == expected and pool[0]["fit"]
    pool, _ = indoor._ranked(
        compiler.repository_root,
        bundle,
        "griffith_observatory",
        None,
        TravelProfile(interests={"汽车": -1}),
        request,
        [auto],
        True,
    )
    assert not pool


def test_compound_interests_rank_specific_venues_before_generic_taste_matches(monkeypatch):
    compiler, _, request, _ = _indoor_context()
    profile = TravelProfile(interests={"汽车和电影": 1, "arts and crafts museums": -1}, signals={"culture": 1})
    monkeypatch.setattr(indoor, "_readings", lambda *_: None)
    pool, _ = indoor._ranked(
        compiler.repository_root,
        compiler._planning_baseline_bundle,
        "griffith_observatory",
        None,
        profile,
        request,
        [
            _discovery("Music Museum", tags=("music", "音乐")),
            _discovery(),
            _discovery("Film Museum", tags=("cinema", "电影")),
        ],
        True,
    )
    assert {item["matched_interests"][0] for item in pool[:2]} == {"汽车", "电影"}
    assert pool[-1]["name"] == "Music Museum" and not pool[-1]["matched_interests"]
    assert profile.interests == {"汽车和电影": 1, "arts and crafts museums": -1}


def test_venue_lookup_fails_before_search_for_unknown_budget_or_ambiguous_edit(monkeypatch):
    compiler, session, request, forecast = _indoor_context()
    monkeypatch.setattr(indoor, "search_indoor", lambda *a: pytest.fail("no search without a valid target"))
    for req in (
        request.model_copy(update={"other_requirement": "price"}),
        request.model_copy(update={"day": 6}),
        request.model_copy(update={"add_quote": "add", "replace_id": "griffith_observatory"}),
    ):
        note, event = asyncio.run(
            indoor.suggest_indoor(None, compiler, session, TravelProfile(), req, forecast, None, False, None)
        )
        assert note and event is None
    assert request.model_copy(update={"add_quote": "add"}).grounded("replace the museum", ()).other_requirement


def test_second_read_is_for_ambiguous_personal_edits_and_keeps_protected_limits(monkeypatch):
    from itinerary_system.product_app import copilot_answers as answers

    request = _indoor_context()[2].model_copy(update={"day": 2, "replace_id": "old", "target_quote": "old"})
    reading = answers.TravelTurn.model_construct(action="replace_visit", indoor=None, offline_only=False)
    facts = dict(personal_visits=[dict(id=k, day=2, name=k) for k in ("old", "keep")])
    calls = []

    async def resolve(_, context, history, message, prompt, model):
        calls.append(context)
        return model(indoor=request, public_search="Indoor film museum")

    monkeypatch.setattr(answers, "_ask_trip", resolve)

    def read(turn, context=facts):
        return asyncio.run(
            answers.resolve_venue_intent(None, context, (), "swap old for a film museum, keep the other stop", turn)
        )

    assert read(reading, {}) is reading
    for change in (
        dict(action="discuss"),
        dict(offline_only=True),
        dict(indoor=request.model_copy(update={"other_requirement": "deadline"})),
    ):
        turn = reading.model_copy(update=change)
        assert read(turn) is turn
    updated = read(reading)
    assert updated.action == "discuss" and updated.indoor.replace_id == "old"
    assert updated.public_search == "Indoor film museum" and calls == [{"visits": facts["personal_visits"]}]


def test_independent_check_rejects_moved_or_relabelled_web_stop():
    from itinerary_system.product_app.trip_replanner import _verify_map_visits

    v = _discovery()
    key = v.place_id
    point = [v.latitude, v.longitude]
    stop = dict(
        poi_id=key,
        attraction_name=v.name,
        latitude=v.latitude,
        longitude=v.longitude,
        source_list=[v.source],
        place_categories=v.categories,
        road_access=dict(raw_point=point, status="road_snap_only", snap_distance_m=0.0),
    )
    params = SimpleNamespace(web_visits=[v])
    plan = SimpleNamespace(sequence=[key], selected_stops=[stop])
    bundle = dict(
        place_sources=[
            dict(entity_id=key, name=v.name, latitude=v.latitude, longitude=v.longitude, source_ref=v.source)
        ]
    )
    assert _verify_map_visits(params, params, plan, bundle)[key] == tuple(point)
    for field, value in [("source_ref", "https://fake.example.org"), ("name", "Other"), ("latitude", 36.5)]:
        copy = deepcopy(bundle)
        copy["place_sources"][0][field] = value
        with pytest.raises(WorkspaceError, match="trip_map_visit_mismatch"):
            _verify_map_visits(params, params, plan, copy)
    stop["road_access"]["snap_distance_m"] = 50.01
    with pytest.raises(WorkspaceError, match="trip_map_visit_mismatch"):
        _verify_map_visits(params, params, plan, bundle)


def test_four_hour_options_retry_only_flexible_visits_and_recheck_eligibility(monkeypatch):
    compiler, session, request, forecast = _indoor_context()
    request = request.model_copy(update={"total_minutes": 240, "visit_minutes": None})
    monkeypatch.setattr(indoor, "_readings", lambda *_: None)
    attempts = []

    def evaluate(_, p):
        key = p.focus_id
        attempts.append((key, p.visit_minutes[key]))
        # 190.1 road minutes plus a 15 minute break leave 34 whole minutes.
        check_indoor_time(p, dict(day=2, stop_ids=[key]), 190.1)
        if key != SCIENCE:
            return SimpleNamespace(state="ineligible")
        child = deepcopy(compiler._planning_baseline_bundle)
        child["days"][1]["stop_ids"] = [key]
        child["place_sources"] += [dict(entity_id=k, name=k) for k in (key, "lax", "monterey")]
        child["route_matrix"] = dict(
            cells=[dict(origin_id=a, destination_id=b, duration_s=5703) for a, b in [("monterey", key), (key, "lax")]]
        )
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": child})

    monkeypatch.setattr(indoor, "_evaluate", evaluate)

    def ask(req):
        return indoor.indoor_choices(
            compiler, session, TravelProfile(interests={"science": 1}), req, forecast, None, False
        )

    _, event = ask(request)
    [card] = event.indoor.alternatives
    assert (card.parameters.focus_id, card.previous_minutes, card.changed_minutes, card.active) == (
        SCIENCE,
        60,
        30,
        236,
    )
    assert (SCIENCE, 60) in attempts and (SCIENCE, 30) in attempts
    assert not session.draft
    for change in (dict(visit_minutes=60), dict(drive_minutes=190), dict(total_minutes=235)):
        attempts.clear()
        msg, event = ask(request.model_copy(update=change))
        assert event is None and "beyond your limit" in msg and all(t == 60 for _, t in attempts)


def test_move_requires_current_permission_safe_destination_and_preserves_each_night(monkeypatch):
    compiler, session, req, forecast = _indoor_context()
    b = compiler._planning_baseline_bundle
    key = "uc_berkeley"
    b["plan"]["day_assignments"][key] = 1
    b["plan"]["sequence"].append(key)
    b["plan"]["selected_stops"].append(dict(poi_id=key, visit_duration_minutes=60))
    b["days"][0]["stop_ids"].append(key)
    b["place_sources"].append(dict(entity_id=key, name="Berkeley", latitude=37.87, longitude=-122.26))
    saved = deepcopy(b)
    request = req.model_copy(
        update=dict(
            mode="flexible",
            total_minutes=240,
            day=1,
            visit_minutes=None,
            move_quote="move",
            move_to_day=2,
            shorten_quote="shorten",
            target_quote="first day",
            keep_visits_quote="keep every visit",
        )
    )

    def options(r):
        return list(indoor._candidates(b, "golden_gate_bridge", r, [], TODAY, {}))

    def weather(points, stamp):
        assert stamp == date(2027, 1, 3)
        for point in points:
            point["weather"] = dict(chance=0, issues=[] if point["point"][0] == 37.87 else ["Fog"])

    monkeypatch.setattr(indoor, "_readings", weather)
    moves = [p for _, p, _, c in options(request) if c]
    assert len(moves) == 1
    p = moves[0]
    assert p.overnight_ids == ["monterey"] and p.visit_days[key] == 2 and p.focus_id == "golden_gate_bridge"
    assert p.visit_minutes == dict.fromkeys(b["plan"]["sequence"], 60)
    assert validate_trip_parameters(p.model_dump()) == p
    assert check_indoor_time(p, dict(day=2, stop_ids=[key, "griffith_observatory"]), 210) > 240
    with pytest.raises(IndoorTimeConflict):
        check_indoor_time(
            p.model_copy(update=dict(every_day=True)), dict(day=2, stop_ids=[key, "griffith_observatory"]), 210
        )
    now = request.grounded("first day keep every visit", (SimpleNamespace(user_message="shorten or move"),))
    assert now.move_quote is None and now.shorten_quote is None
    assert not any(c or trim == "golden_gate_bridge" for _, _, trim, c in options(now))
    assert b == saved and not session.draft


def test_time_card_and_sibling_are_bound_to_server_conversation_and_exact_preview():
    compiler, session, _, _ = _indoor_context()
    b = compiler._planning_baseline_bundle
    a = wx._change(b, "2027-01-02")
    a.update(
        timed_id="golden_gate_bridge",
        day_drive_limit=None,
        day_time_limit=240,
        every_day=False,
        overnight_ids=["monterey"],
    )
    a["visit_minutes"]["golden_gate_bridge"] = 45
    sibling = deepcopy(a)
    sibling["visit_minutes"]["golden_gate_bridge"] = 30
    offer = dict(parent_id="plan_1", plan_id="plan_1", alternatives=[dict(parameters=v) for v in (a, sibling)])
    turns = [SimpleNamespace(preference_event=dict(indoor=offer))]
    service = SimpleNamespace(
        compiler_for_session=lambda _: compiler, read_conversation=lambda _: SimpleNamespace(turns=turns)
    )
    assert indoor.require_sourced_offer(service, session, a) == ("plan_1", a)
    b["parameters"] = a
    b["plan"]["plan_id"] = "child"
    b["plan"]["selected_stops"][0]["visit_duration_minutes"] = 45
    session.draft = [SimpleNamespace(parameters=a)]
    proposal = session.proposal = dict(
        child_plan_id="child", state="eligible", runtime_execution=dict(planning_bundle=b)
    )
    grant = indoor.require_sourced_offer(service, session, sibling)
    wx.validate_weather_revision(proposal, a, sibling, checked_card=grant)
    with pytest.raises(WorkspaceError):
        wx.validate_weather_revision(proposal, a, sibling)
    for changes in (
        dict(overnight_ids=[]),
        dict(day_time_limit=400),
        dict(visit_days={}),
        dict(departure_date="2027-01-04"),
    ):
        forged = {**sibling, **changes}
        with pytest.raises(WorkspaceError):
            indoor.require_sourced_offer(service, session, forged)
        with pytest.raises(WorkspaceError):
            wx.validate_weather_revision(proposal, a, forged, checked_card=grant)
    turns.clear()
    with pytest.raises(WorkspaceError):
        indoor.require_sourced_offer(service, session, sibling)
    later = wx._change(b, "2027-01-07")
    indoor.require_sourced_offer(service, session, later)
    wx.validate_weather_revision(proposal, a, later)
    assert later["day_time_limit"] == 240 and later["overnight_ids"] == ["monterey"]
