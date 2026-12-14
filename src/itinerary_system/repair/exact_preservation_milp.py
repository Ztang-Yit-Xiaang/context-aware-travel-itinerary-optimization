"""Certified preservation-first repair over the exact baseline universe."""

from __future__ import annotations

from dataclasses import dataclass, replace
from itertools import product
from time import monotonic
from typing import Any, Protocol

import numpy as np
from scipy.sparse import csr_matrix

from ..daily_limits import (
    BREAK_SOLVER_MARGIN_MINUTES,
    MINUTES_PER_DAY,
    anchors_at_own_hotels,
    daily_limits_for_pace,
    max_daily_active_minutes,
    required_rest_days,
)
from ..plans import OwnershipPolicy, compute_plan_diff
from ..research_artifacts import PlannerRun, stable_content_hash
from ..routing import RouteMatrixError
from .baselines import BaselineDecisionRecord
from .context import PlannerContextMode, context_burden, stop_utility
from .day_route_solver import (
    DayRouteSolverConfig,
    _opening_window,
    _parse_minutes,
    _visit_duration,
    evaluate_route_sequence,
    trip_days,
)
from .exact_baselines import (
    ExactBaselinePlanningResult,
    _budget_limit,
    _lodging_choices,
    _request_id,
    _route_ids_for_sequences,
    _selection_day_choices,
    _stop_cost,
    _stop_lookup,
)
from .lexicographic import ObjectiveTolerances
from .master_model import (
    RepairSolution,
    build_repair_master_model,
    required_stop_lodging,
    rest_day_fixed_stop_ids,
)
from .neighborhood import RepairRadius, build_repair_neighborhood
from .progressive import _evaluate_child, _evaluation_eligible

EXACT_PRESERVATION_FIRST_REPAIR = "exact_preservation_first_repair"


class MilpBackend(Protocol):
    """A backend must distinguish proven optimality from interrupted search."""

    def solve(self, program: _Program, objective: dict[int, float], time_limit_s: float | None):
        """Return (solver status, primal vector), without accepting an incumbent."""
        ...


class HighsBackend:
    def solve(self, program: _Program, objective: dict[int, float], time_limit_s: float | None):
        import highspy

        solver = highspy.Highs()
        solver.setOptionValue("output_flag", False)
        solver.setOptionValue("threads", 1)
        solver.setOptionValue("mip_rel_gap", 0.0)
        solver.setOptionValue("mip_abs_gap", 0.0)
        if time_limit_s is not None:
            solver.setOptionValue("time_limit", max(0.0, time_limit_s))
        n = len(program.upper)
        indices = np.arange(n, dtype=np.int32)
        solver.addVars(n, np.array(program.lower), np.array(program.upper))
        solver.changeColsIntegrality(n, indices, np.array(program.integer, dtype=np.uint8))
        solver.changeColsCost(n, indices, np.array([objective.get(i, 0.0) for i in indices]))
        row_indices, col_indices, values = [], [], []
        for r, (expression, _, _) in enumerate(program.rows):
            for c, value in expression.items():
                row_indices.append(r)
                col_indices.append(c)
                values.append(value)
        matrix = csr_matrix((values, (row_indices, col_indices)), shape=(len(program.rows), n))
        solver.addRows(
            len(program.rows),
            np.array([r[1] for r in program.rows]),
            np.array([r[2] for r in program.rows]),
            len(matrix.data),
            matrix.indptr.astype(np.int32),
            matrix.indices.astype(np.int32),
            matrix.data,
        )
        solver.run()
        status = solver.getModelStatus()
        return solver.modelStatusToString(status), np.array(solver.getSolution().col_value)


class _Program:
    """Sparse linear rows; a fixed unit column also represents objective offsets."""

    def __init__(self):
        self.lower, self.upper, self.integer, self.rows = [], [], [], []
        self.one = self.var(1, 1)

    def var(self, lower=0.0, upper=1.0, integer=True):
        index = len(self.upper)
        self.lower.append(float(lower))
        self.upper.append(float(upper))
        self.integer.append(int(integer))
        return index

    def row(self, expression, lower=-np.inf, upper=np.inf):
        self.rows.append((expression, float(lower), float(upper)))


def _sum(*expressions):
    result = {}
    for expression in expressions:
        for index, value in expression.items():
            result[index] = result.get(index, 0.0) + value
    return {index: value for index, value in result.items() if value}


def _scale(expression, coefficient):
    return {index: value * coefficient for index, value in expression.items()}


