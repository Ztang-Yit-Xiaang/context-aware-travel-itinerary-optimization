"""Regression tests for hosted reliability fixes: poisoning, health, startup, ledger, cancellation."""

from __future__ import annotations

import asyncio
import errno
import io
import threading
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.routing import Mount

from itinerary_system.product_app import hosted
from itinerary_system.product_app import persistence as persistence_module
from itinerary_system.product_app import runtime as runtime_module
from itinerary_system.product_app.acceptance import AcceptanceError, AcceptanceStore
from itinerary_system.product_app.persistence import LocalStateLayout
from itinerary_system.product_app.service_support import CopilotServiceError
from tests.product_app import test_hosted as hosted_tests
from tests.product_app.test_w5_acceptance_store import _commit, _plan

API, ROOT, TOKEN = hosted_tests.API, hosted_tests.ROOT, hosted_tests.TOKEN
FakeAuth, FakeORS, FakeStore = hosted_tests.FakeAuth, hosted_tests.FakeORS, hosted_tests.FakeStore
owner_headers = hosted_tests.owner_headers
# The hosted boundary fixtures, bound here so pytest resolves them for this module.
hosted_factory = hosted_tests.hosted_factory
offline_network = hosted_tests.offline_network
settings = hosted_tests.settings


def _core(app):
    return next(route.app for route in app.routes if isinstance(route, Mount) and route.path == "")


def _boundary_kwargs(app):
    return next(m for m in app.user_middleware if m.cls is hosted.HostedBoundary).kwargs


def _session(bundle):
    created = bundle.client.post("/api/sessions", json={}, headers=owner_headers(bundle))
    assert created.status_code == 200, created.text
    body = created.json()
    return body["session"]["session_id"], body["mutation_token"]


def _copilot_post(bundle, session_id, token, *, stream):
    headers = owner_headers(bundle, **{"X-Session-Token": token})
    if stream:
        headers["Accept"] = "text/event-stream"
    payload = {"expected_revision": 0, "client_message_id": "client_message_" + "a" * 32, "message": "hi"}
    return bundle.client.post(f"/api/sessions/{session_id}/copilot/messages", json=payload, headers=headers)


@pytest.fixture
def frozen_build(monkeypatch):
    fingerprint = runtime_module.product_build_id(ROOT)
    monkeypatch.setattr(runtime_module, "product_build_id", lambda _root: fingerprint)


def _hosted_app(settings, store, reports=None):
    return hosted.create_hosted_app(
        settings=settings,
        repository_root=ROOT,
        state_root=store.state_root,
        store=store,
        auth=FakeAuth(),
        router=FakeORS(),
        on_owner_poisoned=(lambda: reports.append(True)) if reports is not None else (lambda: None),
    )


# 1. An unexpected exception inside a Copilot stream poisons the scope like a 500.


def test_stream_unexpected_exception_poisons_instead_of_committing_partial_state(hosted_factory):
    with hosted_factory() as bundle:
        session_id, token = _session(bundle)
        service = bundle.app.state.product_runtime.service

        async def broken(**_kwargs):
            (bundle.cache / "half_written_turn.json").write_text('{"partial":true}', encoding="utf-8")
            raise KeyError("programming error after a partial write")

        service.interpret_copilot_message = broken
        response = _copilot_post(bundle, session_id, token, stream=True)
        assert response.status_code == 503
        assert response.json() == {"detail": "hosted_state_unavailable"}
        assert bundle.store.poisoned
        assert "half_written_turn.json" not in bundle.store.durable
        assert bundle.owner_poison_reports == [True]


def test_stream_expected_service_error_still_commits_without_poisoning(hosted_factory):
    with hosted_factory() as bundle:
        session_id, token = _session(bundle)
        service = bundle.app.state.product_runtime.service

        async def refused(**_kwargs):
            (bundle.cache / "handled_turn.json").write_text('{"handled":true}', encoding="utf-8")
            raise CopilotServiceError("copilot_outcome_unknown", 409)

        service.interpret_copilot_message = refused
        response = _copilot_post(bundle, session_id, token, stream=True)
        assert response.status_code == 200
        assert "copilot_outcome_unknown" in response.text
        assert not bundle.store.poisoned
        assert bundle.store.durable["handled_turn.json"] == b'{"handled":true}'


# 2. /healthz answers from memory and never queues behind the serial lock.


