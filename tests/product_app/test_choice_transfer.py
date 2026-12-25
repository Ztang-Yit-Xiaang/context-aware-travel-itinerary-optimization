"""Transfer only comparisons that distinguish tastes from trip constraints."""

import asyncio
from collections import Counter
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import numpy as np
import pytest
from pydantic import ValidationError
from test_conversations import session
from test_trip_choices import ART, MOXI, SBMA, SCIENCE, action, first_trip, message, offer
from test_trip_forecast import _discovery, _indoor_context

from itinerary_system.product_app import indoor_options as indoor
from itinerary_system.product_app.choice_learning import (
    TOPICS,
    Arm,
    ChoiceModel,
    PickPrediction,
    TripChoice,
    comparable_topics,
    comparison_menu,
    early_contrast,
    sourced_topic,
    topic_uncertainty,
)
from itinerary_system.product_app.choice_prediction import predict_offer
from itinerary_system.product_app.conversations import ConversationRepository
from itinerary_system.product_app.indoor_options import comparison_reply, numbered_pick
from itinerary_system.product_app.interest_regions import load_exploration_catalog
from itinerary_system.product_app.travel_preferences import ComparisonScope, PreferenceEvent, TravelProfile
from itinerary_system.product_app.trip_brief import _local_brief, plan_from_text
from itinerary_system.product_app.trip_planning import INDOOR_VISITS, indoor_closed
from scripts.compare_choice_models import comparisons, summarize

SF_ART = "sf_museum_of_modern_art"
SF_SCIENCE = "sf_california_academy_of_sciences"


@pytest.mark.parametrize("name", ["San Francisco Museum of Modern Art", "舊金山現代藝術博物館"])
def test_sf_catalog_matches_brief_and_weekly_closure(name):
    places, _ = load_exploration_catalog(Path(__file__).resolve().parents[2])
    rows = {row["place_id"]: row for row in places}
    for key, theme in ((SF_ART, "art"), (SF_SCIENCE, "science")):
        assert {"indoor", theme}.issubset(rows[key]["place_categories"])
        assert rows[key]["source_refs"][0].startswith("https://")
        assert INDOOR_VISITS[key][0] == theme
    plan = _local_brief(f"3 days San Francisco to Los Angeles\nDay 1 {name}\nDay 2 California Academy of Sciences")
    assert (plan.start, plan.finish) == ("San Francisco", "Los Angeles")
    assert [(visit.place_id, visit.day) for visit in plan.visits] == [(SF_ART, 1), (SF_SCIENCE, 2)]
    assert indoor_closed(date(2026, 12, 23), *INDOOR_VISITS[SF_ART])
    assert not indoor_closed(date(2026, 12, 22), *INDOOR_VISITS[SF_ART])


def test_academy_drives_to_public_garage_and_verifies_the_same_endpoint():
    from itinerary_system.product_app.trip_planning import PersonalTripParameters
    from itinerary_system.product_app.trip_replanner import _personal_places, _verify_map_visits
    from itinerary_system.product_app.workspace import WorkspaceError

    gate = (37.7694028, -122.467717)  # Music Concourse Garage, south vehicle entrance
    address = (37.770275915537, -122.466649539562)
    road = (37.769377, -122.467762)

    def nearest(key, raw):
        assert key == SF_SCIENCE and raw == gate
        return SimpleNamespace(
            validation_state="normal", snap_distance_m=4.9, confirmation_required=False, snapped_point=road
        )

    compiler = SimpleNamespace(
        repository_root=Path(__file__).resolve().parents[2], planning_router=SimpleNamespace(nearest=nearest)
    )
    params = PersonalTripParameters(
        start_city="San Francisco",
        end_city="San Francisco",
        total_days=1,
        required_place_ids=[SF_SCIENCE],
        visit_days={SF_SCIENCE: 1},
        visit_minutes={SF_SCIENCE: 60},
        verify_official=True,
        max_daily_drive_minutes=300,
    )
    stops, points, names, refs = {}, {}, {}, {}
    _personal_places(compiler, params, stops, points, names, refs)
    stop = stops[SF_SCIENCE]
    assert points[SF_SCIENCE] == road
    assert "Music Concourse Garage" in stop["access_note"] and "walk" in stop["access_note"]
    assert "https://www.openstreetmap.org/node/345507520" in stop["source_list"]
    assert refs[SF_SCIENCE] == "https://www.calacademy.org/getting-here"
    source = dict(
        entity_id=SF_SCIENCE, name=names[SF_SCIENCE], source_ref=refs[SF_SCIENCE], latitude=road[0], longitude=road[1]
    )
    plan = SimpleNamespace(sequence=[SF_SCIENCE], selected_stops=[stop])
    bundle = dict(place_sources=[source])
    assert _verify_map_visits(params, params, plan, bundle) == {SF_SCIENCE: road}

    source["source_ref"] = "https://invalid.example/"
    with pytest.raises(WorkspaceError, match="trip_map_visit_mismatch"):
        _verify_map_visits(params, params, plan, bundle)

    # A previously accepted, hash-checked plan can be reopened. The same
    # street address must never stand in for the garage on a new preview.
    old_road = (37.77033, -122.466712)
    stop["road_access"].update(raw_point=list(address), snap_distance_m=8.11)
    for row in (source, stop):
        row.update(latitude=old_road[0], longitude=old_road[1])
    stop["source_list"] = [
        "https://www.calacademy.org/hours-admission",
        "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=55+Music+Concourse+Drive%2C+San+Francisco%2C+CA+94118&benchmark=Public_AR_Current&format=json",
    ]
    source["source_ref"] = stop["source_list"][0]
    with pytest.raises(WorkspaceError, match="trip_map_visit_mismatch"):
        _verify_map_visits(params, params, plan, bundle)
    assert _verify_map_visits(params, params, plan, bundle, restoring_accepted=True) == {SF_SCIENCE: old_road}
    stop["road_access"]["raw_point"][1] += 0.0001
    with pytest.raises(WorkspaceError, match="trip_map_visit_mismatch"):
        _verify_map_visits(params, params, plan, bundle, restoring_accepted=True)


