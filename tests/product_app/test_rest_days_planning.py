"""The whole-trip planner and the Copilot honour the pace's rest days and driving cap."""

from __future__ import annotations

import pytest

from itinerary_system.product_app.copilot_answers import REST_DAY_RULE, _rest_day_numbers
from itinerary_system.product_app.copilot_prompt import DEVELOPER_INSTRUCTIONS, PROMPT_VERSION
from itinerary_system.product_app.trip_planning import IndividualizedTripParameters
from itinerary_system.product_app.trip_replanner import pace_limits, planned_rest_days, rest_day_notice
from itinerary_system.product_app.trip_solver import solve_trip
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
    assert PROMPT_VERSION == "copilot-prompt-v14"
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
