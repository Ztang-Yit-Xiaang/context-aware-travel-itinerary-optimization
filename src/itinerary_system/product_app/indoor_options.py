"""Turn venue and time requests into independently evaluated, read-only trip choices."""

from __future__ import annotations

import json
import math
import re
import time
from collections import Counter
from copy import copy
from datetime import date, datetime, timedelta
from itertools import islice
from pathlib import Path
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

import numpy as np
import requests

from . import trip_forecast as weather
from .california_places import INDOOR_VISITS, SF_ACADEMY
from .candidate_discovery import _haversine_m
from .choice_learning import (
    THEMES,
    TOPIC_LABELS,
    TripChoice,
    choice_topic,
    comparable_topics,
    comparison_menu,
    early_contrast,
    sourced_topic,
    topic_uncertainty,
)
from .choice_prediction import predict_offer
from .persistence import run_blocking_to_completion
from .travel_preferences import _SITUATIONAL, ComparisonScope, IndoorOption, IndoorOptions, PreferenceEvent
from .travel_research import search_indoor
from .trip_planning import (
    DayFitParameters,
    IndoorTripParameters,
    PersonalTripParameters,
    indoor_closed,
    validate_trip_parameters,
)
from .trip_replanner import IndoorTimeConflict, check_indoor_time, discovery_places, elapsed_day_minutes
from .workspace import WorkspaceError

# Prefer a genuinely local comparison over crossing a city to fill a third
# slot. This is a search order only. The compiler still checks each road.
LOCAL_KM = 10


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


def offer_current(session, offer):
    """Only the displayed trip and its checked sibling options can be selected."""
    if offer.parent_id != session.accepted_plan_id:
        return False
    if session.draft:
        proposal = session.proposal or {}
        if (
            len(session.draft) != 1
            or proposal.get("state") != "eligible"
            or (
                proposal.get("child_plan_id") != offer.plan_id
                and not any(session.draft[0].parameters == c.parameters.model_dump() for c in offer.alternatives)
            )
        ):
            return False
    elif offer.plan_id != session.accepted_plan_id:
        return False
    return True


def current_options(session, profile):
    """Expose only a still-previewable comparison from this conversation."""
    if not profile.comparison:
        return []
    source, offer = profile.comparison
    if not offer_current(session, offer):
        return []
    pick = next(
        (r.pick for r in profile.choices if r.source == source and not r.undone and not r.decision),
        profile.temporary_pick,
    )
    return [
        dict(
            number=i + 1,
            selected_in_comparison=pick == i,
            name=c.name,
            theme=c.theme,
            choice_basis=c.choice_basis,
            choice_weather=offer.weather,
            driving_minutes=c.drive,
            day=c.parameters.visit_days[c.parameters.focus_id],
            visit_minutes=c.parameters.visit_minutes[c.parameters.focus_id],
            all_visits_minutes=sum(
                c.parameters.visit_minutes[key]
                for key, d in c.parameters.visit_days.items()
                if d == c.parameters.visit_days[c.parameters.focus_id]
            ),
            total_limit_minutes=c.parameters.day_time_limit,
            drive_limit_minutes=c.parameters.day_drive_limit,
            fixed_nights=bool(c.parameters.overnight_ids),
            comparison_mode="flexible" if offer.allows_outdoors else "indoor",
            total_minutes=c.active,
            days_and_stays=c.days,
            precipitation_percent=c.chance,
        )
        for i, c in enumerate(offer.alternatives)
    ]


_SHORTEST_DRIVE = re.compile(
    r"\b(?:shortest drive|least driving)\b|[车車]程最短|[开開][车車]最少|最少[开開][车車]", re.I
)


def _referenced_card(cards, quote):
    """Resolve references against the displayed order, never the driving day or a time."""
    refs = {
        i
        for i, (en, cn) in enumerate(zip(("first", "second", "third"), "一二三", strict=True))
        if re.search(
            rf"\b{en}\b(?!\s+(?:day|night|stop|hour|minute|week)\b)|"
            rf"\b(?:option|choice|plan|number)\s*#?\s*{i + 1}\b|#{i + 1}\b|"
            rf"\b(?:pick|choose|take)\s+{i + 1}\s*(?:please)?[.!]?\s*$|"
            rf"(?:第|方案|选项|選項)\s*[{i + 1}{cn}](?!\s*(?:\d|十|[天日站晚周夜]|[个個]?\s*小[时時]|分))|"
            rf"[选選]\s*[{i + 1}{cn}]\s*[吧了]?[.。!！]?\s*$|"
            rf"^\s*[{i + 1}{cn}][.。!！]?\s*$",
            quote,
            re.I,
        )
    }
    if re.search(
        r"\b(?:last|final) (?:one|option|card|plan|choice)\b|最[后後]那?(?:一|1)?[个個项項种種张張](?!\s*(?:小[时時]|星期|月|景[点點]))",
        quote,
        re.I,
    ):
        refs.add(len(cards) - 1)
    if len(cards) == 3 and re.search(r"\bmiddle (?:one|option|card|plan|choice)\b|中[间間]那?[个個项項]", quote, re.I):
        refs.add(1)
    if len(cards) == 2:
        if re.search(r"\bformer\b|前者", quote, re.I):
            refs.add(0)
        if re.search(r"\blatter\b|[后後]者", quote, re.I):
            refs.add(1)
    # A travel-time comparison identifies a choice only when there is a
    # unique winner at the precision the traveler can see.
    if _SHORTEST_DRIVE.search(quote):
        least = min(c.drive for c in cards)
        refs.update(i for i, c in enumerate(cards) if c.drive == least)
    if not refs:
        # A partial name or theme must distinguish a single card. Never
        # assign credit to one of two museums for "the museum".
        words = set(re.findall(r"[a-z]{4,}", quote.casefold())) - {
            "museum",
            "hall",
            "university",
            "park",
            "center",
            "theatre",
            "national",
        }
        for i, card in enumerate(cards):
            if (
                card.name.casefold() in quote.casefold()
                or words.intersection(re.findall(r"[a-z]{4,}", card.name.casefold()))
                or any(tag in quote.casefold() for tag in THEMES.get(card.theme, ()))
            ):
                refs.add(i)
    return next(iter(refs)) if len(refs) == 1 else None


def numbered_pick(message):
    """A complete, unambiguous selection needs no new venue search."""
    return re.fullmatch(
        r"[123一二三][.。!！]?|(?:(?:(?:just |only )?for this trip|just for today|this time)[, ]+)?"
        r"(?:(?:i(?:['’]ll| will)? )?(?:take|choose|pick|go with) (?:the )?)?"
        r"(?:option|choice|plan) *#?[123](?:,? please)?[.!]?"
        r"|(?:[这這]次|只限今天)?[，, ]*(?:我)?(?:就)?[选選](?:方案|[选選][项項])?第?[123一二三][个個]?[吧了]?[。！!]?",
        message.strip(),
        re.I,
    )