@dataclass
class _BuildData:
    """Maps semantic keys to column indices: stop_day marks visits; first marks the day's opening stop."""

    days: tuple[int, ...]
    lookup: dict[str, dict]
    stop_day: dict[tuple[str, int], int]
    lodging: dict[tuple[int, str], int]
    arcs: dict[tuple[int, str, str], int]
    first: dict[tuple[int, str], int]
    positions: dict[tuple[int, str], int] | None = None


def _build_assignments(program, model, days, choices, hotels):
    stop_day, lodging, selected = {}, {}, {}
    for sid, options in choices.items():
        if any(day is not None and day not in days for day in options):
            raise ValueError("fixed day outside editable days")
        for day in options:
            if day is not None:
                stop_day[sid, day] = program.var()
        selected[sid] = {v: 1 for (s, _), v in stop_day.items() if s == sid}
        program.row(selected[sid], 0 if None in options else 1, 1)
    program.row(_sum(*selected.values()), 1)
    for day, options in hotels.items():
        for hotel in options:
            lodging[day, hotel] = program.var()
        program.row({lodging[day, hotel]: 1 for hotel in options}, 1, 1)
    unavailable = set(model.metadata.get("context_unavailable_lodging_ids", ()))
    for (_, hotel), var in lodging.items():
        if hotel in unavailable:
            program.row({var: 1}, 0, 0)
    if model.metadata.get("context_conflict_stop_ids"):
        program.row({}, 1)
    for key, required in (
        ("context_required_stop_ids", 1),
        ("locked_stop_ids", 1),
        ("booked_stop_ids", 1),
        ("context_excluded_stop_ids", 0),
    ):
        for sid in model.metadata.get(key, ()):
            program.row(selected.get(sid, {}), required, required)
    for constraint in model.constraints:
        kind, target, value = constraint.constraint_type, constraint.target_id, constraint.required_value
        if kind == "fixed_selection":
            program.row(selected.get(target, {}), value, value)
        elif kind == "fixed_day":
            if value == 0:
                program.row(selected.get(target, {}), 0, 0)
            else:
                if int(value) not in days:
                    raise ValueError("fixed day outside editable days")
                var = stop_day.get((target, int(value)))
                program.row({var: 1} if var is not None else {}, 1, 1)
        elif kind == "fixed_lodging":
            var = lodging.get((int(target), str(value)))
            if var is not None:
                program.row({var: 1}, 1, 1)
            elif value != "" or int(target) in hotels:
                program.row({}, 1)
        elif kind == "fixed_relaxation" and value != 0:
            program.row({}, 1)
    return stop_day, selected, lodging


def _constrain_lodging_and_budget(program, model, request, lookup, stop_day, selected, lodging):
    for (sid, day), var in stop_day.items():
        hotel = required_stop_lodging(model, sid, lookup.get(sid, {}), day)
        if hotel:
            hotel_var = lodging.get((day, hotel))
            program.row(_sum({var: 1}, {hotel_var: -1} if hotel_var is not None else {}), upper=0)
    budget = _budget_limit(request)
    if budget is not None:
        program.row(
            _sum(*(_scale(expression, _stop_cost(lookup.get(sid, {}))) for sid, expression in selected.items())),
            upper=budget,
        )


def _leg_duration(matrix, config, origin, destination):
    try:
        cell = matrix.cell(origin, destination)
    except RouteMatrixError:
        return None
    if config.strict_route_matrix:
        cell.require_publication_eligible()
    try:
        return cell.require_duration_s() / 60.0
    except RouteMatrixError:
        if config.strict_route_matrix:
            raise
        return None


