"""Hosted state stays inside the store's hard limits (8 MiB a file, 64 MiB a namespace).

A commit over a limit poisons the store and restarts the process, and the next write fails the
same way. These cases cover the paths that used to get there: a whole-trip preview that copied
every road polyline, previews that were never deleted, and edits after an accepted replan.
"""

from __future__ import annotations

import json
import math
import tempfile
import urllib.parse
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from itinerary_system.product_app import postgres_state
from itinerary_system.product_app import trip_replanner as replanner
from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.official_travel import OFFICIAL_URLS
from itinerary_system.product_app.persistence import LocalStateLayout
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.routing_runtime import RuntimeRoutingService
from itinerary_system.product_app.service import ProductService
from itinerary_system.product_app.trip_planning import IndividualizedTripParameters
from tests.product_app import test_hosted as hosted_tests
from tests.product_app.test_postgres_state import Database, store_at, write

ROOT = Path(__file__).resolve().parents[2]
hosted_factory = hosted_tests.hosted_factory
offline_network = hosted_tests.offline_network
settings = hosted_tests.settings


def _metres(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (*a, *b))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 12_742_000 * math.asin(math.sqrt(h))


class _StraightRoads:
    """An offline OSRM-shaped transport: straight 21-point roads at 27 m/s, 10% longer than the crow flies."""

    distance_factor = 1.1

    def fetch(self, url, **_kwargs):
        path = urllib.parse.urlsplit(url).path
        operation = path.split("/")[1]
        points = [tuple(reversed([float(x) for x in c.split(",")])) for c in path.split("/")[-1].split(";")]
        if operation == "nearest":
            return {"code": "Ok", "waypoints": [{"location": [points[0][1], points[0][0]], "distance": 1.0}]}
        if operation == "route":
            a, b = points
            distance = max(_metres(a, b) * self.distance_factor, 1)
            line = [[a[1] + (b[1] - a[1]) * i / 20, a[0] + (b[0] - a[0]) * i / 20] for i in range(21)]
            return {
                "code": "Ok",
                "routes": [
                    {
                        "distance": distance,
                        "duration": distance / 27,
                        "geometry": {"type": "LineString", "coordinates": line},
                    }
                ],
                "waypoints": [{"distance": 1.0, "location": line[0]}, {"distance": 1.0, "location": line[-1]}],
            }
        table = [
            [max(_metres(a, b) * self.distance_factor, 1) if i != j else 0 for j, b in enumerate(points)]
            for i, a in enumerate(points)
        ]
        located = [{"distance": 1.0, "location": [p[1], p[0]]} for p in points]
        return {
            "code": "Ok",
            "distances": table,
            "durations": [[x / 27 for x in row] for row in table],
            "sources": located,
            "destinations": located,
        }


def _open_official_sources(
    *, big_sur, hearst, channel_islands=False, redwood=False, yosemite=False, visitor_access=False, highway=False
):
    names = (["big_sur_park"] if big_sur else []) + (["highway_1"] if big_sur or visitor_access or highway else [])
    names += ["hearst_castle"] if hearst else []
    assert not (channel_islands or redwood or yosemite or visitor_access)
    return [
        {
            "source_id": name,
            "url": OFFICIAL_URLS[name],
            "retrieved_at": datetime.now(UTC).isoformat(),
            "body_sha256": "0" * 64,
            "excerpt": "",
            "source_dates": [],
            "scope": "",
            "status": "retrieved",
            "park_access": "open",
            "big_sur_highway_closure": False,
            "private_vehicle_to_castle": None,
        }
        for name in names
    ]


