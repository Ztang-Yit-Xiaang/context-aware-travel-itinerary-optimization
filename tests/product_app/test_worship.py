"""Explicit venue requests use real planning contracts and never train a religious profile."""

import asyncio
from copy import deepcopy
from types import SimpleNamespace

import pytest

from itinerary_system.product_app import worship as venues
from itinerary_system.product_app.indoor_options import require_sourced_offer
from itinerary_system.product_app.travel_preferences import TravelProfile, dialogue_evidence
from itinerary_system.product_app.trip_planning import SourcedVisit, validate_trip_parameters
from itinerary_system.product_app.trip_replanner import (
    IndoorTimeConflict,
    _verify_map_visits,
    _worship_fields,
    check_indoor_time,
)
from itinerary_system.product_app.workspace import WorkspaceError
from tests.product_app.test_trip_forecast import _discovery, _indoor_context

SF = (37.79, -122.45)


def request(**changes):
    return venues._Request.model_validate(
        dict.fromkeys(venues._Request.model_fields)
        | dict(intent="visit", kind="church", daily=False, evening=False, offline_only=False, unsupported=False)
        | changes
    )


def ask(monkeypatch, parsed, message, compiler=None, session=None):
    if compiler is None:
        compiler, session, *_ = _indoor_context()

    async def read(adapter, context, history, text, instructions, schema):
        assert not context and not history and text == message
        return parsed

    monkeypatch.setattr(venues, "_ask_trip", read)
    service = SimpleNamespace(copilot=object(), compiler_for_session=lambda _: compiler)
    return asyncio.run(venues.worship_reply(service, session, SimpleNamespace(selected_day=1), message))


def test_explicit_scope_and_no_inferred_religion_even_in_a_pasted_trip():
    for word in ["教會", "佛庙", "教堂", "教会", "犹太会堂", "清真寺", "cathedrals", "Sikh gurdwara", "temple"]:
        assert venues.asks_about_worship(word)
    assert not venues.asks_about_worship("请教会我怎么在地图上加一站")
    assert not venues.asks_about_worship("Add a quiet evening stop by the hotel.")
    assert not venues._public_term("Jane's hotel", "near Jane's hotel")
    assert not venues._public_term("我家附近", "我家附近的佛寺")
    assert not venues._public_term("not specified", "no city")
    assert venues._public_term("Our Lady of Peace", "Visit Our Lady of Peace")
    message = "I like churches. I love old buildings."
    tastes = [
        SimpleNamespace(
            topic="other",
            quote=quote,
            reaction=verb,
            subject=label,
            specific_interest=label,
            sentiment="like",
            source="stated",
        )
        for quote, verb, label in [
            ("I like churches", "like", "churches"),
            ("I love old buildings", "love", "old buildings"),
        ]
    ]
    event = dialogue_evidence(SimpleNamespace(tastes=tastes), message)
    assert event.interests == {"old buildings": 1}


@pytest.mark.parametrize("kind", ["buddhist", "synagogue", "mosque", "presbyterian", "catholic", "lutheran"])
def test_specific_kinds_are_never_interchanged(kind):
    matches = venues._local_options(request(kind=kind), SF, 2)
    assert matches and all(v.categories == ["place_of_worship", kind] and v.worship.day == 2 for v in matches)
    assert not venues._local_options(request(kind=kind, area="Chicago"), SF, 2)
    assert not venues._local_options(request(kind=kind, specific="A different venue"), SF, 2)
    assert not venues._local_options(request(kind=kind), (38, -120), 2)
    mix = venues._local_options(request(kind="any"), SF, 1)
    assert len({v.categories[1] for v in mix}) == 3


@pytest.mark.parametrize(
    ("message", "mixed"),
    [
        ("我下次去明尼苏达州，想先找两三个不同类型的教会看看，给我公开地址和官网就好，不要改现在的行程。", False),
        ("明尼蘇達州不同教派的教會，請給我兩三個選擇。", False),
        ("Find churches of different denominations in Minnesota.", False),
        ("明尼苏达州，看看教会、佛寺等不同宗教场所。", True),
        ("Find churches or places of other faiths in Minnesota.", True),
    ],
)
def test_church_variety_is_not_a_request_for_other_religions(monkeypatch, message, mixed):
    queries = []

    async def search(adapter, brief, zh, *, worship):
        queries.append(brief)
        # Search results may still include a venue outside the requested scope.
        return [
            (
                {"place_categories": [kind]},
                SimpleNamespace(name=kind, advice="Check access.", categories=[kind]),
                ["https://example.org/" + kind],
                "MN",
                None,
            )
            for kind in ("catholic", "buddhist", "lutheran")
        ]

    monkeypatch.setattr(venues, "_search", search)
    area = next(a for a in ("明尼苏达州", "明尼蘇達州", "Minnesota") if a in message)
    broad = request(intent="find", area=area, kind="any")
    _, event = ask(monkeypatch, broad, message)
    assert len(queries) == 1 and ("churches" in queries[0]) is (not mixed)
    assert [v.name for v in event.listings] == (
        ["catholic", "buddhist", "lutheran"] if mixed else ["catholic", "lutheran"]
    )
    _, event = ask(monkeypatch, request(intent="find", kind="lutheran", area=area), message)
    assert [v.name for v in event.listings] == ["lutheran"]


