"""Joint stop, day, order and overnight selection over a finite road matrix."""

from __future__ import annotations

import math
import time
from collections import Counter
from functools import lru_cache
from itertools import combinations, permutations

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import coo_matrix

from ..daily_limits import REST_DAY_MAX_DRIVING_MINUTES
from .workspace import WorkspaceError

_VISIT_OBJECTIVE = "road travel minutes plus 15 minutes per added stop and declared interest mismatch penalties"


class _Preservation:
    """Soft tradeoffs in objective minutes, never elapsed time or road evidence."""

    # About one standard visit to change a night, less for moving a visit,
    # and only a small detour to retain its order. New days have no baseline.
    NIGHT, MOVE, INVERSION = 45, 20, 5

    def __init__(self, parent, days, stops):
        rows = parent["ordered_days"] if parent else ()
        # The final lodging label is not an overnight decision on either trip.
        self.nights = {d: parent["lodging_assignments"][str(d)] for d in range(1, min(days, len(rows)))}
        self.visits = {p: row["day"] for row in rows for p in row["stop_ids"] if p in stops}
        self.pairs = tuple(pair for row in rows for pair in combinations((p for p in row["stop_ids"] if p in stops), 2))

    def hotel(self, day, dest):
        return self.NIGHT if self.nights.get(day, dest) != dest else 0

    def moves(self, day, sequence):
        if not self.visits:
            return 0
        return self.MOVE * sum(self.visits.get(p, day) != day for p in sequence)

    def order(self, sequence):
        if not self.pairs:
            return 0
        index = {p: i for i, p in enumerate(sequence)}
        return self.INVERSION * sum(index[a] > index[b] for a, b in self.pairs if a in index and b in index)

    def total(self, routes):
        return sum(
            self.hotel(row["day"], row["end_anchor_id"])
            + self.moves(row["day"], row["stop_ids"])
            + self.order(row["stop_ids"])
            for row in routes
        )


