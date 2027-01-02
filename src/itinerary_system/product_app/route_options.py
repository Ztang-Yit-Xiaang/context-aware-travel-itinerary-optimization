"""Compare whole routes for one or two added visits, preserving existing commitments."""

from __future__ import annotations

import math
import re
import time
from copy import copy
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from ..research_artifacts import stable_content_hash
from . import indoor_options as checked
from . import trip_forecast as weather
from .california_places import BRIEF_ALIASES, OPEN_DAY_STOPS
from .choice_learning import without_setting_intro
from .copilot_answers import _DURATION, RouteInquiry
from .copilot_place_translation import continues_place_name, registered_aliases
from .route_learning import (
    comparable_routes,
    hotel_detour,
    rank_routes,
    route_evidence,
    saved_hotel_detours,
    supported_tradeoff,
)
from .travel_preferences import _SITUATIONAL, PreferenceEvent, RouteOption, RouteOptions, TravelProfile
from .trip_planning import (
    STOPS_PER_DAY,
    PersonalTripParameters,
    RouteComparisonParameters,
    pace_limits,
    validate_trip_parameters,
)
from .workspace import WorkspaceError


def _alias(name):
    hits = {
        key for key, labels in BRIEF_ALIASES.items() if any(name.casefold() == label.casefold() for label in labels)
    }
    return hits.pop() if len(hits) == 1 else None


# An opening trip reference can identify the route without making the
# traveler's choice temporary. The place that follows must still resolve.
_TRIP_REFERENCE = r"(?:[这這]趟(?:也|[还還])|在?[这這][次趟]的?(?:行程|旅行|旅程)[中里裡内內][，,\s]*(?:我[们們]?)?)"


def _comparison_visit(text):
    """One named visit plus a request for routes, with no other instructions."""
    # Match both clauses in full. A named visit in a previous saved trip can
    # otherwise turn a comparison on the map into an answer about the old day.
    visit = re.fullmatch(
        rf"(?:{_TRIP_REFERENCE}|(?:我[们們]?)?(?:也|[还還])?)想(?:去|加[上入]?)\s*(.+?)[，,。]\s*"
        r"(?:能不能|能否|可以|[请請])?(?:[给給帮幫]我)?"
        r"(?:(?:比[较較]|[对對]比)(?:一下)?(?:[几幾][条條种種个個])?|(?:想|列出|看看)?[几幾][条條种種个個])"
        r"(?:不同的?)?(?:走法|路[线線]|方案)(?:[，,](?:放在一起)?[让讓]我比[较較](?:一下)?)?[吗嗎]?",
        text,
    )
    if visit:
        return visit[1].strip()
    visit = re.fullmatch(
        r"(?:(?:i|we)(?:['’]d (?:also )?like| want) to (?:add|visit|include) (.+?)[.,] "
        r"(?:can|could|would) you (?:compare|show me) (?:a few |some )?(?:routes|options)"
        r"|what (?:different )?routes (?:could|can) we take (?:if we (?:add(?:ed)?|included?)|with) (.+?)(?: on this trip)?)",
        text,
    )
    return (visit[1] or visit[2]).strip() if visit else None


def route_request(message):
    """A shortcut or a complete request only. Leave extra constraints to dialogue."""
    text = without_setting_intro(message).rstrip("。.!！?？").casefold()
    temporary = text.startswith(("just this once, ", "仅这一次，", "僅這一次，"))
    if temporary:
        text = re.split(r"[,，]", text, maxsplit=1)[1].strip()
    match = re.fullmatch(
        r"(?:please )?compare (?:routes|options|ways) (?:to add|with|adding|to fit in) (.+)"
        r"|(?:帮我|幫我)?(?:比较|比較)(?:一下)?(?:加[上入]?|多去)(.+?)的(?:路线|路線|方案)",
        text,
    )
    name = (match[1] or match[2]).strip() if match else _comparison_visit(text)
    if not name:
        return None
    generic = name in {"more stops", "another stop", "an extra stop", "extra stops", "一站", "几个景点", "幾個景點"}
    if not generic and not _alias(name):
        return None
    return RouteInquiry(
        place_quote=None if generic else name,
        temporary_quote=re.split(r"[,，]", message, maxsplit=1)[0] if temporary else None,
        stay_quote=None,
        only_quote=name if name in {"another stop", "an extra stop", "一站"} else None,
    )


