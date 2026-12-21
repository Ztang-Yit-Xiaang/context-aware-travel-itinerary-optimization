"""A killed hosted process, a new one on the same PostgreSQL, and the same browser tab.

The hosted app is a real operating-system process whose two state stores are in a real
PostgreSQL. The test kills it without warning and starts a second process, which restores
both stores from the same database into new directories. Chromium keeps its tab: the exported
static page on the frontend origin, talking across origins to the API origin. Both origins
are answered locally, the page from the export directory and the API by the running process.
The provider is a local HTTP endpoint in the test process, so every count is a request the
provider received. A is the first model request of "Lock Golden Gate Bridge" (TravelTurn);
B is the second (OpenAIInterpretationSchemaV2).

A killed hosted request differs from a killed local one: its workspace transaction is never
committed, so the database holds no trace of the message itself. Only the record of sent model
requests, committed in its own short transactions, knows what left the process.

Needs ``ITINERARY_TEST_POSTGRES_DSN`` pointing at a disposable local database, as the other
PostgreSQL integration tests do, and a browser. It runs on request only: the PostgreSQL job of
the pull request checks has no browser, so this file is not part of it.
"""

from __future__ import annotations

import http.client
import json
import os
import socket
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from uuid import uuid4

import pytest

pytest.importorskip("playwright.sync_api")
pytest.importorskip("openai")
pytest.importorskip("uvicorn")
from playwright.sync_api import Error, expect  # noqa: E402

from itinerary_system.product_app import hosted  # noqa: E402
from scripts.export_product_pages import export_pages  # noqa: E402
from tests.product_app.browser.hosted_restart_app import API, FRONTEND, PUBLIC_KEY, SUPABASE  # noqa: E402
from tests.product_app.browser.test_copilot_process_restart import A, B, _Provider, chromium  # noqa: E402, F401

ROOT = Path(__file__).resolve().parents[3]
APP = Path(__file__).with_name("hosted_restart_app.py")
HOST = urllib.parse.urlsplit(API).netloc


@pytest.fixture(scope="module")
def database():
    dsn = os.environ.get("ITINERARY_TEST_POSTGRES_DSN")
    if not dsn:
        pytest.skip("explicit task-owned local PostgreSQL DSN required for the hosted process restart")
    psycopg = pytest.importorskip("psycopg")
    from psycopg.conninfo import conninfo_to_dict

    options = conninfo_to_dict(dsn)
    if (
        options.get("host") not in {"127.0.0.1", "localhost", "::1"}
        or options.get("hostaddr") not in {None, "127.0.0.1", "::1"}
        or options.get("service")
        or not options.get("dbname", "").startswith("itinerary_state_test_")
    ):
        pytest.fail("the hosted process restart requires an explicitly selected disposable local test database")
    # Migration is a test setup operation, never application boot.
    with psycopg.connect(dsn, autocommit=True) as connection:
        connection.execute(
            (ROOT / "deploy/supabase/001_itinerary_state.sql").read_text(encoding="utf-8"), prepare=False
        )
    return psycopg, dsn