@pytest.mark.parametrize(
    "reason,expected",
    [
        ("trip_planning_road_connection_unavailable", "public entrance"),
        ("routing_timeout", "temporarily unavailable"),
        ("routing_minute_budget_exceeded", "Wait a minute"),
        ("routing_daily_budget_exceeded", "daily limit"),
        ("official_source_unavailable", "official"),
        ("official_source_content_unrecognized", "official"),
    ],
)
def test_unverified_road_and_temporary_outage_have_different_recovery(monkeypatch, reason, expected):
    compiler, user, request, forecast = _indoor_context()
    monkeypatch.setattr(indoor, "_ranked", lambda *args: ([], None))
    monkeypatch.setattr(indoor, "_compare", lambda *args: ([], reason, []))
    answer, event = indoor.indoor_choices(compiler, user, TravelProfile(), request, forecast, None, False)
    assert event is None and expected in answer


@pytest.mark.parametrize(
    "scope,reason", [("minute", "routing_minute_budget_exceeded"), ("day", "routing_daily_budget_exceeded")]
)
def test_route_quota_stops_further_comparisons_but_keeps_a_checked_card(monkeypatch, tmp_path, scope, reason):
    from test_ors_runtime import FakeTransport

    from itinerary_system.product_app.ors_runtime import ORSRuntimeRoutingService
    from itinerary_system.product_app.trip_replanner import _road_leg

    compiler, _, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    transport = FakeTransport()
    router = ORSRuntimeRoutingService("test", tmp_path, transport=transport, **{f"requests_per_{scope}": 0})
    pool = [dict(place_id=k, source=None, theme="science", score=1) for k in (SCIENCE, MOXI, ART)]
    attempts = []

    def evaluate(_, params):
        attempts.append(params.focus_id)
        if params.focus_id == SCIENCE:
            return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})
        _road_leg(router, "a", "b", {"a": (37.8, -122.4), "b": (37.81, -122.41)}, False)
        pytest.fail("Quota must block the route")

    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", lambda child, item, p, changed: p.focus_id)
    options, error, _ = indoor._compare(compiler, bundle, "griffith_observatory", req, pool, None, {})
    assert options == [(1, SCIENCE)] and error == reason
    assert attempts == [SCIENCE, MOXI] and not transport.calls


def learn(profile, menu, index=0):
    menu.prediction = predict_offer(profile, menu)
    profile.observe(message(PreferenceEvent(indoor=menu)))
    assert profile.record_pick(index)
    return profile.choices[-1]


def scores(profile, keys, weather=None):
    places = [dict(place_id=k, name=k, place_categories=[], choice_context=True) for k in keys]
    profile.personalize(places, np.full((len(keys), 1), 0.5), weather=weather)
    return [p["rank_score"] for p in places]


@pytest.mark.parametrize("limit", ["total", "drive", "trim", "speed", "hours", "alert", "unknown"])
def test_constraints_neither_reward_the_winner_nor_demote_other_topics(limit):
    cards = offer()
    winner = cards.alternatives[0]
    if limit == "total":
        winner.active = 225
    elif limit == "drive":
        winner.parameters = winner.parameters.model_copy(update={"day_drive_limit": 85})
    elif limit == "trim":
        winner.previous_minutes, winner.changed_minutes = 60, 55
    elif limit == "speed":
        winner.drive -= 15
    elif limit == "hours":
        winner.active -= 15
    elif limit == "alert":
        winner.issues = ["Precipitation"]
    else:
        winner.chance = None
    profile = TravelProfile()
    row = learn(profile, cards)
    reason = "forecast" if limit in {"alert", "unknown"} else "time"
    assert row.limited_by() == reason and not row.contributes()
    assert profile.choice_summary()["limited"] == {reason: 1}
    assert profile.choice_summary()["themes"] == []
    assert scores(profile, [ART, SCIENCE, SBMA, SF_ART]) == [0.5] * 4
    assert first_trip(profile) == first_trip(TravelProfile())
    frozen = predict_offer(profile, offer())
    assert frozen.transfer == pytest.approx([1 / 3] * 3)
    assert frozen.probabilities["context"][0] > 1 / 3


def test_partial_contrast_does_not_inflate_the_surviving_pair_or_age_existing_evidence():
    profile = TravelProfile()
    options = offer()
    options.alternatives[1].active = 230
    row = learn(profile, options)
    assert row.contributes() and row.limited_by() is None
    assert row.pairs() == [(0, 1, "time"), (0, 2, "place")]
    assert ChoiceModel.for_trip(profile.choices, None)[0].weights.tolist() == [0.25]
    before = scores(profile, [SF_ART, SF_SCIENCE, "uc_berkeley"])
    assert before[0] > before[2] == 0.5 > before[1]
    for _ in range(4):
        learn(profile, options, 1)
    assert scores(profile, [SF_ART, SF_SCIENCE, "uc_berkeley"]) == before


@pytest.mark.parametrize("chosen,better", [(0, [ART, SF_ART]), (2, [SCIENCE, SF_SCIENCE])])
def test_unseen_stops_transfer_same_subject_in_both_cities(chosen, better):
    profile = TravelProfile()
    cards = offer()
    for i, key in ((0, SBMA), (2, MOXI)):
        p = cards.alternatives[i].parameters
        data = p.model_dump()
        data["required_place_ids"][0] = data["indoor_id"] = key
        data["visit_days"][key] = data["visit_days"].pop(p.indoor_id)
        data["visit_minutes"][key] = data["visit_minutes"].pop(p.indoor_id)
        cards.alternatives[i].parameters = type(p).model_validate(data)
    for _ in range(2):
        learn(profile, cards, chosen)
    for pair, wanted in zip([(ART, SCIENCE), (SF_ART, SF_SCIENCE)], better, strict=True):
        ranking = scores(profile, pair)
        assert pair[int(np.argmax(ranking))] == wanted
        assert max(ranking) > 0.5 > min(ranking)
    assert not any((profile.signals, profile.interests, profile.ratings, profile.chat_scores))


