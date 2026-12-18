"""Coverage for web discovery, the hand-off to map editing, and conversational bandit rewards."""

import asyncio
from decimal import Decimal
from types import SimpleNamespace as NS

import numpy as np
import pytest

from itinerary_system.product_app import travel_research as research
from itinerary_system.product_app.provider_spend import BudgetedClient, WeeklySpendBudget
from itinerary_system.product_app.service_copilot import CopilotServiceMixin
from itinerary_system.product_app.travel_preferences import (
    Offer,
    PreferenceEvent,
    SavedPreferences,
    TravelProfile,
    _summary_text,
    dialogue_evidence,
    nearby_reply,
    reaction_event,
)

URL = "https://art.example.org/visit"
ID = "copilot_turn_" + "1" * 32


def _entry(**changes):
    data = dict(
        name="Test Museum",
        categories=["culture", "museum"],
        advice="Public visitor entry.",
        source_urls=[URL],
        us_state="CA",
        public_vehicle_address="1130 State Street, Santa Barbara, CA 93101",
        address_source=URL,
        fixed_departure_point=True,
        activity_minutes=90,
        early_arrival_minutes=30,
    )
    return research._Result(**{**data, **changes})


def _search(*rows, sources=(URL,), profile=None):
    async def parse(**kwargs):
        assert kwargs["tools"] == [{"type": "web_search"}] and not kwargs["store"]
        assert kwargs["input"].count("public_query") == 1
        assert "copilot_turn" not in kwargs["input"]
        return NS(
            status="completed",
            output_parsed=research._Findings(options=list(rows)),
            output=[
                NS(type="web_search_call", status="completed", action=NS(sources=[NS(url=url) for url in sources]))
            ],
        )

    client = NS(responses=NS(parse=parse))
    adapter = NS(_require_client=lambda: client, model="test", timeout_seconds=2)
    return asyncio.run(research.discover(adapter, "Test Museum", profile or TravelProfile(), False, "plan"))


@pytest.mark.parametrize(
    "source",
    [
        "https://not-retrieved.example.com/",
        "javascript:alert(1)",
        "https://127.0.0.1/visit",
        "https://user@art.example.org",
        "http://art.example.org",
    ],
)
def test_research_requires_an_actual_public_search_source(source):
    assert _search(_entry(source_urls=[source]), sources=(URL,) if "not-retrieved" in source else (source,)) is None


@pytest.mark.parametrize(
    "text",
    [
        "user@example.com",
        "my home 1934 Example Street",
        "mail 12345678901",
        "34.422757 -119.703541",
        "https://example.org/redirect",
    ],
)
def test_do_not_forward_private_or_raw_link_briefs(text):
    assert not research._public_brief(text)


def test_source_matching_address_geocoding_and_map_handoff(monkeypatch):
    monkeypatch.setattr(research, "_geocode", lambda address, date: (-119.7035, 34.4227))
    choice, _ = _search(_entry(source_urls=[URL + "?utm_source=openai"]))
    assert choice.sources == [URL] and choice.minutes == 120
    assert choice.pin.latitude == 34.4227
    context = NS(allowed_days=[6], selected_day=6, allowed_stop_ids=["pier"], accepted_plan_id="plan")
    facts = {"days": [{"day": 6, "stops": [{"stop_id": "pier", "name": "Pier"}]}]}
    reading = NS(action="replace_visit", destination_day=None, target_stop_id="pier", minutes=75)
    answer, visit = CopilotServiceMixin()._dialogue_visit(None, None, context, None, facts, reading, False, choice)
    assert answer.state == "answered" and visit.replace_id == "pier"
    assert visit.day == 6 and visit.minutes == 75 and visit.pin == choice.pin
    turn = _turn("1", PreferenceEvent(research=choice, visit=visit))
    assert research.last_result([turn], "plan") == choice
    assert research.last_result([turn], "other") is None
    assert research.last_result([turn, _turn("2", PreferenceEvent(reset=True))], "plan") is None


def test_no_fixed_dock_or_unretrieved_address_never_invents_a_pin(monkeypatch):
    monkeypatch.setattr(research, "_geocode", lambda *_: pytest.fail("no geocoding expected"))
    for row in (_entry(fixed_departure_point=False), _entry(address_source="https://never.example.org/")):
        choice, _ = _search(row)
        assert choice.pin is None and choice.address is None


