"""Real hosted factory with offline providers and observable commit/ASGI ordering.

The shared product conftest supplies offline nearby transport and FastAPI cache
cleanup. Only the build fingerprint is frozen here: concurrent source edits by
other workers must not turn a boundary test into a build-drift test. The real
registry, core factory, security middleware, runtime and file writers still run.
Optional PostgreSQL restart coverage requires an explicit task-owned local DSN.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
import requests
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient
from starlette.routing import Mount

from itinerary_system.product_app import api as api_module
from itinerary_system.product_app import hosted, nearby_places
from itinerary_system.product_app import runtime as runtime_module
from itinerary_system.product_app.config import ProductConfigError
from itinerary_system.product_app.postgres_state import PostgresStateError, PostgresStateStore
from itinerary_system.product_app.routing_runtime import RuntimeRoutingError

ROOT = Path(__file__).resolve().parents[2]
API = "https://itinerary-test.up.railway.app"
FRONTEND = "https://owner-test.github.io"
SUPABASE = "https://itinerary-test.supabase.co"
OWNER = "b947697e-5587-4bf4-a726-6b7f98a4d963"
OTHER_OWNER = "7a6ca9bd-cdb9-4e2f-87fe-e1fb1e08cc36"
TOKEN = "Bearer synthetic-owner-token"
PRIVATE_MARKER = "synthetic-private-upstream-content"
DATABASE_URL = "postgresql://synthetic:synthetic-database-password@database.invalid/state"
ORS_KEY = "synthetic-private-ors-key"
OPENAI_KEY = "synthetic-private-openai-key"
PUBLIC_KEY = "sb_publishable_synthetic_test_key"


def anonymous_key(role="anon"):
    def part(value):
        return base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=").decode()

    return part({"alg": "HS256"}) + "." + part({"role": role}) + ".synthetic-signature"


@pytest.fixture
def settings():
    return hosted.HostedSettings(
        api_origin=API,
        frontend_origin=FRONTEND,
        supabase_url=SUPABASE,
        owner_id=OWNER,
        database_url=DATABASE_URL,
        supabase_publishable_key=PUBLIC_KEY,
        ors_api_key=ORS_KEY,
        openai_api_key=OPENAI_KEY,
    )


@pytest.fixture(autouse=True)
def offline_network(monkeypatch):
    calls = []

    def forbidden(*_args, **_kwargs):
        calls.append("unexpected provider request")
        raise AssertionError("hosted boundary tests must not contact a network provider")

    monkeypatch.setattr(urllib.request, "urlopen", forbidden)
    monkeypatch.setattr(urllib.request.OpenerDirector, "open", forbidden)
    monkeypatch.setattr(requests.sessions.Session, "request", forbidden)
    yield calls
    assert calls == []


class FakeAuth:
    def __init__(self):
        self.calls = []
        self.failure = False

    def verify(self, value):
        self.calls.append(value)
        if self.failure:
            raise OSError(PRIVATE_MARKER)
        return value == TOKEN


class FakeORS:
    provider_id = "openrouteservice"

    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def forbidden(*_args, **_kwargs):
            self.calls.append(name)
            raise AssertionError("health and owner boundary tests must not use ORS")

        return forbidden


class FakeStore:
    """Commit observer/failure injector; real PostgreSQL is tested separately."""

    def __init__(self, state_root):
        self.state_root = state_root
        self.events = []
        self.durable = {}
        self.poisoned = False
        self.fail_commit = False
        self.fail_probe = False

    def restore(self):
        self.events.append("restore")
        self.state_root.mkdir(mode=0o700, parents=True, exist_ok=True)

    def probe(self):
        self.events.append("probe")
        if self.fail_probe:
            self.poisoned = True
        if self.poisoned:
            raise PostgresStateError("postgres_state_poisoned_restart_required")

    @contextmanager
    def transaction(self):
        if self.poisoned:
            raise PostgresStateError("postgres_state_poisoned_restart_required")
        self.events.append("begin")
        try:
            yield self
            if self.fail_commit:
                self.events.append("commit_failed")
                raise OSError(PRIVATE_MARKER)
            self.durable = {
                path.relative_to(self.state_root).as_posix(): path.read_bytes()
                for path in self.state_root.rglob("*")
                if path.is_file()
                and path.suffix in {".json", ".jsonl"}
                and not path.name.startswith(".tmp-")
                and "temporary" not in path.relative_to(self.state_root).parts
            }
            self.events.append("commit")
        except BaseException:
            self.poisoned = True
            self.events.append("rollback")
            raise


class SendObserver:
    def __init__(self, app, events):
        self.app, self.events = app, events

    async def __call__(self, scope, receive, send):
        async def observe(message):
            if scope["type"] == "http":
                if message["type"] == "http.response.start":
                    self.events.append(("response_start", message["status"]))
                elif message["type"] == "http.response.body":
                    self.events.append(("response_body", bytes(message.get("body", b""))))
            await send(message)

        await self.app(scope, receive, observe)


@pytest.fixture
def hosted_factory(tmp_path, monkeypatch, settings, offline_network):
    fingerprint = runtime_module.product_build_id(ROOT)
    monkeypatch.setattr(runtime_module, "product_build_id", lambda _root: fingerprint)
    created = []

    @contextmanager
    def start(*, configure=None, chosen_settings=None, store=None, step_store=None):
        cache = store.state_root if store is not None else tmp_path / f"cache_{len(created)}"
        store = store or FakeStore(cache)
        auth, router = FakeAuth(), FakeORS()
        # Production exits the process on owner poison; tests record the request instead.
        owner_poison_reports = []
        app = hosted.create_hosted_app(
            settings=chosen_settings or settings,
            repository_root=ROOT,
            state_root=cache,
            store=store,
            auth=auth,
            router=router,
            on_owner_poisoned=lambda: owner_poison_reports.append(True),
            step_store=step_store,
        )
        core = next(route.app for route in app.routes if isinstance(route, Mount) and route.path == "")
        bundle = SimpleNamespace(
            app=app,
            core=core,
            store=store,
            auth=auth,
            router=router,
            cache=cache,
            owner_poison_reports=owner_poison_reports,
        )
        created.append(bundle)
        if configure is not None:
            configure(bundle)
        with TestClient(SendObserver(app, store.events), base_url=API, raise_server_exceptions=False) as client:
            bundle.client = client
            store.events.clear()
            yield bundle
        assert router.calls == []

    return start


def owner_headers(bundle, **extra):
    return {
        "Authorization": TOKEN,
        "Origin": FRONTEND,
        "X-Product-Build-Id": bundle.app.state.product_runtime.build_id,
        **extra,
    }


@pytest.mark.parametrize("authorization", [None, "Bearer synthetic-other-owner", "Basic synthetic"])
def test_private_api_requires_owner_without_entering_state_transaction(hosted_factory, authorization):
    with hosted_factory() as bundle:
        headers = {"Origin": FRONTEND}
        if authorization is not None:
            headers["Authorization"] = authorization
        response = bundle.client.post("/api/sessions", headers=headers, json={})
        assert response.status_code == 401
        assert response.json() == {"detail": "owner_sign_in_required"}
        assert response.headers["access-control-allow-origin"] == FRONTEND
        assert "access-control-allow-credentials" not in response.headers
        assert "begin" not in bundle.store.events
        assert not list((bundle.cache / "sessions").glob("*.json"))


def test_owner_can_read_real_registry_and_create_durable_session(hosted_factory):
    with hosted_factory() as bundle:
        response = bundle.client.get("/api/runs", headers=owner_headers(bundle))
        assert response.status_code == 200
        assert any(row["default"] for row in response.json()["runs"])
        created = bundle.client.post("/api/sessions", headers=owner_headers(bundle), json={})
        assert created.status_code == 200
        session = created.json()["session"]
        assert f"sessions/{session['session_id']}.json" in bundle.store.durable
        restored = bundle.client.get(
            f"/api/sessions/{session['session_id']}",
            headers=owner_headers(bundle, **{"X-Session-Token": created.json()["mutation_token"]}),
        )
        assert restored.status_code == 200
        assert restored.json()["session"]["session_id"] == session["session_id"]


def test_username_account_revocation_and_trial_separation(hosted_factory, settings, monkeypatch):
    pytest.importorskip("argon2")
    from itinerary_system.product_app import postgres_state
    from itinerary_system.product_app.hosted_accounts import TravelerAccounts

    class GuestStore(FakeStore):
        def __init__(self, state_root, database_url, uid):
            assert uid == OTHER_OWNER
            super().__init__(state_root)

    monkeypatch.setattr(FakeStore, "connect", lambda _self: None, raising=False)
    monkeypatch.setattr(postgres_state, "PostgresStateStore", GuestStore)
    seen = []

    def authenticate(self, action, name, password, digest):
        seen.append((action, name))
        if password == "test-passphrase-only":
            sessions[digest] = OTHER_OWNER
            return OTHER_OWNER
        return None

    sessions = {}

    def lookup(self, digest, revoke):
        return sessions.pop(digest, None) if revoke else sessions.get(digest)

    monkeypatch.setattr(TravelerAccounts, "_authenticate", authenticate)
    monkeypatch.setattr(TravelerAccounts, "_lookup", lookup)
    with hosted_factory(chosen_settings=replace(settings, username_accounts=True, public_trial=True)) as bundle:
        post = bundle.client.post
        origin = {"Origin": FRONTEND}
        credentials = {"username": "Beach_lover", "password": "test-passphrase-only"}
        assert post("/account/register", json=credentials).status_code == 403
        assert post("/account/register", headers=origin, json={**credentials, "password": "bad"}).status_code == 400
        assert post("/account/register", headers=origin, json={**credentials, "uid": OWNER}).status_code == 400
        assert not seen
        registered = post("/account/register", headers=origin, json=credentials)
        assert registered.status_code == 200, registered.text
        assert seen == [("register", "beach_lover")]
        assert registered.json()["account_id"] == OTHER_OWNER
        member = {**origin, "Authorization": "Bearer " + registered.json()["access_token"]}
        private = post("/api/sessions", headers=member, json={}).json()
        session_id = private["session"]["session_id"]
        assert f"sessions/{session_id}.json" not in bundle.store.durable
        assert post("/account/logout", headers=member).status_code == 200
        assert post("/api/sessions", headers=member, json={}).status_code == 401
        assert post("/api/sessions", headers=origin, json={}).status_code == 200
        assert not bundle.auth.calls
        wrong = {**credentials, "password": "wrong-password-here"}
        assert post("/account/login", headers=origin, json=wrong).status_code == 401
        again = post("/account/login", headers=origin, json=credentials).json()
        assert again["account_id"] == OTHER_OWNER
        assert again["access_token"] != registered.json()["access_token"]
        for _ in range(5):
            assert post("/account/login", headers=origin, json=wrong).status_code == 401
        assert post("/account/login", headers=origin, json=wrong).status_code == 429


def test_concurrent_logins_queue_without_bypassing_attempt_limits(monkeypatch):
    from fastapi import Request

    from itinerary_system.product_app.hosted_accounts import TravelerAccounts

    accounts = TravelerAccounts(None, {FRONTEND})
    monkeypatch.setattr(accounts, "_authenticate", lambda *_: OTHER_OWNER)

    def request(name):
        async def receive():
            data = json.dumps({"username": name, "password": "test-passphrase-only"}).encode()
            return {"type": "http.request", "body": data}

        headers = [(b"origin", FRONTEND.encode()), (b"content-type", b"application/json")]
        return Request({"type": "http", "method": "POST", "headers": headers}, receive)

    async def scenario():
        async with accounts.lock:
            attempts = [asyncio.create_task(accounts.handle("login", request("beach"))) for _ in range(9)]
            other = asyncio.create_task(accounts.handle("login", request("forest")))
            await asyncio.sleep(0)
            assert not other.done()
            assert sum(task.done() for task in attempts) == 1
        replies = await asyncio.wait_for(asyncio.gather(*attempts, other), 5)
        assert [reply.status_code for reply in replies] == [200] * 8 + [429, 200]

    asyncio.run(scenario())


def test_registered_openai_uses_one_durable_budget_without_sharing_preferences(
    hosted_factory, settings, monkeypatch, tmp_path
):
    from itinerary_system.product_app import postgres_state
    from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter
    from itinerary_system.product_app.provider_spend import SpendLimitReached

    class GuestStore(FakeStore):
        def __init__(self, state_root, database_url, uid):
            super().__init__(state_root)
            assert uid == OTHER_OWNER

    monkeypatch.setattr(postgres_state, "PostgresStateStore", GuestStore)
    monkeypatch.setattr(FakeAuth, "verified_uid", lambda _self, token: OTHER_OWNER, raising=False)
    build = hosted._hosted_workspace
    observed = []

    def observe(*args, **kwargs):
        core, store, runtime = build(*args, **kwargs)
        observed.append((runtime, store))

        @core.post("/api/test-record")
        async def charge():
            runtime.service.copilot._spend_budget.record({"output_tokens": 1000})
            return {"ok": True}

        return core, store, runtime

    monkeypatch.setattr(hosted, "_hosted_workspace", observe)

    class StrictStore(FakeStore):
        @contextmanager
        def transaction(self):
            ledger = "provider_budget/openai-spend.json"
            path = self.state_root / ledger
            assert (path.read_bytes() if path.exists() else None) == self.durable.get(ledger)
            with super().transaction():
                yield self

    paid = replace(
        settings,
        allow_signup=True,
        copilot_adapter="openai",
        openai_api_key=PRIVATE_MARKER,
        openai_weekly_budget_usd=Decimal("0.004"),
    )
    with hosted_factory(chosen_settings=paid, store=StrictStore(tmp_path / "resident")) as bundle:
        response = bundle.client.post("/api/test-record", headers={"Authorization": "Bearer guest-one"})
        assert response.status_code == 200
        (owner, owner_store), (guest, guest_store) = observed
        assert isinstance(guest.service.copilot, OpenAICopilotAdapter)
        assert guest.config.account_preferences and guest.config.state_root != owner.config.state_root
        assert guest.service.copilot._spend_budget.path == owner.service.copilot._spend_budget.path
        ledger = "provider_budget/openai-spend.json"
        assert ledger in owner_store.durable and ledger not in guest_store.durable
        with pytest.raises(SpendLimitReached):
            owner.service.copilot._spend_budget.reserve()


def test_private_model_wait_does_not_block_another_chat_or_public_read(hosted_factory, settings, monkeypatch):
    from itinerary_system.product_app import postgres_state
    from itinerary_system.product_app.provider_spend import BudgetedClient, SpendLimitReached

    second = str(uuid4())
    accounts = {TOKEN: OWNER, "Bearer first": OTHER_OWNER, "Bearer second": second}
    monkeypatch.setattr(FakeAuth, "verified_uid", lambda _self, bearer: accounts.get(bearer), raising=False)
    monkeypatch.setattr(postgres_state, "PostgresStateStore", lambda path, dsn, uid: FakeStore(path))
    build = hosted._hosted_workspace
    gates = {uid: threading.Event() for uid in (OTHER_OWNER, second)}
    release = threading.Event()
    path = "/api/test/copilot/messages"

    def instrument(config, *args, **kwargs):
        core, store, runtime = build(config, *args, **kwargs)
        budget = runtime.service.copilot._spend_budget

        async def parse():
            gates[config.owner_id].set()
            assert await asyncio.to_thread(release.wait, 30)
            return SimpleNamespace(usage={"output_tokens": 1000}, output=[])

        @core.post(path)
        async def chat():
            await BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError).parse()
            return {"ok": True}

        return core, store, runtime

    monkeypatch.setattr(hosted, "_hosted_workspace", instrument)
    paid = replace(settings, allow_signup=True, copilot_adapter="openai", openai_weekly_budget_usd=Decimal("0.20"))
    with hosted_factory(chosen_settings=paid) as bundle, ThreadPoolExecutor(max_workers=3) as pool:
        owner = bundle.app.state.product_runtime.service.copilot._spend_budget
        for token in ("Bearer first", "Bearer second"):
            assert bundle.client.get("/api/runs", headers={"Authorization": token}).status_code == 200
        try:
            first = pool.submit(bundle.client.post, path, headers={"Authorization": "Bearer first"})
            assert gates[OTHER_OWNER].wait(12)
            other = pool.submit(bundle.client.post, path, headers={"Authorization": "Bearer second"})
            assert gates[second].wait(12)
            response = pool.submit(bundle.client.get, "/api/runs", headers=owner_headers(bundle))
            assert response.result(5).status_code == 200
            with pytest.raises(SpendLimitReached):
                owner.reserve()
        finally:
            release.set()
        assert first.result(10).status_code == other.result(10).status_code == 200
        assert owner.spent_usd() == Decimal("0.009")
        assert len(json.loads(bundle.store.durable["provider_budget/openai-spend.json"])["entries"]) == 2
        owner.release(owner.reserve())


def test_registered_accounts_keep_separate_durable_workspaces(hosted_factory, settings, monkeypatch):
    from itinerary_system.product_app import postgres_state

    second, third = str(uuid4()), str(uuid4())
    accounts = {TOKEN: OWNER, "Bearer guest-one": OTHER_OWNER, "Bearer guest-two": second, "Bearer guest-three": third}
    hold, entered, release = threading.Event(), threading.Event(), threading.Event()
    snapshots = {}
    stores = []
    released = []

    class ObservedTemporaryDirectory(hosted.tempfile.TemporaryDirectory):
        def cleanup(self):
            released.append(Path(self.name))
            super().cleanup()

    class GuestStore(FakeStore):
        def __init__(self, state_root, database_url, uid):
            super().__init__(state_root)
            assert database_url == DATABASE_URL
            self.uid = uid
            stores.append(self)

        def restore(self):
            super().restore()
            for name, content in snapshots.get(self.uid, {}).items():
                path = self.state_root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)

        @contextmanager
        def transaction(self):
            with super().transaction():
                if self.uid == OTHER_OWNER and hold.is_set():
                    entered.set()
                    assert release.wait(30)
                yield self
            snapshots[self.uid] = self.durable

    monkeypatch.setattr(postgres_state, "PostgresStateStore", GuestStore)
    monkeypatch.setattr(hosted.tempfile, "TemporaryDirectory", ObservedTemporaryDirectory)
    monkeypatch.setattr(FakeAuth, "verified_uid", lambda _self, bearer: accounts.get(bearer), raising=False)

    with hosted_factory(chosen_settings=replace(settings, allow_signup=True)) as bundle:

        def create(bearer):
            result = bundle.client.post("/api/sessions", headers={"Authorization": bearer}, json={})
            assert result.status_code == 200, result.text
            return result.json()

        def resume(bearer, created):
            session_id = created["session"]["session_id"]
            return bundle.client.get(
                f"/api/sessions/{session_id}",
                headers={"Authorization": bearer, "X-Session-Token": created["mutation_token"]},
            )

        owner = create(TOKEN)
        first = create("Bearer guest-one")
        other = create("Bearer guest-two")
        assert released == []
        assert resume("Bearer guest-two", first).status_code in {401, 404}
        assert resume("Bearer guest-two", owner).status_code in {401, 404}
        assert resume(TOKEN, other).status_code in {401, 404}
        assert resume("Bearer guest-one", first).status_code == 200
        assert resume(TOKEN, owner).status_code == 200
        assert [store.uid for store in stores] == [OTHER_OWNER, second]
        hold.set()
        with ThreadPoolExecutor(max_workers=3) as pool:
            slow = pool.submit(resume, "Bearer guest-one", first)
            try:
                assert entered.wait(10)
                queued = pool.submit(resume, "Bearer guest-one", first)
                assert pool.submit(resume, "Bearer guest-two", other).result(15).status_code == 200
                assert not queued.done()
                assert not slow.done()
            finally:
                release.set()
            assert slow.result(15).status_code == 200
            assert queued.result(15).status_code == 200

        # The most recently used guest stays warm. The other is restored on its next visit.
        create("Bearer guest-three")
        assert released == [stores[1].state_root]
        assert resume("Bearer guest-one", first).status_code == 200
        assert resume("Bearer guest-two", other).status_code == 200
        assert [store.uid for store in stores] == [OTHER_OWNER, second, third, second]
        assert resume("Bearer guest-two", first).status_code in {401, 404}
    assert sorted(released) == sorted(store.state_root for store in stores)


@pytest.mark.parametrize("origin", [None, API, FRONTEND])
def test_allowed_origins_reach_real_api(hosted_factory, origin):
    with hosted_factory() as bundle:
        headers = owner_headers(bundle)
        if origin is None:
            headers.pop("Origin")
        else:
            headers["Origin"] = origin
        response = bundle.client.post("/api/sessions", headers=headers, json={})
        assert response.status_code == 200
        if origin is not None:
            assert response.headers["access-control-allow-origin"] == origin


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_foreign_origin_rejected_before_auth_or_state(hosted_factory, method):
    with hosted_factory() as bundle:
        response = bundle.client.request(
            method, "/api/sessions", headers=owner_headers(bundle, Origin="https://evil.invalid")
        )
        assert response.status_code == 403
        assert response.json() == {"detail": "origin_not_allowed"}
        assert "access-control-allow-origin" not in response.headers
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


@pytest.mark.parametrize("path", ["/api/runs", "/healthz", "/static/js/deployment.js", "/public/map-style.json"])
def test_foreign_host_and_forwarded_host_cannot_reach_hosted_routes(hosted_factory, path):
    with hosted_factory() as bundle:
        response = bundle.client.get(
            path,
            headers={
                **owner_headers(bundle),
                "Host": "evil.invalid",
                "X-Forwarded-Host": API.removeprefix("https://"),
            },
        )
        assert response.status_code == 400
        assert response.json() == {"detail": "host_not_allowed"}
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


def test_railway_health_host_exception_is_limited_to_health(hosted_factory):
    with hosted_factory() as bundle:
        healthy = bundle.client.get("/healthz", headers={"Host": "healthcheck.railway.app"})
        assert healthy.status_code == 200
        private = bundle.client.get("/api/runs", headers={**owner_headers(bundle), "Host": "healthcheck.railway.app"})
        assert private.status_code == 400
        assert not bundle.auth.calls


def test_cors_preflight_allows_all_session_headers_without_auth(hosted_factory):
    with hosted_factory() as bundle:
        response = bundle.client.options(
            "/api/conversations",
            headers={
                "Origin": FRONTEND,
                "Access-Control-Request-Method": "DELETE",
                "Access-Control-Request-Headers": "Authorization,Content-Type,X-Session-Id,X-Session-Token,X-Product-Build-Id",
            },
        )
        assert response.status_code == 200
        allowed = {item.strip().lower() for item in response.headers["access-control-allow-headers"].split(",")}
        assert {"authorization", "content-type", "x-session-id", "x-session-token", "x-product-build-id"} <= allowed
        assert response.headers["access-control-allow-origin"] == FRONTEND
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


def test_foreign_origin_preflight_has_no_access_grant(hosted_factory):
    with hosted_factory() as bundle:
        response = bundle.client.options(
            "/api/sessions",
            headers={
                "Origin": "https://evil.invalid",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert response.status_code == 400
        assert "access-control-allow-origin" not in response.headers
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


def test_preflight_still_enforces_host_boundary(hosted_factory):
    with hosted_factory() as bundle:
        response = bundle.client.options(
            "/api/sessions",
            headers={
                "Host": "evil.invalid",
                "Origin": FRONTEND,
                "Access-Control-Request-Method": "POST",
            },
        )
        assert response.status_code == 400
        assert response.json() == {"detail": "host_not_allowed"}
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


def test_health_and_public_map_never_call_auth_routing_or_llm(hosted_factory, offline_network):
    with hosted_factory() as bundle:
        runtime = bundle.app.state.product_runtime
        runtime._map_checked_monotonic = 0
        for _ in range(2):
            response = bundle.client.get("/healthz")
            assert response.status_code == 200
            assert response.json()["status"] == "ready"
        assert bundle.auth.calls == []
        detailed = bundle.client.get("/api/health", headers=owner_headers(bundle))
        assert detailed.status_code == 200
        assert detailed.json()["components"]["routing"]["code"] == "ors_configured_not_live_probed"
        style = bundle.client.get("/public/map-style.json")
        assert style.status_code == 200
        assert style.json()["glyphs"].startswith(API + "/static/")
        assert bundle.router.calls == []
        assert offline_network == []


def test_failed_state_probe_makes_public_health_unavailable(hosted_factory):
    with hosted_factory() as bundle:
        bundle.store.fail_probe = True
        response = bundle.client.get("/healthz")
        assert response.status_code == 503
        assert response.json()["status"] == "unavailable"
        assert bundle.store.poisoned
        assert not bundle.auth.calls


def test_hosted_interest_refresh_uses_labeled_catalog_without_online_fetch(hosted_factory, monkeypatch):
    calls = []

    def forbidden(_query):
        calls.append("nearby provider requested")
        raise AssertionError("hosted interest exploration must remain offline")

    monkeypatch.setattr(nearby_places, "_fetch", forbidden)
    with hosted_factory() as bundle:
        created = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert created.status_code == 200
        payload = created.json()
        session = payload["session"]
        plan = next(
            row for row in payload["workspace"]["geography"]["plans"] if row["plan_id"] == session["accepted_plan_id"]
        )
        leg = plan["validated_legs"]["features"][0]["properties"]
        response = bundle.client.get(
            f"/api/sessions/{session['session_id']}/map/interest-regions",
            headers=owner_headers(bundle, **{"X-Session-Token": payload["mutation_token"]}),
            params={
                "expected_revision": session["revision"],
                "day": leg["day"],
                "route_leg_id": leg["route_leg_id"],
                "refresh_places": "true",
            },
        )
        assert response.status_code == 200
        assert response.json()["place_data"]["status"] == "bundled_fallback"
        assert response.json()["place_data"]["error_code"] == "nearby_online_disabled_for_hosting"
        assert response.json()["place_data"]["fetched_at"] is None
        assert calls == []
        restored = bundle.client.get(
            f"/api/sessions/{session['session_id']}",
            headers=owner_headers(bundle, **{"X-Session-Token": payload["mutation_token"]}),
        )
        assert restored.status_code == 200
        assert restored.json()["session"]["revision"] == session["revision"]
        assert restored.json()["session"]["accepted_plan_id"] == session["accepted_plan_id"]


def test_commit_occurs_before_first_http_acknowledgement(hosted_factory):
    with hosted_factory() as bundle:
        response = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert response.status_code == 200
        events = bundle.store.events
        first_ack = next(index for index, event in enumerate(events) if isinstance(event, tuple))
        assert events.index("commit") < first_ack
        assert events[first_ack] == ("response_start", 200)
        session_id = response.json()["session"]["session_id"]
        assert f"sessions/{session_id}.json" in bundle.store.durable


def test_commit_failure_suppresses_success_body_and_poison_blocks_later_requests(hosted_factory):
    with hosted_factory() as bundle:
        durable_before = dict(bundle.store.durable)
        bundle.store.fail_commit = True
        response = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert response.status_code == 503
        assert response.json() == {"detail": "hosted_state_unavailable"}
        assert PRIVATE_MARKER not in response.text and "mutation_token" not in response.text
        assert ("response_start", 200) not in bundle.store.events
        assert bundle.store.durable == durable_before
        assert bundle.store.poisoned
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 503
        assert bundle.client.get("/healthz").status_code == 503


def test_sse_chunks_are_released_only_after_commit(hosted_factory):
    def configure(bundle):
        @bundle.core.get("/api/hosted-test-stream")
        async def stream():
            async def events():
                bundle.store.events.append("first_chunk")
                yield b"data: first\n\n"
                bundle.store.events.append("last_chunk")
                yield b"data: last\n\n"

            return StreamingResponse(events(), media_type="text/event-stream")

    with hosted_factory(configure=configure) as bundle:
        response = bundle.client.get("/api/hosted-test-stream", headers=owner_headers(bundle))
        assert response.status_code == 200
        assert response.content == b"data: first\n\ndata: last\n\n"
        events = bundle.store.events
        assert events.index("last_chunk") < events.index("commit") < events.index(("response_start", 200))


def test_response_size_failure_discards_buffer_and_poisons(hosted_factory, monkeypatch):
    monkeypatch.setattr(hosted, "MAX_HOSTED_RESPONSE_BYTES", 8)
    with hosted_factory() as bundle:
        response = bundle.client.get("/api/runs", headers=owner_headers(bundle))
        assert response.status_code == 503
        assert ("response_start", 200) not in bundle.store.events
        assert bundle.store.poisoned


def test_handler_failure_after_local_mutation_cannot_commit_poisoned_runtime(hosted_factory):
    def configure(bundle):
        @bundle.core.post("/api/hosted-test-failure")
        async def fail():
            (bundle.cache / "uncommitted.json").write_text('{"partial":true}', encoding="utf-8")
            raise RuntimeError(PRIVATE_MARKER)

    with hosted_factory(configure=configure) as bundle:
        response = bundle.client.post("/api/hosted-test-failure", headers=owner_headers(bundle))
        assert (response.status_code, bundle.store.poisoned, "uncommitted.json" in bundle.store.durable) == (
            503,
            True,
            False,
        )
        assert PRIVATE_MARKER not in response.text
        assert bundle.store.poisoned
        assert "uncommitted.json" not in bundle.store.durable
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 503


@pytest.mark.parametrize("path", ["/api/sessions", "/api/sessions/closed/draft/impact-preview"])
def test_disconnect_before_request_body_finishes_keeps_hosted_workspace(hosted_factory, path):
    with hosted_factory() as bundle:
        messages = []
        # A complete JSON prefix is not permission to act until the final frame.
        body = iter([{"type": "http.request", "body": b"{}", "more_body": True}])

        async def receive():
            return next(body, {"type": "http.disconnect"})

        async def send(message):
            messages.append(message)

        headers = owner_headers(bundle, **{"Host": API.split("//")[1]})
        scope = dict(
            type="http",
            method="POST",
            scheme="https",
            path=path,
            query_string=b"",
            headers=[(k.lower().encode(), v.encode()) for k, v in headers.items()],
        )
        before = bundle.store.durable.copy()
        bundle.client.portal.call(bundle.app, scope, receive, send)
        assert messages[0]["status"] == 499
        assert not bundle.store.poisoned and not bundle.owner_poison_reports
        assert bundle.store.durable == before
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200


@pytest.mark.parametrize("action", ["register", "login"])
def test_disconnect_before_credentials_finish_never_enters_login_queue(monkeypatch, action):
    from fastapi import Request

    from itinerary_system.product_app.hosted_accounts import TravelerAccounts

    accounts = TravelerAccounts(None, {FRONTEND})
    monkeypatch.setattr(accounts, "_authenticate", lambda *_: pytest.fail("incomplete body"))
    headers = [(b"origin", FRONTEND.encode()), (b"content-type", b"application/json")]

    async def receive():
        return {"type": "http.disconnect"}

    request = Request({"type": "http", "method": "POST", "headers": headers}, receive)
    response = asyncio.run(accounts.handle(action, request))
    assert response.status_code == 499


def test_client_disconnected_refusal_commits_without_poisoning(hosted_factory):
    # This 499 occurs after the worker finished and before it publishes, so a closed
    # tab is a handled refusal like a 409: it must not take the service down for everyone.
    def configure(bundle):
        @bundle.core.post("/api/hosted-test-disconnected")
        async def disconnected():
            (bundle.cache / "finished-worker-cache.json").write_bytes(b'{"finished":true}')
            raise HTTPException(status_code=499, detail="preview_client_disconnected")

    with hosted_factory(configure=configure) as bundle:
        response = bundle.client.post("/api/hosted-test-disconnected", headers=owner_headers(bundle))
        assert response.status_code == 499
        assert not bundle.store.poisoned
        assert bundle.store.durable["finished-worker-cache.json"] == b'{"finished":true}'
        assert bundle.store.events.index("commit") < bundle.store.events.index(("response_start", 499))
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200


def test_preview_closed_by_the_visitor_keeps_the_hosted_service_available(hosted_factory, monkeypatch):
    from starlette.requests import Request

    with hosted_factory() as bundle:
        created = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert created.status_code == 200
        payload = created.json()
        session = payload["session"]
        service = bundle.app.state.product_runtime.service

        def finished_preview(*_args, **kwargs):
            assert kwargs["publish"] is False
            return {"unpublished": True}

        async def visitor_left(_request):
            return True

        monkeypatch.setattr(service, "preview", finished_preview)
        monkeypatch.setattr(Request, "is_disconnected", visitor_left)
        response = bundle.client.post(
            f"/api/sessions/{session['session_id']}/preview",
            json={"expected_revision": session["revision"]},
            headers=owner_headers(bundle, **{"X-Session-Token": payload["mutation_token"]}),
        )
        monkeypatch.undo()
        assert response.status_code == 499
        assert response.headers["x-preview-code"] == "preview_client_disconnected"
        assert not bundle.store.poisoned
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200


def test_poisoned_guest_workspace_is_restored_instead_of_reused(hosted_factory, settings, monkeypatch):
    from itinerary_system.product_app import postgres_state

    accounts = {TOKEN: OWNER, "Bearer guest-one": OTHER_OWNER}
    stores = []

    class GuestStore(FakeStore):
        def __init__(self, state_root, database_url, uid):
            super().__init__(state_root)
            self.uid = uid
            stores.append(self)

    monkeypatch.setattr(postgres_state, "PostgresStateStore", GuestStore)
    monkeypatch.setattr(FakeAuth, "verified_uid", lambda _self, bearer: accounts.get(bearer), raising=False)
    with hosted_factory(chosen_settings=replace(settings, allow_signup=True)) as bundle:
        guest = {"Authorization": "Bearer guest-one"}
        assert bundle.client.post("/api/sessions", headers=guest, json={}).status_code == 200
        # Any failed guest transaction poisons that guest's store (see FakeStore.transaction).
        stores[0].poisoned = True
        # The same account's next request gets a freshly restored workspace, not 503 until restart.
        assert bundle.client.post("/api/sessions", headers=guest, json={}).status_code == 200
        assert [store.uid for store in stores] == [OTHER_OWNER, OTHER_OWNER]
        assert not stores[1].poisoned
        assert not bundle.store.poisoned
        # A failed guest commit poisons only that guest store; the process keeps serving.
        stores[1].fail_commit = True
        assert bundle.client.post("/api/sessions", headers=guest, json={}).status_code == 503
        assert stores[1].poisoned and not bundle.store.poisoned
        assert bundle.owner_poison_reports == []


def test_poisoned_owner_store_stops_the_process_once_for_a_restart(hosted_factory):
    with hosted_factory() as bundle:
        assert bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle)).status_code == 200
        assert bundle.owner_poison_reports == []
        bundle.store.fail_commit = True
        assert bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle)).status_code == 503
        assert bundle.owner_poison_reports == [True]
        # Requests that still arrive before the exit get 503 and do not request a second exit.
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 503
        assert bundle.client.get("/healthz").status_code == 503
        assert bundle.owner_poison_reports == [True]


def test_failed_health_probe_also_stops_the_process_for_a_restart(hosted_factory):
    with hosted_factory() as bundle:
        bundle.store.fail_probe = True
        assert bundle.client.get("/healthz").status_code == 503
        assert bundle.owner_poison_reports == [True]


def test_default_poison_hook_logs_and_exits_with_a_restart_code(monkeypatch, capsys):
    exits = []
    monkeypatch.setattr(hosted.os, "_exit", exits.append)
    monkeypatch.setattr(hosted, "POISONED_STORE_EXIT_DELAY_SECONDS", 0.01)

    async def poison_then_wait():
        hosted.exit_for_restart()
        assert exits == []  # The queued 503 is sent before the process stops.
        await asyncio.sleep(0.2)

    asyncio.run(poison_then_wait())
    assert exits == [hosted.POISONED_STORE_EXIT_CODE] and hosted.POISONED_STORE_EXIT_CODE != 0
    assert "poisoned" in capsys.readouterr().err


class LoopObservingStore(FakeStore):
    """Records whether each blocking store call runs on a thread with a running event loop."""

    def __init__(self, state_root):
        super().__init__(state_root)
        self.on_event_loop = []

    def _observe(self):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            self.on_event_loop.append(False)
        else:
            self.on_event_loop.append(True)

    def probe(self):
        self._observe()
        super().probe()

    @contextmanager
    def transaction(self):
        self._observe()
        with super().transaction() as store:
            yield store
        self._observe()


def test_blocking_store_calls_never_run_on_the_event_loop(hosted_factory, tmp_path):
    store = LoopObservingStore(tmp_path / "observed_cache")
    with hosted_factory(store=store) as bundle:
        assert bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle)).status_code == 200
        assert bundle.client.get("/healthz").status_code == 200
        assert "commit" in store.events and "probe" in store.events
    # The startup transaction, the request transaction (begin and commit) and the health probe
    # all ran in worker threads.
    assert store.on_event_loop and not any(store.on_event_loop)


def test_cancelled_request_rolls_back_poisons_and_waits_for_the_worker(tmp_path):
    store = FakeStore(tmp_path / "cancelled_cache")
    store.restore()
    body_started = asyncio.Event()

    async def scenario():
        async def body():
            (store.state_root / "uncommitted.json").write_text("{}", encoding="utf-8")
            body_started.set()
            await asyncio.Event().wait()

        task = asyncio.create_task(hosted.run_in_store_transaction(store, body))
        await asyncio.wait_for(body_started.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The worker had rolled back before the cancellation reached the caller.
        assert store.events[-1] == "rollback"

    asyncio.run(scenario())
    assert store.poisoned
    assert "uncommitted.json" not in store.durable


@pytest.mark.parametrize("commit_failure", [False, True], ids=["budget-committed", "database-failed"])
def test_expected_provider_503_preserves_budget_unless_database_commit_fails(hosted_factory, commit_failure):
    budget = b'{"schema_version":"ors-budget-v1","requests":[1800000000]}'

    def configure(bundle):
        @bundle.core.post("/api/hosted-test-provider-unavailable")
        async def unavailable():
            directory = bundle.cache / "routing_ors"
            directory.mkdir(exist_ok=True)
            (directory / "ors-budget.json").write_bytes(budget)
            raise HTTPException(status_code=503, detail="routing_api_unavailable")

    with hosted_factory(configure=configure) as bundle:
        bundle.store.fail_commit = commit_failure
        response = bundle.client.post("/api/hosted-test-provider-unavailable", headers=owner_headers(bundle))
        assert response.status_code == 503
        if commit_failure:
            assert response.json() == {"detail": "hosted_state_unavailable"}
            assert bundle.store.poisoned
            assert "routing_ors/ors-budget.json" not in bundle.store.durable
            assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 503
        else:
            assert response.json() == {"detail": "routing_api_unavailable"}
            assert not bundle.store.poisoned
            assert bundle.store.durable["routing_ors/ors-budget.json"] == budget
            assert bundle.store.events.index("commit") < bundle.store.events.index(("response_start", 503))
            assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200


def test_timed_out_preview_cannot_leave_live_runtime_while_worker_writes_cache(hosted_factory, monkeypatch):
    started, release, finished = threading.Event(), threading.Event(), threading.Event()
    monkeypatch.setattr(api_module, "PREVIEW_TIMEOUT_SECONDS", 0.05)
    with hosted_factory() as bundle:
        created = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert created.status_code == 200
        payload = created.json()
        session = payload["session"]
        service = bundle.app.state.product_runtime.service

        def delayed_preview(*_args, **kwargs):
            assert kwargs["publish"] is False
            started.set()
            try:
                assert release.wait(10)
                # A background compiler/ORS cache write can happen even when
                # proposal publication has explicitly been suppressed.
                (bundle.cache / "late-worker-cache.json").write_bytes(b'{"late":true}')
                return {"unpublished": True}
            finally:
                finished.set()

        monkeypatch.setattr(service, "preview", delayed_preview)
        try:
            response = bundle.client.post(
                f"/api/sessions/{session['session_id']}/preview",
                json={"expected_revision": session["revision"]},
                headers=owner_headers(bundle, **{"X-Session-Token": payload["mutation_token"]}),
            )
            assert started.wait(5)
        finally:
            release.set()
            assert finished.wait(5)
        assert (bundle.cache / "late-worker-cache.json").read_bytes() == b'{"late":true}'
        assert (response.status_code, bundle.store.poisoned) == (503, True)
        assert response.json() == {"detail": "hosted_state_unavailable"}
        assert response.headers["x-preview-code"] == "preview_execution_timeout"
        assert response.headers["x-preview-stage"] == "compute"
        assert "late-worker-cache.json" not in bundle.store.durable
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 503


def test_preview_matrix_rate_limit_is_logged_and_can_be_retried(hosted_factory, monkeypatch, caplog):
    from itinerary_system.product_app import trip_replanner

    with hosted_factory() as bundle:
        created = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle)).json()
        session = created["session"]
        base = f"/api/sessions/{session['session_id']}"
        headers = owner_headers(bundle, Origin=FRONTEND, **{"X-Session-Token": created["mutation_token"]})
        stage = bundle.client.post(
            base + "/draft/operations",
            headers=headers,
            json={
                "expected_revision": session["revision"],
                "type": "replan_trip",
                "target": "trip",
                "source": "copilot",
                "evidence_refs": [],
                "parameters": {
                    "start_city": None,
                    "coastal": False,
                    "required_place_ids": [],
                    "excluded_place_ids": [],
                    "avoid_regions": [],
                    "verify_official": True,
                    "max_daily_drive_minutes": 720,
                },
            },
        )
        assert stage.status_code == 200, stage.text
        revision = stage.json()["session"]["revision"]
        monkeypatch.setattr(trip_replanner, "read_official_sources", lambda **_: [])
        calls = []

        def fail_matrix(request):
            calls.append(request)
            raise RuntimeRoutingError("routing_rate_limited")

        monkeypatch.setattr(bundle.router, "table", fail_matrix, raising=False)
        for _ in range(2):
            response = bundle.client.post(base + "/preview", headers=headers, json={"expected_revision": revision})
            assert response.status_code == 429, response.text
            assert response.json() == {"detail": "routing_rate_limited"}
            assert response.headers["x-preview-stage"] == "routing"
            assert response.headers["x-preview-code"] == "routing_rate_limited"
            assert "x-preview-id" in response.headers["access-control-expose-headers"].lower()
        assert len(calls) == 2
        records = [json.loads(r.message) for r in caplog.records if r.message.startswith('{"event":"preview_outcome"')]
        assert len(records) == 2 and len({r["preview_id"] for r in records}) == 2
        assert records[-1]["preview_id"] == response.headers["x-preview-id"]
        assert all(
            r["stage"] == "routing" and r["code"] == "routing_rate_limited" and r["http_status"] == 429 for r in records
        )
        assert all(secret not in caplog.text for secret in (TOKEN, session["session_id"], created["mutation_token"]))
        assert not bundle.store.poisoned
        assert bundle.client.get("/api/runs", headers=headers).status_code == 200


def test_auth_outage_is_sanitized_503_without_poisoning_unchanged_store(hosted_factory):
    with hosted_factory() as bundle:
        bundle.auth.failure = True
        response = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
        assert response.status_code == 503
        assert response.json() == {"detail": "hosted_auth_unavailable"}
        assert PRIVATE_MARKER not in response.text
        assert "begin" not in bundle.store.events
        assert not bundle.store.poisoned
        bundle.auth.failure = False
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200


@pytest.mark.parametrize("key", [PUBLIC_KEY, anonymous_key()], ids=["publishable", "legacy-anon"])
def test_public_javascript_exposes_only_browser_configuration_and_no_secrets(hosted_factory, settings, key):
    with hosted_factory(chosen_settings=replace(settings, supabase_publishable_key=key)) as bundle:
        response = bundle.client.get("/static/js/deployment.js")
        assert response.status_code == 200
        prefix = "window.PRODUCT_DEPLOYMENT = "
        assert response.text.startswith(prefix) and response.text.endswith(";\n")
        payload = json.loads(response.text[len(prefix) : -2])
        assert payload == {
            "api_origin": API,
            "supabase_url": SUPABASE,
            "supabase_publishable_key": key,
            "static_frontend": True,
        }
        for secret in (DATABASE_URL, ORS_KEY, OPENAI_KEY, OWNER, PRIVATE_MARKER):
            assert secret not in response.text
        assert response.headers["cache-control"] == "no-store"
        assert "javascript" in response.headers["content-type"]
        assert not bundle.auth.calls
        assert "begin" not in bundle.store.events


def test_settings_repr_hides_keys_database_credentials_and_optional_llm_key(settings):
    for secret in (DATABASE_URL, ORS_KEY, OPENAI_KEY, PUBLIC_KEY):
        assert secret not in repr(settings)


@pytest.mark.parametrize(
    "key",
    [
        pytest.param("sb_secret_synthetic_private_key", id="secret-key"),
        pytest.param(anonymous_key("service_role"), id="service-role-jwt"),
        pytest.param(anonymous_key("authenticated"), id="authenticated-jwt"),
        pytest.param("a.not-json.c", id="malformed-jwt"),
        pytest.param("sb_publishable_unsafe\nheader", id="control-character"),
        pytest.param("sb_publishable_" + "x" * 8192, id="oversized-key"),
    ],
)
def test_public_key_validator_rejects_privileged_and_malformed_keys(key):
    with pytest.raises(ProductConfigError, match="supabase_publishable_key_invalid"):
        hosted.public_supabase_key(key)


@pytest.mark.parametrize("key", [PUBLIC_KEY, anonymous_key()], ids=["publishable", "legacy-anon"])
def test_settings_from_environment_validates_public_key_and_defaults_to_unpaid_mode(settings, monkeypatch, key):
    values = {
        "HOSTED_API_ORIGIN": API,
        "HOSTED_FRONTEND_ORIGIN": FRONTEND,
        "SUPABASE_URL": SUPABASE,
        "HOSTED_OWNER_ID": OWNER,
        "DATABASE_URL": DATABASE_URL,
        "SUPABASE_PUBLISHABLE_KEY": key,
        "ORS_API_KEY": ORS_KEY,
        "OPENAI_API_KEY": OPENAI_KEY,
        "PRODUCT_COPILOT_ADAPTER": "deterministic",
    }
    for name, value in values.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("HOSTED_ENABLE_PAID_OPENAI", raising=False)
    checked = hosted.HostedSettings.from_environment()
    assert checked.supabase_publishable_key == key
    assert checked.copilot_adapter == "deterministic"
    assert checked.openai_api_key is None
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_secret_synthetic_private_key")
    with pytest.raises(ProductConfigError, match="supabase_publishable_key_invalid"):
        hosted.HostedSettings.from_environment()
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", key)
    monkeypatch.setenv("PRODUCT_COPILOT_ADAPTER", "openai")
    with pytest.raises(ProductConfigError, match="paid_openai_not_enabled"):
        hosted.HostedSettings.from_environment()


class AuthResponse:
    def __init__(self, content, status=200):
        self.content, self.status = content, status
        self.read_limits = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self, limit):
        self.read_limits.append(limit)
        return self.content[:limit]


def auth_opener(monkeypatch, response=None, error=None):
    calls = []

    class Opener:
        def open(self, request, **kwargs):
            calls.append((request, kwargs))
            if error is not None:
                raise error
            return response

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_args: Opener())
    return calls


@pytest.mark.parametrize(
    "payload,authorized",
    [
        ({"id": OWNER}, True),
        ({"id": OTHER_OWNER}, False),
        ({"id": None}, False),
        ([], False),
    ],
)
def test_supabase_auth_resolves_owner_from_bounded_server_response(settings, monkeypatch, payload, authorized):
    response = AuthResponse(json.dumps(payload).encode())
    calls = auth_opener(monkeypatch, response=response)
    assert hosted.SupabaseOwnerAuth(settings).verify(TOKEN) is authorized
    request, options = calls[0]
    assert request.full_url == SUPABASE + "/auth/v1/user"
    assert request.get_header("Authorization") == TOKEN
    assert request.get_header("Apikey") == PUBLIC_KEY
    assert options == {"timeout": 5}
    assert response.read_limits == [65_537]


@pytest.mark.parametrize("code", [401, 403, 429, 500, 503])
def test_supabase_auth_distinguishes_rejected_tokens_from_upstream_outage(settings, monkeypatch, code):
    error = urllib.error.HTTPError(SUPABASE + "/auth/v1/user", code, PRIVATE_MARKER, {}, io.BytesIO(b"private"))
    auth_opener(monkeypatch, error=error)
    auth = hosted.SupabaseOwnerAuth(settings)
    if code in {401, 403}:
        assert auth.verify(TOKEN) is False
    else:
        with pytest.raises(RuntimeError, match="hosted_auth_unavailable") as caught:
            auth.verify(TOKEN)
        assert PRIVATE_MARKER not in str(caught.value)


@pytest.mark.parametrize("bad_json", [False, True])
def test_supabase_auth_network_or_corrupt_response_is_sanitized_outage(settings, monkeypatch, bad_json):
    auth_opener(monkeypatch, response=AuthResponse(b"not JSON"), error=None if bad_json else OSError(PRIVATE_MARKER))
    with pytest.raises(RuntimeError, match="hosted_auth_unavailable") as caught:
        hosted.SupabaseOwnerAuth(settings).verify(TOKEN)
    assert PRIVATE_MARKER not in str(caught.value)


@pytest.mark.parametrize("header", ["", "Basic synthetic", "Bearer " + "x" * 8193])
def test_supabase_auth_rejects_bad_header_before_transport(settings, monkeypatch, header):
    calls = auth_opener(monkeypatch)
    assert hosted.SupabaseOwnerAuth(settings).verify(header) is False
    assert calls == []


def test_hosted_session_survives_real_postgres_restart(hosted_factory, tmp_path):
    dsn = os.environ.get("ITINERARY_TEST_POSTGRES_DSN")
    if not dsn:
        pytest.skip("explicit task-owned local PostgreSQL DSN required for hosted restart integration")
    psycopg = pytest.importorskip("psycopg")
    from psycopg.conninfo import conninfo_to_dict

    options = conninfo_to_dict(dsn)
    if (
        options.get("host") not in {"127.0.0.1", "localhost", "::1"}
        or options.get("hostaddr")
        not in {
            None,
            "127.0.0.1",
            "::1",
        }
        or options.get("service")
        or not options.get("dbname", "").startswith("itinerary_state_test_")
    ):
        pytest.fail("hosted integration requires an explicitly selected disposable local test database")
    namespace = str(uuid4())

    def connect(value):
        return psycopg.connect(value, autocommit=False, prepare_threshold=None)

    # Migration is deliberately a test setup operation, never application boot.
    with psycopg.connect(dsn, autocommit=True) as connection:
        connection.execute(
            (ROOT / "deploy/supabase/001_itinerary_state.sql").read_text(encoding="utf-8"), prepare=False
        )
    try:
        first = PostgresStateStore(tmp_path / "pg_first", dsn, namespace, connect)
        first.events = []  # ASGI observation only; not a production adapter hook.
        with hosted_factory(store=first) as bundle:
            response = bundle.client.post("/api/sessions", headers=owner_headers(bundle), json={})
            assert response.status_code == 200
            payload = response.json()
            session_id = payload["session"]["session_id"]
            token = payload["mutation_token"]
            selection = bundle.client.post(
                f"/api/sessions/{session_id}/selection",
                headers=owner_headers(bundle, **{"X-Session-Token": token}),
                json={"expected_revision": payload["session"]["revision"], "selected_day": 2},
            )
            assert selection.status_code == 200
        restarted = PostgresStateStore(tmp_path / "pg_restarted", dsn, namespace, connect)
        restarted.events = []
        with hosted_factory(store=restarted) as bundle:
            response = bundle.client.get(
                f"/api/sessions/{session_id}",
                headers=owner_headers(bundle, **{"X-Session-Token": token}),
            )
            assert response.status_code == 200
            assert response.json()["session"]["session_id"] == session_id
            assert response.json()["session"]["selected_day"] == 2
    finally:
        with connect(dsn) as connection:
            connection.execute("DELETE FROM itinerary_private.state_namespaces WHERE namespace = %s", (namespace,))


def test_public_trial_serves_visitors_without_sign_in_and_still_checks_origin(hosted_factory, settings):
    with hosted_factory(chosen_settings=replace(settings, public_trial=True)) as bundle:
        headers = {"Origin": FRONTEND, "X-Product-Build-Id": bundle.app.state.product_runtime.build_id}
        created = bundle.client.post("/api/sessions", headers=headers, json={})
        assert created.status_code == 200, created.text
        assert not bundle.auth.calls, "a public trial never asks Supabase"
        assert bundle.app.state.product_runtime.require_service().isolate_session_trips is True
        second = bundle.client.post("/api/sessions", headers=headers, json={})
        assert second.json()["session"]["trip_id"] != created.json()["session"]["trip_id"]
        assert f"sessions/{created.json()['session']['session_id']}.json" in bundle.store.durable
        foreign = bundle.client.post("/api/sessions", headers={**headers, "Origin": "https://foreign.example"}, json={})
        assert foreign.status_code == 403
        script = bundle.client.get("/static/js/deployment.js").text
        payload = json.loads(script[len("window.PRODUCT_DEPLOYMENT = ") : -2])
        assert payload["public_trial"] is True
        for secret in (DATABASE_URL, ORS_KEY, OPENAI_KEY, OWNER):
            assert secret not in script


def test_public_trial_allows_paid_calls_under_a_weekly_budget(monkeypatch):
    values = {
        "HOSTED_API_ORIGIN": API,
        "HOSTED_FRONTEND_ORIGIN": FRONTEND,
        "SUPABASE_URL": SUPABASE,
        "HOSTED_OWNER_ID": OWNER,
        "DATABASE_URL": DATABASE_URL,
        "SUPABASE_PUBLISHABLE_KEY": PUBLIC_KEY,
        "ORS_API_KEY": ORS_KEY,
        "OPENAI_API_KEY": OPENAI_KEY,
        "PRODUCT_COPILOT_ADAPTER": "openai",
        "HOSTED_ENABLE_PAID_OPENAI": "true",
        "HOSTED_PUBLIC_TRIAL": "true",
    }
    for name, value in values.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("HOSTED_OPENAI_WEEKLY_BUDGET_USD", raising=False)
    checked = hosted.HostedSettings.from_environment()
    assert checked.public_trial is True and checked.copilot_adapter == "openai"
    assert checked.openai_weekly_budget_usd == Decimal("50")
    monkeypatch.setenv("HOSTED_OPENAI_WEEKLY_BUDGET_USD", "20.5")
    assert hosted.HostedSettings.from_environment().openai_weekly_budget_usd == Decimal("20.5")
    for bad in ("0", "-1", "abc", "NaN", "5000"):
        monkeypatch.setenv("HOSTED_OPENAI_WEEKLY_BUDGET_USD", bad)
        with pytest.raises(ProductConfigError, match="hosted_openai_weekly_budget_invalid"):
            hosted.HostedSettings.from_environment()
    monkeypatch.delenv("HOSTED_OPENAI_WEEKLY_BUDGET_USD")
    monkeypatch.delenv("HOSTED_PUBLIC_TRIAL")
    assert hosted.HostedSettings.from_environment().public_trial is False


def test_a_copilot_timeout_does_not_take_the_hosted_service_down(hosted_factory):
    """A 504 outside preview (a non-streaming chat timeout) leaves no background writer."""

    def configure(bundle):
        @bundle.core.post("/api/hosted-test-copilot-timeout")
        async def timeout():
            raise HTTPException(status_code=504, detail="openai_timeout")

    with hosted_factory(configure=configure) as bundle:
        response = bundle.client.post("/api/hosted-test-copilot-timeout", headers=owner_headers(bundle))
        assert response.status_code == 504
        assert response.json() == {"detail": "openai_timeout"}
        assert not bundle.store.poisoned
        assert bundle.client.get("/api/runs", headers=owner_headers(bundle)).status_code == 200
