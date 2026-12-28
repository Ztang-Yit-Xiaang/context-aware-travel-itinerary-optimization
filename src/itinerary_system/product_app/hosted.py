"""Authenticated hosting with isolated PostgreSQL workspaces."""

from __future__ import annotations

import asyncio
import base64
import gc
import http.client
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field, replace
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID, uuid5
from weakref import WeakKeyDictionary

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.datastructures import MutableHeaders

from .config import ProductConfigError, ProductRuntimeConfig
from .copilot_steps import StepJournal
from .models import ComponentHealthV1
from .persistence import run_blocking_to_completion
from .preview_diagnostics import (
    PREVIEW_CODE_HEADER,
    PREVIEW_ID_HEADER,
    PREVIEW_STAGE_HEADER,
    PreviewDiagnostic,
    is_preview_request,
)
from .provider_spend import SpendReservations, WeeklySpendBudget
from .runtime import PRODUCT_ID, ProductRuntime

MAX_HOSTED_RESPONSE_BYTES = 16 * 1024 * 1024
# A store that commits over its limits poisons and restarts the process, and the next
# write fails the same way. Free unused state well before the limit; past the second
# mark, refuse writes with a plain 503 instead. One request writes far less than the gap.
STORAGE_RECLAIM_FRACTION = 0.75
STORAGE_REFUSE_FRACTION = 0.85
# Rate-limit regular sweeps. A write crossing the refusal mark gets one extra chance.
STORAGE_RECLAIM_INTERVAL_SECONDS = 60.0


def _storage_above(store: Any, fraction: float) -> bool:
    from .postgres_state import MAX_FILES, MAX_TOTAL_BYTES

    usage = getattr(store, "usage", None)
    if not isinstance(usage, tuple):
        return False
    files, size = usage
    return files > MAX_FILES * fraction or size > MAX_TOTAL_BYTES * fraction


def _cache_usage(store: Any) -> tuple[int, int] | None:
    """Files and bytes now in the store's local cache, or None when they cannot be read."""
    root = getattr(store, "state_root", None)
    if root is None or not Path(root).is_dir():
        return None
    files = size = 0
    for path in Path(root).rglob("*"):
        try:
            if path.is_file():
                files, size = files + 1, size + path.stat().st_size
        except OSError:
            return None
    return files, size


def _cache_above(store: Any, fraction: float) -> bool:
    """Like _storage_above, for the files a cleanup has left on disk and not yet committed."""
    from .postgres_state import MAX_FILES, MAX_TOTAL_BYTES

    usage = _cache_usage(store)
    if usage is None:
        return True  # Unknown: go on freeing what is safe to free.
    return usage[0] > MAX_FILES * fraction or usage[1] > MAX_TOTAL_BYTES * fraction


# Past the refuse mark a traveler must still be able to give space back. These requests are
# authenticated by the core like any other and can only remove the caller's own conversations.
# They are named one by one: a DELETE is not known to free space because of its method.
SPACE_FREEING_ROUTES = (
    ("DELETE", re.compile(r"/api/sessions/[^/]+/conversation")),
    ("DELETE", re.compile(r"/api/conversations")),
)


def _frees_space(method: Any, path: str) -> bool:
    return any(method == verb and route.fullmatch(path) for verb, route in SPACE_FREEING_ROUTES)


async def reclaim_store(service: Any, store: Any) -> None:
    """Free unused state in its own store transaction, until the cache is under the first mark.

    The cleanup deletes files in a worker thread. A cancelled request waits for that thread
    before the transaction ends, so no file is deleted after the rollback.
    """

    async def reclaim():
        await run_blocking_to_completion(
            service.reclaim_storage, enough=lambda: not _cache_above(store, STORAGE_RECLAIM_FRACTION)
        )

    await run_in_store_transaction(store, reclaim)


# EX_TEMPFAIL: a non-zero code, so the host's on-failure restart policy starts a fresh process.
POISONED_STORE_EXIT_CODE = 75
POISONED_STORE_EXIT_DELAY_SECONDS = 0.5
# /healthz answers from memory; a deep store probe runs at most this often, and only when no
# request holds or waits for the serial lock.
HEALTH_PROBE_INTERVAL_SECONDS = 30.0
# The core sets this request.state flag when it turns an unexpected exception into a handled
# response (a stream error event inside HTTP 200). Its local state is then uncertain.
UNEXPECTED_FAILURE_STATE = "unexpected_failure"


