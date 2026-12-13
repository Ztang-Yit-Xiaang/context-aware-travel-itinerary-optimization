"""Regressions for the 2026-12-06 project audit: inputs that crashed a request with HTTP 500.

On the hosted backend any HTTP 500 poisons the Postgres state store until a restart, so each
of these inputs could take the public service down. Each must now fail as a handled 4xx.
"""

from __future__ import annotations

import http.client
import re
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent))

from test_evaluated_stop_duration import _client  # noqa: E402

from itinerary_system.product_app import official_travel  # noqa: E402
from itinerary_system.product_app.official_travel import _from_marker, read_official_sources  # noqa: E402
from itinerary_system.product_app.security import validate_envelope  # noqa: E402
from itinerary_system.product_app.service_places import PlacesServiceMixin  # noqa: E402
from itinerary_system.product_app.trip_replanner import _usable_discovery_snap  # noqa: E402
from itinerary_system.product_app.workspace import WorkspaceError  # noqa: E402


@pytest.mark.parametrize("row", [None, ["type", "target", "parameters"], "lock_stop", 3])
def test_non_object_batch_row_is_a_validation_error(row) -> None:
    with pytest.raises(HTTPException) as caught:
        validate_envelope(row, allowed=frozenset({"type", "target", "parameters"}), required=frozenset({"type"}))
    assert caught.value.status_code == 422


def test_null_batch_row_is_rejected_over_http_not_a_500(tmp_path: Path) -> None:
    with _client(tmp_path / "null_row") as client:
        created = client.post("/api/sessions", json={}).json()
        response = client.post(
            f"/api/sessions/{created['session']['session_id']}/draft/operations",
            headers={"X-Session-Token": created["mutation_token"]},
            json={"expected_revision": 0, "operations": [None]},
        )
    assert response.status_code == 422
    assert response.json()["detail"] == "request_validation_failed"


def _snap(state: str, distance: float | None, confirmation: bool = False):
    return SimpleNamespace(validation_state=state, snap_distance_m=distance, confirmation_required=confirmation)


def test_unsnappable_discovery_place_is_skipped_not_a_type_error() -> None:
    # ORS returns no distance for a place more than its radius from any road.
    assert _usable_discovery_snap(_snap("rejected", None)) is False
    assert _usable_discovery_snap(_snap("normal", None)) is False
    assert _usable_discovery_snap(_snap("normal", 120.0)) is False
    assert _usable_discovery_snap(_snap("warning", 40.0, confirmation=True)) is False
    assert _usable_discovery_snap(_snap("normal", 12.5)) is True


def _no_compiler_service():
    workspace = SimpleNamespace(expect_revision=lambda session, revision: None)
    return SimpleNamespace(
        workspace=workspace,
        load=lambda run_id: (SimpleNamespace(route_matrix={}), {}),
        workspace_view_for_session=lambda session: {"trip": {"day_count": 3}},
        compiler_for_session=lambda session: None,
        _current_baseline=lambda run_id, trip_id: ({"accepted_plan_id": "plan_a"}, {"plan_id": "plan_a"}, None),
    )


def test_run_without_a_compiler_refuses_place_search_with_409() -> None:
    session = SimpleNamespace(run_id="e3ux_weather_repair_demo_v6", trip_id="trip", accepted_plan_id="plan_a")
    service = _no_compiler_service()
    with pytest.raises(WorkspaceError) as caught:
        PlacesServiceMixin.poi_candidates(
            service,
            session,
            expected_revision=0,
            day=1,
            route_leg_id="leg",
            replacement_target_id=None,
            role=None,
            maximum_detour_minutes=30.0,
            limit=5,
        )
    assert (caught.value.code, caught.value.status_code) == ("draft_preview_not_supported", 409)
    with pytest.raises(WorkspaceError) as caught:
        PlacesServiceMixin.interest_plan_context(service, session)
    assert (caught.value.code, caught.value.status_code) == ("draft_preview_not_supported", 409)


def test_changed_official_page_is_unrecognized_content_not_a_500() -> None:
    assert _from_marker("Intro. Current Restrictions: none", "Current Restrictions") == "Current Restrictions: none"
    assert _from_marker("Walk A. Walk A again", "Walk A", last=True) == "Walk A again"
    with pytest.raises(WorkspaceError) as caught:
        _from_marker("The page was redesigned and lost its heading.", "Current Restrictions")
    assert caught.value.code == "official_source_content_unrecognized"