def test_church_scope_applies_before_local_route_checks(monkeypatch):
    compiler, session, *_ = _indoor_context()
    original = compiler._planning_baseline_bundle
    original["days"][0]["end_anchor_id"] = "golden_gate_bridge"
    observed = []

    def routes(_, bundle, parsed, pools):
        observed.extend(item["visit"].categories[1] for item in pools[0])
        return [], None, None

    monkeypatch.setattr(venues, "_routes", routes)
    parsed = request(evening=True, day=1, kind="any")
    message = "第一天晚上加个教会，给我两三个不同类型的教会选，每次停留30分钟，保留其他景点和住宿。"
    ask(monkeypatch, parsed, message, compiler, session)
    assert len(set(observed)) >= 2 and set(observed) <= venues._CHURCHES


@pytest.mark.parametrize(
    "code,status,detail",
    [
        ("official_source_unavailable", 409, "官方"),
        ("routing_minute_budget_exceeded", 429, "一分钟"),
        ("routing_daily_budget_exceeded", 429, "每日"),
    ],
)
def test_interrupted_check_is_not_a_reason_to_shorten_the_visit(monkeypatch, code, status, detail):
    compiler, session, *_ = _indoor_context()
    compiler._planning_baseline_bundle["days"][0]["end_anchor_id"] = "golden_gate_bridge"
    calls = []

    def offline(probe, params):
        calls.append(probe)
        raise WorkspaceError(code, status)

    monkeypatch.setattr(venues, "_readings", lambda *args: None)
    monkeypatch.setattr(venues, "_evaluate", offline)
    answer, event = ask(monkeypatch, request(day=1, evening=True), "第一天晚上加个教会", compiler, session)
    assert detail in answer.assistant_message and "缩短" not in answer.assistant_message
    assert not event and not session.draft and len(calls) == 1
    assert not hasattr(compiler, "official_source_batch")


def test_external_search_is_public_only_and_service_times_are_not_road_cards(monkeypatch):
    queries = []

    async def search(adapter, brief, zh, *, worship):
        assert worship and zh
        queries.append(brief)
        return [
            (
                {"place_categories": ["lutheran"]},
                SimpleNamespace(name="Venue " + name, advice="Check the public hours.", categories=["lutheran"]),
                ["https://example.org/" + name],
                "IL",
                None,
            )
            for name in ("one", "two", "three")
        ]

    monkeypatch.setattr(venues, "_search", search)
    for intent in ("find", "service"):
        parsed = request(intent=intent, area="芝加哥", count=2)
        response, event = ask(monkeypatch, parsed, "想找伊利诺伊州的芝加哥两家教堂，我住在私人酒店。")
        assert response.state == "answered" and "加州" in response.assistant_message
        assert len(event.listings) == 2 and event.listings[0].sources == ["https://example.org/one"]
        assert not (event.indoor or event.research or event.interests)
        assert "芝加哥" in queries[-1] and "私人酒店" not in queries[-1]
    assert "worship times" in queries[-1]
    for parsed in (
        request(intent="decline"),
        request(area="私人酒店", intent="find"),
        request(offline_only=True, area="芝加哥", intent="find"),
        request(unsupported=True),
        request(daily=True, evening=True, day_minutes=240),
    ):
        _, event = ask(monkeypatch, parsed, "我在芝加哥的私人酒店，教堂")
        assert event is None
    assert len(queries) == 2


