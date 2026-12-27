from __future__ import annotations

import json
import os
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from itinerary_system.product_app.api import create_product_app
from itinerary_system.product_app.candidate_discovery import _haversine_m
from itinerary_system.product_app.config import ProductRuntimeConfig
from itinerary_system.product_app.routing_runtime import RuntimeRoutingError
from itinerary_system.product_app.runtime import ProductRuntime

sys.path.insert(0, str(Path(__file__).parent))
from test_confirmed_waypoint_api import (  # noqa: E402
    FakeRouter,
    _confirm,
    _duration,
    ready_external_components,  # noqa: F401
)

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / "configs" / "product_app_registry.json"
NODE_TEST = Path(__file__).with_name("evaluated_map_stop_preview_contract.test.mjs")


class StraightLineRouter(FakeRouter):
    """A fake router whose leg length matches its straight-line geometry, as the page checks."""

    def route(self, request):  # type: ignore[no-untyped-def]
        result = super().route(request)
        (lat1, lon1), (lat2, lon2) = request.origin_point, request.destination_point
        distance = max(_haversine_m(lat1, lon1, lat2, lon2), 1.0)
        return replace(result, distance_m=distance, duration_s=distance / 15.0)


@pytest.fixture
def app_client(tmp_path: Path) -> tuple[TestClient, ProductRuntime]:
    config = ProductRuntimeConfig.from_environment(
        repository_root=ROOT,
        registry_path=REGISTRY,
        state_root=tmp_path / "state",
        additional_allowed_authorities=("testserver",),
    )
    # The compiler binds its router at startup. Use the same offline router for
    # the pin check and any additional road needed to join it to the full trip.
    runtime = ProductRuntime(config, routing=StraightLineRouter())  # type: ignore[arg-type]
    return TestClient(create_product_app(runtime=runtime)), runtime


def _session(client: TestClient) -> tuple[dict[str, Any], dict[str, str], dict[str, Any]]:
    payload = client.post("/api/sessions", json={}).json()
    return payload["session"], {"X-Session-Token": payload["mutation_token"]}, payload["workspace"]


