"""The whole-trip planner and the Copilot honour the pace's rest days and driving cap."""

from __future__ import annotations

from dataclasses import replace
from itertools import pairwise, permutations, product

import pytest

from itinerary_system.product_app.copilot_answers import REST_DAY_RULE, _rest_day_numbers
from itinerary_system.product_app.copilot_prompt import DEVELOPER_INSTRUCTIONS, PROMPT_VERSION
from itinerary_system.product_app.trip_planning import IndividualizedTripParameters
from itinerary_system.product_app.trip_replanner import pace_limits, planned_rest_days, rest_day_notice
from itinerary_system.product_app.trip_solver import solve_trip
from itinerary_system.product_app.workspace import WorkspaceError
from itinerary_system.routing import RouteMatrix, RouteMatrixCell

REQUIRED = {f"req{i}" for i in range(11)}
FAR = {f"far{i}" for i in range(3)}
NEAR = {f"near{i}" for i in range(3)}


def _fixture():
    stops = {
        **{sid: {"visit_duration_minutes": 45} for sid in REQUIRED | FAR},
        # A near stop allows a rest day but carries a preference penalty, so without the
        # rest-day rule the solver prefers the far stops.
        **{sid: {"visit_duration_minutes": 45, "preference_penalty_minutes": 100} for sid in NEAR},
    }
    nodes = ("start", "end", "hotel", *stops)

    def minutes(u, v):
        return 40 if u in FAR or v in FAR else 1

    cells = {
        (u, v): RouteMatrixCell(
            u,
            v,
            distance_m=100,
            duration_s=60 * minutes(u, v),
            road_validated=True,
            provider="synthetic_unit_fixture",
            context_snapshot_id="ctx",
            geometry=((36.0, -120.0), (36.01, -120.01)),
        )
        for u in nodes
        for v in nodes
        if u != v
    }
    return stops, RouteMatrix("rest_matrix", "ctx", nodes, cells)


def _three_days(**overrides):
    stops, matrix = _fixture()
    params = dict(
        stops={sid: stops[sid] for sid in ("req0", "req1")},
        hotels={"hotel"},
        required={"req0", "req1"},
        start="start",
        end="end",
        days=3,
        max_stops_per_day=1,
        rest_days_required=1,
        visit_days={"req0": 1},
        closed_days={"req1": {2}},
    )
    return solve_trip(matrix=matrix, **(params | overrides)), matrix


@pytest.mark.parametrize("compact", [True, False])
def test_no_filler_or_self_route_needed_on_a_rest_day(compact):
    result, matrix = _three_days(map_replan=compact)
    assert result["solver_backend"] == ("daily_path_dp" if compact else "scipy_highs_milp")
    assert result["days"] == [
        {"day": 1, "start_anchor_id": "start", "end_anchor_id": "hotel", "stop_ids": ["req0"]},
        {"day": 2, "start_anchor_id": "hotel", "end_anchor_id": "hotel", "stop_ids": []},
        {"day": 3, "start_anchor_id": "hotel", "end_anchor_id": "end", "stop_ids": ["req1"]},
    ]
    assert ("hotel", "hotel") not in matrix.cells
    assert result["objective_value"] == result["best_bound"] == 4
    assert planned_rest_days(result["days"], matrix, {"req0", "req1"}, "relaxed") == (2,)
    replay, _ = _three_days(fixed_days=result["days"])
    assert replay["days"] == result["days"]


@pytest.mark.parametrize("compact", [True, False])
@pytest.mark.parametrize(
    "conflict",
    [
        dict(rest_days_required=0),
        dict(visit_days={"req1": 2}, closed_days={}),
        dict(closed_days={"req1": {3}}),
        dict(locked_nights={1: "hotel", 2: "end"}, hotels={"hotel", "end"}, visit_days={"req0": 1, "req1": 3}),
    ],
)
def test_staying_cannot_bypass_a_required_day_closure_or_hotel_change(compact, conflict):
    with pytest.raises(WorkspaceError, match="trip_planning_constraints_infeasible"):
        _three_days(map_replan=compact, **conflict)


