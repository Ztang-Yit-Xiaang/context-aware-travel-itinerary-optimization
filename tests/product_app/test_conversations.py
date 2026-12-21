from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest

import itinerary_system.product_app.conversations as conversation_module
from itinerary_system.product_app.conversations import ConversationError, ConversationRepository
from itinerary_system.product_app.models import CopilotTurnV1, ProductSession


class Clock:
    def __init__(self, value: datetime) -> None:
        self.value = value

    def __call__(self) -> datetime:
        return self.value


def session(*, suffix: str | None = None) -> ProductSession:
    return ProductSession(
        session_id=f"session_{suffix or uuid4().hex}",
        mutation_token_salt="0" * 32,
        mutation_token_verifier="0" * 64,
        trip_id="california-coast",
        run_id="demo-run",
        revision=0,
        accepted_plan_id="plan-original",
    )


def turn(message: str = "Keep café time ☕", *, client_suffix: str | None = None) -> CopilotTurnV1:
    timestamp = datetime(2026, 8, 5, 12, tzinfo=UTC).isoformat()
    return CopilotTurnV1(
        turn_id=f"copilot_turn_{uuid4().hex}",
        client_message_id=f"client_message_{client_suffix or uuid4().hex}",
        context_revision=0,
        provider="deterministic",
        model=None,
        prompt_version="copilot-prompt-v1",
        prompt_sha256="a" * 64,
        state="completed",
        user_message=message,
        assistant_message="I’ll preserve that stop.",
        interpretation=None,
        error_code=None,
        created_at=timestamp,
        completed_at=timestamp,
    )


def assert_code(code: str):
    return pytest.raises(ConversationError, match=f"^{code}$")


def test_round_trip_is_utf8_stable_atomic_and_uses_shared_layout_lock(tmp_path: Path) -> None:
    now = datetime(2026, 8, 5, 9, tzinfo=UTC)
    repository = ConversationRepository(tmp_path / "state", clock=Clock(now))
    owner = session(suffix="1" * 32)

    created = repository.get_or_create(owner)
    saved = repository.append_turn(created.conversation_id, owner.session_id, turn())
    restored = repository.get(created.conversation_id, owner.session_id)

    assert restored == saved
    assert restored.revision == 1
    assert restored.turns[0].user_message == "Keep café time ☕"
    assert restored.expires_at == (now + timedelta(days=30)).isoformat()
    assert repository.lock_path == tmp_path / "state" / "locks" / "layout.lock"
    raw = (repository.root / f"{created.conversation_id}.json").read_bytes()
    assert "café".encode() in raw
    assert raw.endswith(b"\n")
    assert not any(path.name.startswith(".tmp-") for path in repository.root.iterdir())
    assert json.loads(raw)["schema_version"] == "product-conversation-v1"


def test_client_message_id_is_idempotent_only_for_the_same_message(tmp_path: Path) -> None:
    repository = ConversationRepository(tmp_path / "state")
    owner = session()
    conversation = repository.get_or_create(owner)
    client_suffix = uuid4().hex
    first = turn("same", client_suffix=client_suffix)
    after_first = repository.append_turn(conversation.conversation_id, owner.session_id, first)
    duplicate = turn("same", client_suffix=client_suffix)

    after_duplicate = repository.append_turn(conversation.conversation_id, owner.session_id, duplicate)

    assert after_duplicate == after_first
    with assert_code("message_id_conflict"):
        repository.append_turn(
            conversation.conversation_id,
            owner.session_id,
            turn("different", client_suffix=client_suffix),
        )