def exit_for_restart() -> None:
    """Stop the process after a poisoned owner store, so the host restarts it with a fresh restore."""
    print(
        "Hosted state store is poisoned; exiting with code "
        f"{POISONED_STORE_EXIT_CODE} so the host restarts the service from the database.",
        file=sys.stderr,
        flush=True,
    )
    # The short delay lets the event loop send the 503 that is already queued. No cleanup is
    # needed: the disk cache is disposable and the database keeps the last committed state.
    asyncio.get_running_loop().call_later(POISONED_STORE_EXIT_DELAY_SECONDS, os._exit, POISONED_STORE_EXIT_CODE)


def _commit_nothing(store: Any) -> None:
    with store.transaction():
        pass


async def run_in_store_transaction(store: Any, body: Any) -> None:
    """Run the blocking store transaction in a worker thread and the async body on the event loop.

    The transaction's database calls and cache hashing then never block the event loop. The whole
    transaction stays in one thread, so the store's thread lock and connection are used as before.
    If the request is cancelled, the body is cancelled, the transaction rolls back and poisons, and
    the cancellation propagates only after the worker has finished, so the caller's serial lock is
    never released during a commit.
    """
    loop = asyncio.get_running_loop()
    cancelled = threading.Event()
    running: list[asyncio.Task] = []

    async def tracked() -> None:
        # Runs on the event loop, like the cancellation handler below, so the two cannot race:
        # either the handler sees this task and cancels it, or this task sees the flag.
        if cancelled.is_set():
            raise RuntimeError("hosted_request_cancelled")
        running.append(asyncio.current_task())
        await body()

    def run() -> None:
        with store.transaction():
            if cancelled.is_set():
                raise RuntimeError("hosted_request_cancelled")
            # Wait on the body task itself, never cancel this future: a cancelled future
            # returns at once while the body may still be writing the cache. The body task
            # is cancelled on the loop, and this returns only after it has really finished.
            asyncio.run_coroutine_threadsafe(tracked(), loop).result()
            if cancelled.is_set():
                # The body swallowed its cancellation: its outcome is unknown, so roll back.
                raise RuntimeError("hosted_request_cancelled")

    worker = asyncio.ensure_future(asyncio.to_thread(run))
    try:
        await asyncio.shield(worker)
    except asyncio.CancelledError:
        cancelled.set()
        for task in running:
            task.cancel()
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not worker.cancelled():
            worker.exception()  # Retrieved: the cancellation below is the outcome.
        raise


