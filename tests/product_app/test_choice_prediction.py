"""Next-pick evaluation checks. No ratings, explicit preferences or solver shortcuts."""

import math
from uuid import uuid4

import numpy as np
import pytest
from pydantic import ValidationError
from scipy.special import expit
from test_conversations import session
from test_trip_choices import action, message, offer

from itinerary_system.product_app import choice_prediction as cp
from itinerary_system.product_app.choice_learning import (
    PREDICTORS,
    ChoiceModel,
    PickPrediction,
    TripChoice,
    offered_arms,
)
from itinerary_system.product_app.conversations import ConversationRepository
from itinerary_system.product_app.travel_preferences import IndoorOptions, PreferenceEvent, TravelProfile
from scripts.compare_choice_models import benchmark, comparisons, score


def menu(weather="rain", k=3):
    cards = offer()
    cards.weather = weather
    cards.alternatives = cards.alternatives[:k]
    return cards


def record(pick, weather="rain", *, history=(), k=3):
    cards = menu(weather, k)
    cards.prediction = cp.predict_offer(TravelProfile(choices=list(history)), cards)
    row = TripChoice.from_offer("copilot_turn_" + uuid4().hex, cards)
    row.pick, row.via = pick, "chat"
    return row


@pytest.mark.parametrize("k", [2, 3])
def test_cold_ties_are_fractional_and_order_is_not_a_cold_start_predictor(k):
    row = record(k - 1, k=k)
    frozen = row.prediction
    assert frozen.prior_picks == frozen.matching_picks == 0
    assert set(frozen.probabilities) == {*PREDICTORS, "drive_repeat"}
    for p in frozen.probabilities.values():
        assert p == pytest.approx([1 / k] * k)
        stats = score(p, k - 1)
        assert stats["hit"] == 1 / k
        assert stats["ndcg3"] == pytest.approx(sum(1 / math.log2(i + 2) for i in range(k)) / k)
        assert stats["brier"] == pytest.approx(1 - 1 / k)
    assert score([0.6, 0.2, 0.2], 2)["ndcg3"] == pytest.approx((1 / math.log2(3) + 0.5) / 2)
    result = benchmark([[row]])
    assert result["next"] == {"picks": 0}
    assert result["all"]["models"]["displayed"]["hit"] == 0


def test_two_card_logistic_map_and_posterior_are_distinct():
    row = record(1, k=2)
    model = ChoiceModel([row], "rain")
    z = model.contrasts[0]
    norm = z @ z
    x = model.features(row.arms, row.flexible)
    mean, cov = cp._pairwise(model, x, row.arms)
    gap = mean[1] - mean[0]
    # The stationary point of a one-pair log likelihood plus a unit prior.
    assert gap == pytest.approx(norm * 0.5 * expit(-gap), abs=2e-5)
    assert cov[0, 0] + cov[1, 1] - 2 * cov[0, 1] == pytest.approx(norm / (1 + norm * 0.5 * expit(gap) * expit(-gap)))
    p = cp.predict_next([row], row.arms, True, "rain").probabilities
    assert p["pairwise"][1] == pytest.approx(expit(gap))
    assert 0.5 < p["bayesian"][1] < p["pairwise"][1]
    assert 0.5 < p["thompson"][1] < 1
    assert p["slate"] != p["pairwise"]


def test_reordered_arms_preserve_posterior_but_slate_can_learn_position():
    h = [record(2) for _ in range(4)]
    ask = h[0].arms
    a = cp.predict_next(h, ask, True, "rain")
    b = cp.predict_next(h, ask[::-1], True, "rain")
    assert a == cp.predict_next(h, ask, True, "rain")
    for key in PREDICTORS:
        p, q = a.probabilities[key], b.probabilities[key]
        assert sum(p) == pytest.approx(1) and all(0 <= v <= 1 for v in p)
        if key not in ("slate", "blend"):
            assert p == pytest.approx(q[::-1], abs=1e-6)
        assert p[2] > max(p[:2])
    assert a.probabilities["slate"][2] > b.probabilities["slate"][0]
    # Any one observation has one total weight even on a three-item menu.
    assert sum(ChoiceModel(h[:1], "rain").weights) == 0.5


