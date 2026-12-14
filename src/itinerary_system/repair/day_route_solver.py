"""RouteMatrix-backed day-route subproblem for repair candidates."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from ..daily_limits import DEFAULT_MIN_DAILY_REST_MINUTES, anchors_at_own_hotels, daily_limit_violations
from ..evaluation.plan_evaluator import _time_window_constraint
from ..research_artifacts import stable_content_hash
from ..routing import RouteMatrix, RouteMatrixError, RouteMatrixMissing
from .master_model import RepairModel, RepairSolution


@dataclass(frozen=True)
class DayRouteSolverConfig:
    max_day_minutes: float = 480.0
    # Driving cap per day (traveller tolerance) and the daily rest rule; see daily_limits.
    max_daily_travel_minutes: float | None = None
    min_daily_rest_minutes: float = DEFAULT_MIN_DAILY_REST_MINUTES
    # The traveller's pace profile; when set, the trip needs that pace's rest days.
    pace: str | None = None
    day_start_time: str | int | float = "09:00"
    default_visit_minutes: float = 60.0
    enforce_opening_windows: bool = True
    strict_route_matrix: bool = False
    start_anchor_by_day: dict[int, str] = field(default_factory=dict)
    end_anchor_by_day: dict[int, str] = field(default_factory=dict)
    # Hotel id -> route-matrix node. When set, each day starts and ends at the plan's own
    # hotels (daily_limits.anchors_at_own_hotels), so a candidate's driving and rest days
    # follow its own lodging, not the parent's.
    lodging_anchor_ids: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class RouteSequenceEvaluation:
    """Static route/schedule feasibility for a supplied day sequence."""

    day: int
    stop_sequence: tuple[str, ...]
    route_sequence: tuple[str, ...]
    route_pairs: tuple[tuple[str, str], ...]
    travel_minutes: float
    visit_minutes: float
    waiting_minutes: float
    total_minutes: float
    feasible: bool
    violations: tuple[str, ...]
    route_evidence_ids: tuple[str, ...] = ()

    def to_record(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class DayRouteCandidate:
    day: int
    stop_sequence: tuple[str, ...]
    route_sequence: tuple[str, ...]
    route_pairs: tuple[tuple[str, str], ...]
    travel_minutes: float
    visit_minutes: float
    waiting_minutes: float
    total_minutes: float
    feasible: bool
    violations: tuple[str, ...]
    repair_solution: RepairSolution
    route_evidence_ids: tuple[str, ...] = ()

    def to_record(self) -> dict[str, Any]:
        record = asdict(self)
        record["repair_solution"] = {
            "selected_stop_ids": list(self.repair_solution.selected_stop_ids),
            "day_assignments": self.repair_solution.day_assignments,
            "lodging_assignments": self.repair_solution.lodging_assignments,
            "relaxed_constraint_ids": list(self.repair_solution.relaxed_constraint_ids),
            "route_ids_by_day": {str(day): route_id for day, route_id in self.repair_solution.route_ids_by_day.items()},
            "metadata": self.repair_solution.metadata,
        }
        return record


@dataclass(frozen=True)
class DayRouteSubproblemResult:
    model_id: str
    day: int
    matrix_id: str
    candidates: tuple[DayRouteCandidate, ...]
    required_route_pairs: tuple[tuple[str, str], ...]
    publication_mode: bool = False

    @property
    def feasible_candidates(self) -> tuple[DayRouteCandidate, ...]:
        return tuple(candidate for candidate in self.candidates if candidate.feasible)

    def to_record(self) -> dict[str, Any]:
        return {
            "model_id": self.model_id,
            "day": self.day,
            "matrix_id": self.matrix_id,
            "publication_mode": self.publication_mode,
            "required_route_pairs": [list(pair) for pair in self.required_route_pairs],
            "candidates": [candidate.to_record() for candidate in self.candidates],
        }


class DayRouteSolver:
    """Generate and score one-day repair candidates with route matrix evidence."""

    def __init__(
        self,
        route_matrix: RouteMatrix,
        *,
        config: DayRouteSolverConfig | None = None,
    ) -> None:
        if route_matrix.empty:
            raise RouteMatrixMissing("day route solver requires a non-empty RouteMatrix")
        self.route_matrix = route_matrix
        self.config = config or DayRouteSolverConfig()

    def solve(
        self,
        model: RepairModel,
        *,
        day: int,
        candidate_sequences: tuple[tuple[str, ...], ...] | list[tuple[str, ...]] | None = None,
    ) -> DayRouteSubproblemResult:
        return solve_day_route_subproblem(
            model,
            self.route_matrix,
            day=day,
            config=self.config,
            candidate_sequences=tuple(candidate_sequences or ()),
        )


def solve_day_route_subproblem(
    model: RepairModel,
    route_matrix: RouteMatrix,
    *,
    day: int,
    config: DayRouteSolverConfig | None = None,
    candidate_sequences: tuple[tuple[str, ...], ...] | list[tuple[str, ...]] | None = None,
) -> DayRouteSubproblemResult:
    if route_matrix.empty:
        raise RouteMatrixMissing("day route solver requires a non-empty RouteMatrix")
    config = config or DayRouteSolverConfig()
    sequences = _candidate_sequences(model, day, tuple(candidate_sequences or ()))
    candidates: list[DayRouteCandidate] = []
    for sequence in sequences:
        candidates.append(_evaluate_sequence(model, route_matrix, day, tuple(sequence), config))
    required_pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for candidate in candidates:
        for pair in candidate.route_pairs:
            if pair not in seen:
                seen.add(pair)
                required_pairs.append(pair)
    return DayRouteSubproblemResult(
        model_id=model.model_id,
        day=day,
        matrix_id=route_matrix.matrix_id,
        candidates=tuple(candidates),
        required_route_pairs=tuple(required_pairs),
        publication_mode=config.strict_route_matrix,
    )


def _visit_stop(
    stop_id: str,
    stop: dict[str, Any],
    current_time: float,
    config: DayRouteSolverConfig,
    violations: list[str],
) -> tuple[float, float, float]:
    """Wait, visit and leave one stop; return the departure time, the wait and the visit length.

    The order matches the plan evaluator: opening wait, required earliest arrival, opening
    check, visit, then the required latest departure.
    """
    waited = 0.0
    window_start, window_end = _opening_window(stop)
    if config.enforce_opening_windows and window_start is not None and current_time < window_start:
        waited += float(window_start - current_time)
        current_time = float(window_start)
    try:
        required = _time_window_constraint(stop.get("time_window_constraint"))
    except ValueError:
        required = None
        violations.append(f"time_window_constraint_invalid:{stop_id}")
    earliest = _parse_minutes(required.get("earliest_arrival")) if required is not None else None
    if earliest is not None and current_time < earliest:
        waited += float(earliest - current_time)
        current_time = float(earliest)
    if config.enforce_opening_windows and window_end is not None and current_time > window_end:
        violations.append(f"opening_window_missed:{stop_id}")
    duration = _visit_duration(stop, config.default_visit_minutes)
    current_time += duration
    latest = _parse_minutes(required.get("latest_departure")) if required is not None else None
    if latest is not None and current_time > latest:
        violations.append(f"time_window_latest_departure_exceeded:{stop_id}")
    return current_time, waited, duration


def evaluate_route_sequence(
    route_matrix: RouteMatrix,
    *,
    day: int,
    stop_sequence: tuple[str, ...],
    stop_records: tuple[dict[str, Any], ...] | list[dict[str, Any]],
    config: DayRouteSolverConfig | None = None,
) -> RouteSequenceEvaluation:
    """Evaluate a supplied sequence using only static route/schedule inputs."""

    config = config or DayRouteSolverConfig()
    lookup = {
        str(record.get("stop_id") or record.get("poi_id") or record.get("name") or "").strip(): dict(record)
        for record in stop_records
    }
    sequence = tuple(str(stop_id) for stop_id in stop_sequence)
    route_parts: list[str] = []
    if config.start_anchor_by_day.get(day):
        route_parts.append(str(config.start_anchor_by_day[day]))
    route_parts.extend(sequence)
    if config.end_anchor_by_day.get(day):
        route_parts.append(str(config.end_anchor_by_day[day]))
    route_sequence = tuple(route_parts)
    route_pairs = tuple(zip(route_sequence[:-1], route_sequence[1:], strict=False))
    violations: list[str] = []
    travel_minutes = 0.0
    visit_minutes = 0.0
    waiting_minutes = 0.0
    current_time = float(_parse_minutes(config.day_start_time) or 0)
    evidence_ids: list[str] = []
    current_id = route_sequence[0] if route_sequence and route_sequence[0] not in sequence else None
    for stop_id in sequence:
        if current_id:
            leg_minutes, evidence_id = _route_leg_minutes(
                route_matrix,
                current_id,
                stop_id,
                strict=config.strict_route_matrix,
            )
            if evidence_id:
                evidence_ids.append(evidence_id)
            if leg_minutes is None:
                violations.append(f"missing_or_invalid_route:{current_id}->{stop_id}")
                leg_minutes = 0.0
            travel_minutes += float(leg_minutes)
            current_time += float(leg_minutes)
        stop = lookup.get(stop_id, {"stop_id": stop_id})
        if stop_id not in lookup:
            violations.append(f"unknown_stop:{stop_id}")
        current_time, waited, duration = _visit_stop(stop_id, stop, current_time, config, violations)
        waiting_minutes += waited
        visit_minutes += duration
        current_id = stop_id
    end_anchor = route_sequence[-1] if route_sequence and route_sequence[-1] not in sequence else None
    if end_anchor and current_id:
        leg_minutes, evidence_id = _route_leg_minutes(
            route_matrix,
            current_id,
            end_anchor,
            strict=config.strict_route_matrix,
        )
        if evidence_id:
            evidence_ids.append(evidence_id)
        if leg_minutes is None:
            violations.append(f"missing_or_invalid_route:{current_id}->{end_anchor}")
            leg_minutes = 0.0
        travel_minutes += float(leg_minutes)
    total_minutes = travel_minutes + visit_minutes + waiting_minutes
    if total_minutes > config.max_day_minutes:
        violations.append(f"day_time_exceeded:{day}")
    violations.extend(_daily_limit_violations(day, travel_minutes, visit_minutes, config))
    return RouteSequenceEvaluation(
        day=day,
        stop_sequence=sequence,
        route_sequence=route_sequence,
        route_pairs=route_pairs,
        travel_minutes=float(travel_minutes),
        visit_minutes=float(visit_minutes),
        waiting_minutes=float(waiting_minutes),
        total_minutes=float(total_minutes),
        feasible=not violations,
        violations=tuple(dict.fromkeys(violations)),
        route_evidence_ids=tuple(evidence_ids),
    )


def _evaluate_sequence(
    model: RepairModel,
    route_matrix: RouteMatrix,
    day: int,
    sequence: tuple[str, ...],
    config: DayRouteSolverConfig,
) -> DayRouteCandidate:
    stop_lookup = _stop_lookup(model)
    route_sequence = _route_sequence(model, day, sequence, config)
    route_pairs = tuple(zip(route_sequence[:-1], route_sequence[1:], strict=False))
    violations: list[str] = []
    travel_minutes = 0.0
    visit_minutes = 0.0
    waiting_minutes = 0.0
    current_time = float(_parse_minutes(config.day_start_time) or 0)
    evidence_ids: list[str] = []

    current_id = route_sequence[0] if route_sequence and route_sequence[0] not in sequence else None
    for stop_id in sequence:
        if current_id:
            leg_minutes, leg_evidence_id = _route_leg_minutes(
                route_matrix,
                current_id,
                stop_id,
                strict=config.strict_route_matrix,
            )
            if leg_evidence_id:
                evidence_ids.append(leg_evidence_id)
            if leg_minutes is None:
                violations.append(f"missing_or_invalid_route:{current_id}->{stop_id}")
                leg_minutes = 0.0
            travel_minutes += float(leg_minutes)
            current_time += float(leg_minutes)
        stop = stop_lookup.get(stop_id, {"stop_id": stop_id})
        current_time, waited, duration = _visit_stop(stop_id, stop, current_time, config, violations)
        waiting_minutes += waited
        visit_minutes += duration
        current_id = stop_id
    end_anchor = route_sequence[-1] if route_sequence and route_sequence[-1] not in sequence else None
    if end_anchor and current_id:
        leg_minutes, leg_evidence_id = _route_leg_minutes(
            route_matrix,
            current_id,
            end_anchor,
            strict=config.strict_route_matrix,
        )
        if leg_evidence_id:
            evidence_ids.append(leg_evidence_id)
        if leg_minutes is None:
            violations.append(f"missing_or_invalid_route:{current_id}->{end_anchor}")
            leg_minutes = 0.0
        travel_minutes += float(leg_minutes)
        current_time += float(leg_minutes)

    total_minutes = travel_minutes + visit_minutes + waiting_minutes
    if total_minutes > config.max_day_minutes:
        violations.append(f"day_time_exceeded:{day}")
    violations.extend(_daily_limit_violations(day, travel_minutes, visit_minutes, config))

    solution = _solution_for_sequence(model, day, sequence, route_matrix)
    violations.extend(model.validate_solution(solution))
    for stop_id in sequence:
        if stop_id not in stop_lookup:
            violations.append(f"unknown_stop:{stop_id}")
        assigned_day = solution.day_assignments.get(stop_id)
        if assigned_day != day:
            violations.append(f"fixed_day_assignment_mismatch:{stop_id}")

    feasible = not violations
    return DayRouteCandidate(
        day=day,
        stop_sequence=sequence,
        route_sequence=route_sequence,
        route_pairs=route_pairs,
        travel_minutes=float(travel_minutes),
        visit_minutes=float(visit_minutes),
        waiting_minutes=float(waiting_minutes),
        total_minutes=float(total_minutes),
        feasible=feasible,
        violations=tuple(dict.fromkeys(violations)),
        repair_solution=solution,
        route_evidence_ids=tuple(evidence_ids),
    )


def _candidate_sequences(
    model: RepairModel,
    day: int,
    supplied_sequences: tuple[tuple[str, ...], ...],
) -> tuple[tuple[str, ...], ...]:
    if supplied_sequences:
        return _dedupe_sequences(supplied_sequences)

    parent_day_sequence = _parent_day_sequence(model, day)
    base_sequences = _moved_day_sequences(model, day, parent_day_sequence)
    sequences: list[tuple[str, ...]] = list(base_sequences)
    parent_route = str(model.metadata["parent_plan"].route_ids_by_day.get(day) or "")
    if parent_route in set(model.metadata.get("context_closed_route_ids", ())):
        # A closed route bars the parent's order (the route matrix is unchanged, so the same
        # order is the same road). Every other order moves at least two stops, and a single
        # swap moves exactly two, so the swaps hold the cheapest reroutes the exact model sees.
        for base_sequence in base_sequences:
            sequences.extend(_single_swaps(base_sequence))
    candidate_ids = tuple(
        str(stop.get("stop_id"))
        for stop in model.metadata.get("candidate_stops", ())
        if _coerce_int(stop.get("day")) in (None, day)
    )
    for base_sequence in base_sequences:
        editable_parent_stops = tuple(
            stop_id for stop_id in base_sequence if stop_id in set(model.neighborhood.editable_stop_ids)
        )
        for candidate_id in candidate_ids:
            for replaced_stop in editable_parent_stops:
                if replaced_stop in set(model.metadata.get("locked_stop_ids", ())):
                    continue
                sequence = tuple(candidate_id if stop_id == replaced_stop else stop_id for stop_id in base_sequence)
                sequences.append(sequence)
            if candidate_id not in base_sequence:
                sequences.append((*base_sequence, candidate_id))
    # A generated sequence forbidden by confirmed selection constraints does
    # not need route evidence. Required cells for admissible routes stay strict.
    excluded = set(model.metadata.get("context_excluded_stop_ids", ()))
    return _dedupe_sequences(tuple(sequence for sequence in sequences if not excluded.intersection(sequence)))


def _single_swaps(sequence: tuple[str, ...]) -> tuple[tuple[str, ...], ...]:
    swaps = []
    for i in range(len(sequence)):
        for j in range(i + 1, len(sequence)):
            order = list(sequence)
            order[i], order[j] = order[j], order[i]
            swaps.append(tuple(order))
    return tuple(swaps)


def _moved_day_sequences(
    model: RepairModel,
    day: int,
    parent_day_sequence: tuple[str, ...],
) -> tuple[tuple[str, ...], ...]:
    """Base sequences for a day once confirmed cross-day moves are applied.

    A stop moving away is left out. A stop moving in is tried at every position
    of the remaining sequence. Without a move that touches this day the parent
    sequence is the only base, as before.
    """
    # A confirmed removal leaves the day with no replacement; the stops before
    # and after it are joined by the same bypass leg a move away would use.
    removed = set(model.metadata.get("remove_stops") or ())
    if removed:
        parent_day_sequence = tuple(stop_id for stop_id in parent_day_sequence if stop_id not in removed)
    moves = model.metadata.get("move_stops") or {}
    if not moves:
        return (parent_day_sequence,)
    remaining = tuple(stop_id for stop_id in parent_day_sequence if moves.get(stop_id, day) == day)
    arriving = tuple(sorted(stop_id for stop_id, target in moves.items() if target == day and stop_id not in remaining))
    if remaining == parent_day_sequence and not arriving:
        return (parent_day_sequence,)
    bases: list[tuple[str, ...]] = [remaining]
    for stop_id in arriving:
        bases = [base[:position] + (stop_id,) + base[position:] for base in bases for position in range(len(base) + 1)]
    return _dedupe_sequences(tuple(bases))


def _solution_for_sequence(
    model: RepairModel,
    day: int,
    sequence: tuple[str, ...],
    route_matrix: RouteMatrix,
) -> RepairSolution:
    """One whole-trip solution: this day takes ``sequence``, every other day keeps the parent's.

    A stop that moves into this day from another day is listed once, here, and leaves its
    source day; the source day's shortened sequence gets its own route id, so the stop is
    neither duplicated nor dropped.
    """
    parent = model.metadata["parent_plan"]
    parent_day_by_stop = model.metadata.get("parent_day_by_stop", {})
    parent_day_sequence = set(_parent_day_sequence(model, day))
    arriving = set(sequence)
    selected: list[str] = []
    for stop_id in parent.sequence:
        if parent_day_by_stop.get(stop_id) == day or stop_id in arriving:
            continue
        selected.append(stop_id)
    selected.extend(sequence)
    day_assignments = {
        str(stop_id): int(parent_day) for stop_id, parent_day in parent_day_by_stop.items() if stop_id in selected
    }
    for stop_id in sequence:
        day_assignments[str(stop_id)] = int(day)
    lodging_assignments = {str(raw_day): str(lodging) for raw_day, lodging in parent.lodging_assignments.items()}
    route_ids_by_day = {int(raw_day): str(route_id) for raw_day, route_id in parent.route_ids_by_day.items()}
    if tuple(sequence) != tuple(_parent_day_sequence(model, day)):
        route_ids_by_day[int(day)] = f"route_matrix:{route_matrix.matrix_id}:day:{day}:{stable_content_hash(sequence)}"
    day_sequences = {str(day): tuple(sequence)}
    source_days = {
        int(parent_day_by_stop[stop_id])
        for stop_id in sequence
        if parent_day_by_stop.get(stop_id) is not None and int(parent_day_by_stop[stop_id]) != int(day)
    }
    for source_day in sorted(source_days):
        remaining = tuple(stop_id for stop_id in _parent_day_sequence(model, source_day) if stop_id not in arriving)
        day_sequences[str(source_day)] = remaining
        route_ids_by_day[source_day] = (
            f"route_matrix:{route_matrix.matrix_id}:day:{source_day}:{stable_content_hash(remaining)}"
        )
    metadata = {
        "candidate_id": f"day_route:{day}:{stable_content_hash(sequence)}",
        "day_sequences": day_sequences,
        "replaced_stop_ids": tuple(stop_id for stop_id in parent_day_sequence if stop_id not in set(sequence)),
    }
    return RepairSolution(
        selected_stop_ids=tuple(selected),
        day_assignments=day_assignments,
        lodging_assignments=lodging_assignments,
        route_ids_by_day=route_ids_by_day,
        metadata=metadata,
    )


def _route_leg_minutes(
    route_matrix: RouteMatrix,
    origin_id: str,
    destination_id: str,
    *,
    strict: bool,
) -> tuple[float | None, str]:
    try:
        cell = route_matrix.cell(origin_id, destination_id)
        if strict:
            cell.require_publication_eligible()
        return cell.require_duration_s() / 60.0, cell.route_leg_id
    except RouteMatrixError:
        if strict:
            raise
        return None, ""


def _route_sequence(
    model: RepairModel,
    day: int,
    sequence: tuple[str, ...],
    config: DayRouteSolverConfig,
) -> tuple[str, ...]:
    # Only the configured anchors, as in the evaluator and the exact model: a stop record's
    # route_start/route_end fields (often a display name, not a matrix node) are not anchors.
    start_anchor = config.start_anchor_by_day.get(day)
    end_anchor = config.end_anchor_by_day.get(day)
    parts: list[str] = []
    if start_anchor:
        parts.append(str(start_anchor))
    parts.extend(sequence)
    if end_anchor:
        parts.append(str(end_anchor))
    return tuple(parts)


def trip_days(model: RepairModel, config: DayRouteSolverConfig) -> tuple[int, ...]:
    """Every day of the trip, as the evaluator counts them for driving and rest days.

    The parent's ordered days, stop days and lodging nights, plus every day anchored at both
    ends (driven even when it holds no stop). Every solver and recheck uses this set, so a
    day outside the repair neighbourhood still counts, with its own driving and rest.
    """
    parent = model.metadata["parent_plan"]
    days = {int(row["day"]) for row in parent.ordered_days if _coerce_int(row.get("day")) is not None}
    days |= {int(day) for day in model.metadata.get("parent_day_by_stop", {}).values() if day is not None}
    days |= {int(day) for day, hotel in parent.lodging_assignments.items() if str(hotel).strip()}
    days |= {int(day) for day in set(config.start_anchor_by_day) & set(config.end_anchor_by_day)}
    return tuple(sorted(days))


def candidate_day_driving(
    model: RepairModel,
    solution: RepairSolution,
    route_matrix: RouteMatrix,
    config: DayRouteSolverConfig,
) -> dict[int, tuple[float, tuple[str, ...]]]:
    """Driving minutes and stop sequence of every trip day of a whole candidate plan.

    Days start and end at the candidate's own hotels (daily_limits.anchors_at_own_hotels),
    as the evaluator anchors them. A day the candidate does not resequence keeps the
    parent's order of the stops it still holds.
    """
    config = anchors_at_own_hotels(config, solution.lodging_assignments)
    changed = solution.metadata.get("day_sequences", {})
    selected = set(solution.selected_stop_ids)
    records = tuple(_stop_lookup(model).values())
    days = (
        set(trip_days(model, config))
        | {int(day) for day in solution.lodging_assignments}
        | {int(day) for day in solution.day_assignments.values()}
    )
    driving: dict[int, tuple[float, tuple[str, ...]]] = {}
    for day in sorted(days):
        if str(day) in changed:
            sequence = tuple(changed[str(day)])
        else:
            sequence = tuple(
                sid
                for sid in _parent_day_sequence(model, day)
                if sid in selected and int(solution.day_assignments.get(sid, day)) == day
            )
        evaluation = evaluate_route_sequence(
            route_matrix, day=day, stop_sequence=sequence, stop_records=records, config=config
        )
        driving[day] = (evaluation.travel_minutes, sequence)
    return driving


def candidate_travel_minutes(
    model: RepairModel,
    solution: RepairSolution,
    route_matrix: RouteMatrix,
    config: DayRouteSolverConfig,
) -> float:
    """Total driving of a whole candidate plan: the last lexicographic stage of every method."""
    return float(sum(travel for travel, _ in candidate_day_driving(model, solution, route_matrix, config).values()))


def _parent_day_sequence(model: RepairModel, day: int) -> tuple[str, ...]:
    parent = model.metadata["parent_plan"]
    parent_day_by_stop = model.metadata.get("parent_day_by_stop", {})
    return tuple(str(stop_id) for stop_id in parent.sequence if parent_day_by_stop.get(str(stop_id)) == day)


def _stop_lookup(model: RepairModel) -> dict[str, dict[str, Any]]:
    lookup: dict[str, dict[str, Any]] = {}
    for stop in (*model.metadata.get("parent_selected_stops", ()), *model.metadata.get("candidate_stops", ())):
        stop_id = str(stop.get("stop_id") or stop.get("poi_id") or stop.get("name") or "").strip()
        if stop_id:
            lookup[stop_id] = dict(stop)
    return lookup


def _opening_window(stop: dict[str, Any]) -> tuple[int | None, int | None]:
    start = _parse_minutes(
        _first_nonempty(stop, "opening_start", "window_start", "start_time", "earliest_start", "open_time")
    )
    end = _parse_minutes(_first_nonempty(stop, "opening_end", "window_end", "latest_start", "close_time"))
    return start, end


def _daily_limit_violations(day: int, travel: float, visit: float, config: DayRouteSolverConfig) -> list[str]:
    return daily_limit_violations(
        day,
        travel_minutes=travel,
        visit_minutes=visit,
        max_daily_travel_minutes=config.max_daily_travel_minutes,
        min_daily_rest_minutes=config.min_daily_rest_minutes,
        pace=config.pace,
    )


def _visit_duration(stop: dict[str, Any], default: float) -> float:
    for key in ("visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"):
        value = stop.get(key)
        if value is None or str(value).strip() == "":
            continue
        try:
            return max(0.0, float(value))
        except Exception:
            continue
    return float(default)


def _parse_minutes(value: Any) -> int | None:
    if value is None or str(value).strip() == "":
        return None
    text = str(value).strip()
    try:
        if ":" in text:
            hours, minutes = text.split(":", 1)
            return int(hours) * 60 + int(minutes[:2])
        return int(float(text))
    except Exception:
        return None


def _first_nonempty(record: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        value = record.get(key)
        if value is not None and str(value).strip():
            return value
    return None


def _coerce_int(value: Any) -> int | None:
    try:
        if value is None or value == "":
            return None
        return int(value)
    except Exception:
        return None


def _dedupe_sequences(sequences: tuple[tuple[str, ...], ...]) -> tuple[tuple[str, ...], ...]:
    seen: set[tuple[str, ...]] = set()
    result: list[tuple[str, ...]] = []
    for sequence in sequences:
        normalized = tuple(str(stop_id) for stop_id in sequence if str(stop_id).strip())
        if normalized in seen:
            continue
        seen.add(normalized)
        result.append(normalized)
    return tuple(result)


def merge_day_candidates(
    model: RepairModel,
    selected_by_day: dict[int, DayRouteCandidate],
    *,
    method_id: str,
) -> RepairSolution:
    """One whole-trip solution from per-day candidates; days without a candidate keep the parent.

    Shared by the heuristic baseline and progressive repair, so both combine days the same way.
    """
    parent = model.metadata["parent_plan"]
    parent_day_by_stop = model.metadata.get("parent_day_by_stop", {})
    # Days left without stops still exist in the trip (lodging and route), so merge them too.
    parent_days = sorted(
        {int(row["day"]) for row in parent.ordered_days}
        | set(int(day) for day in parent_day_by_stop.values())
        | set(selected_by_day)
    )
    day_sequences: dict[str, tuple[str, ...]] = {}
    selected_stop_ids: list[str] = []
    day_assignments: dict[str, int] = {}
    route_ids = {int(day): str(route_id) for day, route_id in parent.route_ids_by_day.items()}
    selected_candidate_ids: list[str] = []
    for day in parent_days:
        candidate = selected_by_day.get(day)
        if candidate is None:
            sequence = tuple(
                str(stop_id) for stop_id in parent.sequence if int(parent_day_by_stop.get(str(stop_id), -1)) == day
            )
        else:
            sequence = candidate.stop_sequence
            # Take only this day's route id: each day candidate also carries the
            # parent's ids for every other day, which would overwrite the new
            # ids of days merged earlier when several days change.
            own_route_ids = {int(key): str(value) for key, value in candidate.repair_solution.route_ids_by_day.items()}
            if day in own_route_ids:
                route_ids[day] = own_route_ids[day]
            selected_candidate_ids.append(str(candidate.repair_solution.metadata.get("candidate_id", "")))
        day_sequences[str(day)] = sequence
        for stop_id in sequence:
            if stop_id not in selected_stop_ids:
                selected_stop_ids.append(stop_id)
            day_assignments[str(stop_id)] = day
    return RepairSolution(
        selected_stop_ids=tuple(selected_stop_ids),
        day_assignments=day_assignments,
        lodging_assignments={str(day): str(value) for day, value in parent.lodging_assignments.items()},
        route_ids_by_day=route_ids,
        metadata={
            "candidate_id": f"{method_id}:{stable_content_hash(selected_candidate_ids)}",
            "day_sequences": day_sequences,
            "selected_candidate_ids": tuple(selected_candidate_ids),
        },
    )