class SerialLock:
    """The FIFO request lock, which also tells whether anyone holds it or waits for it."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._users = 0

    def busy(self) -> bool:
        return self._users > 0

    async def __aenter__(self) -> SerialLock:
        self._users += 1
        try:
            await self._lock.acquire()
        except BaseException:
            self._users -= 1
            raise
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        self._lock.release()
        self._users -= 1


@dataclass
class HostedHealth:
    """Cheap in-memory health evidence: when the owner store last proved itself."""

    # Monotonic time of startup, the last committed owner request or the last good probe.
    last_success: float = field(default_factory=time.monotonic)
    # Monotonic time of the last deep probe; None until the first one runs.
    last_probe: float | None = None

    def probe_due(self, now: float) -> bool:
        if self.last_probe is None:
            return True
        return min(now - self.last_probe, now - self.last_success) >= HEALTH_PROBE_INTERVAL_SECONDS


def public_supabase_key(value: str) -> str:
    """Only a publishable key or the legacy anonymous JWT may reach a browser."""
    if isinstance(value, str) and len(value) <= 8192:
        if re.fullmatch(r"sb_publishable_[\w-]+", value, flags=re.ASCII):
            return value
        if re.fullmatch(r"[\w-]+\.[\w-]+\.[\w-]+", value, flags=re.ASCII):
            try:
                part = value.split(".")[1]
                claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
                if isinstance(claims, dict) and claims.get("role") == "anon":
                    return value
            except (ValueError, UnicodeError):
                pass
    raise ProductConfigError("supabase_publishable_key_invalid")


def _https_origin(value: str, code: str) -> str:
    try:
        url = urllib.parse.urlsplit(value)
        valid = (
            url.scheme == "https"
            and bool(url.hostname)
            and url.port in {None, 443}
            and len(url.hostname) <= 253
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in url.hostname.split("."))
        )
    except ValueError:
        valid = False
    if not valid or url.username or url.password or url.path not in {"", "/"} or url.query or url.fragment:
        raise ProductConfigError(code)
    return f"https://{url.hostname}"


@dataclass(frozen=True)
class HostedSettings:
    api_origin: str
    frontend_origin: str
    supabase_url: str
    owner_id: str
    database_url: str = field(repr=False)
    supabase_publishable_key: str = field(repr=False)
    ors_api_key: str = field(repr=False)
    copilot_adapter: str = "deterministic"
    openai_api_key: str | None = field(default=None, repr=False)
    openai_model: str = "gpt-5.6-terra"
    # A public trial skips the owner sign-in so anyone with the link can use the app.
    public_trial: bool = False
    # Paid model spend over any 7 days, shared by the owner and every visitor.
    openai_weekly_budget_usd: Decimal = Decimal("50")
    allow_signup: bool = False
    username_accounts: bool = False
    allow_password_recovery: bool = False

    @classmethod
    def from_environment(cls) -> HostedSettings:
        def required(name: str) -> str:
            value = os.environ.get(name, "").strip()
            if not value:
                raise ProductConfigError(name.lower() + "_required")
            return value

        api = _https_origin(required("HOSTED_API_ORIGIN"), "hosted_api_origin_invalid")
        frontend = _https_origin(required("HOSTED_FRONTEND_ORIGIN"), "hosted_frontend_origin_invalid")
        supabase = _https_origin(required("SUPABASE_URL"), "supabase_url_invalid")
        if not urllib.parse.urlsplit(supabase).hostname.endswith(".supabase.co"):
            raise ProductConfigError("supabase_url_invalid")
        try:
            owner = str(UUID(required("HOSTED_OWNER_ID")))
        except ValueError:
            raise ProductConfigError("hosted_owner_id_invalid") from None
        adapter = os.environ.get("PRODUCT_COPILOT_ADAPTER", "deterministic")
        if adapter not in {"deterministic", "openai"}:
            raise ProductConfigError("invalid_copilot_adapter")
        if adapter == "openai" and os.environ.get("HOSTED_ENABLE_PAID_OPENAI") != "true":
            raise ProductConfigError("paid_openai_not_enabled")
        try:
            weekly_budget = Decimal(os.environ.get("HOSTED_OPENAI_WEEKLY_BUDGET_USD", "50").strip())
        except ArithmeticError:
            raise ProductConfigError("hosted_openai_weekly_budget_invalid") from None
        if not weekly_budget.is_finite() or not Decimal(0) < weekly_budget <= Decimal(1000):
            raise ProductConfigError("hosted_openai_weekly_budget_invalid")
        return cls(
            api_origin=api,
            frontend_origin=frontend,
            supabase_url=supabase,
            owner_id=owner,
            database_url=required("DATABASE_URL"),
            supabase_publishable_key=public_supabase_key(required("SUPABASE_PUBLISHABLE_KEY")),
            ors_api_key=required("ORS_API_KEY"),
            copilot_adapter=adapter,
            openai_api_key=required("OPENAI_API_KEY") if adapter == "openai" else None,
            openai_model=os.environ.get("OPENAI_COPILOT_MODEL", "gpt-5.6-terra"),
            public_trial=os.environ.get("HOSTED_PUBLIC_TRIAL") == "true",
            openai_weekly_budget_usd=weekly_budget,
            allow_signup=os.environ.get("HOSTED_ALLOW_SIGNUP") == "true",
            username_accounts=os.environ.get("HOSTED_USERNAME_ACCOUNTS") == "true",
            allow_password_recovery=os.environ.get("HOSTED_ALLOW_PASSWORD_RECOVERY") == "true",
        )


@dataclass(frozen=True)
class HostedRuntimeConfig(ProductRuntimeConfig):
    frontend_origin: str = ""
    hosted_spend_budget: WeeklySpendBudget | None = field(default=None, repr=False)
    # Which model requests each chat operation sent, kept outside the workspace snapshot.
    copilot_step_journal: StepJournal | None = field(default=None, repr=False)
    copilot_step_namespace: str = ""

    @property
    def allowed_authorities(self) -> frozenset[str]:
        return frozenset({urllib.parse.urlsplit(self.application_origin).netloc})

    @property
    def allowed_origins(self) -> frozenset[str]:
        return frozenset({self.application_origin, self.frontend_origin})


class HostedProductRuntime(ProductRuntime):
    def __init__(self, config: HostedRuntimeConfig, router: Any) -> None:
        super().__init__(config, routing=router)

    def initialize(self):
        result = super().initialize()
        if self.service is not None:
            # Shared public Overpass is not the hosted app's discovery backend.
            # Keep the labelled catalog/cache until a suitable service is configured.
            self.service.nearby_places.online_enabled = False
        return result

    def _probe_routing(self) -> ComponentHealthV1:
        # Health checks must not consume the owner's routing or LLM quota.
        return ComponentHealthV1("routing", "ready", False, "ors_configured_not_live_probed")

    def _probe_map(self) -> ComponentHealthV1:
        vendor = self.config.repository_root / "src/itinerary_system/product_app/static/vendor"
        ready = all(
            (vendor / name).is_file()
            for name in ("maplibre-gl.js", "maplibre-gl.css", "fonts/Noto Sans Regular/0-255.pbf")
        )
        return ComponentHealthV1(
            "map",
            "ready" if ready else "degraded",
            False,
            "hosted_raster_configured" if ready else "hosted_map_assets_missing",
        )

    def _map_contract(self) -> dict[str, Any]:
        base = self.config.application_origin
        return {
            "provider": "maplibre_raster",
            "base_url": base,
            "style_url": base + "/public/map-style.json",
            "script_url": base + "/static/vendor/maplibre-gl.js",
            "stylesheet_url": base + "/static/vendor/maplibre-gl.css",
            "protocol_script_url": None,
            "provenance_url": None,
            "attribution": "© OpenStreetMap contributors",
            "attribution_url": "https://www.openstreetmap.org/copyright",
            "runtime_license": None,
            "range_requests_required": False,
        }


class SupabaseOwnerAuth:
    """Resolve verified identities through Supabase Auth."""

    def __init__(self, settings: HostedSettings) -> None:
        self.settings = settings

    def _user(self, authorization: str) -> dict[str, Any] | None:
        if not authorization.startswith("Bearer ") or not 8 <= len(authorization) <= 8192:
            return None
        request = urllib.request.Request(
            self.settings.supabase_url + "/auth/v1/user",
            headers={
                "Authorization": authorization,
                "apikey": self.settings.supabase_publishable_key,
                "Accept": "application/json",
            },
        )

        class RejectRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *_args, **_kwargs):
                raise ValueError("auth_redirect_rejected")

        try:
            with urllib.request.build_opener(RejectRedirect()).open(request, timeout=5) as response:
                payload = response.read(65_537)
                if response.status != 200 or len(payload) > 65_536:
                    return None
            user = json.loads(payload)
        except urllib.error.HTTPError as exc:
            if exc.code in {401, 403}:
                return None
            raise RuntimeError("hosted_auth_unavailable") from None
        except (OSError, ValueError, http.client.HTTPException):
            raise RuntimeError("hosted_auth_unavailable") from None
        return user if isinstance(user, dict) else None

    def verify(self, authorization: str) -> bool:
        return (self._user(authorization) or {}).get("id") == self.settings.owner_id

    def verified_uid(self, authorization: str) -> str | None:
        user = self._user(authorization) or {}
        uid = user.get("id")
        if not isinstance(uid, str) or (uid != self.settings.owner_id and not user.get("email_confirmed_at")):
            return None
        try:
            return str(UUID(uid))
        except ValueError:
            return None


class HostedBoundary:
    """Authenticate and durably commit state before acknowledging an API result."""

    def __init__(
        self,
        app: Any,
        *,
        settings: HostedSettings,
        store: Any,
        auth: Any,
        lock: SerialLock,
        build: str,
        guest_workspace=None,
        accounts=None,
        owner_poisoned=None,
        owner_committed=None,
        owner_runtime=None,
    ) -> None:
        self.app, self.settings, self.store, self.auth, self.lock = app, settings, store, auth, lock
        self.owner_runtime = owner_runtime
        # Forget the cooldown with an evicted workspace, even if Python reuses its id.
        self._reclaimed_at: WeakKeyDictionary[Any, tuple[float, bool]] = WeakKeyDictionary()
        self.guest_workspace = guest_workspace
        self.accounts = accounts
        self.owner_poisoned = owner_poisoned
        self.owner_committed = owner_committed
        self.build = build

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and is_preview_request(scope["method"], scope["path"]):
            diagnostic = PreviewDiagnostic(self.build, "authentication")
            scope["preview_diagnostic"] = diagnostic

            async def record_send(message):
                if message["type"] == "http.response.start":
                    status = message["status"]
                    if status >= 400 and not diagnostic.code:
                        diagnostic.error("preview_request_rejected")
                    diagnostic.attach(MutableHeaders(scope=message))
                    diagnostic.log(status)
                await send(message)

            try:
                await self.handle(scope, receive, record_send)
            except asyncio.CancelledError:
                diagnostic.error("preview_client_disconnected")
                diagnostic.log(499)
                raise
            return
        await self.handle(scope, receive, send)

    async def handle(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {key.lower(): value.decode("latin-1") for key, value in scope.get("headers", [])}
        path = scope.get("path", "")
        if not path.startswith("/api/"):
            await self.app(scope, receive, send)
            return
        diagnostic = scope.get("preview_diagnostic")

        async def reject(code, status):
            if diagnostic and not diagnostic.code:
                diagnostic.error(code)
            await JSONResponse({"detail": code}, status)(scope, receive, send)

        if headers.get(b"origin") not in {None, self.settings.api_origin, self.settings.frontend_origin}:
            await reject("origin_not_allowed", 403)
            return
        try:
            authorization = headers.get(b"authorization", "")
            # Never downgrade an invalid private session to the shared trial.
            if self.accounts is not None and authorization.startswith("Bearer trip_"):
                uid = await self.accounts.verified_uid(authorization)
            elif self.settings.public_trial:
                uid = None if authorization else self.settings.owner_id
            elif self.settings.allow_signup:
                uid = await asyncio.to_thread(self.auth.verified_uid, authorization)
            else:
                uid = self.settings.owner_id if await asyncio.to_thread(self.auth.verify, authorization) else None
        except Exception:
            await reject("hosted_auth_unavailable", 503)
            return
        if uid is None:
            await reject("owner_sign_in_required", 401)
            return
        messages, total = [], 0
        # Only a timed-out preview can leave a worker still writing its cache. A Copilot timeout
        # (also 504) cancels the model call and leaves no writer, so it must not take the service
        # down: anyone could otherwise send a non-streaming chat request that times out.
        # A 499 is a handled refusal before the request body is complete or after a preview
        # worker finishes but before publication. Neither leaves a writer behind.
        # A cancelled request (CancelledError) still poisons inside the store transaction.
        # An unexpected exception poisons whatever the transport: a stream turns it into an
        # error event inside HTTP 200, so the core flags the request state instead (see body).
        poison_statuses = {500, 504} if path.endswith("/preview") else {500}

        async def buffer(message):
            nonlocal total
            if message.get("type") == "http.response.start" and message.get("status") in poison_statuses:
                # The core sanitizes exceptions into HTTP 500. A timed-out preview
                # may also leave an unpublished worker writing its disposable cache.
                # Discard that runtime instead of committing uncertain local state.
                raise RuntimeError("hosted_handler_failed_restart_required")
            total += len(message.get("body", b""))
            if total > MAX_HOSTED_RESPONSE_BYTES:
                raise ValueError("hosted_response_limit_exceeded")
            messages.append(message)

        async with AsyncExitStack() as request:
            try:
                if diagnostic:
                    diagnostic.stage = "workspace_storage"
                core, store = self.app, self.store
                if uid != self.settings.owner_id:
                    core, store = await request.enter_async_context(self.guest_workspace(uid))
                # Private accounts serialize per UID. Their model charges take
                # this lock separately, only when writing the owner's ledger.
                if store is self.store:
                    await request.enter_async_context(self.lock)
                writing = scope.get("method") not in {"GET", "HEAD"}
                full = _storage_above(store, STORAGE_REFUSE_FRACTION)
                last_reclaim = self._reclaimed_at.get(store)
                if _storage_above(store, STORAGE_RECLAIM_FRACTION) and (
                    last_reclaim is None
                    or time.monotonic() - last_reclaim[0] >= STORAGE_RECLAIM_INTERVAL_SECONDS
                    or (writing and full and not last_reclaim[1])
                ):
                    runtime = (
                        self.owner_runtime
                        if store is self.store
                        else getattr(getattr(core, "state", None), "product_runtime", None)
                    )
                    service = getattr(runtime, "service", None)
                    if service is not None:
                        await reclaim_store(service, store)
                        self._reclaimed_at[store] = (time.monotonic(), full)
                held = None
                if writing and _storage_above(store, STORAGE_REFUSE_FRACTION):
                    held = _cache_usage(store) if _frees_space(scope.get("method"), path) else None
                    if held is None:
                        await reject("hosted_state_capacity", 503)
                        return

                async def body():
                    if diagnostic:
                        diagnostic.stage = "browser_build"
                    await core(scope, receive, buffer)
                    if (scope.get("state") or {}).get(UNEXPECTED_FAILURE_STATE):
                        # Raised inside the transaction, so the uncertain state rolls back.
                        raise RuntimeError("hosted_handler_failed_restart_required")
                    if held is not None:
                        # A request let through to free space must not add any. Growth here
                        # means the route is misclassified: roll back instead of committing it.
                        now = _cache_usage(store)
                        if now is None or now[0] > held[0] or now[1] > held[1]:
                            raise RuntimeError("hosted_capacity_request_grew_state_restart_required")

                await run_in_store_transaction(store, body)
                if store is self.store and self.owner_committed is not None:
                    self.owner_committed()
            except Exception:
                # Store transactions poison a failed/stale runtime. Never acknowledge
                # a mutation whose durable outcome is unknown, or expose DB credentials.
                if diagnostic and not diagnostic.code:
                    diagnostic.stage = "workspace_storage"
                elif diagnostic and messages:
                    diagnostic.stage = "workspace_storage"
                    diagnostic.error("hosted_state_unavailable")
                await reject("hosted_state_unavailable", 503)
                return
            finally:
                # Also after a CancelledError, which the handler above does not catch: the
                # cancelled transaction has poisoned the store, and the process must restart.
                if self.owner_poisoned is not None:
                    self.owner_poisoned()
        for message in messages:
            await send(message)


def step_record_namespace(owner_id: str) -> str:
    """The state namespace of the model-request record, derived from the deployment's owner."""
    return str(uuid5(UUID(owner_id), "copilot-steps-v1"))