def _replan(*, historical=False):
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _open_official_sources)
        if historical:
            # Recreate the exact eight-day route saved before stay-put days.
            # Keep all its real move targets, including both optional visits.
            solve = replanner.solve_trip

            def replay(**kwargs):
                nights = [
                    kwargs["start"],
                    "hotel_zephyr_san_francisco",
                    "best_western_yosemite_way_station",
                    "yosemite_southgate_hotel",
                    *["hotel_milo_santa_barbara"] * 3,
                    "the_line_la",
                    kwargs["end"],
                ]
                rows = [
                    ["golden_gate_bridge"],
                    ["stanford_university_main_quad"],
                    ["yosemite_national_park"],
                    ["kings_canyon_national_park", "sequoia_national_park"],
                    ["stearns_wharf"],
                    ["santa_barbara_county_courthouse"],
                    ["griffith_observatory"],
                    ["hollywood_walk_of_fame"],
                ]
                kwargs["fixed_days"] = [
                    {"day": d, "start_anchor_id": nights[d - 1], "stop_ids": ids, "end_anchor_id": nights[d]}
                    for d, ids in enumerate(rows, 1)
                ]
                return solve(**kwargs)

            patch.setattr(replanner, "solve_trip", replay)
        service = ProductService(
            ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
            Path(tempfile.mkdtemp(prefix="storage-bounds-")),
            copilot=DeterministicCopilotAdapter(),
        )
        session, _token, _view = service.create_session(service.registry.default.run_id)
        compiler = service.compiler_for_session(session)
        compiler.planning_router = RuntimeRoutingService(base_url="http://127.0.0.1:5000", transport=_StraightRoads())
        parameters = IndividualizedTripParameters(total_days=8, pace="active")
        compiled = compiler.compile(
            [{"type": "replan_trip", "target": "trip", "parameters": parameters.model_dump()}],
            accepted_plan_id=compiler.parent_plan_id,
        )
        bundle = compiled.runtime_execution["planning_bundle"]
        return compiler, compiled, bundle


@pytest.fixture(scope="module")
def accepted_replan():
    return _replan()


@pytest.fixture(scope="module")
def historical_replan():
    return _replan(historical=True)


def _day_pairs(plan, start_by_day, end_by_day):
    pairs = set()
    for row in plan["ordered_days"]:
        path = [start_by_day[row["day"]], *row["stop_ids"], end_by_day[row["day"]]]
        pairs.update(zip(path, path[1:], strict=False))
    return pairs


def test_whole_trip_preview_keeps_polylines_only_for_the_original_and_chosen_routes(accepted_replan):
    compiler, compiled, bundle = accepted_replan
    assert compiled.state == "eligible"
    # Before the fix every unused pair kept its polyline: 75 MB for this preview on disk.
    assert len(json.dumps(bundle, separators=(",", ":"))) < postgres_state.MAX_FILE_BYTES // 4
    _, parent_days, _ = compiler._runtime_inputs()
    allowed = _day_pairs(compiler.parent_plan, parent_days.start_anchor_by_day, parent_days.end_anchor_by_day)
    allowed |= {(day["start_anchor_id"], day["end_anchor_id"]) for day in bundle["days"] if not day["stop_ids"]} | {
        pair
        for day in bundle["days"]
        for path in [[day["start_anchor_id"], *day["stop_ids"], day["end_anchor_id"]]]
        for pair in zip(path, path[1:], strict=False)
    }
    drawn = {
        (cell["origin_id"], cell["destination_id"])
        for cell in bundle["route_matrix"]["cells"]
        if len(cell.get("geometry") or ()) >= 2
    }
    assert drawn <= allowed
    assert len(drawn) < len(bundle["route_matrix"]["cells"]) / 4


@pytest.mark.parametrize(
    ("stop", "day"),
    [("hollywood_walk_of_fame", 6), ("santa_barbara_county_courthouse", 7), ("griffith_observatory", 6)],
)
def test_moving_a_stop_after_an_accepted_replan_routes_the_new_legs_instead_of_failing(historical_replan, stop, day):
    compiler, compiled, bundle = historical_replan
    child = compiler.for_parent(compiled.child_plan, planning_bundle=bundle)
    # These moves used to raise IndexError (HTTP 500) on a leg the plan had only a table time for.
    moved = child.compile(
        [{"type": "set_stop_day", "target": stop, "parameters": {"day": day}}],
        accepted_plan_id=child.parent_plan_id,
    )
    # Each of these moves fits the trip's rules on the offline roads: the outcome is known.
    assert moved.state == "eligible" and moved.child_plan["day_assignments"][stop] == day
    legs = {(leg["origin_id"], leg["destination_id"]) for leg in moved.route_legs}
    _, days, _ = child._runtime_inputs()
    # A day with no stop that starts and ends at one hotel has no road to drive.
    required = {
        pair
        for pair in _day_pairs(moved.child_plan, days.start_anchor_by_day, days.end_anchor_by_day)
        if pair[0] != pair[1]
    }
    assert legs == required and len(legs) >= 16
    before = _day_pairs(compiled.child_plan, days.start_anchor_by_day, days.end_anchor_by_day)
    new = legs - before
    # The move creates roads the accepted plan never drove; each one is drawn, not only timed.
    assert new and any(stop in pair for pair in new)
    cells = {(c["origin_id"], c["destination_id"]): c for c in moved.source_bundle.route_matrix["cells"]}
    for pair in sorted(legs):
        cell = cells[pair]
        assert len(cell.get("geometry") or ()) >= 2 and cell["duration_s"] > 0 and cell["distance_m"] > 0, pair