def _explain_options(offer, chinese):
    """Use the checked cards as shown, before any subsequent pick or preview."""

    def say(en, zh):
        return zh if chinese else en

    cards = offer.alternatives
    lines = []
    for i, card in enumerate(cards, 1):
        line = say(
            f"{i}. {card.name} · {card.drive} min driving, {card.active} min total",
            f"{i}. {card.name} · 车程 {card.drive} 分钟，当天共 {card.active} 分钟",
        )
        limit = card.parameters.day_time_limit
        if limit is not None:
            spare = limit - card.active
            line += (
                say(f" ({spare} min to spare)", f"（还剩 {spare} 分钟）")
                if spare
                else say(" (no spare time)", "（没有余量）")
            )
        if card.changed_minutes is not None:
            line += say(
                f" · Visit shortened to {card.changed_minutes} min", f" · 参观缩短到 {card.changed_minutes} 分钟"
            )
        if card.moved_to:
            line += say(f" · Visit moved to Day {card.moved_to}", f" · 改到第 {card.moved_to} 天参观")
        if card.choice_basis == "topic":
            topic = say(*TOPIC_LABELS.get(card.theme, ("this theme", "这个主题")))
            line += say(f" · Earlier picks suggest you might enjoy {topic}", f" · 之前的选择显示你可能喜欢{topic}")
        elif card.matched_interests or card.fit:
            line += say(" · Matches your interests", " · 符合你的兴趣")
        lines.append(line)
    # Only compare at the same precision as the displayed driving times.
    drives = [c.drive for c in cards]
    if len(cards) > 1:
        if drives.count(min(drives)) == 1:
            first = drives.index(min(drives)) + 1
            # Compare the shortest drive to the top recommendation when they differ.
            other = 2 if first == 1 else 1
            gap = drives[other - 1] - min(drives)
            lines.append(
                say(
                    f"Option {first} has the shortest drive, {gap} min less than option {other}.",
                    f"方案 {first} 车程最短，比方案 {other} 少开 {gap} 分钟。",
                )
            )
        else:
            lines.append(say("There’s a tie for the shortest drive.", "车程最短的方案有并列。"))
    bases = {c.choice_basis for c in cards}
    if offer.weather and bases & {"indoor", "outdoor"}:
        setting = say("indoor stops", "室内活动") if "indoor" in bases else say("outdoor stops", "户外活动")
        weather = say("rain", "雨天") if offer.weather == "rain" else say("sunshine", "晴天")
        lines.append(
            say(
                f"For {weather}, your earlier picks pointed toward {setting}. That alone doesn’t tell me your favorite subject.",
                f"按{weather}考虑，你之前的选择倾向于{setting}。仅凭这一点，无法判断你更喜欢哪类主题。",
            )
        )
    elif "topic" not in bases:
        lines.append(
            say(
                "Your earlier choices didn’t clearly point to a particular theme here.",
                "从之前的选择还看不出你对这些主题有明确偏好。",
            )
        )
    lines.append(say("Your trip is unchanged.", "行程未更改。"))
    return "\n".join(lines)


def comparison_reply(profile, reading, message):
    """The model can resolve a reference but cannot invent a destination or a reward."""
    reply = reading.option_reply if reading else None
    source, offer = profile.comparison
    event = PreferenceEvent(comparison_ref=source)
    quote = reply.quote.strip() if reply else message.strip()
    chinese = re.search(r"[\u3400-\u9fff]", message)
    clarify = (
        "想先看看哪个方案？可以说方案编号，或直接点预览。行程还没有更改。"
        if chinese
        else "Which option should we look at? Say its number or open a preview. Your trip is unchanged."
    )
    if reply and reply.intent == "explain":
        return _explain_options(offer, chinese), event
    if reply and reply.intent != "choose":
        # A traveler may opt out after previewing, before picking a number.
        return reading.answer.strip() or clarify, event.model_copy(
            update={"temporary_choice": bool(_SITUATIONAL.search(message))}
        )
    if (
        not quote
        or quote not in message
        or re.search(
            r"[?？]|\b(?:not|never|don.t|won.t|can.t|wouldn.t|if|maybe|might|instead of|could we|what|when|why|how)\b|"
            r"不[要选選去]|别|別|如果|假如|可能|[吗嗎]|或[者是]|[几幾]分|多久|怎[么麼]",
            message,
            re.I,
        )
    ):
        return clarify, event
    by_drive = bool(_SHORTEST_DRIVE.search(message))
    index = _referenced_card(offer.alternatives, message if by_drive else quote)
    if index is None or index >= len(offer.alternatives) or (reply and reply.number and index != reply.number - 1):
        return clarify, event
    name = offer.alternatives[index].name
    note = (
        f"先选第 {index + 1} 个方案，{name}。可以预览整条路线，保存后才会更新行程。"
        if chinese
        else f"Your pick is option {index + 1}, {name}. Preview the full route before saving it to your trip."
    )
    if offer.temporary or _SITUATIONAL.search(message):
        note += (
            " 仅限这次，不计入旅行偏好。"
            if chinese
            else " Just for this trip. This comparison won’t affect future suggestions."
        )
        return note, event.model_copy(update={"temporary_choice": True, "choice_index": index})
    if not by_drive and (row := TripChoice.from_offer(source, offer)):
        limit = row.model_copy(update={"pick": index, "via": "chat"}).limited_by()
        if limit == "time":
            note += (
                " 时间安排可能影响了这次选择，我不会据此判断你喜欢哪类景点。"
                if chinese
                else " Timing may have influenced this pick, so I won’t infer a favorite type of stop."
            )
        elif limit == "forecast":
            note += (
                " 天气条件难以比较，这次选择不会改变你的景点偏好。"
                if chinese
                else " The weather tradeoff is unclear, so this won’t change your interests."
            )
        elif limit == "setting":
            note += (
                " 这次只参考类似天气下的室内外选择，不推断你喜欢哪类景点。"
                if chinese
                else " I’ll use the indoor or outdoor choice in similar weather without assuming a favorite topic."
            )
    return note, event.model_copy(update={"choice_index": index, "by_drive": by_drive})