def _build_day_route(program, day, choices, data, matrix, config):
    start_time = float(_parse_minutes(config.day_start_time) or 0)
    horizon = max(0.0, config.max_day_minutes)
    travel = {}
    lookup, stop_day = data.lookup, data.stop_day
    arcs, first, last = data.arcs, data.first, {}
    stop_ids = tuple(sid for sid in choices if (sid, day) in stop_day)
    stop_count = len(stop_ids)
    day_active = program.var()
    program.row(_sum({stop_day[sid, day]: 1 for sid in stop_ids}, {day_active: -1}), lower=0)
    program.row(_sum({stop_day[sid, day]: 1 for sid in stop_ids}, {day_active: -max(1, stop_count)}), upper=0)
    starts = _anchor_options(program, data, config, day, night=day - 1, start=True)
    ends = _anchor_options(program, data, config, day, night=day, start=False)
    # Empty days still traverse anchors, so their leg must match the route evaluator.
    for (start, start_on), (end, end_on) in product(starts, ends):
        empty_leg = _leg_duration(matrix, config, str(start or end), str(end or start)) if start or end else 0.0
        # idle is 1 iff the day is empty and these anchors are chosen (both are 1 when static).
        chosen = _sum(start_on, end_on, {program.one: -1})
        if empty_leg is None or empty_leg > config.max_day_minutes:
            program.row(_sum(chosen, {day_active: -1}), upper=0)
        elif len(starts) == len(ends) == 1:
            travel = _sum(travel, {program.one: empty_leg, day_active: -empty_leg})
        else:
            idle = program.var()
            program.row(_sum({idle: 1}, _scale(chosen, -1), {day_active: 1}), lower=0)
            travel = _sum(travel, {idle: empty_leg})
    times, positions = {}, {}
    for sid in stop_ids:
        duration = _visit_duration(lookup[sid], config.default_visit_minutes)
        times[sid] = program.var(start_time, start_time + horizon, False)
        positions[sid] = program.var(0, stop_count)
        program.row({positions[sid]: 1, stop_day[sid, day]: -stop_count}, upper=0)
        program.row({positions[sid]: 1, stop_day[sid, day]: -1}, lower=0)
        first[day, sid], last[day, sid] = program.var(), program.var()
        data.positions[day, sid] = positions[sid]
        # The first stop sits at position 1 (positions are >= 1 when visited).
        program.row({positions[sid]: 1, first[day, sid]: stop_count}, upper=1 + stop_count)
        # One leg per anchor the day may start or end at (one unless the night's hotel options
        # sit at different nodes); a leg counts iff the stop is first (last) and its anchor is chosen.
        for start, start_on in starts:
            inbound = _leg_duration(matrix, config, str(start), sid) if start else 0.0
            used = _anchor_leg(program, first[day, sid], start_on, inbound)
            if inbound is None:
                continue
            travel = _sum(travel, _scale(used, inbound))
            big_m = max(horizon, abs(inbound)) + 1
            program.row(_sum({times[sid]: 1}, _scale(used, -big_m)), lower=start_time + inbound - big_m)
        for end, end_on in ends:
            outbound = _leg_duration(matrix, config, sid, str(end)) if end else 0.0
            used = _anchor_leg(program, last[day, sid], end_on, outbound)
            if outbound is None:
                continue
            travel = _sum(travel, _scale(used, outbound))
            big_m = horizon + abs(duration) + abs(outbound) + 1
            program.row(
                _sum({times[sid]: 1}, _scale(used, big_m)),
                upper=start_time + config.max_day_minutes - duration - outbound + big_m,
            )
        opening, closing = _opening_window(lookup[sid])
        if config.enforce_opening_windows:
            if opening is not None:
                big_m = max(0, opening - start_time) + 1
                program.row({times[sid]: 1, stop_day[sid, day]: -big_m}, lower=opening - big_m)
            if closing is not None:
                big_m = max(0, start_time + horizon - closing) + 1
                program.row({times[sid]: 1, stop_day[sid, day]: big_m}, upper=closing + big_m)
    for origin in stop_ids:
        for destination in stop_ids:
            if origin == destination:
                continue
            cost = _leg_duration(matrix, config, origin, destination)
            if cost is None:
                continue
            var = arcs[day, origin, destination] = program.var()
            travel = _sum(travel, {var: cost})
            duration = _visit_duration(lookup[origin], config.default_visit_minutes)
            big_m = horizon + abs(duration) + abs(cost) + 1
            program.row({times[destination]: 1, times[origin]: -1, var: -big_m}, lower=duration + cost - big_m)
            # MTZ positions exclude subtours even when visit and travel times are zero.
            program.row({positions[destination]: 1, positions[origin]: -1, var: -(stop_count + 1)}, lower=-stop_count)
            # ...and at most one more, so positions equal the 1-based order PlanDiff reads.
            program.row({positions[destination]: 1, positions[origin]: -1, var: stop_count + 1}, upper=stop_count + 2)
    program.row(_sum({first[day, sid]: 1 for sid in stop_ids}, {day_active: -1}), 0, 0)
    program.row(_sum({last[day, sid]: 1 for sid in stop_ids}, {day_active: -1}), 0, 0)
    for sid in stop_ids:
        incoming = {v: 1 for (d, _, j), v in arcs.items() if d == day and j == sid}
        outgoing = {v: 1 for (d, i, _), v in arcs.items() if d == day and i == sid}
        program.row(_sum(incoming, {first[day, sid]: 1, stop_day[sid, day]: -1}), 0, 0)
        program.row(_sum(outgoing, {last[day, sid]: 1, stop_day[sid, day]: -1}), 0, 0)
    # Per-day limits (daily_limits): driving minutes, and driving + visit minutes after rest.
    if config.max_daily_travel_minutes is not None:
        program.row(travel, upper=float(config.max_daily_travel_minutes))
    visits = {stop_day[sid, day]: _visit_duration(lookup[sid], config.default_visit_minutes) for sid in stop_ids}
    # Unscheduled breaks (only with a chosen pace): the evaluator counts floor((travel + 1e-6) / block)
    # blocks (daily_limits.break_minutes). A row cannot be strict and the solver tolerates about
    # 1e-7, so the row asks for BREAK_SOLVER_MARGIN_MINUTES more room: the MILP may count one block
    # more than the evaluator in that margin below a boundary, never one fewer.
    limits = daily_limits_for_pace(config.pace)
    breaks = {}
    if limits is not None:
        blocks = program.var(0, MINUTES_PER_DAY, True)
        block = limits.break_every_driving_minutes
        program.row(_sum(_scale(travel, -1), {blocks: block}), lower=1e-6 + BREAK_SOLVER_MARGIN_MINUTES - block)
        breaks = {blocks: limits.break_minutes_per_block}
    program.row(_sum(travel, visits, breaks), upper=max_daily_active_minutes(config.min_daily_rest_minutes))
    return travel