def test_current_replan_drives_every_required_leg_and_never_draws_a_stay(accepted_replan):
    compiler, compiled, bundle = accepted_replan
    child = compiler.for_parent(compiled.child_plan, planning_bundle=bundle)
    _, days, _ = child._runtime_inputs()
    required = _day_pairs(compiled.child_plan, days.start_anchor_by_day, days.end_anchor_by_day)
    legs = {(leg["origin_id"], leg["destination_id"]) for leg in compiled.route_legs}
    assert legs == {(u, v) for u, v in required if u != v}
    assert legs and len(legs) == len(compiled.route_legs)
    assert all(u != v for u, v in legs)
    cells = {(c["origin_id"], c["destination_id"]): c for c in bundle["route_matrix"]["cells"]}
    for pair in legs:
        cell = cells[pair]
        assert len(cell["geometry"]) >= 2 and cell["duration_s"] > 0 and cell["distance_m"] > 0


@pytest.mark.parametrize("schema", ["trip-planning-bundle-v1", "product-edit-route-evidence-v1"])
def test_trip_request_files_are_written_without_indentation(tmp_path, schema):
    path = tmp_path / "trip_plans" / "request.json"
    LocalStateLayout._atomic_json_write(path, {"schema_version": schema, "rows": [[1, 2]] * 50})
    assert "\n " not in path.read_text(encoding="utf-8")


def test_reclaim_keeps_only_trip_requests_that_a_live_proposal_names(tmp_path, monkeypatch):
    service = ProductService(
        ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
        tmp_path,
        copilot=DeterministicCopilotAdapter(),
    )
    kept = {"runtime_execution": {"planning_bundle": {"request_id": "trip_request_keep"}}}
    monkeypatch.setattr(service.workspace, "reclaim_idle_sessions", lambda **_rules: [kept, {"state": "eligible"}])
    plans = tmp_path / "trip_plans"
    for name in ("keep", "unused", "accepted_elsewhere"):
        write(plans, f"{name}.json", b"{}")
    service.reclaim_storage()
    assert sorted(path.name for path in plans.iterdir()) == ["keep.json"]


def _idle(service, session, hours):
    """Set a session's last use back, as if its visitor had been away."""
    snapshots = service.workspace._snapshots
    with snapshots.locked():
        saved = snapshots.load(session.session_id)
        saved.last_accessed_at = (datetime.now(UTC) - timedelta(hours=hours)).isoformat()
        snapshots.save(saved)


def _plain_service(root, **runtime):
    from types import SimpleNamespace

    return ProductService(
        ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
        root,
        copilot=DeterministicCopilotAdapter(),
        **(
            {"runtime_config": SimpleNamespace(routing_base_url=None, copilot_adapter="deterministic", **runtime)}
            if runtime
            else {}
        ),
    )


def _saved_snapshot(service, session, number):
    store = service.acceptance
    pointer = store.load_pointer(session.trip_id)
    plan = store.plan_repository.load(pointer["accepted_plan_id"]).to_record(include_content_hash=True)
    decision = store.commit(
        trip_id=session.trip_id,
        run_id=session.run_id,
        session_id=session.session_id,
        session_revision_before=number,
        expected_pointer_revision=pointer["revision"],
        expected_plan_id=pointer["accepted_plan_id"],
        expected_plan_content_hash=pointer["accepted_plan_content_hash"],
        decision_type="keep_original",
        idempotency_key=f"storage-snapshot-{number}",
        selected_plan=plan,
        snapshot={"diff": {"notes": "海岸 🏖 " * 16000}},
        proposal_identity=None,
    ).decision
    return store._snapshot_path(decision["decision_id"])