def route_pick(session, profile, message):
    """Pin a complete numbered reply to the most recent live comparison only."""
    if not profile.routes:
        return None
    source, offer = profile.routes
    if not checked.offer_current(session, offer):
        return None
    text = message.strip().casefold().rstrip(".!。！")
    pick = re.fullmatch(
        r"(?:(?:just this once|this time|for this trip)[, ]+)?"
        r"(?:(?:i(?:['’]ll| will)? )?(?:take|choose|pick|go with) (?:the )?)?"
        r"(?:(?:option|route|plan|choice)\s*)?#?([123]|first|second|third)(?: one| route| option)?(?:,? please)?"
        r"|(?:(?:[这這]次|[仅僅]限本次)[，, ]*)?(?:我)?(?:就)?(?:[选選]|用)?(?:方案|路[线線])?第?\s*([123一二三])\s*[个個]?[吧了]?",
        text,
    )
    if not pick:
        return None
    token = pick[1] or pick[2]
    index = next(
        i for i, names in enumerate(zip("123", "一二三", ("first", "second", "third"), strict=True)) if token in names
    )
    zh = bool(re.search(r"[一-鿿]", message))
    event = PreferenceEvent(comparison_ref=source)
    if index >= len(offer.alternatives):
        return ("请从下方已核对的路线里选择。" if zh else "Choose one of the checked routes below."), event
    temporary = (
        offer.temporary
        or bool(_SITUATIONAL.search(message))
        or text.startswith(("just this once", "仅限本次", "僅限本次"))
    )
    names = " + ".join(offer.alternatives[index].added)
    note = (
        f"选中方案 {index + 1}，{names}。预览路线后再决定是否保存。"
        if zh
        else f"Route {index + 1} adds {names}. Preview it before deciding whether to save."
    )
    if temporary:
        note += " 这次选择不计入偏好。" if zh else " This choice won’t affect future suggestions."
    return note, event.model_copy(update={"temporary_choice": temporary, "choice_index": index})


def _place_quote(name, message, context):
    def mention(label):
        match = re.search(rf"(?<![a-z0-9_]){re.escape(label)}(?![a-z0-9_])", message, re.I)
        if not match:
            return None
        tail = message[match.end() :]
        if continues_place_name(tail) and not re.match(r"的?(?:走法|路[线線]|方案)", tail):
            return None
        return match[0]

    if _alias(name) and (match := mention(name)):
        return match
    if context is None:
        return None
    # The model sometimes expands a short name. Require one registered
    # identity and one matching destination in this turn, never just history.
    keys = {key for key, labels in registered_aliases(context).items() if name.casefold() in labels}
    if len(keys) != 1:
        return None
    mentions = {key: match for key, labels in BRIEF_ALIASES.items() for label in labels if (match := mention(label))}
    return next(iter(mentions.values())) if mentions.keys() == keys else None