def test_legacy_source_and_repeated_evenings_are_independently_verifiable():
    assert "worship" not in _discovery().model_dump()
    compiler, _, *_ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    parsed = request(daily=True, evening=True, drive_minutes=340, day_minutes=615)
    a, b = [venues._local_options(parsed, SF, day)[0] for day in (1, 2)]
    assert a.name == b.name and a.place_id != b.place_id
    assert SourcedVisit.model_validate_json(a.model_dump_json()) == a
    params = venues._parameters(bundle, parsed, [a, b])
    assert validate_trip_parameters(params.model_dump()) == params
    assert params.overnight_ids == ["monterey"] and params.every_day and params.day_drive_limit == 300
    assert params.required_place_ids[:2] == bundle["plan"]["sequence"]
    day = {"day": 1, "stop_ids": ["golden_gate_bridge", a.place_id]}
    assert check_indoor_time(params, day, 90, final_leg=45) == 615
    with pytest.raises(IndoorTimeConflict):
        check_indoor_time(params, day, 90, final_leg=45.01)
    with pytest.raises(WorkspaceError, match="requirements_mismatch"):
        check_indoor_time(params, dict(day=1, stop_ids=day["stop_ids"][::-1]), 90, final_leg=45)
    wrong_day = params.model_dump()
    wrong_day["visit_days"][b.place_id] = 1
    with pytest.raises(ValueError, match="Invalid worship visit day"):
        validate_trip_parameters(wrong_day)


def test_keep_every_stop_budget_counts_wait_and_uses_only_the_requested_days_clock():
    from itinerary_system.product_app.copilot_answers import _elapsed_facts
    from itinerary_system.product_app.indoor_options import indoor_choices, indoor_timing

    compiler, session, comparison, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    evening = request(evening=True)
    v = venues._local_options(evening, SF, 1)[0]
    params = venues._parameters(bundle, evening, [v])
    bundle["parameters"] = params.model_dump()
    stop = dict(poi_id=v.place_id, day=1, visit_duration_minutes=30, **_worship_fields(v.worship))
    plan = bundle["plan"]
    plan.update(day_assignments=dict(params.visit_days), sequence=list(params.required_place_ids), content_hash="h")
    plan["selected_stops"].append(stop)
    bundle["place_sources"].append(dict(entity_id=v.place_id, name=v.name, latitude=v.latitude, longitude=v.longitude))
    bundle["days"][0]["stop_ids"].append(v.place_id)
    path = ["sfo", *bundle["days"][0]["stop_ids"], "monterey", "griffith_observatory", "lax"]
    bundle["route_matrix"] = {
        "cells": [dict(origin_id=u, destination_id=w, duration_s=600) for u, w in zip(path, path[1:], strict=False)]
    }

    def fit(day, total, zh=False):
        ask = comparison.model_copy(
            update=dict(
                mode="flexible", total_minutes=total, day=day, visit_minutes=None, keep_visits_quote="keep all stops"
            )
        )
        response, event = indoor_choices(compiler, session, TravelProfile(), ask, None, None, zh)
        assert not event
        return response

    assert indoor_timing(bundle, params, 1) == {"drive": 30, "active": 580}
    assert "580 min" in fit(1, 240) and "18:00" in fit(1, 240, True)
    assert "already fits" not in fit(1, 579)
    assert "already fits" in fit(1, 580)
    assert "80 min" in fit(2, 240) and "evening" not in fit(2, 240)
    evidence = dict(
        certificate=dict(
            plan_id=plan["plan_id"],
            plan_content_hash="h",
            metrics={"day_1_total_minutes": 579.9, "day_1_waiting_minutes": 459.9},
        )
    )
    assert _elapsed_facts(plan, evidence, 1, [stop]) == {"elapsed_minutes": 580, "waiting_minutes": 460}
    assert not _elapsed_facts(plan, evidence, 2, [{}])
    assert not _elapsed_facts(dict(plan, content_hash="x"), evidence, 1, [stop])


def test_independent_verifier_rejects_tampered_evening_hours_and_order():
    v = venues._local_options(request(evening=True), SF, 1)[0]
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
        **_worship_fields(v.worship),
    )
    params = SimpleNamespace(web_visits=[v])
    plan = SimpleNamespace(sequence=[key], selected_stops=[stop])
    bundle = dict(
        days=[dict(day=1, stop_ids=[key])],
        place_sources=[
            dict(entity_id=key, name=v.name, latitude=v.latitude, longitude=v.longitude, source_ref=v.source)
        ],
    )
    assert _verify_map_visits(params, params, plan, bundle)[key] == tuple(point)
    for days in ([], [dict(day=1, stop_ids=[key, "after"])]):
        with pytest.raises(WorkspaceError, match="requirements_mismatch"):
            _verify_map_visits(params, params, plan, dict(bundle, days=days))
    stop.pop("time_window_constraint")
    with pytest.raises(WorkspaceError, match="requirements_mismatch"):
        _verify_map_visits(params, params, plan, bundle)


