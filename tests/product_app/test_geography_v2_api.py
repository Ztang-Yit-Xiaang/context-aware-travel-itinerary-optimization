from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from itinerary_system.product_app.api import create_product_app
from itinerary_system.product_app.models import ComponentHealthV1
from itinerary_system.product_app.runtime import ProductRuntime

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / "configs" / "product_app_registry.json"


def test_warm_workspace_reuses_only_verified_public_template(tmp_path: Path) -> None:
    from itinerary_system.product_app.coherent_product_demo import CoherentProductDemoError
    from itinerary_system.product_app.registry import ProductRunRegistry
    from itinerary_system.product_app.service import _public_coast, _workspace_demo

    config = json.loads(REGISTRY.read_text(encoding="utf-8"))
    config["runs"] = [row for row in config["runs"] if row["default"]]
    row = config["runs"][0]
    directory = tmp_path / row["relative_path"]
    shutil.copytree(ROOT / row["relative_path"], directory)
    path = tmp_path / "registry.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    registry = ProductRunRegistry(tmp_path, path)

    def load():
        return _workspace_demo(registry, row["run_id"])

    package, geography, view = load()
    road = next(cell for cell in package.primary_bundle.route_matrix["cells"] if cell.get("geometry"))
    road["geometry"][0][0] = 999
    geography["plans"][0]["validated_legs"]["features"][0]["geometry"]["coordinates"][0][0] = 999
    view["private"] = True
    hits = _public_coast.cache_info().hits
    second, other, dashboard = load()
    assert _public_coast.cache_info().hits == hits + 1
    assert all(
        cell["geometry"][0][0] != 999 for cell in second.primary_bundle.route_matrix["cells"] if cell.get("geometry")
    )
    assert other["plans"][0]["validated_legs"]["features"][0]["geometry"]["coordinates"][0][0] != 999
    assert "private" not in dashboard

    manifest = directory / "manifest.json"
    artifact = directory / next(iter(json.loads(manifest.read_bytes())["artifacts_sha256"]))
    data = artifact.read_bytes()
    artifact.write_bytes(bytes([data[0] ^ 1]) + data[1:])
    with pytest.raises(CoherentProductDemoError, match="artifact_hash_mismatch"):
        load()
    artifact.write_bytes(data)
    manifest.write_bytes(manifest.read_bytes() + b" ")
    with pytest.raises(ValueError, match="manifest_hash_mismatch"):
        load()


@pytest.fixture(autouse=True)
def ready_external_components(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PRODUCT_ROUTING_BASE_URL", raising=False)
    monkeypatch.setattr(
        ProductRuntime,
        "_probe_map",
        lambda self: ComponentHealthV1("map", "ready", False, "maplibre_ready"),
    )
    monkeypatch.setattr(
        ProductRuntime,
        "_probe_routing",
        lambda self: ComponentHealthV1("routing", "ready", False, "runtime_osrm_ready"),
    )


def test_workspace_api_exposes_plan_complete_geography_v2(tmp_path: Path) -> None:
    app = create_product_app(
        repository_root=ROOT,
        registry_path=REGISTRY,
        state_root=tmp_path / "state",
        additional_allowed_authorities=("testserver",),
    )
    with TestClient(app) as client:
        response = client.get("/api/runs/california_coast_product_demo_v2/workspace")

    assert response.status_code == 200
    geography = response.json()["geography"]
    assert geography["schema_version"] == "product-geography-v2"
    assert geography["status"] == "ready"
    assert geography["coverage"] == {
        "status": "complete",
        "plan_count": 3,
        "route_path_node_count": 51,
        "required_leg_count": 48,
        "road_validated_leg_count": 48,
        "gap_count": 0,
        "all_itinerary_sequences_accounted": True,
    }
    assert all("validated_legs" in plan and "gaps" in plan for plan in geography["plans"])
    assert all("routes" not in plan for plan in geography["plans"])


def test_created_session_returns_the_same_v2_workspace_contract(tmp_path: Path) -> None:
    app = create_product_app(
        repository_root=ROOT,
        registry_path=REGISTRY,
        state_root=tmp_path / "state",
        additional_allowed_authorities=("testserver",),
    )
    with TestClient(app) as client:
        response = client.post("/api/sessions", json={})

    assert response.status_code == 200
    geography = response.json()["workspace"]["geography"]
    assert geography["schema_version"] == "product-geography-v2"
    assert geography["coverage"]["gap_count"] == 0


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is not installed")
def test_map_profile_roundtrip_and_unmodified_saved_evidence(tmp_path: Path) -> None:
    from itinerary_system.product_app.map_transport import MAP_PROFILE

    app = create_product_app(repository_root=ROOT, state_root=tmp_path, additional_allowed_authorities=("testserver",))
    profile = {"Accept": MAP_PROFILE}
    with TestClient(app) as client:
        created = client.post("/api/sessions", json={}, headers=profile)
        data = created.json()
        assert len(created.content) < 500_000
        assert len(data["map_lines_v1"]) < sum(
            len(p["validated_legs"]["features"]) for p in data["workspace"]["geography"]["plans"]
        )
        path = "/api/sessions/" + data["session"]["session_id"]
        client.headers["X-Session-Token"] = data.pop("mutation_token")
        assert (
            client.post(
                path + "/draft/operations",
                json={
                    "expected_revision": 0,
                    "type": "replace_nearby",
                    "target": "bixby_creek_bridge_viewpoint",
                    "parameters": {"candidate_id": "pfeiffer_big_sur_state_park"},
                },
            ).status_code
            == 200
        )
        preview = client.post(path + "/preview", json={"expected_revision": 1}, headers=profile)
        assert len(preview.content) < 400_000
        offer = preview.json()
        assert offer["proposal"] == offer["session"]["proposal"]
        assert offer["proposal"]["state"] == "eligible"
        restored = client.get(path, headers=profile).json()
        exact = client.get(path).json()
        assert "map_lines_v1" not in exact
        assert (
            restored["session"]["proposal"]["certificate_content_hash"] == offer["proposal"]["certificate_content_hash"]
        )
        # Exercise the real decoder and directions generator on the HTTP payloads.
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("map_transport.mjs"))],
            cwd=ROOT,
            input=json.dumps([data, offer, restored, exact]).encode(),
            capture_output=True,
            timeout=45,
        )
        assert result.returncode == 0, result.stderr[:2500]

        accepted = client.post(
            path + "/accept",
            headers=profile,
            json={
                "expected_revision": 2,
                "confirmation": "accept_evaluated_repair",
                "idempotency_key": "test_map_profile_accept",
            },
        )
        assert accepted.status_code == 200 and accepted.json()["map_lines_v1"]
        saved = client.get(path).json()
        assert saved["session"]["accepted_plan_id"] == offer["proposal"]["child_plan_id"]
        plan = next(
            p for p in saved["workspace"]["geography"]["plans"] if p["plan_id"] == saved["session"]["accepted_plan_id"]
        )
        assert [f["geometry"] for f in plan["validated_legs"]["features"]] == [
            f["geometry"] for f in exact["session"]["proposal"]["geography_plan"]["validated_legs"]["features"]
        ]


