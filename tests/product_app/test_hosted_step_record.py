"""The hosted record of sent model requests survives a rolled-back request and a restart.

A hosted request keeps its workspace transaction open while the model answers. When the
request fails, that transaction rolls back and the process restarts from the database. The
record of what was sent is committed in a store of its own before each request leaves, so
the restarted process still knows it.

The provider is a counting fake behind the real adapter. Most cases use the transactional
database double; one runs against PostgreSQL where the test database is configured.
"""

from __future__ import annotations

import os
from contextlib import contextmanager
from dataclasses import replace
from uuid import uuid4

import pytest

from itinerary_system.product_app import hosted
from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter
from itinerary_system.product_app.postgres_state import PostgresStateStore
from tests.product_app import test_hosted as hosted_tests
from tests.product_app.test_copilot_step_recovery import MESSAGE, A, B, Provider
from tests.product_app.test_postgres_state import DSN, Database

ROOT = hosted_tests.ROOT
hosted_factory = hosted_tests.hosted_factory
offline_network = hosted_tests.offline_network
settings = hosted_tests.settings


class _Workspace(PostgresStateStore):
    """A workspace store whose next commit can be lost, as when the connection drops."""

    lose_commit = False

    @contextmanager
    def transaction(self):
        with super().transaction() as store:
            yield store
            if self.lose_commit:
                raise OSError("connection lost before commit")


class _Deployment:
    """One database, started as many processes as a test needs."""

    def __init__(self, factory, tmp_path, provider, connect_workspace, connect_steps, namespace, dsn=DSN):
        self.factory, self.tmp_path, self.provider = factory, tmp_path, provider
        self.connect_workspace, self.connect_steps = connect_workspace, connect_steps
        self.namespace, self.dsn, self.starts, self.settings = namespace, dsn, 0, None

    @contextmanager
    def process(self):
        self.starts += 1
        workspace = _Workspace(self.tmp_path / f"w{self.starts}", self.dsn, self.namespace, self.connect_workspace)
        workspace.events = []  # ASGI observation only; not a production adapter hook.
        steps = PostgresStateStore(
            self.tmp_path / f"s{self.starts}",
            self.dsn,
            hosted.step_record_namespace(self.namespace),
            self.connect_steps,
        )

        def configure(bundle):
            bundle.app.state.product_runtime.service.copilot = OpenAICopilotAdapter(
                model="fake-model", api_key="unused", client=self.provider
            )

        with self.factory(
            store=workspace, step_store=steps, configure=configure, chosen_settings=self.settings
        ) as bundle:
            bundle.steps = steps
            yield bundle


def _open_chat(bundle, *, visitor=False):
    """A session of the signed-in owner, or of a public-trial visitor who sends no sign-in."""
    sign_in = {} if visitor else {"Authorization": hosted_tests.TOKEN}
    base = {"Origin": hosted_tests.FRONTEND, "X-Product-Build-Id": bundle.app.state.product_runtime.build_id}
    created = bundle.client.post("/api/sessions", headers={**base, **sign_in}, json={})
    assert created.status_code == 200, created.text
    chat = {
        "session_id": created.json()["session"]["session_id"],
        "token": created.json()["mutation_token"],
        "revision": created.json()["session"]["revision"],
        "sign_in": sign_in,
    }
    conversation = bundle.client.get(f"/api/sessions/{chat['session_id']}/conversation", headers=_headers(bundle, chat))
    assert conversation.status_code == 200
    return chat


def _headers(bundle, chat):
    return {
        "Origin": hosted_tests.FRONTEND,
        "X-Product-Build-Id": bundle.app.state.product_runtime.build_id,
        "X-Session-Token": chat["token"],
        **chat["sign_in"],
    }


def _post(bundle, chat, message_id, **retry):
    return bundle.client.post(
        f"/api/sessions/{chat['session_id']}/copilot/messages",
        headers=_headers(bundle, chat),
        json={
            "expected_revision": chat["revision"],
            "client_message_id": message_id,
            "message": MESSAGE,
            **retry,
        },
    )