def grounded_request(reading, message, trip_context=None):
    """Resolve a place only from the traveler's own words and our catalog."""
    query = reading.routes
    if (
        not query
        or reading.action != "discuss"
        or _DURATION.search(message)
        or re.search(r"\bday\s*\d+\b|第\s*[一二三四五六七\d]\s*天", message, re.I)
        or any(
            (
                reading.indoor,
                reading.option_reply,
                reading.separate_question,
                reading.public_search,
                reading.offline_only,
                reading.minutes,
                reading.destination_day,
                reading.visit_split,
            )
        )
    ):
        return None
    name = query.place_quote or reading.place_name
    if name:
        name = _place_quote(name, message, trip_context)
        if not name:
            return None

    # The model can infer "keep hotels" and "only one" simply from the
    # previous cards. Require evidence in this request for both restrictions.
    def quoted(phrase, cue):
        if phrase and phrase.casefold() in message.casefold() and re.search(cue, phrase, re.I):
            return phrase
        return None

    # The previous message can be an explicitly unpersonalized comparison.
    # Never let an earlier exception silently switch off a later decision.
    # "這趟也想去 X" and "在这次行程里…加上 X" identify the current trip.
    # Exempt only that opening clause, tied to a verified place. Keep
    # scanning for a companion, a one-off request or a privacy instruction.
    context = name and re.match(
        rf"^\s*{_TRIP_REFERENCE}想(?:去|加[上入]?)\s*" + re.escape(name),
        message,
        re.I,
    )
    exception = _SITUATIONAL.search(message, context.end() if context else 0) or re.search(
        r"\bjust this once\b|\b(?:skip|ignore|without|do not use|don['’]t use)\b.{0,30}\b(?:preferences?|history|choices|memory)\b"
        r"|[仅僅只就][这這]一[次趟]|[别別][记記]住|(?:不用|忽略|不[参參]考|不[记記]住).{0,12}(?:偏好|[历歷]史|[选選][择擇]|[记記][忆憶])",
        message,
        re.I,
    )
    temporary = quoted(query.temporary_quote, r"^(?!(?:(?:on|during|in) )?(?:this|the) (?:trip|itinerary|route)$).+")
    if exception:
        temporary = exception[0]
    elif context and temporary and temporary.casefold() in context[0].casefold():
        temporary = None
    return query.model_copy(
        update={
            "place_quote": name,
            "temporary_quote": temporary,
            "stay_quote": quoted(
                query.stay_quote,
                r"\b(?:hotels?|lodging|accommodations?|overnights?|stays?|nights?|bookings?|motels?)\b|住宿|酒店|旅[馆館]|[饭飯]店|民宿|住[处處]",
            ),
            "only_quote": quoted(
                query.only_quote,
                r"\b(?:only|just|one|single|solely|nothing else|no other|1)\b|[只仅僅]|一[站个個]|別再|别再",
            ),
        }
    )


def _drive(bundle):
    total = sum(checked._drive(bundle, day["day"]) for day in bundle["days"])
    return math.floor(total + 0.5)


def route_signature(bundle):
    # A refreshed route can have the same parameters but a different road or
    # overnight stop. Only learn the comparison the traveler actually saw.
    return stable_content_hash({"days": bundle["days"], "drive": _drive(bundle)})


def _pool(compiler, bundle, profile, target):
    base = bundle["parameters"]
    # Only an explicit request can add a scenic stop tagged for hiking.
    # Take its point from the same verified catalog the road compiler reads.
    named = None
    if target in OPEN_DAY_STOPS:
        catalog = next(iter(compiler._bundles_by_plan.values())).run_manifest["scenario"]
        named = next((row for row in catalog["place_sources"] if row["entity_id"] == target), None)
    start = date.fromisoformat(base["departure_date"]) if base.get("departure_date") else None
    choices = []
    for row in bundle["days"]:
        d = row["day"]
        if not row["stop_ids"] or len(row["stop_ids"]) >= STOPS_PER_DAY[base["pace"]]:
            continue
        stamp = start + timedelta(days=d - 1) if start else None
        nearest = {}
        for stop in row["stop_ids"]:
            ranked, _ = checked._ranked(compiler.repository_root, bundle, stop, stamp, profile, named=named)
            for point in ranked:
                # Search around every stop, but check a venue only once per
                # day. Road minutes come from the independently evaluated trip.
                key = point["place_id"]
                if (point["km"] <= 65 or key == target) and (key not in nearest or point["km"] < nearest[key]["km"]):
                    # Day comparisons distinguish explicit interests from the
                    # choice model. A stop counts once if either supports it.
                    nearest[key] = dict(point, day=d, fit=point["fit"] or bool(point.get("choice_fit")))
        choices.extend(nearest.values())
    choices.sort(key=lambda p: (p["place_id"] != target, not p["fit"], -p["score"], p["day"], p["place_id"]))
    return choices


