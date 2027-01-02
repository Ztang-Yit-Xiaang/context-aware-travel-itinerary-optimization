"""Route tradeoffs are grounded in checked offers and completed traveler actions."""

import json
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import numpy as np
import pytest
from pydantic import ValidationError
from test_conversations import session
from test_trip_choices import MOXI, SBMA, action, message
from test_trip_choices import offer as day_offer

from itinerary_system.product_app import indoor_options, route_options
from itinerary_system.product_app.choice_learning import TripSetting, trip_setting
from itinerary_system.product_app.conversations import ConversationRepository
from itinerary_system.product_app.route_learning import (
    RouteChoice,
    RouteContrast,
    comparable_routes,
    rank_routes,
    route_evidence,
    route_score,
    route_weights,
)
from itinerary_system.product_app.travel_preferences import PreferenceEvent, RouteOption, RouteOptions, TravelProfile
from itinerary_system.product_app.trip_planning import DayFitParameters
from itinerary_system.product_app.workspace import WorkspaceError


def menu(temporary=False):
    bundles, cards = [], []
    for places, hotel, drive in (
        (["golden_gate_bridge"], "changed", 100),
        (["golden_gate_bridge"], "original", 165),
        (["golden_gate_bridge", "stearns_wharf"], "changed", 108),
    ):
        keys = ["uc_berkeley", *places]
        params = DayFitParameters(
            start_city="San Francisco",
            end_city="Los Angeles",
            total_days=2,
            pace="active",
            required_place_ids=keys,
            visit_days={k: 1 if k != "stearns_wharf" else 2 for k in keys},
            visit_minutes={k: 60 for k in keys},
            overnight_ids=[hotel] if hotel == "original" else [],
            timed_id=places[0],
            day_drive_limit=220,
            day_time_limit=310,
            every_day=True,
            verify_official=True,
        )
        days = [
            dict(day=d, start_anchor_id=a, end_anchor_id=b, stop_ids=[k for k in keys if params.visit_days[k] == d])
            for d, a, b in [(1, "airport", hotel), (2, hotel, "end")]
        ]
        cells = []
        for day in days:
            path = [day["start_anchor_id"], *day["stop_ids"], day["end_anchor_id"]]
            cells += [
                dict(origin_id=a, destination_id=b, duration_s=drive * 60 if a == "airport" else 0)
                for a, b in zip(path, path[1:], strict=False)
            ]
        bundle = dict(
            days=days, route_matrix=dict(cells=cells), parameters=params.model_dump(), plan={"plan_id": "child"}
        )
        bundles.append(bundle)
        cards.append(
            RouteOption(
                parameters=params,
                drive=drive,
                added=places,
                added_ids=places,
                matches=0,
                changed_nights=[] if hotel == "original" else ["1 · Private hotel"],
                days=["First day", "Second day"],
                signature=route_options.route_signature(bundle),
            )
        )
    return RouteOptions(
        parent_id="plan-original",
        plan_id="plan-original",
        drive=90,
        temporary=temporary,
        personalized=False,
        alternatives=cards,
    ), bundles


def setup(root, temporary=False):
    repo = ConversationRepository(root, account_preferences=True)
    owner = session()
    chat = repo.get_or_create(owner)
    offer, bundles = menu(temporary)
    event = message(PreferenceEvent(routes=offer))
    repo.append_turn(chat.conversation_id, owner.session_id, event)
    owner = replace(owner, conversation_id=chat.conversation_id)
    return repo, owner, offer, bundles


def preview(repo, owner, offer, bundles, index):
    op = action(index, offer)
    owner.proposal = dict(
        state="eligible", child_plan_id="child", runtime_execution=dict(planning_bundle=bundles[index])
    )
    repo.record_choice(owner, "preview", op)
    return op


@pytest.mark.parametrize("marked", [False, True], ids=["older", "comparable"])
def test_route_comparability_round_trips_across_account_restarts(tmp_path, marked):
    repo, owner, offer, bundles = setup(tmp_path)
    op = preview(repo, owner, offer, bundles, 1)
    repo.record_choice(owner, "save", op, decision="decision_" + uuid4().hex)
    path = tmp_path / "preferences/account.json"
    saved = json.loads(path.read_text(encoding="utf-8"))
    pairs = saved["route_choices"][0]["pairs"]
    for pair in pairs:
        pair.pop("same_visits", None)
    if marked:
        pairs[0]["same_visits"] = True
    path.write_text(json.dumps(saved), encoding="utf-8")

    profile = ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)
    assert profile.snapshot(saved["updated_at"]).model_dump() == saved
    assert profile.route_choices[0].pairs[0].same_visits is marked
    with pytest.raises(ValidationError):
        RouteContrast.model_validate({**pairs[0], "same_visits": "yes"})


def test_one_comparison_switch_save_restart_and_nested_undo(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path)

    def load():
        return ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)

    prior = route_weights([])
    assert not load().route_choices
    first = preview(repo, owner, offer, bundles, 1)
    weak = route_weights(load().route_choices)
    assert weak[0] > prior[0] and weak[1] < prior[1]
    repo.record_choice(owner, "preview", first)
    assert np.array_equal(route_weights(load().route_choices), weak)
    final = preview(repo, owner, offer, bundles, 2)
    assert np.array_equal(route_weights(load().route_choices), prior)
    decision = "decision_" + uuid4().hex
    repo.record_choice(owner, "save", first, decision=decision)
    assert not load().route_choices[0].decision
    repo.record_choice(owner, "save", final, decision=decision)
    repo.record_choice(owner, "save", final, decision=decision)
    saved = load()
    assert saved.summary()["route_choices"] == {"saved": 1, "previewed": 0, "picked": 0}
    assert not (saved.choices or saved.ratings or saved.signals or saved.interests or saved.routes)
    assert len(saved.route_choices) == 1
    strong = route_weights(saved.route_choices)
    assert strong[2] > prior[2] and strong[0] < prior[0]
    record = (tmp_path / "preferences/account.json").read_text()
    assert not any(
        key in record
        for key in (
            "Private hotel",
            "First day",
            "uc_berkeley",
            "day_drive_limit",
            "airport",
            "session_id",
            "plan_id",
            "visit_days",
            "place_id",
            "user_message",
        )
    )
    assert (
        not ConversationRepository(tmp_path / "another", account_preferences=True)
        .travel_profile(owner.session_id)
        .route_choices
    )
    before = dict(decision_id="decision_" + uuid4().hex, decision_type="accept_repair")
    undo = dict(
        decision_id="decision_" + uuid4().hex,
        decision_type="rollback_to_eligible_plan",
        proposal_id=before["decision_id"],
    )
    history = [before, dict(decision_id=decision, decision_type="accept_repair"), undo]
    repo.record_choice(owner, "rollback", history=history)
    assert np.array_equal(route_weights(load().route_choices), prior)
    history.append(dict(undo, decision_id="decision_" + uuid4().hex, proposal_id=decision))
    repo.record_choice(owner, "rollback", history=history)
    assert np.array_equal(route_weights(load().route_choices), strong)


def test_reject_stale_or_modified_routes_and_discard(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path)
    changed = deepcopy(bundles)
    changed[1]["days"][0]["end_anchor_id"] = "changed"
    changed[1]["route_matrix"]["cells"][2]["destination_id"] = "changed"
    preview(repo, owner, offer, changed, 1)
    changed = deepcopy(bundles)
    changed[1]["route_matrix"]["cells"][0]["duration_s"] += 120
    preview(repo, owner, offer, changed, 1)
    preview(repo, replace(owner, accepted_plan_id="other"), offer, bundles, 1)
    assert not repo.travel_profile(owner.session_id).route_choices
    op = preview(repo, owner, offer, bundles, 1)
    repo.record_choice(owner, "discard", op)
    repo.record_choice(owner, "save", op, decision="decision_" + uuid4().hex)
    assert not repo.travel_profile(owner.session_id).route_choices


def test_no_credit_for_temporary_or_forced_picks_and_reset(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path, True)
    op = preview(repo, owner, offer, bundles, 2)
    repo.record_choice(owner, "save", op, decision="decision_" + uuid4().hex)
    assert not repo.travel_profile(owner.session_id).route_choices
    profile = TravelProfile()
    normal = offer.model_copy(update={"temporary": False})
    only = normal.model_copy(update={"alternatives": [normal.alternatives[0]]})
    for shown in (only, normal):
        profile.observe(message(PreferenceEvent(routes=shown)))
        profile.record_route_preview(owner.accepted_plan_id, action(0, shown), shown.alternatives[0].signature)
        assert len(profile.route_choices) == int(shown is normal)
    profile.observe(message(PreferenceEvent(reset=True), 2))
    assert not profile.routes and not profile.route_choices


