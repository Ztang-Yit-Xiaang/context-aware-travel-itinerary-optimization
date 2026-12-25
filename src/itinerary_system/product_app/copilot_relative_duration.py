"""Resolve "30 more minutes at Stearns Wharf" into an exact visit length.

A relative request needs the stop's current visit length, which only the
accepted plan knows. This module reads that length from the same map view the
page shows, adds or subtracts the requested amount, and hands the exact total
to the ordinary local duration parser. The result is then validated, previewed
and confirmed like any other duration edit. No provider is called.

Only one complete clause about one accepted stop is resolved. Anything else
(two stops, a range, a decimal, a condition, a staged edit on the same stop)
returns None or a question, so the normal pipeline keeps its own checks.
"""

from __future__ import annotations

import re
from dataclasses import replace
from typing import Any

from .copilot_answers import _features, _plan_geography, _question_day
from .copilot_copy import PROPOSAL_TAIL
from .copilot_typed_edits import interpret_typed_edit
from .models import CopilotContextV1, CopilotIntentV1, CopilotInterpretationV1, CopilotTurnV1

MIN_MINUTES = 15
MAX_MINUTES = 480

_WORD_NUMBERS = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4}
_UNIT = r"(?:minutes?|mins?|hours?|hrs?)"
_COUNT = r"(?:\d{1,3}|an?|one|two|three|four)"
_HALF_HOUR = r"(?:half\s+an?\s+hour)"
# "30 more minutes", "an extra hour", "half an hour more".
_MORE = (
    rf"(?P<amount>{_COUNT}\s+(?:more|extra|additional)\s+{_UNIT}|{_COUNT}\s*{_UNIT}\s+(?:more|extra|longer)"
    rf"|{_HALF_HOUR}\s+(?:more|extra|longer)|an?\s+extra\s+{_HALF_HOUR})"
)
# "30 fewer minutes", "30 minutes less", "half an hour less".
_LESS = (
    rf"(?P<amount>{_COUNT}\s+(?:fewer|less)\s+{_UNIT}|{_COUNT}\s*{_UNIT}\s+(?:less|fewer|shorter)"
    rf"|{_HALF_HOUR}\s+(?:less|shorter))"
)
_PLAIN = rf"(?P<amount>{_COUNT}\s*{_UNIT}|{_HALF_HOUR})"
_MORE_OR_PLAIN = (
    rf"(?P<amount>{_COUNT}\s+(?:more|extra|additional)\s+{_UNIT}|an?\s+extra\s+{_HALF_HOUR}"
    rf"|{_COUNT}\s*{_UNIT}|{_HALF_HOUR})"
)
_AT = r"(?:at|in|on|for|to)"
_VISIT = r"(?:(?:the|my|our)\s+(?:visit|time|stay|stop)\s+(?:at|in|to)\s+)?"
_VISIT_TAIL = r"(?:\s+(?:visit|stop|stay))?"

_INCREASE = tuple(
    re.compile(pattern, re.IGNORECASE)
    for pattern in (
        rf"(?:spend|stay|allow|plan|schedule)\s+{_MORE}\s+{_AT}\s+STOP",
        rf"(?:spend|stay)\s+{_PLAIN}\s+longer\s+{_AT}\s+STOP",
        rf"give\s+(?:me\s+|us\s+)?{_MORE}\s+{_AT}\s+STOP",
        rf"give\s+STOP{_VISIT_TAIL}\s+{_MORE}",
        rf"add\s+{_MORE_OR_PLAIN}\s+(?:to|at|for)\s+{_VISIT}STOP{_VISIT_TAIL}",
        rf"(?:extend|lengthen|increase)\s+{_VISIT}STOP{_VISIT_TAIL}\s+by\s+{_PLAIN}",
    )
)
_DECREASE = tuple(
    re.compile(pattern, re.IGNORECASE)
    for pattern in (
        rf"(?:spend|stay|allow|plan|schedule)\s+{_LESS}\s+{_AT}\s+STOP",
        rf"(?:shorten|cut|reduce|trim|decrease)\s+{_VISIT}STOP{_VISIT_TAIL}\s+by\s+{_PLAIN}",
        rf"(?:cut|take|trim|remove|subtract|shave)\s+{_PLAIN}\s+(?:off\s+of|off|from)\s+{_VISIT}STOP{_VISIT_TAIL}",
    )
)
_POLITE_PREFIX = re.compile(
    r"^(?:(?:please|pls|ok(?:ay)?|hey|hi)[\s,]+)*"
    r"(?:(?:can|could|would|will)\s+(?:you|we)\s+(?:please\s+)?|i\s+(?:want|would\s+like|'d\s+like)\s+to\s+|"
    r"i'd\s+like\s+to\s+|let(?:'s|\s+us)\s+|we\s+(?:want|would\s+like)\s+to\s+)?",
    re.IGNORECASE,
)
_DAY_SUFFIX = re.compile(r"\s+on\s+day\s+(?P<day>\d{1,2})$", re.IGNORECASE)


