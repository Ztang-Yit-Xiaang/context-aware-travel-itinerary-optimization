"""The API's day bounds follow the session's accepted plan, not the registered bundle.

An accepted plan can have more days than the registered seven-day bundle. The map
snap preview and staged draft operations must accept a day of that plan.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from itinerary_system.product_app.api import create_product_app
from itinerary_system.product_app.service import ProductService

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / "configs" / "product_app_registry.json"


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Stand in for an accepted ten-day plan; the registered bundle keeps seven days.
    monkeypatch.setattr(ProductService, "accepted_day_count", lambda self, session: 10)
    app = create_product_app(
        repository_root=ROOT,
        registry_path=REGISTRY,
        state_root=tmp_path / "state",
        additional_allowed_authorities=("testserver",),
    )
    with TestClient(app) as test_client:
        yield test_client


def _session(client):
    created = client.post("/api/sessions", json={}).json()
    assert created["workspace"]["trip"]["day_count"] == 10
    return created["session"], {"X-Session-Token": created["mutation_token"]}


def _stage_move(client, session, headers, day):
    return client.post(
        f"/api/sessions/{session['session_id']}/draft/operations",
        headers=headers,
        json={
            "expected_revision": session["revision"],
            "operations": [
                {
                    "type": "move_day",
                    "target": "griffith_observatory",
                    "parameters": {"day": day},
                    "source": "typed_stop_editor",
                    "evidence_refs": [],
                }
            ],
        },
    )


def _snap_preview(client, session, headers, day):
    return client.post(
        f"/api/sessions/{session['session_id']}/map/snap-preview",
        headers=headers,
        json={
            "expected_revision": session["revision"],
            "longitude": -118.2437,
            "latitude": 34.0522,
            "operation_intent": "add_custom_waypoint",
            "selected_day": day,
            "travel_mode": "driving",
        },
    )


def test_a_draft_move_to_day_nine_of_an_accepted_ten_day_plan_is_staged(client):
    session, headers = _session(client)
    refused = _stage_move(client, session, headers, 11)
    assert refused.status_code == 422, refused.text
    staged = _stage_move(client, session, headers, 9)
    assert staged.status_code == 200, staged.text


def test_a_map_snap_on_day_nine_of_an_accepted_ten_day_plan_passes_the_day_check(client):
    session, headers = _session(client)
    day_nine = _snap_preview(client, session, headers, 9)
    # Day 9 has no road legs in this fixture, so a later step may refuse it;
    # the day bound itself must not.
    assert day_nine.json().get("detail") != "request_validation_failed", day_nine.text
    day_eleven = _snap_preview(client, session, headers, 11)
    assert day_eleven.status_code == 422
    assert day_eleven.json()["detail"] == "request_validation_failed"