def _anchor_options(program, data, config, day, *, night, start):
    """(anchor, indicator) pairs for one end of a day: the indicator is 1 iff that anchor is used.

    With ``lodging_anchor_ids`` the anchor is the node of the hotel chosen for ``night``
    (daily_limits.anchors_at_own_hotels). When every hotel option of that night sits at one
    node (or none has a node) the anchor is fixed and the indicator is the constant 1.
    """
    configured = (config.start_anchor_by_day if start else config.end_anchor_by_day).get(day)
    nodes = getattr(config, "lodging_anchor_ids", None) or {}
    by_node: dict[Any, dict[int, float]] = {}
    if configured is not None and nodes:
        for (lodging_night, hotel), var in data.lodging.items():
            if lodging_night == night:
                by_node.setdefault(nodes.get(hotel, configured), {})[var] = 1
    if len(by_node) <= 1:
        anchor = next(iter(by_node), configured)
        return ((anchor, {program.one: 1}),)
    return tuple(sorted(by_node.items(), key=lambda item: str(item[0])))


def _anchor_leg(program, endpoint, anchor_on, cost):
    """An expression equal to 1 iff ``endpoint`` (first or last stop) is 1 and the anchor is used.

    A missing leg forbids that combination instead.
    """
    if anchor_on == {program.one: 1}:
        if cost is None:
            program.row({endpoint: 1}, 0, 0)
        return {endpoint: 1}
    if cost is None:
        program.row(_sum({endpoint: 1}, anchor_on), upper=1)
        return {}
    # Every row that uses the leg only gets harder as it grows, so its lower bound fixes its value.
    used = program.var()
    program.row(_sum({used: 1, endpoint: -1}, _scale(anchor_on, -1)), lower=-1)
    return {used: 1}


def _constrain_rest_days(program, model, data, hotels, travel_by_day, config):
    """The pace's rest-day count (daily_limits.rest_days): rest[d] = 1 marks a rest day.

    A rest day sleeps in the same hotel the night before and after, drives at most the
    pace's rest-day limit and holds no fixed sight.
    """
    limits = daily_limits_for_pace(config.pace)
    needed = required_rest_days(config.pace, len(set(data.days) | set(hotels)))
    if needed <= 0:
        return
    fixed = rest_day_fixed_stop_ids(model)
    big = max(float(config.max_day_minutes), limits.rest_day_max_driving_minutes)
    rest = {}
    for day in data.days:
        if day - 1 not in hotels or day not in hotels:
            continue
        rest[day] = program.var()
        for hotel in hotels[day - 1]:
            after = data.lodging.get((day, hotel))
            program.row(
                _sum({rest[day]: 1, data.lodging[day - 1, hotel]: 1}, {after: -1} if after is not None else {}), upper=1
            )
        # Travel never exceeds the day window, so the row is slack on other days.
        program.row(_sum(travel_by_day[day], {rest[day]: big - limits.rest_day_max_driving_minutes}), upper=big)
        for sid in fixed:
            if (sid, day) in data.stop_day:
                program.row({rest[day]: 1, data.stop_day[sid, day]: 1}, upper=1)
    program.row({var: 1 for var in rest.values()}, lower=needed)