def _amount_minutes(amount: str) -> int | None:
    text = amount.lower()
    if re.search(r"half\s+an?\s+hour", text):
        return 30
    match = re.match(r"(\d{1,3}|an?|one|two|three|four)\b", text)
    if match is None:
        return None
    count = int(match[1]) if match[1].isdigit() else _WORD_NUMBERS[match[1]]
    if count <= 0:
        return None
    return count * 60 if re.search(r"\b(?:hours?|hrs?)\b", text) else count


def _named_stop(context: CopilotContextV1, message: str) -> tuple[str, str, str] | None:
    """Replace the one accepted stop the message names with STOP; return (stop_id, name, text)."""
    accepted = set(context.allowed_stop_ids)
    aliases: list[tuple[str, str, str]] = []
    for place in context.known_places:
        stop_id = str(place.get("place_id") or "")
        if stop_id not in accepted:
            continue
        name = str(place.get("name") or "")
        short_name = name.partition(" · ")[0] if stop_id.startswith("waypoint_") else ""
        for alias in (name, short_name, *(place.get("aliases") or ())):
            if str(alias).strip():
                aliases.append((str(alias), stop_id, name))
    found: set[str] = set()
    text = message
    for alias, stop_id, _ in sorted(aliases, key=lambda row: len(row[0]), reverse=True):
        pattern = r"(?<![a-zA-Z0-9_])(?:the\s+)?" + re.escape(alias) + r"(?![a-zA-Z0-9_])"
        if re.search(pattern, text, flags=re.IGNORECASE):
            found.add(stop_id)
            text = re.sub(pattern, "STOP", text, flags=re.IGNORECASE)
    if len(found) != 1 or text.count("STOP") != 1:
        return None
    stop_id = found.pop()
    name = next(row[2] for row in aliases if row[1] == stop_id)
    return stop_id, name, text


def planned_visit_minutes(view: dict[str, Any], plan_id: str) -> dict[str, int | None]:
    """Each stop's planned visit length on the map: whole minutes, or None when unknown."""
    plan = _plan_geography(view, plan_id) or {}
    result: dict[str, int | None] = {}
    for row in _features(plan.get("stops")):
        stop_id = row.get("stop_id")
        if not isinstance(stop_id, str):
            continue
        value = row.get("visit_duration_minutes")
        whole = (
            not isinstance(value, bool)
            and isinstance(value, (int, float))
            and float(value).is_integer()
            and 0 <= value <= 1440
        )
        result[stop_id] = int(value) if whole else None
    return result


def current_visit_minutes(context: CopilotContextV1, stop_id: str) -> int | None:
    """The planned visit length the context gives for one accepted stop (None when unknown or zero)."""
    for row in (getattr(context, "capabilities", None) or {}).get("stop_positions") or ():
        if row.get("stop_id") == stop_id:
            value = row.get("visit_minutes")
            return value if type(value) is int and value > 0 else None
    return None


def _question(text: str) -> CopilotInterpretationV1:
    return CopilotInterpretationV1(
        state="clarification_required",
        assistant_message=f"{text} Nothing was staged or changed.",
        intents=(CopilotIntentV1(type="request_clarification", clarification_question=text),),
    )