def test_context_models_and_expert_weights_ignore_other_weather_drift_and_undo():
    h = [record(0)]
    for _ in range(4):
        h.append(record(1, "sun", history=h))
    a = cp.predict_next(h[:1], h[0].arms, True, "rain")
    b = cp.predict_next(h, h[0].arms, True, "rain")
    other = cp.predict_next(h, h[0].arms, True, None)
    assert b.matching_picks == 1 and b.prior_picks == 5
    assert a.probabilities["pooled"] != b.probabilities["pooled"]
    for key in set(PREDICTORS) - {"pooled"}:
        assert a.probabilities[key] == b.probabilities[key]
        assert other.probabilities[key] == pytest.approx([1 / 3] * 3)
    h[0].via, h[0].decision, h[0].undone = "save", "decision_" + uuid4().hex, True
    assert cp.predict_next(h, h[0].arms, True, "rain") == cp.predict_next(h[1:], h[0].arms, True, "rain")


def test_blend_trusts_only_earlier_matching_forecasts():
    h = [record(0)]
    h.append(record(0, history=h))
    p = cp.predict_next(h, h[0].arms, True, "rain").probabilities
    prob = np.array([h[1].prediction.probabilities[k][0] for k in cp.EXPERTS])
    expected = np.average([p[k] for k in cp.EXPERTS], axis=0, weights=np.sqrt(prob))
    assert p["blend"] == pytest.approx(expected, abs=1e-6)
    assert not np.allclose(expected, np.mean([p[k] for k in cp.EXPERTS], axis=0))


def test_no_training_or_prediction_from_an_exception_or_forced_offer(monkeypatch, caplog):
    p = TravelProfile()
    assert cp.predict_offer(p, menu(k=1)) is None
    temp = menu()
    temp.temporary = True
    assert cp.predict_offer(p, temp) is None
    p.signals["coast"] = 1
    assert cp.predict_offer(p, menu()) is None
    p.signals.clear()
    p.choices.append(record(1))
    p.choices[0].by_drive = True
    assert cp.predict_offer(p, menu()) == cp.predict_offer(TravelProfile(), menu())
    p.choices[0].by_drive = False
    monkeypatch.setattr(cp, "minimize", lambda *a, **k: type("Result", (), {"success": False}))
    assert cp.predict_offer(p, menu()) is None
    assert "Skipped next-pick prediction" in caplog.text
    assert not any(a.key in caplog.text for a in p.choices[0].arms)


def test_freeze_before_preview_never_relearn_from_reload_or_a_different_final_answer(tmp_path):
    repo = ConversationRepository(tmp_path, account_preferences=True)
    owner = session()
    chat = repo.get_or_create(owner)
    options = menu()
    snapshot = cp.predict_offer(TravelProfile(), options)
    options.prediction = snapshot
    reply = message(PreferenceEvent(indoor=options))
    stored = repo.append_turn(chat.conversation_id, owner.session_id, reply)
    assert "prediction" not in stored.public_dict()["turns"][0]["preference_event"]["indoor"]
    assert "prediction" not in reply.public_dict()["preference_event"]["indoor"]
    assert stored.as_dict()["turns"][0]["preference_event"]["indoor"]["prediction"] == snapshot.model_dump()
    assert not repo.travel_profile(owner.session_id).choices
    op = action(2, options)
    repo.record_choice(owner, "preview", op)
    assert not list(comparisons(repo.travel_profile(owner.session_id).choices))
    repo.record_choice(owner, "map", op)
    assert list(comparisons(repo.travel_profile(owner.session_id).choices))[0][0].pick == 2
    op = action(0, options)
    repo.record_choice(owner, "preview", op)
    token = "decision_" + uuid4().hex
    repo.record_choice(owner, "save", op, decision=token)
    repo.record_choice(owner, "save", op, decision=token)
    restored = ConversationRepository(tmp_path, account_preferences=True).travel_profile(session().session_id)
    assert [(r.pick, f) for r, f in comparisons(restored.choices)] == [(0, snapshot)]
    assert "prediction" not in str(restored.summary())
    assert len(restored.choices) == 1