def _hosted_workspace(settings, root, cache, *, store=None, router=None, spend_budget=None, step_journal=None):
    if store is None:
        from .postgres_state import PostgresStateStore

        store = PostgresStateStore(cache, settings.database_url, settings.owner_id)
    store.restore()
    if router is None:
        from .ors_runtime import ORSRuntimeRoutingService

        router = ORSRuntimeRoutingService(api_key=settings.ors_api_key, cache_root=cache / "routing_ors")
    config = HostedRuntimeConfig(
        repository_root=root,
        registry_path=root / "configs/product_app_registry.json",
        state_root=cache,
        application_origin=settings.api_origin,
        frontend_origin=settings.frontend_origin,
        map_provider="maplibre_raster",
        copilot_adapter=settings.copilot_adapter,
        openai_api_key=settings.openai_api_key,
        openai_model=settings.openai_model,
        openai_weekly_budget_usd=settings.openai_weekly_budget_usd,
        hosted_spend_budget=spend_budget,
        copilot_step_journal=step_journal,
        copilot_step_namespace=settings.owner_id,
        isolate_session_trips=settings.public_trial,
        account_preferences=not settings.public_trial,
    )
    runtime = HostedProductRuntime(config, router)
    from .api import create_product_app

    with store.transaction():
        core = create_product_app(repository_root=root, state_root=cache, runtime=runtime)
    return core, store, runtime


