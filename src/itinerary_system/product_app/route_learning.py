"""Learn tradeoffs between checked itineraries without changing their road costs.

The state is the offered set, an action is a deliberate pick within it.
Only differences survive outside the conversation. Refit a small, regularized
pairwise logistic model so Undo can remove exactly one decision.
"""

from __future__ import annotations

from collections import Counter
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


def hotel_detour(pair):
    # Signed cost of preserving one night. The traveler either accepted
    # extra driving (+) or changed a hotel to avoid it (-).
    if (
        pair.same_visits
        and not pair.extra_visits
        and not pair.extra_matches
        and abs(pair.nights_kept) == 1
        and pair.nights_kept * pair.minutes_saved < 0
    ):
        return -pair.minutes_saved
    return None


def saved_hotel_detours(live):
    """At most one unambiguous observation per saved decision and offer."""
    seen = set()
    prices = []
    saves = [row for row in live if row.active and row.decision]
    for row in reversed(saves[-HALF_LIFE:]):
        if row.decision in seen or row.source in seen:
            continue
        seen.update((row.decision, row.source))
        amounts = {n for pair in row.pairs if (n := hotel_detour(pair)) is not None}
        if len(amounts) == 1:
            prices.append(amounts.pop())
    return prices


def _bounds(prices):
    return max((p for p in prices if p > 0), default=0), min((-p for p in prices if p < 0), default=0)


def _overnight_range(live):
    low, high = _bounds(saved_hotel_detours(live))
    return (low, high) if 0 < low < high else None


def _hotel_minutes(prices):
    """Posterior median for a one-night tradeoff, in driving minutes.

    A save gives noisy directional evidence about a threshold. Start
    at 45 minutes, with one standard deviation covering a halving or
    doubling. Integrate the log-normal prior in minute buckets. Allow
    a 5% exception rate so no price is ruled out by an isolated choice.
    These are modeling assumptions, not measured traveler frequencies.
    """
    thresholds = np.arange(0.5, 7 * 720)  # Same seven-day horizon as RouteContrast.
    log_mass = -0.5 * np.log2(thresholds / _DRIVE_UNIT) ** 2 - np.log(thresholds)
    # When a traveler reverses at the same price, give the latest
    # answer one vote for ranking, even if another menu came in between.
    # The raw conflict remains visible to route_evidence.
    counts = Counter(prices)
    for age, minutes in enumerate(prices):
        if counts[minutes] == counts[-minutes] and any(abs(p) == abs(minutes) for p in prices[:age]):
            continue
        consistent = (thresholds > abs(minutes)) == (minutes > 0)
        log_mass += consistent * np.log(0.95 / 0.05) * np.exp2(-age / HALF_LIFE)
    return float(thresholds[np.searchsorted(softmax(log_mass).cumsum(), 0.5)])


def _overnight_price(weights, live):
    prices = saved_hotel_detours(live)
    low, high = _bounds(prices)
    if not prices:
        return weights[0]
    if live[0].setting is not None and all(row.setting == live[0].setting for row in live):
        # Two reversed prices alone cannot tell us which choice was an
        # exception. With more saves, let the noise model weigh the whole
        # history, without claiming a range or imposing contradictory bounds.
        inverted_pair = len(prices) == 2 and 0 < high < low
        minutes = _DRIVE_UNIT if inverted_pair else _hotel_minutes(prices)
        # Keep the ranking consistent with one-sided evidence too. If the
        # traveler switched hotels at a small detour, a second switch at a
        # larger price should not put keeping the hotel back on top between
        # them. A split at exactly the same price has no clear bound.
        if not high or low < high:
            minutes = np.clip(minutes, low + 0.5, high - 0.5 if high else None)
        return np.clip(minutes * weights[1] / _DRIVE_UNIT, *_NIGHT_BOUNDS)

    # Unscoped history can still bracket a tradeoff, without treating it
    # as evidence in any particular circumstances.
    if not 0 < low < high:
        return weights[0]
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
        info = {"setting": setting.model_dump(), "count": count, "confidence": confidence, "tradeoff": lead}
        if span := _overnight_range(reversed(choices)):
            # Observed examples, not an inferred maximum or a permanent rule.
            info["overnight"] = {"kept": span[0], "switched": span[1]}
        evidence.append(info)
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
    # Keep the tie-break for equivalent menus (allow one minute for
    # rounding). For a new hotel price use the estimated tradeoff, not
    # a nearest-neighbor vote for either side of it.
    if gap > 1 and all(saved_hotel_detours([row]) for row in recent):
        return None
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
    # Let up to three matching menus distinguish a change of mind from a
    # single exception. Older observations contribute via the general fit.
    return mass / mass.sum(), similarity * len(recent) / len(history)


def rank_routes(cards, history, setting):
    """Mix ranking predictions only. Never change options, driving times or evidence."""
    history = [row for row in history if row.active]
    weights = route_weights(history)
    scores = np.array([route_score(card, weights) for card in cards])
    if local := _local_prediction(cards, history, setting):
        nearby, weight = local
        scores = (1 - weight) * softmax(scores) + weight * nearby
    return [cards[index] for index in np.argsort(-scores, kind="stable")]
