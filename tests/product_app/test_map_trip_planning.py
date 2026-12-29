"""Map requests and multi-turn optimization. Set TRIP_MAP_JOURNEYS=2500 for the long sweep."""

from __future__ import annotations

import asyncio
import itertools
import os
import random
from collections import Counter
from types import SimpleNamespace

import pytest

from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.travel_preferences import TravelProfile
from itinerary_system.product_app.trip_brief import personal_brief, plan_from_text
from itinerary_system.product_app.trip_planning import (
    PERSONAL_VISITS,
    IndividualizedTripParameters,
    MapTripParameters,
    MapVisit,
    PersonalTripParameters,
    pace_limits,
    planning_limits_summary,
    resolve_trip_profile,
    trip_day_count,
    validate_map_revision,
    validate_trip_parameters,
)
from itinerary_system.product_app.trip_solver import solve_trip
from itinerary_system.product_app.workspace import WorkspaceError, WorkspaceStore
from itinerary_system.routing import RouteMatrix, RouteMatrixCell


@pytest.mark.parametrize(
    "stay",
    ["Day 2: Rest at the same hotel. No driving or sightseeing.", "第2天：住原酒店休息，不开车", "第二天：休息一天"],
)
@pytest.mark.parametrize("online", [False, True])
def test_a_pasted_stay_is_explicit_and_survives_followups_without_learning_a_preference(monkeypatch, stay, online):
    from itinerary_system.product_app.trip_brief import _local_brief

    text = "Day 1: Golden Gate Bridge\n" + stay + "\nDay 3: Stanford"

    async def read(adapter, facts, history, message, instructions, schema):
        assert stay not in message
        return _local_brief(message)

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", read)
    adapter = SimpleNamespace(provider_name="openai") if online else DeterministicCopilotAdapter()
    suggestion, event = asyncio.run(plan_from_text(adapter, TravelProfile(), text))
    assert suggestion.state == "proposal_ready" and event is None
    data = suggestion.intents[0].parameters
    params = validate_trip_parameters(data)
    assert params.stay_days == [2] and not params.needs_suggestions()
    assert pace_limits(params)[1] == 1
    assert params.visit_days == {"golden_gate_bridge": 1, "stanford_university_main_quad": 3}
    followup = resolve_trip_profile(IndividualizedTripParameters(total_days=4), {"parameters": data})
    assert followup.stay_days == [2]
    with pytest.raises(WorkspaceError, match="stay_day_conflict"):
        resolve_trip_profile(IndividualizedTripParameters(total_days=2), {"parameters": data})
    with pytest.raises(ValueError):
        validate_trip_parameters({**data, "stay_days": [1]})
    with pytest.raises(ValueError):
        validate_trip_parameters({**data, "visit_days": {"golden_gate_bridge": 2}})


@pytest.mark.parametrize(
    "row", ["Day 2: Rest day\nDay 2: Yosemite", "Day 1: Rest day", "Day 3: Stay at the same hotel"]
)
def test_ambiguous_hotel_stays_do_not_discard_a_visit_or_an_endpoint(row):
    text = "Day 1: Golden Gate Bridge\n" + row + "\nDay 3: Stanford"
    result, _ = asyncio.run(plan_from_text(DeterministicCopilotAdapter(), TravelProfile(), text))
    assert result.state == "clarification_required"