def _health(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.putrequest("GET", "/healthz", skip_host=True)
        connection.putheader("Host", HOST)
        connection.endheaders()
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


class _Health:
    """The health answer of the running process, in the shape the page export reads."""

    def __init__(self, port):
        self.status, self.content = _health(port)

    def read(self, _limit=-1):
        return self.content

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        return False


class _Process:
    """One run of the hosted app. ``kill`` ends it the way a crash does: no handler runs."""

    def __init__(self, port, state, owner, provider, *halt):
        environment = os.environ.copy()
        environment["PYTHONIOENCODING"] = "utf-8"
        self.process = subprocess.Popen(
            [
                sys.executable,
                str(APP),
                "--port",
                str(port),
                "--state-root",
                str(state),
                "--owner",
                owner,
                "--provider",
                provider,
                *halt,
            ],
            cwd=ROOT,
            env=environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 120
        try:
            while True:
                assert self.process.poll() is None, "the hosted process exited before it was ready"
                assert time.monotonic() < deadline, "the hosted process was not ready within 120 seconds"
                try:
                    if _health(port)[0] == 200:
                        break
                except OSError:
                    pass
                time.sleep(0.2)
        except BaseException:
            self.kill()
            raise

    def kill(self):
        self.process.kill()
        self.process.wait(timeout=20)


@pytest.mark.parametrize(("width", "height"), [(1366, 900), (390, 844)])
@pytest.mark.parametrize("died", ["before B was registered", "while B was out"])
def test_a_killed_hosted_process_never_resends_a_finished_step_after_its_restart(
    chromium,  # noqa: F811
    database,
    tmp_path,
    width,
    height,
    died,
):
    psycopg, dsn = database
    owner = str(uuid4())
    namespaces = {"workspace": owner, "steps": hosted.step_record_namespace(owner)}
    provider = _Provider()
    halted = tmp_path / "halted"
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    unsent = died == "before B was registered"
    if not unsent:
        provider.unanswered.add(B)

    def stored(kind):
        """What the database holds for one of the two stores, read on a connection of the test."""
        with psycopg.connect(dsn, autocommit=True) as connection:
            return {
                path: json.loads(bytes(content))
                for path, content in connection.execute(
                    "SELECT path, content FROM itinerary_private.state_files WHERE namespace = %s",
                    (namespaces[kind],),
                )
                if path.endswith(".json")
            }

    def recorded_steps():
        operations = [record for path, record in stored("steps").items() if path.startswith("operation_")]
        return [
            (step["name"], [attempt["state"] for attempt in step["attempts"]], step["result"] is not None)
            for record in operations
            for step in record["steps"]
        ]

    def saved_turns():
        return [
            turn
            for path, record in stored("workspace").items()
            if path.startswith("conversations/")
            for turn in record.get("turns", [])
        ]

    first_run = _Process(
        port, tmp_path / "run1", owner, provider.url, *(["--halt-before", B, "--halted", str(halted)] if unsent else [])
    )
    second_run = None
    pages = tmp_path / "pages"
    export_pages(
        root=ROOT,
        output=pages,
        api_origin=API,
        supabase_url=SUPABASE,
        publishable_key=PUBLIC_KEY,
        opener=lambda _request, timeout: _Health(port),
        public_trial=True,
    )
    context = chromium.new_context(viewport={"width": width, "height": height}, service_workers="block")
    page = context.new_page()
    refused, in_flight = [], []

    def forward(route, address):
        local = f"http://127.0.0.1:{port}{address.path}" + (f"?{address.query}" if address.query else "")
        try:
            response = route.fetch(url=local, headers={**route.request.headers, "host": HOST})
        except Error:  # The process is dead, or it was killed while it held this request.
            route.abort("connectionrefused")
            return
        if response.status >= 400:
            refused.append((response.status, route.request.method, address.path))
        route.fulfill(response=response)

    def answer(route):
        """The page from the export directory, the API from the running process, nothing else."""
        address = urllib.parse.urlsplit(route.request.url)
        origin = f"{address.scheme}://{address.netloc}"
        request = (route.request.method, address.path)
        in_flight.append(request)
        try:
            if origin == FRONTEND:
                file = pages / (address.path.lstrip("/") or "index.html")
                if file.is_file():
                    route.fulfill(path=str(file))
                else:
                    route.fulfill(status=404, body="")
            elif origin == API:
                forward(route, address)
            else:
                route.abort()
        except Error:
            pass  # The page left or closed while its request was being answered.
        finally:
            in_flight.remove(request)

    def settle():
        """Wait until the page has no request out for a moment; it may start one after another."""
        deadline, quiet = time.monotonic() + 40, 0
        while quiet < 4:
            assert time.monotonic() < deadline, f"requests still out: {in_flight}"
            page.wait_for_timeout(250)
            quiet = 0 if in_flight else quiet + 1

    page.route("**/*", answer)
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

    def read_status():
        with page.expect_response(lambda response: response.url.endswith("/status")) as checked:
            retry_button().click()
        return checked.value.json()

    try:
        page.goto(FRONTEND + "/", wait_until="domcontentloaded")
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

        # What the database holds once the process is gone. The message's own transaction was
        # never committed; the record of sent requests was, one short transaction per request.
        assert saved_turns() == []
        assert recorded_steps() == (
            [(A, ["completed"], True)] if unsent else [(A, ["completed"], True), (B, ["sent"], False)]
        )

        second_run = _Process(port, tmp_path / "run2", owner, provider.url)

        # The same tab after the restart. The page shows the interrupted message from its own
        # storage; reading the page and the message's status sends nothing.
        page.reload(wait_until="domcontentloaded")
        open_chat()
        log = page.locator("#conversation")
        expect(log.get_by_text("Lock Golden Gate Bridge", exact=True)).to_have_count(1)
        retry_button().wait_for()
        assert provider.counts() == before

        # First Retry. The conversation does not know the message, so the page sends the same
        # identity again. A is read from the record. A step that was never registered is sent
        # now; a step whose answer is unknown is refused.
        with page.expect_response(lambda response: response.url.endswith("/copilot/messages")) as resent:
            status = read_status()
        assert status["received"] is False
        steps = {step["name"]: (step["state"], step["attempts"]) for step in status["steps"]}
        assert steps == ({A: ("completed", 1)} if unsent else {A: ("completed", 1), B: ("unknown", 1)})
        original, again = posts
        assert again["client_message_id"] == original["client_message_id"] and "retry_of" not in again
        if unsent:
            assert b"turn.completed" in resent.value.body()
            assert provider.counts() == (1, 1)
        else:
            assert b"turn.completed" not in resent.value.body()
            assert provider.counts() == (1, 1), "an unknown step is never sent again without a confirmation"
            # Second Retry. The message is now saved as failed, so the page asks.
            retry_button().wait_for()
            status = read_status()
            assert status["state"] == "unknown" and status["can_retry"] and status["received"] is True
            expect(choice("View last result")).to_be_visible()
            assert provider.counts() == (1, 1)
            with page.expect_response(lambda response: response.url.endswith("/copilot/messages")) as answered:
                choice("Retry unfinished step").dblclick()
            assert b"turn.completed" in answered.value.body()
            assert provider.counts() == (1, 2)
            confirmed = posts[-1]
            assert len(posts) == 3 and confirmed["retry_of"] == original["client_message_id"]
            assert provider.calls[-1] == provider.calls[-2], "the request sent again is the one that got no answer"

        # The reply stages its change once. Wait for the page's own preview to settle before a reload.
        expect(log).to_contain_text("This exact suggestion is staged", timeout=40_000)
        settle()
        final = (1, 1) if unsent else (1, 2)

        # Another reload shows one message, one reply and one staged change, and sends nothing.
        page.reload(wait_until="domcontentloaded")
        open_chat()
        expect(log).to_contain_text("Preserve Golden Gate Bridge as a locked commitment.", timeout=40_000)
        # The refused resend is part of the saved conversation, with the reason it was refused,
        # so the message is listed once for it and once for the attempt the traveler confirmed.
        assert log.get_by_text("Lock Golden Gate Bridge", exact=True).count() == (1 if unsent else 2)
        assert log.get_by_text("Proposed change", exact=True).count() == 1
        expect(page.locator("#copilot-dock")).to_contain_text("Draft · 1")
        assert retry_button().count() == 0
        assert provider.counts() == final

        # The database of the second process holds the finished message once.
        turns = saved_turns()
        assert [turn["error_code"] for turn in turns] == ([None] if unsent else ["copilot_outcome_unknown", None])
        assert {turn["user_message"] for turn in turns} == {"Lock Golden Gate Bridge"}
        assert page.evaluate("document.documentElement.scrollWidth - window.innerWidth") <= 0
        assert not [row for row in refused if row[0] >= 500], refused
    finally:
        page.unroute_all(behavior="ignoreErrors")
        context.close()
        for run in (first_run, second_run):
            if run is not None:
                run.kill()
        provider.close()
        with psycopg.connect(dsn, autocommit=True) as connection:
            for namespace in namespaces.values():
                connection.execute("DELETE FROM itinerary_private.state_namespaces WHERE namespace = %s", (namespace,))
