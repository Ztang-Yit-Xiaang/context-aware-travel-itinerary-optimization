from __future__ import annotations

from pathlib import Path

from tests.product_app.client_source import client_source

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "src" / "itinerary_system" / "product_app" / "static"
MAP = STATIC / "js" / "map.js"
CSS = STATIC / "css" / "app.css"
INDEX = STATIC / "index.html"


def test_workspace_consumes_geography_v2_and_exposes_route_gaps() -> None:
    source = client_source("directions", "map-panel", "plan-view")

    assert 'geography?.schema_version === "product-geography-v2"' in source
    assert '["ready", "ready_with_gaps"].includes(geography.status)' in source
    assert "plan?.validated_legs?.features" in source
    assert "plan?.gaps?.features" in source
    assert "Unvalidated route gap:" in source
    assert "No required route gaps are hidden." in source
    assert 'role="alert"' in source


def test_map_lifecycle_is_delegated_to_the_instance_owned_v2_controller() -> None:
    source = MAP.read_text(encoding="utf-8")

    assert 'from "./map-controller-v2.js?v=20260817-e2e3"' in source
    assert "createGeographicMapController" in source
    assert "activeController?.dispose()" in source
    assert "activePlanId: planId" in source
    assert "selectedRouteLegId" in source
    assert "interactionMode" in source
    assert "exploratoryPin" in source
    assert "maplibregl" not in source
    assert "new window.maplibregl.Map" not in source


def test_select_and_edit_modes_have_keyboard_equivalent_controls() -> None:
    source = client_source("map-panel", "map-pins")
    markup = INDEX.read_text(encoding="utf-8")

    assert 'role="toolbar" aria-label="Map actions"' in markup
    assert 'id="map-select-button" type="button" aria-pressed="true"' in markup
    assert 'class="map-mode-switch"' not in source
    assert 'class="accessible-stop-list"' in source
    assert 'class="accessible-route-list"' in source
    assert "data-geo-route-leg=" in source
    assert "function selectMapStop(selection)" in source
    assert "function selectRouteLeg(selection)" in source
    assert 'id="map-edit-button" type="button" aria-pressed="false"' in markup


def test_empty_map_click_is_exploratory_and_never_appends_a_draft() -> None:
    source = client_source("edit-controls", "map-inspector", "map-pins")
    create_pin = source[source.index("function createExploratoryPin") :]
    create_pin = create_pin[: create_pin.index("function cancelExploratoryPin")]

    assert 'validation_status: "raw_coordinate_only"' in create_pin
    assert 'intent: "possible_stop"' in create_pin
    assert "void requestExploratorySnapPreview()" in create_pin
    assert "confirmMapWaypoint(" not in create_pin
    assert 'selectionKind = "exploratory"' in create_pin
    assert "addDraft(" not in create_pin
    assert "append" not in create_pin.lower()
    assert "Checking road access" in source
    assert "Check the road connection before adding this point." in source
    assert 'id="confirm-map-waypoint-form"' in source
    assert "roadCheckedPreviewCanConfirm(preview)" in source


def test_snap_preview_is_server_owned_non_persistent_and_confirmation_bounded() -> None:
    source = client_source("map-pins")
    snap = source[source.index("async function requestExploratorySnapPreview") :]
    # Check the actual read-only road lookup. The independent submit handlers
    # below it can stage edits only after the traveler submits the form.
    snap = snap[: snap.index("async function confirmMapWaypoint")]

    assert "/map/snap-preview`" in snap
    assert "expected_revision: revision" in snap
    assert "longitude: pin.longitude" in snap
    assert "latitude: pin.latitude" in snap
    assert 'selected_route_segment_id: intent === "explore_only" ? null : pin.targetWaypointId' in snap
    assert "pin.insertion?.route_leg_id || null" in snap
    assert ": state.session.selected_segment_id" in snap
    assert 'travel_mode: "driving"' in snap
    assert 'preview?.schema_version !== "map-snap-preview-v1"' in snap
    assert "preview.persisted !== false" in snap
    assert "if (!isCurrent()) return;" in snap
    assert "addDraft(" not in snap
    assert "previewMapPlan(" not in snap
    assert "confirmMapWaypoint(" not in snap
    assert "planMapVisit(" not in snap
    assert "/confirm" not in snap


def test_full_trip_pin_requires_an_explicit_checked_visit():
    source = client_source("map-panel", "map-visits")
    start = source.index("async function planMapVisit(")
    handler = source[start : source.index("async function previewMapPlan(", start)]
    before_submit = handler[: handler.index("await previewMapPlan(")]
    assert "!roadCheckedPreviewCanConfirm(preview)" in before_submit
    assert "pin.replaceId" in before_submit
    assert "preview.confirmation_required" in before_submit
    assert "preview.snap_distance_m > 50" in before_submit
    assert 'duration?.mode !== "exact"' in before_submit
    assert 'currentForm.addEventListener("submit"' in source
    assert "if (!pin.flexible || !tripHint) return confirmMapWaypoint(event);" in source


def test_context_inspector_never_claims_freehand_or_automatic_execution() -> None:
    source = client_source("map-inspector", "plan-view", "controls")

    assert "Editing this stop creates a draft for review." in source
    assert "it does not make the polyline freely draggable" in source
    assert "No road close enough" in source
    assert "Preview checks the whole trip, including weather." in source
    assert "Open typed stop edits" in source
    assert "Add supported route feedback" in source
    assert '"route_feedback",\n      { preference: "reduce_contextual_risk" },\n      "selected_route"' in source
    assert "Number.isFinite(preview.snapped_coordinate?.longitude)" in source
    assert "Number.isFinite(preview.snapped_coordinate?.latitude)" in source


def test_interaction_cards_keep_touch_size_and_mobile_bounds() -> None:
    css = CSS.read_text(encoding="utf-8")

    assert ".toolbar-button { min-width: 44px; min-height: 44px;" in css
    assert ".map-context-card" in css
    assert ".map-context-card button { min-height: 44px;" in css
    assert ".accessible-route-list button { width: 100%; min-height: 44px;" in css
    assert ".map-context-card { left: 12px; right: 12px;" in css
    assert ".route-gap-summary" in css