def test_shelter_alone_is_not_a_theme_and_only_transfers_in_the_same_weather():
    profile = TravelProfile()
    cards = offer()
    cards.weather = "rain"
    cards.alternatives.pop()
    learn(profile, cards)
    summary = profile.choice_summary()
    assert not summary["themes"] and not summary["weather"]["rain"]["themes"]
    assert summary["weather"]["rain"]["limited"] == {"setting": 1}
    keys = [ART, SF_ART, MOXI, SCIENCE, "stearns_wharf", "unknown"]
    assert scores(profile, keys) == scores(profile, keys, "sun") == [0.5] * len(keys)
    rain = scores(profile, keys, "rain")
    assert rain[0] == rain[1] == rain[2] == rain[3] > rain[5] == 0.5 > rain[4]
    cards = offer()
    cards.weather = "rain"
    learn(profile, cards)
    assert scores(profile, keys, "rain")[1] > scores(profile, keys, "rain")[2]
    assert not profile.choice_summary()["themes"]


def test_limit_survives_account_restore_save_and_undo_with_no_raw_itinerary(tmp_path):
    repo = ConversationRepository(tmp_path, account_preferences=True)
    owner = session()
    chat = repo.get_or_create(owner)
    cards = offer()
    cards.alternatives[0].active = 240
    cards.prediction = predict_offer(TravelProfile(), cards)
    turn = message(PreferenceEvent(indoor=cards))
    repo.append_turn(chat.conversation_id, owner.session_id, turn)
    op = action(0, cards)
    token = "decision_" + uuid4().hex
    for via in ("preview", "map", "save"):
        repo.record_choice(owner, via, op, **({"decision": token} if via == "save" else {}))
        profile = ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)
        assert len(profile.choices) == 1
        row = profile.choices[0]
        assert row.via == via and row.limited_by() == "time"
        assert scores(profile, [SF_ART, SF_SCIENCE]) == [0.5, 0.5]
        assert not any(
            key in row.model_dump_json() for key in ["Berkeley", "monterey", ART, "latitude", "user_message"]
        )
        assert "transfer" not in str(turn.public_dict())
    row.undone = True
    assert not profile.choice_summary()


def test_recorded_fact_preserves_a_choice_menu_without_reward_or_forecast():
    from itinerary_system.product_app.service_copilot import CopilotServiceMixin

    owner = session()
    first = message(PreferenceEvent(indoor=offer()))
    profile = TravelProfile.replay([first])
    context = SimpleNamespace(
        accepted_plan_id=owner.accepted_plan_id, allowed_days=[1], allowed_stop_ids=[], draft_operations=()
    )

    def facts(session, view, context, profile, recorded_only):
        assert recorded_only
        return {"days": [{"day": 1, "drive_minutes": 90, "drive_miles": 42}], "budget_estimate_usd": {}}

    service = SimpleNamespace(copilot=None, _copilot_trip_facts=facts)
    answer, event = asyncio.run(
        CopilotServiceMixin._travel_dialogue(
            service, owner, {}, context, (), profile, "Which day has the most driving?"
        )
    )
    assert "1 h 30 min" in answer.assistant_message
    assert event == PreferenceEvent(comparison_ref=first.turn_id)
    profile.observe(message(event, 2))
    assert indoor.current_options(owner, profile) and not profile.choices
    assert comparison_reply(profile, None, "2")[1].choice_index == 1


def test_numeric_reply_can_explain_a_limit_before_saving():
    profile = TravelProfile()
    cards = offer()
    cards.alternatives[0].active = 240
    profile.observe(message(PreferenceEvent(indoor=cards)))
    assert numbered_pick("1") and not numbered_pick("1 hour")
    text, result = comparison_reply(profile, None, "1")
    assert "Timing" in text and result.choice_index == 0 and not profile.choices
    text, result = comparison_reply(profile, None, "选一")
    assert "时间" in text and result.choice_index == 0


@pytest.mark.parametrize(
    ("question", "result", "reason"),
    [
        (
            "What made you suggest these two activities?",
            "Option 1 has the shortest drive, 10 min less than option 2",
            "rain",
        ),
        ("你为什么推荐这两个地方？只解释，不改行程。", "方案 1 车程最短，比方案 2 少开 10 分钟", "雨天"),
    ],
)
def test_explain_uses_original_checked_options_even_after_selecting_the_longer_drive(
    monkeypatch, question, result, reason
):
    from itinerary_system.product_app import service_copilot
    from itinerary_system.product_app.copilot_answers import OptionReply, TravelTurn

    owner = session()
    cards = offer()
    cards.weather = "rain"
    cards.alternatives.pop(1)
    for card, drive in zip(cards.alternatives, [170, 180], strict=True):
        card.drive, card.active = drive, drive + 60
        card.choice_fit, card.choice_basis = True, "indoor"
    first = message(PreferenceEvent(indoor=cards))
    selected = message(PreferenceEvent(comparison_ref=first.turn_id, choice_index=1), 2)
    profile = TravelProfile.replay([first, selected])
    context = SimpleNamespace(accepted_plan_id=owner.accepted_plan_id, allowed_days=[1], allowed_stop_ids=[])
    service = SimpleNamespace(copilot=None, _copilot_trip_facts=lambda *args: {})

    async def read(adapter, context, history, text, facts, profile):
        assert facts["current_options"][1]["selected_in_comparison"]
        return TravelTurn.model_construct(
            action="discuss",
            answer="Science is closer.",
            day_ids=[],
            stop_ids=[],
            tastes=[],
            option_reply=OptionReply(intent="explain", number=None, quote=text),
        )

    monkeypatch.setattr(service_copilot, "read_travel_turn", read)
    original = indoor.current_options(owner, profile)
    previous = [row.model_dump() for row in profile.choices]
    reply, event = asyncio.run(
        service_copilot.CopilotServiceMixin._travel_dialogue(service, owner, {}, context, (), profile, question)
    )
    text = reply.assistant_message
    assert result in text and reason in text and "closer" not in text
    assert all(str(t) in text for t in (170, 180, 230, 240))
    assert text.index("Berkeley Art") < text.index("Lawrence")
    assert event == PreferenceEvent(comparison_ref=first.turn_id)
    assert not profile.observe(message(event, 3))
    assert indoor.current_options(owner, profile) == original
    assert [row.model_dump() for row in profile.choices] == previous


