"""A reversible per-traveler pairwise ranker for checked alternative trips.

Fit preferences for differences within the offered set. A card impression is
not a reward. A deliberate choice supersedes exploration, a save supersedes
both. Retaining bounded observations lets us retract a specific decision
and refit exactly even after a restart.
"""

from __future__ import annotations

import hashlib
import re
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .trip_planning import INDOOR_VISITS

HISTORY_LIMIT = 64
HALF_LIFE = 20  # new comparisons, never page views or time away
CONTEXT_SCALE = 0.45
PLACE_SCALE = 0.55
Weather = Literal["rain", "sun"]

# Only use the traveler's own scenario. This never supplies a forecast or
# authorizes an outdoor stop. Ambiguous cases should teach neither model.
_RAIN = re.compile(
    r"\b(?:rain(?:y|s|ing|fall)?|showers?|drizzl(?:e|ing)|wet weather)\b|下雨|雨[天季日中]|[大中小阵陣]雨", re.I
)
_SUN = re.compile(
    r"\b(?:sunny|sunshine|sunny spells|clear skies|sun is (?:out|shining))\b|晴[天朗日]|[阳陽]光|出太[阳陽]", re.I
)
_NEGATED = re.compile(
    r"\b(?:no|not|without|isn['’]t|won['’]t|doesn['’]t|avoid|instead of)\s+(?:(?:be|any|the|going to|more|expect|chance of)\s+)*$"
    r"|[不沒没無无非](?:是|會|会|有|再|想要|想)?$",
    re.I,
)


def weather_scenario(text):
    """Return a single planning scenario, or abstain from ambiguous evidence."""
    found = set()
    for label, pattern in (("rain", _RAIN), ("sun", _SUN)):
        for match in pattern.finditer(text):
            if _NEGATED.search(text[: match.start()]) or re.search(
                r"\b(?:yesterday|last (?:week|trip|time|year))\b|昨天|上次|去年", text, re.I
            ):
                return "ambiguous"
            found.add(label)
    return "ambiguous" if len(found) > 1 else next(iter(found), None)


# Inverse noise weights for one observed comparison. These are conservative
# priors, not probabilities of satisfaction or claims about user intent.
WEIGHTS = {"preview": 0.10, "map": 0.28, "chat": 0.50, "save": 1.0}
TOPICS = (
    "science",
    "art",
    "maritime",
    "animation",
    "history",
    "coast",
    "nature",
    "culture",
    "museum",
    "hiking",
    "keep",
)


# Match the specific taste in its original language. Never count a preference
# for a particular kind of museum as a preference for every museum.
THEMES = {
    "art": (
        "art museum",
        "art gallery",
        "art galleries",
        "美术馆",
        "美術館",
        "艺术馆",
        "藝術館",
        "艺术展",
        "藝術展",
        "画廊",
        "畫廊",
    ),
    "science": ("science museum", "科学馆", "科學館", "科技馆", "科技館"),
    "nature": ("natural history museum", "自然历史博物馆", "自然歷史博物館", "自然史博物馆", "自然史博物館"),
    "history": ("history museum", "历史博物馆", "歷史博物館"),
    "maritime": ("maritime museum", "海事博物馆", "海事博物館"),
    "animation": ("animation museum", "动画博物馆", "動畫博物館"),
}


def _key(place_id):
    return hashlib.sha256(place_id.encode()).hexdigest()[:24]


def _topic(theme):
    if theme == "historical":
        return "history"
    return theme if theme in TOPICS else "other"