def _build_change_objectives(program, model, data, selected):
    days, stop_day, lodging = data.days, data.stop_day, data.lodging
    changes, waivers = {}, {}
    parent = model.metadata["parent_plan"]
    closed = set(model.metadata.get("context_closed_route_ids", ()))
    booked_nights = model.metadata.get("booked_lodging_nights", {})
    for change in model.variables.change_variables:
        kind, target = change.change_type.value, change.target_id
        expression = {}
        if kind == "deleted_stop":
            expression = _sum({program.one: 1}, _scale(selected.get(target, {}), -1))
        elif kind == "added_stop":
            expression = selected.get(target, {})
        elif kind == "day_move":
            expression = {
                var: 1 for (sid, day), var in stop_day.items() if sid == target and day != change.parent_value
            }
        elif kind == "lodging_change":
            var = lodging.get((int(target), change.parent_value))
            expression = _sum({program.one: 1}, {var: -1} if var is not None else {})
        elif kind == "road_change":
            day = int(target)
            expression = {program.one: 1}
            if day in days and str(parent.route_ids_by_day.get(day) or "") not in closed:
                same = _same_parent_route(program, model, data, day)
                if same is not None:
                    expression = {program.one: 1, same: -1}
        elif kind == "constraint_relaxation" and target in booked_nights:
            expression = _booked_lodging_relaxation(program, data, *booked_nights[target])
        if kind == "order_change":
            expression = _order_change(program, data, selected, target, int(change.parent_value))
        elif kind == "replacement_waiver":
            expression = waivers.setdefault(target, {})
        changes[change.name] = expression
    _bound_replacement_waivers(program, model, data, selected, waivers)
    objectives = [
        _sum(*(_scale(changes[term.variable_name], term.coefficient) for term in component.terms))
        for component in sorted(model.objective_components, key=lambda c: c.priority)
    ]
    return objectives


def _booked_lodging_relaxation(program, data, hotel, nights):
    """A variable that is 1 when a booked night leaves its hotel (master_model.implied_relaxed_constraint_ids)."""
    relaxed = program.var()
    for day in nights:
        if not any(key[0] == day for key in data.lodging):
            continue
        var = data.lodging.get((day, hotel))
        program.row({relaxed: 1, var: 1} if var is not None else {relaxed: 1}, lower=1)
    return {relaxed: 1}


def _same_parent_route(program, model, data, day):
    """A variable that is 1 iff the day holds exactly the parent's stops in the parent's order."""
    stop_day, arcs = data.stop_day, data.arcs
    parent = model.metadata["parent_plan"]
    sequence = tuple(sid for sid in parent.sequence if model.metadata["parent_day_by_stop"].get(sid) == day)
    parent_route_columns = [stop_day.get((sid, day)) for sid in sequence]
    parent_route_columns += [arcs.get((day, i, j)) for i, j in zip(sequence[:-1], sequence[1:], strict=True)]
    if not all(var is not None for var in parent_route_columns):
        return None
    # same is 1 iff all parent route columns are 1 and no other stop is on this day.
    same = program.var()
    extras = {var: 1 for (sid, d), var in stop_day.items() if d == day and sid not in sequence}
    for var in parent_route_columns:
        program.row({same: 1, var: -1}, upper=0)
    for var in extras:
        program.row({same: 1, var: 1}, upper=1)
    program.row(
        _sum({same: 1}, _scale(_sum(*({v: 1} for v in parent_route_columns)), -1), extras),
        lower=1 - len(parent_route_columns),
    )
    return same


def _forbid_closed_parent_routes(program, model, data):
    """A closed day may not keep the parent's sequence (exact_baselines._route_ids_for_sequences).

    A closure leaves the route matrix unchanged, so the same sequence is the closed route.
    """
    parent = model.metadata["parent_plan"]
    closed = set(model.metadata.get("context_closed_route_ids", ()))
    for day in data.days:
        if str(parent.route_ids_by_day.get(day) or "") in closed:
            same = _same_parent_route(program, model, data, day)
            if same is not None:
                program.row({same: 1}, upper=0)