def test_same_unseen_menu_can_learn_three_different_rankings():
    cards = menu()[0].alternatives
    unseen = [card.model_copy(update={"drive": value}) for card, value in zip(cards, [231, 298, 241], strict=True)]

    def prediction(history):
        weights = route_weights(history)
        return max(range(3), key=lambda i: route_score(unseen[i], weights))

    assert prediction([]) == 0
    for index, card in enumerate(cards):
        picks = [
            RouteChoice(
                source="copilot_turn_" + uuid4().hex,
                decision="decision_" + uuid4().hex,
                pairs=[x for other in cards if (x := card.against(other)).informative()],
            )
            for _ in range(5)
        ]
        assert prediction(picks) == index
        assert np.all(route_weights(picks)[:2] > 0)
        assert prediction([p.model_copy(update={"undone": True}) for p in picks]) == 0
    with pytest.raises(ValidationError):
        RouteChoice(
            source="copilot_turn_" + uuid4().hex,
            decision="decision_" + uuid4().hex,
            pairs=[RouteContrast(nights_kept=0, minutes_saved=1, extra_visits=0, extra_matches=0)],
        )


def _early_cards(gap=25, detour=2):
    drive, hotel, visits = menu()[0].alternatives
    return [
        drive,
        hotel.model_copy(update={"drive": drive.drive + gap}),
        visits.model_copy(update={"drive": drive.drive + detour}),
    ]


def _save_card(cards, index):
    return RouteChoice(
        source="copilot_turn_" + uuid4().hex,
        decision="decision_" + uuid4().hex,
        setting=TripSetting(),
        pairs=[p for other in cards if (p := cards[index].against(other)).informative()],
    )


@pytest.mark.parametrize("first", range(3))
@pytest.mark.parametrize("second", range(3))
@pytest.mark.parametrize("gap", [25, 69])
def test_nearby_tradeoffs_adapt_to_the_next_save_without_learning_a_habit(first, second, gap):
    setting = TripSetting()
    cards = _early_cards(gap)
    original = deepcopy(cards)
    a, b = (_save_card(cards, i) for i in (first, second))
    # Real production and local menus have different detours and default winners.
    assert rank_routes(cards, [], setting)[0] == cards[1 if gap == 25 else 0]
    assert rank_routes(cards[::-1], [a], setting)[0] == cards[first]
    assert route_evidence([a])[0]["confidence"] == "early"
    assert comparable_routes([a], TripSetting(rushed=True)) == []
    ranked = rank_routes(cards, [a, b], setting)
    assert ranked[0] == cards[second]
    assert cards[first] in ranked[:2]
    assert route_evidence([a, b])[0]["confidence"] == ("mixed" if first != second else "repeated")
    if first != second:
        assert not comparable_routes([a, b], TripSetting(family=True))
        # A return to the original choice and a single exception after two
        # consistent saves both leave the repeated choice ahead.
        for picks, preferred in (
            ([a, b, _save_card(cards, first)], first),
            ([a, _save_card(cards, first), b], first),
        ):
            assert rank_routes(cards, picks, setting)[0] == cards[preferred]
            assert route_evidence(picks)[0]["confidence"] == "mixed"
            retracted = [*picks[:2], picks[-1].model_copy(update={"undone": True})]
            assert rank_routes(cards, retracted, setting) == rank_routes(cards, picks[:2], setting)
    # The third decision cannot abruptly retire a just-learned pattern.
    assert rank_routes(cards, [a, b, _save_card(cards, second)], setting)[0] == cards[second]
    assert rank_routes(cards, [a, b.model_copy(update={"undone": True})], setting) == rank_routes(cards, [a], setting)
    assert cards == original and {id(c) for c in ranked} == {id(c) for c in cards}


@pytest.mark.parametrize("picks", [(0, 1, 1, 1), (1, 0, 0, 0)])
def test_recent_saves_cannot_erase_an_earlier_driving_threshold(picks):
    setting = TripSetting()
    history = [_save_card(_early_cards(35 if i == 0 else 25), i) for i in picks]
    # Two different prices explain the switch. Keep the established range
    # even when the last three offers all sampled just one side of it.
    for gap, winner in ((25, 1), (35, 0)):
        cards = _early_cards(gap)
        assert rank_routes(cards, history, setting)[0] == cards[winner]
    history[0].undone = True
    cards = _early_cards(35 if picks[0] == 0 else 25)
    assert rank_routes(cards, history, setting) == rank_routes(cards, history[1:], setting)


@pytest.mark.parametrize("zh", [False, True])
def test_observed_detours_are_examples_not_a_claim_of_a_fixed_preference(zh):
    setting = TripSetting()
    keep = _save_card(_early_cards(15), 1)
    switch = _save_card(_early_cards(90), 0)
    choices = [keep, switch]
    evidence = route_evidence(choices)
    assert evidence[0]["overnight"] == {"kept": 15, "switched": 90}
    assert evidence[0]["confidence"] == "mixed" and evidence[0]["tradeoff"] is None
    for gap, winner in [(15, 1), (30, 1), (60, 0), (90, 0)]:
        cards = _early_cards(gap)
        order = rank_routes(cards, choices, setting)
        assert order[0] == cards[winner]
        note, supported = route_options._detour_note(evidence, order, setting, zh, choices)
        assert supported == (gap <= 15 or gap >= 90)
        assert ("省下 90 分钟" if zh else "switched to save 90") in note
        assert ("多开 15 分钟" if zh else "15 extra") in note
        assert (f"多开 {gap} 分钟" if zh else f"adds {gap}") in note
        stay, move = order.index(cards[1]) + 1, order.index(cards[0]) + 1
        assert (f"方案 {stay} 保留酒店" if zh else f"keeping the hotel (Route {stay})") in note
        assert (f"比方案 {move}" if zh else f"compared with Route {move}") in note
    # A top pick that adds a different attraction cannot justify a hotel claim.
    move, stay, extra = _early_cards()
    for menu in ([extra, stay, move], [move, extra]):
        assert route_options._detour_note(evidence, menu, setting, zh, choices) == ("", False)
    assert route_options._detour_note(evidence, order, TripSetting(family=True), zh, choices) == ("", False)
    switch.undone = True
    assert "overnight" not in route_evidence(choices)[0]
    assert rank_routes(order, choices, setting) == rank_routes(order, [keep], setting)


@pytest.mark.parametrize(
    "then,choice,now,top,example",
    [(15, 1, 90, 0, "15 extra"), (90, 1, 203, 0, "90 extra"), (15, 0, 8, 1, "save 15")],
)
def test_detour_explanation_can_distinguish_a_new_price_after_one_save(then, choice, now, top, example):
    setting = TripSetting()
    history = [_save_card(_early_cards(then), choice)]
    cards = _early_cards(now)
    ranked = rank_routes(cards, history, setting)
    assert ranked[0] == cards[top]
    note, supported = route_options._detour_note(route_evidence(history), ranked, setting, False, history)
    assert not supported
    assert example in note and f"adds {now} min" in note
    assert "always" not in note and "limit" not in note


def test_saving_a_long_detour_twice_does_not_license_unlimited_driving():
    setting = TripSetting()
    history = [_save_card(_early_cards(90), 1) for _ in range(2)]
    # These are different offers, with one moving just a single night.
    for gap, preferred in ((15, 1), (90, 1), (128, 0), (203, 0)):
        cards = _early_cards(gap)
        assert rank_routes(cards[::-1], history, setting)[0] == cards[preferred]
    history.append(_save_card(_early_cards(128), 0))
    assert route_evidence(history)[0]["overnight"] == {"kept": 90, "switched": 128}
    for gap, preferred in ((90, 1), (128, 0)):
        cards = _early_cards(gap)
        assert rank_routes(cards, history, setting)[0] == cards[preferred]
    # Refusing a 15-minute detour once need not rule out an 8-minute one.
    history = [_save_card(_early_cards(15), 0)]
    for gap, preferred in ((8, 1), (15, 0), (90, 0)):
        cards = _early_cards(gap)
        assert rank_routes(cards, history, setting)[0] == cards[preferred]


def test_intervening_other_price_does_not_cancel_a_change_of_mind_at_the_original_price():
    cards = _early_cards(15)
    setting = TripSetting()
    keep, switch = (_save_card(cards, i) for i in (1, 0))
    previous = [keep, _save_card(_early_cards(90), 0)]
    changed = [*previous, switch]
    assert rank_routes(cards, previous, setting)[0] == cards[1]
    assert rank_routes(cards, changed, setting)[0] == cards[0]
    assert "overnight" not in route_evidence(changed)[0]
    assert route_evidence(changed)[0]["confidence"] == "mixed"
    ranked = rank_routes(cards, changed, setting)
    for zh in (False, True):
        note, supported = route_options._detour_note(route_evidence(changed), ranked, setting, zh, changed)
        assert not supported
        assert ("两种都选过，最近一次换了酒店" if zh else "chosen both. Last time you switched hotels") in note
        assert "15" in note
    switch.undone = True
    assert rank_routes(cards, changed, setting) == rank_routes(cards, previous, setting)
    assert route_evidence(changed) == route_evidence(previous)


@pytest.mark.parametrize("prices, gaps, winner", [((8, 30), (8, 15, 30, 90), 0), ((128, 90), (15, 90, 128), 1)])
def test_a_second_consistent_save_does_not_reverse_the_first(prices, gaps, winner):
    setting = TripSetting()
    history = []
    for price in prices:
        history.append(_save_card(_early_cards(price), winner))
        for gap in gaps:
            cards = _early_cards(gap)
            assert rank_routes(cards[::-1], history, setting)[0] == cards[winner]
        assert "overnight" not in route_evidence(history)[0]