def test_full_route_or_nothing_with_wait_weather_and_only_the_checked_card(monkeypatch):
    compiler, session, *_ = _indoor_context()
    original = compiler._planning_baseline_bundle
    original["place_sources"] += [
        dict(entity_id="monterey", name="Hotel", latitude=36.6, longitude=-121.89),
        dict(entity_id="lax", name="Airport", latitude=33.94, longitude=-118.4),
    ]
    before = deepcopy(original)
    calls = []
    bad = set()

    def read(pool, stamp):
        for p in pool:
            p["weather"] = dict(chance=5, issues=["Storm"] if stamp.day in bad else [])
        return "2027-01-01T20:00:00Z"

    def evaluate(probe, params):
        assert probe.planning_state_root.is_dir()
        calls.append(probe.planning_state_root)
        assert [v.worship.day for v in params.web_visits] == [1, 2]
        assert params.overnight_ids == ["monterey"]
        assert params.visit_minutes["golden_gate_bridge"] == params.visit_minutes["griffith_observatory"] == 60
        if len(calls) == 1:
            return SimpleNamespace(state="ineligible")
        child = deepcopy(original)
        cells = []
        for day, visit in zip(child["days"], params.web_visits, strict=True):
            child["place_sources"].append(dict(entity_id=visit.place_id, name=visit.name))
            day["stop_ids"].append(visit.place_id)
            path = [day["start_anchor_id"], *day["stop_ids"], day["end_anchor_id"]]
            cells.extend(
                dict(origin_id=u, destination_id=v, duration_s=600) for u, v in zip(path, path[1:], strict=False)
            )
        child["route_matrix"] = dict(cells=cells)
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": child})

    monkeypatch.setattr(venues, "_readings", read)
    monkeypatch.setattr(venues, "_evaluate", evaluate)
    parsed = request(evening=True, daily=True, day_minutes=600)
    message = "A church every evening. Up to ten hours each day."
    bad.add(3)
    response, event = ask(monkeypatch, parsed, message, compiler, session)
    assert not calls and not event and "Weather" in response.assistant_message
    bad.clear()
    response, event = ask(monkeypatch, parsed, message, compiler, session)
    assert len(calls) > 1 and original == before
    assert len(event.indoor.alternatives) == len(calls) - 1
    assert event.indoor.temporary and not event.indoor.prediction
    option = event.indoor.alternatives[0]
    assert option.active == 580 and option.drive == 30 and option.days[0].endswith("Hotel")
    assert "18:00" in response.assistant_message and "20:30" in response.assistant_message
    profile = TravelProfile()
    source = "copilot_turn_" + 32 * "1"
    turn = SimpleNamespace(state="completed", turn_id=source, preference_event=event.model_dump())
    assert not profile.observe(turn)
    data = option.parameters.model_dump()
    assert not profile.record_pick(0)
    assert not profile.record_preview("plan_1", SimpleNamespace(parameters=data, operation_id="op"))
    assert not profile.choices
    service = SimpleNamespace(
        compiler_for_session=lambda _: compiler, read_conversation=lambda _: SimpleNamespace(turns=[turn])
    )
    assert require_sourced_offer(service, session, data) == ("plan_1", data)
    fake = deepcopy(data)
    fake["web_visits"][0]["worship"]["evening"] = False
    with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
        require_sourced_offer(service, session, fake)


def test_web_results_do_not_become_pins_without_address_matches(monkeypatch):
    rows = [({}, SimpleNamespace(name="Named Church"), ["https://example.org/visit"], "CA", None)]
    assert not asyncio.run(venues._pins(rows, request(), 1))
    rows[0] = (*rows[0][:3], "IL", "123 N Example Ave, Chicago, IL 60601")
    assert not asyncio.run(venues._pins(rows, request(), 1))


