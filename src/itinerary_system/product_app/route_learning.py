"""Learn tradeoffs between checked itineraries without changing their road costs.

The state is the offered set, an action is a deliberate pick within it.
Only differences survive outside the conversation. Refit a small, regularized
pairwise logistic model so Undo can remove exactly one decision.
"""

from __future__ import annotations

from itertools import pairwise

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator
from scipy.special import softmax

from .choice_learning import HALF_LIFE, ScopedChoice
from .choice_prediction import fit_choice

_DRIVE_UNIT = 45
_NIGHT_BOUNDS = (0.05, 3)


class RouteContrast(BaseModel):
    """Selected option minus one other feasible option. Positive means more desirable."""

    model_config = ConfigDict(extra="forbid", strict=True)
    nights_kept: int = Field(ge=-6, le=6)
    minutes_saved: int = Field(ge=-5040, le=5040)
    extra_visits: int = Field(ge=-2, le=2)
    extra_matches: int = Field(ge=-2, le=2)
    # Never infer equality from counts in an older choice.
    same_visits: bool = False

    @model_serializer(mode="wrap")
    def serialize_pair(self, handler):
        # Keep unmarked history readable by the earlier strict reader.
        data = handler(self)
        if not self.same_visits:
            data.pop("same_visits", None)
        return data

    def features(self):
        # Do not let a single exceptionally large detour dominate the fit.
        return (
            self.nights_kept,
            max(-3, min(3, self.minutes_saved / _DRIVE_UNIT)),
            self.extra_visits,
            self.extra_matches,
        )

    def informative(self):
        values = self.features()
        return min(values) < 0 < max(values)


class RouteChoice(ScopedChoice):
    source: str = Field(pattern=r"^copilot_turn_[a-f0-9]{32}$")
    pairs: list[RouteContrast] = Field(min_length=1, max_length=2)
    operation: str | None = Field(default=None, pattern=r"^operation_[a-f0-9]{32}$")
    decision: str | None = Field(default=None, pattern=r"^decision_[a-f0-9]{32}$")
    pick: int | None = Field(default=None, ge=0, le=2)
    undone: bool = False
    browsing: bool = False

    @property
    def active(self):
        return not self.undone and not self.browsing

    @model_validator(mode="after")
    def check_action(self):
        if (
            (self.decision and (self.operation or self.pick is not None))
            or (not self.operation and not self.decision and self.pick is None)
            or (self.undone and not self.decision)
            or (self.browsing and self.decision)
            or not all(pair.informative() for pair in self.pairs)
        ):
            raise ValueError("invalid_route_choice")
        return self


# 3N prices an overnight change at 45 minutes and an optional visit at 15.
# Positive place fit comes from the existing personal interest model.
_PRIOR = np.array([1.0, 1.0, -1 / 3, 1.0])


def _overnight_range(live):
    """Find comparable saves on both sides of a one-night tradeoff."""
    low, high = 0, None
    saves = [row for row in live if row.decision]
    for row in saves[-HALF_LIFE:]:
        for pair in row.pairs:
            if not pair.same_visits or pair.extra_visits or pair.extra_matches:
                continue
            if pair.nights_kept == 1:
                low = max(low, -pair.minutes_saved)
            elif pair.nights_kept == -1:
                high = pair.minutes_saved if high is None else min(high, pair.minutes_saved)

    return (low, high) if high is not None and 0 < low < high else None


def _overnight_price(weights, live):
    # Keep the fit for one-sided, contradictory or already explained choices.
    bounds = _overnight_range(live)
    if not bounds:
        return weights[0]
    low, high = bounds
    minutes = _DRIVE_UNIT * weights[0] / weights[1]
    if low < minutes < high:
        return weights[0]
    price = (low + high) / 2 * weights[1] / _DRIVE_UNIT
    return price if _NIGHT_BOUNDS[0] <= price <= _NIGHT_BOUNDS[1] else weights[0]


def route_weights(history):
    """Regularized fit centered on 3N. One offer counts at most once."""
    rows, strengths = [], []
    live = [row for row in history if row.active]
    for age, row in enumerate(reversed(live)):
        strength = 1.0 if row.decision else 0.4 if row.pick is not None else 0.15
        mass = strength * 2 ** (-age / HALF_LIFE)
        for contrast in row.pairs:
            rows.append(contrast.features())
            strengths.append(mass / len(row.pairs))
    if not rows:
        return _PRIOR.copy()
    x = np.asarray(rows)
    # Never reward pointless driving, a hotel move or a worse interest match.
    weights = fit_choice(
        np.stack((np.zeros_like(x), -x), axis=1),
        np.asarray(strengths),
        prior=_PRIOR,
        bounds=[_NIGHT_BOUNDS, (0.1, 3), (-1, 3), (0, 3)],
    )
    weights[0] = _overnight_price(weights, live)
    return weights


def comparable_routes(history, setting):
    """A special occasion can borrow a repeated, ordinary pattern, never the reverse."""
    if setting is None:
        return []
    live = [row for row in history if row.active]
    match = [row for row in live if row.setting == setting]
    if match:
        return match
    if setting.ordinary:
        # Older saves had no situation tag. Preserve their original ranking
        # until scoped evidence exists, but never label them as a habit.
        return [row for row in live if row.setting is None]
    ordinary = [row for row in live if row.setting and row.setting.ordinary]
    info = route_evidence(ordinary)
    return ordinary if info and info[0]["confidence"] in {"repeated", "consistent"} else []