@pytest.mark.parametrize("wins, exception, probe, winner", [([15, 45, 90], -8, 75, 1), ([-90, -30, -15], 128, 25, 0)])
def test_one_out_of_order_save_does_not_reset_repeated_choices(wins, exception, probe, winner):
    def choice(price):
        return _save_card(_early_cards(abs(price)), int(price > 0))

    setting = TripSetting()
    consistent = [choice(p) for p in wins]
    cards = _early_cards(probe)
    preferred = cards[winner]
    assert rank_routes(cards, consistent, setting)[0] == preferred
    prior = route_weights(consistent)
    mixed = [*consistent, choice(exception)]
    assert route_evidence(mixed)[0]["confidence"] == "mixed"
    assert "overnight" not in route_evidence(mixed)[0]
    assert rank_routes(cards, mixed, setting)[0] == preferred
    mixed[-1].undone = True
    assert np.array_equal(route_weights(mixed), prior)


@pytest.mark.parametrize("first, second", [(90, -15), (-15, 90)])
def test_two_reversed_prices_alone_are_not_evidence_of_an_extreme(first, second):
    history = [_save_card(_early_cards(abs(p)), int(p > 0)) for p in (first, second)]
    assert "overnight" not in route_evidence(history)[0]
    for gap, expected in [(15, 1), (90, 0)]:
        cards = _early_cards(gap)
        assert rank_routes(cards, history, TripSetting())[0] == cards[expected]


def test_hotel_prices_exclude_weak_duplicate_and_ambiguous_choices():
    from itinerary_system.product_app.route_learning import saved_hotel_detours

    cards = _early_cards(15)
    keep = _save_card(cards, 1)
    move = _save_card(_early_cards(90), 0)
    assert saved_hotel_detours([keep, move]) == [-90, 15]
    assert saved_hotel_detours([keep, keep.model_copy(update={"source": move.source})]) == [15]
    assert saved_hotel_detours([keep, keep.model_copy(update={"decision": move.decision})]) == [15]
    for row in (
        _save_card(cards, 2),
        move.model_copy(update={"decision": None, "pick": 0}),
        move.model_copy(update={"decision": None, "operation": "operation_" + uuid4().hex}),
        move.model_copy(update={"undone": True}),
        move.model_copy(update={"pairs": [move.pairs[0], keep.pairs[0]]}),
        move.model_copy(update={"pairs": [move.pairs[0].model_copy(update={"same_visits": False})]}),
        move.model_copy(update={"pairs": [move.pairs[0].model_copy(update={"nights_kept": -2})]}),
        move.model_copy(update={"pairs": [move.pairs[0].model_copy(update={"extra_matches": 1})]}),
    ):
        assert saved_hotel_detours([keep, row]) == [15]
    for row in (
        move.model_copy(update={"setting": TripSetting(weather="rain")}),
        move.model_copy(update={"setting": TripSetting(rushed=True)}),
        move.model_copy(update={"setting": TripSetting(family=True)}),
        _save_card(_early_cards(15), 0),
        _save_card(_early_cards(10), 0),
    ):
        assert all("overnight" not in summary for summary in route_evidence([keep, row]))


def test_repeated_offers_still_transfer_after_a_small_road_time_change():
    setting = TripSetting()
    cards = _early_cards()
    first = _save_card(cards, 1)
    switch = _save_card(cards, 2)
    for gap in (24, 26):
        near = _early_cards(gap)
        assert rank_routes(near, [first, switch], setting)[0] == near[2]
    # A different relative price at the time of the switch may explain it.
    # Do not confuse that with noise in today's route estimate.
    at_another_price = _save_card(_early_cards(26), 2)
    original_fit = route_weights([first, at_another_price])
    expected = sorted(cards, key=lambda c: -route_score(c, original_fit))
    assert rank_routes(cards, [first, at_another_price], setting) == expected


def test_sparse_update_needs_an_unambiguous_save_at_a_similar_price():
    from itinerary_system.product_app.route_learning import _local_prediction

    setting = TripSetting()
    cards = _early_cards()
    save = _save_card(cards, 0)
    assert _local_prediction(_early_cards(26), [save], setting) is not None
    unmarked = [p.model_copy(update={"same_visits": False}) for p in save.pairs]
    for other, history in [
        (cards, [save.model_copy(update={"setting": None})]),
        (cards, [save.model_copy(update={"setting": TripSetting(weather="rain")})]),
        (cards, [save.model_copy(update={"decision": None, "pick": 0})]),
        (cards, [save.model_copy(update={"decision": None, "operation": "operation_" + uuid4().hex})]),
        (cards, [save.model_copy(update={"pairs": unmarked})]),
        (cards, [save, save]),
        (cards, [save, _save_card(cards, 1), _save_card(cards, 2)]),
        (cards, [save, _save_card(_early_cards(24), 1)]),
        (cards[:2], [save]),
        (_early_cards(41), [save]),
        (_early_cards(25, -2), [save]),
        (_early_cards(180), [_save_card(_early_cards(180), 1)]),
    ]:
        assert _local_prediction(other, history, setting) is None
        chosen = sorted(other, key=lambda c: -route_score(c, route_weights(history)))
        assert rank_routes(other, history, setting) == chosen
    assert rank_routes(cards, [save.model_copy(update={"undone": True})], setting) == rank_routes(cards, [], setting)


@pytest.mark.parametrize("zh", [False, True])
def test_detour_change_can_explain_the_first_card_without_claiming_an_unlimited_preference(monkeypatch, zh):
    cards = _early_cards(206)
    bundle = {"plan": {"sequence": [], "plan_id": "trip"}, "parameters": {}}
    monkeypatch.setattr(route_options.checked, "displayed_trip", lambda *_: bundle)
    monkeypatch.setattr(route_options, "_pool", lambda *_: [])
    monkeypatch.setattr(route_options, "_compare", lambda *_: (list(cards), None))
    monkeypatch.setattr(route_options, "_drive", lambda _: 90)
    request = SimpleNamespace(place_quote="", temporary=False, stay_quote="", only_quote=None)
    profile = TravelProfile()
    initial, event = route_options.suggest_routes(None, session(), profile, request, zh)
    assert not event.routes.personalized
    assert ("多开 206 分钟" if zh else "adds 206 min") in initial
    assert ("保留酒店" if zh else "keeping the hotel") in initial
    first, second = (_save_card(_early_cards(price), 1) for price in (69, 75))
    profile.route_choices = [first]
    _, early = route_options.suggest_routes(None, session(), profile, request, zh)
    assert not early.routes.personalized

    profile.route_choices.append(second)
    note, event = route_options.suggest_routes(None, session(), profile, request, zh)
    assert event.routes.personalized and event.routes.alternatives[0] == cards[0]
    assert "75" in note and "206" in note
    assert ("多开 75 分钟" if zh else "75 extra min") in note
    assert ("少开车" if zh else "favored less driving") not in note
    request.temporary = True
    once, event = route_options.suggest_routes(None, session(), profile, request, zh)
    assert not event.routes.personalized and "75" not in once
    assert ("多开 206 分钟" if zh else "adds 206 min") in once


@pytest.mark.parametrize("zh", [False, True])
def test_mixed_preferences_keep_both_options_without_claiming_a_favorite(monkeypatch, zh):
    cards = _early_cards()
    bundle = {"plan": {"sequence": [], "plan_id": "trip"}, "parameters": {}}
    monkeypatch.setattr(route_options.checked, "displayed_trip", lambda *_: bundle)
    monkeypatch.setattr(route_options, "_pool", lambda *_: [])
    monkeypatch.setattr(route_options, "_compare", lambda *_: (list(cards), None))
    monkeypatch.setattr(route_options, "_drive", lambda _: 90)
    profile = TravelProfile()
    request = SimpleNamespace(place_quote="", temporary=False, stay_quote="", only_quote=None)

    def compare():
        note, event = route_options.suggest_routes(None, session(), profile, request, zh)
        return note, event.routes

    profile.route_choices = [_save_card(cards, 1)]
    note, early = compare()
    assert early.personalized and early.alternatives[0] == cards[1]
    assert ("初步印象" if zh else "early signal") in note
    profile.route_choices.append(_save_card(cards, 2))
    note, switched = compare()
    assert not switched.personalized
    assert switched.alternatives[:2] == [cards[2], cards[1]]
    assert ("之前的选择还不足以" if zh else "don’t point to a clear priority") in note
    profile.setting = TripSetting(weather="rain")
    assert compare()[1].alternatives[0] == cards[1]
    profile.setting = TripSetting()
    request.temporary = True
    once = compare()[1]
    assert once.temporary and not once.personalized and once.alternatives[0] == cards[1]


def _overnight_pick(gap, keep, **alternative):
    move, stay, extra = menu()[0].alternatives
    stay = stay.model_copy(update={"drive": move.drive + gap, **alternative})
    winner = stay if keep else move
    return RouteChoice(
        source="copilot_turn_" + uuid4().hex,
        decision="decision_" + uuid4().hex,
        pairs=[p for card in (stay, move, extra) if (p := winner.against(card)).informative()],
    )