def require_sourced_offer(service, session, parameters):
    """Bind new sources and changes to checked cards in this conversation.

    Saved evidence can be used after a new chat. Date changes and subsequent
    edits never need to retrieve addresses from the browser or the web again.
    """
    sources = parameters.get("web_visits", [])
    timed = "timed_id" in parameters
    if not sources and not timed and not (session.draft and "indoor_id" in parameters):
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
    if not bundle and not session.draft and timed and any(isinstance(v, dict) and v.get("worship") for v in sources):
        # A new trip can start on the demo itinerary, with no prior planning bundle.
        # Still require this account's exact checked card against the accepted parent.
        plan_id = session.accepted_plan_id
    if not plan_id or plan_id != (proposal.get("child_plan_id") if session.draft else session.accepted_plan_id):
        raise WorkspaceError("trip_revision_mismatch", 409)
    previous = bundle.get("parameters", {})
    known = all(v in previous.get("web_visits", ()) for v in sources)
    if known and not timed and not session.draft:
        return
    if timed and previous.get("timed_id") and parameters.get("departure_date"):
        if parameters == weather._change(bundle, parameters["departure_date"]):
            return
    turns = service.read_conversation(session).turns
    for turn in reversed(turns):
        event = turn.preference_event or {}
        linked = turn is turns[-1] or (
            event.get("routes") and (turns[-1].preference_event or {}).get("comparison_ref") == turn.turn_id
        )
        offer = event.get("indoor") or (event.get("routes") if linked else None)
        if not offer or offer["parent_id"] != session.accepted_plan_id:
            continue
        options = [row["parameters"] for row in offer["alternatives"]]
        if parameters in options and (offer["plan_id"] == plan_id or (session.draft and previous in options)):
            # Only this exact trip and card can replace a whole preview. A
            # client-supplied operation ID alone cannot authorize a multi-edit.
            return (plan_id, parameters)
    if timed or not known:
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


def _other_day_topics(bundle, old, stamp, indoor, outdoor, excluded):
    """Count days with nearby topic contrasts, never treating proximity as a road check."""
    assignments = bundle["plan"]["day_assignments"]
    here = assignments[old]
    by_day = {}

    def nearby(anchor, point):
        distance = _haversine_m(anchor["latitude"], anchor["longitude"], point["latitude"], point["longitude"])
        return distance <= 1000 * LOCAL_KM

    for anchor in bundle["place_sources"]:
        day = assignments.get(anchor["entity_id"])
        if not day or day == here:
            continue
        when = stamp + timedelta(days=day - here) if stamp else None

        topics = set()
        for key, row in indoor.items():
            theme, closed = INDOOR_VISITS[key]
            if (
                key not in excluded
                and not indoor_closed(when, theme, closed)
                and nearby(anchor, row["display_coordinate"])
            ):
                topics.add(theme)
        for key, row in outdoor.items():
            if key not in excluded and nearby(anchor, row):
                topics.add(choice_topic(weather.TAGS[key][0]))
        if len(topics) >= 2:
            by_day.setdefault(day, set()).update(topics)
    # Do not overweight a city just because it contains several similar museums.
    return Counter(topic for topics in by_day.values() for topic in topics)