def test_trial_pressure_recovers_exact_snapshot_bytes_and_stops_once_below_the_mark(tmp_path):
    import base64
    import zlib

    service = _plain_service(tmp_path, isolate_session_trips=True)
    session = service.create_session(service.registry.default.run_id)[0]
    first, second = [_saved_snapshot(service, session, i) for i in range(2)]
    before = {p: p.read_bytes() for p in (first, second)}
    store = service.acceptance
    pointer, ledger = store.load_pointer(session.trip_id), store.history(session.trip_id)
    service.reclaim_storage(enough=lambda: True)
    assert all(p.read_bytes() == raw for p, raw in before.items())
    service.reclaim_storage(enough=lambda: first.stat().st_size < len(before[first]))
    assert second.read_bytes() == before[second]
    envelope = json.loads(first.read_bytes())
    assert envelope["schema_version"] == "compressed-acceptance-snapshot-v1"
    assert zlib.decompress(base64.b64decode(envelope["zlib_base64"])) == before[first]
    packed = first.read_bytes()
    assert len(packed) < len(before[first])
    service.reclaim_storage(enough=lambda: False)
    assert first.read_bytes() == packed and second.stat().st_size < len(before[second])
    restarted = _plain_service(tmp_path, isolate_session_trips=True)
    assert restarted.acceptance.history(session.trip_id) == ledger
    assert restarted.acceptance.load_pointer(session.trip_id) == pointer
    assert session.trip_id in restarted.workspace.live_trip_ids()
    assert all(restarted.acceptance.load_snapshot(path.stem) == json.loads(data) for path, data in before.items())


def test_pressure_skips_private_snapshots_pending_transactions_and_unbound_evidence(tmp_path):
    from itinerary_system.product_app.acceptance import _content_hash

    private = _plain_service(tmp_path / "private")
    account = private.create_session(private.registry.default.run_id)[0]
    saved = _saved_snapshot(private, account, 0)
    account_bytes = saved.read_bytes()
    private.reclaim_storage(enough=lambda: False)
    assert saved.read_bytes() == account_bytes

    service = _plain_service(tmp_path / "trial", isolate_session_trips=True)
    session = service.create_session(service.registry.default.run_id)[0]
    store = service.acceptance
    path = _saved_snapshot(service, session, 0)
    raw = path.read_bytes()
    pending = store._transaction_path(session.trip_id)
    pending.write_bytes(b"{}")
    service.reclaim_storage(enough=lambda: False)
    assert path.read_bytes() == raw and pending.read_bytes() == b"{}"
    pending.unlink()
    detached = path.with_name("decision_" + "1" * 32 + ".json")
    detached.write_bytes(raw)
    data = json.loads(raw)
    data.pop("content_hash")
    data["diff"]["notes"] += "changed"
    data["content_hash"] = _content_hash(data)
    path.write_bytes(json.dumps(data, ensure_ascii=False).encode())
    mismatch = path.read_bytes()
    assert store.load_snapshot(path.stem) == data
    service.reclaim_storage(enough=lambda: False)
    assert path.read_bytes() == mismatch and detached.read_bytes() == raw
    path.write_bytes(raw)
    service.reclaim_storage(enough=lambda: False)
    assert path.read_bytes() != raw and detached.read_bytes() == raw


def test_snapshot_compaction_write_failure_keeps_the_original_bytes(tmp_path, monkeypatch):
    service = _plain_service(tmp_path, isolate_session_trips=True)
    session = service.create_session(service.registry.default.run_id)[0]
    path = _saved_snapshot(service, session, 0)
    raw = path.read_bytes()
    replace = LocalStateLayout._replace_with_transient_retry

    def fail(source, destination):
        if destination == path:
            raise OSError("disk full")
        return replace(source, destination)

    monkeypatch.setattr(LocalStateLayout, "_replace_with_transient_retry", staticmethod(fail))
    with pytest.raises(OSError, match="disk full"):
        service.reclaim_storage(enough=lambda: False)
    assert path.read_bytes() == raw and list(path.parent.iterdir()) == [path]
    assert service.acceptance.load_snapshot(path.stem) == json.loads(raw)


def test_reclaim_deletes_idle_empty_sessions_oldest_first_until_there_is_room(tmp_path):
    service = _plain_service(tmp_path)
    run = service.registry.default.run_id
    oldest, older, recent = (service.create_session(run)[0] for _ in range(3))
    _idle(service, oldest, 5)
    _idle(service, older, 3)
    # Room after one deletion: the cleanup stops there and the next-oldest session stays.
    service.reclaim_storage(enough=lambda: len(service.workspace._sessions) <= 2)
    assert oldest.session_id not in service.workspace._sessions
    assert {older.session_id, recent.session_id} <= set(service.workspace._sessions)
    # Still short of room: every idle session that holds nothing goes; the one in use stays.
    service.reclaim_storage(enough=lambda: False)
    assert set(service.workspace._sessions) == {recent.session_id}
    assert not list((tmp_path / "sessions").glob(f"{older.session_id}*"))