def _add_map_stop(
    client: TestClient,
    runtime: ProductRuntime,
    session: dict[str, Any],
    headers: dict[str, str],
    *,
    leg_index: int = 0,
    name: str = "Coast viewpoint",
    replace_id: str | None = None,
    route_only: bool = False,
) -> dict[str, Any]:
    assert isinstance(runtime.routing, StraightLineRouter)
    calls_before_pin = runtime.routing.calls
    workspace = client.get(f"/api/sessions/{session['session_id']}", headers=headers).json()["workspace"]
    plan = next(row for row in workspace["geography"]["plans"] if row["plan_id"] == session["accepted_plan_id"])
    leg = plan["validated_legs"]["features"][leg_index]
    lon, lat = leg["geometry"]["coordinates"][len(leg["geometry"]["coordinates"]) // 2]
    preview = client.post(
        f"/api/sessions/{session['session_id']}/map/snap-preview",
        headers=headers,
        json={
            "expected_revision": session["revision"],
            "longitude": lon,
            "latitude": lat,
            "operation_intent": "add_route_waypoint" if route_only else "add_custom_waypoint",
            "selected_day": leg["properties"]["day"],
            "selected_route_segment_id": f"swap_visit__{replace_id}"
            if replace_id
            else leg["properties"]["route_leg_id"],
            "travel_mode": "driving",
        },
    )
    assert preview.status_code == 200, preview.text
    assert runtime.routing.calls == calls_before_pin + 2
    if route_only:
        confirmed = _confirm(client, session, headers, preview.json(), name=name, role="route_waypoint", duration=None)
    else:
        confirmed = _confirm(client, session, headers, preview.json(), name=name, duration=_duration(30))
    assert confirmed.status_code == 200, confirmed.text
    return confirmed.json()


def _preview(client: TestClient, session: dict[str, Any], headers: dict[str, str]):
    return client.post(
        f"/api/sessions/{session['session_id']}/preview",
        headers=headers,
        json={"expected_revision": session["revision"]},
    )


def test_a_map_stop_draft_is_evaluated_as_a_whole_trip(
    app_client: tuple[TestClient, ProductRuntime], tmp_path: Path
) -> None:
    client, runtime = app_client
    with client:
        session, headers, _ = _session(client)
        # A non-ASCII name: the page re-hashes the draft and must get the server's hash.
        confirmed = _add_map_stop(client, runtime, session, headers, name="Café du Pacífico")
        assert confirmed["feedback_tier"] == "evaluated"
        assert confirmed["evaluated_repair"] is True
        before = confirmed["session"]
        operation = confirmed["operation"]
        restored = client.get(f"/api/sessions/{session['session_id']}", headers=headers).json()
        impact = client.post(
            f"/api/sessions/{session['session_id']}/draft/impact-preview",
            headers=headers,
            json={"expected_revision": before["revision"]},
        )
        assert impact.status_code == 200, impact.text
        assert impact.json()["summary"]["can_run_evaluated_preview"] is True
        response = _preview(client, before, headers)
        assert response.status_code == 200, response.text
        payload = response.json()
        proposal = payload["proposal"]

    assert proposal["execution_mode"] == "typed_direct_edit_independent_evaluation"
    assert proposal["evidence"]["executed_method"] == "typed_map_stop_insertion_v1"
    assert [row["stop_id"] for row in proposal["plan_diff"]["added_stops"]] == [operation["target"]]
    assert proposal["route_validation"]["matrix_id"].startswith("route_matrix_edit_")
    stops = {row["properties"]["stop_id"] for row in proposal["geography_plan"]["stops"]["features"]}
    assert operation["target"] in stops
    # The demo trip already has a stop that is unsafe in the forecast, so the
    # whole-trip check fails, and the message gives the one route that works.
    if proposal["state"] == "ineligible":
        assert proposal["unsafe_stop_fixes"][0]["stop_id"] == "bixby_creek_bridge_viewpoint"
        assert "to preview both changes together" in proposal["message"]

    _check_map_contract(tmp_path, restored["workspace"], before, impact.json(), payload)


def _check_map_contract(tmp_path, workspace, before, impact, payload):
    contract = tmp_path / "map_stop_contract.json"
    contract.write_text(
        json.dumps(
            {
                "workspace": workspace,
                "before_session": before,
                "impact": impact,
                "preview": payload,
            }
        ),
        encoding="utf-8",
    )
    result = subprocess.run(
        ["node", "--test", str(NODE_TEST)],
        cwd=ROOT,
        env={**os.environ, "ACTUAL_MAP_STOP_PREVIEW_CONTRACT_PATH": str(contract)},
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_skip_and_pin_on_its_incoming_road_recheck_the_bridge_and_save_both(app_client, tmp_path):
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        target = "bixby_creek_bridge_viewpoint"
        plan = next(p for p in workspace["geography"]["plans"] if p["plan_id"] == session["accepted_plan_id"])
        index = next(
            i
            for i, leg in enumerate(plan["validated_legs"]["features"])
            if leg["properties"]["destination_id"] == target
        )
        skip = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": session["revision"],
                "type": "remove_stop",
                "target": target,
                "parameters": {},
                "source": "map",
                "evidence_refs": [],
            },
        )["session"]
        confirmed = _add_map_stop(client, runtime, skip, headers, leg_index=index)
        assert confirmed["evaluated_repair"]
        pin = confirmed["operation"]["target"]
        before = confirmed["session"]
        body = {"expected_revision": before["revision"]}
        impact = _post(client, url + "/draft/impact-preview", headers, body)
        assert impact["summary"]["can_run_evaluated_preview"]
        calls = runtime.routing.calls
        preview = _post(client, url + "/preview", headers, body)
        assert runtime.routing.calls > calls
        proposal = preview["proposal"]
        assert proposal["state"] == "eligible", proposal["message"]
        assert [row["stop_id"] for row in proposal["plan_diff"]["deleted_stops"]] == [target]
        _check_map_contract(tmp_path, workspace, before, impact, preview)
        calls = runtime.routing.calls
        saved = _post(
            client,
            url + "/accept",
            headers,
            {
                "expected_revision": preview["session"]["revision"],
                "confirmation": "accept_evaluated_repair",
                "idempotency_key": "map-and-skip-0001",
            },
        )["session"]
        data = client.get(url, headers=headers).json()
        assert runtime.routing.calls == calls
        plan = next(p for p in data["workspace"]["geography"]["plans"] if p["plan_id"] == saved["accepted_plan_id"])
        ids = {s["properties"]["stop_id"] for s in plan["stops"]["features"]}
        assert pin in ids and target not in ids
        exits = [leg for leg in plan["validated_legs"]["features"] if leg["properties"]["origin_id"] == pin]
        assert len(exits) == 1 and exits[0]["properties"]["destination_id"] != target