@pytest.mark.parametrize("low,high", [(25, 35), (12, 20), (48, 58)])
def test_a_saved_switch_transfers_to_new_drives_and_undo_removes_it(low, high):
    move, stay, _ = menu()[0].alternatives
    history = [_overnight_pick(low, True), _overnight_pick(low, True)]
    previous = route_weights(history)
    history.append(_overnight_pick(high, False))
    weights = route_weights([RouteChoice.model_validate_json(p.model_dump_json()) for p in history])
    for gap, keep in ((low - 1, True), (low, True), (high - 1, False), (high, False)):
        other = stay.model_copy(update={"drive": move.drive + gap})
        assert (route_score(other, weights) > route_score(move, weights)) is keep
    history[-1].undone = True
    assert np.array_equal(route_weights(history), previous)


def test_only_a_comparable_save_can_bound_the_overnight_price(monkeypatch):
    from itinerary_system.product_app import route_learning

    # Fix the logistic estimate so this checks whether each observation may
    # calibrate it, independently of the weak signal it gives the regression.
    estimate = np.array([1.0, 1.0, -0.3, 1.1])
    monkeypatch.setattr(route_learning, "fit_choice", lambda *args, **kw: estimate.copy())
    keep = _overnight_pick(18, True)
    move = _overnight_pick(28, False)
    assert route_weights([keep, move]) == pytest.approx([23 / 45, *estimate[1:]])
    params = menu()[0].alternatives[1].parameters
    legacy = RouteChoice.model_validate(move.model_dump(exclude={"pairs": {"__all__": {"same_visits"}}}))
    for candidate in (
        _overnight_pick(28, False, added_ids=["some_other_place"]),
        _overnight_pick(28, False, parameters=params.model_copy(update={"visit_days": {"golden_gate_bridge": 2}})),
        _overnight_pick(28, False, parameters=params.model_copy(update={"visit_minutes": {"golden_gate_bridge": 90}})),
        _overnight_pick(28, False, matches=1),
        legacy,
        move.model_copy(update={"undone": True}),
        move.model_copy(update={"decision": None, "pick": 1}),
        move.model_copy(update={"decision": None, "operation": "operation_" + uuid4().hex}),
    ):
        assert np.array_equal(route_weights([keep, candidate]), estimate)
    assert np.array_equal(route_weights([keep, move, _overnight_pick(35, True)]), estimate)
    assert np.array_equal(route_weights([keep, _overnight_pick(63, False)]), estimate)
    assert np.array_equal(route_weights([keep] + [move] * route_learning.HALF_LIFE), estimate)
    assert np.array_equal(route_weights([_overnight_pick(200, True), _overnight_pick(300, False)]), estimate)


@pytest.mark.parametrize(
    ("cue", "fields"),
    [
        ("It's raining here.", dict(weather="rain")),
        ("晴天，我們趕時間。", dict(weather="sun", rushed=True)),
        ("We’re traveling as a family.", dict(family=True)),
        ("我带着孩子，时间紧。", dict(family=True, rushed=True)),
        ("I only have four hours.", dict(rushed=True)),
        ("我们只有4小时。", dict(rushed=True)),
        ("It's sunny and I'm here with my parents.", dict(weather="sun", family=True)),
    ],
)
def test_setting_uses_user_words_only_for_the_current_comparison(cue, fields):
    message = "Compare routes with Point Lobos."

    def earlier(text, **event):
        return SimpleNamespace(
            user_message=text, assistant_message="It's sunny.", state="completed", preference_event=event
        )

    assert trip_setting(cue + " " + message) == TripSetting(**fields)
    assert trip_setting(message, [earlier(cue)]) == TripSetting(**fields)
    assert trip_setting(message, [earlier(cue), earlier("Which day has the most driving?")]).ordinary
    assert trip_setting(message, [earlier(cue, routes={"plan_id": "old"})]).ordinary
    assert trip_setting(message, [earlier(cue, indoor={"plan_id": "old"})]).ordinary
    # Answering a fact can keep an earlier menu visible without picking from it.
    fact = cue + " Which day has the most driving?"
    assert trip_setting(message, [earlier(fact, comparison_ref="visible")]) == TripSetting(**fields)
    assert trip_setting(message, [earlier(cue, comparison_ref="old", choice_index=0)]).ordinary
    assert trip_setting(message, [earlier(cue, comparison_ref="old", temporary_choice=True)]).ordinary
    assert trip_setting(message).ordinary
    if "hours" in cue or "小时" in cue:
        assert route_options.route_request(cue + " " + message) is None


def test_context_shortcuts_keep_time_limits_and_privacy_clauses_intact():
    query = "Compare routes with Point Lobos."
    alias = route_options.route_request(query)
    assert route_options.route_request("We're traveling as a family. It's raining here. " + query) == alias
    assert route_options.route_request("时间紧，比较加上Point Lobos的路线") == alias
    assert route_options.route_request("下雨了，幫我比較加上Point Lobos的路線") == alias
    assert route_options.route_request("We're short on time. Just this once, " + query).temporary
    assert not route_options.route_request("We're short on time. " + query + " Only four hours total.")
    assert not route_options.route_request("We're traveling as a family. Don't remember this. " + query)
    assert trip_setting("Go to the Family Museum.").ordinary
    for text in (
        "We're not traveling with my kids.",
        "It's not raining.",
        "Will it rain?",
        "Sunny or rainy?",
        "昨天带孩子",
        "不帶家人",
        "时间不紧",
        "Don't remember this. It's raining here.",
    ):
        assert trip_setting(text) is None


def test_ordinary_and_contextual_choices_predict_different_routes_without_ratings():
    everyday, rain, family, rush = (
        TripSetting(),
        TripSetting(weather="rain"),
        TripSetting(family=True),
        TripSetting(rushed=True),
    )
    cards = menu()[0].alternatives
    unseen = [card.model_copy(update={"drive": drive}) for card, drive in zip(cards, [231, 298, 241], strict=True)]

    def choice(index, setting):
        return RouteChoice(
            source="copilot_turn_" + uuid4().hex,
            decision="decision_" + uuid4().hex,
            setting=setting,
            pairs=[pair for alt in cards if (pair := cards[index].against(alt)).informative()],
        )

    def top(history):
        weights = route_weights(history)
        return max(range(3), key=lambda i: route_score(unseen[i], weights))

    legacy = [choice(2, None) for _ in range(5)]
    assert not route_evidence(legacy) and not comparable_routes(legacy, rain)
    assert top(comparable_routes(legacy, everyday)) == 2
    usual = [choice(1, everyday) for _ in range(5)]
    wet = [choice(0, rain) for _ in range(5)]
    kids = [choice(2, family) for _ in range(5)]
    history = legacy + usual + wet + kids
    assert not comparable_routes(wet + kids, everyday)
    assert comparable_routes(usual[:1], rush) == []
    assert not comparable_routes(history, None)
    assert top(comparable_routes(history, rain)) == 0
    assert top(comparable_routes(history, family)) == 2
    assert top(comparable_routes(history, everyday)) == 1
    assert top(comparable_routes(history, rush)) == 1
    assert top(comparable_routes(history, TripSetting(weather="rain", family=True))) == 1
    # A change of mind on the same tradeoff withdraws the confident claim.
    mixed = [*usual, choice(0, everyday)]
    assert route_evidence(mixed)[0]["tradeoff"] is None
    assert not comparable_routes(mixed, rush)


def test_confidence_requires_distinct_saves_varied_tradeoffs_and_one_common_gain():
    def save(gap, keep=True):
        return _overnight_pick(gap, keep).model_copy(update={"setting": TripSetting(rushed=True)})

    first = save(25)
    rows = [first, first, first.model_copy(update={"decision": None, "pick": 0})]
    assert route_evidence(rows)[0] == dict(
        setting=first.setting.model_dump(), count=1, confidence="early", tradeoff="stays"
    )
    rows.extend(save(25) for _ in range(3))
    assert route_evidence(rows)[0]["confidence"] == "repeated"
    rows.append(save(30))
    assert route_evidence(rows)[0]["confidence"] == "consistent"
    rows.append(save(30, False))
    assert route_evidence(rows)[0]["confidence"] == "mixed"
    rows[-1].undone = True
    assert route_evidence(rows)[0]["confidence"] == "consistent"
    pair = RouteContrast(nights_kept=1, minutes_saved=3, extra_visits=-1, extra_matches=0)
    assert route_evidence([first.model_copy(update={"pairs": [pair]})])[0]["tradeoff"] is None


def test_only_coarse_context_survives_save_restart_and_undo(tmp_path):
    repo = ConversationRepository(tmp_path, account_preferences=True)
    owner = session()
    chat = repo.get_or_create(owner)
    offer, bundles = menu()
    offer.setting = trip_setting("I'm with my kids. It's raining here.")
    repo.append_turn(chat.conversation_id, owner.session_id, message(PreferenceEvent(routes=offer)))
    owner = replace(owner, conversation_id=chat.conversation_id)
    op = preview(repo, owner, offer, bundles, 1)

    def restored():
        return ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)

    assert not restored().summary()["route_evidence"]
    decision = "decision_" + uuid4().hex
    repo.record_choice(owner, "save", op, decision=decision)
    after = restored()
    assert after.setting.ordinary and not comparable_routes(after.route_choices, after.setting)
    assert after.summary()["route_evidence"] == [
        dict(
            setting={"family": True, "rushed": False, "weather": "rain"}, count=1, confidence="early", tradeoff="stays"
        )
    ]
    assert "my kids" not in (tmp_path / "preferences/account.json").read_text()
    previous = "decision_" + uuid4().hex
    repo.record_choice(
        owner,
        "rollback",
        history=[
            dict(decision_id=previous, decision_type="accept_repair"),
            dict(decision_id=decision, decision_type="accept_repair"),
            dict(
                decision_id="decision_" + uuid4().hex, decision_type="rollback_to_eligible_plan", proposal_id=previous
            ),
        ],
    )
    assert not restored().summary()["route_evidence"]


