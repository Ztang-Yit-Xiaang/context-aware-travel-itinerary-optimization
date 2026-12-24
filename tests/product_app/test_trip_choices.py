"""Behavior-only controls. All accounts start with no ratings or stated tastes."""

import asyncio
from dataclasses import replace
from datetime import date
from itertools import pairwise
from types import SimpleNamespace
from uuid import uuid4

import numpy as np
import pytest
from pydantic import ValidationError
from test_conversations import session, turn
from test_trip_forecast import _indoor_context

from itinerary_system.product_app import indoor_options as indoor
from itinerary_system.product_app.choice_learning import HISTORY_LIMIT, ChoiceModel, TripChoice
from itinerary_system.product_app.conversations import ConversationRepository
from itinerary_system.product_app.copilot_answers import OptionReply
from itinerary_system.product_app.models import CopilotInterpretationV1
from itinerary_system.product_app.travel_preferences import IndoorOption, IndoorOptions, PreferenceEvent, TravelProfile
from itinerary_system.product_app.trip_brief import SKIP_HISTORY, plan_from_text
from itinerary_system.product_app.trip_planning import DayFitParameters, IndoorTripParameters, PersonalTripParameters

CAMPUS = "uc_berkeley"
ART = "ucb_berkeley_art_museum_and_pacific_film_archive"
SCIENCE = "ucb_lawrence_hall_of_science"
MOXI = "interest_poi_681c39995fa57dba"
SBMA = "interest_poi_628faa9a926ed7e1"


def offer():
    rows = []
    for key, name, theme in [
        (ART, "Berkeley Art Museum", "art"),
        (CAMPUS, "UC Berkeley", "culture"),
        (SCIENCE, "Lawrence Hall of Science", "science"),
    ]:
        params = dict(
            start_city="San Francisco",
            end_city="Los Angeles",
            total_days=2,
            required_place_ids=[key, "griffith_observatory"],
            visit_days={key: 1, "griffith_observatory": 2},
            visit_minutes={key: 60, "griffith_observatory": 45},
            max_daily_drive_minutes=300,
            verify_official=True,
            day_drive_limit=None,
            day_time_limit=240,
            every_day=False,
            overnight_ids=["monterey"],
        )
        p = DayFitParameters(timed_id=key, **params) if key == CAMPUS else IndoorTripParameters(indoor_id=key, **params)
        rows.append(
            IndoorOption(
                parameters=p,
                name=name,
                theme=theme,
                fit=False,
                drive=70,
                active=131,
                chance=0.0,
                issues=[],
                days=["Visit · Stay", "Finish"],
            )
        )
    return IndoorOptions(
        parent_id="plan-original",
        plan_id="plan-original",
        original="Bridge",
        checked_at=None,
        flexible=True,
        alternatives=rows,
    )


def action(index, options):
    return SimpleNamespace(
        type="replan_trip",
        parameters=options.alternatives[index].parameters.model_dump(),
        operation_id="operation_" + uuid4().hex,
    )


def message(event, second=1):
    when = f"2026-08-05T12:00:{second:02d}+00:00"
    return replace(
        turn(),
        interpretation=CopilotInterpretationV1(state="answered", assistant_message="Here are the options."),
        assistant_message="Here are the options.",
        preference_event=event.model_dump(),
        created_at=when,
        completed_at=when,
    )


def scored(profile, ids=(ART, CAMPUS, SCIENCE), manual=False):
    points = [
        dict(place_id=key, name=key, place_categories=["culture"] if key == CAMPUS else ["museum"], choice_context=True)
        for key in ids
    ]
    profile.personalize(points, np.full((len(ids), 1), 0.5), manual_category=manual)
    return [p["rank_score"] for p in points]


def setup_offer(root, account=True):
    repo = ConversationRepository(root, account_preferences=account)
    owner = session()
    chat = repo.get_or_create(owner)
    options = offer()
    answer = message(PreferenceEvent(indoor=options))
    repo.append_turn(chat.conversation_id, owner.session_id, answer)
    return repo, owner, options, answer


def first_trip(
    profile, text="3 days, San Francisco to Los Angeles\nDay 1 Golden Gate Bridge\nDay 3 Griffith Observatory"
):
    result, event = asyncio.run(plan_from_text(SimpleNamespace(provider_name="deterministic"), profile, text))
    assert result.state == "proposal_ready" and event is None
    return result.intents[0].parameters


def test_first_plan_uses_the_strength_of_a_choice_and_undo_without_learning_from_its_own_picks(tmp_path):
    repo, owner, options, _ = setup_offer(tmp_path)
    op = action(2, options)

    def load():
        return ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)

    baseline = first_trip(load())
    assert "preference_minutes" not in baseline
    weights = []
    decision = "decision_" + "d" * 32
    for via in ("preview", "map", "save"):
        repo.record_choice(owner, via, op, **({"decision": decision} if via == "save" else {}))
        result = first_trip(load())
        learned = result.pop("preference_minutes")
        assert result == baseline
        assert ART not in learned and SBMA not in learned
        assert SCIENCE in learned and "griffith_observatory" not in learned
        weights.append(learned[MOXI])
    assert 0 < weights[0] < weights[1] < weights[2] < 55
    assert not (load().ratings or load().signals or load().interests)
    assert (
        first_trip(
            load(),
            SKIP_HISTORY + "3 days, San Francisco to Los Angeles\nDay 1 Golden Gate Bridge\nDay 3 Griffith Observatory",
        )
        == baseline
    )
    assert first_trip(load())["preference_minutes"] == learned
    assert "preference_minutes" not in first_trip(
        load(), "2 days\nDay 1 Golden Gate Bridge\nDay 2 Griffith Observatory"
    )
    corrected = first_trip(replace(load(), interests={"science museums": -1})).get("preference_minutes", {})
    assert MOXI not in corrected and SCIENCE not in corrected
    assert all(value < 0 for value in corrected.values())
    before = "decision_" + "a" * 32
    repo.record_choice(
        owner,
        "rollback",
        history=[
            dict(decision_id=before, decision_type="accept_repair"),
            dict(decision_id=decision, decision_type="accept_repair"),
            dict(decision_id="decision_" + "e" * 32, decision_type="rollback_to_eligible_plan", proposal_id=before),
        ],
    )
    assert first_trip(load()) == baseline


