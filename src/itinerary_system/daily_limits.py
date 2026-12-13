"""Per-day limits shared by the repair solvers, the plan evaluator and the trip planner.

Every number lives in ``DAILY_LIMITS_BY_PACE`` below, keyed by the traveller's pace
profile (relaxed, balanced, active). Changing a value touches only that table and the
tests' expected values.

The pace limits (driving cap, rest days, break minutes) apply only when the traveller has
chosen a pace or a personalized profile. There is no default pace: a trip without one
keeps only the limits it states (its own driving tolerance, the daily rest already in its
configuration) and needs no rest days.

Per day, separately from the day window (``max_day_minutes``):

* ``max_daily_travel_minutes`` caps the DRIVING minutes of one day. The pace sets it; a
  lower tolerance stated by the traveller wins. A stated tolerance binds with or without a pace.
* ``min_daily_rest_minutes`` reserves rest time in each 24 h day (8 h sleep + 2 h rest =
  600 min). Driving + visit + break minutes must fit in what is left (840 min).
* Breaks (only with a pace): ``break_minutes_per_block`` minutes for every
  ``break_every_driving_minutes`` minutes of driving, i.e. 15 * floor(driving / 120). They
  count toward the 840-minute limit only; they are not placed in the schedule.

Rest days: a trip needs ``floor(trip days / rest_day_every_days)`` rest days. A rest day d
sleeps in the same hotel the night before and the night after (lodging of day d-1 equals
lodging of day d, so day 1 is never one), drives at most ``rest_day_max_driving_minutes``
and holds no fixed sight (no required, locked or booked stop). Optional visits may stay.

Sources. The values are design parameters, not measured constants; the paper needs a
sensitivity check (each pace's driving cap ±60 minutes).

* 10 h daily rest and the 14 h on-duty day: FMCSA hours-of-service rules,
  https://www.fmcsa.dot.gov/regulations/hours-service/summary-hours-service-regulations
* Driving caps (210 / 300 / 420 min): the RV "2-2-2 / 3-3-3 / 4-4-4" rules of thumb,
  about 200, 300 or 400 miles a day.
* Rest-day frequency (every 4 / 6 / 7 days): travel guidance of one rest day every 4 to 8 days.
* Breaks (15 min per 2 h of driving): the common advice to stop about every 2 h for about 15 min.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace

MINUTES_PER_DAY = 1440.0
_TOLERANCE = 1e-6
# A MILP row cannot be strict, and the solver accepts rows violated by about 1e-7. Its break
# row therefore asks for this much more driving room, so near a block boundary the MILP may
# count one break more than break_minutes, never one fewer.
BREAK_SOLVER_MARGIN_MINUTES = 1e-4


# Parts of the definitions that do not depend on the pace.
DEFAULT_MIN_DAILY_REST_MINUTES = 600.0
REST_DAY_MAX_DRIVING_MINUTES = 60.0


@dataclass(frozen=True)
class DailyLimits:
    max_daily_travel_minutes: float | None
    rest_day_every_days: int
    min_daily_rest_minutes: float = DEFAULT_MIN_DAILY_REST_MINUTES
    rest_day_max_driving_minutes: float = REST_DAY_MAX_DRIVING_MINUTES
    break_every_driving_minutes: float = 120.0
    break_minutes_per_block: float = 15.0


DAILY_LIMITS_BY_PACE: dict[str, DailyLimits] = {
    "relaxed": DailyLimits(max_daily_travel_minutes=210.0, rest_day_every_days=4),
    "balanced": DailyLimits(max_daily_travel_minutes=300.0, rest_day_every_days=6),
    "active": DailyLimits(max_daily_travel_minutes=420.0, rest_day_every_days=7),
}


def normalize_pace(pace: object) -> str | None:
    """The chosen pace profile, or None when the traveller chose none; an unknown pace is an error."""

    if pace is None or not str(pace).strip():
        return None
    key = str(pace).strip().lower()
    if key not in DAILY_LIMITS_BY_PACE:
        raise ValueError(f"unknown pace profile: {pace!r}")
    return key


def daily_limits_for_pace(pace: str | None) -> DailyLimits | None:
    """The pace profile's limits, or None when no pace was chosen (no pace limits apply)."""

    key = normalize_pace(pace)
    return None if key is None else DAILY_LIMITS_BY_PACE[key]


def required_rest_days(pace: str | None, trip_days: int) -> int:
    """Rest days a trip of ``trip_days`` days needs at this pace; none without a pace."""

    limits = daily_limits_for_pace(pace)
    if limits is None:
        return 0
    return math.floor(max(0, int(trip_days)) / limits.rest_day_every_days)