def test_session_ownership_path_and_schema_fail_closed(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    repository = ConversationRepository(state_root)
    owner = session()
    other = session()
    conversation = repository.get_or_create(owner)

    with assert_code("conversation_session_mismatch"):
        repository.get(conversation.conversation_id, other.session_id)
    with assert_code("invalid_conversation_id"):
        repository.get("../../decisions", owner.session_id)

    path = repository.root / f"{conversation.conversation_id}.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload["unexpected"] = True
    path.write_text(json.dumps(payload), encoding="utf-8")
    with assert_code("conversation_invalid"):
        repository.get(conversation.conversation_id, owner.session_id)


def test_initialization_rejects_malformed_and_oversize_recovery_files(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    conversations = state_root / "conversations"
    conversations.mkdir(parents=True)
    malformed = conversations / f"conversation_{uuid4().hex}.json"
    malformed.write_text("{not-json", encoding="utf-8")

    with assert_code("conversation_store_invalid"):
        ConversationRepository(state_root)

    malformed.write_bytes(b"{" + b"x" * (1024 * 1024) + b"}")
    with assert_code("conversation_store_invalid"):
        ConversationRepository(state_root)


def test_failed_write_leftover_never_blocks_startup_or_loads_as_a_conversation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from itinerary_system.product_app import persistence

    state_root = tmp_path / "state"
    repository = ConversationRepository(state_root)
    owner = session()
    conversation = repository.get_or_create(owner)

    # A failed replace whose cleanup also fails (a Windows file lock) leaves a temporary file.
    def failed_replace(_source: Path, _destination: Path) -> None:
        raise OSError("synthetic replace failure")

    real_unlink = Path.unlink

    def locked_unlink(path: Path, missing_ok: bool = False) -> None:
        if path.name.startswith(".tmp-"):
            raise OSError("synthetic file lock")
        real_unlink(path, missing_ok=missing_ok)

    with monkeypatch.context() as patch:
        patch.setattr(persistence.LocalStateLayout, "_replace_with_transient_retry", staticmethod(failed_replace))
        patch.setattr(Path, "unlink", locked_unlink)
        with pytest.raises(ConversationError):
            repository.append_turn(conversation.conversation_id, owner.session_id, turn())
    failed_leftovers = [path for path in repository.root.iterdir() if path.name.startswith(".tmp-")]
    assert len(failed_leftovers) == 1
    # A process killed mid-write leaves one too, with partial content.
    (repository.root / f".tmp-{uuid4().hex}.json").write_bytes(b'{"partial":')

    # Loaders skip leftovers while they exist; a restart removes them under the layout lock.
    assert repository.get(conversation.conversation_id, owner.session_id) == conversation
    assert repository.get_or_create(session()).conversation_id != conversation.conversation_id
    restarted = ConversationRepository(state_root)
    assert restarted.get(conversation.conversation_id, owner.session_id) == conversation
    assert not any(path.name.startswith(".tmp-") for path in restarted.root.iterdir())


def test_retention_delete_one_and_delete_all(tmp_path: Path) -> None:
    clock = Clock(datetime(2026, 8, 5, tzinfo=UTC))
    repository = ConversationRepository(tmp_path / "state", clock=clock)
    first_owner = session()
    second_owner = session()
    first = repository.get_or_create(first_owner)
    second = repository.get_or_create(second_owner)

    assert repository.delete(first.conversation_id, first_owner.session_id)
    assert not repository.delete(first.conversation_id, first_owner.session_id)
    assert repository.delete_all() == 1
    assert not (repository.root / f"{second.conversation_id}.json").exists()

    expiring = repository.get_or_create(session())
    clock.value += timedelta(days=30, seconds=1)
    assert repository.purge_expired() == 1
    with assert_code("unknown_conversation"):
        repository.get(expiring.conversation_id, expiring.session_id)


def test_capacity_and_turn_limits_never_truncate_active_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(conversation_module, "MAX_FILES", 2)
    monkeypatch.setattr(conversation_module, "MAX_TURNS", 1)
    repository = ConversationRepository(tmp_path / "state")
    first_owner = session()
    first = repository.get_or_create(first_owner)
    repository.get_or_create(session())

    with assert_code("conversation_capacity_reached"):
        repository.get_or_create(session())

    saved = repository.append_turn(first.conversation_id, first_owner.session_id, turn("first"))
    with assert_code("conversation_turn_limit_reached"):
        repository.append_turn(first.conversation_id, first_owner.session_id, turn("second"))
    assert repository.get(first.conversation_id, first_owner.session_id) == saved


def test_preferences_expire_by_their_saved_time_not_the_file_time(tmp_path: Path) -> None:
    # The hosted store restores every file on restart, so a file's modified time is the
    # restart time. Retention must follow the time the preferences were saved.
    import os

    clock = Clock(datetime(2026, 8, 5, tzinfo=UTC))
    preferences = tmp_path / "state" / "preferences"
    preferences.mkdir(parents=True)

    def saved(session_id: str, updated: datetime) -> Path:
        path = preferences / f"{session_id}.json"
        record = {
            "version": f"copilot_turn_{uuid4().hex}",
            "updated_at": updated.isoformat(),
            "signals": {},
            "ratings": [],
        }
        path.write_text(json.dumps(record), encoding="utf-8")
        return path

    old = saved(f"session_{uuid4().hex}", clock.value - timedelta(days=31))
    recent = saved(f"session_{uuid4().hex}", clock.value - timedelta(days=1))
    restored = clock.value.timestamp()
    os.utime(old, (restored, restored))
    os.utime(recent, (restored - 60 * 86400, restored - 60 * 86400))

    ConversationRepository(tmp_path / "state", clock=clock).purge_expired()
    assert not old.exists()
    assert recent.exists()


@pytest.mark.parametrize(
    "damage",
    [
        '{"version": 7}',
        "{not json",
        '{"version": "copilot_turn_x", "updated_at": "yesterday", "signals": {}, "ratings": []}',
    ],
    ids=["wrong shape", "not json", "unreadable time"],
)
def test_one_damaged_saved_preference_does_not_stop_the_shared_repository(tmp_path: Path, caplog, damage) -> None:
    # Trial visitors share one repository. One record that failed validation made the
    # repository refuse to start (conversation_store_invalid) for every visitor.
    clock = Clock(datetime(2026, 8, 5, tzinfo=UTC))
    preferences = tmp_path / "state" / "preferences"
    preferences.mkdir(parents=True)

    def saved(updated: datetime) -> tuple[str, Path]:
        session_id = f"session_{uuid4().hex}"
        path = preferences / f"{session_id}.json"
        record = {
            "version": f"copilot_turn_{uuid4().hex}",
            "updated_at": updated.isoformat(),
            "signals": {},
            "ratings": [],
        }
        path.write_text(json.dumps(record), encoding="utf-8")
        return session_id, path

    _expired_id, expired = saved(clock.value - timedelta(days=31))
    valid_id, valid = saved(clock.value - timedelta(days=1))
    damaged_id = f"session_{uuid4().hex}"
    damaged = preferences / f"{damaged_id}.json"
    damaged.write_text(damage, encoding="utf-8")
    kept = valid.read_bytes()

    with caplog.at_level("WARNING"):
        repository = ConversationRepository(tmp_path / "state", clock=clock)
    # Each record is handled on its own: expired removed, valid untouched, damaged left in place.
    assert not expired.exists()
    assert valid.read_bytes() == kept
    assert damaged.read_text(encoding="utf-8") == damage
    report = "\n".join(record.getMessage() for record in caplog.records)
    assert "Skipped 1 unreadable saved-preference record(s)" in report
    assert damaged_id not in report and damage not in report

    # The other visitor chats and loads their preferences as before.
    owner = replace(session(), session_id=valid_id)
    conversation = repository.get_or_create(owner)
    repository.append_turn(conversation.conversation_id, valid_id, turn("hello"))
    assert repository.travel_profile(valid_id).summary() is not None
    # Only the visitor whose record is damaged is told, and the periodic cleanup still runs.
    with assert_code("preference_store_invalid"):
        repository.travel_profile(damaged_id)
    assert repository.purge_expired() == 0
    assert damaged.exists() and valid.exists()