def parse_relative_duration(context: CopilotContextV1, message: str) -> dict[str, Any] | None:
    """Return {stop_id, name, delta_minutes, day} for one relative duration clause, else None."""
    named = _named_stop(context, message)
    if named is None:
        return None
    stop_id, name, text = named
    text = " ".join(text.split()).rstrip(" .!?。！")
    text = re.sub(
        r"[.,，。]?\s*(?:keep (?:everything else|all other (?:visits|stops))(?: unchanged)?|其他不[變变])$",
        "",
        text,
        flags=re.I,
    ).rstrip(" .。")
    zh = re.fullmatch(
        r"(?:[請请])?(?:幫我|帮我|我想)?(?:在|把|給|给)?\s*"
        r"(?:第\s*(?:\d{1,2}|[一二兩两三四五六七八九十]{1,3})\s*天的?)?\s*(?:在|把)?\s*STOP\s*"
        r"(?:的)?(?:停留時間|停留时间)?(?:再)?(多|增加|加|延長|延长|少|減少|减少|縮短|缩短)"
        r"(?:停留|停|待|玩|逛)?\s*([1-9]\d{0,2})\s*(分鐘|分钟|小時|小时)",
        text,
    )
    if zh:
        minutes = int(zh[2]) * (60 if zh[3].startswith("小") else 1)
        delta = -minutes if zh[1][0] in "少減减縮缩" else minutes
        return {"stop_id": stop_id, "name": name, "delta_minutes": delta, "day": _question_day(context, text)}
    text = _POLITE_PREFIX.sub("", text, count=1)
    text = re.sub(r"[\s,]+please$", "", text, flags=re.IGNORECASE)
    day = None
    day_match = _DAY_SUFFIX.search(text)
    if day_match:
        day = int(day_match["day"])
        text = text[: day_match.start()]
    for patterns, sign in ((_INCREASE, 1), (_DECREASE, -1)):
        for pattern in patterns:
            match = pattern.fullmatch(text)
            if match is None:
                continue
            minutes = _amount_minutes(match["amount"])
            if minutes is None:
                return None
            return {"stop_id": stop_id, "name": name, "delta_minutes": sign * minutes, "day": day}
    return None


async def resolve_relative_duration(
    context: CopilotContextV1,
    history: tuple[CopilotTurnV1, ...],
    message: str,
) -> CopilotInterpretationV1 | None:
    """Resolve the user's entire chat turn using the same rules as a clause within a batch."""
    return relative_visit_edit(context, message)


def relative_visit_edit(context: CopilotContextV1, message: str) -> CopilotInterpretationV1 | None:
    """Turn one relative duration request into an exact duration proposal, or ask why it cannot."""
    parsed = parse_relative_duration(context, message)
    if parsed is None:
        return None
    stop_id, name, delta = parsed["stop_id"], parsed["name"], parsed["delta_minutes"]
    stop_day = next(
        (
            row.get("day")
            for row in (getattr(context, "capabilities", None) or {}).get("stop_positions") or ()
            if row.get("stop_id") == stop_id
        ),
        None,
    )
    if parsed["day"] is not None and stop_day is not None and parsed["day"] != stop_day:
        return _question(
            f"{name} is on Day {stop_day}, not Day {parsed['day']}. "
            "Please say which stop you mean, or ask to move it first."
        )
    staged = any(
        operation.get("type") == "set_stop_duration" and operation.get("target") == stop_id
        for operation in context.draft_operations or ()
        if isinstance(operation, dict)
    )
    if staged:
        return _question(
            f"{name} already has a staged visit-length edit, so I cannot tell what the change should start from. "
            "Please give the total minutes you want there."
        )
    current = current_visit_minutes(context, stop_id)
    if current is None:
        return _question(
            f"I cannot see a planned visit length for {name} in the accepted plan. "
            "Please give the total minutes you want there."
        )
    total = current + delta
    change = f"{abs(delta)} {'more' if delta > 0 else 'fewer'} minutes"
    if not MIN_MINUTES <= total <= MAX_MINUTES:
        return _question(
            f"{name} has {current} minutes now, so {change} would make {total} minutes. "
            f"A visit must be {MIN_MINUTES} to {MAX_MINUTES} minutes. Please give a total in that range."
        )
    # We already have the unique accepted stop. Reinterpreting its display
    # name as a general trip request can turn a castle visit into a replan.
    output = interpret_typed_edit(replace(context, selected_stop_id=stop_id), f"Spend {total} minutes at this stop")
    if output is None:
        return _question(f"Please give the total minutes you want at {name}.")
    intents = output.intents
    expected = {
        "mode": "exact",
        "preferred_minutes": total,
        "minimum_minutes": total,
        "maximum_minutes": total,
    }
    if output.state != "proposal_ready":
        return output
    if (
        len(intents) != 1
        or intents[0].type != "set_stop_duration"
        or intents[0].target_stop_id != stop_id
        or (getattr(intents[0], "parameters", None) or {}).get("duration") != expected
    ):
        return _question(f"Please give the total minutes you want at {name}.")
    if re.search(r"[\u3400-\u9fff]", message):
        return replace(
            output,
            assistant_message=f"{name} 原定停留 {current} 分鐘，調整後為 {total} 分鐘。請先預覽，確認後才會更新行程。",
        )
    return replace(
        output,
        assistant_message=(
            f"{name} has {current} minutes now. With {change}, I prepared a change that sets the visit "
            f"to exactly {total} minutes. {PROPOSAL_TAIL}"
        ),
    )


