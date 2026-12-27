"""Typed requests for bounded California trip replanning."""

from __future__ import annotations

import hashlib
import re
from calendar import month_name
from datetime import date, timedelta
from decimal import Decimal
from typing import Any, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

from ..daily_limits import REST_DAY_MAX_DRIVING_MINUTES, daily_limits_for_pace, required_rest_days
from .models import CopilotContextV2, CopilotIntentV1, CopilotIntentV2, CopilotInterpretationV1, CopilotInterpretationV2

TRIP_REPLAN = "replan_trip"
BIXBY = "bixby_creek_bridge_viewpoint"
POINT_LOBOS = "point_lobos_state_natural_reserve"
_DATE_RANGE_JOINER = r"(?:[-–—]|至|到|\b(?:through|to)\b)"
_MONTH_NUMBERS = {alias.lower(): number for number, name in enumerate(month_name) if name for alias in (name, name[:3])}
_MONTH_NAMES = "|".join(sorted(_MONTH_NUMBERS, key=len, reverse=True))
CITY_ANCHORS = {
    "San Francisco": "san_francisco_international_airport",
    "Los Angeles": "los_angeles_international_airport",
}
PLACE_ALIASES = {
    "redwood_national_park": (
        "Redwood National Park",
        "Red Wood National Park",
        "Redwoods National Park",
        "Redwood National and State Parks",
        "紅木國家公園",
        "红木国家公园",
    ),
    "channel_islands": ("Channel Islands", "海峽群島", "海峡群岛"),
    "hearst_castle": ("Hearst Castle", "赫斯特城堡", "赫氏古堡", "赫斯特古堡"),
    "kings_canyon_national_park": ("Kings Canyon", "國王峽谷", "国王峡谷"),
    "yosemite_national_park": ("Yosemite", "優勝美地", "优胜美地"),
    "sequoia_national_park": ("Sequoia", "紅杉國家公園", "红杉国家公园"),
    BIXBY: ("Bixby", "比克斯比大橋", "比克斯比大桥"),
    POINT_LOBOS: ("Point Lobos", "羅伯斯角", "罗伯斯角"),
    "pfeiffer_big_sur_state_park": ("Pfeiffer Big Sur",),
}
TRIP_PLACE_IDS = frozenset(PLACE_ALIASES) | {
    "golden_gate_bridge",
    "stanford_university_main_quad",
    "stearns_wharf",
    "griffith_observatory",
    "hollywood_walk_of_fame",
    "tcl_chinese_theatre",
    "santa_barbara_county_courthouse",
}


CITY_VISITS = frozenset(
    {
        "ca_gateway_monterey",
        "ca_gateway_santa_cruz",
        "ca_gateway_san_luis_obispo",
        "ca_gateway_sacramento",
        "ca_gateway_san_diego",
        "ca_gateway_palm_springs",
    }
)
# Reviewed indoor galleries in the hash-pinned discovery catalogue. Weekday
# exclusions are a coarse filter only. No ticket or opening time is guaranteed.
SF_ACADEMY = "sf_california_academy_of_sciences"
INDOOR_VISITS = {
    "interest_poi_628faa9a926ed7e1": ("art", {0}),  # Santa Barbara Museum of Art
    "interest_poi_b53e3ac3f32496d4": ("history", {0, 1}),
    "interest_poi_f563b1efe55e2763": ("nature", set()),
    "interest_poi_681c39995fa57dba": ("science", set()),  # MOXI exhibit floors
    "osm_way_275865140": ("maritime", {2}),
    "osm_way_288340246": ("animation", {0, 1, 2}),
    "osm_way_132666336": ("history", {0, 1, 2, 3}),
    "ucb_berkeley_art_museum_and_pacific_film_archive": ("art", {0, 1}),
    "ucb_lawrence_hall_of_science": ("science", {0, 1}),
    "osm_relation_12236339": ("art", {0, 1}),
    "sf_museum_of_modern_art": ("art", {2}),
    SF_ACADEMY: ("science", set()),
}

# The original open-day pool. Extra indoor candidates need a positive match.
OPEN_DAY_STOPS = {
    "golden_gate_bridge": "coast",
    "stanford_university_main_quad": "culture",
    POINT_LOBOS: "coast",
    "stearns_wharf": "coast",
    "griffith_observatory": "science",
    "santa_barbara_county_courthouse": "history",
    "hollywood_walk_of_fame": "culture",
    "tcl_chinese_theatre": "culture",
    "yosemite_national_park": "nature",
}


def indoor_closed(stamp, theme, weekdays):
    """Coarse exclusion only. Never use it to claim a venue is open."""
    return stamp is not None and (
        stamp.weekday() in weekdays
        or (stamp.month, stamp.day) in {(12, 25), (1, 1)}
        or (theme == "nature" and (stamp.month, stamp.day) == (12, 24))
    )


PERSONAL_VISITS = (
    TRIP_PLACE_IDS | CITY_VISITS | frozenset(INDOOR_VISITS) | {"uc_berkeley", "elephant_seal", "santa_barbara"}
)


class TripPlanParameters(BaseModel):
    supported_places: ClassVar[frozenset[str]] = TRIP_PLACE_IDS
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    start_city: Literal["San Francisco", "Los Angeles"] | None = None
    coastal: bool = False
    required_place_ids: list[str] = Field(default_factory=list, max_length=8)
    excluded_place_ids: list[str] = Field(default_factory=list, max_length=8)
    avoid_regions: list[Literal["big_sur"]] = Field(default_factory=list, max_length=1)
    verify_official: bool = False
    max_daily_drive_minutes: int = Field(default=720, ge=60, le=720)

    @model_validator(mode="after")
    def coherent(self) -> TripPlanParameters:
        for values in (self.required_place_ids, self.excluded_place_ids, self.avoid_regions):
            if len(values) != len(set(values)) or any(not re.fullmatch(r"[a-z][a-z0-9_]{0,95}", v) for v in values):
                raise ValueError("trip_planning_ids_invalid")
        if set(self.required_place_ids) & set(self.excluded_place_ids):
            raise ValueError("trip_planning_required_excluded_conflict")
        discoveries = {v.place_id for v in getattr(self, "web_visits", ())}
        if not (set(self.required_place_ids) | set(self.excluded_place_ids)) <= self.supported_places | discoveries:
            raise ValueError("trip_planning_place_not_supported")
        if self.avoid_regions and not self.verify_official:
            raise ValueError("trip_planning_official_check_required")
        return self


class YosemiteExtensionParameters(TripPlanParameters):
    additional_yosemite_days: Literal[3]

    @model_validator(mode="after")
    def extension_coherent(self):
        if not self.verify_official or "yosemite_national_park" not in self.required_place_ids:
            raise ValueError("yosemite_extension_requires_official_and_original_visit")
        return self


class DatedBigSurParameters(TripPlanParameters):
    start_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")

    @model_validator(mode="after")
    def dated_route_only(self):
        start = date.fromisoformat(self.start_date)
        if start.year < 2026 or start.year > 2099:
            raise ValueError("trip_planning_start_date_invalid")
        if self.avoid_regions != ["big_sur"] or self.excluded_place_ids != [BIXBY] or self.coastal or self.start_city:
            raise ValueError("trip_planning_dated_route_unsupported")
        return self


def is_dated_big_sur_request(message: str) -> bool:
    return bool(
        re.search(r"\bBixby\b", message, re.I)
        and re.search(r"\bPoint\s+Lobos\b", message, re.I)
        and re.search(
            rf"\d{{4}}|\d{{1,2}}/\d{{1,2}}|\d{{1,2}}\s*月\s*\d{{1,2}}|\b(?:{_MONTH_NAMES})\.?\s+\d", message, re.I
        )
        and not re.search(
            r"\b(?:budget|wheelchair|accessible|if|unless|book|cancel|charge|purchase|pay)\b|預算|预算|無障礙|无障碍|如果|假如|除非|取消|付費|付费",
            message,
            re.I,
        )
    )


