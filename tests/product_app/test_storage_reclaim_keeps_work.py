"""Storage cleanup under pressure never removes a trial visitor's saved trip or pending work.

Each case runs the real service and the real cleanup with a rule that is never satisfied, so
the cleanup goes as far as it is allowed to go.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from itinerary_system.product_app import trip_replanner as replanner
from tests.product_app.test_accepted_plan_rules import _official
from tests.product_app.test_plan_rules_after_edits import (
    GRIFFITH,
    _visit_minutes,
    dated_trip,
    move,
    stay,
)


def test_a_returning_trial_visitor_keeps_their_accepted_trip_and_pending_preview(monkeypatch):
    # A trial session lasts 24 hours. Storage pressure used to delete it after one idle hour,
    # with its accepted changes, although the visitor could still come back to them.
    trip = dated_trip("2026-12-17")
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    assert trip.preview(move(GRIFFITH, 6))["state"] == "eligible"
    trip.accept()
    assert trip.preview(stay(GRIFFITH, 60))["state"] == "eligible"
    service, session = trip.service, trip._refresh()
    snapshots = service.workspace._snapshots
    with snapshots.locked():
        saved = snapshots.load(session.session_id)
        saved.last_accessed_at = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
        snapshots.save(saved)
    accepted = trip.plan["content_hash"]

    service.reclaim_storage(enough=lambda: False)

    back = service.workspace.authenticate(session.session_id, trip.token)
    assert back.proposal and back.proposal["state"] == "eligible"
    assert session.trip_id in service.acceptance.trip_ids()
    assert trip.plan["content_hash"] == accepted
    # The preview made before the cleanup can still be accepted, and the result reloads.
    trip.accept()
    assert _visit_minutes(trip, GRIFFITH) == 60


def test_an_idle_trial_visitor_with_an_accepted_change_and_no_draft_is_kept():
    trip = dated_trip("2026-12-17")
    service, session = trip.service, trip._refresh()
    assert not session.draft and not session.proposal
    snapshots = service.workspace._snapshots
    with snapshots.locked():
        saved = snapshots.load(session.session_id)
        saved.last_accessed_at = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
        snapshots.save(saved)
    service.reclaim_storage(enough=lambda: False)
    assert service.workspace.authenticate(session.session_id, trip.token).accepted_plan_id == session.accepted_plan_id
    assert session.trip_id in service.acceptance.trip_ids()
