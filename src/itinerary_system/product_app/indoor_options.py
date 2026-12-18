"""Turn an indoor request into independently evaluated, read-only trip choices."""

from __future__ import annotations

import json
import math
import re
import time
from copy import copy
from datetime import date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

import numpy as np
import requests

from . import trip_forecast as weather
from .candidate_discovery import _haversine_m
from .persistence import run_blocking_to_completion
from .travel_preferences import IndoorOption, IndoorOptions, PreferenceEvent
from .travel_research import search_indoor
from .trip_planning import INDOOR_VISITS, IndoorTripParameters
from .trip_replanner import IndoorTimeConflict, check_indoor_time, discovery_places
from .workspace import WorkspaceError

# Match the specific taste in its original language. Never count a preference
# for a particular kind of museum as a preference for every museum.
_THEMES = {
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


def _nights(bundle):
    return [day["end_anchor_id"] for day in bundle["days"][:-1]]


def matches_revision(bundle, params):
    """A card may add or replace one visit in the displayed proposal."""
    plan = bundle["plan"]
    old = set(plan["sequence"]) - set(params.required_place_ids)
    key = params.indoor_id
    if len(old) > 1 or key in plan["sequence"]:
        return False
    source = next((v for v in params.web_visits if v.place_id == key), None)
    base = weather._change(
        bundle,
        bundle["parameters"].get("departure_date"),
        next(iter(old), None),
        key,
        add_day=params.visit_days[key] if not old else None,
        source=source,
    )
    base["visit_minutes"][key] = params.visit_minutes[key]
    record = params.model_dump()
    return all(record.get(k) == v for k, v in base.items()) and (
        not params.overnight_ids or params.overnight_ids == _nights(bundle)
    )


def require_sourced_offer(service, session, parameters):
    """Accept new evidence only from this trip's server-side search cards.

    Saved evidence can be used after a new chat. Date changes and subsequent
    edits never need to retrieve addresses from the browser or the web again.
    """
    sources = parameters.get("web_visits")
    if not sources:
        return
    if not isinstance(sources, list):
        raise WorkspaceError("invalid_trip_planning_parameters", 422)
    proposal = session.proposal or {}
    if session.draft:
        bundle = (proposal.get("runtime_execution") or {}).get("planning_bundle") or {}
        if (
            len(session.draft) != 1
            or proposal.get("state") != "eligible"
            or (bundle.get("parameters") != session.draft[0].parameters)
        ):
            raise WorkspaceError("trip_revision_mismatch", 409)
    else:
        bundle = service.compiler_for_session(session)._planning_baseline_bundle or {}
    plan_id = bundle.get("plan", {}).get("plan_id")
    if not plan_id or plan_id != (proposal.get("child_plan_id") if session.draft else session.accepted_plan_id):
        raise WorkspaceError("trip_revision_mismatch", 409)
    previous = bundle["parameters"]
    if all(v in previous.get("web_visits", ()) for v in sources):
        return
    for turn in reversed(service.read_conversation(session).turns):
        offer = (turn.preference_event or {}).get("indoor")
        if not offer or offer["parent_id"] != session.accepted_plan_id:
            continue
        options = [row["parameters"] for row in offer["alternatives"]]
        if parameters in options and (offer["plan_id"] == plan_id or (session.draft and previous in options)):
            return
    raise WorkspaceError("trip_revision_mismatch", 409)


def _readings(pool, stamp):
    if not stamp or not pool:
        return None
    today = datetime.now(ZoneInfo(weather.ZONE)).date()
    if not 0 <= (stamp - today).days < weather.HORIZON:
        return None
    points = tuple(tuple(round(v, 3) for v in p["point"]) for p in pool)
    try:
        checked, grids = weather._fetch(points, int(time.time() // 900))
    except (requests.RequestException, ValueError, TypeError):
        return None
    for item, grid in zip(pool, grids, strict=True):
        item["weather"] = grid.get(stamp.isoformat())
    return checked


def _specific_interests(profile, pool):
    """Match a saved list only if every part is independently tagged. Never rewrite memory."""
    tags = {s.casefold() for p in pool for s in p["place_categories"]}
    ranked = copy(profile)
    ranked.interests = {}
    for label, sign in profile.interests.items():
        parts = re.split(r"\s+and\s+|和|、|以及", label)
        if label not in tags and len(parts) > 1 and all(len(s) >= 2 and s in tags for s in parts):
            ranked.interests.update(dict.fromkeys(parts, sign))
        else:
            ranked.interests[label] = sign
    return ranked


def _ranked(root, bundle, old, stamp, profile, request, discoveries=(), web_only=False):
    excluded = (
        set(bundle["plan"]["sequence"])
        | set(bundle["excluded_stop_ids"])
        | set(bundle["parameters"]["excluded_place_ids"])
    )
    origin = next(row for row in bundle["place_sources"] if row["entity_id"] == old)
    pool = []
    web = {v.place_id: v for v in discoveries}

    def label(name):
        return re.sub(r"[^a-z0-9]", "", name.lower().removeprefix("the "))

    seen = {label(r["name"]) for r in bundle["place_sources"] if r["entity_id"] in excluded}
    local = {r["place_id"]: r for r in discovery_places(root) if r["place_id"] in INDOOR_VISITS}
    catalog = {label(r["name"]): k for k, r in local.items()}
    for row in [*local.values(), *(v.catalog_row() for v in web.values())]:
        key = row["place_id"]
        name = label(row["name"])
        source = web.get(key)
        if key in excluded or name in seen or not name or (web_only and not source):
            continue
        if source and catalog.get(name) in excluded:
            continue
        if not source or name in catalog:
            theme, closed = INDOOR_VISITS[catalog[name] if source else key]
        else:
            theme, closed = source.categories[1], set()

        if stamp and (stamp.weekday() in closed or (stamp.month, stamp.day) in {(12, 25), (1, 1)}):
            continue
        if theme == "nature" and stamp and (stamp.month, stamp.day) == (12, 24):
            continue
        coord = row["display_coordinate"]
        point = coord["latitude"], coord["longitude"]
        km = _haversine_m(origin["latitude"], origin["longitude"], *point) / 1000
        if km > 165:
            continue
        seen.add(name)
        tags = [*row["place_categories"], "indoor", theme, *_THEMES.get(theme, ())]
        if not source or "museum" in tags or "museum" in name:
            tags.extend(["museum", "博物馆", "博物館", "indoor museum", "室内博物馆", "室內博物館"])
        pool.append(
            dict(
                place_id=key,
                name=row["name"],
                point=point,
                km=km,
                theme=theme,
                weather=None,
                place_categories=tags,
                source=source,
            )
        )
    checked = _readings(pool, stamp)
    if discoveries:
        profile = _specific_interests(profile, pool)
    profile.personalize(pool, np.full((len(pool), 1), 0.5))
    interests = set(bundle["parameters"]["interests"])
    ranked = []
    for item in pool:
        w = item["weather"]
        if w and any(issue != "Precipitation" for issue in w["issues"]):
            continue
        matches = profile.matching_interests(item)
        if item["feedback"] == -1 or -1 in matches.values() or profile.signals.get(item["theme"]) == -1:
            continue
        focus = request.theme == item["theme"]
        specific = (
            bool(matches)
            if item["source"]
            else any(tag.casefold() in _THEMES.get(item["theme"], ()) for tag in matches)
        )
        item["matched_interests"] = list(matches)[:3]
        fit = bool(
            interests.intersection(item["place_categories"]) or item["fit_topics"] or matches or item.get("learned_fit")
        )
        item["fit"] = fit
        item["score"] = (
            item["rank_score"]
            + 1.5 * focus
            + 0.45 * specific
            + 0.15 * fit
            - item["km"] / 500
            - (w["chance"] / 400 if w else 0.4)
        )
        ranked.append(item)
    return sorted(ranked, key=lambda p: (-p["score"], p["place_id"])), checked


def indoor_timing(bundle, params):
    """Show the same visit, driving and break budget in chat and the trip checks."""
    day = params.visit_days[params.indoor_id]
    row = bundle["days"][day - 1]
    path = [row["start_anchor_id"], *row["stop_ids"], row["end_anchor_id"]]
    durations = {(c["origin_id"], c["destination_id"]): c["duration_s"] for c in bundle["route_matrix"]["cells"]}
    drive = sum(durations[u, v] for u, v in zip(path, path[1:], strict=False) if u != v) / 60
    active = check_indoor_time(params, row, drive)
    return dict(drive=math.floor(drive + 0.5), active=math.floor(active + 0.5))


def _summary(bundle, item, params):
    names = {row["entity_id"]: row["name"] for row in bundle["place_sources"]}
    days = [" → ".join(names[k] for k in [*row["stop_ids"], row["end_anchor_id"]]) for row in bundle["days"]]
    w = item["weather"]
    return IndoorOption(
        parameters=params,
        name=item["name"],
        matched_interests=item["matched_interests"],
        theme=item["theme"],
        fit=item["fit"],
        **indoor_timing(bundle, params),
        chance=w["chance"] if w else None,
        issues=w["issues"] if w else [],
        days=days,
    )


def _evaluate(probe, params):
    operation = {"type": "replan_trip", "target": "trip", "source": "map", "parameters": params.model_dump()}
    return probe.compile([operation], accepted_plan_id=probe.parent_plan_id)


def _limits(bundle, old, request):
    """A new chat can still be revising the same timed day on a saved trip."""
    previous = bundle["parameters"]
    day = bundle["plan"]["day_assignments"][old]
    applies = previous.get("every_day") or (
        not request.every_day and previous["visit_days"].get(previous.get("indoor_id")) == day
    )
    drive = request.drive_minutes
    total = request.total_minutes
    return dict(
        day_drive_limit=drive if drive is not None or not applies else previous.get("day_drive_limit"),
        day_time_limit=total if total is not None or not applies else previous.get("day_time_limit"),
        every_day=request.every_day or bool(previous.get("every_day") and drive is None and total is None),
    )


def _compare(compiler, bundle, old, request, pool):
    # Ephemeral planning bundles never enter the user's draft or durable state.
    # Clicking a card uses the normal preview and independently checks the route again.
    with TemporaryDirectory(prefix="trip-choices-") as scratch:
        probe = copy(compiler)
        probe.planning_state_root = Path(scratch)
        options = []
        reason = None
        conflicts = []
        start = time.monotonic()
        for item in pool[:5]:
            if len(options) == 3 or time.monotonic() - start > 42:
                break
            key = item["place_id"]
            add = bool(request.add_quote)
            base = weather._change(
                bundle,
                bundle["parameters"].get("departure_date"),
                None if add else old,
                key,
                add_day=bundle["plan"]["day_assignments"][old] if add else None,
                source=item["source"],
            )
            base["visit_minutes"][key] = request.visit_minutes or 60
            params = IndoorTripParameters(
                **base,
                indoor_id=key,
                **_limits(bundle, old, request),
                overnight_ids=_nights(bundle) if request.keep_hotels else [],
            )
            try:
                result = _evaluate(probe, params)
            except IndoorTimeConflict as gap:
                conflicts.append(gap)
                continue
            except WorkspaceError as exc:
                reason = exc.code
                if reason in {"routing_rate_limited", "routing_budget_exceeded", "routing_cache_busy"}:
                    break
                continue
            if result.state != "eligible":
                continue
            child = result.runtime_execution["planning_bundle"]
            options.append((item["score"], _summary(child, item, params)))
    return options, reason, conflicts


def _target(compiler, session, request, forecast, zh):
    def stop(en, cn):
        return cn if zh else en

    proposal = session.proposal or {}
    bundle = getattr(compiler, "_planning_baseline_bundle", None)
    if session.draft:
        bundle = (proposal.get("runtime_execution") or {}).get("planning_bundle")
        if (
            len(session.draft) != 1
            or session.draft[0].type != "replan_trip"
            or not bundle
            or proposal.get("state") != "eligible"
            or bundle["plan"]["plan_id"] != proposal.get("child_plan_id")
            or session.draft[0].parameters != bundle["parameters"]
        ):
            return stop(
                "Finish or undo the current edit first. I’ll keep it intact.",
                "请先完成或撤销现在的修改，当前草稿会保留。",
            )
    elif bundle and bundle["plan"]["plan_id"] != session.accepted_plan_id:
        bundle = None
    if not bundle or not bundle["parameters"].get("end_city"):
        return stop(
            "Open Plan my own trip and preview a California itinerary first. I can then compare indoor routes against your actual stops and nights.",
            "请先用 Plan my own trip 预览一份加州行程。我就能按你的实际景点和住宿比较室内路线。",
        )
    if request.other_requirement == "multiple_days":
        return stop(
            "Should the time limits apply just to the rainy day or to every day? I kept your trip unchanged.",
            "时间上限只算下雨要换行程的那天，还是每天都要满足？行程未更改。",
        )
    if request.other_requirement:
        return stop(
            "I can check driving, visit time, day length and overnight stops. I can’t verify all your other requirements. Which are flexible?",
            "我可以核对车程、停留时间、全天用时和住宿。还有其他条件暂时无法核实，哪些可以放宽？",
        )
    if any(v is not None and not 1 <= v <= 1440 for v in (request.drive_minutes, request.total_minutes)) or (
        request.visit_minutes is not None and not 15 <= request.visit_minutes <= 480
    ):
        return stop(
            "Please specify a positive time budget and a visit of 15–480 minutes.",
            "请给出正数时间预算，室内停留时间支持 15 到 480 分钟。",
        )
    plan = bundle["plan"]
    assigned = plan["day_assignments"]
    if len(assigned) > 8:
        return stop(
            "I can compare up to eight visits at once. Please try a shorter trip.", "暂时只能同时比较最多八个景点。"
        )
    if request.add_quote and (len(assigned) >= 8 or request.replace_id):
        return stop(
            "Choose either one extra stop (eight visits maximum) or a replacement.",
            "可以新增一站（整趟最多八站），或指定一个景点来替换。请选其中一种。",
        )
    alerts = [v for v in (forecast or {}).get("visits", []) if v["weather"] and v["weather"]["issues"]]
    day = request.day
    if request.replace_id:
        if request.replace_id not in assigned or day is not None and assigned[request.replace_id] != day:
            return stop("Which day and stop should I replace?", "想换掉第几天的哪个景点？")
        day = assigned[request.replace_id]
    if day is None:
        day = alerts[0]["day"] if alerts else session.selected_day
    targets = [key for key, d in assigned.items() if d == day]
    risky = [v for v in alerts if v["day"] == day]
    old = request.replace_id or (targets[0] if len(targets) == 1 else risky[0]["id"] if len(risky) == 1 else None)
    if request.add_quote:
        if not targets:
            return stop("Which day with a planned visit should I add to?", "想在哪个已有行程的日期加一站？")
        old = targets[0]
    if old not in targets:
        return stop("Which visit should I swap for an indoor stop?", "想把哪个景点换成室内活动？")
    departure = bundle["parameters"].get("departure_date")
    stamp = date.fromisoformat(departure) + timedelta(days=day - 1) if departure else None
    return bundle, old, stamp


def _area(root, bundle, old):
    # Share only the nearest public gateway, never a pin, hotel, or the trip.
    origin = next(r for r in bundle["place_sources"] if r["entity_id"] == old)
    rows = json.loads((root / "configs/product_poi_catalogs/california_statewide/catalog.json").read_bytes())["places"]

    def distance(row):
        point = row["display_coordinate"]
        return _haversine_m(origin["latitude"], origin["longitude"], point["latitude"], point["longitude"])

    return min((r for r in rows if r["place_id"].startswith("ca_gateway_")), key=distance)["name"]


async def suggest_indoor(adapter, compiler, session, profile, request, forecast, event, zh, brief):
    target = _target(compiler, session, request, forecast, zh)
    if isinstance(target, str):
        return target, event
    bundle, old, stamp = target
    area = await run_blocking_to_completion(_area, compiler.repository_root, bundle, old)
    query = brief or ("Indoor " + (request.theme or "visitor") + " attractions")
    visits = await search_indoor(adapter, query, area, stamp, zh)
    return await run_blocking_to_completion(
        indoor_choices, compiler, session, profile, request, forecast, event, zh, visits, bool(brief)
    )


def indoor_choices(compiler, session, profile, request, forecast, event, zh, discoveries=(), web_only=False):
    def say(en, cn):
        return cn if zh else en

    def stop(en, cn):
        return say(en, cn), event

    target = _target(compiler, session, request, forecast, zh)
    if isinstance(target, str):
        return target, event
    bundle, old, stamp = target
    plan = bundle["plan"]
    day = plan["day_assignments"][old]
    if web_only and not discoveries:
        return stop(
            "I couldn't match a public venue page to a California street address. Try the venue's full name and city. Your trip is unchanged.",
            "没能将场馆来源与加州街道地址核对上。请试试场馆全名和城市，行程未改动。",
        )
    if event:
        profile.learn_topics(event)
        profile.apply_reward(profile.previous_pick(session.accepted_plan_id), event)
    pool, checked = _ranked(compiler.repository_root, bundle, old, stamp, profile, request, discoveries, web_only)
    choices, reason, conflicts = _compare(compiler, bundle, old, request, pool)
    if not choices:
        if conflicts:
            best = min(conflicts, key=lambda c: c.active)
            return stop(
                f"Day {best.day} exceeds your budget. One route needs {best.driving} min driving and {best.active} min including visits and breaks. Can you allow that much time? Nothing changed.",
                f"第 {best.day} 天超出预算。一条实际测算的路线需要开车 {best.driving} 分钟，含参观和休息共 {best.active} 分钟。可以留出这些时间吗？行程未更改。",
            )

        if reason and (reason.startswith("routing_") or reason == "trip_planning_road_connection_unavailable"):
            return stop(
                "Road checks are temporarily unavailable. Try again shortly. Nothing changed.",
                "暂时无法核对道路，请稍后重试。行程未更改。",
            )
        if not pool:
            return stop(
                "I couldn’t find a suitable indoor stop nearby. Try another day or departure date.",
                "附近暂时找不到合适的室内景点，可以试试别的一天或换个出发日期。",
            )
        return stop(
            "No checked route fit all those limits. Try a 30-minute visit or allow more time for driving. I kept your trip unchanged.",
            "还没有通过全部检查的路线。可以试试只参观 30 分钟，或放宽车程限制。行程未更改。",
        )
    short = profile.signals.get("short_drives") == 1
    choices.sort(key=lambda p: p[0] - p[1].drive / (90 if short else 540), reverse=True)
    original = next(row["name"] for row in bundle["place_sources"] if row["entity_id"] == old)
    offer = IndoorOptions(
        parent_id=session.accepted_plan_id,
        plan_id=plan["plan_id"],
        original=original,
        checked_at=checked,
        alternatives=[option for _, option in choices],
    )
    update = event.model_copy(update={"indoor": offer}) if event else PreferenceEvent(indoor=offer)
    headline = say(
        f"Day {day} · Indoor alternatives to {original}.", f"第 {day} 天 · 可以把 {original} 换成以下室内活动。"
    )
    if request.add_quote:
        headline = say(
            f"Day {day} · Add one indoor stop and keep all current visits.",
            f"第 {day} 天 · 加一站室内活动，保留原来所有景点。",
        )
    current = next((v["weather"] for v in (forecast or {}).get("visits", []) if v["id"] == old), None)
    if current and not request.add_quote:
        headline += say(
            f" Open-Meteo estimates {current['chance']}% precipitation there.",
            f" 原景点的 Open-Meteo 降水概率为 {current['chance']}%。",
        )
    if request.keep_hotels and _nights(bundle):
        headline += say(" All overnight stops stay the same.", " 每晚的住宿地点都不变。")
    return headline, update
