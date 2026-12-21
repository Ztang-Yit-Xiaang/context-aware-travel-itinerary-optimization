"""Chat "undo that" and the plain-words change summary on the Trip changes panel.

Found by the 2026-11-29 web-user test: "undo that" in chat did nothing, and the
panel said "Replaced Yosemite National Park with ." for a removal and "The
artifact records no stop replacement." for a move.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from itinerary_system.product_dashboard_view_models import _change_summary_text

ROOT = Path(__file__).resolve().parents[2]
PARENT = {
    "selected_stops": [
        {"poi_id": "yosemite_national_park", "attraction_name": "Yosemite National Park"},
        {"poi_id": "stearns_wharf", "attraction_name": "Stearns Wharf"},
        {"poi_id": "bixby_creek_bridge_viewpoint", "attraction_name": "Bixby Creek Bridge Viewpoint"},
    ]
}
CHILD = {
    "selected_stops": [{"poi_id": "pfeiffer_big_sur_state_park", "attraction_name": "Pfeiffer Big Sur State Park"}]
}


def test_a_removal_is_not_called_a_replacement() -> None:
    diff = {"deleted_stops": [{"stop_id": "yosemite_national_park", "day": 3}]}
    assert _change_summary_text(diff, PARENT, CHILD) == "Removed Yosemite National Park."


def test_a_move_and_a_replacement_are_both_named_by_place_name() -> None:
    diff = {
        "added_stops": [{"stop_id": "pfeiffer_big_sur_state_park", "day": 5}],
        "deleted_stops": [{"stop_id": "bixby_creek_bridge_viewpoint", "day": 5}],
        "day_moves": [{"stop_id": "stearns_wharf", "from_day": 6, "to_day": 7}],
        "reorder_changes": [{"stop_id": "griffith_observatory", "day": 7}],
    }
    assert _change_summary_text(diff, PARENT, CHILD) == (
        "Replaced Bixby Creek Bridge Viewpoint with Pfeiffer Big Sur State Park. "
        "Moved Stearns Wharf from Day 6 to Day 7."
    )


def test_reorder_duration_and_route_only_changes() -> None:
    assert _change_summary_text({"reorder_changes": [{"stop_id": "a", "day": 4}]}, PARENT, None) == (
        "Changed the order of the stops on Day 4."
    )
    duration = {"duration_changes": [{"stop_id": "yosemite_national_park", "day": 3, "to_minutes": 90.0}]}
    assert _change_summary_text(duration, PARENT, None) == "Set the visit at Yosemite National Park to 90 min."
    road = {"road_changes": [{"day": 2, "from_route_id": "a", "to_route_id": "b"}]}
    assert _change_summary_text(road, PARENT, None) == "No stop changed. Only the driving route or the hotel changed."
    assert _change_summary_text({}, PARENT, None) == "No stop changed."


def test_time_window_confirmation_names_both_times_and_an_open_end() -> None:
    window = {"earliest_arrival": "18:00", "latest_departure": "20:30"}
    change = {
        "stop_id": "stearns_wharf",
        "from_constraint": window,
        "to_constraint": {**window, "earliest_arrival": "18:30"},
    }
    diff = {"time_window_changes": [change]}
    assert (
        _change_summary_text(diff, PARENT, None)
        == "Changed the visit at Stearns Wharf from 18:00–20:30 to 18:30–20:30."
    )
    change.update(from_constraint=None, to_constraint={"latest_departure": "20:00"})
    assert "from no fixed time to departure by 20:00." in _change_summary_text(diff, PARENT, None)


def test_undo_requests_and_undo_targets() -> None:
    result = subprocess.run(
        ["node", "--test", str(Path(__file__).with_name("copilot_undo_request.test.mjs"))],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_an_insertion_is_separate_from_the_weather_repair_on_another_day():
    child = {"selected_stops": [*CHILD["selected_stops"], {"poi_id": "castle", "attraction_name": "Hearst Castle"}]}
    diff = {
        "added_stops": [{"stop_id": "castle", "day": 6}, {"stop_id": "pfeiffer_big_sur_state_park", "day": 5}],
        "deleted_stops": [{"stop_id": "bixby_creek_bridge_viewpoint", "day": 5}],
    }
    assert _change_summary_text(diff, PARENT, child) == (
        "Replaced Bixby Creek Bridge Viewpoint with Pfeiffer Big Sur State Park. Added Hearst Castle on Day 6."
    )
