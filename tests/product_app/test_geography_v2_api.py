from __future__ import annotations

import json
import shutil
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
