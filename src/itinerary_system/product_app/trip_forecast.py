"""Dated visitor forecasts. No weather response can change a plan or its certificate."""

from __future__ import annotations

import math
import threading
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from time import monotonic, time
from zoneinfo import ZoneInfo

import numpy as np
import requests

from ..blueprint_core import SOCIAL_MUST_GO_PLACES
from .service_places import COAST_VISITS
from .travel_preferences import LABELS
from .trip_planning import (
    PERSONAL_VISITS,
    DayFitParameters,
    IndoorTripParameters,
    PersonalTripParameters,
    SourcedVisit,
    validate_trip_parameters,
)
from .workspace import WorkspaceError

ZONE = "America/Los_Angeles"
HORIZON = 16
WEATHER_CODES = (
    {0, 1, 2, 3, 45, 48} | {51, 53, 55, 56, 57, 61, 63, 65, 66, 67} | {71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99}
)
UNITS = {
    "weather_code": "wmo code",
    "precipitation_probability_max": "%",
    "precipitation_sum": "mm",
    "wind_gusts_10m_max": "km/h",
    "temperature_2m_max": "°C",
    "temperature_2m_min": "°C",
}
# Tags for public places already present in the planner's road catalogue.
TAGS = {
    "golden_gate_bridge": ["coast", "scenic_stop"],
    "stanford_university_main_quad": ["culture"],
    "uc_berkeley": ["culture"],
    "stearns_wharf": ["coast"],
    "santa_barbara_county_courthouse": ["historical", "architecture", "culture"],
    "santa_barbara": ["culture", "downtown"],
    "hearst_castle": ["historical"],
    "elephant_seal": ["coast", "nature"],
    "point_lobos_state_natural_reserve": ["coast", "nature", "hiking"],
    "pfeiffer_big_sur_state_park": ["nature", "hiking"],
    "griffith_observatory": ["museum"],
    "hollywood_walk_of_fame": ["culture"],
    "tcl_chinese_theatre": ["culture"],
}


def _reading(daily, index):
    code, chance, amount, gust, high, low = [daily[k][index] for k in UNITS]
    if not all(type(v) in (int, float) and math.isfinite(v) for v in (chance, amount, gust, high, low)):
        return None
    if type(code) is not int or code not in WEATHER_CODES:
        return None
    if not (0 <= chance <= 100 and 0 <= amount <= 2000 and 0 <= gust <= 500 and -90 <= low <= high <= 65):
        return None
    issues = []
    if code in {45, 48}:
        issues.append("Fog")
    if code in {95, 96, 99}:
        issues.append("Thunderstorms")
    if code in {56, 57, 66, 67, 71, 73, 75, 77, 85, 86}:
        issues.append("Snow or ice")
    if chance >= 60 or amount >= 5 or code in {65, 82}:
        issues.append("Precipitation")
    if gust >= 55:
        issues.append("Strong gusts")
    if high >= 38:
        issues.append("Heat")
    return dict(chance=chance, mm=amount, gust=gust, high=high, low=low, issues=issues, code=code)


def weather_context(reading):
    """Only clear skies and ordinary rain qualify. Never infer sun from missing rain."""
    if not reading:
        return None
    issues = set(reading["issues"])
    if issues == {"Precipitation"}:
        return "rain"
    if not issues and reading.get("code") in (0, 1) and reading["chance"] <= 20 and reading["mm"] == 0:
        return "sun"
    return None