@pytest.mark.parametrize("compact", [True, False])
@pytest.mark.parametrize("day", [2, 3])
def test_pinned_stay_sets_the_rest_quota_and_exact_day_even_at_balanced_pace(compact, day):
    stops, _ = _fixture()
    required = {"req0", "req1", "req2"}
    kwargs = dict(
        stops={p: stops[p] for p in required},
        required=required,
        days=4,
        map_replan=compact,
        rest_days_required=0,
        closed_days={},
        stay_days=[day],
    )
    solution, _ = _three_days(**kwargs)
    assert [row["day"] for row in solution["days"] if not row["stop_ids"]] == [day]
    assert solution["objective_value"] == 6
    with pytest.raises(WorkspaceError, match="stay_hotel_conflict"):
        _three_days(**kwargs, hotels={"hotel", "end"}, locked_nights={day - 1: "hotel", day: "end"})
    with pytest.raises(WorkspaceError, match="constraints_infeasible"):
        _three_days(**kwargs, visit_days={"req0": day})
    with pytest.raises(WorkspaceError, match="constraints_infeasible"):
        _three_days(**{**kwargs, "stay_days": [5 - day]}, fixed_days=solution["days"])


def test_a_requested_stay_cannot_be_replaced_by_a_preferred_short_outing():
    stops, _ = _fixture()
    choices = {k: stops[k] for k in ("req0", "req1", "near0")}
    choices["near0"]["preference_penalty_minutes"] = -55
    flexible, _ = _three_days(stops=choices)
    pinned, _ = _three_days(stops=choices, stay_days=[2])
    assert flexible["days"][1]["stop_ids"] == ["near0"]
    assert pinned["days"][1]["stop_ids"] == []


@pytest.mark.parametrize("compact", [True, False])
@pytest.mark.parametrize("reservation", [(), (2,)])
def test_a_stay_prices_the_second_night_without_adding_driving(compact, reservation):
    parent = {
        "ordered_days": [{"day": d, "stop_ids": []} for d in range(1, 4)],
        "lodging_assignments": {"1": "hotel", "2": "other"},
    }
    solution, _ = _three_days(map_replan=compact, parent_plan=parent, max_drive=2, stay_days=reservation)
    assert solution["days"][1]["stop_ids"] == []
    assert solution["preservation_penalty_minutes"] == 45
    assert solution["objective_value"] == pytest.approx(4 + 45)


def test_exact_replan_prices_dates_per_subset_instead_of_per_hotel_path(monkeypatch):
    from itinerary_system.product_app.trip_solver import _Preservation

    # Every active day has unit road minutes. Keeping this feasible baseline
    # attains the lower bound of six visits plus four nonempty days.
    rows = [["req1", "req0"], [], ["req2"], ["req3", "req4"], ["req5"]]
    parent = {
        "ordered_days": [{"day": d, "stop_ids": ids} for d, ids in enumerate(rows, 1)],
        "lodging_assignments": {"1": "hotel", "2": "hotel", "3": "near0", "4": "near1"},
    }
    stops, matrix = _fixture()
    wanted = set().union(*rows)
    price = _Preservation.moves
    calls = []

    def count(self, day, sequence):
        calls.append((day, frozenset(sequence)))
        return price(self, day, sequence)

    monkeypatch.setattr(_Preservation, "moves", count)
    result = solve_trip(
        stops={point: stops[point] for point in wanted},
        hotels={"hotel", "near0", "near1"},
        required=wanted,
        matrix=matrix,
        start="start",
        end="end",
        days=len(rows),
        max_stops_per_day=3,
        rest_days_required=1,
        visit_days={"req5": 5},
        closed_days={"req2": {2}},
        parent_plan=parent,
        map_replan=True,
    )
    assert result["solver_backend"] == "daily_path_dp"
    assert result["objective_value"] == result["best_bound"] == 10
    assert result["preservation_penalty_minutes"] == 0
    assert [row["stop_ids"] for row in result["days"]] == rows
    # Each chosen day may be priced again when checking the final solution.
    assert len(calls) <= len(set(calls)) + len(rows)