def _compact_map_route(
    stops,
    required,
    nights,
    minutes,
    max_drive,
    max_day,
    max_count,
    time_limit,
    visit_days,
    closed_days,
    rest_days_required,
    stay_days,
    preserve,
):
    """Exact daily paths with mandatory visits or explicitly scheduled hotel stays.

    Only the cheapest prefix for a tracked subset, overnight and remaining
    rest quota can improve a subsequent day. With optional visits the quota
    is already filled by the requested stays.
    """
    began = time.monotonic()
    names = sorted(stops)
    bits = {p: 1 << i for i, p in enumerate(names)}
    days = len(nights) - 1
    travel = lru_cache(None)(minutes)
    origins = set(names).union(*nights[:-1])
    endpoints = set(names).union(*nights[1:])

    def useful_in_group(p):
        # A lone optional visit can fill an open day. In a longer path we
        # can drop it if it never earns a credit and every direct shortcut
        # is at least as fast. Directed road tables need not be metric.
        if p in required or any(optional_visit_cost(stops[p], d) < 0 for d in range(1, days + 1)):
            return True
        return any(
            travel(u, v) > travel(u, p) + travel(p, v)
            for u in origins
            for v in endpoints
            if u != v and p not in (u, v) and (u in stops or v in stops)
        )

    grouped = [p for p in names if useful_in_group(p)] if max_count > 1 else []

    @lru_cache(None)
    def options(origin, destinations, size):
        best = {}
        for sequence in permutations(names if size == 1 else grouped, size):
            if time.monotonic() - began > time_limit:
                raise WorkspaceError("trip_planning_solver_timeout", 409)
            mask = sum(bits[p] for p in sequence)
            visit = sum(float(stops[p].get("visit_duration_minutes", 45)) for p in sequence)
            order = preserve.order(sequence)
            prefix = travel(origin, sequence[0]) + sum(
                travel(u, v) for u, v in zip(sequence, sequence[1:], strict=False)
            )
            for dest in destinations:
                drive = prefix + travel(sequence[-1], dest)
                if not math.isfinite(drive) or drive > max_drive or drive + visit > max_day:
                    continue
                routes = best.setdefault(mask, {})
                # A different permutation can be slightly slower but keep the
                # original order. Check time limits before pricing that tradeoff.
                if dest not in routes or drive + order < routes[dest][0]:
                    routes[dest] = drive + order, sequence
        return best.items()

    day_masks = {day: sum(bits[p] for p, d in visit_days.items() if d == day) for day in range(1, days + 1)}
    pinned = sum(day_masks.values())
    mandatory = sum(bits[p] for p in required)

    def advance(day, layer, tracked):
        destinations = nights[day]
        following = {}
        costs = {}
        overnight = {h: preserve.hotel(day, h) for h in destinations}
        closed = sum(bits[p] for p in names if day in closed_days.get(p, ()))

        @lru_cache(None)
        def priced_options(origin, count):
            best = {}
            for mask, routes in options(origin, destinations, count):
                if closed & mask or mask & pinned != day_masks[day]:
                    continue
                # Check closures and price the actual visits before grouping
                # by the subset whose use constrains the next day.
                if mask not in costs:
                    seq = [p for p in names if bits[p] & mask]
                    costs[mask] = preserve.moves(day, seq) + sum(
                        optional_visit_cost(stops[p], day) for p in seq if p not in required
                    )
                choices = best.setdefault(mask & tracked, {})
                fee = costs[mask]
                for dest, (priced, seq) in routes.items():
                    previous = choices.get(dest)
                    if previous is None or priced + fee < previous[0] + previous[1]:
                        choices[dest] = priced, fee, seq
            return best.items()

        for (used, origin, rests), (cost, path) in layer.items():
            if time.monotonic() - began > time_limit:
                raise WorkspaceError("trip_planning_solver_timeout", 409)
            if (
                rests
                and day > 1
                and origin in destinations
                and not day_masks[day]
                and (day in stay_days or rest_days_required > len(stay_days))
            ):
                key = used, origin, rests - 1
                total = cost + overnight[origin]
                if key not in following or total < following[key][0]:
                    following[key] = total, (*path, (origin, (), origin))
            later_active = days - day - rests
            if day in stay_days or later_active < 0:
                continue
            minimum = max(1, (mandatory & ~used).bit_count() - later_active * max_count)
            maximum = min(max_count, len(names) - used.bit_count() - later_active)
            for count in range(minimum, maximum + 1):
                for mask, routes in priced_options(origin, count):
                    if used & mask:
                        continue
                    visited = used | mask
                    for dest, (priced, fee, seq) in routes.items():
                        key = visited, dest, rests
                        total = cost + priced + overnight[dest] + fee
                        if key not in following or total < following[key][0]:
                            following[key] = total, (*path, (origin, seq, dest))
        return following

    # Relax only the no-repeat constraint on optional visits. Its optimum
    # bounds every valid route from below. Track every duplicate and solve
    # again until that bound is attained by an actual, duplicate-free trip.
    tracked = mandatory
    while True:
        layer = {(0, nights[0][0], rest_days_required): (0.0, ())}
        for day in range(1, days + 1):
            layer = advance(day, layer, tracked)
        final = min(
            (v for (used, _, rests), v in layer.items() if not rests and used & mandatory == mandatory),
            key=lambda v: v[0],
            default=None,
        )
        if final is None:
            raise WorkspaceError("trip_planning_constraints_infeasible", 409)
        total, path = final
        counts = Counter(p for _, seq, _ in path for p in seq)
        repeated = sum(bits[p] for p, count in counts.items() if count > 1)
        if not repeated:
            break
        tracked |= repeated
    return {
        "days": [
            {"day": d, "start_anchor_id": u, "stop_ids": list(seq), "end_anchor_id": v}
            for d, (u, seq, v) in enumerate(path, 1)
        ],
        "solver_backend": "daily_path_dp",
        "status": "OPTIMAL",
        "objective": "road travel minutes with all visits required"
        if len(required) == len(names)
        else _VISIT_OBJECTIVE,
        "objective_value": total,
        "best_bound": total,
        "optimality_gap": 0.0,
        "runtime_seconds": time.monotonic() - began,
        "scope": "Finite validated California candidate catalog, selected hotel bases and stated constraints",
    }


