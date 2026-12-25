"""Plain-language copy for a typed proposal, built from the intents alone.

The provider's own prose is never shown, because it could claim an action that
did not happen. This copy names exactly what the typed intents will change, so
the traveler can see that the request was read as meant.
"""

from __future__ import annotations

from typing import Any

PROPOSAL_TAIL = "Preview checks the route and schedule. Your trip changes only after you accept."


def _name(context: Any, place_id: str | None) -> str:
    for row in getattr(context, "known_places", ()) or ():
        if row.get("place_id") == place_id:
            return str(row.get("name") or place_id)
    return str(place_id or "that stop")


def _accepted_day(context: Any, stop_id: str | None) -> int | None:
    positions = (getattr(context, "capabilities", None) or {}).get("stop_positions", ())
    return next((row["day"] for row in positions if row.get("stop_id") == stop_id), None)


def _minutes(value: Any) -> str:
    if not isinstance(value, int):
        return "the requested time"
    hours, minutes = divmod(value, 60)
    if hours and minutes:
        return f"{hours} h {minutes} min"
    return f"{hours} h" if hours else f"{minutes} minutes"


def describe_intent(context: Any, intent: Any, *, chinese: bool = False) -> str | None:
    kind = intent.type
    stop = _name(context, intent.target_stop_id)
    day = _accepted_day(context, intent.target_stop_id)
    on_day = f" on Day {day}" if day is not None else ""
    where = f"第 {day} 天的 " if day is not None else ""
    parameters = getattr(intent, "parameters", None) or {}
    if kind == "replace_nearby":
        if chinese:
            return f"把{where}{stop} 換成 {_name(context, intent.candidate_id)}"
        return f"replace {stop}{on_day} with {_name(context, intent.candidate_id)}"
    if kind == "move_day":
        if chinese:
            return f"把{where}{stop} 移到第 {intent.destination_day} 天"
        origin = f" from Day {day}" if day is not None else ""
        return f"move {stop}{origin} to Day {intent.destination_day}"
    if kind == "remove_stop":
        if chinese:
            return f"跳過{where}{stop}"
        origin = f" from Day {day}" if day is not None else ""
        return f"remove {stop}{origin} with no replacement"
    if kind == "add_candidate":
        return f"add {_name(context, intent.candidate_id)} on Day {intent.destination_day}"
    if kind == "keep_stop":
        return f"keep {stop}{on_day} in the trip"
    if kind == "lock_stop":
        return f"lock {stop}{on_day} so later repairs leave it in place"
    if kind == "mark_flexible":
        return f"mark {stop} as flexible"
    if kind == "set_stop_duration":
        duration = parameters.get("duration") or {}
        low, high = duration.get("minimum_minutes"), duration.get("maximum_minutes")
        mode = duration.get("mode")
        if mode == "exact" or low is not None and low == high:
            from .copilot_relative_duration import current_visit_minutes

            before = current_visit_minutes(context, intent.target_stop_id)
            after = duration.get("preferred_minutes") or low
            if chinese:
                old = f"從 {before} 分鐘" if before is not None else ""
                return f"把{where}{stop} 停留時間{old}調整為 {after} 分鐘"
            old = f" from {_minutes(before)}" if before is not None else ""
            return f"change the visit at {stop}{on_day}{old} to {_minutes(after)}"
        if mode in {"minimum", "maximum", "preferred"}:
            value = duration.get(f"{mode}_minutes")
            if chinese:
                qualifier = {"minimum": "至少", "maximum": "最多", "preferred": "希望能"}[mode]
                return f"在{where}{stop} {qualifier}停留 {value} 分鐘"
            qualifier = {"minimum": "at least", "maximum": "at most", "preferred": "ideally"}[mode]
            return f"allow {qualifier} {_minutes(value)} at {stop}{on_day}"
        if chinese:
            return f"在{where}{stop} 停留 {low} 至 {high} 分鐘"
        return f"set the time at {stop} to between {_minutes(low)} and {_minutes(high)}"
    if kind == "set_stop_order":
        index = parameters.get("sequence_index")
        if not isinstance(index, int):
            return None
        if chinese:
            return f"把{where}{stop} 排在第 {index + 1} 站"
        return f"put {stop} at position {index + 1}{on_day}"
    if kind == "set_stop_time_window":
        earliest, latest = parameters.get("earliest_arrival"), parameters.get("latest_departure")
        if not (earliest or latest):
            return None
        if chinese:
            limits = [f"最早 {earliest} 抵達" if earliest else "", f"最晚 {latest} 離開" if latest else ""]
            return f"{where}{stop} " + "，".join(filter(None, limits))
        limits = [f"arrive no earlier than {earliest}" if earliest else "", f"leave by {latest}" if latest else ""]
        return f"schedule {stop}{on_day} so you {' and '.join(filter(None, limits))}"
    if kind == "set_stop_role":
        role = parameters.get("role")
        return f"treat {stop} as {str(role).replace('_', ' ')}" if role else f"change the role of {stop}"
    if kind == "route_feedback":
        preference = str(intent.preference or "your route preference").replace("_", " ")
        return f"review the route with your preference ({preference})"
    if kind == "review_registered_repair":
        return "review the registered weather repair"
    if kind == "keep_original":
        return "keep the original itinerary"
    return None


def clarification_examples(context: Any) -> str | None:
    """A next step the traveler can type, built from the real trip, when the request stayed unclear."""
    capabilities = getattr(context, "capabilities", None) or {}
    positions = capabilities.get("stop_positions", ())
    if not positions:
        return None
    examples = []
    replacements = capabilities.get("candidate_replacements", ())
    if replacements:
        row = replacements[0]
        examples.append(f"Replace {_name(context, row['replaces_stop_id'])} with {_name(context, row['candidate_id'])}")
    days = sorted({row["day"] for row in positions})
    mover = positions[-1]
    other = next((day for day in reversed(days) if day != mover["day"]), None)
    if other is not None:
        examples.append(f"Move {_name(context, mover['stop_id'])} to day {other}")
    examples.append(f"Remove {_name(context, positions[0]['stop_id'])}")
    quoted = ", ".join(f'"{example}"' for example in examples)
    return (
        "I could not turn that into one specific change yet. Name the stop and what to do with it, "
        f"for example {quoted}. Nothing was changed."
    )


def describe_proposal(context: Any, intents: tuple, *, chinese: bool = False) -> str | None:
    """One sentence that names every change, or None when a change has no plain description."""
    chinese = chinese and all(
        i.type
        in {"replace_nearby", "remove_stop", "move_day", "set_stop_duration", "set_stop_order", "set_stop_time_window"}
        for i in intents
    )
    parts = [describe_intent(context, intent, chinese=chinese) for intent in intents]
    if not parts or any(part is None for part in parts):
        return None
    if chinese:
        return "可以先預覽這樣的安排。\n" + "\n".join(f"• {part}" for part in parts) + "\n確認後才會更新行程。"
    if len(parts) == 1:
        return f"I prepared a change that will {parts[0]}. {PROPOSAL_TAIL}"
    listed = "; ".join(f"({index}) {part}" for index, part in enumerate(parts, start=1))
    return f"I prepared {len(parts)} changes together: {listed}. {PROPOSAL_TAIL}"