def test_stays_match_enumeration_with_two_hotels_day_pins_and_directed_roads():
    stops, matrix = _fixture()
    ids = ("req0", "req1", "req2")
    hotels = ("hotel", "near0")
    for seed in range(4):
        times = {
            (u, v): (i * 31 + j * 17 + seed * (i + 7) * j) % 29 + 1
            for i, u in enumerate(("start", *ids, *hotels))
            for j, v in enumerate((*ids, *hotels, "end"))
            if u != v
        }
        priced = replace(
            matrix, cells={pair: replace(matrix.cells[pair], duration_s=mins * 60) for pair, mins in times.items()}
        )
        oracle = []
        for nights in product(hotels, repeat=3):
            if nights[1] != "hotel":
                continue
            for order in permutations((*ids, None)):
                rest = order.index(None)
                if rest not in (1, 2) or nights[rest - 1] != nights[rest] or order[3] != "req2" or order[1] == "req0":
                    continue
                oracle.append(
                    sum(
                        times[u, p] + times[p, v]
                        for p, (u, v) in zip(order, pairwise(("start", *nights, "end")), strict=True)
                        if p
                    )
                )
        for compact in (True, False):
            result = solve_trip(
                stops={p: stops[p] for p in ids},
                hotels=set(hotels),
                required=set(ids),
                matrix=priced,
                start="start",
                end="end",
                days=4,
                max_stops_per_day=1,
                locked_nights={2: "hotel"},
                rest_days_required=1,
                map_replan=compact,
                visit_days={"req2": 4},
                closed_days={"req0": {2}},
            )
            assert result["objective_value"] == pytest.approx(min(oracle))
            assert result["best_bound"] == pytest.approx(min(oracle))


@pytest.mark.parametrize("compact", [True, False])
def test_pinned_stays_do_not_let_the_same_optional_outing_fill_two_dates(compact):
    stops, _ = _fixture()
    choices = {k: stops[k] for k in ("req0", "near0", "near1")}
    choices["near0"]["preference_penalty_minutes"] = 0
    choices["near1"]["day_preference_penalty_minutes"] = {"5": 11}
    options = dict(
        days=5,
        required={"req0"},
        stops=choices,
        stay_days=[2, 4],
        map_replan=compact,
    )
    result, _ = _three_days(**options, closed_days={"near1": {3}})
    assert result["solver_backend"] == ("daily_path_dp" if compact else "scipy_highs_milp")
    assert [row["stop_ids"] for row in result["days"]] == [["req0"], [], ["near0"], [], ["near1"]]
    assert result["objective_value"] == result["best_bound"] == 6 + 15 + 15 + 11
    with pytest.raises(WorkspaceError, match="constraints_infeasible"):
        _three_days(**options, closed_days={"near1": {3, 5}})


@pytest.mark.parametrize("compact", [True, False])
def test_optional_visit_prices_are_compared_across_the_whole_stay_plan(compact):
    stops, _ = _fixture()
    choices = {k: stops[k] for k in ("req0", "req1", "near0", "near1")}
    # near0 wins both dates in isolation. It is worth saving for the last day.
    choices["near0"]["day_preference_penalty_minutes"] = {"1": -55, "3": -34}
    choices["near1"]["day_preference_penalty_minutes"] = {"1": -39}
    result, _ = _three_days(stops=choices, max_stops_per_day=2, stay_days=[2], map_replan=compact)
    assert result["solver_backend"] == ("daily_path_dp" if compact else "scipy_highs_milp")
    assert [set(row["stop_ids"]) for row in result["days"]] == [{"req0", "near1"}, set(), {"req1", "near0"}]
    assert result["objective_value"] == result["best_bound"] == 6 + 15 - 39 + 15 - 34


def test_priced_optional_visit_can_be_the_only_way_to_fit_a_directed_road_budget():
    stops, matrix = _fixture()
    # The direct road exceeds the budget. Driving via a third stop is faster.
    cells = dict(matrix.cells)
    pair = "start", "req0"
    cells[pair] = replace(cells[pair], duration_s=30 * 60)
    choices = {k: stops[k] for k in ("req0", "req1", "near0")}
    choices["near0"]["preference_penalty_minutes"] = 0
    result = solve_trip(
        stops=choices,
        hotels={"hotel"},
        matrix=replace(matrix, cells=cells),
        required={"req0", "req1"},
        start="start",
        end="end",
        days=3,
        max_drive=3,
        visit_days={"req0": 1, "req1": 3},
        stay_days=[2],
        map_replan=True,
    )
    assert result["days"][0]["stop_ids"] == ["near0", "req0"]
    assert result["objective_value"] == result["best_bound"] == 5 + 15


def _plan(rest_days_required, max_drive, rest_day_max_drive):
    stops, matrix = _fixture()
    result = solve_trip(
        stops=stops,
        hotels={"hotel"},
        matrix=matrix,
        required=set(REQUIRED),
        start="start",
        end="end",
        days=14,
        max_drive=max_drive,
        max_stops_per_day=1,
        time_limit=20,
        rest_days_required=rest_days_required,
        rest_day_max_drive=rest_day_max_drive,
    )
    return result, matrix