class Arm(BaseModel):
    """Only a public place fingerprint and a fixed label leave the chat."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    key: str = Field(pattern=r"^[a-f0-9]{24}$")
    indoor: bool = False
    topic: str = Field(pattern="^(" + "|".join(TOPICS) + "|other)$")

    @classmethod
    def from_point(cls, point):
        key = point["place_id"]
        theme = point.get("theme")
        if key in INDOOR_VISITS:
            theme = INDOOR_VISITS[key][0]
        if not theme:
            tags = {t.casefold() for t in point["place_categories"]}
            if "historical" in tags:
                tags.add("history")
            theme = next((t for t in TOPICS if t in tags), None)
        return cls(
            key=_key(key),
            topic=_topic(theme),
            indoor=key in INDOOR_VISITS or "indoor" in point.get("place_categories", ()),
        )


PREDICTORS = ("pooled", "context", "pairwise", "bayesian", "thompson", "slate", "blend")
TIMED_MODEL = "drive_repeat"


class PickPrediction(BaseModel):
    """Private, pre-display estimates. No user, chat, location or outcome fields."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    version: Literal[1] = 1
    prior_picks: int = Field(ge=0, le=HISTORY_LIMIT)
    matching_picks: int = Field(ge=0, le=HISTORY_LIMIT)
    probabilities: dict[str, list[float]] = Field(max_length=len(PREDICTORS) + 1)

    @model_validator(mode="after")
    def valid(self):
        if (
            self.matching_picks > self.prior_picks
            or set(self.probabilities) not in (set(PREDICTORS), {*PREDICTORS, TIMED_MODEL})
            or self.size not in (2, 3)
            or any(
                len(p) != self.size or not all(0 <= v <= 1 for v in p) or abs(sum(p) - 1) > 0.000002
                for p in self.probabilities.values()
            )
        ):
            raise ValueError("invalid_pick_prediction")
        return self

    @property
    def size(self):
        return len(self.probabilities["context"])


def offered_arms(offer):
    # A forced choice and rescheduling the same stop reveal no place preference.
    if offer.temporary:
        return []
    arms = [
        Arm(key=_key(row.parameters.focus_id), topic=_topic(row.theme), indoor=hasattr(row.parameters, "indoor_id"))
        for row in offer.alternatives
    ]
    return arms if len(set(arms)) >= 2 and not all(arm.topic == "keep" for arm in arms) else []


def drive_gaps(offer):
    """Rounded day minutes relative to the fastest card. No route or absolute time."""
    times = [card.drive for card in offer.alternatives]
    fastest = min(times)
    return [t - fastest for t in times]


class TripChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source: str = Field(pattern=r"^copilot_turn_[a-f0-9]{32}$")
    flexible: bool
    weather: Weather | None = None
    arms: list[Arm] = Field(min_length=2, max_length=3)
    drive_gaps: list[int] = Field(default_factory=list, max_length=3)
    prediction: PickPrediction | None = None
    opened: list[int] = Field(default_factory=list, max_length=3)
    operation: str | None = Field(default=None, pattern=r"^operation_[a-f0-9]{32}$")
    pick: int | None = None
    by_drive: bool = False
    via: Literal["preview", "map", "chat", "save"] = "preview"
    decision: str | None = Field(default=None, pattern=r"^decision_[a-f0-9]{32}$")
    undone: bool = False

    @model_validator(mode="after")
    def valid(self):
        if (
            len(set(self.opened)) != len(self.opened)
            or any(not 0 <= i < len(self.arms) for i in self.opened)
            or (self.pick is not None and not 0 <= self.pick < len(self.arms))
            or (self.pick is None) != (self.via == "preview")
            or (self.by_drive and self.via not in {"chat", "save"})
            or (self.decision is not None) != (self.via == "save")
            or (self.undone and not self.decision)
            or (self.drive_gaps and (len(self.drive_gaps) != len(self.arms) or min(self.drive_gaps) != 0))
            or (self.prediction and TIMED_MODEL in self.prediction.probabilities and not self.drive_gaps)
            or (self.prediction is not None and self.prediction.size != len(self.arms))
        ):
            raise ValueError("invalid_trip_choice")
        return self

    @classmethod
    def from_offer(cls, source, offer):
        arms = offered_arms(offer)
        if not arms:
            return None
        return cls(
            source=source,
            flexible=offer.flexible,
            arms=arms,
            weather=offer.weather,
            prediction=offer.prediction,
            drive_gaps=drive_gaps(offer) if offer.prediction else [],
        )

    def indices(self):
        if self.undone:
            return []
        if self.pick is not None:
            return [self.pick]
        return self.opened if len(self.opened) < len(self.arms) else []