def test_imported_days_start_clean_and_select_a_real_preview_day(tmp_path):
    text = (
        "Los Angeles to San Francisco. I love coastal views.\nDay 1: Stearns Wharf (60 min)\nDay 2: Golden Gate Bridge"
    )
    suggestion, event = asyncio.run(plan_from_text(DeterministicCopilotAdapter(), TravelProfile(), text))
    assert suggestion.state == "proposal_ready"
    assert event.signals == {"coast": 1}
    record = suggestion.intents[0].parameters
    parsed = validate_trip_parameters(record)
    assert isinstance(parsed, PersonalTripParameters)
    assert (parsed.start_city, parsed.end_city, parsed.total_days) == ("Los Angeles", "San Francisco", 2)
    assert parsed.visit_days == {"stearns_wharf": 1, "golden_gate_bridge": 2}
    assert parsed.visit_minutes == {"stearns_wharf": 60}
    prior = {"effective_parameters": {"excluded_place_ids": ["stearns_wharf"], "pace": "active"}}
    assert resolve_trip_profile(parsed, prior) == parsed
    store = WorkspaceStore(tmp_path)
    session, token = store.create_session("run", "parent", 5)
    row = {"type": "replan_trip", "parameters": record, "target": "trip", "source": "copilot"}
    store.add_operation(session, {**row, "expected_revision": session.revision}, valid_stop_ids={"a"}, day_count=7)
    features = [{"properties": {"stop_id": p, "day": day}} for p, day in reversed(parsed.visit_days.items())]
    proposal = {
        "state": "eligible",
        "child_plan_id": "child",
        "geography_plan": {"plan_id": "child", "stops": {"features": features}},
    }
    store.set_proposal(session, proposal, session.revision)
    restored = WorkspaceStore(tmp_path).authenticate(session.session_id, token)
    assert (restored.selected_day, restored.selected_stop_id, restored.accepted_plan_id) == (
        1,
        "stearns_wharf",
        "parent",
    )


@pytest.mark.parametrize(
    "change",
    [
        {"visit_days": {"hearst_castle": 4}},
        {"visit_minutes": {"hearst_castle": 30}},
        {"visit_minutes": {"stearns_wharf": 45}},
        {"end_city": "unverified"},
        {"required_place_ids": ["injected_hotel"]},
        {"visit_days": {"hearst_castle": True}},
        {"total_days": 8},
    ],
)
def test_reject_unverifiable_trip_inputs(change):
    params = dict(
        start_city="Los Angeles",
        end_city="San Francisco",
        total_days=3,
        required_place_ids=["hearst_castle"],
        visit_days={},
        visit_minutes={},
    )
    with pytest.raises(ValueError):
        PersonalTripParameters.model_validate({**params, **change})


@pytest.mark.parametrize(
    ("minutes", "unresolved", "ok"),
    [
        (360, ["Drive at most 6 hours per day"], True),
        (360, ["Drive at most 6 hours per day."], True),
        (360, ["Drive at most 6 hours per day except Sundays"], False),
        (420, [], False),
        (None, [], False),
    ],
)
def test_explicit_daily_drive_clause_requires_an_exact_match(monkeypatch, minutes, unresolved, ok):
    async def read(adapter, facts, history, message, instructions, schema):
        return schema(
            days=4,
            start="San Francisco",
            finish="Los Angeles",
            visits=[],
            pace="active",
            drive_minutes=minutes,
            interests=[],
            avoid_big_sur=False,
            unresolved=unresolved,
        )

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", read)
    proposal, _ = asyncio.run(
        plan_from_text(
            SimpleNamespace(provider_name="openai"),
            TravelProfile(),
            "Four days from San Francisco to Los Angeles. Active pace. Drive at most 6 hours per day.",
        )
    )
    assert proposal.state == ("proposal_ready" if ok else "clarification_required")
    if ok:
        assert proposal.intents[0].parameters["max_daily_drive_minutes"] == 360


@pytest.mark.parametrize("issue", ["unknown", "invented", "missing", "wrong day", "extra request", None])
def test_structured_brief_preserves_requirements_without_guessing_tastes(monkeypatch, issue):
    async def extract(adapter, facts, history, message, instructions, schema):
        assert "Piedras Blancas Elephant Seal Rookery" in facts["places"]["elephant_seal"]
        assert not history and set(facts["places"]) == PERSONAL_VISITS
        visit = {"place_id": "hearst_castle", "quote": "Hearst Castle", "day": 2, "minutes": None, "skip": False}
        if issue == "unknown":
            visit["place_id"] = "injected"
        if issue == "invented":
            visit["quote"] = "Something else"
        if issue == "wrong day":
            visit["day"] = 1
        return schema(
            days=3,
            start=None,
            finish=None,
            visits=[] if issue == "missing" else [visit],
            pace=None,
            drive_minutes=None,
            interests=[],
            avoid_big_sur=False,
            unresolved=["Unlisted address"] if issue == "extra request" else [],
        )

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", extract)
    profile = TravelProfile(signals={"culture": -1}, chat_scores={"coast": 2})
    raw = "Plan my California trip\nThree days\nDay 2: Hearst Castle"
    proposal, event = asyncio.run(plan_from_text(SimpleNamespace(provider_name="openai"), profile, personal_brief(raw)))
    assert event is None
    if issue:
        assert proposal.state == "clarification_required"
        assert all(intent.type != "replan_trip" for intent in proposal.intents)
    else:
        params = validate_trip_parameters(proposal.intents[0].parameters)
        assert params.interests == ["coast"]
        assert params.required_place_ids == ["hearst_castle"]
        assert params.visit_days == {"hearst_castle": 2}
        assert "720" not in planning_limits_summary(params.model_dump(), {}, chinese=False)
    assert personal_brief("Please add Hearst Castle on Day 2") is None