def test_drive_and_repeat_estimates_use_only_available_minutes_and_same_weather():
    rows = []
    for selected in [0, 1, 2] * 3:
        cards = menu()
        for i, option in enumerate(cards.alternatives):
            option.drive = 40 if i == selected else 80
        cards.prediction = cp.predict_offer(TravelProfile(choices=rows), cards)
        row = TripChoice.from_offer("copilot_turn_" + uuid4().hex, cards)
        assert row.drive_gaps[selected] == 0 and sum(row.drive_gaps) == 80
        row.pick, row.via = selected, "chat"
        rows.append(row)

    def predict(h, minutes):
        return cp.predict_next(h, rows[0].arms, True, "rain", gaps=minutes).probabilities

    a = predict(rows, [0, 40, 40])
    b = predict(rows, [40, 0, 40])
    key = "drive_repeat"
    assert a[key][0] > b[key][0] and b[key][1] > a[key][1]
    assert {k: a[k] for k in PREDICTORS} == {k: b[k] for k in PREDICTORS}
    sunshine = predict(rows + [record(1, "sun")], [0, 40, 40])
    assert {k for k in a if a[k] != sunshine[k]} == {"pooled"}
    no_times = [r.model_copy(update={"drive_gaps": [], "prediction": None}) for r in rows]
    assert predict(no_times, [0, 40, 40]) == predict(no_times, [40, 0, 40])
    assert key in benchmark([rows])["next"]["models"]
    old = record(0)
    old.drive_gaps = []
    old.prediction = cp.predict_next(rows, old.arms, True, "rain")
    assert key not in benchmark([[*rows, old]])["next"]["models"]
    with pytest.raises(ValidationError):
        TripChoice.model_validate({**row.model_dump(), "drive_gaps": [-45, 0, 45]})
    with pytest.raises(ValueError):
        predict(rows, [10, 20, 30])


def test_unknown_legacy_evidence_is_not_backfilled_in_a_live_report():
    a = record(2)
    a.prediction = None
    b = record(1, history=[a])
    assert benchmark([[a, b]])["all"]["picks"] == 1
    assert benchmark([[a, b]], replay=True)["all"]["picks"] == 2
    assert not benchmark([[a], [b]], replay=True)["next"]["picks"]
    assert not benchmark([[a, b]], holdout=2)["next"]["picks"]
    with pytest.raises(ValueError):
        benchmark([[a, a]])
    with pytest.raises(ValueError):
        benchmark([[a, b]], holdout=1, replay=True)


def test_prefix_holdout_and_prospective_predictions_are_insensitive_to_future_labels():
    h = []
    for index in (0, 2, 1, 0, 0):
        h.append(record(index, history=h))
    frozen = [f for _, f in comparisons(h, holdout=2)]
    assert len(frozen) == 2 and frozen[0] == frozen[1] == h[3].prediction
    original = list(comparisons(h))[-1][1].model_dump_json()
    h[-2].pick = 2
    assert [f for _, f in comparisons(h, holdout=2)] == frozen
    assert list(comparisons(h))[-1][1].model_dump_json() == original
    assert list(comparisons(h, replay=True))[-1][1] != h[-1].prediction
    assert all(
        orig == new
        for orig, new in zip(
            [x.prediction for x in h[:3]], [f for _, f in comparisons(h, replay=True)][:3], strict=True
        )
    )


def test_drawer_counts_only_resolved_predictions_with_one_favorite():
    h = []
    for index in (0, 0, 0, 0, 1):
        h.append(record(index, history=h))
    assert cp.match_summary(h) == {"trials": 4, "matches": 3}
    h[-1].by_drive = True
    assert cp.match_summary(h) is None
    h[-1].by_drive = False
    h[-1].via, h[-1].decision, h[-1].undone = "save", "decision_" + uuid4().hex, True
    assert cp.match_summary(h) is None


def test_invalid_prediction_payload_cannot_change_a_menu():
    row = record(0)
    fields = row.prediction.model_dump()
    with pytest.raises(ValidationError):
        IndoorOptions.model_validate({**menu(k=2).model_dump(), "prediction": fields})
    for p in [[1, 1, 1], [-1, 1, 1], [np.nan, 0, 0], [1, 0]]:
        with pytest.raises(ValidationError):
            PickPrediction.model_validate({**fields, "probabilities": {**fields["probabilities"], "blend": p}})
    with pytest.raises(ValidationError):
        PickPrediction.model_validate({**fields, "choice_index": 0})
    with pytest.raises(ValueError):
        cp.predict_next([], offered_arms(menu())[:1], True, "rain")