def test_geocoder_failure_preserves_sourced_advice(monkeypatch):
    def offline(*args):
        raise TimeoutError()

    monkeypatch.setattr(research, "_geocode", offline)
    choice, answer = _search(_entry())
    assert answer and choice.pin is None and choice.address


def _turn(key, event):
    return NS(
        turn_id="copilot_turn_" + key * 32,
        state="completed",
        completed_at="2026-12-13T12:00:00Z",
        preference_event=event.model_dump() if event else None,
    )


def _offered():
    return _turn(
        "1",
        PreferenceEvent(
            offer=Offer(
                name="First Museum", place_id="old", plan_id="plan", focus="pier", day=6, features=[0, 1, 0, 0, 0]
            )
        ),
    )


@pytest.mark.parametrize(
    "phrase",
    [
        "My friend enjoyed that",
        "If I enjoyed that",
        "我朋友很喜欢",
        "I have no time",
        "我这次不想去",
        "Do you think I like it?",
    ],
)
def test_no_reaction_for_logistics_questions_or_third_parties(phrase):
    profile = TravelProfile.replay([_offered()])
    reading = NS(pick_response=NS(quote=phrase, sentiment="enjoy"))
    assert reaction_event(profile, "plan", reading, phrase, None) is None


def test_reply_credit_transfers_weakly_to_an_unseen_museum_and_never_reuses_old_action():
    first = _offered()
    profile = TravelProfile.replay([first])
    phrase = "That's exactly my kind of outing"
    reading = NS(pick_response=NS(quote=phrase, sentiment="enjoy"))
    assert reaction_event(profile, "another_plan", reading, phrase, None) is None
    assert reaction_event(profile, "plan", reading, "Invented quote", None) is None
    event = reaction_event(profile, "plan", reading, phrase, None)
    assert event.reaction.turn_id == ID
    second = _turn("2", event)
    assert profile.observe(second)
    assert not profile.observe(second)
    assert not profile.previous_pick("plan")
    saved = SavedPreferences.model_validate_json(profile.snapshot(second.completed_at).model_dump_json())
    assert len(saved.ratings) == 1 and saved.ratings[0].via_chat
    restored = TravelProfile(ratings=[(row, row.reward) for row in saved.ratings])
    rated = TravelProfile.replay([first, _turn("2", PreferenceEvent(reward_for=ID, reward=1))])
    values = []
    for user in (TravelProfile(), restored, rated):
        draws = np.full((1, 1), 0.5)
        user.personalize([{"name": "Art", "place_id": "new", "place_categories": ["museum"]}], draws)
        values.append(float(draws[0, 0]))
    assert values[0] < values[1] < values[2]
    assert restored.summary()["chat_reaction_count"] == 1
    assert restored.summary()["recent_ratings"][-1]["via_chat"] is True
    assert "1 chat reaction" in _summary_text(restored, False)
    assert "rating" not in _summary_text(restored, False)
    assert "1 次聊天回饋" in _summary_text(restored, True)
    assert "1 place rating" in _summary_text(rated, False)
    assert restored.observe(_turn("3", PreferenceEvent(reset=True)))
    assert not restored.ratings


def test_reaction_is_not_also_an_inferred_topic_but_independent_tastes_survive():
    reply = "这一个特别对我胃口，光是想想就很期待。"
    specific = NS(
        subject="这一个",
        reaction="特别对我胃口",
        quote="这一个特别对我胃口",
        topic="coast",
        sentiment="like",
        source="experience",
    )
    separate = NS(
        subject="博物馆",
        reaction="不喜欢",
        quote="我不喜欢博物馆",
        topic="culture",
        sentiment="dislike",
        source="stated",
    )
    reading = NS(pick_response=NS(quote=reply, sentiment="enjoy"), tastes=[specific, separate])
    assert dialogue_evidence(reading, reply) is None
    event = dialogue_evidence(reading, reply + "我不喜欢博物馆。")
    assert event.signals == {"culture": -1} and not event.experience