def _order_change(program, data, selected, stop_id, parent_order):
    """1 iff the stop is kept and its 1-based position within its day differs from the parent's."""
    position = {var: 1 for (_, sid), var in data.positions.items() if sid == stop_id}
    if not position:
        return {}
    big_m = max(len(data.lookup), parent_order) + 1
    changed = program.var()
    program.row(_sum(position, {changed: -big_m}), upper=parent_order)
    program.row(
        _sum(_scale(position, -1), {changed: -big_m}, _scale(selected.get(stop_id, {}), big_m)),
        upper=big_m - parent_order,
    )
    return {changed: 1}


def _bound_replacement_waivers(program, model, data, selected, waivers):
    """Waive at most as many same-day adds as stops deleted from that parent day."""
    parent_day = model.metadata["parent_day_by_stop"]
    per_day = {}
    for candidate, expression in waivers.items():
        for (sid, day), var in data.stop_day.items():
            if sid == candidate:
                waiver = program.var()
                program.row({waiver: 1, var: -1}, upper=0)
                expression[waiver] = 1
                per_day.setdefault(day, {})[waiver] = 1
    for day, waived in per_day.items():
        parents = [sid for sid, d in parent_day.items() if d is not None and int(d) == day]
        deleted = _sum({program.one: len(parents)}, *(_scale(selected.get(sid, {}), -1) for sid in parents))
        program.row(_sum(waived, _scale(deleted, -1)), upper=0)


def _build(model, request, matrix, config):
    program = _Program()
    editable = tuple(sorted(model.neighborhood.editable_days))
    choices = _selection_day_choices(model, editable)
    # Below full radius, days outside the neighbourhood keep the parent stops, order and
    # route. They are still modelled (fixed) so the child is a complete, rechecked plan.
    # Every trip day is modelled, an empty one outside the neighbourhood included: its
    # driving is then a constant (or follows an editable hotel night), and it gets a rest
    # indicator like any other day, so the pace's rest-day count sees the whole trip.
    frozen = _frozen_day_sequences(model, editable)
    days = tuple(sorted(set(editable) | set(frozen) | set(trip_days(model, config))))
    hotels = _lodging_choices(model)
    lookup = _stop_lookup(model)
    stop_day, selected, lodging = _build_assignments(program, model, days, choices, hotels)
    _constrain_lodging_and_budget(program, model, request, lookup, stop_day, selected, lodging)
    data = _BuildData(days=days, lookup=lookup, stop_day=stop_day, lodging=lodging, arcs={}, first={}, positions={})
    travel, travel_by_day = {}, {}
    for day in days:
        day_travel = travel_by_day[day] = _build_day_route(program, day, choices, data, matrix, config)
        travel = _sum(travel, day_travel)
    if config.pace is not None:
        _constrain_rest_days(program, model, data, hotels, travel_by_day, config)
    for day, sequence in frozen.items():
        _fix_day_sequence(program, data, day, sequence)
    _forbid_closed_parent_routes(program, model, data)
    objectives = _build_change_objectives(program, model, data, selected)
    return program, objectives + [travel], data


def _frozen_day_sequences(model, editable):
    """Parent sequence of every day with parent stops that lies outside the editable days."""
    parent = model.metadata["parent_plan"]
    day_by_stop = model.metadata["parent_day_by_stop"]
    frozen = {}
    for sid in parent.sequence:
        day = day_by_stop.get(sid)
        if day is not None and int(day) not in editable:
            frozen.setdefault(int(day), []).append(sid)
    return {day: tuple(sequence) for day, sequence in frozen.items()}


def _fix_day_sequence(program, data, day, sequence):
    """Force a frozen day to the parent's first stop and consecutive arcs (infeasible if absent)."""
    columns = [data.stop_day.get((sid, day)) for sid in sequence]
    columns.append(data.first.get((day, sequence[0])))
    columns += [data.arcs.get((day, i, j)) for i, j in zip(sequence[:-1], sequence[1:], strict=True)]
    for column in columns:
        program.row({column: 1} if column is not None else {}, 1, 1)