def test_timed_family_visit_cannot_create_an_ordinary_theme():
    profile = TravelProfile()
    offer = day_offer()
    offer.setting = TripSetting(family=True, rushed=True)
    profile.observe(message(PreferenceEvent(indoor=offer)))
    assert profile.record_pick(2)
    assert profile.choices and not profile.relevant_choices
    profile.setting = TripSetting(family=True)
    assert not profile.relevant_choices
    profile.setting = offer.setting
    assert profile.relevant_choices == profile.choices
    profile.setting = None
    assert not profile.relevant_choices


def test_exact_authorization_for_menu_siblings_only():
    offer, bundles = menu()
    owner = session()
    turn = message(PreferenceEvent(routes=offer))
    service = SimpleNamespace(read_conversation=lambda _: SimpleNamespace(turns=[turn]))
    owner.draft = [action(0, offer)]
    owner.proposal = dict(state="eligible", child_plan_id="child", runtime_execution=dict(planning_bundle=bundles[0]))
    params = bundles[1]["parameters"]
    assert indoor_options.require_sourced_offer(service, owner, params) == ("child", params)
    # No overnight lock is the first card. A different named hotel is not offered.
    assert dict(params, overnight_ids=[]) == bundles[0]["parameters"]
    for forged in [
        dict(params, day_time_limit=311),
        dict(params, route_objective="drive"),
        dict(params, overnight_ids=["unoffered"]),
        dict(params, every_day=False),
    ]:
        with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
            indoor_options.require_sourced_offer(service, owner, forged)
    owner.accepted_plan_id = "other"
    with pytest.raises(WorkspaceError, match="trip_revision_mismatch"):
        indoor_options.require_sourced_offer(service, owner, params)


def test_superseding_or_clearing_a_card_retracts_its_preview_before_the_next_check(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path)
    op = preview(repo, owner, offer, bundles, 2)
    repo.record_choice(owner, "supersede", op)
    assert np.array_equal(route_weights(repo.travel_profile(owner.session_id).route_choices), route_weights([]))
    second = preview(repo, owner, offer, bundles, 1)
    repo.append_turn(owner.conversation_id, owner.session_id, message(PreferenceEvent(reset=True), 2))
    repo.record_choice(owner, "save", second, decision="decision_" + uuid4().hex)
    assert not repo.travel_profile(owner.session_id).route_choices


@pytest.mark.parametrize(
    "text,expected",
    [
        ("Compare routes with Point Lobos.", ("point_lobos_state_natural_reserve", False)),
        ("比较加上罗伯斯角的路线", ("point_lobos_state_natural_reserve", False)),
        ("僅這一次，比較加入羅伯斯角的路線", ("point_lobos_state_natural_reserve", True)),
        ("Compare routes with more stops", ("", False)),
        (
            "這趟也想去 Point Lobos，能不能想幾種不同的走法，放在一起讓我比較一下？",
            ("point_lobos_state_natural_reserve", False),
        ),
        ("這趟也想去羅伯斯角，比較一下路線", ("point_lobos_state_natural_reserve", False)),
        ("这趟还想去伯克利，给我几种走法", ("uc_berkeley", False)),
        ("在这次行程里，我想加上 Hearst Castle，帮我比较几条路线", ("hearst_castle", False)),
        ("我想去赫斯特城堡，可以列出幾個方案嗎？", ("hearst_castle", False)),
        ("僅這一次，我想去羅伯斯角，幫我比較幾種走法", ("point_lobos_state_natural_reserve", True)),
        (
            "What different routes could we take if we included Point Lobos on this trip?",
            ("point_lobos_state_natural_reserve", False),
        ),
        ("I'd also like to visit UC Berkeley. Can you compare a few routes?", ("uc_berkeley", False)),
        ("Just this once, I want to add Hearst Castle, could you show me a few options?", ("hearst_castle", True)),
        ("這趟不想去 Point Lobos，幫我比較幾條路線", None),
        ("這趟也想去 Point Lobos，這次替朋友選，列出幾條路線", None),
        ("我想去羅伯斯角，幫我比較幾條路線，請不要記住我的選擇", None),
        ("想去伯克利，幫我比較幾種走法，不要換酒店", None),
        ("这趟还想去伯克利，给我几种走法，只有4个小时", None),
        ("我想去伯克利和 Point Lobos，幫我比較幾種走法", None),
        ("我想去伯克利，天氣怎樣？", None),
        ("這趟也想去 Point Lobos，能不能想幾種不同的走法，直接替我保存", None),
        ("I'd like to visit UC Berkeley. Can you compare routes on day 3?", None),
        ("What routes could we take with Point Lobos and keep our hotel?", None),
        ("I want to visit Hearst Castle, can you compare routes and move Yosemite?", None),
        ("Compare routes with Point Lobos and skip Yosemite", None),
        ("Don't compare routes with more stops", None),
        ("Compare routes adding extra stops under four hours", None),
    ],
)
def test_shortcuts_match_only_complete_requests(text, expected):
    request = route_options.route_request(text)
    assert (
        (route_options._alias(request.place_quote) if request.place_quote else "", request.temporary)
        if request
        else None
    ) == expected


def test_model_expansion_keeps_the_current_place_quote_without_guessing():
    from itinerary_system.product_app.copilot_answers import TravelTurn

    # A real turn came back with the registered name even though the traveler
    # used the short form. Use the same entity on the current trip only.
    text = "We’re wondering where we could fit Point Lobos into that drive. Can you lay out a couple of different full itineraries for us to compare?"
    assert route_options.route_request(text) is None
    place = {"place_id": "point_lobos_state_natural_reserve", "name": "Point Lobos State Natural Reserve"}
    context = SimpleNamespace(known_places=(place,))
    request = route_options.route_request("Compare routes with Point Lobos").model_copy(
        update={"place_quote": place["name"], "stay_quote": "same hotel"}
    )
    reading = TravelTurn.model_construct(
        routes=request, action="discuss", minutes=None, place_name=None, destination_day=None
    )

    grounded = route_options.grounded_request(reading, text, context)
    assert grounded.place_quote == "Point Lobos" and not grounded.stay_quote and not grounded.temporary
    zh = route_options.grounded_request(reading, "這趟也想去羅伯斯角，有哪些走法？", context)
    assert route_options.grounded_request(reading, "想看看经过罗伯斯角的路线", context).place_quote == "罗伯斯角"
    assert zh.place_quote == "羅伯斯角" and not zh.temporary
    once = route_options.grounded_request(reading, "只限本次，给我几条去罗伯斯角的路线，别记住", context)
    assert once.place_quote == "罗伯斯角" and once.temporary

    for other in (
        "Compare routes",
        "Add Yosemite",
        "Point Lobosville",
        "Yosemite or Point Lobos?",
        "Day 3 at Point Lobos",
    ):
        assert route_options.grounded_request(reading, other, context) is None
    for places in ((), (place, {"name": place["name"], "place_id": "different"})):
        assert route_options.grounded_request(reading, text, SimpleNamespace(known_places=places)) is None

    campus = {"place_id": "stanford_university_main_quad", "name": "Stanford University Main Quad"}
    reading = reading.model_copy(update={"routes": request.model_copy(update={"place_quote": campus["name"]})})
    context = SimpleNamespace(known_places=(campus,))
    assert route_options.grounded_request(reading, "想去斯坦福大学，给几条路线", context).place_quote == "斯坦福大学"
    for quote in (campus["name"], "斯坦福大学", "史丹佛大學"):
        request = request.model_copy(update={"place_quote": quote})
        reading = reading.model_copy(update={"routes": request})
        for text in ("想去斯坦福大学医院，给几条路线", "想去史丹佛大學醫院，給幾條路線"):
            assert route_options.grounded_request(reading, text, context) is None