@lru_cache(maxsize=40)
def _fetch(points, window):
    # Cache only public grid data for a 15-minute window. Never cache trips or rankings.
    response = requests.get(
        "https://api.open-meteo.com/v1/forecast",
        params={
            "latitude": ",".join(str(lat) for lat, _ in points),
            "longitude": ",".join(str(lon) for _, lon in points),
            "daily": ",".join(UNITS),
            "timezone": ZONE,
            "forecast_days": HORIZON,
        },
        timeout=(2, 5),
        allow_redirects=False,
    )
    response.raise_for_status()
    data = response.json()
    rows = [data] if isinstance(data, dict) else data
    if not isinstance(rows, list) or len(rows) != len(points):
        raise ValueError("Forecast location count mismatch")
    result = []
    for (lat, lon), row in zip(points, rows, strict=True):
        forecast = {}
        try:
            if (
                row["timezone"] != ZONE
                or math.dist((row["latitude"], row["longitude"]), (lat, lon)) > 0.25
                or any(row["daily_units"][key] != unit for key, unit in UNITS.items())
            ):
                raise ValueError("Forecast location or units mismatch")
            daily = row["daily"]
            dates = daily["time"]
            if not isinstance(dates, list) or len(set(dates)) != len(dates):
                raise ValueError("Ambiguous forecast dates")
            for i, stamp in enumerate(dates):
                forecast[stamp] = _reading(daily, i)
        except (KeyError, IndexError, ValueError, TypeError, OverflowError):
            forecast = {}
        result.append(forecast)
    if not any(any(grid.values()) for grid in result):
        raise ValueError("No readable forecast")
    return datetime.now(UTC).isoformat(), result


# A chat turn builds the trip's facts every time. During a forecast outage each turn used to
# send the same request again. The chat now leaves a failed grid alone for this long; the
# weather panel, which the traveler opens or reloads, still asks at once.
FAILURE_BACKOFF_SECONDS = 60
_fetch_guard = threading.Lock()
_fetch_locks: dict[tuple, threading.Lock] = {}
_recent_failures: dict[tuple, float] = {}