def test_reclaim_with_room_after_the_caches_leaves_every_session(tmp_path):
    service = _plain_service(tmp_path)
    idle, _token, _view = service.create_session(service.registry.default.run_id)
    _idle(service, idle, 5)
    write(tmp_path / "trip_plans", "unused.json", b"{}")
    service.reclaim_storage(enough=lambda: True)
    assert idle.session_id in service.workspace._sessions
    assert not list((tmp_path / "trip_plans").iterdir())


def test_reclaim_keeps_an_idle_session_that_has_a_draft_or_a_chat(tmp_path):
    from tests.product_app.test_conversations import turn

    service = _plain_service(tmp_path)
    run = service.registry.default.run_id
    drafting, chatting, empty = (service.create_session(run)[0] for _ in range(3))
    domain = service.draft_domain(drafting)
    service.workspace.add_operation(
        drafting,
        {
            "type": "keep_stop",
            "target": "golden_gate_bridge",
            "parameters": {},
            "source": "test",
            "expected_revision": drafting.revision,
        },
        valid_stop_ids=service.valid_stops(run, trip_id=drafting.trip_id),
        parent_stop_ids=domain.pop("parent_targets"),
        **domain,
    )
    chatting = service.workspace.get(chatting.session_id)
    service.conversations.append_turn(chatting.conversation_id, chatting.session_id, turn())
    for session in (drafting, chatting, empty):
        _idle(service, session, 5)
    service.reclaim_storage(enough=lambda: False)
    assert set(service.workspace._sessions) == {drafting.session_id, chatting.session_id}


def test_store_reports_committed_usage(tmp_path):
    database = Database()
    database.seed({"sessions/a.json": b"x" * 10, "trip_plans/b.json": b"y" * 30})
    store = store_at(tmp_path, database)
    store.restore()
    assert store.usage == (2, 40)
    with store.transaction():
        write(store.state_root, "trip_plans/c.json", b"z" * 5)
        (store.state_root / "trip_plans/b.json").unlink()
    assert store.usage == (2, 15)


def test_a_cancelled_request_waits_for_the_cleanup_thread_before_its_transaction_ends(tmp_path):
    import asyncio
    import threading

    from itinerary_system.product_app import hosted

    started, release, order = threading.Event(), threading.Event(), []

    class Cleanup:
        def reclaim_storage(self, *, enough):
            started.set()
            release.wait(30)
            order.append("cleanup finished")

    store = hosted_tests.FakeStore(tmp_path / "cache")
    store.restore()

    async def scenario():
        task = asyncio.ensure_future(hosted.reclaim_store(Cleanup(), store))
        await asyncio.to_thread(started.wait, 30)
        task.cancel()
        for _ in range(50):  # Let the cancellation reach the transaction; no timed wait.
            await asyncio.sleep(0)
        order.append("released")
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    # The transaction used to roll back while the thread was still deleting files.
    assert order == ["released", "cleanup finished"]
    assert store.events[-1] == "rollback"
    assert store.events.index("rollback") == len(store.events) - 1


class _NearlyFullStore(hosted_tests.FakeStore):
    def __init__(self, state_root, size):
        super().__init__(state_root)
        self.size = size

    @property
    def usage(self):
        return (10, self.size)