# Words that make a stated amount a change to the planned length, not the new total.
# "more than" / "less than" / "longer than" / "no more" state a bound and are not relative.
_PLAN = (
    r"(?:the\s+)?(?:plan|planned(?:\s+time)?|schedule|scheduled(?:\s+time)?|current(?:\s+time)?"
    r"|what\s+is\s+planned|what's\s+planned)"
)
_GROW = re.compile(
    r"\b(?:(?<!no\s)more(?!\s+than)|extra|additional|another(?=\s+\d)|longer(?!\s+than)|beyond|on\s+top)\b"
    rf"|\b(?:past|over|after)\s+{_PLAN}\b",
    re.IGNORECASE,
)
_SHRINK = re.compile(
    r"\b(?:less(?!\s+than)|fewer(?!\s+than)|shorter(?!\s+than))\b"
    rf"|\b(?:shave|take|cut|trim|knock)\b[^.;]*\boff\b|\b(?:under|before)\s+{_PLAN}\b",
    re.IGNORECASE,
)
_BY_GROW = re.compile(
    r"\b(?:extend|lengthen|increase)\b[^.;]*\bby\s+\d|\badd\s+\d|(?:多(?:玩|待|逛|停留)?|增加|延[长長])\s*\d", re.I
)
_BY_SHRINK = re.compile(
    r"\b(?:shorten|cut|trim|reduce|decrease)\b[^.;]*\bby\s+\d|(?:少(?:玩|待|逛|停留)?|[缩縮]短|[减減]少)\s*\d", re.I
)


def relative_total(context, stop_id, clause, amounts):
    """Return None for absolute time, an empty list for ambiguity, or one grounded total."""
    grow = bool(_GROW.search(clause) or _BY_GROW.search(clause))
    shrink = bool(_SHRINK.search(clause) or _BY_SHRINK.search(clause))
    if not (grow or shrink) or not amounts:
        return None
    current = current_visit_minutes(context, stop_id)
    if grow == shrink or current is None or len(amounts) != 1 or not float(amounts[0]).is_integer():
        return []
    if any(
        op.get("type") == "set_stop_duration" and op.get("target") == stop_id
        for op in getattr(context, "draft_operations", ())
    ):
        return []
    total = current + amounts[0] * (1 if grow else -1)
    return [total] if MIN_MINUTES <= total <= MAX_MINUTES else []


def relative_duration_mismatch(
    context: CopilotContextV1, message: str, interpretation: CopilotInterpretationV1
) -> CopilotInterpretationV1 | None:
    """Ask instead of trusting a model total that does not follow from a relative request.

    For "half an hour beyond what is planned" the only correct total is the planned
    length plus 30. A model that returns 30, or guesses the planned length, is caught
    here. Requests without relative wording are left to the existing checks.
    """
    from .copilot_fidelity import _clauses, _durations, _editable_places, _minutes_used, _numbers_as_digits

    if interpretation.state != "proposal_ready" or not any(
        i.type == "set_stop_duration" for i in interpretation.intents
    ):
        return None
    text = _numbers_as_digits(message)
    rows = _clauses(text, _editable_places(context))
    for intent in interpretation.intents:
        if intent.type != "set_stop_duration":
            continue
        target = intent.target_stop_id or ""
        own = " ".join(part for part, subjects, _ in rows if target in subjects) or text
        allowed = relative_total(context, target, own, _durations(own))
        if allowed is None:
            continue
        params = getattr(intent, "parameters", None) or {}
        if (
            not allowed
            or _minutes_used({"parameters": params}) != allowed
            or (params.get("duration") or {}).get("mode") != "exact"
        ):
            current = current_visit_minutes(context, target)
            name = next(
                (
                    str(place.get("name"))
                    for place in context.known_places
                    if place.get("place_id") == intent.target_stop_id
                ),
                "this stop",
            )
            planned = f"{name} has {current} minutes now. " if current else ""
            return _question(
                f"{planned}I could not confirm the new visit length from your request. "
                f"Please give the total minutes you want at {name}."
            )
    return None