def test_quoted_destination_cannot_come_from_another_trip_or_drop_the_current_request():
    from itinerary_system.product_app.copilot_answers import TravelTurn

    request = route_options.route_request("Compare routes with Point Lobos")
    reading = TravelTurn.model_construct(
        routes=request, action="discuss", minutes=None, place_name=None, destination_day=None
    )
    assert route_options.grounded_request(reading, "Could we see a few options?") is None
    text = "这次有朋友同行，看看加上 Point Lobos 的几种方案"
    assert route_options.grounded_request(reading, text).temporary
    for constraint in ("第3天", "限时四小时", "in two hours", "on Day 3"):
        assert route_options.grounded_request(reading, f"Compare routes with Point Lobos {constraint}") is None
    for field, value in [("minutes", 60), ("public_search", "anything"), ("offline_only", True), ("action", "remove")]:
        assert route_options.grounded_request(reading.model_copy(update={field: value}), text) is None

    free = "What different routes could we take if we included Point Lobos on this trip?"
    for quote in ("on this trip", "Just this once"):
        spill = reading.model_copy(update={"routes": request.model_copy(update={"temporary_quote": quote})})
        assert not route_options.grounded_request(spill, free).temporary
    for cue in ("Just this once", "Don't use my saved preferences", "请忽略历史偏好"):
        assert route_options.grounded_request(reading, cue + ", " + free).temporary
    imagined = request.model_copy(update={"stay_quote": "keep our hotels", "only_quote": "Point Lobos"})
    reading = reading.model_copy(update={"routes": imagined})
    grounded = route_options.grounded_request(reading, free)
    assert not grounded.stay_quote and not grounded.only_quote
    fixed = request.model_copy(update={"stay_quote": "酒店不换", "only_quote": "只加一站"})
    reading = reading.model_copy(update={"routes": fixed})
    explicit = route_options.grounded_request(reading, "酒店不换，只加一站 Point Lobos，比较一下路线")
    assert explicit.stay_quote and explicit.only_quote


@pytest.mark.parametrize(
    "message,quote,temporary",
    [
        ("這趟也想去 Point Lobos，能不能想幾種不同的走法，放在一起讓我比較一下？", None, False),
        ("這趟也想去 Point Lobos，比較一下路線", "這趟", False),
        ("这趟还想去 Point Lobos，给我几种走法", "这趟还想去 Point Lobos", False),
        ("在这次行程里，我想加上 Point Lobos，帮我比较几条路线", "这次行程", False),
        ("就這趟也想去 Point Lobos，比較一下走法", None, True),
        ("這次想加 Point Lobos，哪幾條路適合？", None, True),
        ("這趟也想去 Point Lobos，僅這一次，比較一下路線", "這趟", True),
        ("這趟也想去 Point Lobos，僅這一趟，幫我比較一下", None, True),
        ("這趟也想去 Point Lobos，請不要記住我的選擇", None, True),
        ("這趟也想去 Point Lobos，是替朋友選的，給我幾種走法", None, True),
        ("這趟也想去 Point Lobos，比較一下路線，別記住", None, True),
        ("這趟也想去 Point Lobos，這次不要参考偏好", None, True),
        ("這趟也想去 Point Lobos，替同事看看路線", "替同事", True),
    ],
)
def test_trip_reference_is_not_a_one_off_route_choice(message, quote, temporary):
    from itinerary_system.product_app.copilot_answers import TravelTurn

    query = route_options.route_request("Compare routes with Point Lobos").model_copy(update={"temporary_quote": quote})
    reading = TravelTurn.model_construct(
        routes=query, action="discuss", minutes=None, place_name=None, destination_day=None
    )
    assert route_options.grounded_request(reading, message).temporary is temporary


def test_keep_budget_scope_when_a_new_visit_is_on_a_different_day():
    from test_trip_forecast import _indoor_context

    compiler, _, _, _ = _indoor_context()
    b = compiler._planning_baseline_bundle
    old = route_options.weather._change(b, b["parameters"]["departure_date"])
    b["parameters"] = DayFitParameters(
        **old,
        timed_id="golden_gate_bridge",
        day_drive_limit=210,
        day_time_limit=240,
        every_day=False,
        overnight_ids=["monterey"],
    ).model_dump()
    p = route_options._parameters(b, [dict(day=2, place_id="stearns_wharf")], True)
    assert p.visit_days["stearns_wharf"] == 2
    assert p.visit_days[p.focus_id] == 1 and not p.every_day
    assert (p.day_time_limit, p.day_drive_limit, p.max_daily_drive_minutes) == (240, 210, 300)
    assert p.overnight_ids == ["monterey"] and p.departure_date == old["departure_date"]
    assert all(p.visit_minutes[k] == v for k, v in old["visit_minutes"].items())


def test_whole_route_counts_a_learned_theme_without_a_rating(tmp_path, monkeypatch):
    current, _, _ = _personal_trip(tmp_path, monkeypatch, 3)
    owner = replace(session(), accepted_plan_id=current.parent_plan_id)

    def compare(profile, prefix=""):
        query = route_options.route_request(prefix + "Compare routes with Point Lobos.")
        _, event = route_options.suggest_routes(current, owner, profile, query, False)
        return event.routes

    def choose(index, *, under_pressure=False):
        profile = TravelProfile()
        menu = day_offer()
        if under_pressure:
            menu.alternatives[index].active = 235  # Five minutes to spare.
        profile.observe(message(PreferenceEvent(indoor=menu)))
        assert profile.record_pick(index)
        assert not profile.ratings and not profile.signals and not profile.interests
        return profile

    # The earlier comparison was in Berkeley. The whole route can now add MOXI
    # in Santa Barbara. The same trip without history supplies the control.
    profile = choose(2)
    before = compare(profile, "Just this once, ")
    after = compare(profile)
    assert not before.personalized and not any(c.matches for c in before.alternatives)
    assert {c.signature for c in after.alternatives} == {c.signature for c in before.alternatives}
    museum, direct = sorted(after.alternatives, key=lambda c: -len(c.added_ids))
    assert MOXI in museum.added_ids and museum.matches == 1 and direct.matches == 0
    assert before.alternatives[0] == direct
    assert after.personalized and after.alternatives[0] == museum
    assert museum.against(direct).extra_matches == 1
    assert not profile.route_choices
    limited = compare(choose(2, under_pressure=True))
    assert not limited.personalized and limited.alternatives == before.alternatives
    art = compare(choose(0)).alternatives[0]
    assert SBMA in art.added_ids and MOXI not in art.added_ids and art.matches == 1

    # The straight-road fixture rounds both routes to the same minute. It
    # cannot teach a driving tradeoff. Use previous choices where there was one.
    assert not direct.against(museum).informative()
    profile.route_choices = [
        RouteChoice(
            source="copilot_turn_" + uuid4().hex,
            decision="decision_" + uuid4().hex,
            pairs=[RouteContrast(nights_kept=0, minutes_saved=2, extra_visits=-1, extra_matches=-1)],
        )
        for _ in range(3)
    ]
    assert compare(profile).alternatives == [direct, museum]
    for row in profile.route_choices:
        row.undone = True
    assert compare(profile) == after


def test_fixed_visit_scope_requires_every_day_and_no_unchecked_site():
    from itinerary_system.product_app.trip_planning import PersonalTripParameters, RouteComparisonParameters
    from itinerary_system.product_app.trip_replanner import _unvisited_sites

    def request(stop="golden_gate_bridge", days=1, *, pin=True):
        return PersonalTripParameters(
            start_city="San Francisco",
            end_city="San Francisco",
            total_days=days,
            required_place_ids=[stop],
            visit_days={stop: 1} if pin else {},
            visit_minutes={},
            pace="active",
            verify_official=True,
        )

    park, castle = "pfeiffer_big_sur_state_park", "hearst_castle"
    assert _unvisited_sites(request()) == {park, castle}
    assert _unvisited_sites(request(park)) == {castle}
    assert _unvisited_sites(request(castle)) == {park}
    assert not _unvisited_sites(request("bixby_creek_bridge_viewpoint"))
    assert not _unvisited_sites(request(days=2))
    assert not _unvisited_sites(request(pin=False))
    routes, _ = menu()
    focused = routes.alternatives[2].parameters
    assert not _unvisited_sites(focused)
    comparison = RouteComparisonParameters(**focused.model_dump(), route_objective="drive")
    assert _unvisited_sites(comparison) == {park, castle}


def test_fixed_catalog_venue_can_start_a_comparison_without_unrelated_park_news(monkeypatch):
    from test_plan_rules_after_edits import Trip, _open_official_sources

    from itinerary_system.product_app import trip_replanner
    from itinerary_system.product_app.trip_planning import IndoorTripParameters
    from itinerary_system.product_app.trip_replanner import _unvisited_sites

    stop = "ucb_lawrence_hall_of_science"
    visit = dict(
        start_city="San Francisco",
        end_city="San Francisco",
        required_place_ids=[stop],
        visit_days={stop: 1},
        visit_minutes={stop: 60},
        indoor_id=stop,
        day_drive_limit=None,
        day_time_limit=240,
        every_day=False,
        overnight_ids=[],
        pace="active",
        verify_official=True,
    )
    assert _unvisited_sites(IndoorTripParameters(total_days=1, **visit)) == {
        "pfeiffer_big_sur_state_park",
        "hearst_castle",
    }
    # Day two still needs suggestions. Its candidates can require either page.
    assert not _unvisited_sites(IndoorTripParameters(total_days=2, **visit))

    def read(**scope):
        assert scope["highway"] and not scope["big_sur"] and not scope["hearst"]
        return _open_official_sources(**scope)

    monkeypatch.setattr(trip_replanner, "read_official_sources", read)
    trip = Trip()
    params = IndoorTripParameters(total_days=1, **visit)
    proposal = trip.preview({"type": "replan_trip", "target": "trip", "parameters": params.model_dump()})
    assert proposal["state"] == "eligible"
    bundle = proposal["runtime_execution"]["planning_bundle"]
    assert [row["source_id"] for row in bundle["official_sources"]] == ["highway_1"]
    trip_replanner.validate_planning_bundle(trip.plan, bundle)
    _check_scope_in_client(proposal, [{**bundle, "official_sources": []}])
    trip.accept()
    assert trip.plan["sequence"] == [stop]
    assert trip.compiler._planning_baseline_bundle["parameters"]["day_time_limit"] == 240