def test_healthz_answers_while_a_slow_request_holds_the_serial_lock(tmp_path, settings, frozen_build):
    store = FakeStore(tmp_path / "cache")
    app = _hosted_app(settings, store)
    entered, release = asyncio.Event(), asyncio.Event()

    @_core(app).get("/api/hosted-test-slow")
    async def slow():
        entered.set()
        await release.wait()  # e.g. a model call awaiting its timeout
        return {"ok": True}

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url=API) as client:
            headers = {"Authorization": TOKEN, "X-Product-Build-Id": app.state.product_runtime.build_id}
            slow_request = asyncio.create_task(client.get("/api/hosted-test-slow", headers=headers))
            await asyncio.wait_for(entered.wait(), 10)
            try:
                health = await asyncio.wait_for(client.get("/healthz"), 5)
            finally:
                release.set()
            assert (await slow_request).status_code == 200
            return health

    health = asyncio.run(scenario())
    assert health.status_code == 200
    assert health.json() == {
        "product_id": runtime_module.PRODUCT_ID,
        "build_id": app.state.product_runtime.build_id,
        "status": "ready",
    }
    # The lock was busy, so the deep probe was skipped rather than queued.
    assert "probe" not in store.events


def test_healthz_deep_probe_runs_at_most_once_per_interval(hosted_factory, monkeypatch):
    monkeypatch.setattr(hosted, "HEALTH_PROBE_INTERVAL_SECONDS", 3600.0)
    with hosted_factory() as bundle:
        for _ in range(5):
            assert bundle.client.get("/healthz").status_code == 200
        assert bundle.store.events.count("probe") == 1
        monkeypatch.setattr(hosted, "HEALTH_PROBE_INTERVAL_SECONDS", 0.0)
        assert bundle.client.get("/healthz").status_code == 200
        assert bundle.store.events.count("probe") == 2


def test_healthz_reports_a_poisoned_store_without_probing(hosted_factory):
    with hosted_factory() as bundle:
        bundle.store.poisoned = True
        response = bundle.client.get("/healthz")
        assert response.status_code == 503
        assert response.json()["status"] == "unavailable"
        assert "probe" not in bundle.store.events
        assert bundle.owner_poison_reports == [True]


# 3. Startup over restored state commits nothing.


def test_state_metadata_is_not_rewritten_on_a_second_initialize(tmp_path, monkeypatch):
    stamps = iter(f"2026-12-12T00:00:0{n}+00:00" for n in range(10))
    monkeypatch.setattr(persistence_module, "utc_now", lambda: next(stamps))
    layout = LocalStateLayout(tmp_path / "state")
    assert layout.initialize().ready
    before = layout.state_path.read_bytes()
    assert LocalStateLayout(tmp_path / "state").initialize().ready
    assert layout.state_path.read_bytes() == before


def test_hosted_restart_over_restored_state_changes_no_committed_file(tmp_path, settings, frozen_build):
    # The PostgreSQL store bumps its revision exactly when a committed file's bytes change
    # (see test_postgres_state). FakeStore records those bytes without a database, so this
    # also runs where a sync client briefly hard-links files in the test directory.
    def boot(store):
        with TestClient(_hosted_app(settings, store), base_url=API, raise_server_exceptions=False) as client:
            assert client.get("/healthz").status_code == 200
        assert not store.poisoned
        return dict(store.durable)

    first = boot(FakeStore(tmp_path / "first_boot"))
    assert "state.json" in first
    # A deploy overlap restores the same state into a fresh disk cache and starts again.
    second = FakeStore(tmp_path / "second_boot")
    for relative, content in first.items():
        destination = second.state_root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
    assert boot(second) == first


# 4. A part-way ledger write can never leave a torn line behind.


