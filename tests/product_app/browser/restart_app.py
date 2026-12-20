"""The product app as its own process, for tests that kill it.

The app, its OpenAI adapter and the OpenAI SDK are the real ones. Only the address the SDK
sends to is changed: a local HTTP endpoint owned by the test, so the count of received requests
outlives this process. ``--halt-before`` stops this process when it is about to register the
named model step, which is the one moment a test cannot reach from outside.
"""

from __future__ import annotations

import argparse
import sys
import threading
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT), str(ROOT / "src")]

import httpx  # noqa: E402
import openai  # noqa: E402
import uvicorn  # noqa: E402

from itinerary_system.product_app.api import create_product_app  # noqa: E402
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter  # noqa: E402
from itinerary_system.product_app.provider_spend import WeeklySpendBudget  # noqa: E402

KEY = "synthetic-offline-marker"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--state-root", type=Path, required=True)
    parser.add_argument("--provider", required=True)
    parser.add_argument("--halt-before")
    parser.add_argument("--halted", type=Path)
    options = parser.parse_args()

    sdk = openai.AsyncOpenAI(
        api_key=KEY,
        max_retries=0,
        base_url=options.provider + "/v1",
        http_client=httpx.AsyncClient(trust_env=False),
    )
    ledger = WeeklySpendBudget(options.state_root.parent / "openai-spend.json", limit_usd=Decimal("5"))
    adapter = OpenAICopilotAdapter(model="local-no-network", api_key=KEY, client=sdk, spend_budget=ledger)
    app = create_product_app(
        repository_root=ROOT, state_root=options.state_root, application_port=options.port, copilot=adapter
    )
    if options.halt_before:
        steps = app.state.product_runtime.service.copilot_steps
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