def _ranked(root, bundle, old, stamp, profile, request=None, discoveries=(), web_only=False, saved=None, *, named=None):
    # A whole-route comparison draws from the same local venues and weather
    # filters, without the follow-up rules for a particular day.
    flexible = request is None or request.mode == "flexible"
    requested_theme = request.theme if request else None
    scenario = request.weather if request else None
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
    if saved and not web_only:
        # A preview may have removed a stop from the saved itinerary. Returning
        # to it is a discard, not a fresh recommendation.
        excluded.update(saved["plan"]["sequence"])
        seen.update(label(r["name"]) for r in saved["place_sources"] if r["entity_id"] in excluded)
    if request and request.more_quote:
        # Filter before ranking and road checks. Online results and the local
        # catalog can have different IDs for the same venue.
        excluded.update(profile.shown_places)
        seen.update(label(name) for name in profile.shown_places.values())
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
            if theme == "other":
                theme = sourced_topic(source.categories)

        if indoor_closed(stamp, theme, closed):
            continue
        coord = row["display_coordinate"]
        point = coord["latitude"], coord["longitude"]
        km = _haversine_m(origin["latitude"], origin["longitude"], *point) / 1000
        if km > 165:
            continue
        seen.add(name)
        tags = [*row["place_categories"], "indoor", theme, *THEMES.get(theme, ())]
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
    outdoor = {}
    if flexible and not web_only:
        # Use the same public, routable places as the weather planner. No ferry,
        # guided tours, or park hikes as quick stops to fill spare minutes.
        places = {p["name"].lower().replace(" ", "_"): p for p in weather.SOCIAL_MUST_GO_PLACES}
        places.update(weather.COAST_VISITS)
        if named:
            places[named["entity_id"]] = named
        for key, tags in weather.TAGS.items():
            requested = named and named["entity_id"] == key
            if key in excluded or key not in places or ("hiking" in tags and not requested) or key == "hearst_castle":
                continue
            row = places[key]
            outdoor[key] = row
            point = row["latitude"], row["longitude"]
            km = _haversine_m(origin["latitude"], origin["longitude"], *point) / 1000
            if km <= 165 and label(row["name"]) not in seen:
                pool.append(
                    dict(
                        place_id=key,
                        name=row["name"],
                        point=point,
                        km=km,
                        theme=tags[0],
                        weather=None,
                        place_categories=tags,
                        source=None,
                    )
                )
    if requested_theme and not web_only:
        # A requested type is a constraint on this comparison. A learned
        # preference only affects ranking. Never fill a history request with
        # unrelated stops because the nearby history museum is closed.
        pool = [item for item in pool if item["theme"] == requested_theme]
    checked = _readings(pool, stamp)
    if discoveries:
        profile = _specific_interests(profile, pool)
    for item in pool:
        item["choice_context"] = flexible
    profile.personalize(pool, np.full((len(pool), 1), 0.5), weather=scenario)
    interests = set(bundle["parameters"]["interests"])
    ranked = []
    for item in pool:
        w = item["weather"]
        if item["place_id"] in weather.TAGS and stamp and (not w or w["issues"]):
            continue
        if w and any(issue != "Precipitation" for issue in w["issues"]):
            continue
        matches = profile.matching_interests(item)
        if item["feedback"] == -1 or -1 in matches.values() or profile.signals.get(item["theme"]) == -1:
            continue
        focus = requested_theme == item["theme"]
        specific = (
            bool(matches) if item["source"] else any(tag.casefold() in THEMES.get(item["theme"], ()) for tag in matches)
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
    ranked.sort(key=lambda p: (-p["score"], p["place_id"]))
    if scenario and flexible and not requested_theme and ranked:
        # Make contrasts possible before the three-card search stops. Preserve
        # the best candidate, evaluate the best different setting and a coast
        # option when available. All still need the same full route checks.
        first = ranked[0]
        for index, test in enumerate(
            (
                lambda p: ("indoor" in p["place_categories"]) != ("indoor" in first["place_categories"]),
                lambda p: p["theme"] == "coast",
            ),
            start=1,
        ):
            match = next((p for p in ranked if test(p)), None)
            if match and ranked.index(match) > index:
                ranked.remove(match)
                ranked.insert(index, match)
    # General indoor requests also include web results. Only a specific
    # search or an explicit interest should outrank the local comparison.
    if not (requested_theme or web_only or any(p["matched_interests"] or p["fit_topics"] for p in ranked)):
        ranked.sort(key=lambda p: p["km"] > LOCAL_KM)
        for item in ranked:
            item["fallback"] = item["km"] > LOCAL_KM
    if request and len(ranked) > 3 and _open_comparison(request, profile, ranked, web_only):
        reach = _other_day_topics(bundle, old, stamp, local, outdoor, excluded)
        if reach:
            for item in ranked:
                item["other_days"] = reach[choice_topic(item["theme"])]
    return ranked, checked


def _drive(bundle, day, *, final_only=False):
    row = bundle["days"][day - 1]
    path = [row["start_anchor_id"], *row["stop_ids"], row["end_anchor_id"]]
    durations = {(c["origin_id"], c["destination_id"]): c["duration_s"] for c in bundle["route_matrix"]["cells"]}
    if final_only:
        path = path[-2:]
    return sum(durations[u, v] for u, v in zip(path, path[1:], strict=False) if u != v) / 60


def indoor_timing(bundle, params, day=None):
    """Match itinerary driving labels. Round up the total to avoid overstating spare time."""
    day = day or params.visit_days[params.focus_id]
    drive = _drive(bundle, day)
    active = check_indoor_time(params, bundle["days"][day - 1], drive, final_leg=_drive(bundle, day, final_only=True))
    return dict(drive=math.floor(drive + 0.5), active=math.ceil(active - 1e-6))


def _edited_day_budget(params, plan, certificate):
    """The request supplies limits only. Use the edited plan's own checked schedule."""
    if (
        not certificate
        or certificate.get("comparison_eligibility") != "eligible"
        or certificate.get("evaluation_status") not in {"PASSED", "PASSED_WITH_WARNINGS"}
        or certificate.get("plan_id") != plan["plan_id"]
        or certificate.get("plan_content_hash") != plan["content_hash"]
    ):
        return None
    metrics = certificate.get("metrics") or {}
    original = params.visit_days[params.focus_id]
    current = plan["day_assignments"].get(params.focus_id)
    checked = []
    for row in plan["ordered_days"]:
        day = row["day"]
        if not params.every_day and day not in (original, current):
            continue
        prefix = f"day_{day}_"
        drive = metrics.get(prefix + "travel_minutes")
        visits = metrics.get(prefix + "visit_minutes")
        waits = metrics.get(prefix + "waiting_minutes")
        transfers = metrics.get(prefix + "access_transfer_minutes", 0)
        if not all(type(n) in (float, int) and math.isfinite(n) and n >= 0 for n in (drive, visits, waits, transfers)):
            return None
        # The evaluator records a separate break field on evening schedules,
        # including when there are zero breaks. Only those waits count toward the cap.
        evening = prefix + "break_minutes" in metrics
        active = elapsed_day_minutes(drive, params.pace, visits) + (waits if evening else 0)
        if (params.day_drive_limit and drive > params.day_drive_limit + 1e-6) or (
            params.day_time_limit and active > params.day_time_limit + 1e-6
        ):
            return None
        timing = dict(day=day, drive=math.floor(drive + 0.5), active=math.ceil(active - 1e-6), evening=evening)
        extra = math.ceil(transfers + (0 if evening else waits) - 1e-6)
        if extra:
            timing["extra"] = extra
        checked.append(timing)
    if not checked:
        return None
    base = params.model_dump(include={"day_drive_limit", "day_time_limit", "overnight_ids"})
    if any(plan["lodging_assignments"].get(str(i)) != key for i, key in enumerate(params.overnight_ids, 1)):
        base["overnight_ids"] = []
    return {"base": base, "checked_days": checked}


def checked_day_budget(bundle, plan, certificate=None):
    """Carry the checked time with the exact route, independent of the weather request."""
    if not bundle or not ({"indoor_id", "timed_id"} & bundle["parameters"].keys()):
        return None
    if not plan.get("plan_id") or not plan.get("content_hash"):
        return None
    if any(bundle["plan"].get(k) != plan[k] for k in ("plan_id", "content_hash")):
        params = validate_trip_parameters(bundle.get("effective_parameters") or bundle["parameters"])
        return _edited_day_budget(params, plan, certificate)
    params = validate_trip_parameters(bundle["parameters"])
    base = params.model_dump(
        include={"timed_id", "indoor_id", "visit_days", "day_drive_limit", "day_time_limit", "overnight_ids"}
    )
    base["web_visits"] = [
        {"worship": {"day": v.worship.day, "evening": v.worship.evening}} for v in params.web_visits if v.worship
    ]
    return {"base": base, "timing": indoor_timing(bundle, params)}


def _summary(bundle, item, params, changed=None):
    names = {row["entity_id"]: row["name"] for row in bundle["place_sources"]}
    days = [" → ".join(names[k] for k in [*row["stop_ids"], row["end_anchor_id"]]) for row in bundle["days"]]
    w = item["weather"]
    return IndoorOption(
        parameters=params,
        **(changed or {}),
        name=item["name"],
        matched_interests=item["matched_interests"],
        theme=item["theme"],
        fit=item["fit"],
        choice_fit=item.get("choice_fit", False),
        choice_basis=item.get("choice_basis"),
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
        not request.every_day
        and previous["visit_days"].get(previous.get("timed_id") or previous.get("indoor_id")) == day
    )
    drive = request.drive_minutes
    total = request.total_minutes
    return dict(
        day_drive_limit=drive if drive is not None or not applies else previous.get("day_drive_limit"),
        day_time_limit=total if total is not None or not applies else previous.get("day_time_limit"),
        every_day=request.every_day or bool(previous.get("every_day") and drive is None and total is None),
    )


def _fit_visit(params, gap, key):
    """Use measured road minutes, never a straight-line estimate or extra time."""
    if (
        not params.day_time_limit
        or gap.day != params.visit_days[key]
        or gap.active <= params.day_time_limit
        or (params.day_drive_limit and gap.driving > params.day_drive_limit)
    ):
        return None
    room = params.visit_minutes[key] + params.day_time_limit - gap.active
    minutes = (room // 5) * 5
    if minutes < 30:
        return None
    return params.model_copy(update={"visit_minutes": {**params.visit_minutes, key: minutes}})


def _reschedule(bundle, old, request, stamp, limits, readings):
    """Offer one reversible change at a time. Keep fixed activities and explicit durations."""
    day = bundle["plan"]["day_assignments"][old]
    data = weather._change(bundle, bundle["parameters"].get("departure_date"))
    base = {k: v for k, v in data.items() if k in PersonalTripParameters.model_fields}
    names = {row["entity_id"]: row for row in bundle["place_sources"]}
    targets = bundle["days"][day - 1]["stop_ids"]
    for key in targets:
        if key in {"channel_islands", "redwood_national_park", "hearst_castle"}:
            continue
        place = names[key]
        item = dict(
            name=place["name"], theme="keep", matched_interests=[], fit=False, weather=readings.get(key), score=0.5
        )
        if (
            (request.shorten_quote or key not in bundle["parameters"]["visit_minutes"])
            and base["visit_minutes"][key] > 30
            and limits["day_time_limit"]
        ):
            if not item["weather"] or not item["weather"]["issues"]:
                yield item, DayFitParameters(**base, timed_id=key, **limits), key, None
        if not (request.move_quote and len(targets) > 1 and stamp and key in weather.TAGS | INDOOR_VISITS):
            continue
        for offset in (1, -1):
            dest = day + offset
            if (
                not 1 <= dest <= len(bundle["days"])
                or request.move_to_day not in (None, dest)
                or dest in base.get("stay_days", ())
            ):
                continue
            on = stamp + timedelta(days=offset)
            if (
                (on.month, on.day) in {(12, 25), (1, 1)}
                or key in INDOOR_VISITS
                and on.weekday() in INDOOR_VISITS[key][1]
            ):
                continue
            point = dict(point=(place["latitude"], place["longitude"]), weather=None)
            _readings([point], on)
            if not point["weather"] or point["weather"]["issues"]:
                continue
            remain = next(k for k in targets if k != key)
            params = DayFitParameters(
                **{**base, "visit_days": {**base["visit_days"], key: dest}}, timed_id=remain, **limits
            )
            yield dict(item, weather=point["weather"]), params, None, dict(moved_to=dest)


def _candidates(bundle, old, request, pool, stamp, readings):
    limits = dict(**_limits(bundle, old, request), overnight_ids=_nights(bundle) if request.keep_hotels else [])
    if request.mode == "flexible" and not request.replace_id and not request.add_quote and not request.visit_minutes:
        yield from _reschedule(bundle, old, request, stamp, limits, readings)
    for item in islice(pool, 6):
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
        if key in weather.TAGS:
            params = DayFitParameters(**base, timed_id=key, **limits)
        else:
            params = IndoorTripParameters(**base, indoor_id=key, **limits)
        yield item, params, None if request.visit_minutes else key, None


def _open_comparison(request, profile, pool, web_only):
    # Let specific requests, a clear favorite and one-off comparisons stand.
    # Exploration is for ordinary local options, not a reason to call search.
    return (
        not web_only
        and not request.theme
        and not request.temporary
        and not request.keep_visits_quote
        and not request.move_quote
        and not request.shorten_quote
        and not profile.signals.get("short_drives")
        and not any(p["fit"] or p.get("feedback") for p in pool[:3])
    )


def _probes(pool, old):
    # The first three define the normal ranking. Spend at most two extra
    # checks on local peers. Verification order can differ from ranking.
    elsewhere = Counter({choice_topic(p["theme"]): p["other_days"] for p in pool if "other_days" in p})
    if not elsewhere:
        local = {item["place_id"] for item in pool if item["km"] <= LOCAL_KM}
        local.add(old)
        elsewhere.update(theme for k, (theme, _) in INDOOR_VISITS.items() if k not in local)
        elsewhere.update(
            choice_topic(tags[0])
            for k, tags in weather.TAGS.items()
            if k not in local and "hiking" not in tags and k != "hearst_castle"
        )
    covered = {choice_topic(p["theme"]) for p in pool[:3]}

    def priority(item):
        if item["km"] > LOCAL_KM:
            return (True, False, 0)
        theme = choice_topic(item["theme"])
        return (False, theme in covered, -elsewhere[theme])

    tail = sorted(pool[3:], key=priority)
    return pool[:3] + tail, elsewhere


def routing_paused(error: WorkspaceError) -> bool:
    # Provider-wide limits cannot be resolved by trying a different stop.
    return error.status_code == 429 or error.code in {"routing_cache_busy", "routing_forbidden_or_quota_exceeded"}


def _compare(compiler, bundle, old, request, pool, stamp, readings, explore=False, peer=None):
    # A probe cannot write a draft. Each shorter version runs the same compiler
    # again, including the independent whole-trip check, before it earns a card.
    with TemporaryDirectory(prefix="trip-choices-") as scratch:
        probe = copy(compiler)
        probe.planning_state_root = Path(scratch)
        # The versions compared here read the same official pages; they share one read.
        probe.official_source_batch = {}
        probe.comparison_legs = {}
        options = []
        nearby = 0
        reason = None
        conflicts = []
        start = time.monotonic()
        extra = 0

        def check_order():
            # Only explore early after both leading stops fit at full length.
            # A tight day needs the normal third option more than a new contrast.
            yield from pool[:2]
            if (
                peer
                and len(options) == 2
                and all(
                    card.parameters.focus_id == item["place_id"]
                    and card.changed_minutes is None
                    and card.moved_to is None
                    for (_, card), item in zip(options, pool[:2], strict=True)
                )
            ):
                yield dict(peer, early_probe=True)
                yield from (item for item in pool[2:] if item is not peer)
            else:
                yield from pool[2:]

        for item, params, trim, changed in _candidates(bundle, old, request, check_order(), stamp, readings):
            elapsed = time.monotonic() - start
            if elapsed > 42:
                reason = reason or "routing_comparison_time_limit"
                break
            if len(options) >= 3 and (
                not explore
                or extra >= 2
                or item.get("km", math.inf) > LOCAL_KM
                or elapsed > 20
                or any(c.changed_minutes is not None or c.moved_to is not None for _, c in options)
            ):
                if explore and elapsed > 20 and extra < 2 and item.get("km", math.inf) <= LOCAL_KM:
                    reason = reason or "routing_comparison_time_limit"
                break
            if item.get("fallback") and nearby >= 2:
                break
            exploring = len(options) >= 3
            if exploring:
                extra += 1
            try:
                try:
                    result = _evaluate(probe, params)
                except IndoorTimeConflict as gap:
                    # An exploratory check must not shorten a visit or crowd out a
                    # full-length alternative just because it ran earlier.
                    shorten = trim and not exploring and not item.get("early_probe")
                    shorter = _fit_visit(params, gap, trim) if shorten else None
                    if shorter is None:
                        conflicts.append(gap)
                        continue
                    changed = dict(
                        previous_minutes=params.visit_minutes[trim],
                        changed_minutes=shorter.visit_minutes[trim],
                    )
                    params = shorter
                    result = _evaluate(probe, params)
                if result.state != "eligible" or (item["theme"] == "keep" and not changed):
                    continue
                child = result.runtime_execution["planning_bundle"]
                if changed and changed.get("moved_to"):
                    changed["moved_active"] = indoor_timing(child, params, changed["moved_to"])["active"]
                options.append((item["score"], _summary(child, item, params, changed)))
                if item.get("fallback") is False:
                    nearby += 1
            except IndoorTimeConflict as gap:
                conflicts.append(gap)
            except WorkspaceError as exc:
                reason = exc.code
                if routing_paused(exc):
                    break
    return options, reason, conflicts


def displayed_trip(compiler, session, zh):
    """Only the active personal trip or an exact, checked one-operation preview."""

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
    return bundle


def _target(compiler, session, request, forecast, zh):
    def stop(en, cn):
        return cn if zh else en

    bundle = displayed_trip(compiler, session, zh)
    if isinstance(bundle, str):
        return bundle
    if request.other_requirement == "multiple_days":
        if not request.daily_scope_quote:
            return stop(
                "Which day should I compare? Choose one day so I can check the routes and overnight stops.",
                "想比较第几天的方案？选一天，我会一起核对路线和住宿。",
            )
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
        day = alerts[0]["day"] if alerts and request.mode == "indoor" else session.selected_day
    stays = bundle["parameters"].get("stay_days", ())
    if day in stays or request.move_to_day in stays:
        return stop("That's a hotel rest day. Which other day would work?", "那天已安排留在酒店休息，想换到哪一天？")
    targets = [key for key, d in assigned.items() if d == day]
    risky = [v for v in alerts if v["day"] == day]
    old = request.replace_id or (targets[0] if len(targets) == 1 else risky[0]["id"] if len(risky) == 1 else None)
    if request.add_quote:
        if not targets:
            return stop("Which day with a planned visit should I add to?", "想在哪个已有行程的日期加一站？")
        old = targets[0]
    if request.mode == "flexible":
        if not (request.total_minutes or request.drive_minutes or request.alternatives_quote):
            return stop(
                "How much time do you have for the day or for driving?", "当天总共能用多少时间，或最多能开多久？"
            )
        if (
            request.move_quote
            and request.move_to_day is not None
            and (abs(request.move_to_day - day) != 1 or not 1 <= request.move_to_day <= len(bundle["days"]))
        ):
            return stop("Which neighboring day can take a visit?", "可以挪到行程里相邻的哪一天？")
        if targets and not request.replace_id:
            durations = {v["poi_id"]: v["visit_duration_minutes"] for v in plan["selected_stops"]}
            old = old or max(targets, key=durations.get)
    if old not in targets:
        return stop("Which day and visit should I change?", "想调整第几天的哪个景点？")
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


def _next_request(session, profile, request, zh):
    """Resume the current comparison, never a saved preference or a different trip."""
    if not profile.comparison and request.day and (request.total_minutes or request.drive_minutes):
        # After a failed check with changed limits there are no active cards.
        # A new, independently specified day and budget can still be checked.
        return request.model_copy(update={"more_quote": None, "alternatives_quote": request.more_quote})
    if not current_options(session, profile) or not (scope := profile.comparison[1].scope):
        return (
            "想换哪一天的景点？请告诉我当天的时间和住宿要求。"
            if zh
            else "Which day should I check again? Tell me the time and hotel limits to keep."
        )
    if request.day and request.day != scope.day:
        return request.model_copy(update={"more_quote": None})
    previous = profile.comparison[1]
    params = previous.alternatives[0].parameters
    anchor, addition = scope.anchor_id, scope.add_quote
    if session.draft and session.proposal.get("child_plan_id") != previous.plan_id:
        # current_options verified that this preview is one of the offered
        # choices. Replace its visit instead of adding a second new stop.
        active = session.draft[0].parameters
        anchor = active.get("timed_id") or active["indoor_id"]
        addition = None
    if (request.replace_id and request.replace_id not in (scope.anchor_id, anchor)) or (
        request.add_quote and not addition
    ):
        return "要加一站，还是替换哪一站？" if zh else "Do you want an extra stop or a replacement? Which visit?"
    return request.model_copy(
        update=dict(
            day=scope.day,
            replace_id=None if addition else anchor,
            add_quote=addition,
            alternatives_quote=request.more_quote,
            theme=request.theme or scope.theme,
            mode=request.mode if previous.allows_outdoors else "indoor",
            weather=request.weather or scope.scenario,
            temporary=request.temporary or previous.temporary,
            total_minutes=params.day_time_limit if request.total_minutes is None else request.total_minutes,
            drive_minutes=params.day_drive_limit if request.drive_minutes is None else request.drive_minutes,
            visit_minutes=scope.visit_minutes if request.visit_minutes is None else request.visit_minutes,
            daily_scope_quote=request.daily_scope_quote or scope.daily_scope_quote,
            keep_hotels=request.keep_hotels or bool(params.overnight_ids),
        )
    )


def _same_conditions(previous, request):
    """A failed search may repeat checked cards only under their original terms."""
    params = previous.alternatives[0].parameters
    scope = previous.scope
    return (
        request.total_minutes == params.day_time_limit
        and request.drive_minutes == params.day_drive_limit
        and request.visit_minutes == scope.visit_minutes
        and request.every_day == params.every_day
        and request.keep_hotels == bool(params.overnight_ids)
        and request.theme == scope.theme
        and request.weather == scope.scenario
        and request.temporary == previous.temporary
        and (request.mode == "flexible") == previous.allows_outdoors
        and not (request.other_requirement or request.keep_visits_quote or request.shorten_quote or request.move_quote)
    )


async def suggest_indoor(adapter, compiler, session, profile, request, forecast, event, zh, brief):
    if request.more_quote:
        request = _next_request(session, profile, request, zh)
        if isinstance(request, str):
            return request, event
        if request.more_quote and not brief and _same_conditions(profile.comparison[1], request):
            # No results or a temporary outage should leave the last checked
            # cards available for questions, preview and retry.
            event = PreferenceEvent(
                comparison_ref=profile.comparison[0], **(event.model_dump(exclude_none=True) if event else {})
            )
    target = _target(compiler, session, request, forecast, zh)
    if isinstance(target, str):
        return target, event
    bundle, old, stamp = target
    if event:
        profile.learn_topics(event)
        profile.apply_reward(profile.previous_pick(session.accepted_plan_id), event)
    if request.theme and not brief and not request.keep_visits_quote:
        # The same museum request can be parsed as a timed swap or an indoor
        # visit. Both start with the same local venues. No second solve or
        # public lookup for a route we could already check.
        local = await run_blocking_to_completion(
            indoor_choices, compiler, session, profile, request, forecast, event, zh, nearby_theme=True
        )
        if local is not None:
            return local
    elif request.mode == "flexible" and (not brief or request.keep_visits_quote and not request.add_quote):
        return await run_blocking_to_completion(
            indoor_choices, compiler, session, profile, request, forecast, event, zh
        )
    area = await run_blocking_to_completion(_area, compiler.repository_root, bundle, old)
    query = brief or ("Indoor " + (request.theme or "visitor") + " attractions")
    visits = await search_indoor(adapter, query, area, stamp, zh)
    return await run_blocking_to_completion(
        indoor_choices, compiler, session, profile, request, forecast, event, zh, visits, bool(brief)
    )


def unavailable_checks(code, zh):
    """Don't suggest relaxing a travel limit when verification itself was interrupted."""
    if code.startswith("official_source_"):
        return (
            "暂时无法核实官方道路或公园公告。请稍后按原条件重试，行程未更改。"
            if zh
            else "I couldn’t verify an official road or park bulletin. Try the same request later. Your trip is unchanged."
        )
    if code == "routing_minute_budget_exceeded":
        return (
            "道路核验已达到每分钟上限。请等一分钟再按原条件重试，行程未更改。"
            if zh
            else "Road checks reached the per-minute limit. Wait a minute and try again. Your trip is unchanged."
        )
    if code == "routing_daily_budget_exceeded":
        return (
            "道路核验已达到每日上限。请等额度恢复后再按原条件重试，行程未更改。"
            if zh
            else "Road checks reached the daily limit. Try again when the quota resets. Your trip is unchanged."
        )
    if code.startswith("routing_"):
        return (
            "暂时无法核对道路，请稍后重试。行程未更改。"
            if zh
            else "Road checks are temporarily unavailable. Try again shortly. Nothing changed."
        )
    return None


def indoor_choices(
    compiler, session, profile, request, forecast, event, zh, discoveries=(), web_only=False, *, nearby_theme=False
):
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
    open_day = request.mode == "flexible" and not (request.total_minutes or request.drive_minutes)
    if open_day:
        # Keep an existing commitment, including an all-days limit. With no
        # extra constraint use only the accepted trip's actual driving cap.
        limits = _limits(bundle, old, request)
        if not (limits["day_drive_limit"] or limits["day_time_limit"]):
            request = request.model_copy(update={"drive_minutes": bundle["parameters"]["max_daily_drive_minutes"]})
    if web_only and not discoveries:
        return stop(
            "I couldn't match a public venue page to a California street address. Try the venue's full name and city. Your trip is unchanged.",
            "没能将场馆来源与加州街道地址核对上。请试试场馆全名和城市，行程未改动。",
        )
    readings = {v["id"]: v["weather"] for v in (forecast or {}).get("visits", ())}
    assumed = request.weather
    setting = profile.setting
    if request.more_quote and profile.comparison and setting and setting.ordinary:
        setting = profile.comparison[1].setting or setting
        profile.setting = setting
    if setting is None:
        request = request.model_copy(update={"temporary": True})
    if not assumed and not request.temporary:
        request = request.model_copy(update={"weather": weather.weather_context(readings.get(old)) or setting.weather})
    preserve = request.keep_visits_quote and not request.add_quote
    if preserve:
        pool, checked = [], (forecast or {}).get("checked_at")
    else:
        saved = getattr(compiler, "_planning_baseline_bundle", None) if session.draft else None
        pool, checked = _ranked(
            compiler.repository_root, bundle, old, stamp, profile, request, discoveries, web_only, saved
        )
        if nearby_theme:
            pool = [p for p in pool if p["km"] <= LOCAL_KM]
            if not pool:
                return None  # Expand the public search before checking routes.
    original_active = None
    evening = None
    if request.mode == "flexible" and bundle.get("route_matrix"):
        drive = _drive(bundle, day)
        original_drive = math.floor(drive + 0.5)
        stops = [r for r in plan["selected_stops"] if plan["day_assignments"][r["poi_id"]] == day]
        evening = next((r["visit_duration_minutes"] for r in stops if r.get("evening_visit")), None)
        elapsed = elapsed_day_minutes(
            drive,
            bundle["parameters"]["pace"],
            sum(r["visit_duration_minutes"] for r in stops),
            evening_minutes=evening,
            final_leg=_drive(bundle, day, final_only=True) if evening else None,
        )
        original_active = math.ceil(elapsed - 1e-6)
        if preserve and evening and request.total_minutes and request.total_minutes < 540:
            return stop(
                f"Day {day} takes {original_active} min including the wait. From 09:00, your {request.total_minutes} min run out before the 18:00 visit. Could you move that visit to daytime or allow a later finish? Nothing changed.",
                f"第 {day} 天含等候共 {original_active} 分钟。按 09:00 出发，{request.total_minutes} 分钟内还没到 18:00 的参访时段。可以把这站改到白天，或晚点结束吗？行程未改动。",
            )
        if (
            preserve
            and not request.every_day
            and (not request.total_minutes or original_active <= request.total_minutes)
            and (not request.drive_minutes or drive <= request.drive_minutes)
        ):
            return stop(
                f"Day {day} already fits. Driving takes {original_drive} min and the day takes {original_active} min including visits and breaks{' and the evening wait' if evening else ''}. All stops and stays are unchanged.",
                f"第 {day} 天原安排已经符合要求，开车 {original_drive} 分钟，含参观、休息{'和晚间等候' if evening else ''}共 {original_active} 分钟。所有景点和住宿都保留。",
            )
    explore = _open_comparison(request, profile, pool, web_only)
    peer = None
    if explore:
        pool, elsewhere = _probes(pool, old)
        covariance = topic_uncertainty(profile.relevant_choices, request.weather)
        # An optional fourth road check often misses the shared deadline or
        # provider window. Prioritize one reusable contrast on an open request.
        # Keep the lead, shelter and coast slots. Only consider local peers.
        # replace_id identifies the outgoing visit. "Change Day 3" can name
        # that visit or rely on _target resolving the same unique stop.
        if not request.add_quote and all(p["km"] <= LOCAL_KM for p in pool[:3]):
            peer = early_contrast([p for p in pool[:5] if p["km"] <= LOCAL_KM], covariance, elsewhere)
    choices, reason, conflicts = _compare(compiler, bundle, old, request, pool, stamp, readings, explore, peer)
    if not choices:
        if notice := unavailable_checks(reason or "", zh):
            return notice, event
        if request.more_quote and event and event.comparison_ref:
            return stop(
                "I couldn't verify another match. Try a different day or allow more time. Here are the earlier options again.",
                "没能核实更多符合条件的地点。可以换一天或多留些时间。下面是之前通过检查的方案。",
            )
        if request.more_quote and not pool:
            return stop(
                "No new place matched these conditions. Try another day or a different kind of stop. Nothing changed.",
                "新条件下没找到其他合适的地点。可以换一天或换种活动。行程未更改。",
            )
        if conflicts:
            best = min(conflicts, key=lambda c: c.active)
            over = max(best.active - (request.total_minutes or 1440), best.driving - (request.drive_minutes or 1440))
            if over > 0:
                return stop(
                    f"None of the checked options fit. Day {best.day} needs {best.driving} min driving and {best.active} min including visits and breaks on one route. That’s {over} min beyond your limit. Could you allow more time or try another day? Nothing changed.",
                    f"核对过的方案都放不下。第 {best.day} 天其中一条路线开车 {best.driving} 分钟，含参观和休息共 {best.active} 分钟，超出限制 {over} 分钟。可以多留些时间，或换一天试试吗？行程未更改。",
                )
            return stop(
                f"Day {best.day} exceeds your budget. One route needs {best.driving} min driving and {best.active} min including visits and breaks. Can you allow that much time? Nothing changed.",
                f"第 {best.day} 天超出预算。一条实际测算的路线需要开车 {best.driving} 分钟，含参观和休息共 {best.active} 分钟。可以留出这些时间吗？行程未更改。",
            )

        if reason == "trip_planning_road_connection_unavailable":
            return stop(
                "I couldn't verify a driving route. Try a different public entrance or a nearby stop. Your trip is unchanged.",
                "这条驾车路线未能通过核验。可以换一个公共入口或附近景点再试。行程未改动。",
            )
        if preserve:
            return stop(
                "I couldn't fit every stop within those limits. Could I shorten a visit or move one to a neighboring day? Your trip is unchanged.",
                "保留所有景点时还没有符合限制的方案。可以缩短参观或挪一站到相邻的一天吗？行程未改动。",
            )
        if not pool and readings.get(old) and readings[old]["issues"]:
            return stop(
                "The original stop has a weather alert and I found no suitable nearby alternative. Check the forecast for other departure dates. I kept your trip unchanged.",
                "原景点当天有天气预警，附近暂时没找到符合天气和偏好的方案。可以打开天气预报看看其他出发日期。行程未改动。",
            )
        if not pool and request.mode == "flexible":
            return stop(
                "No nearby option passed the filters. Try another day or check your travel preferences.",
                "没有符合条件的附近景点。可以换一天试试，或查看已保存的偏好。",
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
    drive_penalty = profile.drive_penalty(request.weather)
    choices = [(score - card.drive * drive_penalty, card) for score, card in choices]
    # Verification order must not change the normal lead or the shorter-drive
    # protection. A partial menu can include the checked peer in third place.
    lead = 3
    if peer:
        order = {item["place_id"]: i for i, item in enumerate(pool)}
        choices.sort(key=lambda row: order.get(row[1].parameters.focus_id, -1))
        if [card.parameters.focus_id for _, card in choices] == [
            pool[0]["place_id"],
            pool[1]["place_id"],
            peer["place_id"],
        ]:
            lead = 2
    choices[:lead] = sorted(choices[:lead], key=lambda p: p[0], reverse=True)
    if explore and len(choices) > 3:
        choices = comparison_menu(choices, covariance, request.weather, elsewhere)
    original = next(row["name"] for row in bundle["place_sources"] if row["entity_id"] == old)
    offer = IndoorOptions(
        parent_id=session.accepted_plan_id,
        plan_id=plan["plan_id"],
        original=original,
        checked_at=checked,
        scope=None
        if preserve
        else ComparisonScope(
            day=day,
            anchor_id=old,
            flexible_addition=request.mode == "flexible" and bool(request.add_quote),
            theme=request.theme,
            scenario=assumed,
            visit_minutes=request.visit_minutes,
            add_quote=request.add_quote,
            daily_scope_quote=request.daily_scope_quote,
            continued=bool(request.more_quote),
        ),
        flexible=request.mode == "flexible" and not request.add_quote,
        weather=request.weather,
        setting=None if request.temporary else setting,
        temporary=request.temporary,
        alternatives=[option for _, option in choices],
    )
    offer.prediction = predict_offer(profile, offer)
    update = (
        event.model_copy(update={"indoor": offer, "comparison_ref": None}) if event else PreferenceEvent(indoor=offer)
    )
    headline = say(
        f"Day {day} · Indoor alternatives to {original}.", f"第 {day} 天 · 可以把 {original} 换成以下室内活动。"
    )
    if request.add_quote:
        headline = say(
            f"Day {day} · Add one indoor stop and keep all current visits.",
            f"第 {day} 天 · 加一站室内活动，保留原来所有景点。",
        )
    if request.mode == "flexible":
        limit = request.total_minutes or request.drive_minutes
        focus = say("total", "总用时") if request.total_minutes else say("driving", "车程")
        headline = say(
            f"Day {day} · {len(choices)} checked within {limit} min {focus}.",
            f"第 {day} 天 · {len(choices)} 个方案通过了整程检查，{focus}都在 {limit} 分钟内。",
        )
        if open_day:
            headline = say(
                f"Day {day} · {len(choices)} checked against your current trip limits.",
                f"第 {day} 天 · 找到 {len(choices)} 个符合现有行程限制的方案。",
            )
        if original_active is not None:
            headline += say(
                f" The original day takes {original_active} min including visits and breaks{' and the evening wait' if evening else ''}.",
                f" 原安排含参观、休息{'和晚间等候' if evening else ''}共 {original_active} 分钟。",
            )
    current = next((v["weather"] for v in (forecast or {}).get("visits", []) if v["id"] == old), None)
    if current and not request.add_quote and not preserve:
        headline += say(
            f" Open-Meteo estimates {current['chance']}% precipitation there.",
            f" 原景点的 Open-Meteo 降水概率为 {current['chance']}%。",
        )
    if request.keep_hotels and _nights(bundle):
        headline += say(" All overnight stops stay the same.", " 每晚的住宿地点都不变。")
    if request.more_quote:
        headline += say(" I left out the earlier suggestions.", " 已排除之前给你看过的地点。")
    if explore:
        cards = offer.alternatives
        pairs = list(comparable_topics(cards, offer.weather))
        if len(pairs) == 3:
            spread = max(c.active for c in cards) - min(c.active for c in cards)
            headline += say(
                f" Three different kinds of stop, within {spread} min of each other. Pick a number or preview any route."
                if spread
                else " Three different kinds of stop take the same time. Pick a number or preview any route.",
                f" 三种不同的体验，总用时最多相差 {spread} 分钟。可以直接说编号，也可以先预览路线。"
                if spread
                else " 三种体验的总用时相同。可以直接说编号，也可以先预览路线。",
            )
        elif pairs:
            i, j, a, b = min(pairs, key=lambda pair: abs(cards[pair[0]].active - cards[pair[1]].active))
            minutes = abs(cards[i].active - cards[j].active)
            difference = say(
                f"differ by just {minutes} min" if minutes else "take the same time",
                f"总用时只差 {minutes} 分钟" if minutes else "总用时相同",
            )
            headline += say(
                f" {TOPIC_LABELS[a][0].capitalize()} or {TOPIC_LABELS[b][0]}? Options {i + 1} and {j + 1} {difference}. Pick a number or preview either route.",
                f" {TOPIC_LABELS[a][1]}还是{TOPIC_LABELS[b][1]}？方案 {i + 1} 和 {j + 1} {difference}。可以直接说编号，也可以先预览路线。",
            )
    if request.temporary:
        headline += say(
            " Just for this trip. I won’t learn a preference from this comparison.",
            " 只用于本次行程，这组选择不会进入偏好记录。",
        )
    elif request.weather:
        label = say("rain", "雨天") if request.weather == "rain" else say("sunshine", "晴天")
        if assumed:
            headline += say(
                f" Planning for {label} as a scenario, independent of the forecast.",
                f" 按{label}情境规划，实际预报另列。",
            )
        headline += say(f" Choices here will guide suggestions only in {label}.", f" 这次选择只用于{label}推荐。")
    if any(option.parameters.focus_id == SF_ACADEMY for option in offer.alternatives):
        headline += say(
            " For the Academy of Sciences, directions end at the south entrance to Music Concourse Garage. Allow extra time to park and walk.",
            " 加州科学院的驾车终点是 Music Concourse 车库南入口。请另留停车和步行时间。",
        )
    if reason and reason.startswith(("routing_", "official_source_")):
        headline += say(
            " I could only check part of the shortlist. Each option shown passed the trip checks.",
            " 这次只核对了部分候选地点。列出的方案都通过了行程检查。",
        )
    return headline, update