def test_open_day_weights_are_bounded_and_stay_out_of_pinned_repairs():
    from itinerary_system.product_app.trip_forecast import _change

    p = first_trip(TravelProfile(interests={"art museums": 1}))
    assert p["preference_minutes"][SBMA] > 0 and MOXI not in p["preference_minutes"]
    for key, value in [(SBMA, 56), (ART, -20), (SCIENCE, True), ("invented", 5), ("golden_gate_bridge", 2)]:
        with pytest.raises(ValidationError):
            PersonalTripParameters.model_validate({**p, "preference_minutes": {key: value}})
    days = {**p["visit_days"], SBMA: 2}
    plan = dict(
        sequence=list(days),
        day_assignments=days,
        selected_stops=[dict(poi_id=k, visit_duration_minutes=60) for k in days],
    )
    repair = _change(dict(plan=plan, parameters=p), "2026-12-22")
    assert repair["visit_days"] == days and "preference_minutes" not in repair


def test_suggested_venues_obey_closed_days_and_driving_caps():
    from itinerary_system.product_app.trip_solver import solve_trip

    p = PersonalTripParameters.model_validate(
        {
            **first_trip(TravelProfile(interests={"art museums": 1}), "2 days\nDay 1 Golden Gate Bridge"),
            "departure_date": "2026-12-20",
        }
    )
    assert p.closed_suggestion_days()[SBMA] == {2}

    def solve(closed, cap):
        def cell(a, b):
            seconds = 1200 if SBMA in {a, b} else 600
            return SimpleNamespace(require_publication_eligible=lambda: None, require_duration_s=lambda: seconds)

        result = solve_trip(
            stops={"pin": {}, "neutral": {"preference_penalty_minutes": 45}, SBMA: {}},
            hotels={"hotel"},
            matrix=SimpleNamespace(cell=cell),
            required={"pin"},
            start="sf",
            end="la",
            days=2,
            visit_days={"pin": 1},
            closed_days=closed,
            max_drive=cap,
            map_replan=True,
        )
        return [day["stop_ids"] for day in result["days"]]

    assert solve({}, 60) == [["pin"], [SBMA]]
    assert solve(p.closed_suggestion_days(), 60) == [["pin"], ["neutral"]]
    assert solve({}, 30) == [["pin"], ["neutral"]]


@pytest.mark.parametrize("index", [0, 1])
def test_timed_preview_opens_on_the_checked_day_in_one_revision(tmp_path, index):
    from itinerary_system.product_app.workspace import WorkspaceError, WorkspaceStore

    store = WorkspaceStore(tmp_path)
    active, token = store.create_session("run", "parent", 1)
    params = offer().alternatives[index].parameters
    target = params.focus_id
    record = params.model_dump()
    record["visit_days"] = {"griffith_observatory": 1, target: 2}
    store.add_operation(
        active,
        dict(type="replan_trip", parameters=record, target="trip", source="map", expected_revision=active.revision),
        valid_stop_ids={"a"},
        day_count=2,
    )
    revision = active.revision
    focus = {"stop_id": target, "day": 1}
    preview = {
        "state": "eligible",
        "child_plan_id": "child",
        "geography_plan": {
            "plan_id": "child",
            "stops": {
                "features": [{"properties": {"stop_id": "griffith_observatory", "day": 1}}, {"properties": focus}]
            },
        },
    }
    with pytest.raises(WorkspaceError, match="trip_planning_request_requirements_mismatch"):
        store.set_proposal(active, preview, revision)
    unchanged = WorkspaceStore(tmp_path).authenticate(active.session_id, token)
    assert unchanged.revision == revision and unchanged.proposal is None
    focus["day"] = 2
    store.set_proposal(active, preview, revision)
    restored = WorkspaceStore(tmp_path).authenticate(active.session_id, token)
    assert restored.revision == revision + 1
    assert (restored.selected_day, restored.selected_stop_id, restored.accepted_plan_id) == (2, target, "parent")


def test_same_menu_preview_tap_save_restart_undo_and_redo(tmp_path):
    repo, owner, options, answer = setup_offer(tmp_path)

    def load():
        return repo.travel_profile(owner.session_id)

    op = action(2, options)
    assert scored(load()) == [0.5] * 3
    repo.record_choice(owner, "map", op)
    forged = action(2, options)
    forged.parameters["day_time_limit"] = 241
    repo.record_choice(owner, "preview", forged)
    assert not load().choices
    repo.record_choice(owner, "preview", op)
    preview = scored(load())
    assert preview[2] > 0.5
    repo.record_choice(owner, "preview", op)
    repo.record_choice(owner, "map", forged)
    assert scored(load()) == preview
    repo.record_choice(owner, "map", op)
    picked = scored(load())
    assert picked[2] > preview[2]
    # A new chat drops offer context but saving an already checked operation
    # still promotes exactly the same observation.
    owner.conversation_id = None
    assert not repo.get_or_create(owner).turns
    saved = "decision_" + "a" * 32
    repo.record_choice(owner, "save", op, decision=saved)
    repo.record_choice(owner, "save", op, decision=saved)
    repo = ConversationRepository(tmp_path, account_preferences=True)
    profile = repo.travel_profile(session().session_id)
    assert scored(profile)[2] > picked[2]
    assert len(profile.choices) == 1
    assert profile.summary()["trip_choices"] == dict(counts=dict(preview=0, map=0, chat=0, save=1), themes=["science"])
    assert profile.summary()["feedback_count"] == 0
    assert not (profile.signals or profile.chat_scores or profile.interests or profile.comparison)
    assert scored(profile, (MOXI, SBMA))[0] > 0.5 > scored(profile, (MOXI, SBMA))[1]
    assert scored(profile, manual=True) == [0.5] * 3
    text = (tmp_path / "preferences" / "account.json").read_text()
    assert not any(
        term in text
        for term in [
            SCIENCE,
            ART,
            "Lawrence",
            "Bridge",
            "monterey",
            "session_id",
            "user_message",
            "coordinates",
            "plan_id",
        ]
    )
    assert (
        not ConversationRepository(tmp_path / "other", account_preferences=True)
        .travel_profile(owner.session_id)
        .choices
    )
    first = dict(decision_id="decision_" + "b" * 32, decision_type="accept_repair")
    entry = dict(decision_id=saved, decision_type="accept_repair")
    undo = dict(
        decision_id="decision_" + "c" * 32, decision_type="rollback_to_eligible_plan", proposal_id=first["decision_id"]
    )
    history = [first, entry, undo]
    repo.record_choice(owner, "rollback", history=history)
    assert scored(load()) == [0.5] * 3 and not load().summary()["trip_choices"]
    history.append(dict(undo, decision_id="decision_" + "d" * 32, proposal_id=saved))
    repo.record_choice(owner, "rollback", history=history)
    assert scored(load()) == scored(profile)
    history.append(dict(undo, decision_id="decision_" + "e" * 32, proposal_id=undo["decision_id"]))
    repo.record_choice(owner, "rollback", history=history)
    assert scored(load()) == [0.5] * 3