def _parameters(bundle, visits, lock):
    old = bundle["parameters"]
    pinned = weather._change(bundle, old.get("departure_date"))
    base = {k: v for k, v in pinned.items() if k in PersonalTripParameters.model_fields}
    for visit in visits:
        key = visit["place_id"]
        base["required_place_ids"].append(key)
        base["visit_days"][key] = visit["day"]
        base["visit_minutes"][key] = 60
    # Preserve the scope of an existing time limit, even when the new
    # stop is on a different day. Otherwise use the current pace's cap.
    drive = old.get("day_drive_limit")
    total = old.get("day_time_limit")
    limited = drive is not None or total is not None
    focus = (old.get("timed_id") or old.get("indoor_id")) if limited else visits[0]["place_id"]
    return RouteComparisonParameters(
        **base,
        route_objective="drive",
        timed_id=focus,
        overnight_ids=checked._nights(bundle) if lock else [],
        day_drive_limit=drive if limited else int(pace_limits(validate_trip_parameters(old))[0]),
        day_time_limit=total,
        every_day=old["every_day"] if limited else True,
    )


def _describe(base, child, params, visits):
    names = {p["entity_id"]: p["name"] for p in child["place_sources"]}
    before = {p["entity_id"]: p["name"] for p in base["place_sources"]}
    changed = [
        f"{i} · {before[old]} → {names[key]}"
        for i, (old, key) in enumerate(zip(checked._nights(base), checked._nights(child), strict=True), 1)
        if key != old
    ]
    return RouteOption(
        parameters=params,
        added=[names[v["place_id"]] for v in visits],
        added_ids=[v["place_id"] for v in visits],
        matches=sum(v["fit"] for v in visits),
        drive=_drive(child),
        changed_nights=changed,
        days=[" → ".join(names[k] for k in [*day["stop_ids"], day["end_anchor_id"]]) for day in child["days"]],
        signature=route_signature(child),
    )


def _compare(compiler, bundle, pool, target, keep, one_only):
    cards = []
    seen = set()
    start = time.monotonic()
    room = 8 - len(bundle["plan"]["sequence"])
    if room <= 0:
        return cards, None
    with TemporaryDirectory(prefix="route-choices-") as scratch:
        probe = copy(compiler)
        probe.planning_state_root = Path(scratch)
        probe.official_source_batch = {}
        probe.comparison_legs = {}
        reason = None
        paused = False

        def check(visits, lock):
            nonlocal reason, paused
            identity = tuple((v["day"], v["place_id"]) for v in visits), lock
            if paused or identity in seen or len(seen) >= 6 or time.monotonic() - start > 40:
                return None
            seen.add(identity)
            params = _parameters(bundle, visits, lock)
            try:
                result = checked._evaluate(probe, params)
            except WorkspaceError as exc:
                # Don't erase earlier verified choices when the next road
                # request hits a provider limit. Stop issuing probes.
                paused = checked.routing_paused(exc)
                reason = exc.code
                return None
            if result.state != "eligible":
                return None
            child = result.runtime_execution["planning_bundle"]
            card = _describe(bundle, child, params, visits)
            if all(prior.signature != card.signature for prior in cards):
                cards.append(card)
            return card

        for first in pool:
            if target and first["place_id"] != target:
                break
            if len(cards) == 3 or len(seen) >= 6:
                break
            visits = [first]
            single = check(visits, keep)
            if not single:
                continue
            if single.changed_nights and len(cards) < 3:
                check(visits, True)
            if not one_only and room > 1 and len(cards) < 3:
                for other in sorted(pool, key=lambda point: point["day"] == first["day"]):
                    if other["place_id"] == first["place_id"]:
                        continue
                    if other["day"] == first["day"]:
                        limit = STOPS_PER_DAY[bundle["parameters"]["pace"]]
                        if len(bundle["days"][first["day"] - 1]["stop_ids"]) + 2 > limit:
                            continue
                    if check([first, other], keep):
                        break
                    if len(seen) >= 4:
                        break
    return cards, reason if paused or not cards else None


def _explains_first(recent, cards):
    if not recent or not recent[0]["tradeoff"]:
        return False
    pairs = [pair for card in cards[1:] if (pair := cards[0].against(card)).informative()]
    return bool(pairs) and supported_tradeoff(pairs) == recent[0]["tradeoff"]