@pytest.mark.parametrize(
    ("prose", "subject", "reaction", "polarity", "expected"),
    [
        ("I love science museums.", "science museums", "love", "like", {"science museums": 1}),
        ("我不喜欢拥挤的夜市。", "拥挤的夜市", "不喜欢", "dislike", {"拥挤的夜市": -1}),
        ("My friend loves science museums.", "science museums", "loves", "like", {}),
        ("Just for this trip I like science museums.", "science museums", "like", "like", {}),
        ("I love old buildings.", "science museums", "love", "like", {}),
        ("I love coastal views.", "coastal views", "love", "like", {"coast": 1}),
        ("I love science museums. I must visit an unknown venue.", "science museums", "love", "like", None),
    ],
)
def test_trip_brief_keeps_only_grounded_personal_tastes(monkeypatch, prose, subject, reaction, polarity, expected):
    calls = []
    broad = subject == "coastal views"
    missing = "unknown venue" in prose

    async def extract(adapter, facts, history, message, instructions, schema):
        calls.append(message)
        return schema(
            days=2,
            start="San Francisco",
            finish="Los Angeles",
            visits=[
                dict(place_id="golden_gate_bridge", quote="Golden Gate Bridge", day=1, minutes=60, skip=False),
                dict(place_id="stearns_wharf", quote="Stearns Wharf", day=2, minutes=45, skip=False),
            ],
            pace=None,
            drive_minutes=None,
            interests=[],
            avoid_big_sur=False,
            unresolved=["unknown venue"] if missing else [],
            tastes=[
                dict(
                    source="stated",
                    topic="coast" if broad else "other",
                    subject=subject,
                    quote=prose.split(".")[0],
                    reaction=reaction,
                    sentiment=polarity,
                    specific_interest=None if broad else subject,
                ),
                # A copied schedule is not evidence of the current traveler's preferences.
                dict(
                    source="stated",
                    topic="other",
                    subject="the bay",
                    quote="I love the bay",
                    reaction="love",
                    sentiment="like",
                    specific_interest="the bay",
                ),
            ],
        )

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", extract)
    text = (
        f"San Francisco to Los Angeles in two days. {prose}\n"
        "Day 1 Golden Gate Bridge (60 min)\n"
        "• Day 2 Stearns Wharf, 45 minutes. I love the bay"
    )
    result, event = asyncio.run(plan_from_text(SimpleNamespace(provider_name="openai"), TravelProfile(), text))
    assert calls == [text]
    if expected is None:
        assert result.state == "clarification_required"
        assert "unknown venue" in result.assistant_message
        assert all(intent.type != "replan_trip" for intent in result.intents)
        assert event is None
        return
    assert result.state == "proposal_ready"
    params = validate_trip_parameters(result.intents[0].parameters)
    assert params.visit_days == {"golden_gate_bridge": 1, "stearns_wharf": 2}
    assert params.visit_minutes == {"golden_gate_bridge": 60, "stearns_wharf": 45}
    if broad:
        assert event.signals == expected and not event.interests
        assert params.interests == ["coast"]
        return
    assert not params.interests
    if expected:
        assert event.interests == expected and not event.signals
        assert subject in result.assistant_message
        assert ("少推荐" if polarity == "dislike" else "favor") in result.assistant_message
    else:
        assert event is None