def _read_status(bundle, chat, message_id):
    return bundle.client.get(
        f"/api/sessions/{chat['session_id']}/copilot/messages/{message_id}/status", headers=_headers(bundle, chat)
    )


def _status(bundle, chat, message_id):
    response = _read_status(bundle, chat, message_id)
    assert response.status_code == 200
    return response.json()


def _id() -> str:
    return f"client_message_{uuid4().hex}"


def _counts(provider):
    return provider.count(A), provider.count(B)


def _unknown_step_survives_a_lost_commit_and_a_restart(deployment):
    """B is out when the request's workspace transaction is lost and the process restarts."""
    provider = deployment.provider
    provider.fail[B] = [TimeoutError()]
    message_id = _id()
    with deployment.process() as bundle:
        chat = _open_chat(bundle)
        bundle.store.lose_commit = True
        lost = _post(bundle, chat, message_id)
        assert lost.status_code == 503 and lost.json() == {"detail": "hosted_state_unavailable"}
        assert bundle.store.poisoned and bundle.owner_poison_reports == [True]
        assert not bundle.steps.poisoned
    assert _counts(provider) == (1, 1)

    with deployment.process() as bundle:
        # The workspace has no trace of the request, but the new process knows what was sent.
        status = _status(bundle, chat, message_id)
        assert status["state"] == "unknown" and status["can_retry"]
        # Only the step record knows the message: the page sends the same identity again.
        assert status["received"] is False
        assert [(step["name"], step["state"], step["attempts"]) for step in status["steps"]] == [
            (A, "completed", 1),
            (B, "unknown", 1),
        ]
        assert _counts(provider) == (1, 1)
        # The page sends the same request again after the restart: B is not sent on its own.
        replay = _post(bundle, chat, message_id)
        assert replay.status_code == 409 and replay.json() == {"detail": "copilot_outcome_unknown"}
        assert _counts(provider) == (1, 1)
        status = _status(bundle, chat, message_id)
        assert status["received"] is True and status["state"] == "unknown" and status["can_retry"]
        # The traveler confirms once; a second confirmation of the same view sends nothing.
        confirmed = _post(bundle, chat, _id(), retry_of=message_id, retry_generation=status["generation"])
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["turn"]["interpretation"]["state"] == "proposal_ready"
        assert _counts(provider) == (1, 2)
        again = _post(bundle, chat, _id(), retry_of=message_id, retry_generation=status["generation"])
        assert again.status_code == 409 and again.json() == {"detail": "copilot_operation_completed"}
        assert _counts(provider) == (1, 2)
        assert not bundle.store.poisoned and not bundle.steps.poisoned


@pytest.fixture
def deployment(hosted_factory, tmp_path):
    workspace_database, steps_database = Database(), Database()
    made = _Deployment(
        hosted_factory, tmp_path, Provider(), workspace_database.connect, steps_database.connect, hosted_tests.OWNER
    )
    made.steps_database = steps_database
    return made


def test_an_unknown_step_survives_a_lost_commit_and_a_restart(deployment) -> None:
    _unknown_step_survives_a_lost_commit_and_a_restart(deployment)
    # The record holds fingerprints and parsed replies, never the traveler's words.
    stored = b"".join(deployment.steps_database.contents(hosted.step_record_namespace(hosted_tests.OWNER)).values())
    assert stored and MESSAGE.encode() not in stored and b"Golden Gate" not in stored