def test_asking_for_another_pick_in_the_same_reply_uses_the_new_reward_once(monkeypatch):
    first = _offered()
    profile = TravelProfile.replay([first])
    context = NS(allowed_days=(6,), accepted_plan_id="plan")
    phrase = "That one really isn't my style."
    message = phrase + " Can you pick another?"
    event = reaction_event(profile, "plan", NS(pick_response=NS(quote=phrase, sentiment="avoid")), message, None)

    async def nearby(day, radius, area):
        points = [
            dict(place_id="art", name="Art", place_categories=["museum"], distance_from_focus_km=1),
            dict(place_id="sand", name="Beach", place_categories=["beach"], distance_from_focus_km=2),
        ]
        for point in points:
            point["interest_probability_mean"] = 0.5
        profile.personalize(points, np.full((2, 1), 0.5))
        return dict(
            poi_predictions=points,
            search_context=dict(name="Pier", stop_id="pier"),
            place_data=dict(status="bundled_fallback"),
        )

    async def match(*args, **kwargs):
        return NS(index=0, explanation="这条解释与英文问题的语言不一致。")

    monkeypatch.setattr("itinerary_system.product_app.copilot_answers.match_nearby", match)
    answer, second = asyncio.run(
        nearby_reply(
            context,
            profile,
            message,
            nearby,
            6,
            5,
            "visitor_area",
            True,
            None,
            event,
            adapter=NS(),
            criteria="nearby",
        )
    )
    assert second.offer.place_id == "sand" and second.reaction.value == -1
    assert "1 chat reaction" in answer.assistant_message
    assert "这条解释" not in answer.assistant_message
    replayed = TravelProfile.replay([first, _turn("2", second)])
    assert replayed.ratings == profile.ratings and len(replayed.ratings) == 1
    assert replayed.last_pick.place_id == "sand"


def test_bandit_reranks_web_results_and_keeps_research_out_of_saved_preferences():
    beach = _entry(name="Coastal park", categories=["coast"], public_vehicle_address=None)
    museum = _entry(public_vehicle_address=None)
    passive = TravelProfile()
    choice, _ = _search(beach, museum, profile=passive)
    assert choice.name == beach.name
    before = _turn("1", PreferenceEvent(research=choice))
    assert not passive.observe(before)
    reply = "This one really isn't for me"
    reaction = reaction_event(passive, "plan", NS(pick_response=NS(quote=reply, sentiment="avoid")), reply, None)
    assert passive.observe(_turn("2", reaction))
    assert _search(beach, museum, profile=passive)[0].name == museum.name
    snapshot = passive.snapshot(before.completed_at).model_dump_json()
    assert "https" not in snapshot and "address" not in snapshot and reply not in snapshot


def test_web_calls_are_counted_in_existing_budget(tmp_path):
    async def parse(**kwargs):
        return NS(output=[NS(type="web_search_call"), NS(type="message")], usage={"input_tokens": 1000})

    budget = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("5"))
    client = BudgetedClient(NS(responses=NS(parse=parse)), budget, RuntimeError)
    asyncio.run(client.responses.parse())
    assert budget.spent_usd() == Decimal("0.01075")


def test_indoor_evidence_needs_geocoding_and_retrieved_address_and_flexible_visit(monkeypatch):
    rows = []

    async def parse(**kwargs):
        assert "Santa Barbara" in kwargs["input"] and kwargs["tool_choice"] == "required"
        return NS(
            status="completed",
            output_parsed=research._Findings(options=rows),
            output=[NS(type="web_search_call", status="completed", action=NS(sources=[NS(url=URL)]))],
        )

    adapter = NS(model="test", timeout_seconds=3, _require_client=lambda: NS(responses=NS(parse=parse)))

    def search():
        return asyncio.run(research.search_indoor(adapter, "art museum", "Santa Barbara", None, False))

    monkeypatch.setattr(research, "_geocode", lambda *_: (-119.70, 34.42))
    flexible = _entry(flexible_visit=True, indoor_theme="art", activity_minutes=120, early_arrival_minutes=None)
    rows.extend(
        [
            flexible,
            flexible.model_copy(update={"address_source": "https://other.example.org"}),
            flexible.model_copy(update={"flexible_visit": False}),
        ]
    )
    result = search()
    assert len(result) == 1 and result[0].source == URL and result[0].latitude == 34.42
    rows[:] = [
        flexible.model_copy(update={"early_arrival_minutes": 30}),
        flexible.model_copy(update={"indoor_theme": None}),
        flexible.model_copy(update={"fixed_departure_point": False}),
    ]
    assert not search()
    rows[:] = [flexible]
    monkeypatch.setattr(research, "_geocode", lambda *_: (-99.4, 40.2))
    assert not search()