def create_hosted_app(
    *,
    settings: HostedSettings | None = None,
    repository_root: Path | None = None,
    state_root: Path | None = None,
    store: Any = None,
    auth: Any = None,
    router: Any = None,
    on_owner_poisoned: Any = exit_for_restart,
    step_store: Any = None,
) -> FastAPI:
    """One worker with bounded private workspaces and durable state per verified UID.

    A poisoned owner store cannot recover in this process, so on_owner_poisoned runs once
    (by default it exits the process for a restart). A poisoned guest store is rebuilt instead.

    ``step_store`` holds the record of sent model requests. A request's workspace transaction
    stays open while the model answers and is rolled back when the request fails, so that
    record has a store of its own: each entry is committed in a short transaction before the
    request leaves. Without a database (an injected ``store`` in tests) the record is kept on
    disk for the life of the process.
    """
    settings = settings or HostedSettings.from_environment()
    root = (repository_root or Path(__file__).resolve().parents[3]).resolve()
    ephemeral = tempfile.TemporaryDirectory(prefix="itinerary-hosted-") if state_root is None else None
    cache = state_root or Path(ephemeral.name)
    public_settings = {
        "api_origin": settings.api_origin,
        "supabase_url": settings.supabase_url,
        "supabase_publishable_key": public_supabase_key(settings.supabase_publishable_key),
        "static_frontend": True,
    }
    if settings.username_accounts:
        public_settings["username_accounts"] = True
    if settings.allow_signup:
        public_settings["allow_signup"] = True
    if settings.allow_password_recovery:
        public_settings["allow_password_recovery"] = True
    if settings.public_trial:
        public_settings["public_trial"] = True
    serial = SerialLock()
    reservations = SpendReservations()
    spend_budget = WeeklySpendBudget(
        cache / "provider_budget" / "openai-spend.json",
        limit_usd=settings.openai_weekly_budget_usd,
        reservations=reservations,
    )
    # Never inside a workspace cache: a workspace store commits and rolls back everything there.
    steps_directory = Path(tempfile.mkdtemp(prefix="itinerary-hosted-steps-"))
    if step_store is None and store is None:
        from .postgres_state import PostgresStateStore

        step_store = PostgresStateStore(
            steps_directory / "state", settings.database_url, step_record_namespace(settings.owner_id)
        )
    if step_store is not None:
        step_store.restore()
        step_journal = StepJournal(step_store.state_root, transaction=step_store.transaction)
    else:
        step_journal = StepJournal(steps_directory / "state")
    core, store, runtime = _hosted_workspace(
        settings, root, cache, store=store, router=router, spend_budget=spend_budget, step_journal=step_journal
    )
    # A guest request owns a different database transaction. Charge the shared
    # ledger inside its own owner transaction, never before its manifest check.
    guest_budget = WeeklySpendBudget(
        spend_budget.path,
        limit_usd=settings.openai_weekly_budget_usd,
        transaction=store.transaction,
        reservations=reservations,
        settlement_lock=serial,
    )
    health = HostedHealth()
    # Keep two private accounts warm in addition to the public workspace. Only idle
    # entries can be evicted. Building and committing both count as active use.
    capacity = 2
    available = asyncio.Condition()
    cold_load = asyncio.Lock()
    active = set()
    idle = {}
    owner_poison_reported = False

    def state_poisoned():
        # The step record has no rebuild path either: only a fresh restore makes it usable.
        return store.poisoned or bool(getattr(step_store, "poisoned", False))

    def owner_poisoned():
        nonlocal owner_poison_reported
        if state_poisoned() and not owner_poison_reported:
            owner_poison_reported = True
            on_owner_poisoned()

    async def load_guest(uid):
        guest_settings = replace(settings, owner_id=uid, public_trial=False)
        async with AsyncExitStack() as loading:
            guest_cache = Path(loading.enter_context(tempfile.TemporaryDirectory(prefix="itinerary-guest-")))
            # A cancellation waits for the build thread, so the directory is never deleted under it.
            guest_core, guest_store, _ = await run_blocking_to_completion(
                _hosted_workspace,
                guest_settings,
                root,
                guest_cache,
                spend_budget=guest_budget,
                step_journal=step_journal,
            )
            await loading.enter_async_context(guest_core.router.lifespan_context(guest_core))
            return guest_core, guest_store, loading.pop_all()

    @asynccontextmanager
    async def guest_workspace(uid):
        async with available:
            await available.wait_for(lambda: uid not in active and len(active) < capacity)
            active.add(uid)
            entry = idle.pop(uid, None)
            retire = None
            if entry and entry[1].poisoned:
                retire, entry = entry, None
            elif len(active) + len(idle) > capacity:
                retire = idle.pop(next(iter(idle)))
        try:
            if retire:
                await retire[2].aclose()
            if entry is None:
                # Bound peak memory during cold builds. Warm workspaces do not
                # wait on this lock. FastAPI routes form reference cycles.
                async with cold_load:
                    if retire:
                        del retire
                        await asyncio.to_thread(gc.collect)
                    entry = await load_guest(uid)
            yield entry[:2]
        finally:
            async with available:
                if entry is not None:
                    idle[uid] = entry
                active.remove(uid)
                available.notify_all()

    @asynccontextmanager
    async def lifespan(_app):
        try:
            async with core.router.lifespan_context(core):
                await asyncio.to_thread(_commit_nothing, store)
                health.last_success = time.monotonic()
                yield
        finally:
            for _, _, lifetime in idle.values():
                await lifetime.aclose()
            if ephemeral is not None:
                ephemeral.cleanup()
            shutil.rmtree(steps_directory, ignore_errors=True)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.product_runtime, app.state.hosted_store = runtime, store

    @app.get("/static/js/deployment.js")
    def deployment_config():
        return Response(
            "window.PRODUCT_DEPLOYMENT = " + json.dumps(public_settings) + ";\n", media_type="text/javascript"
        )

    def owner_committed():
        health.last_success = time.monotonic()

    @app.get("/healthz")
    async def healthz():
        # Never queue behind the serial lock: a slow request or a flood of unauthenticated
        # health checks must not delay each other or real users. Answer from memory, and
        # probe the store deeply only when the lock is idle and no recent success vouches for it.
        ready = not state_poisoned()
        now = time.monotonic()
        if ready and health.probe_due(now) and not serial.busy():
            health.last_probe = now
            try:
                # Not busy: this enters without waiting, so it cannot delay any request.
                async with serial:
                    await run_blocking_to_completion(store.probe)
                health.last_success = time.monotonic()
            except Exception:
                ready = False
        if ready:
            try:
                ready = runtime.health().core_ready
            except Exception:
                ready = False
        if not ready:
            owner_poisoned()
        return JSONResponse(
            {"product_id": PRODUCT_ID, "build_id": runtime.build_id, "status": "ready" if ready else "unavailable"},
            200 if ready else 503,
        )

    @app.get("/public/map-style.json")
    def map_style():
        return {
            "version": 8,
            "glyphs": settings.api_origin + "/static/vendor/fonts/{fontstack}/{range}.pbf",
            "sources": {
                "osm": {
                    "type": "raster",
                    "tiles": ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
                    "tileSize": 256,
                    "attribution": "© OpenStreetMap contributors",
                },
                "labels": {"type": "geojson", "data": {"type": "FeatureCollection", "features": []}},
            },
            "layers": [
                {"id": "osm", "type": "raster", "source": "osm"},
                {
                    "id": "label-font",
                    "type": "symbol",
                    "source": "labels",
                    "layout": {"text-field": ["get", "name"], "text-font": ["Noto Sans Regular"]},
                },
            ],
        }

    @app.middleware("http")
    async def hosted_headers(request, call_next):
        response = await call_next(request)
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data: blob: https://tile.openstreetmap.org https://www.nps.gov; "
            f"connect-src 'self' https://tile.openstreetmap.org {settings.supabase_url}; "
            "font-src 'self'; worker-src 'self' blob:; object-src 'none'; "
            "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "no-store"
        return response

    accounts = None
    if settings.username_accounts:
        from .hosted_accounts import TravelerAccounts

        accounts = TravelerAccounts(store.connect, {settings.frontend_origin, settings.api_origin})
        app.post("/account/{action}")(accounts.handle)

    app.mount("/", core)
    app.add_middleware(
        HostedBoundary,
        settings=settings,
        store=store,
        auth=auth or SupabaseOwnerAuth(settings),
        lock=serial,
        build=runtime.build_id,
        guest_workspace=guest_workspace if settings.allow_signup or accounts else None,
        accounts=accounts,
        owner_poisoned=owner_poisoned,
        owner_committed=owner_committed,
        owner_runtime=runtime,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.frontend_origin, settings.api_origin],
        allow_methods=["GET", "HEAD", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-Session-Id", "X-Session-Token", "X-Product-Build-Id"],
        expose_headers=["Content-Disposition", PREVIEW_ID_HEADER, PREVIEW_STAGE_HEADER, PREVIEW_CODE_HEADER],
        allow_credentials=False,
    )

    @app.middleware("http")
    async def hosted_host(request, call_next):
        authority = urllib.parse.urlsplit(settings.api_origin).netloc
        host = request.headers.get("host", "").lower()
        railway_health = request.url.path == "/healthz" and host == "healthcheck.railway.app"
        if host != authority.lower() and not railway_health:
            return JSONResponse({"detail": "host_not_allowed"}, 400)
        return await call_next(request)

    return app