def test_guest_can_enter_after_routing_responses_expire_without_another_provider_call(
    hosted_factory, tmp_path, settings
):
    from dataclasses import replace

    from tests.product_app import test_ors_runtime as ors

    class Store(_NearlyFullStore):
        @property
        def usage(self):
            return 10, self.size + sum(path.stat().st_size for path in cache.glob("ors-*.json"))

    cache = tmp_path / "cache" / "routing_ors"
    store = Store(cache.parent, 0)
    with hosted_factory(store=store, chosen_settings=replace(settings, public_trial=True)) as bundle:
        headers = hosted_tests.owner_headers(bundle)
        del headers["Authorization"]
        clock = [1_800_000_000.0]
        transport = ors.FakeTransport(ors.route_payload())
        router = ors.service(cache, transport, clock)
        bundle.app.state.product_runtime.service._planning_router = router
        old = router.route(ors.LEG)
        expired = cache / f"ors-{old.query_hash}.json"
        clock[0] += 1
        transport.payload = ors.snap_payload()
        router.nearest("a", ors.A)
        kept = {p: p.read_bytes() for p in cache.glob("ors-*.json") if p != expired}
        assert len(kept) == 2 and cache / "ors-budget.json" in kept
        # The fresh entry is exactly on the TTL boundary. Restoring from Postgres renews file mtimes.
        clock[0] += router.cache_ttl_seconds
        store.size = int(postgres_state.MAX_TOTAL_BYTES * 0.85) - sum(map(len, kept.values()))
        response = bundle.client.post("/api/sessions", json={}, headers=headers)
        assert response.status_code == 200, response.text
        assert not expired.exists() and all(p.read_bytes() == data for p, data in kept.items())
        router.nearest("a", ors.A)
        assert len(transport.calls) == 2


def _with_reclaim(monkeypatch, store, freed_to):
    calls = []

    def reclaim(_service, *, enough=None):
        calls.append(True)
        if freed_to is not None:
            store.size = freed_to

    monkeypatch.setattr(ProductService, "reclaim_storage", reclaim)
    return calls


def test_near_the_limit_the_hosted_app_frees_space_before_a_write(hosted_factory, tmp_path, monkeypatch):
    store = _NearlyFullStore(tmp_path / "cache", int(postgres_state.MAX_TOTAL_BYTES * 0.9))
    calls = _with_reclaim(monkeypatch, store, freed_to=1024)
    with hosted_factory(store=store) as bundle:
        response = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
        assert response.status_code == 200, response.text
        assert calls == [True]
        assert not store.poisoned and not bundle.owner_poison_reports


def test_a_full_store_refuses_writes_without_restarting(hosted_factory, tmp_path, monkeypatch):
    store = _NearlyFullStore(tmp_path / "cache", int(postgres_state.MAX_TOTAL_BYTES * 0.9))
    calls = _with_reclaim(monkeypatch, store, freed_to=None)
    with hosted_factory(store=store) as bundle:
        response = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
        assert response.status_code == 503
        assert response.json() == {"detail": "hosted_state_capacity"}
        assert calls == [True]
        assert not store.poisoned and not bundle.owner_poison_reports
        store.size = 1024
        retried = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
        assert retried.status_code == 200, retried.text


@pytest.mark.parametrize("fraction", [0.75, 0.85])
@pytest.mark.parametrize("limit", ["files", "bytes"])
def test_a_storage_mark_is_passed_only_above_it(fraction, limit):
    from types import SimpleNamespace

    from itinerary_system.product_app import hosted

    files_mark = int(postgres_state.MAX_FILES * fraction)
    bytes_mark = int(postgres_state.MAX_TOTAL_BYTES * fraction)
    at_mark = SimpleNamespace(usage=(files_mark, bytes_mark))
    over = SimpleNamespace(usage=(files_mark + (limit == "files"), bytes_mark + (limit == "bytes")))
    assert not hosted._storage_above(at_mark, fraction)
    assert hosted._storage_above(over, fraction)


def test_the_cleanup_runs_at_most_once_a_minute_for_a_store(hosted_factory, tmp_path, monkeypatch):
    from itinerary_system.product_app import hosted

    store = _NearlyFullStore(tmp_path / "cache", int(postgres_state.MAX_TOTAL_BYTES * 0.8))
    calls = _with_reclaim(monkeypatch, store, freed_to=None)
    clock = [1000.0]
    monkeypatch.setattr(hosted.time, "monotonic", lambda: clock[0])
    with hosted_factory(store=store) as bundle:
        for seconds, expected in ((0.0, 1), (59.0, 1), (60.0, 2), (61.0, 2)):
            clock[0] = 1000.0 + seconds
            response = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
            # Between the two marks the write itself still goes through.
            assert response.status_code == 200, response.text
            assert len(calls) == expected, seconds