def test_browsing_all_options_is_neutral_then_only_final_save_matters(tmp_path):
    repo, owner, options, _ = setup_offer(tmp_path, False)

    def load():
        return repo.travel_profile(owner.session_id)

    operations = [action(i, options) for i in [1, 2, 1, 0]]
    for op in operations:
        repo.record_choice(owner, "preview", op)
    assert scored(load()) == [0.5] * 3
    assert not load().summary()["trip_choices"]
    repo.record_choice(owner, "save", operations[0], decision="decision_" + "c" * 32)
    assert scored(load()) == [0.5] * 3
    repo.record_choice(owner, "save", operations[-1], decision="decision_" + "a" * 32)
    assert scored(load())[0] > 0.5 > scored(load())[2]
    assert not repo.travel_profile(session().session_id).choices


def test_discard_invalidates_a_preview_and_reset_cannot_resurrect_it(tmp_path):
    repo, owner, options, answer = setup_offer(tmp_path)
    op = action(1, options)
    repo.record_choice(owner, "preview", op)
    repo.record_choice(owner, "discard", op)
    assert not repo.travel_profile(owner.session_id).choices
    ref = PreferenceEvent(comparison_ref=answer.turn_id, choice_index=2)
    third = message(ref, 2)
    chat = repo.append_turn(owner.conversation_id, owner.session_id, third)
    repo.append_turn(owner.conversation_id, owner.session_id, third)
    repo.record_choice(owner, "preview", action(2, options))
    assert len(repo.travel_profile(owner.session_id, chat).choices) == 1
    assert repo.travel_profile(owner.session_id).choices[0].via == "chat"
    repo.append_turn(owner.conversation_id, owner.session_id, message(PreferenceEvent(reset=True), 3))
    repo.record_choice(owner, "preview", op)
    assert not repo.travel_profile(owner.session_id, chat).choices
    assert not repo.travel_profile(owner.session_id, chat).comparison


@pytest.mark.parametrize(
    "text,index",
    [
        ("就选第三个吧。", 2),
        ("就去科学馆吧", 2),
        ("Let's go with Lawrence", 2),
        ("Let's go to the museum", None),
        ("Let's take the Berkeley one", None),
        ("Let's go with option 3.", 2),
        ("最后一个，就选第三个吧。", 2),
        ("就最後那一個", 2),
        ("Let's do the last one.", 2),
        ("The final option please.", 2),
        ("3", 2),
        ("I'll take 3.", 2),
        ("I'll take 3 hours", None),
        ("选3吧", 2),
        ("最后一个小时", None),
        ("I wouldn’t take the last one.", None),
        ("I'd take the middle one.", None),
        ("Let's stay for the last day", None),
        ("我还有最后一天", None),
        ("I can't choose between the first and last one", None),
        ("选一个吧", None),
        ("就选2个小时的", None),
        ("Let's take the shortest drive", None),
        ("Lawrence Hall of Science it is.", 2),
        ("第三个比第一个多开多久？", None),
        ("Don't choose the third.", None),
        ("Maybe the third", None),
        ("我不选第三个", None),
        ("如果还下雨就选第三个", None),
        ("我选第二个", None),
        ("Day 3 has more driving", None),
        ("第三天要早点出发", None),
        ("第三站等我", None),
        ("third day please", None),
        ("三个小时够了", None),
        ("就方案3", 2),
        ("我还是选第三个吧", 2),
        ("I would choose the third option", 2),
        ("我有3个小时", None),
        ("Can you compare the third?", None),
    ],
)
def test_choice_grounded_against_the_displayed_answer_even_if_the_reader_is_wrong(text, index):
    answer = message(PreferenceEvent(indoor=offer()))
    profile = TravelProfile.replay([answer])
    pick = OptionReply(number=3, intent="choose", quote=text)
    reading = SimpleNamespace(option_reply=pick, answer="We can compare.")
    _, event = indoor.comparison_reply(profile, reading, text)
    assert event.choice_index == index
    assert not profile.choices
    assert not TravelProfile.replay([message(event, 2)]).choices
    assert not TravelProfile.replay(
        [answer, message(event.model_copy(update={"comparison_ref": "copilot_turn_" + "e" * 32}), 2)]
    ).choices
    assert bool(TravelProfile.replay([answer, message(event, 2)]).choices) == (index is not None)


