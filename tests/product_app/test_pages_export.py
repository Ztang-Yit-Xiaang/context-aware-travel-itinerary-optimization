from __future__ import annotations

import io
import json
import re
from pathlib import Path

import pytest

from scripts.export_product_pages import export_pages

ROOT = Path(__file__).resolve().parents[2]


class HealthResponse(io.BytesIO):
    status = 200


def export(tmp_path, monkeypatch, *, health=None, key="sb_publishable_test", api="https://api.example.test", **flags):
    monkeypatch.setattr("scripts.export_product_pages.product_build_id", lambda _: "build-123")
    payload = (
        health
        if health is not None
        else {
            "product_id": "itinerary-repair-copilot",
            "build_id": "build-123",
            "status": "ready",
        }
    )
    requests = []

    def opener(request, **kwargs):
        requests.append((request.full_url, kwargs))
        return HealthResponse(json.dumps(payload).encode())

    result = export_pages(
        root=ROOT,
        output=tmp_path / "pages",
        api_origin=api,
        supabase_url="https://project.supabase.co",
        publishable_key=key,
        opener=opener,
        **flags,
    )
    return result, requests


def test_pages_export_preserves_subpath_routes_and_public_build_contract(tmp_path, monkeypatch):
    receipt, requests = export(tmp_path, monkeypatch)
    page = (tmp_path / "pages/index.html").read_text(encoding="utf-8")
    assert 'href="./static/css/app.css?v=build-123"' in page
    assert 'src="./static/js/deployment.js?v=build-123"' in page
    modules = tmp_path / "pages/static/js"
    assert 'from "./deployment-client.js?v=build-123"' in (modules / "app.js").read_text(encoding="utf-8")
    assert 'from "./map-controller-v2.js?v=build-123"' in (modules / "map.js").read_text(encoding="utf-8")
    # A second URL for the store would instantiate an independent session.
    imports = {
        name
        for module in modules.glob("*.js")
        for name in re.findall(r"""from\s+["']\./([^"']+\.js(?:\?[^"']*)?)["']""", module.read_text(encoding="utf-8"))
    }
    assert "client-state.js?v=build-123" in imports
    for name in imports:
        filename, _, revision = name.partition("?")
        assert revision == "v=build-123", name
        assert (modules / filename).is_file()
    assert "__PRODUCT_BUILD_ID__" not in page
    assert 'name="referrer" content="strict-origin-when-cross-origin"' in page
    assert "connect-src 'self' https://api.example.test https://project.supabase.co" in page
    assert requests == [("https://api.example.test/healthz", {"timeout": 20})]
    assert receipt["build_id"] == "build-123"
    for name in ("index.html", "release.json", "static/js/deployment.js", "static/js/app.js", "static/js/map.js"):
        assert b"\r\n" not in (tmp_path / "pages" / name).read_bytes(), name
    assert (tmp_path / "pages/.nojekyll").exists()
    assert (tmp_path / "pages/demo/index.html").read_bytes() == (
        ROOT / "docs/portfolio-previews/california-coast.html"
    ).read_bytes()
    config = (tmp_path / "pages/static/js/deployment.js").read_text(encoding="utf-8")
    assert json.loads(config.removeprefix("window.PRODUCT_DEPLOYMENT = ").strip().removesuffix(";")) == {
        "api_origin": "https://api.example.test",
        "supabase_url": "https://project.supabase.co",
        "supabase_publishable_key": "sb_publishable_test",
        "static_frontend": True,
    }
    assert not (tmp_path / "pages/static/index.html").exists()


def test_tour_loads_lightweight_html_and_resolves_deferred_media_on_project_pages(tmp_path, monkeypatch):
    export(tmp_path, monkeypatch)
    tour = tmp_path / "pages/demo"
    page = (tour / "index.html").read_text(encoding="utf-8")
    assert len(page.encode()) < 300_000
    assert ";base64," not in page
    assert 'preload="none" data-src="../assets/readme/day-five.mp4"' in page
    assert "movie.src=movie.dataset.src" in page and "location.hash==='#walkthrough'" in page
    assert "IntersectionObserver" in page and "script.src='./california-terrain.js'" in page
    assert (tour / "california-terrain.js").read_bytes() == (
        ROOT / "docs/portfolio-previews/california-terrain.js"
    ).read_bytes()
    media = set(re.findall(r'src="(\.\./assets/readme/[^"]+)"', page))
    assert len(media) == 4
    for name in media:
        assert (tour / name).read_bytes() == (ROOT / "docs/portfolio-previews" / name).read_bytes()
    assert set((tour.parent / "assets/readme").iterdir()) == {(tour / name).resolve() for name in media}


@pytest.mark.parametrize(
    "health",
    [
        {},
        {"product_id": "wrong", "status": "ready", "build_id": "build-123"},
        {"product_id": "itinerary-repair-copilot", "status": "ready", "build_id": "old"},
        {"product_id": "itinerary-repair-copilot", "status": "unavailable", "build_id": "build-123"},
    ],
)
def test_missing_or_stale_backend_never_creates_export(tmp_path, monkeypatch, health):
    with pytest.raises(ValueError, match="matching_backend_build_required"):
        export(tmp_path, monkeypatch, health=health)
    assert not (tmp_path / "pages").exists()


@pytest.mark.parametrize("key", ["sb_secret_never_publish", "service_role", "invalid"])
def test_secret_or_invalid_key_never_creates_export(tmp_path, monkeypatch, key):
    with pytest.raises(ValueError, match="supabase_publishable_key_invalid"):
        export(tmp_path, monkeypatch, key=key)
    assert not (tmp_path / "pages").exists()


def test_existing_export_is_preserved(tmp_path, monkeypatch):
    old = tmp_path / "pages/index.html"
    old.parent.mkdir()
    old.write_text("old site", encoding="utf-8")
    with pytest.raises(ValueError, match="export_directory_must_be_empty"):
        export(tmp_path, monkeypatch)
    assert old.read_text(encoding="utf-8") == "old site"


def test_public_trial_export_tells_the_page_to_skip_sign_in(tmp_path, monkeypatch):
    export(tmp_path, monkeypatch, public_trial=True)
    config = (tmp_path / "pages/static/js/deployment.js").read_text(encoding="utf-8")
    settings = json.loads(config.removeprefix("window.PRODUCT_DEPLOYMENT = ").strip().removesuffix(";"))
    assert settings["public_trial"] is True and settings["static_frontend"] is True


def test_username_accounts_can_coexist_with_a_trial_without_enabling_email_signup(tmp_path, monkeypatch):
    export(tmp_path, monkeypatch, public_trial=True, username_accounts=True)
    config = (tmp_path / "pages/static/js/deployment.js").read_text(encoding="utf-8")
    settings = json.loads(config.removeprefix("window.PRODUCT_DEPLOYMENT = ").strip().removesuffix(";"))
    assert settings["username_accounts"] is settings["public_trial"] is True
    assert "allow_signup" not in settings