@pytest.mark.parametrize(
    "text",
    [
        "San Francisco to Los Angeles\nDay 1: Golden Gate Bridge\nDay 2: Stearns Wharf",
        "  2 days, California coast\r\n  • Day 1 Golden Gate Bridge\r\n  • Day 2 Stearns Wharf",
        "從舊金山到洛杉磯，兩天\n第 1 天：金門大橋\n第 2 天：斯特恩碼頭",
        "两天自驾行程\n第一站\n第1天：金门大桥\n第2天：斯特恩码头",
    ],
)
def test_chat_keeps_the_entire_schedule_including_its_header(text):
    assert personal_brief(text) == text


@pytest.mark.parametrize(
    "text",
    [
        "How long would I drive?\nDay 1: Golden Gate Bridge\nDay 2: Stearns Wharf",
        "Please review this itinerary\nDay 1: Berkeley\nDay 2: Yosemite",
        "幫我看看這趟合理嗎？\n第1天：金門大橋\n第2天：優勝美地",
        "Change my existing trip\nDay 1: remove Golden Gate Bridge\nDay 2: skip Stanford",
        "Move Yosemite from Day 3 to Day 2\nDay 5: skip Bixby",
        "4 days from SF to LA\nDay 1: Golden Gate Bridge\nDay 2: Stearns Wharf\nWhat would this cost?",
    ],
)
def test_copied_rows_do_not_turn_a_question_or_edit_into_a_new_trip(text):
    assert personal_brief(text) is None


@pytest.mark.parametrize("heading", ["• Day 2", "1. Day 2", "- 第 2 天", "* Day 2"])
def test_copied_day_headings_keep_visit_constraints(heading):
    text = f"Day 1 Golden Gate Bridge\n{heading} Stearns Wharf, 45 minutes"
    assert personal_brief(text) == text
    result, event = asyncio.run(plan_from_text(DeterministicCopilotAdapter(), TravelProfile(), text))
    assert event is None
    params = validate_trip_parameters(result.intents[0].parameters)
    assert params.visit_days == {"golden_gate_bridge": 1, "stearns_wharf": 2}
    assert params.visit_minutes == {"stearns_wharf": 45}


def _visit(minutes=45):
    return MapVisit(name="Museum", latitude_e6=37761700, longitude_e6=-122426900, minutes=minutes, role="attraction")


@pytest.mark.parametrize(
    "change",
    [
        {"name": " "},
        {"name": "x\ny"},
        {"latitude_e6": True},
        {"longitude_e6": 0},
        {"minutes": 481},
        {"role": "origin"},
        {"weather_feasible": True},
        {"poi_id": "yosemite_national_park"},
    ],
)
def test_untrusted_visit_fields(change):
    with pytest.raises(ValueError):
        MapVisit.model_validate({**_visit().model_dump(), **change})


def test_followup_keeps_pin_and_accepted_profile():
    profile = IndividualizedTripParameters(total_days=8, pace="active", max_daily_drive_minutes=315)
    request = MapTripParameters(map_visits=[_visit()])
    merged = resolve_trip_profile(request, {"parameters": profile.model_dump()})
    assert merged.total_days == 8 and merged.max_daily_drive_minutes == 315 and merged.pace == "active"
    assert merged.map_visits == request.map_visits
    assert validate_trip_parameters(merged.model_dump()) == merged
    persisted = merged.model_dump(exclude={"locked_nights"})
    assert validate_trip_parameters(persisted) == merged
    persisted.pop("map_visits")
    persisted.pop("pace")
    with pytest.raises(ValueError):
        validate_trip_parameters(persisted)
    with pytest.raises(ValueError):
        MapTripParameters(map_visits=[_visit(), _visit(60)])


def test_followup_counts_the_last_drive_even_if_its_visit_moved():
    parent = {
        "ordered_days": [{"day": 1, "stop_ids": ["a"]}, {"day": 2, "stop_ids": []}],
        "selected_stops": [{"day": 1}],
    }
    assert trip_day_count(MapTripParameters(map_visits=[_visit()]), parent) == 2