def test_references_follow_visible_card_count_and_rounded_times():
    options = offer()
    cards = options.alternatives
    assert indoor._referenced_card(cards, "中间那个") == 1
    assert indoor._referenced_card(cards, "随便选一个吧") is None
    assert indoor._referenced_card(cards, "the middle one") == 1
    assert indoor._referenced_card(cards[:2], "the middle one") is None
    assert indoor._referenced_card(cards[:2], "the last one") == 1
    assert indoor._referenced_card(cards[:2], "选后者") == 1
    assert indoor._referenced_card(cards, "选后者") is None
    assert indoor._referenced_card(cards, "最短车程的是哪个") is None
    assert indoor._referenced_card(cards, "选车程最短的那个") is None
    cards[1] = cards[1].model_copy(update={"drive": 68})
    assert indoor._referenced_card(cards, "选车程最短的那个") == 1
    assert indoor._referenced_card(cards, "the one with the least driving") == 1
    assert indoor._referenced_card(cards, "the last one with the shortest drive") is None
    profile = TravelProfile.replay([message(PreferenceEvent(indoor=options))])
    for quote in ("the middle one", "the shortest drive"):
        reading = SimpleNamespace(option_reply=OptionReply(number=None, intent="choose", quote=quote), answer="")
        note, event = indoor.comparison_reply(profile, reading, quote)
        assert event.choice_index == 1 and "UC Berkeley" in note
        reading.option_reply = reading.option_reply.model_copy(update={"number": 3})
        note, event = indoor.comparison_reply(profile, reading, quote)
        assert event.choice_index is None and "unchanged" in note


@pytest.mark.parametrize("final", [1, 2])
def test_shortest_drive_learns_time_only_and_save_inherits_the_reason_only_for_that_route(tmp_path, final):
    repo = ConversationRepository(tmp_path, account_preferences=True)
    owner = session()
    chat = repo.get_or_create(owner)
    options = offer()
    options.alternatives[1] = options.alternatives[1].model_copy(update={"drive": 56})
    answer = message(PreferenceEvent(indoor=options))
    repo.append_turn(chat.conversation_id, owner.session_id, answer)
    text = "就选车程最短的那个吧"
    reply = SimpleNamespace(option_reply=OptionReply(number=2, quote=text, intent="choose"))
    _, event = indoor.comparison_reply(TravelProfile.replay([answer]), reply, text)
    assert event.by_drive and event.choice_index == 1
    repo.append_turn(chat.conversation_id, owner.session_id, replace(message(event, 2), user_message=text))

    def reload():
        return ConversationRepository(tmp_path, account_preferences=True).travel_profile(owner.session_id)

    profile = reload()
    prior = TravelProfile().drive_penalty()
    chat_weight = profile.drive_penalty()
    assert prior < chat_weight < TravelProfile(signals={"short_drives": 1}).drive_penalty()
    assert scored(profile) == [0.5] * 3
    assert profile.choice_summary()["less_driving"] and not profile.choice_summary()["themes"]
    profile.signals["short_drives"] = -1
    assert profile.drive_penalty() == prior and "less_driving" not in profile.choice_summary()

    op = action(final, options)
    repo.record_choice(owner, "preview", op)
    saved = "decision_" + "a" * 32
    repo.record_choice(owner, "save", op, decision=saved)
    profile = reload()
    if final == 1:
        assert profile.drive_penalty() > chat_weight
        assert scored(profile) == [0.5] * 3 and not profile.choice_summary()["themes"]
    else:
        assert profile.drive_penalty() == prior and scored(profile)[2] > 0.5
    repo.record_choice(
        owner,
        "rollback",
        history=[
            dict(decision_id=saved, decision_type="accept_repair"),
            dict(decision_id="decision_" + "b" * 32, decision_type="keep_original"),
        ],
    )
    assert reload().drive_penalty() == prior and scored(reload()) == [0.5] * 3


def test_practical_followup_keeps_current_cards_without_giving_credit(monkeypatch):
    from itinerary_system.product_app import service_copilot
    from itinerary_system.product_app.copilot_answers import TravelTurn

    owner = session()
    first = message(PreferenceEvent(indoor=offer()))
    selected = message(PreferenceEvent(comparison_ref=first.turn_id, choice_index=1), 2)
    profile = TravelProfile.replay([first, selected])
    context = SimpleNamespace(accepted_plan_id=owner.accepted_plan_id, allowed_days=[1], allowed_stop_ids=[])
    service = SimpleNamespace(copilot=None, _copilot_trip_facts=lambda *args: {})

    async def read(adapter, context, history, text, facts, profile):
        assert bool(facts.get("current_options")) == (owner.accepted_plan_id == "plan-original")
        if facts.get("current_options"):
            assert [c["number"] for c in facts["current_options"] if c["selected_in_comparison"]] == [2]
        return TravelTurn.model_construct(
            action="discuss", answer="Park and walk.", day_ids=[1], stop_ids=[], tastes=[]
        )

    monkeypatch.setattr(service_copilot, "read_travel_turn", read)

    def followup():
        return asyncio.run(
            service_copilot.CopilotServiceMixin._travel_dialogue(
                service, owner, {}, context, (), profile, "这个是要先停车再走吗？"
            )
        )

    scores = scored(profile)
    for second in (3, 4):
        reply, event = followup()
        assert reply.assistant_message == "Park and walk."
        assert event.comparison_ref == first.turn_id and event.choice_index is None
        assert not profile.observe(message(event, second))
        assert len(indoor.current_options(owner, profile)) == 3 and scored(profile) == scores
    owner.accepted_plan_id = "other"
    assert followup()[1] is None


