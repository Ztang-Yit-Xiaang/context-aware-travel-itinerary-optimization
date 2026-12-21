"""The hosted app as its own process on a real PostgreSQL, for tests that kill it.

The hosted app, both of its PostgreSQL state stores, the OpenAI adapter and the OpenAI SDK are
the real ones. Four things differ from a deployment: the stores connect without TLS, because a
disposable local test database has none; the SDK sends to a local HTTP endpoint owned by the
test; routing and sign-in verification refuse every call (the public trial needs neither); and
``--halt-before`` stops this process when it is about to register the named model step. The
database address comes from ``ITINERARY_TEST_POSTGRES_DSN``.
"""

from __future__ import annotations

import argparse
import os
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT), str(ROOT / "src")]

import httpx  # noqa: E402
import openai  # noqa: E402
import uvicorn  # noqa: E402

from itinerary_system.product_app import hosted  # noqa: E402
from itinerary_system.product_app.postgres_state import PostgresStateStore  # noqa: E402

KEY = "synthetic-offline-marker"
API = "https://itinerary-test.up.railway.app"
FRONTEND = "https://owner-test.github.io"
SUPABASE = "https://itinerary-test.supabase.co"
PUBLIC_KEY = "sb_publishable_synthetic_test_key"


class _Refused:
    """Routing and sign-in verification of a deployment. This journey must use neither."""

    provider_id = "openrouteservice"

    def __getattr__(self, name):
        def refused(*_args, **_kwargs):
            raise AssertionError("the restart journey must not call " + name)

        return refused


def main() -> None:
    import psycopg  # Only this process needs the driver; the test module imports the names above.

    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--state-root", type=Path, required=True)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--provider", required=True)
    parser.add_argument("--halt-before")
    parser.add_argument("--halted", type=Path)
    options = parser.parse_args()

    settings = hosted.HostedSettings(
        api_origin=API,
        frontend_origin=FRONTEND,
        supabase_url=SUPABASE,
        owner_id=options.owner,
        database_url=os.environ["ITINERARY_TEST_POSTGRES_DSN"],
        supabase_publishable_key=PUBLIC_KEY,
        ors_api_key=KEY,
        copilot_adapter="openai",
        openai_api_key=KEY,
        openai_model="local-no-network",
        public_trial=True,
    )

    def connect(dsn):
        return psycopg.connect(dsn, autocommit=False, prepare_threshold=None)

    # Each store restores its namespace from the database into a directory that must be new.
    workspace = options.state_root / "workspace"
    app = hosted.create_hosted_app(
        settings=settings,
        repository_root=ROOT,
        state_root=workspace,
        store=PostgresStateStore(workspace, settings.database_url, settings.owner_id, connect),
        step_store=PostgresStateStore(
            options.state_root / "steps",
            settings.database_url,
            hosted.step_record_namespace(settings.owner_id),
            connect,
        ),
        auth=_Refused(),
        router=_Refused(),
    )
    service = app.state.product_runtime.service
    service.copilot._client = openai.AsyncOpenAI(
        api_key=KEY,
        max_retries=0,
        base_url=options.provider + "/v1",
        http_client=httpx.AsyncClient(trust_env=False),
    )
    if options.halt_before:
        steps = service.copilot_steps
        claim = steps.claim

        def halt(*args, **kwargs):
            if args[5] == options.halt_before:
                options.halted.write_text("halted", encoding="utf-8")
                threading.Event().wait()  # The test kills this process here.
            return claim(*args, **kwargs)

        steps.claim = halt
    uvicorn.run(app, host="127.0.0.1", port=options.port, log_level="error", access_log=False)


if __name__ == "__main__":
    main()