def dated_big_sur_dates(message: str) -> tuple[date, date | None] | None:
    """Read a single departure date or one explicit, unambiguous date range."""
    matches = list(
        re.finditer(
            r"(?<!\d)(?P<iso>\d{4}-\d{2}-\d{2})(?!\d)"
            r"|(?<!\d)(?P<zh_year>\d{4})\s*年\s*(?P<zh_month>\d{1,2})\s*月\s*(?P<zh_day>\d{1,2})(?!\d)(?:\s*日)?"
            rf"|(?<!\w)(?:(?P<slash_month>\d{{1,2}})/|(?P<month_name>{_MONTH_NAMES})\.?\s+)"
            rf"(?P<day>\d{{1,2}})(?:\s*{_DATE_RANGE_JOINER}\s*(?P<short_end>\d{{1,2}}))?"
            r"\s*[,，(（]?\s*(?P<year>\d{4})(?!\d)[)）]?",
            message,
            re.I,
        )
    )
    if not 1 <= len(matches) <= 2:
        return None
    first, last = matches[0], matches[-1]
    if len(matches) == 2 and (
        first["short_end"]
        or last["short_end"]
        or not re.fullmatch(rf"\s*{_DATE_RANGE_JOINER}\s*", message[first.end() : last.start()], re.I)
    ):
        return None
    # A preceding alternative or range endpoint without its own year cannot
    # be silently dropped just because the later endpoint is a complete date.
    if re.search(rf"\d(?:\s*日)?\s*(?:{_DATE_RANGE_JOINER}|\bor\b|或)\s*$", message[: first.start()], re.I):
        return None

    tail = message[last.end() :]
    short_end = re.match(rf"\s*{_DATE_RANGE_JOINER}\s*(\d{{1,2}})(?!\d)(?:\s*日)?(?!\s*[月/-])", tail, re.I)
    if short_end and (len(matches) == 2 or first["short_end"]):
        return None
    if short_end:
        tail = tail[short_end.end() :]
    if re.match(rf"\s*[,，]?\s*(?:{_DATE_RANGE_JOINER}|\bor\b|或)\s*(?:\d|(?:{_MONTH_NAMES})\b|$)", tail, re.I):
        return None

    try:
        dates = []
        for match in matches:
            if match["iso"]:
                dates.append(date.fromisoformat(match["iso"]))
            elif match["zh_year"]:
                dates.append(date(int(match["zh_year"]), int(match["zh_month"]), int(match["zh_day"])))
            else:
                month = (
                    _MONTH_NUMBERS[match["month_name"].lower()] if match["month_name"] else int(match["slash_month"])
                )
                dates.append(date(int(match["year"]), month, int(match["day"])))
        start = dates[0]
        end_day = first["short_end"] or (short_end[1] if short_end else None)
        end = dates[1] if len(dates) == 2 else None
        if end_day is not None:
            end = start.replace(day=int(end_day))
        return start, end
    except ValueError:
        return None


def dated_big_sur_day_counts(message: str) -> set[int | None]:
    """Read stated trip lengths without treating 'Day 5' or '第 5 天' as lengths."""
    matches = re.finditer(
        r"(第\s*)?(?:\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|fourteen|twenty-one)\b(?:\s+|-)days?\b"
        r"|(?<![\d一二兩两三四五六七八九十])(\d{1,3}|[一二兩两三四五六七八九十]{1,3})\s*天)",
        message,
        re.I,
    )
    return {_number(match[2] or match[3]) for match in matches if not match[1]}


class IndividualizedTripParameters(TripPlanParameters):
    total_days: int = Field(ge=1, le=21)
    stay_days: list[int] = Field(default_factory=list, max_length=19)
    pace: Literal["relaxed", "balanced", "active"] = "balanced"
    interests: list[Literal["nature", "culture", "coast"]] = Field(default_factory=list, max_length=3)
    profile_updates: list[Literal["pace", "interests", "max_daily_drive_minutes", "coastal"]] = Field(
        default_factory=list, max_length=4
    )

    @model_serializer(mode="wrap")
    def serialize_profile(self, handler):
        # Do not change the signed representation of an existing trip.
        data = handler(self)
        if not self.stay_days:
            data.pop("stay_days", None)
        return data

    @model_validator(mode="after")
    def unique_interests(self):
        if self.stay_days != sorted(set(self.stay_days)) or any(not 1 < d < self.total_days for d in self.stay_days):
            raise ValueError("A hotel stay needs a night before and after it")
        if len(self.interests) != len(set(self.interests)) or len(self.profile_updates) != len(
            set(self.profile_updates)
        ):
            raise ValueError("trip_planning_interests_invalid")
        return self


class WorshipVisit(BaseModel):
    """A requested stop at a public address, never a claim of entry or a service."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    day: int = Field(ge=1, le=7)
    evening: bool


class SourcedVisit(BaseModel):
    """Public evidence carried by a checked trip, independent of chat retention."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    name: str = Field(min_length=2, max_length=105)
    address: str = Field(min_length=8, max_length=160, pattern=r"^\d+ .+CA \d{5}$")
    source: str = Field(max_length=850, pattern=r"^https://[a-zA-Z0-9.-]+(?:[/?]|$)")
    checked: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    latitude: float = Field(ge=32.4, le=42.1)
    longitude: float = Field(ge=-124.6, le=-114)
    categories: list[str] = Field(min_length=2, max_length=10)
    worship: WorshipVisit | None = None

    @model_serializer(mode="wrap")
    def serialize_source(self, handler):
        # Prior signed evidence must still round-trip byte for byte.
        data = handler(self)
        if not self.worship:
            data.pop("worship", None)
        return data

    @property
    def place_id(self):
        from urllib.parse import urlsplit

        identity = "|".join([self.name.casefold(), "CA", urlsplit(self.source).hostname])
        if self.worship:
            # The same address can be a distinct visit on successive evenings.
            identity += f"|day-{self.worship.day}"
        return "web_" + hashlib.sha256(identity.encode()).hexdigest()[:20]

    def catalog_row(self):
        return dict(
            place_id=self.place_id,
            name=self.name,
            source_refs=[self.source],
            display_coordinate=dict(latitude=self.latitude, longitude=self.longitude),
            place_categories=self.categories,
            **({"worship": self.worship} if self.worship else {}),
        )


class PersonalTripParameters(IndividualizedTripParameters):
    """Start from a traveler's own brief, independently of the current trip's stops."""

    supported_places: ClassVar[frozenset[str]] = PERSONAL_VISITS
    start_city: Literal["San Francisco", "Los Angeles"]
    end_city: Literal["San Francisco", "Los Angeles"]
    total_days: int = Field(ge=1, le=7)
    visit_days: dict[str, int]
    visit_minutes: dict[str, int]
    departure_date: str | None = None
    web_visits: list[SourcedVisit] = Field(default_factory=list, max_length=8)
    # Freeze soft tradeoffs in the signed request. Replay needs no account data.
    preference_minutes: dict[str, int] = Field(default_factory=dict)
    # Signed day-specific alternatives replace, rather than add to, the base
    # costs. JSON object keys are strings on both sides of the API.
    day_preference_minutes: dict[str, dict[str, int]] = Field(default_factory=dict)

    def suggestion_ids(self):
        return set(self.preference_minutes).union(*self.day_preference_minutes.values())

    def needs_suggestions(self):
        gaps = self.total_days - len(set(self.visit_days.values())) - len(self.stay_days)
        flexible = len(self.required_place_ids) - len(self.visit_days)
        return gaps > flexible or pace_limits(self)[1] > len(self.stay_days)

    def closed_suggestion_days(self):
        start = date.fromisoformat(self.departure_date) if self.departure_date else None
        return {
            key: {
                d
                for d in range(1, self.total_days + 1)
                if key not in self.day_preference_minutes.get(str(d), self.preference_minutes)
                or (start and indoor_closed(start + timedelta(days=d - 1), *INDOOR_VISITS[key]))
            }
            for key in self.suggestion_ids() & INDOOR_VISITS.keys()
            if start or self.day_preference_minutes
        }

    @model_serializer(mode="wrap")
    def serialize_visits(self, handler):
        # Keep the exact canonical representation of existing signed trips.
        data = super().serialize_profile(handler)
        if not self.web_visits:
            data.pop("web_visits", None)
        if not self.preference_minutes:
            data.pop("preference_minutes", None)
        if not self.day_preference_minutes:
            data.pop("day_preference_minutes", None)
        return data

    @model_validator(mode="after")
    def visit_constraints(self):
        ids = self.suggestion_ids()
        if (ids or self.day_preference_minutes) and (
            type(self) is not PersonalTripParameters
            or not self.needs_suggestions()
            or not self.day_preference_minutes.keys() <= {str(d) for d in range(1, self.total_days + 1)}
            or not ids <= OPEN_DAY_STOPS.keys() | INDOOR_VISITS.keys()
            or ids & (set(self.required_place_ids) | set(self.excluded_place_ids))
            or len(ids & INDOOR_VISITS.keys()) > 3
            or any(
                not 0 < abs(v) <= 55 or (k in INDOOR_VISITS and v < 0)
                for weights in (self.preference_minutes, *self.day_preference_minutes.values())
                for k, v in weights.items()
            )
        ):
            raise ValueError("Invalid open-day preferences")
        ids = {v.place_id for v in self.web_visits}
        if len(ids) != len(self.web_visits) or not ids <= set(self.required_place_ids):
            raise ValueError("Invalid sourced visits")
        visits = [v for v in self.web_visits if v.worship]
        if len({v.worship.day for v in visits}) != len(visits) or any(
            self.visit_days.get(v.place_id) != v.worship.day or v.place_id not in self.visit_minutes for v in visits
        ):
            raise ValueError("Invalid worship visit day")
        if self.departure_date is not None:
            start = date.fromisoformat(self.departure_date)
            if (
                start.isoformat() != self.departure_date
                or start.toordinal() + self.total_days - 1 > date.max.toordinal()
            ):
                raise ValueError("Invalid California travel dates")
        if not (self.visit_days.keys() | self.visit_minutes.keys()) <= set(self.required_place_ids):
            raise ValueError("Only requested stops can have fixed days or visit times")
        if any(not 1 <= day <= self.total_days for day in self.visit_days.values()):
            raise ValueError("Visit day outside trip")
        if set(self.stay_days).intersection(self.visit_days.values()):
            raise ValueError("A stay at the hotel cannot also have a visit")
        for place, minutes in self.visit_minutes.items():
            fixed = {"channel_islands": 480, "redwood_national_park": 90}.get(place)
            if not 15 <= minutes <= 480 or (fixed and minutes != fixed) or (place == "hearst_castle" and minutes < 180):
                raise ValueError("Unsupported visit duration")
        return self