def test_pin_and_weather_replacement_survive_one_acceptance(app_client):
    client, runtime = app_client
    with client:
        session, headers, _ = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        added = _add_map_stop(client, runtime, session, headers)
        checked = _preview(client, added["session"], headers).json()
        fix = checked["proposal"]["unsafe_stop_fixes"][0]
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": checked["session"]["revision"],
                "type": "replace_nearby",
                "target": fix["stop_id"],
                "source": "map",
                "parameters": {"candidate_id": fix["candidate_id"]},
                "evidence_refs": [],
            },
        )
        saved = _preview_and_accept(client, staged["session"], headers, "map-and-weather-0001")
        data = client.get(url, headers=headers).json()
        plan = next(p for p in data["workspace"]["geography"]["plans"] if p["plan_id"] == saved["accepted_plan_id"])
        ids = {s["properties"]["stop_id"] for s in plan["stops"]["features"]}
        assert {fix["candidate_id"], added["operation"]["target"]} <= ids
        assert fix["stop_id"] not in ids


def test_a_map_stop_cannot_share_a_draft_with_other_edits(
    app_client: tuple[TestClient, ProductRuntime],
) -> None:
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        day = next(row for row in workspace["timeline"] if len(row["stops"]) >= 2)
        added = client.post(
            f"/api/sessions/{session['session_id']}/draft/operations",
            headers=headers,
            json={
                "expected_revision": session["revision"],
                "type": "set_stop_order",
                "target": day["stops"][0]["id"],
                "parameters": {"day": day["day"], "sequence_index": 1},
                "source": "map",
                "evidence_refs": [],
            },
        )
        assert added.status_code == 200, added.text
        confirmed = _add_map_stop(client, runtime, added.json()["session"], headers)
        assert confirmed["evaluated_repair"] is False
        before = confirmed["session"]
        impact = client.post(
            f"/api/sessions/{session['session_id']}/draft/impact-preview",
            headers=headers,
            json={"expected_revision": before["revision"]},
        ).json()
        rows = {row["type"]: row for row in impact["operations"]}
        assert rows["add_custom_waypoint"]["blocking_codes"] == ["map_stop_requires_separate_draft"]
        assert impact["summary"]["can_run_evaluated_preview"] is False
        response = _preview(client, before, headers)
    assert response.status_code == 409
    assert response.json() == {"detail": "map_stop_requires_separate_draft"}