def test_only_current_comparison_is_referable():
    options = offer()
    answer = message(PreferenceEvent(indoor=options))
    profile = TravelProfile.replay([answer])
    current = session()
    cards = indoor.current_options(current, profile)
    assert cards[2]["number"] == 3 and cards[2]["visit_minutes"] == 60
    current.accepted_plan_id = "different"
    assert not indoor.current_options(current, profile)
    current.accepted_plan_id = options.parent_id
    current.draft = [action(2, options)]
    current.proposal = {"state": "ineligible"}
    assert not indoor.current_options(current, profile)
    current.proposal = {"state": "eligible", "child_plan_id": "child"}
    assert indoor.current_options(current, profile) == cards
    current.draft[0].parameters["day_time_limit"] = 80
    assert not indoor.current_options(current, profile)


def test_sparse_history_is_bounded_and_contrary_choices_can_reverse_order():
    options = offer()
    profile = TravelProfile()
    for i in range(HISTORY_LIMIT + 1):
        profile.observe(message(PreferenceEvent(indoor=options)))
        profile.record_pick(2 if i == 0 else 0)
        scores = scored(profile)
        if i == 0:
            assert scores[2] > scores[0]
    assert len(profile.choices) == HISTORY_LIMIT
    assert scores[0] > scores[2]
    assert ChoiceModel(profile.choices).summary()["themes"] == ["art"]
    assert scored(profile, ("unrelated",)) == [0.5]
    row = profile.choices[0].model_dump()
    with pytest.raises(ValidationError):
        TripChoice.model_validate(dict(row, pick=8))
    only = options.model_copy(update={"alternatives": options.alternatives[:1]})
    assert TripChoice.from_offer(profile.version, only) is None


@pytest.mark.parametrize(
    ("text", "quoted"),
    [
        (
            "Keep my hotels and allow 7 hours total including driving, visits and breaks.",
            "Keep my hotels and allow 7 hours total including driving, visits and breaks.",
        ),
        ("Keep my hotels. The 7 hours include driving, visits and breaks.", "visits and breaks"),
        ("酒店不变，七小时包括开车、游览和休息。", "酒店不变，七小时包括开车、游览和休息。"),
    ],
)
def test_time_components_do_not_lock_the_very_visit_being_compared(text, quoted):
    req = _indoor_context()[2].model_copy(
        update=dict(
            mode="flexible",
            target_quote="Day 3",
            replace_id="museum",
            keep_hotels=True,
            total_minutes=420,
            keep_visits_quote=quoted,
        )
    )
    grounded = req.grounded("Compare alternatives to the museum on Day 3. " + text, ())
    assert grounded.keep_visits_quote is None
    assert grounded.keep_hotels and grounded.replace_id == "museum" and grounded.total_minutes == 420
    both = "Keep every visit and the hotel. Allow 7 hours including driving, visits and breaks."
    locked = req.model_copy(update={"keep_visits_quote": both}).grounded(both, ())
    assert locked.keep_visits_quote == both and not locked.replace_id


def test_a_hotel_lock_is_not_a_lock_on_every_visit():
    req = _indoor_context()[2]
    for clause in ["住宿都不要改", "Keep the same hotel", "旅館不能換"]:
        grounded = req.model_copy(update={"keep_visits_quote": clause}).grounded(clause, ())
        assert not grounded.keep_visits_quote and grounded.keep_hotels
    text = "Keep all visits and the hotel"
    assert req.model_copy(update={"keep_visits_quote": text}).grounded(text, ()).keep_visits_quote == text


def test_a_learned_favorite_still_needs_safe_weather_road_and_time_checks(monkeypatch):
    compiler, owner, request, forecast = _indoor_context()
    profile = TravelProfile()
    for _ in range(4):
        profile.observe(message(PreferenceEvent(indoor=offer())))
        profile.record_pick(2)
    storm = False

    def readings(pool, stamp):
        for point in pool:
            point["weather"] = dict(chance=5, issues=["Thunderstorms"] if storm and point["place_id"] == MOXI else [])

    monkeypatch.setattr(indoor, "_readings", readings)

    def ranked():
        pool, _ = indoor._ranked(
            compiler.repository_root,
            compiler._planning_baseline_bundle,
            "griffith_observatory",
            date(2027, 1, 3),
            profile,
            request,
        )
        return {item["place_id"]: item for item in pool}

    assert ranked()[MOXI]["choice_fit"]
    storm = True
    assert MOXI not in ranked()
    storm = False
    profile.interests["science museum"] = -1
    assert MOXI not in ranked()
    profile.interests.clear()
    tested = []

    def reject(_, params):
        tested.append(params.focus_id)
        assert params.overnight_ids == ["monterey"]
        assert params.day_time_limit == 300 and params.day_drive_limit == 240
        return SimpleNamespace(state="ineligible")

    monkeypatch.setattr(indoor, "_evaluate", reject)
    msg, event = indoor.indoor_choices(compiler, owner, profile, request, forecast, None, False)
    assert MOXI in tested and event is None and "No checked route" in msg


def test_clearing_another_preview_keeps_a_distinct_chat_selection(tmp_path):
    repo, owner, options, answer = setup_offer(tmp_path)
    pick = message(PreferenceEvent(comparison_ref=answer.turn_id, choice_index=2), 2)
    repo.append_turn(owner.conversation_id, owner.session_id, pick)
    op = action(1, options)
    repo.record_choice(owner, "preview", op)
    repo.record_choice(owner, "discard", op)
    state = repo.travel_profile(owner.session_id)
    assert scored(state)[2] > 0.5
    assert state.choices[0].via == "chat" and not state.choices[0].opened
    op = action(2, options)
    repo.record_choice(owner, "preview", op)
    repo.record_choice(owner, "discard", op)
    assert not repo.travel_profile(owner.session_id).choices