def test_finished_steps_are_not_sent_again_when_the_reply_was_lost(deployment) -> None:
    # Both steps finished, then the commit of the reply was lost. After the restart the same
    # request is answered from the record: A=1, B=1.
    provider = deployment.provider
    message_id = _id()
    with deployment.process() as bundle:
        chat = _open_chat(bundle)
        bundle.store.lose_commit = True
        assert _post(bundle, chat, message_id).status_code == 503
    assert _counts(provider) == (1, 1)
    with deployment.process() as bundle:
        status = _status(bundle, chat, message_id)
        assert [(step["state"], step["reusable"]) for step in status["steps"]] == [("completed", True)] * 2
        rebuilt = _post(bundle, chat, message_id)
        assert rebuilt.status_code == 200
        assert rebuilt.json()["turn"]["interpretation"]["state"] == "proposal_ready"
        assert _counts(provider) == (1, 1)


def test_a_public_visitor_keeps_the_record_too_and_cannot_read_another_visitors(deployment, settings) -> None:
    # On the public trial every visitor shares the owner's store. A lost commit there used to
    # roll back the visitor's send record together with everybody's workspace changes.
    deployment.settings = replace(settings, public_trial=True)
    provider = deployment.provider
    provider.fail[B] = [TimeoutError()]
    message_id = _id()
    with deployment.process() as bundle:
        visitor = _open_chat(bundle, visitor=True)
        other = _open_chat(bundle, visitor=True)
        assert not bundle.auth.calls, "a public trial never asks for a sign-in"
        bundle.store.lose_commit = True
        assert _post(bundle, visitor, message_id).status_code == 503
    assert _counts(provider) == (1, 1)
    with deployment.process() as bundle:
        status = _status(bundle, visitor, message_id)
        assert [(step["name"], step["state"]) for step in status["steps"]] == [(A, "completed"), (B, "unknown")]
        # Another visitor's session knows nothing of this message, and cannot retry it.
        assert _read_status(bundle, other, message_id).json()["state"] == "not_received"
        stolen = _post(bundle, other, _id(), retry_of=message_id, retry_generation=status["generation"])
        assert stolen.status_code == 409 and stolen.json() == {"detail": "copilot_retry_target_unknown"}
        assert _counts(provider) == (1, 1)
        assert _post(bundle, visitor, message_id).status_code == 409
        confirmed = _post(bundle, visitor, _id(), retry_of=message_id, retry_generation=status["generation"])
        assert confirmed.status_code == 200, confirmed.text
        assert _counts(provider) == (1, 2)


def test_a_request_is_not_sent_when_its_record_cannot_be_committed(deployment) -> None:
    provider = deployment.provider
    with deployment.process() as bundle:
        chat = _open_chat(bundle)
        deployment.steps_database.write_failure = True
        refused = _post(bundle, chat, _id())
        assert refused.status_code == 503 and refused.json() == {"detail": "copilot_step_record_unavailable"}
        assert provider.sent == []
        # The record store cannot be used again in this process: the host restarts it.
        assert bundle.steps.poisoned and bundle.owner_poison_reports == [True]
        health = bundle.client.get("/healthz")
        assert health.status_code == 503


def test_step_record_survives_real_postgres_restart(hosted_factory, tmp_path) -> None:
    dsn = os.environ.get("ITINERARY_TEST_POSTGRES_DSN")
    if not dsn:
        pytest.skip("explicit task-owned local PostgreSQL DSN required for hosted restart integration")
    psycopg = pytest.importorskip("psycopg")
    from psycopg.conninfo import conninfo_to_dict

    options = conninfo_to_dict(dsn)
    if (
        options.get("host") not in {"127.0.0.1", "localhost", "::1"}
        or options.get("hostaddr") not in {None, "127.0.0.1", "::1"}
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
        # Two real connections at once: the request's open workspace transaction and the short
        # transaction that commits each sent request under a different advisory lock.
        _unknown_step_survives_a_lost_commit_and_a_restart(
            _Deployment(hosted_factory, tmp_path, Provider(), connect, connect, namespace, dsn)
        )
    finally:
        with connect(dsn) as connection:
            for owned in (namespace, hosted.step_record_namespace(namespace)):
                connection.execute("DELETE FROM itinerary_private.state_namespaces WHERE namespace = %s", (owned,))