def _post(client: TestClient, url: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
    response = client.post(url, headers=headers, json=body)
    assert response.status_code == 200, response.text
    return response.json()


def _preview_and_accept(
    client: TestClient, session: dict[str, Any], headers: dict[str, str], key: str
) -> dict[str, Any]:
    url = f"/api/sessions/{session['session_id']}"
    previewed = _post(client, url + "/preview", headers, {"expected_revision": session["revision"]})
    assert previewed["proposal"]["state"] == "eligible", previewed["proposal"]["message"]
    accepted = _post(
        client,
        url + "/accept",
        headers,
        {
            "expected_revision": previewed["session"]["revision"],
            "confirmation": "accept_evaluated_repair",
            "idempotency_key": key,
        },
    )
    return accepted["session"]


def test_an_accepted_map_stop_stays_in_the_plan_and_later_edits_build_on_it(
    app_client: tuple[TestClient, ProductRuntime],
) -> None:
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        # The demo trip has one weather-unsafe stop; replace it first so the whole trip can pass.
        choice = next(
            row for row in workspace["draft_capabilities"]["candidate_choices"] if row.get("replaces_stop_id")
        )
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": session["revision"],
                "type": "replace_nearby",
                "target": choice["replaces_stop_id"],
                "parameters": {"candidate_id": choice["candidate_id"]},
                "source": "map",
                "evidence_refs": [],
            },
        )
        session = _preview_and_accept(client, staged["session"], headers, "map-stop-replace-0001")

        first = _add_map_stop(client, runtime, session, headers, name="Café stop")
        session = _preview_and_accept(client, first["session"], headers, "map-stop-accept-0001")
        first_plan_id = session["accepted_plan_id"]
        restored = client.get(url, headers=headers).json()
        plan = next(
            row for row in restored["workspace"]["geography"]["plans"] if row["plan_id"] == session["accepted_plan_id"]
        )
        stop_ids = {row["properties"]["stop_id"] for row in plan["stops"]["features"]}
        assert first["operation"]["target"] in stop_ids
        assert restored["session"]["draft"] == []

        leg = next(
            row["properties"]
            for row in plan["validated_legs"]["features"]
            if first["operation"]["target"] in (row["properties"]["origin_id"], row["properties"]["destination_id"])
        )
        regions = client.get(
            url + "/map/interest-regions",
            headers=headers,
            params={
                "expected_revision": session["revision"],
                "day": leg["day"],
                "route_leg_id": leg["route_leg_id"],
                "nature_preference": 1,
                "plan_id": session["accepted_plan_id"],
                "max_detour_minutes": 60,
                "radius_km": 5,
                "search_area": "visitor_area",
            },
        )
        assert regions.status_code == 200, regions.text

        last_leg = len(plan["validated_legs"]["features"]) - 1
        second = _add_map_stop(client, runtime, session, headers, leg_index=last_leg, name="Second stop")
        session = _preview_and_accept(client, second["session"], headers, "map-stop-accept-0002")
        restored = client.get(url, headers=headers).json()
        plan = next(
            row for row in restored["workspace"]["geography"]["plans"] if row["plan_id"] == session["accepted_plan_id"]
        )
        stop_ids = {row["properties"]["stop_id"] for row in plan["stops"]["features"]}
        assert {first["operation"]["target"], second["operation"]["target"]} <= stop_ids

        # Undoing the latest acceptance returns to the plan with only the first map stop,
        # whose certificate depends on the first stop's added road evidence.
        history = client.get(url + "/acceptance-decisions", headers=headers).json()
        rows = history["decisions"] if isinstance(history, dict) else history
        target = next(row for row in rows if row["selected_plan_id"] == first_plan_id)
        rolled = client.post(
            url + f"/acceptance-decisions/{target['decision_id']}/rollback",
            headers=headers,
            json={
                "expected_revision": session["revision"],
                "confirmation": "rollback_to_prior_decision",
                "idempotency_key": "map-stop-rollback-0001",
            },
        )
        assert rolled.status_code == 200, rolled.text
        restored = client.get(url, headers=headers)
        assert restored.status_code == 200, restored.text
        assert restored.json()["session"]["accepted_plan_id"] == first_plan_id

        # Other typed edits still work on a trip that holds a map stop.
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": restored.json()["session"]["revision"],
                "type": "set_stop_duration",
                "target": "stearns_wharf",
                "parameters": {"duration": _duration(75)},
                "source": "typed_stop_editor",
                "evidence_refs": [],
            },
        )
        previewed = _preview(client, staged["session"], headers)
        assert previewed.status_code == 200, previewed.text
        assert previewed.json()["proposal"]["state"] == "eligible", previewed.json()["proposal"]["message"]


def test_an_accepted_route_only_waypoint_is_a_zero_minute_pass_through(
    app_client: tuple[TestClient, ProductRuntime],
) -> None:
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        choice = next(
            row for row in workspace["draft_capabilities"]["candidate_choices"] if row.get("replaces_stop_id")
        )
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": session["revision"],
                "type": "replace_nearby",
                "target": choice["replaces_stop_id"],
                "parameters": {"candidate_id": choice["candidate_id"]},
                "source": "map",
                "evidence_refs": [],
            },
        )
        session = _preview_and_accept(client, staged["session"], headers, "waypoint-replace-0001")

        waypoint = _add_map_stop(client, runtime, session, headers, name="Route shaping point", route_only=True)
        session = _preview_and_accept(client, waypoint["session"], headers, "waypoint-accept-0001")
        restored = client.get(url, headers=headers)
        assert restored.status_code == 200, restored.text
        plan = next(
            row
            for row in restored.json()["workspace"]["geography"]["plans"]
            if row["plan_id"] == session["accepted_plan_id"]
        )
        feature = next(
            row["properties"]
            for row in plan["stops"]["features"]
            if row["properties"]["stop_id"] == waypoint["operation"]["target"]
        )
        assert feature["visit_duration_minutes"] == 0
        assert feature["visit_duration_source"] == "visit_duration_minutes"

        # A later edit on the same trip still previews with the waypoint in place.
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": restored.json()["session"]["revision"],
                "type": "set_stop_duration",
                "target": "stearns_wharf",
                "parameters": {"duration": _duration(75)},
                "source": "typed_stop_editor",
                "evidence_refs": [],
            },
        )
        previewed = _preview(client, staged["session"], headers)
        assert previewed.status_code == 200, previewed.text
        assert previewed.json()["proposal"]["state"] == "eligible", previewed.json()["proposal"]["message"]