def _check_scope_in_client(proposal, invalid):
    import subprocess
    from pathlib import Path

    # Check the same service preview with the real browser module, including
    # recomputed top-level digests on the mismatched source records.
    script = """
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { normalizeTripPlanningExecution } from "./src/itinerary_system/product_app/static/js/planning-validation.js";
    const [proposal, invalid] = JSON.parse(readFileSync(0, "utf8"));
    const receipt = proposal.runtime_execution;
    const draft = [{type:"replan_trip", parameters:receipt.planning_bundle.parameters}];
    assert.equal(await normalizeTripPlanningExecution(receipt, proposal, draft), receipt);
    for (const bundle of invalid) {
      const changed = {...receipt, planning_bundle:bundle, official_sources:bundle.official_sources};
      assert.equal(await normalizeTripPlanningExecution(changed, proposal, draft), null);
    }
    """
    subprocess.run(
        ["node", "--input-type=module", "--eval", script],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps([proposal, invalid]).encode(),
        timeout=30,
        check=True,
    )


def test_whole_trip_evidence_rejects_unbound_scope_and_missing_bulletins(monkeypatch):
    import test_accepted_plan_rules as accepted
    from test_plan_rules_after_edits import Trip

    from itinerary_system.product_app import trip_replanner
    from itinerary_system.product_app.trip_planning import PersonalTripParameters

    # A legacy request may even exclude both venues. Its full set of sources
    # must stay bound to this specific plan when restored.
    monkeypatch.setattr(trip_replanner, "read_official_sources", accepted._official)
    trip = Trip()
    request = PersonalTripParameters(
        start_city="San Francisco",
        end_city="San Francisco",
        total_days=1,
        required_place_ids=["golden_gate_bridge"],
        excluded_place_ids=["pfeiffer_big_sur_state_park", "hearst_castle"],
        visit_days={},
        visit_minutes={},
        pace="active",
        verify_official=True,
    )
    proposal = trip.preview({"type": "replan_trip", "target": "trip", "parameters": request.model_dump()})
    original = proposal["runtime_execution"]["planning_bundle"]
    trip_replanner.validate_planning_bundle(trip.plan, original)
    assert len(original["official_sources"]) == 3
    invalid = []
    for change in (
        {"official_scope": "unknown"},
        {"official_scope": None},
        {"official_sources": []},
        {"official_scope": "fixed-visits-v1", "official_sources": [original["official_sources"][1]]},
    ):
        bundle = {**original, **change}
        del bundle["content_hash"]
        bundle["content_hash"] = trip_replanner._hash(bundle)
        invalid.append(bundle)
        with pytest.raises(WorkspaceError, match="trip_planning_official_evidence_mismatch"):
            trip_replanner.validate_planning_bundle(trip.plan, bundle, restoring_accepted=True)
    _check_scope_in_client(proposal, invalid)


def test_fixed_visits_check_the_road_and_refuse_missing_destination_evidence(monkeypatch):
    import io
    import urllib.response

    from test_plan_rules_after_edits import Trip

    from itinerary_system.product_app import trip_replanner
    from itinerary_system.product_app.official_travel import OFFICIAL_URLS
    from itinerary_system.product_app.trip_planning import PersonalTripParameters

    calls = []
    unavailable = {"big_sur_park", "hearst_castle"}

    def read(request, timeout):
        key = next(k for k, url in OFFICIAL_URLS.items() if url == request.full_url)
        calls.append(key)
        if key in unavailable:
            raise TimeoutError()
        assert key == "highway_1"
        page = b"<p>Latest reported: SR 1</p><p>[IN THE CENTRAL CALIFORNIA AREA]</p><p>SR 1 is closed in Monterey.</p>"
        return urllib.response.addinfourl(io.BytesIO(page), {}, request.full_url, 200)

    monkeypatch.setattr("urllib.request.build_opener", lambda *_: SimpleNamespace(open=read))
    trip = Trip()

    def visit(stop):
        request = PersonalTripParameters(
            start_city="San Francisco",
            end_city="San Francisco",
            total_days=1,
            required_place_ids=[stop],
            visit_days={stop: 1},
            visit_minutes={},
            pace="active",
            verify_official=True,
        )
        return {"type": "replan_trip", "target": "trip", "parameters": request.model_dump()}

    parent = trip.plan
    proposal = trip.preview(visit("golden_gate_bridge"))
    assert calls == ["highway_1"] and proposal["state"] == "eligible"
    record = proposal["runtime_execution"]["planning_bundle"]
    assert record["official_scope"] == "fixed-visits-v1"
    assert record["enforced_avoid_big_sur"] and record["official_sources"][0]["big_sur_highway_closure"]
    assert {"pfeiffer_big_sur_state_park", "hearst_castle"} <= set(record["excluded_stop_ids"])
    invalid = []
    changed = [{**record["official_sources"][0], "excerpt": "different bulletin"}]
    for changes in ({"official_sources": []}, {"official_sources": changed}, {"excluded_stop_ids": []}):
        crossed = {**record, **changes}
        del crossed["content_hash"]
        crossed["content_hash"] = trip_replanner._hash(crossed)
        with pytest.raises(WorkspaceError, match="trip_planning_official_evidence_mismatch"):
            trip_replanner.validate_planning_bundle(parent, crossed)
        invalid.append(crossed)
    _check_scope_in_client(proposal, invalid)
    trip.accept()
    compiler = trip.compiler
    assert compiler._planning_baseline_bundle["content_hash"] == record["content_hash"]
    assert not {"pfeiffer_big_sur_state_park", "hearst_castle"} & compiler._candidates.keys()

    for place, source in (
        ("pfeiffer_big_sur_state_park", "big_sur_park"),
        ("hearst_castle", "hearst_castle"),
        ("uc_berkeley", "highway_1"),
    ):
        if source == "highway_1":
            unavailable.add(source)
        calls.clear()
        with pytest.raises(WorkspaceError, match="official_source_unavailable"):
            compiler.compile([visit(place)], accepted_plan_id=compiler.parent_plan_id)
        assert calls[-1] == source
    assert trip.plan["sequence"] == ["golden_gate_bridge"]


def _personal_trip(tmp_path, monkeypatch, length):
    import test_accepted_plan_rules as accepted

    from itinerary_system.product_app import trip_replanner
    from itinerary_system.product_app.trip_planning import PersonalTripParameters

    monkeypatch.setattr(trip_replanner, "read_official_sources", accepted._official)
    compiler = accepted._compiler(accepted._StraightRoads())
    compiler.planning_state_root = tmp_path
    pins = {"golden_gate_bridge": 1}
    if length == 3:
        pins.update(stearns_wharf=2, griffith_observatory=3)
    request = PersonalTripParameters(
        start_city="San Francisco",
        end_city="Los Angeles" if length == 3 else "San Francisco",
        total_days=length,
        required_place_ids=list(pins),
        visit_days=pins,
        visit_minutes={},
        verify_official=True,
        pace="active",
    )
    current, bundle = accepted._replan(compiler, request)
    return current, bundle, pins


@pytest.mark.parametrize("completed", [0, 1, 2])
def test_a_routing_pause_keeps_only_completed_routes_and_stops_probing(tmp_path, monkeypatch, completed):
    current, bundle, _ = _personal_trip(tmp_path, monkeypatch, 1)
    owner = replace(session(), accepted_plan_id=current.parent_plan_id)
    query = route_options.route_request("Compare routes with more stops")
    evaluate = indoor_options._evaluate
    checked = []
    paused = False

    def interrupted(compiler, params):
        nonlocal paused
        assert not paused, "Do not spend another request after a provider-wide pause"
        if len(checked) == completed:
            paused = True
            raise WorkspaceError("routing_minute_budget_exceeded", 429)
        result = evaluate(compiler, params)
        if result.state == "eligible":
            checked.append(route_options.route_signature(result.runtime_execution["planning_bundle"]))
        return result

    monkeypatch.setattr(indoor_options, "_evaluate", interrupted)
    zh = completed == 1
    note, event = route_options.suggest_routes(current, owner, TravelProfile(), query, zh)
    assert paused and ("等一分钟" if zh else "Wait a minute") in note
    assert len(set(checked)) == completed
    if completed:
        assert {card.signature for card in event.routes.alternatives} == set(checked)
        assert not event.routes.personalized
    else:
        assert event is None
    assert not owner.draft and owner.proposal is None and owner.accepted_plan_id == bundle["plan"]["plan_id"]