def test_a_fourteen_day_relaxed_plan_has_three_rest_days():
    parameters = IndividualizedTripParameters(total_days=14, pace="relaxed")
    cap, needed, rest_limit = pace_limits(parameters)
    assert (cap, needed, rest_limit) == (210, 3, 60)
    result, matrix = _plan(needed, cap, rest_limit)
    found = planned_rest_days(result["days"], matrix, REQUIRED, "relaxed")
    assert len(found) == 3
    for day in result["days"]:
        if day["day"] in found:
            assert day["start_anchor_id"] == day["end_anchor_id"] == "hotel"
            assert day["stop_ids"] == []
            assert not REQUIRED & set(day["stop_ids"])
    assert "Rest days: " in rest_day_notice(parameters, found)
    assert "3 required for a 14-day relaxed trip" in rest_day_notice(parameters, found)


def test_without_the_rest_day_rule_the_same_trip_has_no_rest_day():
    _, _, rest_limit = pace_limits(IndividualizedTripParameters(total_days=14, pace="relaxed"))
    cap = pace_limits(IndividualizedTripParameters(total_days=14, pace="relaxed"))[0]
    result, matrix = _plan(0, cap, rest_limit)
    assert planned_rest_days(result["days"], matrix, REQUIRED, "relaxed") == ()


def test_the_pace_sets_the_driving_cap_unless_the_traveller_states_a_lower_one():
    def cap(pace, stated=720):
        return pace_limits(IndividualizedTripParameters(total_days=7, pace=pace, max_daily_drive_minutes=stated))[0]

    assert [cap("relaxed"), cap("balanced"), cap("active")] == [210, 300, 420]
    assert cap("active", stated=180) == 180
    assert [pace_limits(IndividualizedTripParameters(total_days=n, pace="balanced"))[1] for n in (5, 6, 7, 14)] == [
        0,
        1,
        1,
        2,
    ]


def test_copilot_facts_and_answers_name_the_rest_days():
    days = [
        {"day": 1, "drive_minutes": 30, "lodging": "Monterey", "stops": [{"stop_id": "a"}]},
        {"day": 2, "drive_minutes": 20, "lodging": "Monterey", "stops": [{"stop_id": "b"}]},
        {"day": 3, "drive_minutes": 200, "lodging": "Cambria", "stops": []},
        {"day": 4, "drive_minutes": 61, "lodging": "Cambria", "stops": []},
    ]
    assert _rest_day_numbers(days) == [2]
    assert "same overnight base" in REST_DAY_RULE
    assert PROMPT_VERSION == "copilot-prompt-v17"
    assert "one rest day per 4 (relaxed), 6 (balanced), 7 (active) trip days" in DEVELOPER_INSTRUCTIONS
    assert "210 (relaxed), 300 (balanced), 420 (active)" in DEVELOPER_INSTRUCTIONS


def test_copilot_rest_days_skip_days_with_a_fixed_stop():
    # The planner's rule: a rest day holds no required, locked or booked stop.
    days = [
        {"day": 1, "drive_minutes": 30, "lodging": "Monterey", "stops": [{"stop_id": "a"}]},
        {"day": 2, "drive_minutes": 20, "lodging": "Monterey", "stops": [{"stop_id": "aquarium"}]},
    ]
    assert _rest_day_numbers(days) == [2]
    assert _rest_day_numbers(days, {"aquarium"}) == []


def test_copilot_facts_read_fixed_stops_from_the_planner_and_the_map():
    from types import SimpleNamespace

    from itinerary_system.product_app.copilot_answers import build_trip_facts

    def stop(day, stop_id, strength=""):
        return {"properties": {"day": day, "stop_order": 1, "stop_id": stop_id, "ownership_strength": strength}}

    def leg(day, minutes):
        return {"properties": {"day": day, "duration_s": minutes * 60, "distance_m": 1000}}

    def facts(strength, fixed=()):
        view = {
            "geography": {
                "plans": [
                    {
                        "plan_id": "p",
                        "stops": {"features": [stop(1, "a"), stop(2, "b", strength), stop(3, "c")]},
                        "validated_legs": {"features": [leg(1, 30), leg(2, 20), leg(3, 25)]},
                    }
                ]
            },
            "timeline": [
                {"day": 1, "lodging": "monterey"},
                {"day": 2, "lodging": "monterey"},
                {"day": 3, "lodging": "monterey"},
            ],
        }
        context = SimpleNamespace(
            allowed_days=[1, 2, 3],
            known_places=[],
            capabilities={},
            accepted_plan_id="p",
            selected_day=None,
            selected_stop_id=None,
            draft_operations=(),
        )
        return build_trip_facts(view, context, fixed_stop_ids=fixed)["trip"]["rest_days"]

    assert facts("") == [2, 3]
    assert facts("locked") == [3]  # a locked stop on the map
    assert facts("booked") == [3]
    assert facts("", fixed={"c"}) == [2]  # a stop the planner requires