def test_a_rollback_recorded_without_road_evidence_still_loads(
    app_client: tuple[TestClient, ProductRuntime], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rollbacks saved before 2026-12-07 kept the plan but not its added roads."""

    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        choice = next(
            row for row in workspace["draft_capabilities"]["candidate_choices"] if row.get("replaces_stop_id")
        )
        staged = _post(
            client,
            url + "/draft/operations",
            headers,
            {
                "expected_revision": session["revision"],
                "type": "replace_nearby",
                "target": choice["replaces_stop_id"],
                "parameters": {"candidate_id": choice["candidate_id"]},
                "source": "map",
                "evidence_refs": [],
            },
        )
        session = _preview_and_accept(client, staged["session"], headers, "legacy-replace-0001")
        first = _add_map_stop(client, runtime, session, headers)
        session = _preview_and_accept(client, first["session"], headers, "legacy-accept-0001")
        first_plan_id = session["accepted_plan_id"]
        second = _add_map_stop(client, runtime, session, headers, leg_index=-1, name="Second stop")
        session = _preview_and_accept(client, second["session"], headers, "legacy-accept-0002")

        acceptance = runtime.require_service().acceptance
        commit = acceptance.commit

        def legacy_commit(**kwargs: Any):  # type: ignore[no-untyped-def]
            snapshot = kwargs.get("snapshot")
            if isinstance(snapshot, dict):
                kwargs["snapshot"] = {
                    key: value for key, value in snapshot.items() if key not in {"route_evidence", "planning_bundle"}
                }
            return commit(**kwargs)

        monkeypatch.setattr(acceptance, "commit", legacy_commit)
        rows = client.get(url + "/acceptance-decisions", headers=headers).json()
        rows = rows["decisions"] if isinstance(rows, dict) else rows
        target = next(row for row in rows if row["selected_plan_id"] == first_plan_id)
        client.post(
            url + f"/acceptance-decisions/{target['decision_id']}/rollback",
            headers=headers,
            json={
                "expected_revision": session["revision"],
                "confirmation": "rollback_to_prior_decision",
                "idempotency_key": "legacy-rollback-0001",
            },
        )
        monkeypatch.setattr(acceptance, "commit", commit)
        restored = client.get(url, headers=headers)
    assert restored.status_code == 200, restored.text
    assert restored.json()["session"]["accepted_plan_id"] == first_plan_id


def test_a_confirmed_map_replacement_routes_around_the_replaced_stop(app_client):
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        plan = next(p for p in workspace["geography"]["plans"] if p["plan_id"] == session["accepted_plan_id"])
        unsafe = "bixby_creek_bridge_viewpoint"
        index = next(
            i
            for i, leg in enumerate(plan["validated_legs"]["features"])
            if leg["properties"]["destination_id"] == unsafe
        )
        added = _add_map_stop(client, runtime, session, headers, leg_index=index, replace_id=unsafe)
        preview = _preview(client, added["session"], headers)
        assert preview.status_code == 200, preview.text
        proposal = preview.json()["proposal"]
        assert proposal["state"] == "eligible", proposal["message"]
        assert [p["stop_id"] for p in proposal["plan_diff"]["deleted_stops"]] == [unsafe]
        assert proposal["plan_diff"]["added_stops"][0]["stop_id"] == added["operation"]["target"]
        assert proposal["plan_diff"]["lodging_changes"] == []
        for leg in proposal["geography_plan"]["validated_legs"]["features"]:
            assert unsafe not in (leg["properties"]["origin_id"], leg["properties"]["destination_id"])


def test_duplicate_pin_is_refused_and_two_slots_are_evaluated_together(
    app_client: tuple[TestClient, ProductRuntime], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, runtime = app_client
    with client:
        session, headers, _ = _session(client)
        url = f"/api/sessions/{session['session_id']}"
        first = _add_map_stop(client, runtime, session, headers, name="First")
        second = _add_map_stop(client, runtime, first["session"], headers, name="Same slot")
        shared = _preview(client, second["session"], headers)
        assert shared.status_code == 409
        assert shared.json() == {"detail": "map_stops_share_insertion_slot"}

        undone = _post(client, url + "/draft/undo", headers, {"expected_revision": second["session"]["revision"]})
        third = _add_map_stop(client, runtime, undone["session"], headers, leg_index=-1, name="Other slot")
        # Both pins snapped, but the new parking approach still needs a checked road.
        requested = []

        def unavailable(request):
            requested.append((request.origin_id, request.destination_id))
            raise RuntimeRoutingError("routing_unavailable")

        with monkeypatch.context() as offline:
            offline.setattr(runtime.routing, "route", unavailable)
            blocked = _preview(client, third["session"], headers)
        assert requested and "griffith_observatory" in requested[0]
        assert blocked.status_code == 409 and blocked.json() == {"detail": "routing_unavailable"}
        current = client.get(url, headers=headers).json()["session"]
        assert current["accepted_plan_id"] == session["accepted_plan_id"]
        assert current["draft"] == third["session"]["draft"]
        together = _preview(client, third["session"], headers)
    assert together.status_code == 200, together.text
    added = {row["stop_id"] for row in together.json()["proposal"]["plan_diff"]["added_stops"]}
    assert added == {first["operation"]["target"], third["operation"]["target"]}


def test_saved_map_stop_minutes_pass_the_parent_duration_check() -> None:
    from itinerary_system.product_app.evaluated_stop_edits import _validate_parent_duration_record
    from itinerary_system.product_app.workspace import WorkspaceError

    rule = {"mode": "exact", "preferred_minutes": 30, "minimum_minutes": 30, "maximum_minutes": 30}
    # Map stops accepted before 2026-12-07 were saved as 30.0.
    _validate_parent_duration_record(
        {"source_list": "confirmed_map_interaction", "visit_duration_minutes": 30.0, "visit_duration_rule": rule}
    )
    # A route-only waypoint is driven through, so zero minutes is valid for it.
    _validate_parent_duration_record(
        {"source_list": "confirmed_map_interaction", "visit_duration_minutes": 0, "visit_duration_rule": None}
    )
    # Catalog stops stay strict.
    for record in ({"visit_duration_minutes": 30.0}, {"visit_duration_minutes": 0}):
        with pytest.raises(WorkspaceError):
            _validate_parent_duration_record(record)


def test_confirmed_map_swap_can_refine_the_single_matching_copilot_skip(app_client):
    client, runtime = app_client
    with client:
        session, headers, workspace = _session(client)
        plan = next(p for p in workspace["geography"]["plans"] if p["plan_id"] == session["accepted_plan_id"])
        target = "bixby_creek_bridge_viewpoint"
        index = next(
            i
            for i, leg in enumerate(plan["validated_legs"]["features"])
            if leg["properties"]["destination_id"] == target
        )
        staged = _post(
            client,
            f"/api/sessions/{session['session_id']}/draft/operations",
            headers,
            {
                "expected_revision": session["revision"],
                "type": "remove_stop",
                "target": target,
                "parameters": {},
                "source": "copilot",
                "evidence_refs": [],
            },
        )["session"]
        assert [row["type"] for row in staged["draft"]] == ["remove_stop"]
        added = _add_map_stop(client, runtime, staged, headers, leg_index=index, replace_id=target)
        assert [row["type"] for row in added["session"]["draft"]] == ["add_custom_waypoint"]
        assert added["session"]["accepted_plan_id"] == session["accepted_plan_id"]
        proposal = _preview(client, added["session"], headers).json()["proposal"]
        assert proposal["state"] == "eligible", proposal["message"]
        assert [row["stop_id"] for row in proposal["plan_diff"]["deleted_stops"]] == [target]