class ChoiceModel:
    """Pairwise ridge posterior with a small uncertainty bonus for ranking."""

    def __init__(self, history, weather: Weather | None = None, *, pooled=False):
        # Independent posteriors. A rainy decision cannot change the sunny
        # model's place coefficients, drive preference, uncertainty or age.
        self.weather = weather
        self.include_indoor = pooled or bool(weather)
        self.samples = [row for row in history if (pooled or row.weather == weather) and row.indices()]
        self.drive_weight = 0.0
        if not self.samples:
            return
        self.slot = {key: i for i, key in enumerate(dict.fromkeys(a.key for row in self.samples for a in row.arms))}
        design, weights = [], []
        for age, row in enumerate(reversed(self.samples)):
            x = self.features(row.arms, row.flexible)
            seen = row.indices()
            if row.by_drive:
                # A unique shortest drive reveals a tradeoff, not a venue
                # preference. Fit an independent binary feature for it.
                x.fill(0)
                x[seen[0], -1] = 1
            other = [i for i in range(len(x)) if i not in seen]
            # Split one reward between pairs. Pooling the other arms into
            # a single mean hides reversals when a third arm is never chosen.
            weight = WEIGHTS[row.via] * np.exp2(-age / HALF_LIFE) / (len(seen) * len(other))
            for i in seen:
                for j in other:
                    design.append(x[i] - x[j])
                    weights.append(weight)
        z, w = np.array(design), np.array(weights)
        self.contrasts, self.weights = z, w
        self.precision = np.eye(z.shape[1]) + (z.T * w) @ z
        self.theta = np.linalg.solve(self.precision, z.T @ w)
        self.drive_weight = float(self.theta[-1])

    def features(self, arms, flexible):
        return np.array([self._features(a, flexible) for a in arms])

    def _features(self, arm, flexible):
        # A shared theme transfers to unseen places. Separate context and
        # identity terms keep a single venue or a time crunch from dominating.
        n = len(TOPICS)
        x = np.zeros(3 * n + len(self.slot) + 2)
        # Within an indoor-only menu this column cancels in every contrast.
        if self.include_indoor and arm.indoor:
            x[-2] = 1
        if arm.topic in TOPICS:
            i = TOPICS.index(arm.topic)
            x[i] = 1
            if flexible is not None:
                x[n * (1 + int(flexible)) + i] = CONTEXT_SCALE
        if arm.key in self.slot and arm.topic != "keep":
            x[3 * n + self.slot[arm.key]] = PLACE_SCALE
        return x

    def predict(self, points):
        x = np.array([self._features(Arm.from_point(p), p.get("choice_context")) for p in points])
        return self.estimates(x)

    def estimates(self, x):
        # A smooth cap preserves ordering even for well-established choices.
        # The log-odds contribution stays below an explicit preference (1.15).
        mean = np.tanh(1.65 * (x @ self.theta))
        variance = (x * np.linalg.solve(self.precision, x.T).T).sum(axis=1)
        # Center the bonus on the unobserved prior. Unrelated candidates
        # remain untouched, including candidates with no recognized tags.
        reduction = np.maximum(0, (x * x).sum(axis=1) - variance)
        prior = 1 + CONTEXT_SCALE**2 + PLACE_SCALE**2
        bonus = 0.025 * (np.sqrt(np.clip(1 - reduction / prior, 0, 1)) - 1)
        return mean, bonus

    def summary(self):
        if not self.samples:
            return {}
        counts = {k: sum(row.via == k for row in self.samples) for k in WEIGHTS}
        topics = [t for i, t in enumerate(TOPICS) if self.theta[i] > 0.16 and t != "keep"]
        topics.sort(key=lambda t: -self.theta[TOPICS.index(t)])
        result = {"counts": counts, "themes": topics[:3]}
        if self.theta[-2] > 0.16:
            result["indoors"] = True
        return result


def reconcile_decisions(choices, history):
    """Follow the same decision ancestry as Undo, including nested rollbacks."""
    active = set()
    known = {row["decision_id"] for row in history}
    target = None
    for row in reversed(history):
        if target and row["decision_id"] != target:
            continue
        target = None
        if row["decision_type"] == "keep_original":
            break
        if row["decision_type"] == "rollback_to_eligible_plan":
            target = row["proposal_id"]
        else:
            active.add(row["decision_id"])
    for choice in choices:
        if choice.decision in known:
            choice.undone = choice.decision not in active