def _detour_note(recent, cards, setting, zh, history) -> tuple[str, bool]:
    """Return the actual comparison and whether the first card has price support."""
    if len(cards) < 2:
        return "", False
    prices = [
        (index, n)
        for index, other in enumerate(cards[1:], 2)
        if (n := hotel_detour(cards[0].against(other))) is not None
    ]
    if len(prices) != 1:
        return "", False
    other, price = prices[0]
    keep, change = (1, other) if price > 0 else (other, 1)
    extra = abs(price)
    # Show the difference between the two offers even on a first trip.
    # The driving changes on the cards are relative to the current trip.
    comparison = (
        f" 同样的景点，方案 {keep} 保留酒店，比方案 {change} 多开 {extra} 分钟。"
        if zh
        else f" For the same stops, keeping the hotel (Route {keep}) adds {extra} min compared with Route {change}."
    )
    if setting is None:
        return comparison, False
    if not recent:
        return evidence_note(recent, cards, setting, zh) + comparison, False
    info = recent[0]
    if info["setting"] != setting.model_dump():
        return "", False
    where = setting.label(zh)
    previous = saved_hotel_detours(history)
    supported = False
    if span := info.get("overnight"):
        kept, switched = span["kept"], span["switched"]
        # The saves support a side of the comparison only outside the uncertain interval.
        supported = price > 0 and extra <= kept or price < 0 and extra >= switched
        lead = (
            f"{where}，你曾为保留酒店多开 {kept} 分钟，也曾换酒店省下 {switched} 分钟。"
            if zh
            else f"You’ve kept a hotel for {kept} extra min and switched to save {switched} min {where}."
        )
    elif previous and -previous[0] in previous:
        gap = abs(previous[0])
        if zh:
            latest = "保留了酒店" if previous[0] > 0 else "换了酒店"
            lead = f"{where}，相差 {gap} 分钟时你两种都选过，最近一次{latest}。"
        else:
            latest = "kept your hotel" if previous[0] > 0 else "switched hotels"
            lead = f"With a {gap}-minute difference {where}, you’ve chosen both. Last time you {latest}."
    elif info["tradeoff"] == "stays" and price < 0 and (kept := max(previous, default=0)) > 0:
        # Applying repeated choices to a much longer detour can favor
        # switching this time. Don't label a single example as a pattern.
        supported = len(previous) >= 2 and min(previous) > 0 and extra > kept
        lead = (
            f"{where}，你曾为保留酒店多开 {kept} 分钟。"
            if zh
            else f"You’ve chosen {kept} extra min to keep a hotel {where}."
        )
    elif info["tradeoff"] == "drive" and price > 0 and (saved := -max(previous, default=0)) > 0:
        supported = len(previous) >= 2 and extra < saved
        lead = (
            f"{where}，你曾换酒店省下 {saved} 分钟。" if zh else f"You’ve switched hotels to save {saved} min {where}."
        )
    else:
        return evidence_note(recent, cards, setting, zh) + comparison, False
    return f" {lead}{comparison}", supported


def evidence_note(recent, cards, setting, zh):
    """Bound the claim to what actually differentiates this menu's first card."""
    if len(cards) < 2:
        return ""
    where = setting.label(zh)
    if not recent:
        if not setting.ordinary:
            return (
                f" 这次会按{where}的情境单独看待你的选择。"
                if zh
                else f" I’ll keep choices {where} separate from everyday trips."
            )
        return ""
    info = recent[0]
    if info["setting"] != setting.model_dump():
        return (
            " 这种情况下还没有保存记录，先参考你平时反复做过的选择。"
            if zh
            else " I used a recurring pattern from your everyday trips until I learn what works here."
        )
    if not _explains_first(recent, cards):
        return (
            " 之前的选择还不足以确定这次该优先考虑什么。"
            if zh
            else " Your past choices don’t point to a clear priority for this comparison."
        )
    label = {
        "drive": ("less driving", "少开车"),
        "stays": ("fewer hotel changes", "少换酒店"),
        "visits": ("more visits", "多去几站"),
        "matches": ("more stops matching your interests", "多去符合兴趣的地方"),
    }[info["tradeoff"]][int(zh)]
    count = info["count"]
    if info["confidence"] == "early":
        return (
            f" {where}选过{label}的路线，目前只是初步印象。"
            if zh
            else f" A past choice {where} suggests {label}. That’s an early signal."
        )
    return (
        f" {where}，最近保存的 {count} 条路线都体现了{label}的取舍。"
        if zh
        else f" Your last {count} saves {where} all favored {label}."
    )