def test_trip_preview_keeps_independent_map_and_hash_bound_matrix_points():
    from itinerary_system.product_app.map_transport import pack_map_lines

    points = [[-122.1, 37.2], [-122.100001, 37.2], [-122.100002, 37.2], [-122.1, 37.2]]
    precise = [[179.999999, 89.9], [-179.999999, -89.9], [0, 0]]
    other = [points[0], [-122.100001, 37.20000001], *points[2:]]
    legs = [{"geometry": {"type": "LineString", "coordinates": p}} for p in (points, precise)]
    cells = [{"geometry": [[lat, lon] for lon, lat in p]} for p in (points, precise, other, [])]
    proposal = {
        "geography_plan": {"validated_legs": {"features": legs}},
        "runtime_execution": {"planning_bundle": {"route_matrix": {"cells": cells}}},
    }
    payload = {"proposal": proposal, "session": {"proposal": proposal}}
    before = json.dumps(payload)
    packed = pack_map_lines(payload)
    assert json.dumps(payload) == before
    assert len(packed["map_lines_v1"]) == 3
    assert packed["map_lines_v1"][1]["lonlat6"]
    assert packed["map_lines_v1"][0]["lonlat6"]
    assert packed["map_lines_v1"][2]["coordinates"] == other
    result = subprocess.run(
        ["node", str(Path(__file__).with_name("map_transport.mjs")), "trip"],
        cwd=ROOT,
        input=json.dumps([packed, payload]).encode(),
        capture_output=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr[:2000]


def test_map_profile_compares_coordinates_and_preserves_precision_and_gaps():
    from itinerary_system.product_app.map_transport import pack_map_lines

    def road(points):
        return {"properties": {"route_leg_id": "same"}, "geometry": {"type": "LineString", "coordinates": points}}

    points = [[-122.111111111, 34.1], [-122, 34.11]]
    features = [road(points), road(points), road(list(reversed(points))), road([[1, 2], [1, 2]])]
    plan = {
        "validated_legs": {"features": features},
        "gaps": {"features": [{"geometry": None}]},
        "marine_routes": {"features": [road(points)]},
    }
    data = {"geography": {"plans": [plan]}}
    before = json.dumps(data)
    packed = pack_map_lines(data)
    assert json.dumps(data) == before
    after = packed["geography"]["plans"][0]
    assert after["gaps"] == plan["gaps"] and after["marine_routes"] == plan["marine_routes"]
    assert [f["geometry"]["line_index"] for f in after["validated_legs"]["features"]] == [0, 0, 1, 2]
    assert packed["map_lines_v1"][0]["coordinates"] == points
    assert packed["map_lines_v1"][2]["deltas"] == [1_000_000, 2_000_000, 0, 0]