def test_explanation_does_not_invent_a_reason_or_break_ties():
    from itinerary_system.product_app.copilot_answers import OptionReply

    cards = offer()
    profile = TravelProfile()
    profile.observe(message(PreferenceEvent(indoor=cards)))
    reading = SimpleNamespace(option_reply=OptionReply(intent="explain", number=None, quote="Why?"))
    text, _ = comparison_reply(profile, reading, "Why?")
    assert "tie" in text and "didn’t clearly point" in text
    assert "less than" not in text and "might enjoy" not in text
    science = profile.comparison[1].alternatives[2]
    science.choice_basis = "topic"
    science.changed_minutes, science.previous_minutes = 55, 60
    science.active = science.parameters.day_time_limit
    text, _ = comparison_reply(profile, reading, "Why?")
    assert "might enjoy science exhibits" in text.splitlines()[2] and "didn’t clearly point" not in text
    assert "no spare time" in text and "Visit shortened to 55 min" in text


def test_partial_or_legacy_evidence_cannot_fabricate_a_comparison():
    profile = TravelProfile()
    row = learn(profile, offer())
    second = learn(profile, offer())
    assert "transfer" in summarize(list(comparisons(profile.choices)))["models"]
    payload = row.model_dump()
    with pytest.raises(ValidationError):
        TripChoice.model_validate({**payload, "conditions": payload["conditions"][:1]})
    for invalid in ([], [0.5, 0.5], [0.4, 0.4, 0.4], [1, 0, float("nan")]):
        with pytest.raises(ValidationError):
            PickPrediction.model_validate({**row.prediction.model_dump(), "transfer": invalid})
    del payload["conditions"], payload["prediction"]["transfer"]
    old = TripChoice.model_validate(payload)
    assert old.limited_by() is None and old.prediction.transfer is None
    assert "transfer" not in summarize(list(comparisons([old, second])))["models"]


def test_search_uses_only_a_single_recognizable_public_subject():
    assert sourced_topic(["indoor", "other", "科学馆"]) == "science"
    assert sourced_topic(["indoor", "art", "science"]) == "other"
    assert sourced_topic(["museum", "art district"]) == "other"
    assert Arm.from_point(dict(place_id="web_123", place_categories=["indoor", "other", "art gallery"])).topic == "art"


@pytest.mark.parametrize("issue", [None, "wrong duration", "other request", "other words", "ambiguous"])
def test_redundant_unresolved_alias_requires_a_verified_day_and_duration(monkeypatch, issue):
    text = "4 days San Francisco to Los Angeles\nDay 2 UC Berkeley 60 minutes"
    response = _local_brief(text)
    response.unresolved = ["UC Berkeley"]
    if issue == "wrong duration":
        response.visits[0].minutes = 90
    elif issue == "other request":
        response.unresolved.append("Buy tickets")
    elif issue == "other words":
        text += " with a reserved guide"
    elif issue == "ambiguous":
        text += "\nSkip UC Berkeley"

    async def extract(*args):
        return response

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers._ask_trip", extract)
    result, _ = asyncio.run(plan_from_text(SimpleNamespace(provider_name="openai"), TravelProfile(), text))
    if issue:
        assert result.state == "clarification_required"
    else:
        assert result.state == "proposal_ready"
        assert result.intents[0].parameters["visit_days"] == {"uc_berkeley": 2}


@pytest.mark.parametrize("mode", ["indoor", "flexible"])
@pytest.mark.parametrize("unavailable", [False, True])
def test_locality_needs_two_eligible_nearby_options_before_stopping(monkeypatch, mode, unavailable):
    compiler, _, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    old = "uc_berkeley"
    bundle["parameters"] = indoor.weather._change(bundle, None, "golden_gate_bridge", old)
    bundle["plan"]["sequence"][0] = bundle["days"][0]["stop_ids"][0] = old
    bundle["plan"]["selected_stops"][0]["poi_id"] = old
    bundle["plan"]["day_assignments"] = bundle["parameters"]["visit_days"]
    bundle["place_sources"][0].update(entity_id=old, name="UC Berkeley", latitude=37.871, longitude=-122.259)
    req = req.model_copy(update=dict(mode=mode, weather="rain"))
    monkeypatch.setattr(indoor, "_readings", lambda *args: None)
    # A generic rain plan also brings in search results. Their presence
    # must not exempt the entire catalogue from the locality preference.
    discovery = _discovery().model_copy(update=dict(latitude=37.786, longitude=-122.402))
    web = [discovery] if mode == "indoor" else []
    pool, _ = indoor._ranked(compiler.repository_root, bundle, old, None, TravelProfile(), req, web)
    if web:
        assert discovery.place_id in {p["place_id"] for p in pool}
    assert {p["place_id"] for p in pool[:2]} == {ART, SCIENCE}
    assert all(p["km"] <= 10 for p in pool[:2]) and all(p["km"] > 10 for p in pool[2:])
    if web:
        explicit, _ = indoor._ranked(compiler.repository_root, bundle, old, None, TravelProfile(), req, web, True)
        assert [p["place_id"] for p in explicit] == [discovery.place_id]
    tested = []

    def evaluate(probe, params):
        tested.append(params.focus_id)
        ok = not unavailable or params.focus_id != ART
        return SimpleNamespace(state="eligible" if ok else "ineligible", runtime_execution={"planning_bundle": bundle})

    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", lambda child, item, p, changed: p.focus_id)
    options, _, _ = indoor._compare(compiler, bundle, old, req, pool, None, {})
    keys = {item for _, item in options}
    if unavailable:
        assert ART not in keys and SCIENCE in keys and len(keys) >= 2
    else:
        assert keys == {ART, SCIENCE} and len(tested) == 2