def test_failed_ledger_append_leaves_the_previous_ledger_intact(tmp_path, monkeypatch):
    store = AcceptanceStore(tmp_path)
    first_child = replace(_plan("plan_child", parent_plan_id="plan_original"), sequence=("poi_b", "poi_a"))
    first = _commit(store, selected_plan=first_child)
    ledger = store._ledger_path("trip_demo")
    before = ledger.read_bytes()

    real_open = io.open

    class TornWrite:
        def __init__(self, handle):
            self.handle = handle

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            self.handle.close()

        def write(self, data):
            self.handle.write(data[: len(data) // 2])
            self.handle.flush()
            raise OSError(errno.ENOSPC, "No space left on device")

        def __getattr__(self, name):
            return getattr(self.handle, name)

    def failing_open(file, mode="r", *args, **kwargs):
        handle = real_open(file, mode, *args, **kwargs)
        if Path(file).parent == ledger.parent and any(flag in mode for flag in "awx+"):
            return TornWrite(handle)
        return handle

    pointer = first.pointer
    second_child = replace(_plan("plan_child_two", parent_plan_id="plan_child"), sequence=("poi_a", "poi_b"))
    monkeypatch.setattr(io, "open", failing_open)
    with pytest.raises(AcceptanceError) as failure:
        store.commit(
            trip_id="trip_demo",
            run_id="run_demo",
            session_id="session_demo",
            session_revision_before=4,
            expected_pointer_revision=pointer["revision"],
            expected_plan_id=pointer["accepted_plan_id"],
            expected_plan_content_hash=pointer["accepted_plan_content_hash"],
            decision_type="accept_repair",
            idempotency_key="acceptance-key-0002",
            selected_plan=second_child.to_record(include_content_hash=True),
            snapshot=None,
            proposal_identity=None,
        )
    monkeypatch.setattr(io, "open", real_open)
    assert (failure.value.code, failure.value.status_code) == ("acceptance_transaction_failed", 503)
    # What a hosted store would commit now: the whole previous ledger, no torn line, no leftovers.
    assert ledger.read_bytes() == before
    assert sorted(path.name for path in ledger.parent.iterdir()) == ["ledger.jsonl"]
    # The prepared transaction then recovers normally on the next read.
    history = store.history("trip_demo")
    assert [row["idempotency_key"] for row in history] == ["acceptance-key-0001", "acceptance-key-0002"]


# 5. A cancelled guest build waits for its thread before deleting the directory.


def test_cancelled_guest_build_keeps_its_directory_until_the_thread_finishes(
    tmp_path, settings, frozen_build, monkeypatch
):
    store = FakeStore(tmp_path / "owner")
    app = _hosted_app(replace(settings, allow_signup=True), store)
    guest_workspace = _boundary_kwargs(app)["guest_workspace"]
    started, finished = threading.Event(), threading.Event()
    seen = SimpleNamespace(cache=None, wrote=None)

    def slow_build(_settings, _root, cache, **_kwargs):
        seen.cache = cache
        started.set()
        time.sleep(0.5)
        try:
            (cache / "late.json").write_text("{}", encoding="utf-8")
            seen.wrote = True
        except OSError:
            seen.wrote = False
        finally:
            finished.set()
        return SimpleNamespace(), FakeStore(cache), None

    monkeypatch.setattr(hosted, "_hosted_workspace", slow_build)

    async def acquire():
        async with guest_workspace("7a6ca9bd-cdb9-4e2f-87fe-e1fb1e08cc36"):
            pytest.fail("cancelled request was granted a workspace")

    async def scenario():
        task = asyncio.create_task(acquire())
        while not started.is_set():
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The cancellation reached the caller only after the build thread had finished.
        assert finished.is_set()

    asyncio.run(scenario())
    assert finished.wait(5)
    # The directory still existed when the build thread wrote its last file.
    assert seen.wrote is True


# 6. Cancellation: the body finishes before rollback, and the owner poison hook still runs.


def test_cancelled_transaction_waits_for_the_body_before_rolling_back(tmp_path):
    store = FakeStore(tmp_path / "cache")
    store.restore()

    async def scenario():
        body_started = asyncio.Event()

        async def body():
            (store.state_root / "uncommitted.json").write_text("{}", encoding="utf-8")
            body_started.set()
            try:
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0.2)  # Cleanup that still writes after the cancellation.
                store.events.append("body_finished")

        task = asyncio.create_task(hosted.run_in_store_transaction(store, body))
        await asyncio.wait_for(body_started.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.4)

    asyncio.run(scenario())
    assert store.poisoned
    assert "uncommitted.json" not in store.durable
    assert store.events.index("body_finished") < store.events.index("rollback")


def test_cancelled_owner_request_still_reports_the_poisoned_store(tmp_path, settings, frozen_build):
    store, reports = FakeStore(tmp_path / "cache"), []
    app = _hosted_app(settings, store, reports)
    entered = asyncio.Event()

    @_core(app).post("/api/hosted-test-hang")
    async def hang():
        entered.set()
        await asyncio.Event().wait()

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url=API) as client:
            headers = {"Authorization": TOKEN, "X-Product-Build-Id": app.state.product_runtime.build_id}
            request = asyncio.create_task(client.post("/api/hosted-test-hang", headers=headers))
            await asyncio.wait_for(entered.wait(), 10)
            request.cancel()
            with pytest.raises(asyncio.CancelledError):
                await request

    asyncio.run(scenario())
    assert store.poisoned
    assert reports == [True]


# 7. Copilot conversation-store work runs in worker threads, not on the event loop.


def test_copilot_turn_file_work_runs_off_the_event_loop(hosted_factory, monkeypatch):
    with hosted_factory() as bundle:
        session_id, token = _session(bundle)
        service = bundle.app.state.product_runtime.service
        on_loop: dict[str, list[bool]] = {}

        def observe(owner, name):
            original = getattr(owner, name)

            def wrapper(*args, **kwargs):
                try:
                    asyncio.get_running_loop()
                except RuntimeError:
                    on_loop.setdefault(name, []).append(False)
                else:
                    on_loop.setdefault(name, []).append(True)
                return original(*args, **kwargs)

            monkeypatch.setattr(owner, name, wrapper)

        for name in ("reserve_dispatch", "finish_dispatch", "append_turn", "dispatch_record"):
            observe(service.conversations, name)
        observe(service.workspace, "authenticate")
        response = _copilot_post(bundle, session_id, token, stream=False)
        assert response.status_code == 200, response.text
        assert {"reserve_dispatch", "finish_dispatch", "append_turn", "authenticate"} <= on_loop.keys()
        assert not any(flag for flags in on_loop.values() for flag in flags), on_loop