def _forecast(points, *, wait_after_failure=False):
    """Fetch one grid. Identical requests in flight share one call."""
    with _fetch_guard:
        if len(_fetch_locks) > 200:  # Grids of trips nobody is asking about any more.
            _fetch_locks.clear()
        lock = _fetch_locks.setdefault(points, threading.Lock())
    with lock:
        # A caller that waited here reads the first caller's reply from the cache below, or
        # its failure from the record, instead of sending the request a second time.
        failed = _recent_failures.get(points)
        if wait_after_failure and failed is not None and monotonic() - failed < FAILURE_BACKOFF_SECONDS:
            raise ValueError("Forecast unavailable; not asked again yet")
        try:
            result = _fetch(points, int(time() // 900))
        except (requests.RequestException, ValueError, TypeError):
            if len(_recent_failures) > 200:
                _recent_failures.clear()
            _recent_failures[points] = monotonic()
            raise
        _recent_failures.pop(points, None)
        return result


def suggestion_contexts(root, departure, days, candidates):
    """Batch public candidate locations only. Never send an account or its choices."""
    from .trip_planning import INDOOR_VISITS
    from .trip_replanner import discovery_places

    today = datetime.now(ZoneInfo(ZONE)).date()
    start = date.fromisoformat(departure)
    dates = {
        d: (start + timedelta(days=d - 1)).isoformat() for d in days if 0 <= (start - today).days + d - 1 < HORIZON
    }
    if not dates:
        return {}
    places = {row["name"].lower().replace(" ", "_"): row for row in SOCIAL_MUST_GO_PLACES}
    places.update(COAST_VISITS)
    if candidates & INDOOR_VISITS.keys():
        places.update(
            {r["place_id"]: r["display_coordinate"] for r in discovery_places(root) if r["place_id"] in INDOOR_VISITS}
        )
    keys = sorted(candidates & places.keys())
    if not keys:
        return {}
    points = tuple((round(places[k]["latitude"], 3), round(places[k]["longitude"], 3)) for k in keys)
    try:
        _, grids = _fetch(points, int(time() // 900))
    except (requests.RequestException, ValueError, TypeError):
        return {}
    return {
        d: {k: weather_context(grid.get(stamp)) for k, grid in zip(keys, grids, strict=True)}
        for d, stamp in dates.items()
    }


def _change(bundle, departure, old=None, new=None, *, add_day=None, source=None):
    """Pin the actual itinerary, including visits filled in by the solver."""
    plan = bundle["plan"]
    ids = list(plan["sequence"])
    days = dict(plan["day_assignments"])
    minutes = {p["poi_id"]: p["visit_duration_minutes"] for p in plan["selected_stops"]}
    if old is not None:
        ids[ids.index(old)] = new
        days[new] = days.pop(old)
        minutes.pop(old)
    elif add_day is not None:
        ids.append(new)
        days[new] = add_day
    # A reschedule keeps the verified budget and nights. An explicit new
    # substitution gets a new check for the requested stop.
    # Suggestions have become pinned visits. Never re-rank other days during a repair.
    params = {
        k: v for k, v in bundle["parameters"].items() if k not in ("preference_minutes", "day_preference_minutes")
    }
    model = PersonalTripParameters
    if "indoor_id" in params or "timed_id" in params:
        if new is None:
            model = DayFitParameters if "timed_id" in params else IndoorTripParameters
        else:
            params = {k: v for k, v in params.items() if k in PersonalTripParameters.model_fields}
    if params.get("web_visits") or source:
        from .trip_planning import SourcedVisit

        visits = [row for row in params.get("web_visits", []) if SourcedVisit.model_validate(row).place_id != old]
        if source:
            visits.append(source.model_dump())
        params = {**params, "web_visits": visits}
    return model.model_validate(
        {
            **params,
            "departure_date": departure,
            "required_place_ids": ids,
            "visit_days": days,
            "visit_minutes": minutes,
        }
    ).model_dump()


def validate_weather_revision(proposal, previous, new, *, checked_card=None):
    """Admit an exact server offer, one explicit replacement, or a date change."""
    bundle = ((proposal or {}).get("runtime_execution") or {}).get("planning_bundle") or {}
    if bundle.get("parameters") == previous and proposal.get("state") == "eligible":
        try:
            params = validate_trip_parameters(new)
            if (
                checked_card
                and checked_card == (proposal.get("child_plan_id"), new)
                and checked_card[0] == bundle["plan"]["plan_id"]
                and isinstance(params, (DayFitParameters, IndoorTripParameters))
            ):
                return
            if isinstance(params, IndoorTripParameters):
                from .indoor_options import matches_revision

                if matches_revision(bundle, params):
                    return
            if isinstance(params, PersonalTripParameters) and params.departure_date:
                now = set(bundle["plan"]["sequence"])
                wanted = set(params.required_place_ids)
                if wanted == now and new == _change(bundle, params.departure_date):
                    return
                if len(now - wanted) == len(wanted - now) == 1:
                    old, candidate = next(iter(now - wanted)), next(iter(wanted - now))
                    if (
                        previous.get("departure_date")
                        and candidate in TAGS
                        and new == _change(bundle, previous["departure_date"], old, candidate)
                    ):
                        return
        except (KeyError, ValueError, TypeError):
            pass
    raise WorkspaceError("trip_revision_mismatch", 409)


def _alternatives(bundle, places, profile, grids, start, today, visits):
    params = bundle["parameters"]
    plan = bundle["plan"]
    assigned = plan["day_assignments"]
    affected = [v for v in visits if v["weather"] and v["weather"]["issues"]]
    if (
        start < today
        or not affected
        or len(assigned) > 8
        or not set(assigned) <= PERSONAL_VISITS | {v.place_id for v in validate_trip_parameters(params).web_visits}
    ):
        return []
    shifts = []
    if all(v["weather"] for v in visits):
        for offset in (1, -1, 2, -2, 3, -3):
            moved = start + timedelta(days=offset)
            if moved < today or (moved - today).days + params["total_days"] > HORIZON:
                continue
            readings = [
                grids.get(key, {}).get((moved + timedelta(days=d - 1)).isoformat()) for key, d in assigned.items()
            ]
            if all(readings) and not any(r["issues"] for r in readings):
                shifts.append(
                    {"kind": "shift", "date": moved.isoformat(), "parameters": _change(bundle, moved.isoformat())}
                )
    excluded = set(params["excluded_place_ids"]) | set(bundle.get("excluded_stop_ids", ())) | set(assigned)
    if params["avoid_regions"]:
        excluded.add("pfeiffer_big_sur_state_park")
    pool = [
        dict(place_id=k, name=places[k]["name"], place_categories=tags)
        for k, tags in TAGS.items()
        if k not in excluded and k in grids
    ]
    summary = profile.summary()
    signals = {**summary["chat_topics"], **summary["topics"]}
    choices = []
    for visit in affected:
        old = visit["id"]
        profile.personalize(pool, np.full((len(pool), 1), 0.5), weather=weather_context(visit["weather"]))
        lat, lon = places[old]["latitude"], places[old]["longitude"]
        for p in pool:
            key = p["place_id"]
            row = places[key]
            km = math.hypot(111 * (row["latitude"] - lat), 88 * (row["longitude"] - lon))
            weather = grids[key].get(visit["date"])
            if km > 160 or not weather or weather["issues"] or p["feedback"] == -1:
                continue
            topics = set(p["place_categories"])
            if topics & {"historical", "museum"}:
                topics.add("culture")
            if any(signals.get(k) == -1 for k in topics):
                continue
            fit = [label[0] for k, label in LABELS.items() if k in topics and signals.get(k) == 1]
            interest = [k for k in params["interests"] if k in topics]
            score = p["rank_score"] + 0.15 * bool(interest) - km / 800 - weather["chance"] / 500
            choices.append(
                (
                    score,
                    dict(
                        kind="swap",
                        day=visit["day"],
                        old=visit["name"],
                        previous=visit["weather"],
                        place_id=key,
                        name=p["name"],
                        fit=fit or [LABELS[k][0] for k in interest],
                        weather=weather,
                        parameters=_change(bundle, start.isoformat(), old, key),
                    ),
                )
            )
    swaps = []
    for _, choice in sorted(choices, key=lambda row: -row[0]):
        if all(other["name"] != choice["name"] for other in swaps):
            swaps.append(choice)
    if swaps:
        # Offer different experiences before another nearby stop of the same kind.
        first = swaps[0]["fit"]
        if first:
            swaps[1:] = sorted(swaps[1:], key=lambda item: item["fit"] == first)
    return (swaps[:1] + shifts[:1] + swaps[1:] + shifts[1:])[:3]


def _visit_sources(params, places):
    """Match addresses to the current stop, including repeat visits on other days."""
    sources = []
    for info in params.get("web_visits", []):
        place = places.get(SourcedVisit.model_validate(info).place_id)
        if place and (place.get("name") or place.get("attraction_name")) == info["name"]:
            sources.append(
                dict(
                    info,
                    day=place["day"],
                    minutes=place["visit_duration_minutes"],
                    window=place.get("time_window_constraint"),
                )
            )
    return sources


def edited_forecast(compiler, session, plan_id, *, today=None):
    """Read current stops after a map edit. Never offer the ancestor as a new plan."""
    previous = getattr(compiler, "_planning_baseline_bundle", None)
    if not previous or not previous["parameters"].get("end_city"):
        raise WorkspaceError("dated_trip_required", 409)
    params = previous["parameters"]
    places = {}
    if plan_id == session.accepted_plan_id and compiler.parent_plan_id == plan_id:
        for stop in compiler.parent_plan["selected_stops"]:
            places[stop["poi_id"]] = dict(stop, name=stop["attraction_name"])
    else:
        proposal = session.proposal or {}
        plan = proposal.get("geography_plan") or {}
        if (
            proposal.get("state") != "eligible"
            or plan.get("plan_id") != plan_id
            or proposal.get("child_plan_id") != plan_id
            or not plan.get("content_hash")
            or plan["content_hash"] != proposal.get("child_plan_content_hash")
            or proposal.get("parent_plan_id") != session.accepted_plan_id
        ):
            raise WorkspaceError("dated_trip_required", 409)
        for feature in plan["stops"]["features"]:
            row = feature["properties"]
            lon, lat = feature["geometry"]["coordinates"]
            places[row["stop_id"]] = dict(row, latitude=lat, longitude=lon)
    sources = _visit_sources(params, places)
    departure = params.get("departure_date")
    result = dict(plan_id=plan_id, departure_date=departure, edited=True, sources=sources, status="undated")
    if not departure:
        return result
    start = date.fromisoformat(departure)
    visits = [
        dict(
            day=p["day"], id=key, name=p["name"], date=(start + timedelta(days=p["day"] - 1)).isoformat(), weather=None
        )
        for key, p in places.items()
    ]
    return _outlook(result, visits, places, today or datetime.now(ZoneInfo(ZONE)).date(), start)


def trip_forecast(bundle, profile, *, today=None, wait_after_failure=False):
    today = today or datetime.now(ZoneInfo(ZONE)).date()
    params = bundle["parameters"]
    plan = bundle["plan"]
    base = _change(bundle, params.get("departure_date"))
    result = dict(plan_id=plan["plan_id"], departure_date=params.get("departure_date"), base=base, status="undated")
    if any(v.get("worship") for v in params.get("web_visits", ())):
        result["sources"] = _visit_sources(params, {s["poi_id"]: s for s in plan["selected_stops"]})
    if "indoor_id" in params or "timed_id" in params:
        from .indoor_options import indoor_timing

        result["timing"] = indoor_timing(bundle, validate_trip_parameters(params))
    if not params.get("departure_date"):
        return result
    start = date.fromisoformat(params["departure_date"])
    # The routing table deliberately omits unused places. Compare public visitor
    # locations here, then require a new checked route before adding any of them.
    places = {row["name"].lower().replace(" ", "_"): row for row in SOCIAL_MUST_GO_PLACES}
    places.update(COAST_VISITS)
    places.update({p["entity_id"]: p for p in bundle["place_sources"]})
    visits = []
    for key in plan["sequence"]:
        d = plan["day_assignments"][key]
        stamp = (start + timedelta(days=d - 1)).isoformat()
        visits.append(dict(day=d, id=key, name=places[key]["name"], date=stamp, weather=None))
    return _outlook(
        result, visits, places, today, start, bundle=bundle, profile=profile, wait_after_failure=wait_after_failure
    )


def _outlook(result, visits, places, today, start, *, bundle=None, profile=None, wait_after_failure=False):
    result.update(visits=visits, checked_at=None, status="outside", options=[])
    horizon = today + timedelta(days=HORIZON)
    if start >= horizon or not any(today.isoformat() <= v["date"] < horizon.isoformat() for v in visits):
        return result
    keys = sorted(({v["id"] for v in visits} | (TAGS.keys() if bundle else set())) & places.keys())
    try:
        points = tuple((round(places[k]["latitude"], 3), round(places[k]["longitude"], 3)) for k in keys)
        checked, forecasts = _forecast(points, wait_after_failure=wait_after_failure)
    except (requests.RequestException, ValueError, TypeError, KeyError):
        return {**result, "status": "unavailable"}
    grids = dict(zip(keys, forecasts, strict=True))
    for visit in visits:
        if today.isoformat() <= visit["date"] < horizon.isoformat():
            visit["weather"] = grids[visit["id"]].get(visit["date"])
    count = sum(bool(v["weather"]) for v in visits)
    status = "complete" if count == len(visits) else "partial" if count else "unavailable"
    return {
        **result,
        "status": status,
        "checked_at": checked,
        "options": _alternatives(bundle, places, profile, grids, start, today, visits) if bundle else [],
    }