def test_reusable_topics_count_other_days_with_a_real_contrast_not_venue_density():
    old, point = "today", dict(latitude=37.9, longitude=-122.4)
    bundle = {
        "plan": {"day_assignments": {old: 2, "a": 1, "b": 1, "c": 3}},
        "place_sources": [dict(point, entity_id=key) for key in (old, "a", "b", "c", "hotel")],
    }
    venues = {key: dict(display_coordinate=point) for key in (ART, SCIENCE, SF_ART)}
    venues[MOXI] = dict(display_coordinate=dict(point, latitude=33.0))

    def reach(stamp=None, exclude=(), sites=venues, outdoor=None):
        return indoor._other_day_topics(bundle, old, stamp, sites, outdoor or {}, set(exclude))

    assert reach() == Counter(art=2, science=2)
    assert not reach(exclude=[SCIENCE])  # Several art venues, no comparison.
    # Monday is closed for Lawrence. Only Wednesday can contribute a
    # comparison. A hotel never counts as a separate visit.
    assert reach(date(2026, 12, 22)) == Counter(art=1, science=1)
    assert reach(exclude=[SCIENCE], outdoor={"santa_barbara_county_courthouse": point}) == Counter(art=2, history=2)
    assert not reach(sites={})


@pytest.mark.parametrize(
    ("campus", "latitude", "longitude", "history", "science"),
    [
        ("stanford_university_main_quad", 37.4275, -122.17, 1, 1),
        ("uc_berkeley", 37.87, -122.25, 0, 2),
    ],
)
def test_same_candidate_pool_prioritizes_topics_present_on_this_route(campus, latitude, longitude, history, science):
    compiler, _, request, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    old = "santa_barbara_county_courthouse"
    bundle["plan"]["sequence"] = ["golden_gate_bridge", campus, old, "griffith_observatory"]
    bundle["plan"]["day_assignments"] = {k: i for i, k in enumerate(bundle["plan"]["sequence"], 1)}
    bundle["place_sources"].extend(
        [
            dict(entity_id=campus, name=campus, latitude=latitude, longitude=longitude),
            dict(entity_id=old, name=old, latitude=34.424, longitude=-119.703),
        ]
    )
    pool, _ = indoor._ranked(
        compiler.repository_root,
        bundle,
        old,
        None,
        TravelProfile(),
        request.model_copy(update={"mode": "flexible", "day": 3}),
    )
    checked_order, weights = indoor._probes(pool, old)
    assert checked_order[:3] == pool[:3]
    assert weights["art"] == 2 and weights["history"] == history and weights["science"] == science


def _four_routes():
    a, b, c = offer().alternatives
    twin = a.model_copy(update={"parameters": a.parameters.model_copy(update={"indoor_id": SBMA})})
    return [(0.6, a), (0.5, b), (0.49, twin), (0.48, c)]


def test_ask_with_checked_contrasts_and_only_learn_from_the_displayed_order():
    routes = _four_routes()
    profile = TravelProfile()
    prior = topic_uncertainty(profile.choices, None)
    shortlist = comparison_menu(routes, prior, None, Counter())
    assert [c.theme for _, c in shortlist] == ["art", "culture", "science"]
    menu = offer().model_copy(update={"alternatives": [c for _, c in shortlist]})
    menu.prediction = predict_offer(profile, menu)
    assert profile.choices == []
    assert menu.prediction.size == 3
    learn(profile, menu, 2)
    [record] = profile.choices
    assert record.pick == 2 and record.arms[2].topic == "science"
    assert [a.topic for a in record.arms] == ["art", "culture", "science"]
    assert topic_uncertainty(profile.choices, None).trace() < prior.trace()
    assert comparison_menu(routes, None, None, Counter()) == routes[:3]


def test_prefer_unresolved_questions_when_cost_and_local_reuse_are_equal():
    profile = TravelProfile()
    cards = offer().alternatives
    history = cards[0].model_copy(update={"theme": "history"})
    routes = [(0.5, c) for c in [cards[1], cards[2], history, cards[0]]]
    assert comparison_menu(routes, topic_uncertainty([], None), None, Counter()) == routes[:3]
    menu = offer().model_copy(update={"alternatives": [cards[1], cards[2], history]})
    learn(profile, menu)
    first = topic_uncertainty(profile.choices, None)
    assert first[TOPICS.index("art"), TOPICS.index("art")] == 1
    assert comparison_menu(routes, first, None, Counter())[-1] == routes[-1]
    profile.choices[0].undone = True
    assert np.array_equal(topic_uncertainty(profile.choices, None), np.eye(len(TOPICS)))


@pytest.mark.parametrize(
    "restriction",
    [
        dict(drive=85),
        dict(active=146),
        dict(active=225),
        dict(changed_minutes=55),
        dict(moved_to=2),
        dict(issues=["Precipitation"]),
        dict(chance=None),
    ],
)
def test_comparison_value_never_rewards_a_weather_or_clock_confound(restriction):
    routes = _four_routes()
    routes[-1] = (0.48, routes[-1][1].model_copy(update=restriction))
    assert comparison_menu(routes, np.eye(len(TOPICS)), None, Counter(science=40)) == routes[:3]


def test_unknown_weather_setting_and_savings_do_not_dislodge_useful_options():
    routes = _four_routes()
    assert list(comparable_topics([routes[1][1], routes[3][1]], "rain")) == []
    routes[2] = (0.49, routes[2][1].model_copy(update={"drive": 66}))
    selected = comparison_menu(routes, np.eye(len(TOPICS)), "rain", Counter(science=20))
    assert selected == routes[:3]  # retain the leader, campus and fastest drive
    routes = _four_routes()
    routes[-1] = (0.2, routes[-1][1])
    assert comparison_menu(routes, np.eye(len(TOPICS)), None, Counter(science=40)) == routes[:3]


def test_even_two_faster_probes_can_replace_only_one_baseline_option():
    leader, peer, repeat, extra = _four_routes()
    c = extra[1].model_copy(update={"drive": 66, "active": 127})
    other = peer[1].model_copy(update={"theme": "animation", "drive": 67, "active": 128})
    original = [leader, peer, repeat]
    result = comparison_menu(original + [(0.85, c), (0.75, other)], np.eye(len(TOPICS)), None, Counter())
    assert result[0] == leader
    assert sum(item in original for item in result) == 2
    assert len(result) == 3