def test_copilot_rest_days_read_the_accepted_plans_own_nights():
    # The view's timeline comes from the run's baseline plan: three days, a new hotel each
    # night. The accepted plan has four days and sleeps in Monterey from night 2 on.
    from types import SimpleNamespace

    from itinerary_system.product_app.copilot_answers import build_trip_facts

    def stop(day, stop_id):
        return {"properties": {"day": day, "stop_order": 1, "stop_id": stop_id}}

    def leg(day, minutes):
        return {"properties": {"day": day, "duration_s": minutes * 60, "distance_m": 1000}}

    view = {
        "geography": {
            "plans": [
                {
                    "plan_id": "p",
                    "stops": {"features": [stop(1, "a"), stop(2, "b"), stop(3, "c"), stop(4, "d")]},
                    "validated_legs": {"features": [leg(1, 30), leg(2, 20), leg(3, 25), leg(4, 15)]},
                }
            ]
        },
        "timeline": [
            {"day": 1, "lodging": "san_francisco"},
            {"day": 2, "lodging": "monterey"},
            {"day": 3, "lodging": "santa_barbara"},
        ],
    }
    context = SimpleNamespace(
        allowed_days=[1, 2, 3, 4],
        known_places=[],
        capabilities={},
        accepted_plan_id="p",
        selected_day=None,
        selected_stop_id=None,
        draft_operations=(),
    )
    nights = {1: "san_francisco", 2: "monterey", 3: "monterey", 4: "monterey"}
    assert build_trip_facts(view, context)["trip"]["rest_days"] == []
    facts = build_trip_facts(view, context, lodging_by_day=nights)
    assert facts["trip"]["rest_days"] == [3, 4]
    assert facts["trip"]["nights"] == 3
    assert [day["lodging"] for day in facts["days"]] == ["San Francisco", "Monterey", "Monterey", None]
    moved = build_trip_facts(view, context, lodging_by_day={**nights, 4: "santa_barbara"})
    assert moved["trip"]["rest_days"] == [3]
    assert moved["trip"]["nights"] == 3
    assert moved["budget_estimate_usd"]["lodging"] == facts["budget_estimate_usd"]["lodging"]


@pytest.mark.parametrize(
    ("seconds", "rest"),
    [(3600, [2]), (3601, []), (3624, [])],
    ids=["60 min", "one second over", "60.4 min shown as 60"],
)
def test_copilot_rest_days_use_the_exact_drive_and_only_round_it_for_display(seconds, rest):
    # Day 2 keeps the same hotel and has no fixed stop. The planner's rule allows at most 60
    # minutes of driving, read from the recorded seconds. The chat used the rounded minutes,
    # so a 60.4-minute day was reported to the model as a rest day.
    from types import SimpleNamespace

    from itinerary_system.daily_limits import rest_days
    from itinerary_system.product_app.copilot_answers import build_trip_facts

    def stop(day, stop_id):
        return {"properties": {"day": day, "stop_order": 1, "stop_id": stop_id}}

    view = {
        "geography": {
            "plans": [
                {
                    "plan_id": "p",
                    "stops": {"features": [stop(1, "a"), stop(2, "b")]},
                    "validated_legs": {
                        "features": [
                            {"properties": {"day": 1, "duration_s": 1800, "distance_m": 1000}},
                            {"properties": {"day": 2, "duration_s": seconds, "distance_m": 1000}},
                        ]
                    },
                }
            ]
        },
        "timeline": [{"day": 1, "lodging": "monterey"}, {"day": 2, "lodging": "monterey"}],
    }
    context = SimpleNamespace(
        allowed_days=[1, 2],
        known_places=[],
        capabilities={},
        accepted_plan_id="p",
        selected_day=None,
        selected_stop_id=None,
        draft_operations=(),
    )
    facts = build_trip_facts(view, context)
    assert facts["days"][1]["drive_minutes"] == 60  # The display value is the same in all three cases.
    assert facts["trip"]["rest_days"] == rest
    planner = rest_days({1: (30.0, ("a",)), 2: (seconds / 60, ("b",))}, {1: "monterey", 2: "monterey"}, (), None)
    assert list(planner) == rest