def _extract(model, matrix, values, data):
    days, stop_day, lodging = data.days, data.stop_day, data.lodging
    arcs, first = data.arcs, data.first
    assignments = {sid: day for (sid, day), var in stop_day.items() if values[var] > 0.5}
    sequences = {}
    for day in days:
        sequence = []
        current = next((sid for (d, sid), var in first.items() if d == day and values[var] > 0.5), None)
        while current is not None:
            if current in sequence:
                raise ValueError("cyclic MILP route")
            sequence.append(current)
            current = next(
                (j for (d, i, j), var in arcs.items() if d == day and i == current and values[var] > 0.5), None
            )
        sequences[str(day)] = tuple(sequence)
    ordered = tuple(sid for day in days for sid in sequences[str(day)])
    if set(ordered) != set(assignments):
        raise ValueError("MILP route does not cover selected stops")
    hotels = {str(day): hotel for (day, hotel), var in lodging.items() if values[var] > 0.5}
    candidate_id = f"{EXACT_PRESERVATION_FIRST_REPAIR}:{stable_content_hash({'days': sequences, 'lodging': hotels})}"
    # A modelled day the parent drove without a route id and that stays empty gets none.
    parent_route_days = {int(day) for day in model.metadata["parent_plan"].route_ids_by_day}
    route_ids = {
        day: route_id
        for day, route_id in _route_ids_for_sequences(model, matrix, sequences).items()
        if sequences[str(day)] or day in parent_route_days
    }
    return RepairSolution(
        selected_stop_ids=ordered,
        day_assignments=assignments,
        lodging_assignments=hotels,
        route_ids_by_day=route_ids,
        metadata={"candidate_id": candidate_id, "day_sequences": sequences},
    )


def _recheck(model, request, matrix, config, solution, lookup):
    config = anchors_at_own_hotels(config, solution.lodging_assignments)
    violations = list(model.validate_solution(solution))
    travel = 0.0
    for raw_day, sequence in solution.metadata["day_sequences"].items():
        evaluation = evaluate_route_sequence(
            matrix,
            day=int(raw_day),
            stop_sequence=sequence,
            stop_records=tuple(lookup.values()),
            config=config,
        )
        travel += evaluation.travel_minutes
        violations.extend(evaluation.violations)
        for sid in sequence:
            hotel = required_stop_lodging(model, sid, lookup[sid], raw_day)
            if hotel and hotel != solution.lodging_assignments.get(raw_day, ""):
                violations.append(f"lodging_mismatch:{sid}:day:{raw_day}")
    budget = _budget_limit(request)
    if budget is not None and sum(_stop_cost(lookup[sid]) for sid in solution.selected_stop_ids) > budget:
        violations.append("budget_exceeded")
    return violations, travel


def _solver_failure_reason(status, complete):
    if complete:
        return "no_feasible_complete_candidate"
    if status == "Infeasible":
        return "solver_numerical_failure"
    if "time limit" in status.lower():
        return "solver_time_limit"
    return "solver_incomplete"