def test_an_open_request_uses_the_saved_cap_and_rechecks_each_extra_option(monkeypatch):
    compiler, workspace, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"]["departure_date"] = None
    req = req.model_copy(
        update=dict(
            mode="flexible",
            day=1,
            target_quote="Day 1",
            drive_minutes=None,
            total_minutes=None,
            alternatives_quote="What else could we do instead",
            visit_minutes=None,
        )
    )
    assert not req.grounded("What did we choose on Day 1?", []).alternatives_quote
    assert "How much time" in indoor._target(compiler, workspace, req.grounded("Day 1", []), None, False)
    grounded = req.grounded("Day 1. What else could we do instead?", [])
    ids = [ART, "uc_berkeley", SBMA, SCIENCE, MOXI, SF_ART]
    items = [
        dict(
            km=1,
            theme=theme,
            place_id=key,
            name=key,
            source=None,
            score=0.55 - i * 0.002,
            fit=False,
            feedback=None,
            matched_interests=[],
            weather=None,
            fallback=False,
        )
        for i, (key, theme) in enumerate(zip(ids, ("art", "culture", "art", "science", "science", "art"), strict=True))
    ]
    attempts = []

    def check(_, params):
        assert params.day_drive_limit == 300 and params.day_time_limit is None
        assert params.overnight_ids == ["monterey"]
        key = params.focus_id
        attempts.append(key)
        return SimpleNamespace(
            state="ineligible" if key == SCIENCE else "eligible", runtime_execution={"planning_bundle": bundle}
        )

    monkeypatch.setattr(indoor, "_ranked", lambda *_: (items, None))
    monkeypatch.setattr(indoor, "_evaluate", check)
    monkeypatch.setattr(
        indoor,
        "_summary",
        lambda _, it, p, change: (
            offer().alternatives[0].model_copy(update={"parameters": p, "name": it["name"], "theme": it["theme"]})
        ),
    )
    text, event = indoor.indoor_choices(compiler, workspace, TravelProfile(), grounded, None, None, False)
    assert "current trip limits" in text and "same time" in text
    assert [c.name for c in event.indoor.alternatives] == [ART, "uc_berkeley", MOXI]
    assert attempts == ids[:5] and not workspace.draft
    attempts.clear()
    _, event = indoor.indoor_choices(
        compiler, workspace, TravelProfile(), grounded.model_copy(update={"temporary": True}), None, None, True
    )
    assert event.indoor.temporary and attempts == ids[:3]


SB_HISTORY = "interest_poi_b53e3ac3f32496d4"


def _local_peers():
    return [
        dict(
            km=1,
            theme=theme,
            place_id=key,
            name=key,
            source=None,
            score=0.55 - i * 0.002,
            fit=False,
            feedback=None,
            matched_interests=[],
            weather=None,
            fallback=False,
            other_days=reach,
            place_categories=["indoor"] if theme != "culture" else [],
        )
        for i, (theme, key, reach) in enumerate(
            [("art", SBMA, 2), ("culture", "santa_barbara", 0), ("history", SB_HISTORY, 0), ("science", MOXI, 2)]
        )
    ]


def test_early_comparison_tracks_uncertainty_and_future_use_not_a_place_name():
    peers = _local_peers()
    cov = np.eye(len(TOPICS))
    reach = Counter({p["theme"]: p["other_days"] for p in peers})
    assert early_contrast(peers, cov, reach) is peers[3]
    cov[TOPICS.index("science"), TOPICS.index("science")] = 0.01
    assert early_contrast(peers, cov, reach) is None
    peers[3].update(theme="maritime", place_id="another_local_peer")
    assert early_contrast(peers, cov, Counter(maritime=1)) is peers[3]


@pytest.mark.parametrize(
    "change",
    [
        {"fallback": True},
        {"feedback": -1},
        {"source": object()},
        {"other_days": 0},
        {"score": 0.01},
        {"place_categories": ["outdoor"]},
        {"weather": {"issues": ["Precipitation"]}},
    ],
)
def test_do_not_prioritize_a_distant_or_unmatched_comparison(change):
    peers = _local_peers()
    peers[-1].update(change)
    assert early_contrast(peers, np.eye(len(TOPICS)), Counter(science=2)) is None


@pytest.mark.parametrize("limited", [True, False])
@pytest.mark.parametrize("target", [None, "golden_gate_bridge"])
def test_same_reusable_comparison_before_and_after_route_limit(monkeypatch, limited, target):
    compiler, workspace, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"]["departure_date"] = None
    bundle["parameters"]["excluded_place_ids"] = []
    req = req.model_copy(
        update={"day": 1, "replace_id": target, "mode": "flexible", "drive_minutes": None, "total_minutes": 300}
    )
    peers = _local_peers()
    attempts = []

    def evaluate(_, params):
        assert params.day_time_limit == 300 and params.overnight_ids == ["monterey"]
        attempts.append(params.focus_id)
        if limited and len(attempts) > 3:
            raise indoor.WorkspaceError("routing_minute_budget_exceeded", 429)
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})

    def summary(_, it, p, change):
        drive = {"art": 66, "culture": 64, "history": 66, "science": 62}[it["theme"]]
        return (
            offer()
            .alternatives[0]
            .model_copy(
                update={"parameters": p, "name": it["name"], "theme": it["theme"], "drive": drive, "active": 60 + drive}
            )
        )

    monkeypatch.setattr(indoor, "_ranked", lambda *_: (peers, None))
    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", summary)
    profile = TravelProfile()
    text, event = indoor.indoor_choices(compiler, workspace, profile, req, None, None, False)
    assert attempts == [SBMA, "santa_barbara", MOXI, SB_HISTORY]
    assert [v.theme for v in event.indoor.alternatives] == ["culture", "art", "science"]
    assert ("part of the shortlist" in text) == limited
    assert not workspace.draft and not profile.choices
    chosen = learn(profile, event.indoor, 2)
    assert [v.topic for v in chosen.arms] == ["culture", "art", "science"]
    assert chosen.pick == 2

    attempts.clear()
    req = req.model_copy(update={"temporary": True})
    _, temporary = indoor.indoor_choices(compiler, workspace, TravelProfile(), req, None, None, False)
    assert attempts == [SBMA, "santa_barbara", SB_HISTORY] and temporary.indoor.temporary


