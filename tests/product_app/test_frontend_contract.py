from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from tests.product_app.client_source import client_source

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "src" / "itinerary_system" / "product_app" / "static"
APP_JS = STATIC / "js" / "app.js"
COPILOT_JS = STATIC / "js" / "copilot.js"
INDEX = STATIC / "index.html"
REGISTRY = ROOT / "configs" / "product_app_registry.json"


def test_trip_examples_preserve_stops_without_supplying_personal_preferences() -> None:
    from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
    from itinerary_system.product_app.copilot_answers import TasteEvidence
    from itinerary_system.product_app.travel_preferences import TravelProfile, dialogue_evidence
    from itinerary_system.product_app.trip_brief import plan_from_text

    source = client_source("controls")
    # Read the exact strings submitted by the example buttons, including newlines.
    examples = [json.JSONDecoder().raw_decode(part)[0] for part in source.split("=> example(")[1:]]
    assert len(examples) == 2
    for example in examples:
        proposal, event = asyncio.run(plan_from_text(DeterministicCopilotAdapter(), TravelProfile(), example))
        assert proposal.state == "proposal_ready" and event is None
        params = proposal.intents[0].parameters
        assert params["end_city"] == "Los Angeles"
        assert params["visit_days"] == {"golden_gate_bridge": 1, "hearst_castle": 2, "stearns_wharf": 3}
        assert params["visit_minutes"]["golden_gate_bridge"] == 60

    # A model can shorten the quote, omitting the one-trip qualifier.
    taste = TasteEvidence(
        topic="coast",
        source="stated",
        subject="coastal views",
        reaction="favor",
        quote="favor coastal views",
        sentiment="like",
    )
    story = next(text for text in examples if taste.quote in text)
    assert dialogue_evidence(SimpleNamespace(tastes=[taste]), story) is None


def test_frontend_checks_health_before_map_configuration_and_session_creation() -> None:
    source = client_source("session-startup")

    # Check the initial read in boot, not the later map retry's health request.
    deployment = (STATIC / "js" / "deployment-client.js").read_text(encoding="utf-8")
    loader = deployment.split("export async function loadTripHealth(", 1)[1].split("export function ", 1)[0]
    assert 'return api("/api/health")' in loader
    assert 'await api("/api/health", {signal: controller.signal})' in loader
    boot = source.index("async function boot()")
    health = source.index("const health = await loadTripHealth(api,", boot)
    core_gate = source.index("if (!health.core_ready)", boot)
    assert health < core_gate < source.index("restoreOrCreateSession()", boot)
    assert core_gate < source.index("refreshMapRuntime(health)", boot)
    map_config = source.index('api("/api/map/config")')
    session = source.index('api("/api/sessions"')
    assert health < core_gate < map_config < session
    assert "renderCoreRecovery(health)" in source
    assert "No session was created and all mutation controls remain unavailable." in source


def test_frontend_exposes_degraded_runtime_and_text_route_fallback() -> None:
    source = client_source("map-panel", "session-startup")
    markup = INDEX.read_text(encoding="utf-8")

    assert 'id="runtime-banner"' in markup
    assert 'role="status"' in markup
    assert "Limited local runtime" in source
    assert "The textual route remains available." in source
    assert 'class="textual-map-alternative"' in source
    assert "Text route description" in source
    assert 'state.mapConfig?.status !== "ready"' in source
    assert '#layers-button").disabled = !mapReady' in source


def test_frontend_provider_boundary_disables_copilot_without_silent_fallback() -> None:
    source = COPILOT_JS.read_text(encoding="utf-8")
    app_source = client_source("app")

    assert 'interaction().provider === "openai"' in source
    assert '"OpenAI Copilot" : "Deterministic demo"' in source
    assert "return interaction().enabled === true" in source
    assert (
        "control.disabled = requestActive || previewActionActive || !available() || Boolean(pendingConversationReset)"
        in source
    )
    assert "visible trip context, your message, and a bounded recent conversation window are sent to OpenAI" in source
    assert "requests stay on this computer" in source
    assert "copilot.update()" in app_source


def test_acceptance_controls_are_truthfully_gated_by_evaluated_eligibility() -> None:
    source = client_source("acceptance", "changes-panel", "trip-checks")

    assert 'id="accept-repair" ${canAccept ? "" : "disabled"}' in source
    assert '<button id="keep-original">Keep original</button>' in source
    assert "You can undo it without losing the previous plan" in source
    assert "function previewCanBeAccepted()" in source
    assert "/accept`" not in source
    assert "/keep-original`" not in source
    assert "Your current trip stays in place until you confirm" in source


def test_frontend_uses_workspace_context_v1_operation_name_and_no_mapbox_initialization() -> None:
    source = client_source("controls", "session-startup")

    assert 'addDraft("lock_stop"' in source
    assert "mark_locked" not in source
    assert "mapboxgl.Map" not in source
    assert "maplibregl.Map" not in source
    assert "addProtocol" not in source
    assert "/api/map/config" in source


def test_changed_product_text_is_strict_utf8_without_mojibake() -> None:
    forbidden = ("\ufffd", "\u9225", "\u923b", "\u9241", "\u8113", "\u9451")
    for path in (*APP_JS.parent.glob("*.js"), INDEX, REGISTRY):
        text = path.read_bytes().decode("utf-8", errors="strict")
        assert all(token not in text for token in forbidden), path


def test_slow_start_recovery_is_available_without_the_app_module() -> None:
    markup = INDEX.read_text(encoding="utf-8")
    # The same document (including an auth query or a nested Pages path)
    # must be reachable with no running script or inline event handler.
    initial = markup.split('id="loading-screen"', 1)[1].split("direct-file-help", 1)[0]
    assert '<a href="">Reload planner</a>' in initial
    assert "onclick=" not in initial


def test_direct_file_opening_explains_the_supported_launcher() -> None:
    markup = INDEX.read_text(encoding="utf-8")
    stylesheet = (STATIC / "css" / "app.css").read_text(encoding="utf-8")

    assert "This HTML file is not the application launcher." in markup
    assert "OPEN_ITINERARY_COPILOT.cmd" in markup
    assert 'href="http://127.0.0.1:8127/app"' in markup
    assert ".direct-file-help { display: none; }" in stylesheet
