"""A reversible per-traveler pairwise ranker for checked alternative trips.

Fit preferences for differences within the offered set. A card impression is
not a reward. A deliberate choice supersedes exploration, a save supersedes
both. Retaining bounded observations lets us retract a specific decision
and refit exactly even after a restart.
"""

from __future__ import annotations

import hashlib
import re
from itertools import combinations
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

from .california_places import INDOOR_VISITS, OUTDOOR_VISITS

HISTORY_LIMIT = 64
HALF_LIFE = 20  # new comparisons, never page views or time away
CONTEXT_SCALE = 0.45
PLACE_SCALE = 0.55
# Do not attribute a close call to taste. This margin is for inference only,
# never the feasibility check or the traveler's clock.
TIME_MARGIN = 15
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


class TripSetting(BaseModel):
    """The circumstances of one decision. No names, dates or free-form text."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    weather: Weather | None = None
    family: bool = False
    rushed: bool = False

    @property
    def ordinary(self):
        return not (self.weather or self.family or self.rushed)

    def same_party_and_time(self, other):
        other = other or TripSetting()
        return self.family == other.family and self.rushed == other.rushed

    def label(self, zh=False):
        contexts = []
        if self.weather == "rain":
            contexts.append("下雨时" if zh else "in rain")
        elif self.weather == "sun":
            contexts.append("晴天" if zh else "in sunshine")
        if self.family:
            contexts.append("和家人出行时" if zh else "with family")
        if self.rushed:
            contexts.append("时间紧时" if zh else "when time is tight")
        return ("、" if zh else " · ").join(contexts) or ("平时" if zh else "on everyday trips")


# A definite travel situation is different from a place name (Family Museum),
# a wish (family-friendly), a hard deadline, or a restriction on remembering.
_FAMILY = (
    r"\b(?:(?:we(?:['’]re| are)|i(?:['’]m| am)) (?:(?:travell?ing|going|here) )?"
    r"(?:as a family|with (?:my |our |the )?(?:family|kids|children|parents))|"
    r"(?:my|our) (?:kids|parents|family|children) (?:are|is) (?:coming|with (?:us|me)))\b"
    r"|(?:我[们們]?|[这這]次)?(?:带着?|帶著?|和|跟)(?:家人|孩子|小孩|父母|爸[妈媽])(?:一起)?(?:出行|旅行|同行|去)?"
)
_RUSH = (
    r"\b(?:(?:we(?:['’]re| are)|i(?:['’]m| am)) (?:short on time|in a (?:rush|hurry)|"
    r"on a tight schedule|pressed for time)|time is (?:short|tight)|we (?:only )?have limited time)\b"
    r"|(?:我[们們]?)?(?:[时時][间間](?:有[点點]|很|比[较較])?(?:[紧緊]|有限|不多|不[够夠])|赶时间|趕時間)"
)
# Capture the constraint for learning without stripping it from the request
# that must still enforce the actual time budget.
_SHORT_WINDOW = re.compile(
    r"\b(?:we|i) (?:only have|have (?:only|just)) (?:\d+|one|two|three|four|five|six) (?:hours?|hrs?|minutes?)\b"
    r"|(?:只有|只[剩有]下?|就剩)\s*[一二三四五六七八九十兩两\d]+\s*(?:小[时時]|分[钟鐘])",
    re.I,
)
_SETTING = re.compile(rf"(?P<family>{_FAMILY})|(?P<rushed>{_RUSH})", re.I)
# Remove only a complete, standalone introduction for the deterministic
# comparison and fact shortcuts. Keep other clauses, especially numeric limits.
_INTRO = re.compile(
    rf"^(?:(?:{_FAMILY}|{_RUSH}|(?:it(?:['’]s| is) (?:raining|rainy|sunny)(?: here)?|(?:[这這][里裡]|今天)?(?:在)?下雨了?|今天是?晴天))"
    r"\s*[,，。.!！]\s*){1,3}",
    re.I,
)
_AMBIGUOUS_SETTING = re.compile(
    r"\b(?:yesterday|last (?:time|week|trip|year)|without (?:my |the |our )?(?:family|kids|parents)|"
    r"not (?:with|travell?ing)|no rush|not in a (?:rush|hurry)|family[- ]friendly|"
    r"(?:will|does|might|could|did) it rain|is it (?:rainy|raining|sunny)|"
    r"don['’]t (?:learn|remember)|do not (?:learn|remember)|just this once|for someone else)\b|"
    r"上次|昨天|去年|(?:不|沒|没)(?:跟|带|帶|和|赶|趕)|[时時][间間]不[紧緊]|"
    r"(?:会|會|是不是|是否)下雨|[别別][记記]住|不要[记記]住|[仅僅只就][这這]一[次趟]",
    re.I,
)


def without_setting_intro(message):
    return _INTRO.sub("", message.strip(), count=1)


def trip_setting(message, history=()):
    """An explicit situation on this turn or one immediate follow-up only."""

    def read(text):
        weather = weather_scenario(text)
        if weather == "ambiguous" or _AMBIGUOUS_SETTING.search(text):
            return None
        cues = {match.lastgroup for match in _SETTING.finditer(text)}
        return TripSetting(
            weather=weather, family="family" in cues, rushed="rushed" in cues or bool(_SHORT_WINDOW.search(text))
        )

    now = read(message)
    if now is not None and now.ordinary and history:
        turn = history[-1]
        event = turn.preference_event or {}
        # A read-only reply may keep an earlier menu visible via comparison_ref.
        # Only new offers, picks and one-off choices close the preceding context.
        if turn.state == "completed" and not (
            event.get("routes")
            or event.get("indoor")
            or event.get("choice_index") is not None
            or event.get("temporary_choice")
        ):
            return read(turn.user_message)
    return now


class ScopedChoice(BaseModel):
    """Only persist the coarse setting alongside a verified comparison."""

    model_config = ConfigDict(extra="forbid", strict=True)
    setting: TripSetting | None = None

    @model_serializer(mode="wrap")
    def serialize_choice(self, handler):
        data = handler(self)
        if self.setting is None:
            data.pop("setting", None)
        return data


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


TOPIC_LABELS = {
    "art": ("art galleries", "艺术展览"),
    "science": ("science exhibits", "科学展览"),
    "maritime": ("maritime exhibits", "海事展览"),
    "history": ("historic sites and museums", "历史景点和博物馆"),
    "animation": ("animation exhibits", "动画展览"),
    "nature": ("nature stops", "自然景点"),
    "coast": ("coastal stops", "海岸景点"),
    "culture": ("cultural stops", "人文景点"),
    "hiking": ("hikes", "徒步"),
    "museum": ("museums", "博物馆"),
}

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


def choice_topic(theme):
    if theme == "historical":
        return "history"
    return theme if theme in TOPICS else "other"


def sourced_topic(tags):
    """Use an unambiguous, known exhibit tag when the public source says 'other'."""
    labels = {tag.strip().casefold() for tag in tags}
    topics = [name for name, aliases in THEMES.items() if labels.intersection([name, *aliases])]
    return topics[0] if len(topics) == 1 else "other"


def _shelter(key, tags=()):
    if key in INDOOR_VISITS or "indoor" in tags:
        return True
    if "outdoor" in tags or key in OUTDOOR_VISITS:
        return False
    # A missing indoor tag is not proof of an outdoor experience.
    return None


class Arm(BaseModel):
    """Only a public place fingerprint and a fixed label leave the chat."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    key: str = Field(pattern=r"^[a-f0-9]{24}$")
    indoor: bool | None = None
    topic: str = Field(pattern="^(" + "|".join(TOPICS) + "|other)$")

    @classmethod
    def from_point(cls, point):
        key = point["place_id"]
        theme = point.get("theme")
        if key in INDOOR_VISITS:
            theme = INDOOR_VISITS[key][0]
        elif key.startswith("web_") and theme in {None, "other"}:
            theme = sourced_topic(point["place_categories"])
        if not theme:
            tags = {t.casefold() for t in point["place_categories"]}
            if "historical" in tags:
                tags.add("history")
            theme = next((t for t in TOPICS if t in tags), None)
        return cls(
            key=_key(key),
            topic=choice_topic(theme),
            indoor=_shelter(key, point.get("place_categories", ())),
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
    transfer: list[float] | None = None

    @model_validator(mode="after")
    def valid(self):
        distributions = list(self.probabilities.values())
        if self.transfer is not None:
            distributions.append(self.transfer)
        if (
            self.matching_picks > self.prior_picks
            or set(self.probabilities) not in (set(PREDICTORS), {*PREDICTORS, TIMED_MODEL})
            or self.size not in (2, 3)
            or any(
                len(p) != self.size or not all(0 <= v <= 1 for v in p) or abs(sum(p) - 1) > 0.000002
                for p in distributions
            )
        ):
            raise ValueError("invalid_pick_prediction")
        return self

    @property
    def size(self):
        return len(self.probabilities["context"])


def card_arm(row):
    return Arm(
        key=_key(row.parameters.focus_id),
        topic=choice_topic(row.theme),
        indoor=True if hasattr(row.parameters, "indoor_id") else _shelter(row.parameters.focus_id),
    )


def offered_arms(offer):
    # A forced choice and rescheduling the same stop reveal no place preference.
    if offer.temporary:
        return []
    arms = [card_arm(row) for row in offer.alternatives]
    return arms if len(set(arms)) >= 2 and not all(arm.topic == "keep" for arm in arms) else []


def drive_gaps(offer):
    """Rounded day minutes relative to the fastest card. No route or absolute time."""
    times = [card.drive for card in offer.alternatives]
    fastest = min(times)
    return [t - fastest for t in times]


class Conditions(BaseModel):
    """Only the relative tradeoffs of the checked cards survive the chat."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    near_limit: bool
    active_gap: int = Field(ge=0)
    outlook: Literal["unknown", "alert", "clear"]

    def confound(self, other, drive_saving):
        if self.near_limit or other.near_limit or other.active_gap - self.active_gap >= TIME_MARGIN:
            return "time"
        if self.outlook != other.outlook:
            return "forecast"
        return "time" if drive_saving is not None and drive_saving >= TIME_MARGIN else None

    @classmethod
    def from_card(cls, card, fastest):
        p = card.parameters
        drive_limit = min(p.max_daily_drive_minutes, p.day_drive_limit or 1440)
        return cls(
            near_limit=(
                card.changed_minutes is not None
                or card.moved_to is not None
                or (p.day_time_limit is not None and p.day_time_limit - card.active <= TIME_MARGIN)
                or drive_limit - card.drive <= TIME_MARGIN
            ),
            active_gap=card.active - fastest,
            outlook="alert" if card.issues else "unknown" if card.chance is None else "clear",
        )


class TripChoice(ScopedChoice):
    source: str = Field(pattern=r"^copilot_turn_[a-f0-9]{32}$")
    flexible: bool
    weather: Weather | None = None
    arms: list[Arm] = Field(min_length=2, max_length=3)
    drive_gaps: list[int] = Field(default_factory=list, max_length=3)
    conditions: list[Conditions] = Field(default_factory=list, max_length=3)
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
            or (
                self.conditions
                and (
                    not self.drive_gaps
                    or len(self.conditions) != len(self.arms)
                    or min(c.active_gap for c in self.conditions) != 0
                )
            )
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
        fastest = min(card.active for card in offer.alternatives)
        return cls(
            source=source,
            flexible=offer.flexible,
            arms=arms,
            weather=offer.weather,
            setting=offer.setting,
            prediction=offer.prediction,
            drive_gaps=drive_gaps(offer),
            conditions=[Conditions.from_card(card, fastest) for card in offer.alternatives],
        )

    def indices(self):
        if self.undone:
            return []
        if self.pick is not None:
            return [self.pick]
        return self.opened if len(self.opened) < len(self.arms) else []

    def contrast(self, chosen, other):
        """What can this particular pair distinguish? Never infer a motive."""
        if self.by_drive:
            return "drive"
        saving = self.drive_gaps[other] - self.drive_gaps[chosen] if self.drive_gaps else None
        if self.conditions:
            a, b = self.conditions[chosen], self.conditions[other]
            if reason := a.confound(b, saving):
                return reason
        elif saving is not None and saving >= TIME_MARGIN:
            return "time"
        if self.weather:
            settings = {self.arms[chosen].indoor, self.arms[other].indoor}
            if None in settings:
                return "forecast"
            if len(settings) > 1:
                return "setting"
        return "place"

    def pairs(self):
        seen = self.indices()
        return [(i, j, self.contrast(i, j)) for i in seen for j in range(len(self.arms)) if j not in seen]

    def limited_by(self):
        reasons = {reason for _, _, reason in self.pairs()}
        if "place" in reasons or "drive" in reasons:
            return None
        return next((s for s in ("setting", "time", "forecast") if s in reasons), None)

    def contributes(self):
        return bool(self.indices()) and self.limited_by() not in {"time", "forecast"}


class ChoiceModel:
    """Pairwise ridge posterior with a small uncertainty bonus for ranking."""

    def __init__(self, history, weather: Weather | None = None, *, pooled=False, controlled=False):
        # Independent posteriors. A rainy decision cannot change the sunny
        # model's place coefficients, drive preference, uncertainty or age.
        self.weather = weather
        self.controlled = controlled
        self.include_indoor = pooled or bool(weather)
        self.observed = [row for row in history if (pooled or row.weather == weather) and row.indices()]
        self.held = {}
        self.samples = []
        for row in self.observed:
            if controlled and (key := row.limited_by()):
                self.held[key] = self.held.get(key, 0) + 1
                if key != "setting":
                    # An inconclusive decision must not age other evidence.
                    continue
            self.samples.append(row)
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
            # Split one reward between pairs. Pooling the other arms into
            # a single mean hides reversals when a third arm is never chosen.
            pairs = row.pairs()
            weight = WEIGHTS[row.via] * np.exp2(-age / HALF_LIFE) / len(pairs)
            for i, j, reason in pairs:
                if controlled and reason in {"time", "forecast"}:
                    continue
                delta = x[i] - x[j]
                if controlled and reason == "setting":
                    # Shelter can explain this pair. Neither the topic nor
                    # the identity of either stop gets positive/negative credit.
                    delta[:-2] = 0
                design.append(delta)
                weights.append(weight)
        z, w = np.array(design), np.array(weights)
        self.contrasts, self.weights = z, w
        self.precision = np.eye(z.shape[1]) + (z.T * w) @ z
        self.theta = np.linalg.solve(self.precision, z.T @ w)
        self.drive_weight = float(self.theta[-1])

    def features(self, arms, flexible):
        return np.array([self._features(a, flexible) for a in arms])

    @classmethod
    def for_trip(cls, history, weather):
        """Production models and their frozen pre-display prediction share the same evidence rules."""
        scopes = (None, weather) if weather else (None,)
        return [model for scope in scopes if (model := cls(history, scope, controlled=True)).samples]

    def _features(self, arm, flexible):
        # A shared theme transfers to unseen places. Separate context and
        # identity terms keep a single venue or a time crunch from dominating.
        n = len(TOPICS)
        x = np.zeros(3 * n + len(self.slot) + 2)
        # Within an indoor-only menu this column cancels in every contrast.
        if self.include_indoor and arm.indoor is not None:
            x[-2] = int(arm.indoor) - (0.5 if self.controlled else 0)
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

    def support(self, point):
        """Explain only positive transferable terms, never a person's motive."""
        arm = Arm.from_point(point)
        if arm.topic in TOPICS and self.theta[TOPICS.index(arm.topic)] > 0:
            return "topic"
        if self.weather and arm.indoor is not None and self.theta[-2] * (int(arm.indoor) - 0.5) > 0:
            return "indoor" if arm.indoor else "outdoor"
        return None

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
        if not self.observed:
            return {}
        counts = {k: sum(row.via == k for row in self.observed) for k in WEIGHTS}
        result = {"counts": counts, "themes": []}
        if self.held:
            result["limited"] = self.held
        if not self.samples:
            return result
        topics = [t for i, t in enumerate(TOPICS) if self.theta[i] > 0.16 and t != "keep"]
        topics.sort(key=lambda t: -self.theta[TOPICS.index(t)])
        result["themes"] = topics[:3]
        if self.theta[-2] > 0.16:
            result["indoors"] = True
        elif self.theta[-2] < -0.16:
            result["outdoors"] = True
        return result


def topic_uncertainty(history, weather):
    """Marginal posterior covariance for interests that can travel to a new place."""
    size = len(TOPICS)
    models = ChoiceModel.for_trip(history, weather)
    if not models:
        return np.eye(size)
    # A new observation will update only its own weather scope. General
    # evidence still matters when deciding whether to offer a comparison.
    covariance = []
    for m in models:
        columns = np.eye(len(m.theta), size)
        covariance.append(np.linalg.solve(m.precision, columns)[:size])
    return np.mean(covariance, axis=0)


def comparable_topics(cards, weather):
    """Prospective pairs must teach a topic in *both* directions of the choice."""
    arms = [card_arm(c) for c in cards]
    conditions = [Conditions.from_card(c, 0) for c in cards]
    for i, j in combinations(range(len(cards)), 2):
        a, b = arms[i], arms[j]
        ca, cb = conditions[i], conditions[j]
        if (
            a.key != b.key
            and a.topic != b.topic
            and a.topic in TOPIC_LABELS
            and b.topic in TOPIC_LABELS
            and not ca.confound(cb, cards[j].drive - cards[i].drive)
            and not cb.confound(ca, cards[i].drive - cards[j].drive)
            and (not weather or (a.indoor is not None and a.indoor == b.indoor))
        ):
            yield i, j, a.topic, b.topic


def _topic_gain(a, b, covariance, reuse):
    # Expected reduction of topic variances from one ridge observation
    # (Sherman-Morrison). Weight future uses without letting one city dominate.
    x, y = TOPICS.index(a), TOPICS.index(b)
    v = covariance[:, x] - covariance[:, y]
    return np.dot(v * v, reuse) / (1 / WEIGHTS["chat"] + v[x] - v[y])


def _reuse_weights(transferable):
    return np.array([2 - 1 / (1 + transferable[t]) for t in TOPICS])


def early_contrast(pool, covariance, transferable):
    """Pick one close peer to check earlier, without predicting road feasibility."""
    if len(pool) <= 3 or covariance is None or any(p.get("source") or p.get("fallback") for p in pool[:3]):
        return None
    anchors = {choice_topic(item["theme"]) for item in pool[:2]}
    reuse = _reuse_weights(transferable)

    def gain(item):
        topic = choice_topic(item["theme"])
        if topic in anchors or topic not in TOPIC_LABELS:
            return 0.0
        return sum(_topic_gain(a, topic, covariance, reuse) for a in sorted(anchors) if a in TOPIC_LABELS)

    third = pool[2]
    if third["theme"] == "coast":
        return None
    best = gain(third)
    selected = None
    for item in pool[3:5]:
        if (
            not item.get("other_days")
            or item.get("fallback")
            or item.get("fit")
            or item.get("feedback")
            or item.get("source")
            or ("indoor" in item.get("place_categories", ())) != ("indoor" in third.get("place_categories", ()))
            or (item.get("weather") or {}).get("issues") != (third.get("weather") or {}).get("issues")
            or bool(item.get("weather")) != bool(third.get("weather"))
            or item["score"] < third["score"] - TIME_MARGIN / 540
        ):
            continue
        if (value := gain(item)) > best + 1e-9:
            best, selected = value, item
    return selected


def comparison_menu(ranked, covariance, weather, transferable):
    """Keep the best route. Use closely matched, checked peers to resolve uncertainty."""
    if covariance is None or len(ranked) <= 3:
        return ranked[:3]
    scores, cards = zip(*ranked, strict=True)
    # Preserve the shortest original drive and any indoor/outdoor choice.
    # A fourth probe must not take away a useful option to save time.
    fixed = {0, min(range(3), key=lambda i: cards[i].drive)}
    if weather:
        for setting in (True, False):
            matches = [i for i in range(3) if card_arm(cards[i]).indoor is setting]
            if matches:
                fixed.add(matches[0])
    gains = {}
    reuse = _reuse_weights(transferable)
    for i, j, a, b in comparable_topics(cards, weather):
        gains[i, j] = (frozenset((a, b)), _topic_gain(a, b, covariance, reuse))

    def value(group):
        # Repeating one contrast on two cards adds no new question.
        contrasts = dict(gains[pair] for pair in combinations(group, 2) if pair in gains)
        return sum(contrasts.values())

    selected = (0, 1, 2)
    best = value(selected)
    for j in (1, 2):
        if not fixed.issubset({0, j}):
            continue
        for k in range(3, len(cards)):
            # Change at most one card. Compare the new card with the one
            # it would displace, including the normal driving penalty.
            trial = (0, j, k)
            if scores[k] < scores[3 - j] - TIME_MARGIN / 540:
                continue
            if (gain := value(trial)) > best + 1e-9:
                best, selected = gain, trial
    return [ranked[i] for i in selected]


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