def optional_visit_cost(stop, day):
    """Use the same day-specific cost in the solver and when pricing a rerouted path."""
    penalty = stop.get("day_preference_penalty_minutes", {}).get(str(day), stop.get("preference_penalty_minutes", 0))
    return 15.0 + float(penalty)


def solve_trip(
    *,
    stops,
    hotels,
    matrix,
    required,
    start,
    end,
    days=7,
    max_drive=360,
    max_day=720,
    time_limit=12,
    max_stops_per_day=None,
    fixed_days=None,
    parent_plan=None,
    map_replan=False,
    locked_nights=None,
    visit_days=None,
    closed_days=None,
    rest_days_required=0,
    rest_day_max_drive=None,
    stay_days=(),
):
    """Minimize road, optional visit and (on a revision) preservation costs.

    Each day has either a path through one or more visits or a stay at
    the previous hotel, up to the requested rest quota. Positive elapsed
    time on each selected arc eliminates disconnected stop cycles. At least
    ``rest_days_required`` days are rest days (daily_limits.rest_days): the
    day starts and ends at the same hotel, drives at most ``rest_day_max_drive``
    minutes and holds no required stop. A requested stay day is stricter.
    It has no stops at all and counts toward the quota.
    """
    if rest_day_max_drive is None:
        rest_day_max_drive = REST_DAY_MAX_DRIVING_MINUTES
    visit_days = visit_days or {}
    names = sorted(stops)
    if (
        type(days) is not int
        or not 1 <= days <= 21
        or type(rest_days_required) is not int
        or not 0 <= rest_days_required < days
        or any(type(d) is not int or not 1 < d < days for d in stay_days)
        or len(set(stay_days)) != len(stay_days)
        or set(stay_days).intersection(visit_days.values())
        or not required <= set(names)
        or len(names) < days - max(rest_days_required, len(stay_days))
        or not hotels
        or not visit_days.keys() <= required
        or any(not 1 <= d <= days for d in visit_days.values())
        or fixed_days is not None
        and len(fixed_days) != days
    ):
        raise WorkspaceError("trip_planning_constraints_infeasible", 409)
    rest_days_required = max(rest_days_required, len(stay_days))
    objective, upper, integral = [], [], []
    entries, lower_rows, upper_rows = [], [], []

    def variable(*, binary=True, cost=0.0):
        index = len(objective)
        objective.append(cost)
        upper.append(1.0 if binary else max_day)
        integral.append(int(binary))
        return index

    def constraint(coefficients, low=-np.inf, high=np.inf):
        entries.append(coefficients)
        lower_rows.append(low)
        upper_rows.append(high)

    def minutes(u, v):
        if u == v:
            return 0.0
        cell = matrix.cell(u, v)
        cell.require_publication_eligible()
        return cell.require_duration_s() / 60

    bases = tuple(sorted(hotels))
    evening = {key for key in names if stops[key].get("evening_visit")}
    nights = [(start,), *([bases] * (days - 1)), (end,)]
    for day, hotel in (locked_nights or {}).items():
        if not 1 <= day < days or hotel not in hotels:
            raise WorkspaceError("trip_planning_overnight_unavailable", 409)
        nights[day] = (hotel,)
    if any(not set(nights[d - 1]).intersection(nights[d]) for d in stay_days):
        raise WorkspaceError("trip_planning_stay_hotel_conflict", 409)
    max_count = min(len(names) - (days - rest_days_required) + 1, max_stops_per_day or len(names))
    preserve = _Preservation(parent_plan, days, stops)

    def finish(solution):
        if parent_plan:
            solution["objective"] += " plus changes to accepted nights, visit days and order"
            solution["preservation_penalty_minutes"] = preserve.total(solution["days"])
        return solution

    mandatory_only = len(required) == len(names) <= 9 and max_count <= 3
    pinned_breaks = (
        0 < len(stay_days) == rest_days_required
        and days - rest_days_required <= 9
        and len(required) <= 9
        and 0 < len(names) - len(required) <= 9
        and max_count <= 4
    )
    if map_replan and not evening and fixed_days is None and len(hotels) <= 9 and (mandatory_only or pinned_breaks):
        solution = _compact_map_route(
            stops,
            required,
            nights,
            minutes,
            max_drive,
            max_day,
            max_count,
            time_limit,
            visit_days,
            closed_days or {},
            rest_days_required,
            stay_days,
            preserve,
        )
        return finish(solution)

    visits, arrivals, starts, ends, arcs, end_times = {}, {}, {}, {}, {}, {}
    drive_by_day, stays = {}, {}
    for day in range(1, days + 1):
        fixed = fixed_days[day - 1] if fixed_days is not None else None
        start_options = [fixed["start_anchor_id"]] if fixed else list(nights[day - 1])
        end_options = [fixed["end_anchor_id"]] if fixed else list(nights[day])
        if fixed and (
            fixed["day"] != day
            or start_options[0] not in nights[day - 1]
            or end_options[0] not in nights[day]
            or not set(fixed["stop_ids"]) <= stops.keys()
        ):
            raise WorkspaceError("trip_planning_constraints_infeasible", 409)
        for point in start_options:
            starts[day, point] = variable()
        for point in end_options:
            ends[day, point] = variable(cost=preserve.hotel(day, point))
        constraint({starts[day, h]: 1 for h in start_options}, 1, 1)
        constraint({ends[day, h]: 1 for h in end_options}, 1, 1)
        end_times[day] = variable(binary=False)
        for point in names:
            optional = optional_visit_cost(stops[point], day) if point not in required else 0.0
            visits[day, point] = variable(cost=optional + preserve.moves(day, (point,)))
            if closed_days and day in closed_days.get(point, ()):
                constraint({visits[day, point]: 1}, 0, 0)
            if point in visit_days:
                value = int(visit_days[point] == day)
                constraint({visits[day, point]: 1}, value, value)
            arrivals[day, point] = variable(binary=False)
            constraint({arrivals[day, point]: 1, visits[day, point]: -max_day}, high=0)
            if point in evening:
                # Elapsed minutes from 09:00. Keep the whole visit in 18:00–20:30.
                duration = stops[point]["visit_duration_minutes"]
                constraint({arrivals[day, point]: 1, visits[day, point]: -540}, low=0)
                constraint({arrivals[day, point]: 1, visits[day, point]: duration - 690}, high=0)
        candidates = (
            [("start", h, p) for h in start_options for p in names]
            + [("visit", u, v) for u in names for v in names if u != v]
            + [("end", p, h) for p in names for h in end_options]
        )
        if day in stay_days or (fixed and not fixed["stop_ids"]):
            candidates = []
        elif fixed:
            path = [*start_options, *fixed["stop_ids"], *end_options]
            kinds = ["start", *(["visit"] * (len(path) - 3)), "end"]
            candidates = list(zip(kinds, path[:-1], path[1:], strict=True))
        drive_terms = {}
        for kind, origin, destination in candidates:
            if kind == "visit" and origin in evening:
                continue
            travel = minutes(origin, destination)
            if not math.isfinite(travel) or travel > min(max_day, max_drive):
                continue
            edge = variable(cost=travel)
            arcs[day, kind, origin, destination] = edge
            drive_terms[edge] = travel
            big_m = 3 * max_day
            if kind == "start":
                constraint({arrivals[day, destination]: 1, edge: -big_m}, low=travel - big_m)
            else:
                target_time = end_times[day] if kind == "end" else arrivals[day, destination]
                visit = float(stops[origin].get("visit_duration_minutes", 45))
                constraint({target_time: 1, arrivals[day, origin]: -1, edge: -big_m}, low=visit + travel - big_m)
        constraint(drive_terms, high=max_drive)
        # The elapsed-time rows imply this bound, but the aggregate also tightens the LP relaxation.
        constraint(
            {
                **drive_terms,
                **{visits[day, p]: float(stops[p].get("visit_duration_minutes", 45)) for p in names},
            },
            high=max_day,
        )
        drive_by_day[day] = drive_terms
        # A stay consumes both hotel flows, without creating a road cell or a visit.
        stays[day] = {
            h: variable()
            for h in start_options
            if rest_days_required and day > 1 and h in end_options and (not fixed or not fixed["stop_ids"])
        }
        limit = max_stops_per_day or len(names)
        constraint(
            {**{visits[day, p]: 1 for p in names}, **dict.fromkeys(stays[day].values(), limit)},
            low=1,
            high=limit,
        )
        for point in names:
            incoming = {index: 1 for (d, k, u, v), index in arcs.items() if d == day and v == point and k != "end"}
            outgoing = {index: 1 for (d, k, u, v), index in arcs.items() if d == day and u == point and k != "start"}
            constraint({**incoming, visits[day, point]: -1}, 0, 0)
            constraint({**outgoing, visits[day, point]: -1}, 0, 0)
        for h in start_options:
            constraint(
                {
                    **{index: 1 for (d, k, u, v), index in arcs.items() if d == day and k == "start" and u == h},
                    **({stays[day][h]: 1} if h in stays[day] else {}),
                    starts[day, h]: -1,
                },
                0,
                0,
            )
        for h in end_options:
            constraint(
                {
                    **{index: 1 for (d, k, u, v), index in arcs.items() if d == day and k == "end" and v == h},
                    **({stays[day][h]: 1} if h in stays[day] else {}),
                    ends[day, h]: -1,
                },
                0,
                0,
            )
    for point in names:
        constraint({visits[d, point]: 1 for d in range(1, days + 1)}, 1 if point in required else 0, 1)
    for a, b in preserve.pairs:
        # If both old visits occur on this day, finish a before b or pay once.
        # A missing a has zero arrival, a missing b releases the whole day.
        # Inserting another visit between the two does not break their order.
        inverted = variable(cost=preserve.INVERSION)
        for day in range(1, days + 1):
            constraint(
                {
                    arrivals[day, a]: 1,
                    visits[day, a]: float(stops[a].get("visit_duration_minutes", 45)),
                    arrivals[day, b]: -1,
                    visits[day, b]: max_day,
                    inverted: -max_day,
                },
                high=max_day,
            )
    if rest_days_required > 0:
        rest = {}
        constraint({i: 1 for choices in stays.values() for i in choices.values()}, high=rest_days_required)
        for day in range(2, days + 1):
            hotels_in = [h for (d, h) in starts if d == day and h in hotels]
            if not hotels_in:
                continue
            rest[day] = variable()
            if stays[day]:
                constraint({**dict.fromkeys(stays[day].values(), 1), rest[day]: -1}, high=0)
            for hotel in sorted(h for (d, h) in starts if d == day):
                # Same hotel the night before (start) and the night after (end).
                terms = {rest[day]: 1, starts[day, hotel]: 1}
                if (day, hotel) in ends and hotel in hotels:
                    terms[ends[day, hotel]] = -1
                constraint(terms, high=1)
            slack = max(float(max_drive), float(rest_day_max_drive)) - float(rest_day_max_drive)
            constraint({**drive_by_day[day], rest[day]: slack}, high=max(float(max_drive), float(rest_day_max_drive)))
            for point in sorted(required):
                constraint({rest[day]: 1, visits[day, point]: 1}, high=1)
        constraint(dict.fromkeys(rest.values(), 1), low=rest_days_required)
    for day in range(1, days):
        for hotel in bases:
            terms = {
                index: weight
                for index, weight in ((ends.get((day, hotel)), 1), (starts.get((day + 1, hotel)), -1))
                if index is not None
            }
            if terms:
                constraint(terms, 0, 0)
    row_indices, columns, values = [], [], []
    for row, terms in enumerate(entries):
        for column, value in terms.items():
            row_indices.append(row)
            columns.append(column)
            values.append(value)
    a = coo_matrix((values, (row_indices, columns)), shape=(len(entries), len(objective))).tocsc()
    began = time.monotonic()
    result = milp(
        c=np.asarray(objective),
        integrality=np.asarray(integral),
        bounds=Bounds(np.zeros(len(upper)), np.asarray(upper)),
        constraints=LinearConstraint(a, np.asarray(lower_rows), np.asarray(upper_rows)),
        # On the directed two-day regression (seed 738) HiGHS with presolve reported
        # a zero gap at 132 despite a valid 100-minute path. Keep the unreduced model.
        options={"time_limit": float(time_limit), "mip_rel_gap": 0.0, "presolve": False},
    )
    elapsed = time.monotonic() - began
    if result.x is None:
        code = "trip_planning_constraints_infeasible" if result.status == 2 else "trip_planning_solver_timeout"
        raise WorkspaceError(code, 409)
    if result.status not in (0, 1):
        raise WorkspaceError("trip_planning_solver_result_invalid", 409)
    # The first integer solution can be a cross-state zigzag when the search
    # times out. Never offer a map edit with an unbounded or large search gap.
    if (
        map_replan
        and result.status == 1
        and (result.mip_gap is None or not math.isfinite(result.mip_gap) or not 0 <= result.mip_gap <= 0.10)
    ):
        raise WorkspaceError("trip_planning_solver_quality", 409)
    x = result.x
    if (
        np.max(np.abs(x[np.asarray(integral) == 1] - np.rint(x[np.asarray(integral) == 1]))) > 1e-6
        or np.any(a @ x < np.asarray(lower_rows) - 1e-5)
        or np.any(a @ x > np.asarray(upper_rows) + 1e-5)
    ):
        raise WorkspaceError("trip_planning_solver_result_invalid", 409)
    routes = []
    for day in range(1, days + 1):
        origin = next(h for (d, h), index in starts.items() if d == day and x[index] > 0.5)
        destination = next(h for (d, h), index in ends.items() if d == day and x[index] > 0.5)
        sequence, point = [], origin
        staying = origin in stays[day] and x[stays[day][origin]] > 0.5
        kind = "start"
        for _ in range(0 if staying else len(names) + 1):
            selected = [
                (k, v)
                for (d, k, u, v), index in arcs.items()
                if d == day and u == point and k == kind and x[index] > 0.5
            ]
            if len(selected) != 1:
                raise WorkspaceError("trip_planning_solver_path_invalid", 409)
            edge_kind, point = selected[0]
            if edge_kind == "end":
                break
            sequence.append(point)
            selected_end = [
                v for (d, k, u, v), index in arcs.items() if d == day and k == "end" and u == point and x[index] > 0.5
            ]
            kind = "end" if selected_end else "visit"
        selected_visits = {p for p in names if x[visits[day, p]] > 0.5}
        if point != destination or set(sequence) != selected_visits or len(sequence) != len(selected_visits):
            raise WorkspaceError("trip_planning_solver_path_invalid", 409)
        routes.append({"day": day, "start_anchor_id": origin, "end_anchor_id": destination, "stop_ids": sequence})
    solution = {
        "days": routes,
        "solver_backend": "scipy_highs_milp",
        "status": "OPTIMAL" if result.status == 0 else "FEASIBLE",
        "objective": _VISIT_OBJECTIVE,
        "objective_value": float(result.fun),
        "best_bound": float(result.mip_dual_bound),
        "optimality_gap": float(result.mip_gap),
        "runtime_seconds": elapsed,
        "scope": "Finite validated California candidate catalog, selected hotel bases and stated constraints",
        "variables": len(objective),
        "constraints": len(entries),
    }
    return finish(solution)