def test_only_resize_keeps_the_existing_limits_and_pin():
    base = MapTripParameters(map_visits=[_visit()], max_daily_drive_minutes=460)
    resized = validate_trip_parameters({**base.model_dump(), "map_days": 8})
    validate_map_revision(base.model_dump(), resized.model_dump())
    assert trip_day_count(resized, {}) == 8
    assert pace_limits(resolve_trip_profile(resized, {})) == pace_limits(base)
    previous = IndividualizedTripParameters(total_days=7, pace="relaxed", interests=["nature"])
    inherited = resolve_trip_profile(resized, {"parameters": previous.model_dump()})
    assert (inherited.total_days, inherited.pace, inherited.interests) == (8, "relaxed", ["nature"])
    assert inherited.map_visits == base.map_visits
    assert validate_trip_parameters(inherited.model_dump()) == inherited
    with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
        validate_map_revision(resized.model_dump(), base.model_dump())
    for invalid in [{"map_days": 22}, {"map_days": True}, {"map_days": 7, "total_days": 8}]:
        with pytest.raises(ValueError):
            validate_trip_parameters({**base.model_dump(), **invalid})


def test_map_revision_preserves_places_and_named_requirements():
    initial = MapTripParameters(map_visits=[_visit()], required_place_ids=["hearst_castle"]).model_dump()
    edited = {**initial, "map_visits": [_visit(90).model_dump()]}
    validate_map_revision(initial, edited)
    for change in (
        {"required_place_ids": []},
        {"map_visits": [{**edited["map_visits"][0], "latitude_e6": 37666666}]},
        {"map_visits": [{**edited["map_visits"][0], "name": "Other"}]},
    ):
        with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
            validate_map_revision(initial, {**edited, **change})


def test_preview_focus_and_duration_revision_are_atomic(tmp_path):
    store = WorkspaceStore(tmp_path)
    session, token = store.create_session("run", "parent", 3)
    pin = _visit()
    params = MapTripParameters(map_visits=[pin]).model_dump()
    row = {"type": "replan_trip", "parameters": params, "target": "trip", "source": "map"}
    operation = store.add_operation(
        session, {**row, "expected_revision": session.revision}, valid_stop_ids={"a"}, day_count=3
    )
    proposal = {
        "state": "eligible",
        "child_plan_id": "child",
        "geography_plan": {
            "plan_id": "child",
            "stops": {
                "features": [
                    {"properties": {"stop_id": pin.place_id, "day": 2}},
                ]
            },
        },
    }
    store.set_proposal(session, proposal, session.revision)
    restored = WorkspaceStore(tmp_path).authenticate(session.session_id, token)
    assert (restored.selected_day, restored.selected_stop_id) == (2, pin.place_id)
    assert restored.accepted_plan_id == "parent"
    revised = {**row, "parameters": {**params, "map_visits": [_visit(120).model_dump()]}}

    def replace(draft_id):
        payload = {
            "expected_revision": session.revision,
            "operations": [revised],
            "revise_trip_id": draft_id,
            "mutation_id": "mutation_00112233445566778899aabbccddeeff",
        }
        return store.add_operation(
            session,
            {**revised, "expected_revision": session.revision},
            mutation_request=payload,
            valid_stop_ids={"a"},
            day_count=3,
        )

    with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
        replace("operation_wrong")
    assert session.proposal == proposal
    replace(operation.operation_id)
    assert session.proposal is None and len(session.draft) == 1
    assert session.draft[0].parameters == revised["parameters"]
    assert session.accepted_plan_id == "parent"


def _routes(stops, costs, cap):
    """Enumerate every two-day path independently, with the same fixed overnight base."""
    for order in itertools.permutations(stops):
        for split in (1, 2):
            paths = (("start", *order[:split], "hotel"), ("hotel", *order[split:], "end"))
            distance = 0
            for path in paths:
                drive = sum(costs[u, v] for u, v in itertools.pairwise(path))
                if drive > cap or drive + sum(stops[k]["visit_duration_minutes"] for k in path[1:-1]) > 240:
                    break
                distance += drive
            else:
                yield tuple(p[1:-1] for p in paths), distance