def plan_exact_preservation_first_repair(
    parent_plan,
    request,
    route_matrix,
    *,
    day_route_config=None,
    publication_mode=False,
    tolerances=None,
    evaluator=None,
    time_limit_s=None,
    max_no_good_cuts=50,
    backend=None,
    radius=RepairRadius.FULL_REOPTIMIZATION,
) -> ExactBaselinePlanningResult:
    """Solve five lexicographic stages, cutting independently rejected assignments.

    ``radius`` restricts the universe to that repair neighbourhood, so the result is the
    certified optimum inside the neighbourhood progressive repair searches at that radius.
    """
    method = EXACT_PRESERVATION_FIRST_REPAIR
    request_id = _request_id(request)
    run_id = f"{request_id}:{method}"
    config = day_route_config or DayRouteSolverConfig(strict_route_matrix=publication_mode)
    tolerances = tolerances or ObjectiveTolerances()
    backend = backend or HighsBackend()
    started = monotonic()
    failures, decisions = [], []
    child = diff = None
    complete = False
    raw_status = "not_started"
    tolerated = False
    try:
        if max_no_good_cuts < 0:
            raise ValueError("max_no_good_cuts must be nonnegative")
        if time_limit_s is not None and time_limit_s < 0:
            raise ValueError("time_limit_s must be nonnegative")
        neighborhood = build_repair_neighborhood(parent_plan, request, RepairRadius(radius))
        model = build_repair_master_model(
            parent_plan,
            request,
            neighborhood,
            route_matrix,
            publication_mode=publication_mode,
            planner_context_mode=PlannerContextMode.AWARE,
        )
        program, objectives, data = _build(model, request, route_matrix, config)
        components = sorted(model.objective_components, key=lambda c: c.priority)
        cuts = []
        while True:
            base_rows = len(program.rows)
            program.rows.extend(cuts)
            values = None
            for stage, objective in enumerate(objectives):
                remaining = None if time_limit_s is None else time_limit_s - (monotonic() - started)
                if remaining is not None and remaining <= 0:
                    raw_status = "Time limit reached"
                else:
                    raw_status, values = backend.solve(program, objective, remaining)
                if raw_status != "Optimal":
                    break
                # Objective columns are integer; remove solver integrality tolerance before bounding.
                optimum = sum(value * round(values[index]) for index, value in objective.items())
                tolerance = tolerances.tolerance_for(components[stage]) if stage < len(components) else 0.0
                if tolerance < 0:
                    raise ValueError("objective tolerances must be nonnegative")
                tolerated = tolerated or tolerance > 0
                program.row(objective, upper=optimum + tolerance)
            del program.rows[base_rows:]
            if raw_status != "Optimal":
                complete = raw_status == "Infeasible" and stage == 0
                failures.append(_solver_failure_reason(raw_status, complete))
                break
            solution = _extract(model, route_matrix, values, data)
            violations, travel = _recheck(model, request, route_matrix, config, solution, data.lookup)
            candidate_child = candidate_diff = None
            if not violations:
                child_id = f"plan_{stable_content_hash({'method': method, 'parent': parent_plan.plan_id, 'request': request_id, 'solution': solution.metadata})}"
                extracted = model.extract_plan(solution, child_plan_id=child_id)
                candidate_child = replace(extracted, source_run_id=run_id, created_at=parent_plan.created_at)
                candidate_diff = compute_plan_diff(parent_plan, candidate_child, OwnershipPolicy()).to_record()
                if evaluator is not None and not _evaluation_eligible(
                    _evaluate_child(evaluator, candidate_child, candidate_diff, None)
                ):
                    violations.append("evaluation_ineligible")
            records = [data.lookup[sid] for sid in solution.selected_stop_ids]
            decisions.append(
                BaselineDecisionRecord(
                    candidate_id=solution.metadata["candidate_id"],
                    day=0,
                    stop_sequence=solution.selected_stop_ids,
                    feasible=not violations,
                    contextual_burden=sum(context_burden(r) for r in records),
                    utility=sum(stop_utility(r) for r in records),
                    travel_minutes=travel,
                    selected=not violations,
                    violations=tuple(violations),
                )
            )
            if not violations:
                child, diff, complete = candidate_child, candidate_diff, True
                break
            if len(cuts) >= max_no_good_cuts:
                failures.append("no_good_limit_reached")
                break
            # Cut semantic columns so different schedule or position slack cannot repeat a rejected assignment.
            columns = (
                set(data.stop_day.values())
                | set(data.lodging.values())
                | set(data.arcs.values())
                | set(data.first.values())
            )
            ones = {i for i in columns if values[i] > 0.5}
            cut = {i: -1 if i in ones else 1 for i in columns}
            cuts.append((cut, 1 - len(ones), np.inf))
    except Exception as exc:
        complete = False
        raw_status = f"{type(exc).__name__}:{exc}"
        failures.append(raw_status)
    status = "completed" if complete and child is not None else "failed"
    # A positive stage tolerance admits a worse earlier objective, so the result is feasible but not minimal.
    if status != "completed":
        certification, gap = "NO_CERTIFICATE", None
    elif tolerated:
        certification, gap = "FEASIBILITY_CERTIFIED", None
    else:
        certification, gap = "OPTIMALITY_CERTIFIED", 0.0
    run = PlannerRun(
        run_id=run_id,
        planning_request_id=request_id,
        catalog_snapshot_id=parent_plan.catalog_snapshot_id,
        context_snapshot_id=parent_plan.context_snapshot_id,
        planner_specification_id=f"{method}-lexicographic-milp-v1",
        method_requested=method,
        method_executed=method,
        execution_status="COMPLETED" if status == "completed" else "FAILED",
        solver_certification=certification,
        solver_backend="highs_lexicographic_milp",
        solver_status_raw=raw_status,
        optimality_gap=gap,
        result_plan_id=child.plan_id if child is not None else None,
        error_summary=";".join(failures),
    )
    return ExactBaselinePlanningResult(
        method_id=method,
        status=status,
        parent_plan_id=parent_plan.plan_id,
        request_id=request_id,
        planner_run=run,
        child_plan=child,
        diff_record=diff,
        decision_records=tuple(decisions),
        failure_reasons=tuple(failures),
        search_complete=complete,
        candidate_count=len(decisions),
    )