def suggest_routes(compiler, session, profile, request, zh):
    def say(en, cn):
        return cn if zh else en

    bundle = checked.displayed_trip(compiler, session, zh)
    if isinstance(bundle, str):
        if session.draft and (
            len(session.draft) != 1 or not session.proposal or session.proposal.get("state") != "eligible"
        ):
            return bundle, None
        return say(
            "Preview your own California trip first. I can compare extra stops against its actual days and hotels.",
            "先预览自己的加州行程，我就能按每天的景点和住宿比较加站方案。",
        ), None
    target = _alias(request.place_quote) if request.place_quote else ""
    if target in bundle["plan"]["sequence"]:
        return say("That stop is already on the displayed trip.", "这个地点已经在当前行程里了。"), None
    if len(bundle["plan"]["sequence"]) >= 8:
        return say(
            "This trip already has eight stops. Try replacing one instead.",
            "当前行程已有八个景点，可以改成替换其中一站。",
        ), None
    setting = profile.setting
    temporary = request.temporary or setting is None
    if temporary:
        profile = TravelProfile()
    keep = bool(request.stay_quote or bundle["parameters"].get("overnight_ids"))
    try:
        pool = _pool(compiler, bundle, profile, target)
        cards, reason = _compare(compiler, bundle, pool, target, keep, bool(request.only_quote))
    except WorkspaceError as exc:
        cards, reason = [], exc.code
    notice = checked.unavailable_checks(reason or "", zh)
    if not cards:
        if notice:
            return notice, None
        if reason and ("routing" in reason or "unavailable" in reason):
            return say(
                "I couldn’t check the roads or access just now. Please try again later. Your trip is unchanged.",
                "暂时无法核实路线或通行情况。请稍后重试，当前行程已保留。",
            ), None
        return say(
            "I couldn’t verify an extra stop with these dates and limits. Try a different stop or swap an existing one.",
            "按当前日期和限制，没找到核实可行的加站方案。可以换个地点，或改成替换一站。",
        ), None
    # A learned stop present in every option cannot distinguish their order.
    learned = {p["place_id"] for p in pool if p.get("choice_fit")}
    varies = len({len(learned.intersection(card.added_ids)) for card in cards}) > 1
    history = comparable_routes(profile.route_choices, setting)
    warning = ""
    try:
        cards = rank_routes(cards, history, setting)
    except ArithmeticError:
        # Ranking can fail independently of the road and schedule checks.
        cards = rank_routes(cards, [], setting)
        warning = say(
            " I couldn’t apply your past route choices, so these use the default order.",
            " 暂时无法根据之前的路线选择排序，以下采用默认顺序。",
        )
    # The badge is a claim about the first option, not just the existence
    # of history. Contradictory saves must not advertise a settled priority.
    recent = route_evidence(history)
    detour, price_supported = _detour_note(recent, cards, None if temporary or warning else setting, zh, history)
    personalized = bool(
        not warning
        and not temporary
        and len(cards) > 1
        and (price_supported or varies and learned.intersection(cards[0].added_ids) or _explains_first(recent, cards))
    )
    routes = RouteOptions(
        parent_id=session.accepted_plan_id,
        plan_id=bundle["plan"]["plan_id"],
        drive=_drive(bundle),
        alternatives=cards,
        temporary=temporary,
        setting=None if temporary else setting,
        personalized=personalized,
    )
    basis = say("your current preview", "当前预览") if session.draft else say("your saved trip", "已保存的行程")
    note = say(
        f"I compared these routes with {basis}. Your stops stay on their original days. Each new visit gets an hour.",
        f"以下方案和{basis}相比，保留原有的景点和日期，每个新景点安排一小时。",
    )
    if detour:
        note += detour
    elif not temporary and not warning:
        note += evidence_note(recent, cards, setting, zh)
    if temporary:
        note += say(" This comparison won’t affect future suggestions.", " 这次选择不会影响日后的建议。")
    if notice:
        note += say(" I couldn’t finish checking other options. ", " 其他方案未能全部核实。") + notice
    return note + warning, PreferenceEvent(routes=routes)