def supported_tradeoff(pairs):
    """Describe only a gain common to all informative contrasts, never a motive."""
    gains = {0, 1, 2, 3}
    for pair in pairs:
        gains.intersection_update(i for i, value in enumerate(pair.features()) if value > 0)
    if len(gains) == 1:
        return ("stays", "drive", "visits", "matches")[gains.pop()]
    return None


def route_evidence(history):
    """Count distinct recent saves once per menu. Previews can rank, not establish a pattern.

    This is evidence strength, not a calibrated probability. Repeated saves of
    the identical tradeoff alone cannot establish transfer to a different one.
    """
    groups = {}
    for row in reversed(history):
        if not row.active or not row.decision or row.setting is None:
            continue
        group = groups.setdefault(row.setting, {})
        if len(group) < HALF_LIFE:
            group.setdefault(row.source, row)
    evidence = []
    for setting, group in groups.items():
        choices = list(group.values())
        votes = [supported_tradeoff(c.pairs) for c in choices]
        count = len(votes)
        lead = votes[0]
        if not lead or any(v != lead for v in votes):
            confidence = "mixed"
            lead = None
        elif count == 1:
            confidence = "early"
        else:
            menus = {tuple(sorted(p.features() for p in c.pairs)) for c in choices}
            confidence = "consistent" if count >= 4 and len(menus) >= 2 else "repeated"
        evidence.append({"setting": setting.model_dump(), "count": count, "confidence": confidence, "tradeoff": lead})
    return evidence


def route_score(card, weights):
    return float(weights @ (-len(card.changed_nights), -card.drive / _DRIVE_UNIT, len(card.added), card.matches))


def _nearby_pick(row, comparisons):
    """Find one option with the same tradeoffs, independent of position and place names."""
    if not supported_tradeoff(row.pairs):
        return None

    def key(p):
        return (
            p.nights_kept,
            p.extra_visits,
            p.extra_matches,
            p.same_visits,
            np.sign(p.minutes_saved),
            p.minutes_saved,
        )

    saved = sorted(map(key, row.pairs))
    # Older records and equal counts cannot establish an otherwise identical
    # visit schedule for a pure hotel vs. driving choice.
    if any(not p.same_visits and not p.extra_visits and not p.extra_matches for p in row.pairs):
        return None
    matches = []
    for i, pairs in enumerate(comparisons):
        current = sorted(map(key, pairs))
        if [p[:-1] for p in current] == [p[:-1] for p in saved]:
            gap = max(abs(a[-1] - b[-1]) for a, b in zip(current, saved, strict=True))
            matches.append((i, gap))
    return matches[0] if len(matches) == 1 else None


def _relative_prices(row):
    """Recover driving gaps in offer order independent of which card was saved."""
    # The chosen card is the zero of every contrast. Changing that reference
    # translates every row equally, preserving their sort order and gaps.
    offsets = [(0, 0, 0, 0)]
    offsets.extend((p.nights_kept, p.extra_visits, p.extra_matches, p.minutes_saved) for p in row.pairs)
    return tuple(b[-1] - a[-1] for a, b in pairwise(sorted(offsets)))


def _local_prediction(cards, history, setting):
    """A small, reversible alternative to the general fit for similar offers."""
    # A third comparable save distinguishes returning to an earlier choice
    # from making a single exception to a repeated one.
    recent = history[-3:]
    if (
        not recent
        or setting is None
        or len(cards) < 2
        or len({row.source for row in recent}) != len(recent)
        or any(not row.decision or row.setting != setting for row in recent)
        or _overnight_range(history)
    ):
        return None

    comparisons = [[card.against(other) for other in cards if other is not card] for card in cards]
    votes = [_nearby_pick(row, comparisons) for row in reversed(recent)]
    if not all(votes):
        return None
    gap = max(delta for _, delta in votes)
    # A switch at different historical prices may be a real threshold.
    # A small change only in the new estimate cannot explain that switch.
    distinct = len({i for i, _ in votes})
    if distinct > 2 or (distinct > 1 and len({_relative_prices(row) for row in recent}) > 1):
        return None

    # A quadratic taper makes small rounding differences cheap and stops the
    # local update at the price of one optional visit (15 driving minutes).
    similarity = 1 - (gap / abs(_PRIOR[2] * _DRIVE_UNIT)) ** 2
    prior = np.array([route_score(card, _PRIOR) for card in cards])
    if similarity <= 0 or any(prior.max() - prior[i] > _PRIOR[0] for i, _ in votes):
        return None

    # One prior observation, one vote per save. A half vote breaks a split
    # in favor of the latest choice without outweighing two consistent saves.
    mass = softmax(prior)
    for index, _ in votes:
        mass[index] += 1
    if distinct > 1:
        mass[votes[0][0]] += 0.5
    return mass / mass.sum(), similarity * min(1, 2 / len(history))


def rank_routes(cards, history, setting):
    """Mix ranking predictions only. Never change options, driving times or evidence."""
    history = [row for row in history if row.active]
    weights = route_weights(history)
    scores = np.array([route_score(card, weights) for card in cards])
    if local := _local_prediction(cards, history, setting):
        nearby, weight = local
        scores = (1 - weight) * softmax(scores) + weight * nearby
    return [cards[index] for index in np.argsort(-scores, kind="stable")]