@pytest.mark.parametrize("recoverable", [True, False], ids=["stale-preview", "still-in-use"])
def test_write_crossing_the_refusal_mark_can_reclaim_once_during_cooldown(
    hosted_factory, tmp_path, monkeypatch, recoverable
):
    from itinerary_system.product_app import hosted

    stale = tmp_path / "cache" / "trip_plans" / "discarded.json"

    class Store(_NearlyFullStore):
        @property
        def usage(self):
            # Simulate the byte cost only. The real service must remove the file.
            return 10, self.size + (postgres_state.MAX_TOTAL_BYTES // 10 if stale.exists() else 0)

    store = Store(tmp_path / "cache", int(postgres_state.MAX_TOTAL_BYTES * 0.8))
    clock = [1000.0]
    monkeypatch.setattr(hosted.time, "monotonic", lambda: clock[0])
    with hosted_factory(store=store) as bundle:
        headers = hosted_tests.owner_headers(bundle)
        _chat_session(bundle)
        conversation = bundle.cache / "conversations" / _conversation_files(bundle)[0]
        original = conversation.read_bytes()
        clock[0] += 5
        write(stale.parent, stale.name, b"{}")
        if not recoverable:
            store.size = int(postgres_state.MAX_TOTAL_BYTES * 0.86)
        response = bundle.client.post("/api/sessions", json={}, headers=headers)
        assert not stale.exists()
        if recoverable:
            assert response.status_code == 200, response.text
        else:
            assert response.status_code == 503 and response.json() == {"detail": "hosted_state_capacity"}
        # Even a fresh burst must not force another scan on every request.
        write(stale.parent, stale.name, b"{}")
        clock[0] += 1
        assert bundle.client.post("/api/sessions", json={}, headers=headers).status_code == 503
        assert stale.exists()
        clock[0] += 60
        retry = bundle.client.post("/api/sessions", json={}, headers=headers)
        assert retry.status_code == (200 if recoverable else 503)
        assert not stale.exists() and conversation.read_bytes() == original
        assert not store.poisoned and not bundle.owner_poison_reports


def _chat_session(bundle):
    """A session with one stored conversation, made while the store has room."""
    headers = hosted_tests.owner_headers(bundle)
    created = bundle.client.post("/api/sessions", json={}, headers=headers).json()
    session = created["session"]
    headers = {**headers, "X-Session-Token": created["mutation_token"], "X-Session-Id": session["session_id"]}
    opened = bundle.client.get(f"/api/sessions/{session['session_id']}/conversation", headers=headers)
    assert opened.status_code == 200, opened.text
    return opened.json()["session"], headers


def _conversation_files(bundle):
    return sorted(path.name for path in (bundle.cache / "conversations").glob("conversation_*.json"))


def test_a_full_store_still_lets_a_traveler_delete_their_own_conversations(hosted_factory, tmp_path, monkeypatch):
    store = _NearlyFullStore(tmp_path / "cache", 1024)
    _with_reclaim(monkeypatch, store, freed_to=None)
    with hosted_factory(store=store) as bundle:
        session, headers = _chat_session(bundle)
        url = f"/api/sessions/{session['session_id']}/conversation"
        assert len(_conversation_files(bundle)) == 1
        store.size = int(postgres_state.MAX_TOTAL_BYTES * 0.9)
        # Past the refuse mark a write that adds state is still refused.
        refused = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
        assert (refused.status_code, refused.json()) == (503, {"detail": "hosted_state_capacity"})
        # A delete without the session's token changes nothing and frees nothing.
        stranger = bundle.client.request(
            "DELETE",
            url,
            json={"expected_revision": session["revision"]},
            headers={**headers, "X-Session-Token": "wrong"},
        )
        assert stranger.status_code in {401, 403}
        assert len(_conversation_files(bundle)) == 1
        # The traveler's own delete used to get the same 503 and could never free space.
        before = sum(path.stat().st_size for path in bundle.cache.rglob("*") if path.is_file())
        deleted = bundle.client.request("DELETE", url, json={"expected_revision": session["revision"]}, headers=headers)
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["deleted"] is True
        assert _conversation_files(bundle) == []
        assert sum(path.stat().st_size for path in bundle.cache.rglob("*") if path.is_file()) < before
        transactions = [event for event in store.events if event in {"begin", "commit", "rollback"}]
        assert transactions[-2:] == ["begin", "commit"]
        assert not any(name.startswith("conversations/conversation_") for name in store.durable)
        assert not store.poisoned and not bundle.owner_poison_reports
        session = deleted.json()["session"]
        everything = bundle.client.request(
            "DELETE",
            "/api/conversations",
            json={"expected_revision": session["revision"], "confirmation": "delete_all_conversations"},
            headers=headers,
        )
        assert everything.status_code == 200, everything.text
        assert not store.poisoned and not bundle.owner_poison_reports


def test_a_request_let_through_to_free_space_cannot_add_state(hosted_factory, tmp_path, monkeypatch):
    import re

    from itinerary_system.product_app import hosted

    store = _NearlyFullStore(tmp_path / "cache", int(postgres_state.MAX_TOTAL_BYTES * 0.9))
    _with_reclaim(monkeypatch, store, freed_to=None)
    # A route wrongly listed as freeing space: creating a session adds a file.
    monkeypatch.setattr(hosted, "SPACE_FREEING_ROUTES", (("POST", re.compile(r"/api/sessions")),))
    with hosted_factory(store=store) as bundle:
        durable = dict(store.durable)
        response = bundle.client.post("/api/sessions", json={}, headers=hosted_tests.owner_headers(bundle))
        assert (response.status_code, response.json()) == (503, {"detail": "hosted_state_unavailable"})
        # Nothing was committed, and the runtime is discarded like after any failed transaction.
        assert store.durable == durable
        transactions = [event for event in store.events if event in {"begin", "commit", "rollback"}]
        assert transactions[-2:] == ["begin", "rollback"]
        assert bundle.owner_poison_reports


@pytest.mark.parametrize(
    ("limit", "content"),
    [
        ("MAX_FILE_BYTES", {"sessions/big.json": b"x" * 65}),
        ("MAX_TOTAL_BYTES", {"a.json": b"x" * 40, "b.json": b"y" * 40}),
    ],
    ids=["one file over its limit", "one write crossing the total"],
)
def test_a_write_over_a_limit_keeps_the_stored_content_and_a_new_instance_goes_on(
    tmp_path, monkeypatch, limit, content
):
    database = Database()
    database.seed({"sessions/a.json": b"keep" * 5})
    monkeypatch.setattr(postgres_state, "MAX_FILE_BYTES", 64)
    monkeypatch.setattr(postgres_state, "MAX_TOTAL_BYTES", 96)
    store = store_at(tmp_path, database)
    store.restore()
    assert store.usage == (1, 20)
    with pytest.raises(postgres_state.PostgresStateError, match="postgres_state_limit_exceeded"):
        with store.transaction():
            for path, data in content.items():
                write(store.state_root, path, data)
    # The database holds exactly what it held: no part of the oversized write was stored.
    assert database.contents() == {"sessions/a.json": b"keep" * 5}
    # The old instance is unusable and its counters are its last commit, not a new truth.
    assert store.usage == (1, 20)
    with pytest.raises(postgres_state.PostgresStateError):
        with store.transaction():
            pytest.fail("a poisoned store must not run a handler")
    # A restarted instance reads the database's truth and keeps working.
    fresh = store_at(tmp_path, database, name="restarted")
    fresh.restore()
    assert fresh.usage == (1, 20)
    with fresh.transaction():
        write(fresh.state_root, "sessions/b.json", b"ok")
    assert fresh.usage == (2, 22)
    assert database.contents() == {"sessions/a.json": b"keep" * 5, "sessions/b.json": b"ok"}


@pytest.mark.parametrize("failure", ["write", "before", "after"])
def test_store_usage_after_a_failed_commit_is_only_trusted_from_a_new_instance(tmp_path, failure):
    database = Database()
    database.seed({"a.json": b"1234"})
    store = store_at(tmp_path, database)
    store.restore()
    database.write_failure = failure == "write"
    if failure != "write":
        database.commit_failure = failure
    with pytest.raises(postgres_state.PostgresStateError):
        with store.transaction():
            (store.state_root / "a.json").unlink()
            write(store.state_root, "b.json", b"12345678")
    # The failed instance keeps the numbers of its last confirmed commit and is disabled.
    assert store.usage == (1, 4)
    with pytest.raises(postgres_state.PostgresStateError):
        store.probe()
    database.write_failure = False
    database.commit_failure = None
    fresh = store_at(tmp_path, database, name="restarted")
    fresh.restore()
    # A commit whose confirmation was lost did reach the database; the others did not.
    assert fresh.usage == ((1, 8) if failure == "after" else (1, 4))
    assert database.contents() == ({"b.json": b"12345678"} if failure == "after" else {"a.json": b"1234"})