def test_start_from_a_fresh_account_never_exposes_partial_trip_or_a_fake_source(monkeypatch):
    compiler, session, *_ = _indoor_context()
    compiler._planning_baseline_bundle = None
    context = SimpleNamespace(selected_day=5)
    service = SimpleNamespace(copilot=object(), compiler_for_session=lambda _: compiler)
    req = request(evening=True, daily=True)
    message = "Two days. A church every evening."
    seen = []

    async def parse(adapter, facts, history, text, instructions, schema):
        seen.append(text)
        return schema(
            days=2,
            start="San Francisco",
            finish="Los Angeles",
            visits=[],
            pace="active",
            drive_minutes=360,
            interests=[],
            avoid_big_sur=False,
            unresolved=[],
            public_stop=req,
        )

    def no_route(probe, params):
        assert params.max_daily_drive_minutes == 360 and not params.web_visits
        return SimpleNamespace(state="ineligible")

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", parse)
    monkeypatch.setattr(venues, "_evaluate", no_route)
    response, event = asyncio.run(
        venues.worship_reply(service, session, context, message, new_trip_profile=TravelProfile())
    )
    assert seen == [message] and "stays" in response.assistant_message
    assert not event and not session.draft

    def outage(probe, params):
        raise WorkspaceError("official_source_unavailable", 409)

    monkeypatch.setattr(venues, "_evaluate", outage)
    response, event = asyncio.run(
        venues.worship_reply(service, session, context, message, new_trip_profile=TravelProfile())
    )
    assert "official" in response.assistant_message and "fewer" not in response.assistant_message
    assert not event and not session.draft

    # The unsavable first pass that establishes the overnight stays and the
    # proposed visits use one read per scope. No result leaks to a new preview.
    from itinerary_system.product_app import trip_replanner as planner

    original = _indoor_context()[0]._planning_baseline_bundle
    original["place_sources"] += [
        dict(entity_id="monterey", name="Hotel", latitude=36.6, longitude=-121.89),
        dict(entity_id="lax", name="Airport", latitude=33.94, longitude=-118.4),
    ]
    reads, checks = [], []

    def check(probe, params):
        planner._official_sources(probe, big_sur=True, hearst=True)
        checks.append(params)
        if not params.web_visits:
            return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": original})
        return SimpleNamespace(state="ineligible")

    monkeypatch.setattr(venues, "_readings", lambda *args: None)
    monkeypatch.setattr(venues, "_evaluate", check)
    monkeypatch.setattr(planner, "read_official_sources", lambda **scope: reads.append(scope) or [])
    _, event = asyncio.run(venues.worship_reply(service, session, context, message, new_trip_profile=TravelProfile()))
    assert len(checks) >= 2 and len(reads) == 1 and not event
    assert not hasattr(compiler, "official_source_batch")
    planner._official_sources(compiler, big_sur=True, hearst=True)
    assert len(reads) == 2
    service.read_conversation = lambda _: SimpleNamespace(turns=[])
    with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
        require_sourced_offer(service, session, {"web_visits": [{"worship": {"day": 1}}], "timed_id": "web_1"})


def test_edit_uses_live_day_minutes_and_window_without_resurrecting_old_stops(monkeypatch):
    from datetime import date

    from itinerary_system.product_app import trip_forecast as wx

    compiler, session, *_ = _indoor_context()
    old = compiler._planning_baseline_bundle
    church, other = venues._local_options(request(evening=True), SF, 1)[:2]
    old["parameters"]["web_visits"] = [v.model_dump() for v in (church, other)]
    compiler.parent_plan_id = session.accepted_plan_id = "edited"
    window = {"earliest_arrival": "18:30", "latest_departure": "20:30"}
    row = dict(day=2, visit_duration_minutes=45, time_window_constraint=window)
    compiler.parent_plan = {
        "selected_stops": [
            dict(
                row,
                poi_id=church.place_id,
                latitude=church.latitude,
                longitude=church.longitude,
                attraction_name=church.name,
            )
        ]
    }
    today = date(2027, 1, 2)

    def forecast(points, **kwargs):
        assert points == ((round(church.latitude, 3), round(church.longitude, 3)),)
        return "2027-01-02T19:00:00Z", [{"2027-01-03": {"chance": 35, "issues": []}}]

    monkeypatch.setattr(wx, "_forecast", forecast)
    result = wx.edited_forecast(compiler, session, "edited", today=today)
    assert result["status"] == "complete" and not result["options"] and "base" not in result
    assert result["visits"][0]["weather"]["chance"] == 35
    assert result["sources"] == [dict(church.model_dump(), day=2, minutes=45, window=window)]
    session.proposal = dict(
        state="eligible",
        child_plan_id="preview",
        parent_plan_id="edited",
        child_plan_content_hash="child-hash",
        geography_plan=dict(
            plan_id="preview",
            content_hash="child-hash",
            stops={
                "features": [
                    {
                        "properties": dict(row, stop_id=church.place_id, name=church.name, visit_duration_minutes=75),
                        "geometry": {"coordinates": [church.longitude, church.latitude]},
                    }
                ]
            },
        ),
    )
    assert wx.edited_forecast(compiler, session, "preview", today=today)["sources"][0]["minutes"] == 75
    session.proposal["child_plan_content_hash"] = "stale"
    with pytest.raises(WorkspaceError, match="dated_trip_required"):
        wx.edited_forecast(compiler, session, "preview", today=today)