class CheckedTripParameters(PersonalTripParameters):
    """Bind a checked alternative to its visit day, route limits and overnight stops."""

    day_drive_limit: int | None = Field(ge=1, le=1440)
    day_time_limit: int | None = Field(ge=1, le=1440)
    every_day: bool
    # These are catalogue keys only. The solver rejects anything outside its hotel pool.
    overnight_ids: list[str] = Field(max_length=6)

    @model_validator(mode="after")
    def check_choice(self):
        if (
            self.visit_days.keys() != set(self.required_place_ids)
            or self.visit_minutes.keys() != self.visit_days.keys()
            or self.focus_id not in self.visit_days
            or self.overnight_ids
            and len(self.overnight_ids) != self.total_days - 1
        ):
            raise ValueError("Invalid checked alternative")
        return self


class IndoorTripParameters(CheckedTripParameters):
    indoor_id: str

    @property
    def focus_id(self):
        return self.indoor_id

    @model_validator(mode="after")
    def indoor_venue(self):
        if self.indoor_id not in INDOOR_VISITS and self.indoor_id not in {
            v.place_id for v in self.web_visits if not v.worship
        }:
            raise ValueError("Invalid indoor alternative")
        return self


class DayFitParameters(CheckedTripParameters):
    """A checked day can also keep its original stops or use outdoor ones."""

    timed_id: str

    @property
    def focus_id(self):
        return self.timed_id

    @model_validator(mode="after")
    def requires_budget(self):
        if self.day_drive_limit is None and self.day_time_limit is None:
            raise ValueError("Missing day limit")
        return self