@pytest.mark.parametrize("map_replan", [True, False], ids=["daily_paths", "milp"])
def test_repeated_map_changes_against_enumeration(map_replan):
    # Fixed seeds make any failing sequence directly replayable. No provider calls or user data.
    journeys = int(os.environ.get("TRIP_MAP_JOURNEYS", "6"))
    assert journeys > 0
    counts = Counter()
    for seed in range(journeys):
        if journeys <= 738 and seed == 0:
            seed = 738  # Preserve the presolve counterexample in routine CI.
        rng = random.Random(seed)
        visit = _visit(rng.choice([15, 30, 45, 60]))
        nodes = ("start", "end", "hotel", "a", "b", visit.place_id)
        costs = {pair: rng.randint(4, 60) for pair in itertools.permutations(nodes, 2)}
        cells = {
            (u, v): RouteMatrixCell(
                u,
                v,
                distance_m=c * 100,
                duration_s=c * 60,
                road_validated=True,
                provider="synthetic_unit_fixture",
                context_snapshot_id="ctx",
                geometry=((36.0, -120.0), (36.01, -120.01)),
            )
            for (u, v), c in costs.items()
        }
        matrix = RouteMatrix("fixture_matrix", "ctx", nodes, cells)
        original = MapTripParameters(map_visits=[visit], max_daily_drive_minutes=150).model_dump()
        longer = {**original, "map_visits": [{**visit.model_dump(), "minutes": visit.minutes + 120}]}
        tighter = {**longer, "max_daily_drive_minutes": rng.randint(60, 100)}
        previous = []
        for step, raw in enumerate((original, longer, tighter, original)):
            request = validate_trip_parameters(raw)
            (pin,) = request.map_visits
            stops = {k: {"visit_duration_minutes": m} for k, m in (("a", 45), ("b", 60), (pin.place_id, pin.minutes))}
            cap = request.max_daily_drive_minutes
            routes = dict(_routes(stops, costs, cap))
            key = (seed, step)
            try:
                plan = solve_trip(
                    stops=stops,
                    hotels={"hotel"},
                    matrix=matrix,
                    required=set(stops),
                    start="start",
                    end="end",
                    days=2,
                    max_drive=cap,
                    max_day=240,
                    map_replan=map_replan,
                )
            except WorkspaceError as exc:
                assert exc.code == "trip_planning_constraints_infeasible" and not routes, (key, exc.code, routes)
                counts["infeasible"] += 1
                previous.append(None)
            else:
                path = tuple(tuple(day["stop_ids"]) for day in plan["days"])
                assert path in routes and routes[path] == min(routes.values()), (key, path, routes)
                assert plan["status"] == "OPTIMAL" and plan["objective_value"] == pytest.approx(routes[path]), key
                previous.append(routes[path])
                counts["optimal"] += 1
        assert previous[0] == previous[3], seed
        counts["changed_after_longer_visit"] += previous[0] != previous[1]
    print({"journeys": journeys, "solver_calls": journeys * 4, **counts})


def test_locked_nights_resolve_only_real_saved_overnights():
    from itinerary_system.product_app.trip_replanner import _locked_nights

    parent = {
        "lodging_assignments": {"1": "hotel", "2": "last"},
        "ordered_days": [{}, {}],
        "selected_stops": [{"day": 2}],
    }
    for invalid in [[0], [True], [2, 2], [21], ["hotel"]]:
        with pytest.raises(ValueError):
            MapTripParameters(map_visits=[_visit()], locked_nights=invalid)
    request = MapTripParameters(map_visits=[_visit()], locked_nights=[1])
    assert _locked_nights(request, parent) == {1: "hotel"}
    with pytest.raises(WorkspaceError, match="overnight_unavailable"):
        _locked_nights(request.model_copy(update={"locked_nights": [2]}), parent)