@pytest.mark.parametrize("length", [1, 3])
def test_every_whole_route_card_replays_with_the_real_evaluator(tmp_path, monkeypatch, length):
    from itinerary_system.product_app import trip_replanner

    current, bundle, pins = _personal_trip(tmp_path, monkeypatch, length)
    original = deepcopy(bundle["plan"])
    owner = replace(session(), accepted_plan_id=current.parent_plan_id)
    query = route_options.route_request("Compare routes with more stops").model_copy(
        update={"stay_quote": "keep my hotels"}
    )
    _, event = route_options.suggest_routes(current, owner, TravelProfile(), query, False)
    assert not owner.draft and owner.proposal is None and bundle["plan"] == original
    assert 2 <= len(event.routes.alternatives) <= 3
    if length == 1:
        assert any(len(card.added_ids) == 2 for card in event.routes.alternatives)
    for card in event.routes.alternatives:
        assert not card.changed_nights
        params = card.parameters
        assert params.overnight_ids == indoor_options._nights(bundle)
        assert params.visit_days.items() >= pins.items()
        proposal = indoor_options._evaluate(current, params)
        assert proposal.state == "eligible"
        child = proposal.runtime_execution["planning_bundle"]
        _, _, _, certificate = trip_replanner.validate_planning_bundle(current.parent_plan, child)
        assert certificate["comparison_eligibility"] == "eligible"
        assert all(
            certificate["metrics"][f"day_{day}_travel_minutes"] <= params.day_drive_limit
            for day in range(1, length + 1)
        )
        assert route_options.route_signature(child) == card.signature
        assert set(child["plan"]["sequence"]) == set(params.required_place_ids)
    owner.draft = [SimpleNamespace(type="set_stop_duration")]
    assert route_options.suggest_routes(current, owner, TravelProfile(), query, False)[1] is None


def test_numbered_chat_reply_uses_current_route_and_does_not_double_learn(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path)
    chat = repo.get_or_create(owner)
    profile = repo.travel_profile(owner.session_id, chat)
    for ambiguous in (
        "What about route 2?",
        "Don't choose route 2",
        "我不选第二个",
        "第二天",
        "2 hours",
        "第二个和第三个",
    ):
        assert route_options.route_pick(owner, profile, ambiguous) is None
    stale = replace(owner, accepted_plan_id="other")
    assert route_options.route_pick(stale, profile, "Route 2") is None
    assert route_options.route_pick(owner, profile, "我选第二个")[1].choice_index == 1
    _, event = route_options.route_pick(owner, profile, "I'll take route 2")
    assert event.choice_index == 1
    assert not owner.draft and owner.proposal is None
    reply = message(event, 2)
    repo.append_turn(chat.conversation_id, owner.session_id, reply)
    fresh = repo.get_or_create(owner)
    profile = repo.travel_profile(owner.session_id, fresh)
    assert profile.summary()["route_choices"] == {"picked": 1, "previewed": 0, "saved": 0}
    ranking = route_weights(profile.route_choices)
    assert ranking[0] > route_weights([])[0]
    # Only this checked offer can still be staged, never a rewritten operation.
    owner.draft = [action(0, offer)]
    owner.proposal = dict(state="eligible", child_plan_id="child", runtime_execution=dict(planning_bundle=bundles[0]))
    service = SimpleNamespace(read_conversation=lambda _: fresh)
    assert indoor_options.require_sourced_offer(service, owner, bundles[1]["parameters"])
    op = preview(repo, owner, offer, bundles, 1)
    profile = repo.travel_profile(owner.session_id, fresh)
    assert np.array_equal(route_weights(profile.route_choices), ranking)
    assert profile.summary()["route_choices"] == {"picked": 0, "previewed": 1, "saved": 0}
    decision = "decision_" + uuid4().hex
    repo.record_choice(owner, "save", op, decision=decision)
    saved = repo.travel_profile(owner.session_id, fresh)
    assert len(saved.route_choices) == 1 and saved.route_choices[0].decision == decision
    assert route_weights(saved.route_choices)[0] > ranking[0]


def test_one_off_pick_withdraws_preview_and_stays_out_of_followups(tmp_path):
    repo, owner, offer, bundles = setup(tmp_path)
    chat = repo.get_or_create(owner)
    profile = repo.travel_profile(owner.session_id, chat)
    preview(repo, owner, offer, bundles, 1)
    owner.draft = [action(1, offer)]
    _, event = route_options.route_pick(owner, profile, "这次我选第二个")
    assert event.temporary_choice
    repo.append_turn(chat.conversation_id, owner.session_id, message(event, 2))
    profile = repo.travel_profile(owner.session_id, repo.get_or_create(owner))
    assert not profile.route_choices and profile.routes[1].temporary
    assert route_options.route_pick(owner, profile, "Route 1")[1].temporary_choice
    preview(repo, owner, offer, bundles, 0)
    assert not repo.travel_profile(owner.session_id).route_choices


def test_unlocked_comparison_is_independent_of_the_previous_trip(tmp_path, monkeypatch):
    import test_accepted_plan_rules as accepted

    from itinerary_system.product_app import trip_forecast, trip_replanner
    from itinerary_system.product_app.trip_planning import POINT_LOBOS, PersonalTripParameters, validate_trip_parameters

    monkeypatch.setattr(trip_replanner, "read_official_sources", accepted._official)
    original = accepted._compiler(accepted._StraightRoads())
    original.planning_state_root = tmp_path
    stops = ["uc_berkeley", "yosemite_national_park", "stearns_wharf", "griffith_observatory"]
    brief = PersonalTripParameters(
        start_city="San Francisco",
        end_city="Los Angeles",
        total_days=4,
        pace="active",
        required_place_ids=stops,
        visit_days={k: day for day, k in enumerate(stops, 1)},
        visit_minutes={},
        verify_official=True,
    )
    # An earlier save kept the first hotel. A new brief has no such lock.
    added = [{"place_id": POINT_LOBOS, "day": 1}]
    previous, base = accepted._replan(original, brief)
    saved, _ = accepted._replan(previous, route_options._parameters(base, added, True))
    _, displayed = accepted._replan(saved, brief)
    assert not displayed["parameters"].get("overnight_ids")
    pool = route_options._pool(saved, displayed, TravelProfile(), POINT_LOBOS)
    assert pool[0]["place_id"] == POINT_LOBOS and pool[0]["day"] == 1

    def compare(compiler, keep):
        cards, _ = route_options._compare(compiler, displayed, pool, POINT_LOBOS, keep, one_only=True)
        return cards

    reference = compare(original, False)
    assert len(reference) == 2 and 0 < reference[1].drive - reference[0].drive < 45
    actual = compare(saved, False)
    assert [(c.drive, c.signature) for c in actual] == [(c.drive, c.signature) for c in reference]
    assert actual[0].changed_nights and not actual[1].changed_nights
    locked = compare(saved, True)
    assert len(locked) == 1 and locked[0].signature == actual[1].signature
    assert locked[0].parameters.overnight_ids == indoor_options._nights(displayed)
    # An ordinary timed edit or an older signed card still minimizes churn.
    ordinary = actual[0].parameters.model_dump(exclude={"route_objective"})
    params = validate_trip_parameters(ordinary)
    assert params.model_dump() == ordinary and not params.overnight_ids
    _, kept = accepted._replan(saved, params)
    assert route_options.route_signature(kept) == actual[1].signature
    for card in actual:
        raw = card.model_dump()
        assert raw["parameters"]["route_objective"] == "drive"
        assert RouteOption.model_validate(raw) == card
        params = validate_trip_parameters(raw["parameters"])
        proposal = indoor_options._evaluate(saved, params)
        assert proposal.state == "eligible"
        child = proposal.runtime_execution["planning_bundle"]
        assert route_options.route_signature(child) == card.signature
        trip_replanner.validate_planning_bundle(saved.parent_plan, child)
        rescheduled = trip_forecast._change(child, "2027-06-02")
        assert "route_objective" not in rescheduled
        assert rescheduled["overnight_ids"] == params.overnight_ids
        assert rescheduled["day_drive_limit"] == params.day_drive_limit

    # A newly displayed itinerary can exclude a place that belongs to
    # the saved trip. The same question should now produce checked options.
    owner = replace(session(), accepted_plan_id=saved.parent_plan_id)
    query = route_options.route_request("這趟也想去 Point Lobos，能不能想幾種不同的走法，放在一起讓我比較一下？")
    assert query and not query.temporary
    assert route_options.suggest_routes(saved, owner, TravelProfile(), query, True)[1] is None
    owner.draft = [SimpleNamespace(type="replan_trip", parameters=deepcopy(displayed["parameters"]))]
    owner.proposal = dict(
        state="eligible", child_plan_id=displayed["plan"]["plan_id"], runtime_execution={"planning_bundle": displayed}
    )
    before = deepcopy(owner.proposal)
    note, event = route_options.suggest_routes(saved, owner, TravelProfile(), query, True)
    assert "当前预览" in note and event.routes.plan_id == displayed["plan"]["plan_id"]
    assert event.routes.parent_id == saved.parent_plan_id != event.routes.plan_id
    assert len(event.routes.alternatives) >= 2 and all(
        POINT_LOBOS in card.added_ids for card in event.routes.alternatives
    )
    assert owner.proposal == before and len(owner.draft) == 1
    owner.draft[0].parameters["total_days"] += 1
    assert route_options.suggest_routes(saved, owner, TravelProfile(), query, True)[1] is None