class MapVisit(BaseModel):
    """A requested visit. Only the router can supply the road access point."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    name: str = Field(min_length=1, max_length=120)
    latitude_e6: int = Field(ge=32_000_000, le=42_100_000)
    longitude_e6: int = Field(ge=-125_000_000, le=-114_000_000)
    minutes: int = Field(ge=15, le=480)
    role: Literal["attraction", "activity", "meal", "rest_stop", "scenic_stop"]

    @model_validator(mode="after")
    def clean_label(self):
        if self.name.strip() != self.name or not self.name.isprintable():
            raise ValueError("invalid_map_visit_name")
        return self

    @property
    def place_id(self):
        key = f"{self.latitude_e6},{self.longitude_e6}".encode("ascii")
        return "visit_" + hashlib.sha256(key).hexdigest()[:24]

    @property
    def point(self):
        return self.latitude_e6 / 1_000_000, self.longitude_e6 / 1_000_000


class MapTripParameters(TripPlanParameters):
    map_visits: list[MapVisit] = Field(min_length=1, max_length=4)
    locked_nights: list[int] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def distinct_visits(self):
        if self.locked_nights != sorted(set(self.locked_nights)) or any(not 1 <= d <= 20 for d in self.locked_nights):
            raise ValueError("invalid_locked_nights")
        if len({visit.place_id for visit in self.map_visits}) != len(self.map_visits):
            raise ValueError("duplicate_map_visit")
        return self


class IndividualizedMapTripParameters(MapTripParameters, IndividualizedTripParameters):
    """Preserve the personalized trip limits when a map visit joins a request."""


class ResizedMapTripParameters(MapTripParameters):
    """Change the number of days without implicitly choosing a new pace profile."""

    map_days: int = Field(ge=1, le=21)


def trip_day_count(parameters, parent):
    if isinstance(parameters, ResizedMapTripParameters):
        return parameters.map_days
    if isinstance(parameters, IndividualizedTripParameters):
        return parameters.total_days
    return max(s["day"] for s in parent["selected_stops"]) + getattr(parameters, "additional_yosemite_days", 0)


def _accepted_limits(previous):
    """The driving cap and rest days the accepted plan was planned under (None without a profile).

    A stored profile may hold only some fields (a pace without a day count), so the limits
    follow the same rules as pace_limits without validating it as a whole request.
    """
    if not previous:
        return None
    cap = float(previous.get("max_daily_drive_minutes", 720))
    rests = 0
    if "pace" in previous:
        cap = min(cap, daily_limits_for_pace(previous["pace"]).max_daily_travel_minutes)
        if "total_days" in previous:
            rests = required_rest_days(previous["pace"], previous["total_days"])
    return cap, max(rests, len(previous.get("stay_days", ())))


def resolve_trip_profile(requested, baseline, *, parent=None):
    if isinstance(requested, PersonalTripParameters):
        return requested
    previous = baseline.get("effective_parameters", baseline.get("parameters", {}))
    accepted = _accepted_limits(previous)
    stays = previous.get("stay_days", [])
    if (
        stays
        and isinstance(requested, (IndividualizedTripParameters, ResizedMapTripParameters))
        and max(stays) >= trip_day_count(requested, parent)
    ):
        from .workspace import WorkspaceError

        raise WorkspaceError("trip_planning_stay_day_conflict", 409)
    if isinstance(requested, DatedBigSurParameters):
        # The dated swap has no pace and no trip length, so it cannot plan or check rest days.
        # A trip that was planned with rest days is not swapped under weaker rules: the
        # traveler is asked to re-plan the whole trip with the date instead.
        if accepted and accepted[1] > 0:
            from .workspace import WorkspaceError

            raise WorkspaceError("trip_planning_dated_profile_requires_clarification", 409)
        # The swap keeps the accepted days, so it keeps the driving cap they were planned under.
        if accepted and requested.max_daily_drive_minutes == 720 and accepted[0] < 720:
            return requested.model_copy(update={"max_daily_drive_minutes": int(accepted[0])})
        return requested
    if not isinstance(requested, IndividualizedTripParameters):
        updates = (["coastal"] if requested.coastal else []) + (
            ["max_daily_drive_minutes"] if requested.max_daily_drive_minutes != 720 else []
        )
        inherited = {
            key: previous[key]
            for key in ("coastal", "max_daily_drive_minutes")
            if key in previous and key not in updates
        }
        inherited["excluded_place_ids"] = sorted(
            (set(previous.get("excluded_place_ids", [])) | set(requested.excluded_place_ids))
            - set(requested.required_place_ids)
        )
        if isinstance(requested, YosemiteExtensionParameters):
            # The extension plans its added days without rest days or a pace, so a profile
            # that needs them has to be clarified instead of being dropped silently.
            if (
                previous.get("pace", "balanced") != "balanced"
                or previous.get("interests")
                or (accepted and accepted[1] > 0)
            ):
                from .workspace import WorkspaceError

                raise WorkspaceError("trip_planning_extension_profile_requires_clarification", 409)
            if accepted and "max_daily_drive_minutes" not in updates:
                inherited["max_daily_drive_minutes"] = int(
                    min(accepted[0], inherited.get("max_daily_drive_minutes", requested.max_daily_drive_minutes))
                )
            return requested.model_copy(update=inherited)
        if "total_days" not in previous:
            return requested.model_copy(update=inherited)
        profile = (
            IndividualizedMapTripParameters
            if isinstance(requested, MapTripParameters)
            else IndividualizedTripParameters
        )
        return profile.model_validate(
            {
                **requested.model_dump(exclude={"map_days"}),
                **inherited,
                "total_days": trip_day_count(requested, parent)
                if parent or isinstance(requested, ResizedMapTripParameters)
                else previous["total_days"],
                "pace": previous.get("pace", "balanced"),
                "stay_days": stays,
                "interests": previous.get("interests", []),
                "profile_updates": updates,
            }
        )
    inherited = {
        key: previous[key]
        for key in ("pace", "interests", "max_daily_drive_minutes", "coastal")
        if key in previous and key not in requested.profile_updates
    }
    if stays:
        inherited["stay_days"] = sorted(set(stays) | set(requested.stay_days))
    inherited["excluded_place_ids"] = sorted(
        (set(previous.get("excluded_place_ids", [])) | set(requested.excluded_place_ids))
        - set(requested.required_place_ids)
    )
    return type(requested).model_validate({**requested.model_dump(), **inherited})


def pace_limits(parameters):
    """The same driving and rest limits for the proposal, solver and independent check."""
    if not isinstance(parameters, IndividualizedTripParameters):
        return float(parameters.max_daily_drive_minutes), 0, REST_DAY_MAX_DRIVING_MINUTES
    limits = daily_limits_for_pace(parameters.pace)
    return (
        min(float(parameters.max_daily_drive_minutes), limits.max_daily_travel_minutes),
        max(required_rest_days(parameters.pace, parameters.total_days), len(parameters.stay_days)),
        limits.rest_day_max_driving_minutes,
    )


def planning_limits_summary(parameters, accepted_profile, *, chinese):
    requested = validate_trip_parameters(parameters)
    effective = resolve_trip_profile(requested, {"effective_parameters": accepted_profile})
    cap, rests, rest_cap = pace_limits(effective)
    # The dated stays have their own zero-driving text on the review card.
    rests = max(0, rests - len(effective.stay_days))
    if chinese:
        pace = {"balanced": "平衡", "relaxed": "輕鬆", "active": "緊湊"}[effective.pace]
        text = f"{pace}節奏，每天開車最多 {cap:g} 分鐘。"
        if rests:
            text += f"其中至少 {rests} 天是休息日，當天開車最多 {rest_cap:g} 分鐘。"
    else:
        text = f"{effective.pace.capitalize()} pace, up to {cap:g} minutes of driving per day."
        if rests:
            text += (
                f" At least {rests} rest day{'s' if rests != 1 else ''} with at most {rest_cap:g} driving minutes each."
            )
    if "max_daily_drive_minutes" in requested.profile_updates and cap < requested.max_daily_drive_minutes:
        text += (
            f"節奏限制比你設定的 {requested.max_daily_drive_minutes} 分鐘更嚴格。"
            if chinese
            else f" This pace sets a tighter limit than the {requested.max_daily_drive_minutes} minutes you requested."
        )
    return text


_NUMBER_WORDS = {
    word: n
    for n, word in enumerate(
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
        "fifteen sixteen seventeen eighteen nineteen twenty twenty-one".split(),
        start=1,
    )
}
_TRIP_NUMBER = (
    r"\d{1,3}|[一二兩两三四五六七八九]?十[一二三四五六七八九]?|[一二兩两三四五六七八九]"
    rf"|\b(?:{'|'.join(reversed(_NUMBER_WORDS))})\b"
)


def duration_only_trip_request(context, message):
    """Only a complete instruction without a destination, condition or other requirement."""
    if re.fullmatch(
        rf"(?:(?:please\s+)?(?:re)?plan\s+(?:(?:a|an|my|our)\s+)?(?:{_TRIP_NUMBER})[ -](?:day|week)\s+"
        rf"(?:itinerary|(?:road\s+)?trip)|(?:[請请]\s*)?把行程改[为為成]\s*(?:{_TRIP_NUMBER})\s*(?:天|週|周))"
        r"[.!。！]?",
        message.strip(),
        re.I,
    ):
        return trip_request_interpretation(context, re.sub(r"-week\b", " week", message, flags=re.I))
    return None


def _number(text):
    if text.isdecimal():
        return int(text)
    if text.lower() in _NUMBER_WORDS:
        return _NUMBER_WORDS[text.lower()]
    digits = {
        "零": 0,
        "一": 1,
        "二": 2,
        "兩": 2,
        "两": 2,
        "三": 3,
        "四": 4,
        "五": 5,
        "六": 6,
        "七": 7,
        "八": 8,
        "九": 9,
    }
    if "十" in text:
        left, right = text.split("十", 1)
        return digits.get(left, 1) * 10 + digits.get(right, 0)
    return digits.get(text)


def validate_trip_parameters(parameters: Any) -> TripPlanParameters:
    if type(parameters) is not dict:
        raise ValueError("trip_planning_parameters_invalid")
    model = (
        DayFitParameters
        if "timed_id" in parameters
        else IndoorTripParameters
        if "indoor_id" in parameters
        else PersonalTripParameters
        if "end_city" in parameters
        else DatedBigSurParameters
        if "start_date" in parameters
        else YosemiteExtensionParameters
        if "additional_yosemite_days" in parameters
        else IndividualizedTripParameters
        if "total_days" in parameters
        else TripPlanParameters
    )
    if "map_visits" in parameters:
        model = IndividualizedMapTripParameters if "total_days" in parameters else MapTripParameters
        if "map_days" in parameters:
            model = ResizedMapTripParameters
    parsed = model.model_validate(parameters)
    # Persisted map requests may predate night selection. Keep the original
    # signed payload intact while requiring every other canonical field.
    canonical = parsed.model_dump()
    if isinstance(parsed, MapTripParameters) and "locked_nights" not in parameters:
        canonical.pop("locked_nights")
    # Undated trips saved before the calendar have no departure field in their signed request.
    if isinstance(parsed, PersonalTripParameters) and "departure_date" not in parameters:
        canonical.pop("departure_date")
    if canonical != parameters:
        raise ValueError("trip_planning_parameters_incomplete")
    return parsed


def validate_map_revision(previous, new):
    """Retain pin identity and named requirements across explicit draft revisions."""
    from .workspace import WorkspaceError

    try:
        before, after = validate_trip_parameters(previous), validate_trip_parameters(new)
    except (TypeError, ValueError):
        raise WorkspaceError("invalid_trip_planning_parameters", 422) from None
    if not isinstance(after, MapTripParameters) or isinstance(
        before, (DatedBigSurParameters, YosemiteExtensionParameters)
    ):
        raise WorkspaceError("trip_revision_mismatch", 409)
    pins = {v.place_id: v for v in after.map_visits}
    if (
        any(
            v.place_id not in pins or v.model_copy(update={"minutes": pins[v.place_id].minutes}) != pins[v.place_id]
            for v in getattr(before, "map_visits", ())
        )
        or any(
            not set(getattr(before, k)) <= set(getattr(after, k))
            for k in ("required_place_ids", "excluded_place_ids", "avoid_regions")
        )
        or before.verify_official
        and not after.verify_official
        or before.start_city
        and before.start_city != after.start_city
        or before.coastal
        and not after.coastal
        or isinstance(before, IndividualizedTripParameters)
        and not isinstance(after, IndividualizedTripParameters)
        or isinstance(before, ResizedMapTripParameters)
        and not isinstance(after, (ResizedMapTripParameters, IndividualizedTripParameters))
    ):
        raise WorkspaceError("trip_revision_mismatch", 409)


def _reported_big_sur_closure(context: CopilotContextV2, message: str) -> CopilotInterpretationV1 | None:
    """Resolve a reported closure with an explicit exception to stop preservation."""
    request = re.fullmatch(
        r"\s*(?:我們|我们)?\s*到\s*Big\s+Sur\s*(?:的)?那天\s*(?:遇到|碰到)\s*(?:封路|道路封閉|道路封闭)[。.!！]\s*"
        r"(?:請|请)?\s*保留\s*(Pfeiffer\s+Big\s+Sur(?:\s+State\s+Park)?|Bixby(?:\s+Creek\s+Bridge(?:\s+Viewpoint)?)?)"
        r"\s*(?:以外|之外)\s*(?:其他)?\s*(?:已[訂订]好的|已安排的|所有)\s*(?:停靠點|停靠点|景點|景点)[，,]\s*"
        r"避[開开]\s*封[閉闭]路段[，,]\s*(?:給我|给我|找)\s*(?:一條|一条)?\s*(?:可以開的|可以开的|可行的)\s*替代路[線线][。.!！]?\s*",
        message,
        re.I,
    )
    if request is None:
        return None

    from .official_travel import OFFICIAL_URLS

    bixby = BIXBY
    pfeiffer = "pfeiffer_big_sur_state_park"
    exception = pfeiffer if request[1].casefold().startswith("pfeiffer") else bixby
    stops = set(context.allowed_stop_ids)
    protected = stops - {exception}
    conflict = next((stop for stop in (bixby, pfeiffer) if stop in protected), None)
    source = f"[Caltrans SR 1 路況]({OFFICIAL_URLS['highway_1']})"

    if conflict:
        label = "Bixby Creek Bridge Viewpoint" if conflict == bixby else "Pfeiffer Big Sur State Park"
        day = next(
            (row["day"] for row in context.capabilities.get("stop_positions", ()) if row["stop_id"] == conflict),
            None,
        )
        location = f"第 {day} 天的 {label}" if day is not None else label
        exception_label = "Pfeiffer Big Sur" if exception == pfeiffer else "Bixby Creek Bridge Viewpoint"
        copy = (
            f"依照你回報的封路條件，{location} 位於目前要避開的 Big Sur／SR 1 走廊內。"
            f"你只允許調整 {exception_label}，因此目前沒有符合保留條件的已驗證替代路線。"
            f"請核對 {source} 的封路端點，或明確允許替換 {label} 後再預覽。這次沒有新增草稿。"
        )
    elif exception not in stops:
        copy = (
            f"你指定可調整的景點目前不在行程裡。我會保留現有停靠點。"
            f"請核對 {source} 的封路端點，再指定要調整的停靠點。這次沒有新增草稿。"
        )
    elif not protected <= TRIP_PLACE_IDS or not len(context.allowed_days) <= len(protected) <= 8:
        copy = f"目前還不能同時驗證原有天數和所有要保留的停靠點。請先核對 {source}。這次沒有新增草稿。"
    else:
        parameters = TripPlanParameters(
            required_place_ids=sorted(protected),
            excluded_place_ids=[exception],
            avoid_regions=["big_sur"],
            verify_official=True,
        )
        day = next(
            (row["day"] for row in context.capabilities.get("stop_positions", ()) if row["stop_id"] == exception),
            None,
        )
        location = f"第 {day} 天的 Big Sur 路段" if day is not None else "Big Sur 路段"
        return CopilotInterpretationV2(
            state="proposal_ready",
            assistant_message=(
                f"我會依照你回報的封路條件處理{location}，保留其餘 {len(protected)} 個停靠點。"
                f"加入草稿並執行 Preview 後，會核對 {source} 和州立公園公告，"
                "再檢查避開 Big Sur 的道路連接。預覽可能調整每日順序或住宿安排，原訂位需另外確認。"
            ),
            intents=(CopilotIntentV2(type=TRIP_REPLAN, parameters=parameters.model_dump()),),
        )

    return CopilotInterpretationV1(
        state="unsupported",
        assistant_message=copy,
        intents=(CopilotIntentV1(type="unsupported_request"),),
    )


def _unknown_trip_destination(context, message):
    """Do not turn an unrecognized destination into a duration-only California edit."""
    names = {
        "California",
        "California coast",
        "CA",
        "SF",
        "LA",
        "Big Sur",
        "加州",
        "加利福尼亚",
        "加利福尼亞",
        "舊金山",
        "旧金山",
        "洛杉磯",
        "洛杉矶",
        "大蘇爾",
        "大苏尔",
        *CITY_ANCHORS,
        *(alias for aliases in PLACE_ALIASES.values() for alias in aliases),
        *(name for place in context.known_places for name in (place["name"], *place["aliases"])),
    }
    if re.search(
        r"日本(?=\s*(?:玩|旅|度假|行程|\d|[一二三四五六七八九十]+天))|(?:\bjapan\b)(?=\s+(?:(?:road\s+)?trip|itinerary|vacation|tour|\d))",
        message,
        re.I,
    ):
        return True
    # Match explicit trip destinations, not "change to ten days" or "go travelling".
    targets = re.findall(
        r"\b(?:trip|itinerary|holiday|vacation|travel(?:ling|ing)?|tour|journey|days?|weeks?)"
        r"\s+(?:to|in|around|through|across|of)\s+(?:the\s+)?([^\n,.!?;]+)"
        r"|\b(?:go to|fly to|visit)\s+(?:the\s+)?([^\n,.!?;]+)"
        r"|(?:前往|去|到|目的地[是為为]?)\s*([^，。！？,.;!\s]+)"
        r"|(?:在|^(?![^，。\s]*[去到在]))\s*([\u3400-\u9fff]{2,7})(?=玩\s*\d|旅[遊游行]\s*\d)",
        message,
        re.I,
    )
    for match in targets:
        target = next(part for part in match if part)
        for part in re.split(r"\s+(?:and|or|then)\s+|[/、和與与]", target, flags=re.I):
            part = part.strip()
            if not part or re.match(
                r"^(?:\d|[一二兩两三四五六七八九十]+[天周週]|旅行|旅遊|旅游|玩|海岸|海边|海邊|"
                r"(?:a|an|day|one|two|three|four|five|six|seven|eight|nine|ten|my|our|total|length|"
                r"start|include|add|visit|drive|keep|make|avoid|prefer|focus|spend|i|we|with|nature|museums?|beaches?)\b)",
                part,
                re.I,
            ):
                continue
            if not any(re.match(re.escape(name) + r"(?![a-z])", part, re.I) for name in names if name):
                return True
    return False


def trip_request_interpretation(context: Any, message: str) -> CopilotInterpretationV1 | None:
    if not isinstance(context, CopilotContextV2) or not context.capabilities.get("operations", {}).get(
        TRIP_REPLAN, {}
    ).get("enabled"):
        return None
    from .copilot import request_edit_text

    message = request_edit_text(message)
    replacement = re.fullmatch(
        r"(?:請|请)?\s*(?:只)?把\s*Bixby(?:\s+Creek\s+Bridge(?:\s+Viewpoint)?)?\s*[換换]成\s*"
        r"Point\s+Lobos(?:\s+State\s+Natural\s+Reserve)?\s*[，,。.]\s*"
        r"(?:其[餘余他]七站|其他停靠[點点])(?:和住宿)?(?:保留(?:原[樣样])?|不[變变])\s*[，,。.]\s*"
        r"(?:查(?:看|詢|询|核)?\s*Caltrans\s*(?:官[網网])?\s*[，,並并]?)?\s*避[開开]\s*Big\s+Sur"
        r"(?:\s*[，,。.]\s*(?P<date>\d{4}-\d{2}-\d{2})\s*出[發发])?\s*[。.!！]?",
        message,
        re.I,
    )
    if (
        BIXBY in context.allowed_stop_ids
        and POINT_LOBOS not in context.allowed_stop_ids
        and len(context.allowed_stop_ids) <= 8
        and set(context.allowed_stop_ids) <= TRIP_PLACE_IDS
        and replacement
    ):
        parameters = TripPlanParameters(
            required_place_ids=sorted(set(context.allowed_stop_ids) - {BIXBY} | {POINT_LOBOS}),
            excluded_place_ids=[BIXBY],
            avoid_regions=["big_sur"],
            verify_official=True,
        ).model_dump()
        if replacement["date"]:
            try:
                parameters = DatedBigSurParameters(**parameters, start_date=replacement["date"]).model_dump()
            except ValueError:
                question = "請提供有效的出發日期（YYYY-MM-DD）。"
                return CopilotInterpretationV1(
                    state="clarification_required",
                    assistant_message=question,
                    intents=(CopilotIntentV1(type="request_clarification", clarification_question=question),),
                )
        return CopilotInterpretationV2(
            state="proposal_ready",
            assistant_message=(
                "我會用 Point Lobos 替換原日次的 Bixby，保留其他景點與住宿。"
                "預覽會查詢 Caltrans 並逐段驗證避開 Big Sur 的行車路線。"
                + (
                    "金門大橋使用東南側遊客停車場，Kings Canyon 改訪同園的 Grant Grove 遊客中心，並核對停留時間。"
                    if replacement["date"]
                    else ""
                )
            ),
            intents=(
                CopilotIntentV2(
                    type=TRIP_REPLAN,
                    parameters=parameters,
                ),
            ),
        )
    reported_closure = _reported_big_sur_closure(context, message)
    if reported_closure is not None:
        return reported_closure
    coastal = bool(
        re.search(
            r"(?:更多|集中|偏[向好]|改[成為为]|換成|换成|沿著|沿着|以).{0,12}海岸[線线]"
            r"|\bcoastal\s+(?:route|trip|itinerary|base)\b"
            r"|\b(?:focus|concentrate|prefer).{0,45}\bcoast(?:line|al)?\b"
            r"|\b(?:make|change|modify|replan|switch).{0,45}\bcoastal\b",
            message,
            re.I,
        )
    )
    official = bool(re.search(r"官[網网]|official|government website", message, re.I))
    big_sur = bool(re.search(r"big\s*sur|大蘇爾|大苏尔", message, re.I))
    start = re.search(
        r"(?:從|从)\s*(洛杉[磯矶]|舊金山|旧金山)\s*出[發发]|\bstart(?:ing)?(?:\s+(?:my|the|our)\s+trip)?\s+(?:from|in)\s+(los angeles|la|san francisco|sf)\b",
        message,
        re.I,
    )
    hearst = any(alias.casefold() in message.casefold() for alias in PLACE_ALIASES["hearst_castle"])
    islands = any(a.casefold() in message.casefold() for a in PLACE_ALIASES["channel_islands"])
    redwood = any(a.casefold() in message.casefold() for a in PLACE_ALIASES["redwood_national_park"])
    yosemite = any(a.casefold() in message.casefold() for a in PLACE_ALIASES["yosemite_national_park"])
    required_mentions = set()
    for clause in re.finditer(r"(?:\b(?:include|visit|add)\b|想去|必去|去)\s*([^.;!?。！？]*)", message, re.I):
        if re.search(r"不(?:是)?(?:很)?(?:想)?$", message[: clause.start()]):
            continue
        # "Add time to A and change B to C" never requires visiting both
        # B and C. Stop at the next replacement verb, not an ordinary list of stops.
        positive = re.split(
            r"\b(?:but|instead of|avoid|exclude|skip|(?:and|then)\s+(?:change|replace|swap|switch))\b|但|避開|避开|不要",
            clause[1],
            maxsplit=1,
            flags=re.I,
        )[0]
        required_mentions.update(
            key
            for key, aliases in PLACE_ALIASES.items()
            if any(alias.casefold() in positive.casefold() for alias in aliases)
        )
    extension = yosemite and bool(
        re.search(r"(?:多|加|增|延[長长]|extra|more|extend|add).{0,35}(?:三|3|three)\s*(?:天|days?)", message, re.I)
    )
    number = _TRIP_NUMBER
    duration_text = re.sub(rf"\b({number})\s+(?:more|extra|additional)\s+days?\b", r"\1 days", message, flags=re.I)
    day_matches = list(
        re.finditer(
            rf"(?<![第哪的每那這这\d一二兩两三四五六七八九十])({number})\s*(天|週|周|星期|weeks?|[- ]?days?)",
            duration_text,
            re.I,
        )
    )
    total_days = None
    if not extension and day_matches:
        values = {_number(m[1]) * (7 if re.fullmatch(r"週|周|星期|weeks?", m[2], re.I) else 1) for m in day_matches}
        transition = re.search(rf"(?:改成|改為|改为|變成|变成|\bto\s+)\s*({number})\s*(天|days?)", message, re.I)
        if transition:
            values = {_number(transition[1])}
            if (
                yosemite
                and values == {max(context.allowed_days) + 3}
                and re.search(r"新增的時間都留給|新增的时间都留给|added time.*Yosemite", message, re.I)
            ):
                return None
        if len(values) == 1:
            total_days = values.pop()
            if re.search(
                rf"(?:多|增加|新增|延長|延长)\s*({number})\s*天|(?:add|extend).{{0,20}}\b({number})\s+(?:(?:more|extra|additional)\s+)?days?|\b({number})\s+(?:more|extra|additional)\s+days?",
                message,
                re.I,
            ):
                total_days += max(context.allowed_days)
    drive_number = rf"\d{{1,3}}(?:\.\d{{1,2}})?|{number}"
    drive_match = re.search(
        rf"(?:每天|每日).{{0,5}}(?:開車|开车|駕駛|驾驶).{{0,12}}?(?<![\d.])({drive_number})(?![\d.])\s*(小時|小时|分鐘|分钟)|(?:drive|driving).{{0,25}}?(?<![\d.])({drive_number})(?![\d.])\s*(hours?|minutes?).{{0,15}}(?:per day|daily|a day)|\bdaily\s+driving\s+(?:under|limit\s+of)\s*(?<![\d.])({drive_number})(?![\d.])\s*(hours?|minutes?)\b"
        rf"|\b(?:at most|no more than)\s+({drive_number})\s*(hours?|minutes?)\s+of\s+driving\s+(?:each day|per day|daily|a day)\b"
        # The amount may also come before the word driving: "3 hours of driving per day".
        rf"|(?<![\d.])({drive_number})(?![\d.])\s*(hours?|minutes?)\s+(?:of\s+)?(?:drive|driving)(?:\s+time)?\s+(?:per\s+day|daily|a\s+day|each\s+day)\b",
        message,
        re.I,
    )
    comparative_driving = bool(
        re.search(
            r"\b(?:less|reduce|reduced|minimal|shorter)\s+(?:total\s+)?driving\b|\bdrive\s+less\b|"
            r"\bnot\s+drive\s+(?:so|as|that)\s+much\b|"
            r"少(?:一點|一点)?(?:開車|开车|駕駛|驾驶)|減少.{0,6}(?:開車|开车|駕駛|驾驶)",
            message,
            re.I,
        )
    )
    pace = (
        "relaxed"
        if re.search(r"輕鬆|轻松|慢遊|慢游|relaxed|slow pace", message, re.I)
        else "active"
        if re.search(r"緊湊|紧凑|充實|充实|active pace|packed", message, re.I)
        else "balanced"
    )
    pace_specified = bool(
        re.search(
            r"輕鬆|轻松|慢遊|慢游|relaxed|slow pace|緊湊|紧凑|充實|充实|active pace|packed|平衡|balanced", message, re.I
        )
    )
    interests = [
        key
        for key, pattern in (
            ("nature", r"自然|森林|大自然|nature"),
            ("culture", r"文化|博物館|博物馆|歷史|历史|culture|museum"),
            ("coast", r"海岸|海邊|海边|coast|beach"),
        )
        if re.search(pattern, message, re.I)
    ]
    profile_request = bool(re.search(r"偏好|喜歡|喜欢|偏愛|偏爱|prefer|interest|I like", message, re.I))
    individualized = not extension and (
        bool(day_matches) or bool(drive_match) or pace_specified or bool(interests) and profile_request
    )
    if not (
        coastal
        or start
        or hearst
        or islands
        or redwood
        or extension
        or individualized
        or required_mentions
        or comparative_driving
        or (official and big_sur)
    ):
        return None
    # "We prefer nature reserves. Replace A with B." is a stop replacement with a
    # reason, not a whole-trip interest profile. Only an interest/preference
    # mention would make it trip-level here; leave it to the stop-edit parsers.
    if re.search(r"\b(?:replace|swap|substitute)\b|換成|换成|替換|替换", message, re.I) and not (
        coastal
        or start
        or hearst
        or islands
        or redwood
        or extension
        or day_matches
        or drive_match
        or pace_specified
        or comparative_driving
        or official
    ):
        return None
    accepted_stop_ids = {
        str(place["place_id"]) for place in context.known_places if place.get("route_status") == "accepted_stop"
    }
    if (
        required_mentions
        and required_mentions <= accepted_stop_ids
        and not (
            coastal
            or start
            or hearst
            or islands
            or redwood
            or extension
            or individualized
            or comparative_driving
            or official
        )
    ):
        # Visiting stops that are already in the accepted plan ("on Day 4, visit
        # A before B", "I want to visit A") is a local edit, not a whole-trip
        # replan; leave it to the typed stop-edit interpreters.
        return None
    chinese = bool(re.search(r"[\u3400-\u9fff]", message))

    def clarify(question: str | None = None) -> CopilotInterpretationV1:
        question = question or (
            "這條請求包含尚未能完整表示的條件。請分開說明整趟路線條件和局部編輯；目前沒有加入草稿。"
            if chinese
            else "I cannot represent every clause as one trip-planning request. Separate the trip requirements from local edits; nothing was staged."
        )
        return CopilotInterpretationV1(
            state="clarification_required",
            assistant_message=question,
            intents=(CopilotIntentV1(type="request_clarification", clarification_question=question),),
        )

    if individualized and _unknown_trip_destination(context, message):
        japan = bool(re.search(r"日本|\bjapan\b", message, re.I))
        if chinese:
            destination = "日本" if japan else "該目的地的"
            text = f"{destination}行程規劃尚未實作，目前支援加州行程。"
        else:
            destination = "Japan" if japan else "that destination"
            text = f"Trip planning for {destination} is not available yet. This planner currently supports California."
        return CopilotInterpretationV1(
            state="unsupported",
            assistant_message=text,
            intents=(CopilotIntentV1(type="unsupported_request"),),
        )
    comparative_required = bool(
        re.search(
            r"\b(?:must|guarantee|ensure|required)\b.{0,40}(?:less|reduc|shorter|driv)|"
            r"\b(?:less|shorter).{0,30}\bthan\b|一定|必須|必须|保證|保证|比.{0,16}(?:少|短)",
            message,
            re.I,
        )
    )
    if comparative_driving and (not drive_match or comparative_required):
        return clarify(
            ("已理解景點興趣為 " + ", ".join(interests) + "。" if interests else "")
            + "你希望少開車；請把完整需求連同每天最多開車幾小時或幾分鐘一起告訴我。我可以檢查每日上限，但不能保證總駕車時間比原行程更少。尚未建立部分草稿。"
            if chinese
            else ("I understood the interests: " + ", ".join(interests) + ". " if interests else "")
            + "You asked for less driving. Please restate the complete request with a maximum daily driving time in hours or minutes. "
            "Guaranteed reductions in total driving are not supported; I can check that daily cap. No partial draft was created."
        )
    if re.search(r"\b(?:replace|swap|substitute)\b|換成|换成|替換|替换", message, re.I):
        return clarify()
    if re.search(
        r"\b(?:tell me about|explain|where (?:do|can|is)|how (?:long|far|do|can)|what (?:is|are|can))\b|^\s*(?:is|are|does|do|which)\b|介紹一下|介绍一下|在哪裡|在哪里|多久|哪一天|哪天",
        message,
        re.I,
    ):
        if re.fullmatch(r"\s*What is Hearst Castle\s*[?!.]?\s*", message, re.I):
            from .official_travel import OFFICIAL_URLS

            return CopilotInterpretationV1(
                state="unsupported",
                assistant_message=(
                    "I do not have a registered reference description of Hearst Castle in this planner. "
                    f"For information about the site, see its [official FAQ]({OFFICIAL_URLS['hearst_castle']}). "
                    "Current opening hours, tours and tickets have not been checked. "
                    "Nothing was staged or changed."
                ),
                intents=(CopilotIntentV1(type="unsupported_request"),),
            )
        return clarify()
    if re.search(
        r"\b(?:do not|don't|don’t|not|never)\s+(?:like|prefer|want|interested)|\b(?:hate|dislike|avoid|no|not a fan of)\b.{0,20}\b(?:museums?|culture|nature|coast|beaches?)\b",
        message,
        re.I,
    ):
        return clarify()
    endpoint_clauses = re.findall(
        r"\bstart(?:ing)?(?:\s+(?:my|the|our)\s+trip)?\s+(?:from|in)\s+([^,.;!?]+)", message, re.I
    )
    if (
        any(
            not re.match(r"(?:los angeles|la|san francisco|sf)\b", value, re.I)
            or re.match(r"(?:los angeles|la|san francisco|sf)\s+(?:or\b|/)", value, re.I)
            for value in endpoint_clauses
        )
        or re.search(
            r"\b(?:end(?:ing)?|finish(?:ing)?|return(?:ing)?)\s+(?:in|at|to)\b|終點|终点|回到|返回", message, re.I
        )
        or any(
            not re.fullmatch(r"洛杉[磯矶]|舊金山|旧金山", value.strip())
            for value in re.findall(r"[從从]\s*([^，。！？,.;!?]+?)\s*出[發发]", message)
        )
    ):
        return clarify()
    if extension and (
        max(context.allowed_days) != 7
        or any(_number(m[1]) not in {3, 10} or re.fullmatch(r"週|周|星期|weeks?", m[2], re.I) for m in day_matches)
    ):
        if any(_number(m[1]) == 14 for m in day_matches):
            return clarify(
                "你是指總共 14 天、其中三天在優勝美地，還是 14 天再加三天（總共 17 天）？目前專用的優勝美地延長功能只支援 7 天延長至 10 天。尚未加入草稿或更改行程。"
                if chinese
                else "Do you mean 14 days total with three days at Yosemite, or 14 days plus three additional Yosemite days (17 total)? "
                "The dedicated Yosemite extension currently supports only a 7-day trip extended to 10 days. Nothing was staged or changed."
            )
        return clarify()
    if individualized and re.search(
        r"如果|假如|要是|\b(?:if|unless)\b|(?:不要|不想|不是)\s*(?:玩|旅行)?\s*(?:\d+|[一二兩两三四五六七八九十]+)\s*(?:天|週|周)|\b(?:not|never)\s+(?:\d+|ten|two)\s+(?:days?|weeks?)|\b(?:don't|do not)\s+want.{0,20}(?:days?|weeks?)|(?:不喜歡|不喜欢|不要).{0,8}(?:海岸|博物館|博物馆|自然)",
        message,
        re.I,
    ):
        return clarify()
    if re.search(
        r"預算|预算|budget|輪椅|轮椅|無障礙|无障碍|wheelchair|accessible|\d\s*月|\b(?:January|February|March|April|May|June|July|August|September|October|November|December|booked|reserved)\b|\b(?:depart|return)\s+on\b|\d{4}[-/]\d{1,2}[-/]\d{1,2}|每天.{0,10}(?:個|个)景點|每天.{0,10}(?:個|个)景点|\bno driving\b|已[預预][訂订]|已[訂订]好",
        message,
        re.I,
    ):
        question = (
            "目前可同時調整總天數、旅行節奏、興趣、起點、必去／排除景點和每日駕車上限。這條請求另含尚未建模的預算、日期或無障礙等條件，請先確認如何處理；沒有忽略條件生成草稿。"
            if chinese
            else "This request includes a budget, date, accessibility or other constraint this planner cannot yet enforce. Please clarify that condition; no partial draft was created."
        )
        return CopilotInterpretationV1(
            state="clarification_required",
            assistant_message=question,
            intents=(CopilotIntentV1(type="request_clarification", clarification_question=question),),
        )
    if (
        individualized
        and yosemite
        and day_matches
        and not re.search(r"旅行|行程|旅遊|旅游|trip|itinerary|vacation", message, re.I)
    ):
        return clarify()
    if individualized and (day_matches and total_days is None or total_days is not None and not 1 <= total_days <= 21):
        question = (
            "請指定一個 1–21 天的總天數；例如十天或兩週。尚未更改行程。"
            if chinese
            else "Choose one total duration from 1 to 21 days. Nothing was changed."
        )
        return CopilotInterpretationV1(
            state="clarification_required",
            assistant_message=question,
            intents=(CopilotIntentV1(type="request_clarification", clarification_question=question),),
        )
    if re.search(
        r"(?:don['’]?t|do not|never)\s+(?:replan|change|modify|start|add|include|visit|go|avoid)|不要(?:重新|修改|更改|增加|加入)|不(?:要|想)(?:去|到)\s*(?:hearst|赫斯特|赫氏)|\b(?:book|pay|purchase)\b|預訂|预订|付款",
        message,
        re.I,
    ):
        return clarify()
    if (
        not (coastal or start or individualized or extension or official)
        and required_mentions
        and required_mentions <= set(context.allowed_stop_ids)
        and re.search(r"\b(?:before|after)\b", message, re.I)
    ):
        # Existing accepted-stop ordering has its own complete-request validator.
        return None
    time_text = message[: drive_match.start()] + message[drive_match.end() :] if drive_match else message
    if re.search(r"\b(?:minutes?|hours?|duration|time window|reorder)\b|分鐘|分钟|小時|小时|排序", time_text, re.I):
        return clarify()
    if official and big_sur and not re.search(r"修改|改[線线]|路[線线]|reroute|change|avoid|route", message, re.I):
        return None
    if islands and re.search(
        r"Channel Islands Harbor|Prisoners|Santa Rosa|Anacapa|San Miguel|camp|露[營营]|聖羅莎|圣罗莎"
        r"|(?:don['’]?t|do not|never|not)\s+(?:want\s+to\s+)?(?:go|visit|include|add)"
        r"|(?:不要|不想|別|别).{0,12}(?:Channel Islands|海[峽峡]群[島岛])",
        message,
        re.I,
    ):
        return clarify()
    if redwood and re.search(
        r"(?:don['’]?t|do not|never|not)\s+(?:want\s+to\s+)?(?:go|visit|include|add)"
        r"|(?:不要|不想|別|别).{0,12}(?:red\s*woods?|紅木|红木)",
        message,
        re.I,
    ):
        return clarify()
    if extension and re.search(
        r"不要|不想|取消|縮短|缩短|\b(?:not|never|cancel|book|pay|hours?)\b|預訂|预订|小時|小时", message, re.I
    ):
        return clarify()
    if re.search(rf"\bday\s+\d+\b|第\s*({number})\s*天", message, re.I):
        # Delegate only after checking the complete request's other constraints.
        # A fixed-day insertion must retain its exact road-evidence capability.
        if (
            not (coastal or start or individualized or extension or official)
            and re.search(r"\badd\b", message, re.I)
            and any(
                place["route_status"] == "registered_route_candidate"
                and any(str(alias).casefold() in message.casefold() for alias in (place["name"], *place["aliases"]))
                for place in context.known_places
            )
        ):
            return None
        return clarify(
            "目前整趟重排不能固定景點在指定日期。請確認是否可以讓系統選擇日期；尚未加入草稿。"
            if chinese
            else "Whole-trip replanning cannot pin a stop to a specified day. May the planner choose the day instead? Nothing was staged."
        )
    required, excluded = sorted(required_mentions), []
    if extension:
        required = sorted(set(required) | {"yosemite_national_park"})
    if redwood and "redwood_national_park" not in required:
        required.append("redwood_national_park")
    if islands and "channel_islands" not in required:
        required.append("channel_islands")
    if hearst and "hearst_castle" not in required:
        required.append("hearst_castle")
    for place_id, aliases in PLACE_ALIASES.items():
        for alias in aliases:
            if re.search(
                r"(?:不(?:是)?(?:很)?想去|避[開开]|不要去|略過|略过|skip|avoid|exclude|not keen on|instead of|rather than)\s*(?:the\s+)?"
                + re.escape(alias),
                message,
                re.I,
            ):
                excluded.append(place_id)
                break
    if set(required) & set(excluded):
        return clarify()
    if coastal and set(required) & {"yosemite_national_park", "sequoia_national_park", "kings_canyon_national_park"}:
        return clarify()
    city = None
    if start:
        value = next(v for v in start.groups() if v)
        city = "Los Angeles" if re.search(r"洛杉|^la$|los angeles", value, re.I) else "San Francisco"
    parameter_model = (
        YosemiteExtensionParameters
        if extension
        else IndividualizedTripParameters
        if individualized
        else TripPlanParameters
    )
    drive_limit = 720
    if drive_match:
        amount, unit = next((drive_match[i], drive_match[i + 1]) for i in (1, 3, 5, 7, 9) if drive_match[i])
        value = Decimal(amount) if re.fullmatch(r"\d+(?:\.\d+)?", amount) else Decimal(_number(amount))
        minutes = value * (60 if re.fullmatch(r"小時|小时|hours?", unit, re.I) else 1)
        if minutes != minutes.to_integral_value() or not 60 <= minutes <= 720:
            return clarify()
        drive_limit = int(minutes)
    parsed = parameter_model(
        **({"additional_yosemite_days": 3} if extension else {}),
        **(
            {
                "total_days": total_days or max(context.allowed_days),
                "pace": pace,
                "interests": interests,
                "profile_updates": (["pace"] if pace_specified else [])
                + (
                    ["interests"]
                    if interests or re.search(r"沒有特別偏好|没有特别偏好|no particular interests", message, re.I)
                    else []
                )
                + (["max_daily_drive_minutes"] if drive_match else [])
                + (["coastal"] if coastal else []),
            }
            if individualized
            else {}
        ),
        start_city=city,
        coastal=coastal,
        required_place_ids=required,
        excluded_place_ids=sorted(set(excluded)),
        avoid_regions=["big_sur"] if official and big_sur else [],
        verify_official=bool(official and big_sur or hearst or islands or redwood or extension),
        max_daily_drive_minutes=drive_limit,
    )
    descriptions = []
    if comparative_driving:
        descriptions.append(
            "檢查你指定的每日駕車上限；總駕車時間是否比原行程更少仍未驗證"
            if chinese
            else "check your explicit daily driving cap; less total driving than the original trip remains unverified"
        )
    if individualized:
        descriptions.append(
            f"檢查能否把現有景點排進 {parsed.total_days} 天的加州行程，優先考慮{', '.join(interests) or '既有偏好'}"
            if chinese
            else f"check whether your stops fit a {parsed.total_days}-day California trip, taking into account {', '.join(interests) or 'your current preferences'}"
        )
    if extension:
        descriptions.append(
            "為優勝美地增加三天，把七天行程延長為十天；安排山谷瀑布與草甸、Glacier Point／Sentinel Dome、Mariposa Grove／Wawona 三組不同景點，附官方照片、簡介及可查證的遊客分享。共同進出道路可能重疊，住宿和季節交通仍需確認"
            if chinese
            else "add three distinct Yosemite day routes to extend seven days to ten, with official photos, introductions and attributed visitor reports when available; shared access roads may overlap and accommodation/seasonal access remain unconfirmed"
        )
    if city:
        descriptions.append(("把起點改為 " if chinese else "start from ") + city)
    if coastal:
        descriptions.append(
            "以海岸沿線景點為主，重新選擇過夜地點" if chinese else "prefer coastal stops and reselect overnight bases"
        )
    if excluded:
        descriptions.append(("回避 " if chinese else "exclude ") + ", ".join(PLACE_ALIASES[p][0] for p in excluded))
    ordinary_required = (
        set(required)
        - {"hearst_castle", "channel_islands", "redwood_national_park"}
        - ({"yosemite_national_park"} if extension else set())
    )
    if ordinary_required:
        descriptions.append(
            ("必去 " if chinese else "require ") + ", ".join(PLACE_ALIASES[p][0] for p in sorted(ordinary_required))
        )
    if hearst:
        descriptions.append(
            "把 Hearst Castle 加入必去約束，路線到訪客中心"
            if chinese
            else "require Hearst Castle via its visitor center"
        )
    if islands:
        descriptions.append(
            "加入 Channel Islands 一日遊：開車到 Ventura Harbor 的 Island Packers 港口，搭船往返 Santa Cruz Island / Scorpion Anchorage；地圖以紫色虛線標示海上示意路段，預留 480 分鐘，船班與船票尚未確認"
            if chinese
            else "require a Channel Islands day trip via Ventura Harbor and Santa Cruz Island / Scorpion Anchorage, with a purple dashed schematic sea route and a 480-minute allowance; sailing times and tickets remain unverified"
        )
    if redwood:
        descriptions.append(
            "把 Redwood National Park 加入必去約束，安排 Lady Bird Johnson Grove 森林步道，開車抵達 Bald Hills Road 步道停車場，預留 90 分鐘，並核對 NPS 道路與步道公告；允許以 Arcata 作為待選飯店的過夜區域"
            if chinese
            else "require Redwood National Park via the Lady Bird Johnson Grove trailhead on Bald Hills Road, allow 90 minutes for the forest walk, check NPS road and trail conditions, and allow an Arcata overnight area with the hotel still to be selected"
        )
    if official and big_sur:
        descriptions.append(
            "先核對州立公園與 Caltrans 官網，規劃避開 Big Sur 的替代路線"
            if chinese
            else "check State Parks and Caltrans, then evaluate a route avoiding Big Sur"
        )
    output = (
        ("我會" + "；".join(descriptions) + "。預覽會核對道路和時間安排。你確認後才會儲存新行程。")
        if chinese
        else (
            "I can "
            + "; ".join(descriptions)
            + ". Preview checks the roads and schedule. Your saved trip changes only if you confirm."
        )
    )
    return CopilotInterpretationV2(
        state="proposal_ready",
        assistant_message=output,
        intents=(CopilotIntentV2(type=TRIP_REPLAN, parameters=parsed.model_dump()),),
    )