def test_truncated_official_response_is_unavailable_not_a_500(monkeypatch) -> None:
    class Truncated:
        def open(self, request, timeout):
            raise http.client.IncompleteRead(b"partial")

    monkeypatch.setattr(official_travel.urllib.request, "build_opener", lambda *handlers: Truncated())
    with pytest.raises(WorkspaceError) as caught:
        read_official_sources(big_sur=True, hearst=False)
    assert caught.value.code == "official_source_unavailable"


STATIC = Path(__file__).resolve().parents[2] / "src" / "itinerary_system" / "product_app" / "static"


def test_every_copilot_button_names_its_icon_before_its_label() -> None:
    # A missing icon shifted the click handler into the label slot; drawing the answer then
    # threw inside the transcript refresh, shown as "could not be bound to the conversation".
    source = (STATIC / "js" / "copilot.js").read_text(encoding="utf-8")
    calls = [_call_arguments(source, match.end()) for match in re.finditer(r"\bbutton\(", source)]
    # Skip the helper's own signature and "button()" written in a comment.
    calls = [args for args in calls if args and args[0] != "icon"]
    assert len(calls) >= 10
    for args in calls:
        assert len(args) >= 3, args
        assert "=>" not in args[1] and not args[1].startswith(("guarded(", "function")), args


def _call_arguments(source: str, start: int) -> list[str]:
    """Split a call's top-level arguments, from just after its opening parenthesis."""
    args, depth, quote, current = [], 0, None, []
    for char in source[start:]:
        if quote:
            quote = None if char == quote else quote
        elif char in "\"'`":
            quote = char
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            if depth == 0:
                break
            depth -= 1
        elif char == "," and depth == 0:
            args.append("".join(current).strip())
            current = []
            continue
        current.append(char)
    args.append("".join(current).strip())
    return [arg for arg in args if arg]


def test_open_copilot_leaves_the_map_point_card_room_for_its_actions() -> None:
    css = (STATIC / "css" / "app.css").read_text(encoding="utf-8")
    idle = ".app-shell:has(#copilot-dock:not([hidden])) .map-stage:has(> .draft-bar.is-idle)"
    assert f"{idle} .map-legend {{ bottom: 14px; }}" in css
    assert (
        f"{idle} .map-context-card:not(.destination-details) {{ max-height: max(120px, calc(100% - 190px)); }}" in css
    )
    assert ".map-context-card.exploratory .map-context-actions { position: sticky; bottom: -14px;" in css


def _leg(leg_id: str, day: int, coordinates: list[list[float]]) -> dict:
    return {
        "type": "Feature",
        "properties": {"route_leg_id": leg_id, "day": day, "origin_id": f"{leg_id}_a", "destination_id": f"{leg_id}_b"},
        "geometry": {"type": "LineString", "coordinates": coordinates},
    }


def test_a_map_stop_without_a_picked_segment_uses_the_days_nearest_leg() -> None:
    legs = [
        _leg("coast", 5, [[-121.90, 36.30], [-121.89, 36.34], [-121.88, 36.40]]),
        _leg("inland", 5, [[-121.60, 36.30], [-121.60, 36.40]]),
        _leg("other_day", 4, [[-121.887, 36.338], [-121.886, 36.339]]),
    ]
    view = {"geography": {"plans": [{"plan_id": "accepted", "validated_legs": {"features": legs}}]}}
    stub = SimpleNamespace(workspace_view_for_session=lambda session: view)
    session = SimpleNamespace(accepted_plan_id="accepted")
    nearest = PlacesServiceMixin.nearest_validated_route_leg
    assert nearest(stub, session=session, selected_day=5, latitude=36.339, longitude=-121.887) == "coast"
    assert nearest(stub, session=session, selected_day=5, latitude=36.35, longitude=-121.61) == "inland"
    assert nearest(stub, session=session, selected_day=4, latitude=36.35, longitude=-121.61) == "other_day"
    assert nearest(stub, session=session, selected_day=3, latitude=36.35, longitude=-121.61) is None
