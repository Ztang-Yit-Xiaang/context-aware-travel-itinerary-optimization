"""Retry in a real browser: a finished model step is never sent twice.

The app runs on a local port, the OpenAI SDK is the real one bound to an in-process transport,
and Chromium clicks the page. Every count is a request the application sent to the provider.
A is the first model request of a message (TravelTurn); B is the second request of an edit
(OpenAIInterpretationSchemaV2). The last request of the first attempt loses its response.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import socket
import threading
import time
from decimal import Decimal
from pathlib import Path

import pytest

pytest.importorskip("playwright.sync_api")
httpx = pytest.importorskip("httpx")
openai = pytest.importorskip("openai")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import Error, expect, sync_playwright  # noqa: E402

from itinerary_system.product_app.api import create_product_app  # noqa: E402
from itinerary_system.product_app.openai_copilot import (  # noqa: E402
    OpenAICopilotAdapter,
    OpenAIInterpretationSchemaV2,
)
from itinerary_system.product_app.provider_spend import WeeklySpendBudget  # noqa: E402
from tests.product_app.browser.test_w4_copilot_journey import CHROME_CANDIDATES  # noqa: E402
from tests.product_app.copilot_fixture import travel_turn  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
A, B = "TravelTurn", "OpenAIInterpretationSchemaV2"
KEY = "synthetic-offline-marker"


class _Provider:
    """The provider's side of the wire: counts requests and loses one response."""

    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.mode = "single"

    def start(self, mode):
        self.calls.clear()
        self.mode = mode

    def counts(self):
        names = [name for name, _ in self.calls]
        return names.count(A), names.count(B)

    async def __call__(self, request):
        assert request.method == "POST" and str(request.url) == "http://127.0.0.1:9/v1/responses"
        wire = json.loads(request.content)
        name = wire["text"]["format"]["name"]
        self.calls.append((name, hashlib.sha256(request.content).hexdigest()))
        if len(self.calls) == (1 if self.mode == "single" else 2):
            raise httpx.ReadTimeout("response lost after the provider received the request", request=request)
        if self.mode == "single":
            result = travel_turn("discuss", "Review complete. No itinerary change was made.")
        elif name == A:
            result = travel_turn("edit_request", "")
        else:
            result = OpenAIInterpretationSchemaV2(
                schema_version="copilot-interpretation-v2",
                state="proposal_ready",
                assistant_message="Preview the lock.",
                intents=[
                    {
                        "type": "lock_stop",
                        "target_stop_id": "golden_gate_bridge",
                        "candidate_id": None,
                        "parameters": None,
                    }
                ],
            )
        message = {
            "type": "message",
            "id": "msg_synthetic",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "annotations": [], "text": result.model_dump_json()}],
        }
        body = {
            "id": "resp_synthetic",
            "object": "response",
            "created_at": 1788836400,
            "status": "completed",
            "model": wire["model"],
            "output": [message],
            "usage": {"input_tokens": 1000, "output_tokens": 500, "total_tokens": 1500},
        }
        return httpx.Response(200, request=request, json=body)


@pytest.fixture(scope="module")
def retry_app(tmp_path_factory):
    temp = tmp_path_factory.mktemp("retry-browser")
    provider = _Provider()
    transport = httpx.AsyncClient(transport=httpx.MockTransport(provider), trust_env=False)
    sdk = openai.AsyncOpenAI(api_key=KEY, max_retries=0, base_url="http://127.0.0.1:9/v1", http_client=transport)
    ledger = WeeklySpendBudget(temp / "openai-spend.json", limit_usd=Decimal("5"))
    adapter = OpenAICopilotAdapter(model="local-no-network", api_key=KEY, client=sdk, spend_budget=ledger)
    with pytest.MonkeyPatch.context() as patch, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        patch.delenv("DATABASE_URL", raising=False)
        for name, value in {
            "PRODUCT_APP_ORIGIN": url,
            "PRODUCT_COPILOT_ADAPTER": "openai",
            "PRODUCT_MAP_PROVIDER": "maplibre_pmtiles",
            "OPENAI_COPILOT_MODEL": "local-no-network",
            "OPENAI_API_KEY": KEY,
        }.items():
            patch.setenv(name, value)
        app = create_product_app(
            repository_root=ROOT, state_root=temp / "state", application_port=port, copilot=adapter
        )
        config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=port,
            # This server shares the pytest process. Preserve the handlers
            # and level of uvicorn.error for subsequent preview diagnostics.
            log_config=None,
            timeout_keep_alive=1,
            timeout_graceful_shutdown=5,
        )
        server = uvicorn.Server(config)
        thread = threading.Thread(
            target=lambda: asyncio.run(server.serve(sockets=[sock]), loop_factory=asyncio.SelectorEventLoop),
            daemon=True,
        )
        thread.start()
        try:
            deadline = time.monotonic() + 30
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(0.05)
            assert server.started
            yield url, provider, app.state.product_runtime.service, ledger
        finally:
            server.should_exit = True
            thread.join(timeout=20)
            asyncio.run(transport.aclose())
            assert not thread.is_alive(), "the test server did not stop"