def test_same_options_opposite_weather_choices_transfer_only_on_the_right_day():
    profile = TravelProfile()
    trip = "3 days, San Francisco to Los Angeles\nDay 1 Golden Gate Bridge\nDay 3 Griffith Observatory"
    rain = trip + "\nAssume rain on Day 2."
    sun = trip + "\nAssume sunshine on Day 2."
    baseline = first_trip(profile, trip)
    assert first_trip(profile, rain) == first_trip(profile, sun) == baseline
    for case, pick in [("rain", 0), ("sun", 1), ("rain", 0)]:
        options = offer()
        options.weather = case
        profile.observe(message(PreferenceEvent(indoor=options)))
        assert profile.record_pick(pick)
        if len(profile.choices) == 1:
            rainy = first_trip(profile, rain)
            assert first_trip(profile, sun) == baseline
        if case == "sun":
            sunny = first_trip(profile, sun)
            assert first_trip(profile, rain) == rainy
    assert first_trip(profile, sun) == sunny
    assert SBMA not in sunny["day_preference_minutes"]["2"]
    weights = first_trip(profile, rain)
    assert set(weights["day_preference_minutes"]) == {"2"}
    assert weights["day_preference_minutes"]["2"][SBMA] > rainy["day_preference_minutes"]["2"][SBMA] > 0
    assert PersonalTripParameters.model_validate(weights).closed_suggestion_days()[SBMA] == {1, 3}
    assert first_trip(profile, trip) == first_trip(profile, SKIP_HISTORY + rain) == baseline
    assert first_trip(profile, trip + "\nAssume no rain on Day 2.") == baseline
    assert not (profile.interests or profile.ratings or profile.signals or profile.chat_scores)
    for invalid in ({"4": {ART: 5}}, {"2": {ART: -4}}, {"2": {ART: 56}}, {"2": {"golden_gate_bridge": 5}}):
        with pytest.raises(ValidationError):
            PersonalTripParameters.model_validate({**weights, "day_preference_minutes": invalid})


def test_weather_assumptions_are_bound_to_the_whole_user_clause():
    from itinerary_system.product_app.trip_brief import _assumptions

    brief = SimpleNamespace(days=3, scenarios=[SimpleNamespace(day=None, quote="rain")])
    assert _assumptions(brief, "Assume rain on Day 2.") == {2: "rain"}
    assert _assumptions(brief, "Assume it isn't going to rain on Day 2.") == {}
    assert _assumptions(brief, "It was sunny yesterday.") == {}
    assert _assumptions(brief, "第二天下雨。第三天晴天。") == {2: "rain", 3: "sun"}
    brief.scenarios = [SimpleNamespace(day=1, quote="Day 1 rain"), SimpleNamespace(day=2, quote="Day 2 sunshine")]
    assert _assumptions(brief, "Day 1 rain, Day 2 sunshine.") == {1: "rain", 2: "sun"}
    assert _assumptions(brief, "Day 1 rain or sunshine.") == {}


def test_scoped_choices_do_not_age_general_history_or_learn_from_a_forced_setting():
    profile = TravelProfile()
    profile.observe(message(PreferenceEvent(indoor=offer())))
    profile.record_pick(2)
    general = first_trip(profile)
    options = offer()
    options.weather = "rain"
    options.alternatives.pop(1)
    profile.observe(message(PreferenceEvent(indoor=options)))
    profile.record_pick(0)
    assert first_trip(profile) == general
    assert ChoiceModel(profile.choices, "rain").theta[-2] == 0
    assert not ChoiceModel(profile.choices, "sun").samples


@pytest.mark.parametrize(
    "scope", ["Just for today", "For this trip", "My parents are coming", "这次", "假如不下雨", "rain or sunshine"]
)
def test_one_off_comparison_is_still_usable_but_earns_no_credit(scope):
    request = _indoor_context()[2].grounded(scope, ())
    assert request.temporary
    options = offer()
    options.temporary = request.temporary
    profile = TravelProfile()
    profile.observe(message(PreferenceEvent(indoor=options)))
    assert profile.comparison
    assert not profile.record_pick(1)
    assert not profile.record_preview(options.parent_id, action(1, options))
    assert not profile.choices


def test_temporary_comparison_can_be_declared_before_a_pick_and_replayed():
    profile = TravelProfile()
    options = offer()
    origin = message(PreferenceEvent(indoor=options))
    profile.observe(origin)
    assert profile.record_preview(options.parent_id, action(0, options))
    text = "Just for this trip. How much time is left?"
    reading = SimpleNamespace(option_reply=OptionReply(intent="discuss", quote=text, number=None), answer="Two hours.")
    _, event = indoor.comparison_reply(profile, reading, text)
    assert event.choice_index is None and event.temporary_choice
    followup = message(event, 2)
    profile.observe(followup)
    assert not profile.choices
    replay = TravelProfile.replay([origin, followup])
    assert not replay.record_preview(options.parent_id, action(0, options))
    with pytest.raises(ValidationError):
        PreferenceEvent(temporary_choice=True)


def test_picking_by_number_cannot_replan_day_one_or_learn_a_late_exception(monkeypatch):
    from itinerary_system.product_app import service_copilot

    owner = session()
    options = offer()
    options.weather = "sun"
    profile = TravelProfile.replay([message(PreferenceEvent(indoor=options))])
    context = SimpleNamespace(accepted_plan_id=owner.accepted_plan_id, allowed_days=[1], allowed_stop_ids=[])
    service = SimpleNamespace(copilot=None, _copilot_trip_facts=lambda *args: {})
    monkeypatch.setattr(service_copilot, "read_travel_turn", lambda *a: pytest.fail("unnecessary reinterpretation"))

    def respond(text, second):
        reply, event = asyncio.run(
            service_copilot.CopilotServiceMixin._travel_dialogue(service, owner, {}, context, (), profile, text)
        )
        profile.observe(message(event, second))
        return reply.assistant_message

    assert "Art Museum" in respond("I’ll take option 1.", 2)
    assert profile.choices[0].weather == "sun" and profile.choices[0].pick == 0
    assert profile.record_preview(options.parent_id, action(2, options))
    assert "Science" in respond("这次我选第三个。", 3)
    assert indoor.current_options(owner, profile)[2]["selected_in_comparison"]
    assert not profile.choices
    assert not profile.record_preview(options.parent_id, action(2, options))
    for text in ("Not option 1", "Option 2?", "Option 1 but only 4 hours", "第1天", "选1还是2"):
        assert not indoor.numbered_pick(text)