def pace_limits_summary() -> str:
    """One plain-text sentence of the pace table, for prompts and answers."""

    names = tuple(DAILY_LIMITS_BY_PACE)
    caps = ", ".join(f"{DAILY_LIMITS_BY_PACE[n].max_daily_travel_minutes:g} ({n})" for n in names)
    every = ", ".join(f"{DAILY_LIMITS_BY_PACE[n].rest_day_every_days} ({n})" for n in names)
    rest_drive = ", ".join(sorted({f"{v.rest_day_max_driving_minutes:g}" for v in DAILY_LIMITS_BY_PACE.values()}))
    return (
        f"when the traveller has chosen a pace, daily driving at most {caps} minutes, or the stated "
        f"limit if lower; one rest day per {every} trip days. A rest day keeps the same overnight "
        f"base, drives at most {rest_drive} minutes and has no required stop. A trip without a "
        "chosen pace keeps only its stated limits and needs no rest days."
    )


def break_minutes(driving_minutes: float, pace: str | None) -> float:
    """Unscheduled break minutes a day of ``driving_minutes`` driving needs; none without a pace."""

    limits = daily_limits_for_pace(pace)
    if limits is None:
        return 0.0
    blocks = math.floor((float(driving_minutes) + _TOLERANCE) / limits.break_every_driving_minutes)
    return blocks * limits.break_minutes_per_block


def rest_days(
    days: Mapping[int, tuple[float, Iterable[str]]],
    lodging_by_day: Mapping[int, str],
    fixed_stop_ids: Iterable[str],
    pace: str | None,
) -> tuple[int, ...]:
    """The days that count as rest days.

    ``days`` maps each trip day to its driving minutes and its stop ids; ``lodging_by_day``
    maps each day to the hotel of that night.
    """

    limits = daily_limits_for_pace(pace)
    # The rest-day definition is the same with or without a pace (used to describe a plan).
    limit = REST_DAY_MAX_DRIVING_MINUTES if limits is None else limits.rest_day_max_driving_minutes
    fixed = set(fixed_stop_ids)
    result = []
    for day, (driving, stop_ids) in sorted(days.items()):
        before, after = lodging_by_day.get(day - 1), lodging_by_day.get(day)
        if not before or before != after or driving > limit + _TOLERANCE or fixed.intersection(stop_ids):
            continue
        result.append(day)
    return tuple(result)


def anchors_at_own_hotels(config, lodging_assignments: Mapping[object, object]):
    """The config with each day's start and end anchors at the plan's own hotels.

    Day d starts at the hotel of night d-1 and ends at the hotel of night d.
    ``config.lodging_anchor_ids`` maps a hotel to its route-matrix node. A hotel without a
    node, or a day without a configured anchor, keeps the configured anchor, so a backup
    hotel with no node of its own counts as sitting at the hotel it replaces.
    """

    nodes = getattr(config, "lodging_anchor_ids", None) or {}
    if not nodes:
        return config
    start, end = dict(config.start_anchor_by_day), dict(config.end_anchor_by_day)
    for raw_day, hotel in lodging_assignments.items():
        node = nodes.get(str(hotel))
        if node is None:
            continue
        day = int(raw_day)
        if day in end:
            end[day] = node
        if day + 1 in start:
            start[day + 1] = node
    if start == config.start_anchor_by_day and end == config.end_anchor_by_day:
        return config
    return replace(config, start_anchor_by_day=start, end_anchor_by_day=end)


def max_daily_active_minutes(min_daily_rest_minutes: float) -> float:
    """Driving + visit + break minutes one day may hold after the daily rest."""

    return max(0.0, MINUTES_PER_DAY - float(min_daily_rest_minutes))


def daily_limit_fields(config: object) -> dict[str, object]:
    """The daily-limit fields of a day-route or evaluator config, to copy into another config."""

    return {
        "max_daily_travel_minutes": config.max_daily_travel_minutes,
        "min_daily_rest_minutes": config.min_daily_rest_minutes,
        "pace": config.pace,
    }


def daily_limit_violations(
    day: int | str,
    *,
    travel_minutes: float,
    visit_minutes: float,
    max_daily_travel_minutes: float | None,
    min_daily_rest_minutes: float,
    pace: str | None = None,
) -> list[str]:
    violations = []
    if max_daily_travel_minutes is not None and travel_minutes > float(max_daily_travel_minutes) + _TOLERANCE:
        violations.append(f"daily_travel_exceeded:{day}")
    active = travel_minutes + visit_minutes + break_minutes(travel_minutes, pace)
    if active > max_daily_active_minutes(min_daily_rest_minutes) + _TOLERANCE:
        violations.append(f"daily_rest_violated:{day}")
    return violations