@pytest.mark.parametrize("shortenable", [True, False])
def test_a_time_conflict_keeps_the_normal_third_choice_ahead_of_exploration(monkeypatch, shortenable):
    compiler, workspace, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"].update(departure_date=None, excluded_place_ids=[])
    req = req.model_copy(
        update={
            "day": 1,
            "mode": "flexible",
            "drive_minutes": None,
            "visit_minutes": None,
            "total_minutes": 300,
            "replace_id": "golden_gate_bridge",
        }
    )
    attempts = []

    def evaluate(_, params):
        key = params.focus_id
        attempts.append((key, params.visit_minutes[key]))
        if key == SBMA and params.visit_minutes[key] == 60:
            raise indoor.IndoorTimeConflict(1, 230, 310 if shortenable else 335)
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})

    def summary(_, item, params, change):
        return (
            offer()
            .alternatives[0]
            .model_copy(update={"parameters": params, "name": item["name"], "theme": item["theme"], **(change or {})})
        )

    monkeypatch.setattr(indoor, "_ranked", lambda *_: (_local_peers(), None))
    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", summary)
    _, event = indoor.indoor_choices(compiler, workspace, TravelProfile(), req, None, None, False)
    names = [card.name for card in event.indoor.alternatives]
    assert SB_HISTORY in names
    if shortenable:
        assert attempts == [(SBMA, 60), (SBMA, 50), ("santa_barbara", 60), (SB_HISTORY, 60)]
        assert MOXI not in names
    else:
        assert attempts == [(SBMA, 60), ("santa_barbara", 60), (SB_HISTORY, 60), (MOXI, 60)]
        assert SBMA not in names and MOXI in names


def test_browse_more_checks_new_places_only_and_does_not_train_on_browsing(monkeypatch):
    compiler, workspace, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"].update(departure_date=None, excluded_place_ids=[])
    req = req.model_copy(update={"day": 1, "mode": "flexible"})
    attempts = []

    def evaluate(_, params):
        assert params.day_time_limit == 300 and params.day_drive_limit == 240
        assert params.overnight_ids == ["monterey"] and params.visit_days[params.focus_id] == 1
        attempts.append(params.focus_id)
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})

    def summary(_, item, params, change):
        return (
            offer().alternatives[0].model_copy(update=dict(parameters=params, name=item["name"], theme=item["theme"]))
        )

    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", summary)
    profile = TravelProfile()
    events = []
    seen = set()

    def browse(request):
        attempts.clear()
        text, event = asyncio.run(
            indoor.suggest_indoor(None, compiler, workspace, profile, request, None, None, False, None)
        )
        assert event and event.indoor, text
        assert seen.isdisjoint(attempts)
        seen.update(c.parameters.focus_id for c in event.indoor.alternatives)
        events.append(message(event))
        profile.observe(events[-1])
        assert seen == set(profile.shown_places) and not profile.choices
        return [c.name for c in event.indoor.alternatives]

    original = browse(req)
    workspace.selected_day = 2
    follow = req.model_copy(update=dict(day=None, keep_hotels=False, drive_minutes=101, total_minutes=123))
    browse(follow.model_copy(update={"more_quote": "換一批"}).grounded("換一批看看", (), has_options=True))
    events.append(message(PreferenceEvent(comparison_ref=profile.comparison[0])))
    profile.observe(events[-1])
    # After a question about a card, the model sometimes sets only the general
    # comparison field. A reference to other ideas still means unseen places.
    text = (
        "Could you show me a few other ideas for the same day? Please keep the previous time limit and the same hotels."
    )
    next_set = follow.model_copy(update={"alternatives_quote": "other ideas"}).grounded(text, (), has_options=True)
    browse(next_set)
    assert profile.version is None
    replay = TravelProfile(version=events[0].turn_id)
    saved = replay.snapshot("2026-08-05T12:00:09+00:00")
    for turn in events:
        replay.observe(turn, learn=False)
    assert replay.shown_places == profile.shown_places
    assert not replay.choices and not workspace.draft
    assert replay.snapshot(saved.updated_at) == saved
    profile = TravelProfile()
    seen.clear()
    assert browse(req) == original


@pytest.mark.parametrize(
    "text",
    [
        "Tell me more about the second choice",
        "Show those options again",
        "No other ideas, thanks",
        "第一個多花幾分鐘？",
    ],
)
def test_card_discussion_is_not_a_new_set(text):
    req = _indoor_context()[2].model_copy(update={"more_quote": "other ideas please"})
    assert not req.grounded(text, (), has_options=True).more_quote
    assert not req.grounded("Other ideas?", ()).more_quote