def test_choice_dose_response_on_unseen_places_and_control():
    options = offer()
    scores = []
    profile = TravelProfile()
    for i in range(4):
        profile.observe(message(PreferenceEvent(indoor=options)))
        if i:
            profile.record_pick(2)
        scores.append(scored(profile, (MOXI, SBMA)))
        assert not profile.signals and not profile.ratings and not profile.interests
        assert scored(TravelProfile(), (MOXI, SBMA)) == [0.5] * 2
    assert scores[0] == [0.5] * 2
    assert all(a[0] < b[0] and a[1] > b[1] for a, b in pairwise(scores))
    profile.interests = {"science": -1}
    assert not profile.summary()["trip_choices"]["themes"]
    point = dict(place_id=MOXI, name="Science museum", place_categories=["museum", "science"])
    profile.personalize([point], np.full((1, 1), 0.5))
    assert point["rank_score"] < 0.5 and not point.get("choice_fit")


def test_recent_revealed_choices_can_reverse_earlier_behavior_without_erasing_history():
    profile = TravelProfile()
    options = offer()
    for i in range(48):
        profile.observe(message(PreferenceEvent(indoor=options)))
        profile.record_pick(2 if i < 30 else 0)
        if i == 29:
            assert scored(profile)[2] > scored(profile)[0]
    assert scored(profile)[2] < scored(profile)[0]
    assert len(profile.choices) == 48


@pytest.mark.parametrize(
    "message",
    [
        "第4天总共只有6个小时，可以替换景点，不换酒店。",
        "We have six hours total for day four. Other stops are fine, same hotel.",
    ],
)
def test_recover_missing_budget_cards_without_inferring_a_choice(monkeypatch, message):
    from itinerary_system.product_app import copilot_answers as answers

    facts = dict(personal_visits=[dict(id="old", day=4, name="Observatory")])
    first = answers.TravelTurn.model_construct(action="discuss", answer="That day already fits.")
    request = _indoor_context()[2].model_copy(
        update=dict(
            mode="flexible",
            day=4,
            total_minutes=360,
            drive_minutes=None,
            keep_hotels=True,
            target_quote=message,
        )
    )
    calls = []

    async def classify(_, context, history, text, prompt, model):
        calls.append(text)
        assert context == {"visits": facts["personal_visits"]}
        return model(indoor=request, public_search=None)

    monkeypatch.setattr(answers, "_ask_trip", classify)

    def read(turn=first, text=message):
        return asyncio.run(answers.resolve_venue_intent(None, facts, (), text, turn))

    for change in [
        dict(offline_only=True),
        dict(option_reply=OptionReply(intent="discuss", quote=message, number=None)),
        dict(public_search="museum"),
    ]:
        turn = first.model_copy(update=change)
        assert read(turn) is turn
    assert read(text="How long is the drive?") is first
    assert not calls
    recovered = read()
    assert calls == [message] and recovered.indoor == request and not recovered.option_reply
    request = request.model_copy(update=dict(total_minutes=None))
    assert read(text="Does the current route already take six hours?") is first
    request = None
    assert read(text="Was that 60 minutes for the tour?") is first


@pytest.mark.parametrize(
    "quote",
    [
        "可以替换景点",
        "第4天总共只有6个小时，可以替换景点，不换酒店。",
        "可以換掉一站",
        "Day one, you can swap the stop, keep all my hotels.",
        "Make that three hours of driving then.",
        "那就6个小时，酒店还是不换。",
        "Day 1, just four hours total.",
    ],
)
def test_a_swap_or_time_limit_does_not_shorten_an_explicit_visit(quote):
    compiler, _, request, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    key = "golden_gate_bridge"
    bundle["parameters"]["visit_minutes"][key] = 210
    request = request.model_copy(
        update=dict(mode="flexible", total_minutes=240, visit_minutes=None, shorten_quote=quote, move_quote=quote)
    )
    grounded = request.grounded(quote, ())
    assert not grounded.shorten_quote and not grounded.move_quote
    for negative, word in (
        ("you can swap but don't shorten visits", "shorten"),
        ("可以换景点，不要缩短原来的停留", "缩短"),
    ):
        assert not request.model_copy(update={"shorten_quote": word}).grounded(negative, ()).shorten_quote
    assert not list(indoor._candidates(bundle, key, grounded, [], None, {}))
    for permission in ("可以替换或者缩短停留", "swap or shorten a visit", "shorten", "cut the visit by 30 minutes"):
        allowed = request.model_copy(update={"shorten_quote": permission}).grounded(permission, ())
        assert allowed.shorten_quote == permission
        assert any(trim == key for _, _, trim, _ in indoor._candidates(bundle, key, allowed, [], None, {}))


def test_swaps_cannot_authorize_an_extra_visit():
    request = _indoor_context()[2].model_copy(update=dict(mode="flexible", total_minutes=240, visit_minutes=None))
    for swap in ("You can swap the stop", "可以替换景点", "可以換掉一站"):
        req = request.model_copy(update={"add_quote": swap})
        assert not req.grounded(swap, ()).add_quote
    addition = "Add one stop without replacing an existing one"
    req = request.model_copy(update={"add_quote": addition})
    assert req.grounded(addition, ()).add_quote == addition
    assert req.grounded("you can swap stops", ()).other_requirement