@pytest.mark.parametrize("revision", [False, True])
def test_four_visits_two_hotels_and_locked_nights_against_all_paths(revision):
    from types import SimpleNamespace

    stops = {k: {"visit_duration_minutes": 35} for k in "abcd"}
    nodes = [*stops, "home", "other", "start", "end"]
    # d is new. Retain the order of a and b even with a new visit between them.
    parent = {
        "ordered_days": [{"day": 1, "stop_ids": ["a", "b"]}, {"day": 2, "stop_ids": ["c", "gone"]}],
        "lodging_assignments": {"1": "home", "2": "airport"},
    }

    def penalty(left, right, hotel):
        if not revision:
            return 0
        moved = ("a" in right) + ("b" in right) + ("c" in left)
        reversed_pair = any("a" in seq and "b" in seq and seq.index("b") < seq.index("a") for seq in (left, right))
        return 45 * (hotel != "home") + 20 * moved + 5 * reversed_pair

    for seed in range(12):
        rng = random.Random(seed)
        costs = {pair: rng.randint(1, 40) for pair in itertools.permutations(nodes, 2)}
        matrix = SimpleNamespace(
            cell=lambda u, v, costs=costs: SimpleNamespace(
                require_publication_eligible=lambda: None, require_duration_s=lambda: costs[u, v] * 60
            )
        )
        for lock in ({}, {1: "other"}):
            best = min(
                sum(costs[edge] for edge in itertools.pairwise(("start", *route[:split], hotel, *route[split:], "end")))
                + penalty(route[:split], route[split:], hotel)
                for route in itertools.permutations(stops)
                for split in (1, 2, 3)
                for hotel in (["other"] if lock else ["home", "other"])
            )
            for use_map in (True, False):
                output = solve_trip(
                    stops=stops,
                    hotels={"home", "other"},
                    matrix=matrix,
                    required=set(stops),
                    start="start",
                    end="end",
                    days=2,
                    map_replan=use_map,
                    locked_nights=lock,
                    parent_plan=parent if revision else None,
                )
                assert output["objective_value"] == pytest.approx(best)
                assert output["best_bound"] == pytest.approx(best)
                assert output["solver_backend"] == ("daily_path_dp" if use_map else "scipy_highs_milp")
                if revision:
                    first, second = output["days"]
                    assert output["preservation_penalty_minutes"] == penalty(
                        first["stop_ids"], second["stop_ids"], first["end_anchor_id"]
                    )
                if lock:
                    assert output["days"][0]["end_anchor_id"] == output["days"][1]["start_anchor_id"] == "other"


@pytest.mark.parametrize("gap", [0.5609551309106838, None, float("nan"), float("inf")])
def test_map_timeout_cannot_promote_a_poor_incumbent(monkeypatch, gap):
    from types import SimpleNamespace

    from itinerary_system.product_app import trip_solver

    # An optional visit exercises the general solver, as in a personalized trip.
    monkeypatch.setattr(trip_solver, "milp", lambda **kw: SimpleNamespace(x=[1], status=1, mip_gap=gap))
    cell = SimpleNamespace(require_publication_eligible=lambda: None, require_duration_s=lambda: 60)
    with pytest.raises(WorkspaceError, match="trip_planning_solver_quality"):
        solve_trip(
            stops={"pin": {}, "optional": {}},
            hotels={"hotel"},
            matrix=SimpleNamespace(cell=lambda *args: cell),
            required={"pin"},
            start="start",
            end="end",
            days=1,
            map_replan=True,
        )


@pytest.mark.parametrize(
    ("message", "minutes", "night"),
    [
        ("Add it for 90 minutes, keep night 2", 90, 2),
        ("Add this place to my trip for 2 hours", 120, None),
        ("把它加到行程里，停留90分钟，第二晚的酒店不要改", 90, 2),
        ("把这个地方加入行程，停留两小时", 120, None),
        ("Add it for 1 minute", None, None),
        ("Add it for 45 minutes, keep night 7", None, None),
    ],
)
def test_chat_refers_to_last_nearby_pick_without_writing_a_rating(message, minutes, night):
    import asyncio
    from types import SimpleNamespace

    from itinerary_system.product_app.travel_preferences import Offer, TravelProfile, preference_reply

    offer = Offer(
        day=1, plan_id="saved", focus="bridge", place_id="nearby", name="Old beach", features=[1.0, 0.0, 1.0, 0.0, 0.0]
    )
    profile = TravelProfile(latest=("turn", offer))
    context = SimpleNamespace(allowed_days=tuple(range(1, 8)), allowed_stop_ids=(), accepted_plan_id="saved")
    answer, event = asyncio.run(preference_reply(None, context, profile, message, None))
    assert answer.state == "answered"
    if minutes is None:
        assert event is None
        return
    assert event.visit.nearby == offer and event.visit.minutes == minutes and event.visit.locked_night == night
    assert not profile.ratings and not event.reward and not event.offer
    context.accepted_plan_id = "changed"
    assert asyncio.run(preference_reply(None, context, profile, message, None))[1] is None