def test_more_retains_the_request_and_never_revives_an_old_preview():
    compiler, workspace, req, _ = _indoor_context()
    scope = ComparisonScope(
        day=1,
        anchor_id="golden_gate_bridge",
        theme="art",
        scenario="rain",
        visit_minutes=45,
        add_quote="add a stop",
        daily_scope_quote="every day",
        continued=False,
    )
    previous = offer().model_copy(
        update=dict(
            scope=scope,
            parent_id=workspace.accepted_plan_id,
            plan_id=workspace.accepted_plan_id,
            temporary=True,
            flexible=False,
        )
    )
    profile = TravelProfile.replay([message(PreferenceEvent(indoor=previous))])
    follow = req.model_copy(
        update=dict(
            more_quote="換一批",
            keep_hotels=False,
            total_minutes=300,
            drive_minutes=None,
            visit_minutes=None,
            mode="flexible",
        )
    )
    new = indoor._next_request(workspace, profile, follow.grounded("換一批，改為5小時", ()), True)
    assert new.total_minutes == 300 and new.mode == "indoor" and new.weather == "rain" and new.theme == "art"
    assert new.day == 1 and new.every_day and new.keep_hotels and new.visit_minutes == 45 and new.temporary
    assert new.add_quote and new.replace_id is None
    other = indoor._next_request(workspace, profile, follow.model_copy(update={"day": 2}), True)
    assert other.day == 2 and not other.more_quote and not other.add_quote
    workspace.draft = [action(2, previous)]
    workspace.proposal = dict(child_plan_id="preview", state="eligible")
    active = indoor._next_request(workspace, profile, follow, True)
    assert active.replace_id == SCIENCE and not active.add_quote
    workspace.proposal["state"] = "ineligible"
    assert not indoor.current_options(workspace, profile)
    workspace.draft.clear()
    workspace.accepted_plan_id = "a_new_trip"
    note, event = asyncio.run(
        indoor.suggest_indoor(None, compiler, workspace, profile, follow, None, None, False, None)
    )
    assert "Which day" in note and not event


def test_no_unseen_alternatives_keeps_the_previous_comparison(monkeypatch):
    compiler, workspace, req, _ = _indoor_context()
    scope = ComparisonScope(
        day=1,
        anchor_id="golden_gate_bridge",
        theme=None,
        scenario=None,
        visit_minutes=None,
        add_quote=None,
        daily_scope_quote=None,
        continued=False,
    )
    previous = offer().model_copy(
        update=dict(scope=scope, parent_id=workspace.accepted_plan_id, plan_id=workspace.accepted_plan_id)
    )
    raw = message(PreferenceEvent(indoor=previous)).as_dict()
    # A missing optional field in one turn must not make an entire account
    # fail validation at startup. Earlier turns have no browsing scope at all.
    raw["preference_event"]["indoor"]["scope"].pop("flexible_addition")
    profile = TravelProfile.replay([ConversationRepository._validate_turn(raw)])
    assert profile.comparison[1].allows_outdoors
    raw["preference_event"]["indoor"].pop("scope")
    legacy = TravelProfile.replay([ConversationRepository._validate_turn(raw)])
    assert indoor.current_options(workspace, legacy) and not legacy.comparison[1].scope
    prior = profile.comparison
    follow = req.model_copy(update={"mode": "flexible", "more_quote": "different options"}).grounded(
        "different options", (), has_options=True
    )
    monkeypatch.setattr(indoor, "_ranked", lambda *_: ([], None))
    note, event = asyncio.run(
        indoor.suggest_indoor(None, compiler, workspace, profile, follow, None, None, False, None)
    )
    assert "earlier options" in note and event.comparison_ref == prior[0]
    profile.observe(message(event))
    assert profile.comparison == prior and not profile.choices
    shorter = follow.model_copy(update={"total_minutes": 180})
    note, event = asyncio.run(
        indoor.suggest_indoor(None, compiler, workspace, profile, shorter, None, None, False, None)
    )
    assert "earlier options" not in note and not event
    assert not workspace.draft and not profile.choices


def test_active_preview_does_not_reoffer_the_saved_stop_or_a_web_alias():
    compiler, _, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"].update(departure_date=None, excluded_place_ids=[])
    req = req.model_copy(update={"mode": "flexible", "more_quote": "other ideas"})
    profile = TravelProfile()
    old = "golden_gate_bridge"
    alias = _discovery().model_copy(update=dict(latitude=37.786, longitude=-122.402))
    args = compiler.repository_root, bundle, old, None, profile, req, [alias]
    pool, _ = indoor._ranked(*args)
    indoor_id = next(item["place_id"] for item in pool if item["place_id"] != alias.place_id)
    assert alias.place_id in {item["place_id"] for item in pool}
    saved = dict(plan=dict(sequence=[indoor_id]), place_sources=[dict(entity_id=indoor_id, name="Saved stop")])
    profile.shown_places["different-source"] = "The " + alias.name
    remaining, _ = indoor._ranked(*args, saved=saved)
    assert remaining
    assert {indoor_id, alias.place_id}.isdisjoint(item["place_id"] for item in remaining)


@pytest.mark.parametrize("mode", ["indoor", "flexible"])
@pytest.mark.parametrize("search", ["local", "missing", "named"])
def test_themed_comparison_uses_matching_local_places_then_public_sources(monkeypatch, mode, search):
    compiler, workspace, request, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["parameters"].update(departure_date=None, excluded_place_ids=[])
    bundle["place_sources"][0].update(latitude=34.424, longitude=-119.703)
    request = request.model_copy(update=dict(day=1, mode=mode, theme="history"))
    if search == "missing":
        bundle["excluded_stop_ids"].append(SB_HISTORY)
    found = _discovery("A History Museum", "history").model_copy(update=dict(latitude=34.41, longitude=-119.69))
    brief = found.name if search == "named" else None
    queries = []
    checks = []

    async def lookup(adapter, query, area, stamp, zh):
        queries.append(query)
        return [found]

    def evaluate(_, params):
        assert params.overnight_ids == ["monterey"] and params.day_time_limit == 300
        checks.append(params.focus_id)
        return SimpleNamespace(state="eligible", runtime_execution={"planning_bundle": bundle})

    def summary(_, item, params, change):
        return (
            offer()
            .alternatives[0]
            .model_copy(update={"parameters": params, "theme": item["theme"], "name": item["name"]})
        )

    monkeypatch.setattr(indoor, "search_indoor", lookup)
    monkeypatch.setattr(indoor, "_evaluate", evaluate)
    monkeypatch.setattr(indoor, "_summary", summary)
    profile = TravelProfile()
    _, event = asyncio.run(indoor.suggest_indoor(None, compiler, workspace, profile, request, None, None, False, brief))
    assert queries == ([] if search == "local" else [brief or "Indoor history attractions"])
    assert checks == [SB_HISTORY if search == "local" else found.place_id]
    assert [c.theme for c in event.indoor.alternatives] == ["history"]
    assert not profile.choices and not workspace.draft