@pytest.mark.parametrize("action", ["replace_visit", "edit_request", "add_visit", "nearby"])
def test_unnamed_budget_edit_compares_checked_options_and_retains_all_limits(monkeypatch, action):
    from itinerary_system.product_app import copilot_answers as answers

    add = "Add another stop" if action == "add_visit" else None
    message = f"Day 1, just four hours total. {add or 'You can swap stops'}, keep my hotel."
    facts = dict(personal_visits=[dict(id="old", day=1, name="Bridge")])
    request = _indoor_context()[2].model_copy(
        update=dict(mode="flexible", day=1, target_quote="Day 1", total_minutes=240, keep_hotels=True, add_quote=add)
    )
    first = answers.TravelTurn.model_construct(action=action, place_name=None, indoor=request)

    async def no_more_context(*args):
        return None

    monkeypatch.setattr(answers, "_ask_trip", no_more_context)

    def read(turn):
        return asyncio.run(answers.resolve_venue_intent(None, facts, (), message, turn))

    if add:
        ambiguous = first.model_copy(update=dict(indoor=request.model_copy(update=dict(add_quote=None))))
        assert read(ambiguous) is ambiguous
    for extra in (None, "deadline"):
        limits = request.model_copy(update=dict(other_requirement=extra))
        result = read(first.model_copy(update={"indoor": limits}))
        assert result.action == "discuss" and result.indoor == limits and not result.option_reply
    for change in (
        dict(offline_only=True),
        dict(place_name="Berkeley"),
        dict(use_last_result=True),
        dict(public_search="museum"),
    ):
        turn = first.model_copy(update=change)
        assert read(turn) is turn


@pytest.mark.parametrize("quote", [None, "Santa Barbara on the third day", "Day 3"])
@pytest.mark.parametrize(
    "text",
    [
        "Assume sunshine on Day 3. Compare three alternatives to Santa Barbara County Courthouse on Day 3.",
        "假设第三天晴天，第3天的法院有什么替代方案？",
        "Compare options for day three.",
    ],
)
def test_requested_day_beats_an_ungrounded_map_default(quote, text):
    compiler, session, req, _ = _indoor_context()
    bundle = compiler._planning_baseline_bundle
    bundle["plan"]["day_assignments"]["santa_barbara_county_courthouse"] = 3
    bundle["days"].append(dict(day=3, stop_ids=["santa_barbara_county_courthouse"]))
    req = req.model_copy(update=dict(mode="flexible", day=1, replace_id=None, target_quote=quote))
    grounded = req.grounded(text + " Keep my hotels and allow 7 hours total.", ())
    assert grounded.day == 3 and session.selected_day == 1
    result = indoor._target(compiler, session, grounded, None, False)
    assert result[1] == "santa_barbara_county_courthouse"


@pytest.mark.parametrize(
    "message",
    [
        "Not Day 2. Which other day has indoor options?",
        "不是第二天，换一天有室内选项吗？",
        "Compare Day 2.5 with a seven hour budget",
        "Compare options on Day 2 or 3",
        "Any options for Day 1 and Day 2?",
    ],
)
def test_unclear_day_asks_which_day_instead_of_guessing(message):
    compiler, session, req, _ = _indoor_context()
    req = req.model_copy(update=dict(day=1, target_quote="Day 1", replace_id=None))
    grounded = req.grounded(message, ())
    assert "Which day should I compare" in indoor._target(compiler, session, grounded, None, False)


def test_resolving_the_day_cannot_override_a_move_a_duration_or_conflicting_stop():
    compiler, session, req, _ = _indoor_context()
    req = req.model_copy(update=dict(mode="flexible", day=1, target_quote="day 2", replace_id="golden_gate_bridge"))
    wrong = req.grounded("Compare alternatives to Golden Gate Bridge on Day 2.", ())
    assert "Which day and stop" in indoor._target(compiler, session, wrong, None, False)
    hours = req.grounded("Keep each day 4 hours or less.", ())
    assert hours.day is None and hours.replace_id is None
    assert req.grounded("Compare Day 3, not Day 2.", ()).day == 3
    assert req.grounded("不是第二天，看看第三天", ()).day == 3
    assert req.grounded("What about a 4 day trip, 7 hours per day?", ()).day is None
    move = req.model_copy(
        update={"target_quote": "this stop", "move_quote": "move this stop to Day 2", "move_to_day": 2}
    )
    assert move.grounded("Please move this stop to Day 2", ()).day == 1
    missing = req.model_copy(update={"target_quote": None})
    conflict = missing.grounded("Compare Day 1 and Day 2 within a 4 hour budget", ())
    assert conflict.other_requirement == "multiple_days"
    followup = missing.model_copy(update={"target_quote": "Day 1"})
    old = SimpleNamespace(user_message="Try that on Day 1")
    fresh = followup.grounded("Instead compare Day 2 options", (old,))
    assert fresh.day == 2 and fresh.replace_id is None


def test_revised_budget_uses_prior_user_day_without_earning_a_choice(monkeypatch):
    from itinerary_system.product_app import copilot_answers as answers

    facts = dict(personal_visits=[dict(id="old", day=4, name="Observatory")])
    prior = SimpleNamespace(
        user_message="第4天总共只有4个小时，可以替换景点，不换酒店。",
        assistant_message="第 4 天需要开车 218 分钟，含参观和休息共 293 分钟。可以多留些时间吗？",
    )
    message = "那还是给这一天留6个小时吧，住宿照旧。"
    request = _indoor_context()[2].model_copy(
        update=dict(
            mode="flexible",
            day=4,
            target_quote="第4天",
            total_minutes=360,
            drive_minutes=None,
            visit_minutes=None,
            keep_hotels=True,
        )
    )

    async def refine(_, context, history, text, prompt, model):
        assert answers._recent(history) == [dict(user=prior.user_message, assistant=prior.assistant_message)]
        assert text == message and model == answers.VenueIntent
        return model(indoor=request, public_search=None)

    monkeypatch.setattr(answers, "_ask_trip", refine)
    first = answers.TravelTurn.model_construct(action="edit_request", place_name=None)
    result = asyncio.run(answers.resolve_venue_intent(None, facts, (prior,), message, first))
    assert result.action == "discuss" and not result.option_reply
    assert result.indoor.grounded(message, (prior,)) == request
    assert result.indoor.grounded(message, ()).day is None
