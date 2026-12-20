"""A killed server process, a new one on the same state, and the same browser tab.

The app is a real operating-system process that the test kills without warning. The provider
is a local HTTP endpoint in the test process, so every count is a request the provider
received, and the count outlives the killed process. Chromium keeps its tab across the restart.
A is the first model request of "Lock Golden Gate Bridge" (TravelTurn); B is the second
(OpenAIInterpretationSchemaV2).
"""

from __future__ import annotations

import hashlib
import json
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pytest.importorskip("playwright.sync_api")
pytest.importorskip("openai")
pytest.importorskip("uvicorn")
from playwright.sync_api import Error, expect, sync_playwright  # noqa: E402

from itinerary_system.product_app.openai_copilot import OpenAIInterpretationSchemaV2  # noqa: E402
from tests.product_app.browser.test_w4_copilot_journey import CHROME_CANDIDATES, _wait_for_health  # noqa: E402
from tests.product_app.copilot_fixture import travel_turn  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
APP = Path(__file__).with_name("restart_app.py")
A, B = "TravelTurn", "OpenAIInterpretationSchemaV2"
KEY = "synthetic-offline-marker"


class _Provider:
    """The provider's side of the wire. It can receive one request and never answer it."""

    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.unanswered: set[str] = set()
        self.received = threading.Event()
        self.closing = threading.Event()
        provider = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                content = self.rfile.read(int(self.headers["Content-Length"]))
                assert self.path == "/v1/responses"
                wire = json.loads(content)
                name = wire["text"]["format"]["name"]
                provider.calls.append((name, hashlib.sha256(content).hexdigest()))
                if name in provider.unanswered:
                    provider.unanswered.discard(name)
                    provider.received.set()
                    provider.closing.wait(60)  # The sender is killed while it waits.
                    self.close_connection = True
                    return
                if name == A:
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
                body = json.dumps(
                    {
                        "id": "resp_synthetic",
                        "object": "response",
                        "created_at": 1788836400,
                        "status": "completed",
                        "model": wire["model"],
                        "output": [message],
                        "usage": {"input_tokens": 1000, "output_tokens": 500, "total_tokens": 1500},
                    }
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def counts(self):
        names = [name for name, _ in self.calls]
        return names.count(A), names.count(B)

    def close(self):
        self.closing.set()
        self.server.shutdown()
        self.server.server_close()


class _Process:
    """One run of the app. ``kill`` ends it the way a crash does: no handler runs."""

    def __init__(self, port, state, provider, *halt):
        import os

        environment = os.environ.copy()
        environment.pop("DATABASE_URL", None)
        environment.update(
            {
                "PRODUCT_APP_ORIGIN": f"http://127.0.0.1:{port}",
                "PRODUCT_COPILOT_ADAPTER": "openai",
                "PRODUCT_MAP_PROVIDER": "maplibre_pmtiles",
                "OPENAI_COPILOT_MODEL": "local-no-network",
                "OPENAI_API_KEY": KEY,
                "PYTHONIOENCODING": "utf-8",
            }
        )
        self.process = subprocess.Popen(
            [sys.executable, str(APP), "--port", str(port), "--state-root", str(state), "--provider", provider, *halt],
            cwd=ROOT,
            env=environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            _wait_for_health(f"http://127.0.0.1:{port}", self.process)
        except BaseException:
            self.kill()
            raise

    def kill(self):
        self.process.kill()
        self.process.wait(timeout=20)


@pytest.fixture(scope="module")
def chromium():
    with sync_playwright() as runtime:
        installed = next((path for path in CHROME_CANDIDATES if path.is_file()), None)
        try:
            browser = runtime.chromium.launch(
                headless=True,
                executable_path=str(installed) if installed else None,
                args=["--disable-background-networking", "--disable-component-update"],
            )
        except Error as error:
            if "not found" in str(error) or "Executable doesn't exist" in str(error):
                pytest.skip("Requires installed Playwright Chromium or Chrome")
            raise
        yield browser
        browser.close()


@pytest.mark.parametrize(("width", "height"), [(1366, 900), (390, 844)])
@pytest.mark.parametrize("died", ["before B was registered", "while B was out"])
def test_a_killed_process_never_resends_a_finished_step_after_its_restart(chromium, tmp_path, width, height, died):
    provider = _Provider()
    state, halted = tmp_path / "state", tmp_path / "halted"
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    unsent = died == "before B was registered"
    if not unsent:
        provider.unanswered.add(B)
    first_run = _Process(port, state, provider.url, *(["--halt-before", B, "--halted", str(halted)] if unsent else []))
    second_run = None
    context = chromium.new_context(viewport={"width": width, "height": height}, service_workers="block")
    page = context.new_page()
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url + "/") else route.abort())
    page.set_default_timeout(20_000)
    posts = []
    page.on(
        "request",
        lambda request: (
            posts.append(request.post_data_json)
            if request.method == "POST" and request.url.endswith("/copilot/messages")
            else None
        ),
    )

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
        box.fill("Lock Golden Gate Bridge")
        box.press("Enter")
        deadline = time.monotonic() + 60
        while not (halted.is_file() if unsent else provider.received.is_set()):
            assert time.monotonic() < deadline, "the first process never reached the step"
            # Not time.sleep: the page's requests are answered by handlers of this thread,
            # which run only while a browser call is waiting.
            page.wait_for_timeout(50)
        before = (1, 0) if unsent else (1, 1)
        assert provider.counts() == before

        first_run.kill()
        first_run = None
        second_run = _Process(port, state, provider.url)

        # The same tab after the restart. Reading the page and the message's status sends nothing.
        page.reload(wait_until="domcontentloaded")
        open_chat()
        retry_button().wait_for()
        assert provider.counts() == before
        with page.expect_response(lambda response: response.url.endswith("/status")) as checked:
            retry_button().click()
        status = checked.value.json()
        steps = {step["name"]: (step["state"], step["attempts"]) for step in status["steps"]}
        assert status["state"] == "unknown" and status["can_retry"]
        assert steps == ({A: ("completed", 1)} if unsent else {A: ("completed", 1), B: ("unknown", 1)})
        expect(choice("View last result")).to_be_visible()
        assert provider.counts() == before

        # One confirmation of the traveler. A is read from the record; B is sent once.
        confirm = "Retry unfinished steps" if unsent else "Retry unfinished step"
        with page.expect_response(lambda response: response.url.endswith("/copilot/messages")) as answered:
            choice(confirm).dblclick()
        assert b"turn.completed" in answered.value.body()
        page.wait_for_load_state("networkidle")
        assert provider.counts() == ((1, 1) if unsent else (1, 2))
        original, retried = posts
        assert retried["retry_of"] == original["client_message_id"] != retried["client_message_id"]
        if not unsent:
            assert provider.calls[-1] == provider.calls[-2], "the request sent again is the one that got no answer"

        # The reply stages its change once. The page previews it on its own; wait for that to
        # settle, because a reload in the middle of a draft write opens the saved-action check.
        log = page.locator("#conversation")
        expect(log).to_contain_text("This exact suggestion is staged", timeout=40_000)
        page.wait_for_load_state("networkidle")

        # Another reload shows one message, one reply and one staged change, and sends nothing.
        page.reload(wait_until="domcontentloaded")
        open_chat()
        expect(log).to_contain_text("Preserve Golden Gate Bridge as a locked commitment.", timeout=40_000)
        assert log.get_by_text("Lock Golden Gate Bridge", exact=True).count() == 1
        assert log.get_by_text("Proposed change", exact=True).count() == 1
        expect(page.locator("#copilot-dock")).to_contain_text("Draft · 1")
        assert retry_button().count() == 0
        assert provider.counts() == ((1, 1) if unsent else (1, 2))
    finally:
        context.close()
        for run in (first_run, second_run):
            if run is not None:
                run.kill()
        provider.close()