@pytest.fixture(scope="module")
def chromium():
    with sync_playwright() as runtime:
        installed = next((path for path in CHROME_CANDIDATES if path.is_file()), None)
        try:
            browser = runtime.chromium.launch(
                headless=True,
                executable_path=str(installed) if installed else None,
                channel=None if installed or Path(runtime.chromium.executable_path).is_file() else "chrome",
                args=["--disable-background-networking", "--disable-component-update"],
            )
        except Error as error:
            if "not found" in str(error) or "Executable doesn't exist" in str(error):
                pytest.skip("Requires installed Playwright Chromium or Chrome")
            raise
        yield browser
        browser.close()


@pytest.mark.parametrize(("width", "height"), [(1366, 900), (390, 844)])
@pytest.mark.parametrize("mode", ["single", "edit"])
def test_retry_reads_the_status_and_one_confirmation_sends_only_the_unfinished_step(
    retry_app, chromium, width, height, mode
):
    url, provider, service, ledger = retry_app
    provider.start(mode)
    spent_before = ledger.spent_usd()
    context = chromium.new_context(viewport={"width": width, "height": height}, service_workers="block")
    page = context.new_page()
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url + "/") else route.abort())
    page.set_default_timeout(20_000)
    posts, reads = [], []

    def record(request):
        if request.method == "POST" and request.url.endswith("/copilot/messages"):
            posts.append((request.url.split("/")[-3], request.post_data_json))
        if request.method == "GET" and "/copilot/messages/" in request.url and request.url.endswith("/status"):
            reads.append(request.url)

    page.on("request", record)

    def open_chat():
        page.locator("#app-shell").wait_for(timeout=30_000)
        if page.locator("#open-copilot").is_visible():
            page.locator("#open-copilot").click()
        else:
            page.locator("button:visible").filter(has_text="Copilot").first.click()
        page.locator("#copilot-dock").wait_for()

    def retry_button():
        return page.locator(".copilot-recovery-actions button").filter(has_text="Retry").last

    def choice(name):
        return page.locator(".copilot-recovery-choices").last.get_by_role("button", name=name, exact=True)

    try:
        page.goto(url + "/app", wait_until="domcontentloaded")
        open_chat()
        box = page.locator("#copilot-input")
        # A plain driving total no longer calls the provider. Exercise a real advice turn.
        box.fill("Lock Golden Gate Bridge" if mode == "edit" else "What could make our longest drive more enjoyable?")
        box.press("Enter")
        retry_button().wait_for()
        first = (1, 0) if mode == "single" else (1, 1)
        assert provider.counts() == first and len(posts) == 1

        # Retry reads the saved status of the message. Nothing is sent to the provider.
        with page.expect_response(lambda response: response.url.endswith("/status")) as checked:
            retry_button().click()
        status = checked.value.json()
        assert checked.value.status == 200 and status["state"] == "unknown" and status["can_retry"]
        expect(choice("View last result")).to_be_visible()
        expect(choice("Retry unfinished step")).to_be_visible()
        assert provider.counts() == first and len(posts) == 1
        fits = page.evaluate(
            "() => [...document.querySelectorAll('.copilot-recovery-choices button')].every(button => {"
            " const box = button.getBoundingClientRect();"
            " return box.left >= 0 && box.right <= innerWidth && box.height >= 40; })"
        )
        assert fits, "both choices fit the viewport and are large enough to tap"

        # Looking at the last result and reloading the page send nothing either.
        choice("View last result").click()
        page.wait_for_load_state("networkidle")
        page.reload(wait_until="domcontentloaded")
        open_chat()
        retry_button().wait_for()
        assert provider.counts() == first and len(posts) == 1

        # One confirmation, clicked twice, sends the unfinished step once and nothing else.
        with page.expect_response(lambda response: response.url.endswith("/status")):
            retry_button().click()
        with page.expect_response(lambda response: response.url.endswith("/copilot/messages")) as answered:
            choice("Retry unfinished step").dblclick()
        assert b"turn.completed" in answered.value.body()
        page.wait_for_load_state("networkidle")
        expected = (2, 0) if mode == "single" else (1, 2)
        assert provider.counts() == expected
        (session_id, original), (_, retried) = posts
        assert retried["retry_of"] == original["client_message_id"] != retried["client_message_id"]
        assert retried["retry_generation"] == status["generation"]
        # The step sent a second time is byte for byte the request whose response was lost.
        assert provider.calls[-1] == provider.calls[-2]

        final = service.copilot_message_status(service.workspace.get(session_id), original["client_message_id"])
        assert final["state"] == "completed" and not final["can_retry"]
        assert final["completed_by"] == retried["client_message_id"]
        assert [(step["name"], step["attempts"]) for step in final["steps"]] == (
            [(A, 2)] if mode == "single" else [(A, 1), (B, 2)]
        )
        # Every request the provider received is charged once: a lost response at the held
        # amount, a reply at its metered cost.
        assert Decimal("0.10") < ledger.spent_usd() - spent_before < Decimal("0.11")
        assert len(reads) == 2
    finally:
        context.close()
