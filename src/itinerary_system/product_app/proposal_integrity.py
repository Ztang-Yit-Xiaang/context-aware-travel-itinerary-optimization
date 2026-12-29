"""Integrity hashes and persisted-timestamp certificate replay for registered proposals."""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any

from ..research_artifacts import stable_content_hash
from .proposal_evidence import (  # noqa: F401  (re-exported: callers import these from here)
    ALL_ROLE_VALUES,
    EVALUATED_STOP_ROLES,
    _accounting_evidence_without_identity,
    _attach_role_proposal_evidence,
    _attach_time_window_proposal_evidence,
    _canonical_duration_record,
    _canonical_time_window_record,
    _clock_minutes,
    _copilot_name_aliases,
    _copilot_plan_place,
    _expected_role_constraint_warning_codes,
    _expected_role_owner_strength,
    _first_plan_field,
    _plan_clock_minute,
    _plan_opening_window,
    _role_changes_match_states,
    _role_only_selected_stop_change,
    _role_states_match_plan,
    _time_window_changes_match_traces,
    _time_window_traces_match_plan,
    _valid_clock,
    _valid_clock_minute_number,
    _valid_duration_change,
    _valid_duration_cost_policy,
    _valid_duration_minutes,
    _valid_finite_number,
    _valid_nonnegative_finite,
    _valid_role_change,
    _valid_role_cost_policy,
    _valid_time_window_change,
    _valid_time_window_cost_policy,
    _valid_time_window_route_evidence,
    _valid_time_window_schedule_accounting,
    _valid_time_window_trace,
)
from .workspace import WorkspaceError


def _browser_json_value(value: Any) -> Any:
    """Write whole-number floats as integers, as the browser's JSON does."""

    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {key: _browser_json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_browser_json_value(item) for item in value]
    return value


def _draft_content_hash(operations: list[Any]) -> str:
    """Hash the draft exactly as the page does, so the page can check the binding.

    Map-stop operations carry router floats such as ``1200.0`` and a name the
    user typed; Python's default JSON would write ``1200.0`` and escape non-ASCII
    text, while the browser writes ``1200`` and raw UTF-8.
    """

    records = []
    for operation in operations:
        raw = operation.as_dict() if hasattr(operation, "as_dict") else dict(operation)
        records.append(
            {
                "operation_id": str(raw.get("operation_id") or ""),
                "type": str(raw.get("type") or ""),
                "target": str(raw.get("target") or ""),
                "parameters": dict(raw.get("parameters") or {}),
                "source": str(raw.get("source") or ""),
                "evidence_refs": list(raw.get("evidence_refs") or ()),
            }
        )
    raw_json = json.dumps(
        _browser_json_value({"operations": records}),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )
    return hashlib.sha256(raw_json.encode("utf-8")).hexdigest()[:16]


def _role_integrity_payload(proposal):
    payload = {key: value for key, value in proposal.items() if key != "role_proposal_integrity"}
    # Endpoint changes contain the full route receipt. Its numeric fields
    # include integers and floats with the same name in different records.
    if payload.get("execution_mode") == "atomic_combined_independent_evaluation":
        return _browser_json_value(payload)
    return payload


def _attach_role_proposal_integrity(
    proposal: dict[str, Any],
    mutation_token: str | None,
) -> None:
    if not isinstance(mutation_token, str) or not mutation_token:
        raise WorkspaceError("invalid_session_token", 403)
    encoded = json.dumps(
        _role_integrity_payload(proposal),
        allow_nan=False,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    proposal["role_proposal_integrity"] = {
        "schema_version": "evaluated-role-proposal-integrity-v1",
        "algorithm": "hmac-sha256-session-token-v1",
        "digest": hmac.new(
            mutation_token.encode("utf-8"),
            encoded,
            hashlib.sha256,
        ).hexdigest(),
    }


def _verify_role_proposal_integrity(
    proposal: dict[str, Any],
    mutation_token: str | None,
) -> None:
    integrity = proposal.get("role_proposal_integrity")
    if (
        not isinstance(mutation_token, str)
        or not mutation_token
        or not isinstance(integrity, dict)
        or set(integrity) != {"schema_version", "algorithm", "digest"}
        or integrity.get("schema_version") != "evaluated-role-proposal-integrity-v1"
        or integrity.get("algorithm") != "hmac-sha256-session-token-v1"
        or not isinstance(integrity.get("digest"), str)
    ):
        raise WorkspaceError("draft_role_proposal_invalid", 409)
    encoded = json.dumps(
        _role_integrity_payload(proposal),
        allow_nan=False,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    expected = hmac.new(
        mutation_token.encode("utf-8"),
        encoded,
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(integrity["digest"], expected):
        raise WorkspaceError("draft_role_proposal_invalid", 409)


def _alert_day(plan: dict[str, Any], day: int) -> tuple | None:
    """Compare the actual visit records and both overnight anchors, not just the day number."""
    sequence = next((row["stop_ids"] for row in plan["ordered_days"] if row["day"] == day), None)
    stops = {}
    for row in plan["selected_stops"]:
        if row.get("day") != day:
            continue
        # The optimizer also emits stop_id when the catalog already supplies poi_id.
        stop_id = row.get("poi_id") or row.get("stop_id")
        if not stop_id or row.get("stop_id", stop_id) != stop_id or stop_id in stops:
            return None
        stops[stop_id] = {key: value for key, value in row.items() if key != "stop_id"}
    route_id = plan["route_ids_by_day"].get(str(day))
    if not route_id or not sequence or len(sequence) != len(stops) or set(sequence) != set(stops):
        return None
    hotels = plan["lodging_assignments"]
    return sequence, stops, route_id, hotels.get(str(day - 1)), hotels.get(str(day))


def local_edit_review(
    original: dict[str, Any],
    original_check: dict[str, Any],
    parent: dict[str, Any],
    child: dict[str, Any],
    diff: dict[str, Any],
    certificate: dict[str, Any],
) -> dict[str, Any] | None:
    """A separate, replayable decision about the edit. Never change the evaluator's verdict.

    A saved trip can carry forward only weather failures from the independently
    checked original. Compare the immediate parent too, so a resolved alert
    cannot be reintroduced by a subsequent edit. Restrict this to local changes
    with the same trip context, overnight anchors and evidence on each alert day.
    """
    days = {row["day"] for row in parent["ordered_days"]}
    unchanged = set(diff.get("unchanged_days") or ())
    # The original may be a supplied itinerary with no generating solver
    # run. Its weather finding is evidence of the old alert only. The child
    # must have its own fully grounded run and no other blocking findings.
    if (
        certificate.get("artifact_grounding_status") != "PASSED"
        or certificate.get("blocking_warning_count") != certificate.get("failure_count")
        or not unchanged < days
        or days != {row["day"] for row in child["ordered_days"]}
        or days != {row["day"] for row in original["ordered_days"]}
        or diff.get("parent_plan_id") != parent["plan_id"]
        or diff.get("child_plan_id") != child["plan_id"]
        or child.get("parent_plan_id") != parent["plan_id"]
        or diff.get("lodging_changes")
        or parent["lodging_assignments"] != child["lodging_assignments"]
        or any(
            original.get(key) != parent.get(key) or parent.get(key) != child.get(key)
            for key in ("catalog_snapshot_id", "context_snapshot_id")
        )
    ):
        return None
    for plan, check in ((original, original_check), (child, certificate)):
        route = check.get("route_validation") or {}
        if (
            check.get("plan_id") != plan["plan_id"]
            or check.get("plan_content_hash") != plan["content_hash"]
            or check.get("evaluation_status") != "FAILED"
            or check.get("hard_feasibility_status") != "FAILED"
            or check.get("comparison_eligibility") != "ineligible"
            or check.get("eligible") is not False
            or check.get("reward_eligibility") is not False
            or not check.get("failures")
            or check.get("failure_count") != len(check["failures"])
            or route.get("publication_ready") is not True
            or not route.get("required_leg_count")
            or route.get("errors")
            or any(route.get(key) != 0 for key in ("missing_leg_count", "invalid_value_count", "fallback_leg_count"))
            or route.get("required_leg_count") != route.get("present_leg_count")
            or route.get("required_leg_count") != route.get("road_validated_leg_count")
            or not route.get("source_content_sha256")
            or route.get("context_snapshot_id") != plan["context_snapshot_id"]
            or check.get("content_hash") != stable_content_hash({k: v for k, v in check.items() if k != "content_hash"})
        ):
            return None
    alerts = []
    for finding in certificate["failures"]:
        refs = finding.get("evidence_refs") or ()
        if (
            finding.get("code") != "weather_infeasible"
            or finding.get("category") != "hard"
            or len(refs) != 1
            or not any(stable_content_hash(finding) == stable_content_hash(row) for row in original_check["failures"])
        ):
            return None
        stop_id = refs[0]
        day = parent["day_assignments"].get(stop_id)
        if day not in unchanged or any(plan["day_assignments"].get(stop_id) != day for plan in (original, child)):
            return None
        baseline = _alert_day(original, day)
        prefix = f"day_{day}_"
        # The evaluator always checks every day. Only schedule/combined
        # certificates publish those metrics. Require the complete set there.
        metrics = certificate.get("metrics") or {}
        has_schedule = any(k.startswith("day_") for k in metrics)
        schedule = {k: v for k, v in (original_check.get("metrics") or {}).items() if k.startswith(prefix)}
        if (
            not baseline
            or baseline[1].get(stop_id, {}).get("weather_feasible") is not False
            or baseline != _alert_day(parent, day)
            or baseline != _alert_day(child, day)
            or not schedule
            or (has_schedule and schedule != {k: v for k, v in metrics.items() if k.startswith(prefix)})
        ):
            return None
        alerts.append({"day": day, "stop_id": stop_id})
    review = {
        "schema_version": "local-edit-review-v1",
        "parent_plan_id": parent["plan_id"],
        "parent_plan_content_hash": parent["content_hash"],
        "child_plan_id": child["plan_id"],
        "child_plan_content_hash": child["content_hash"],
        "certificate_content_hash": certificate["content_hash"],
        "diff_content_hash": stable_content_hash(diff),
        "edited_days": sorted(days - unchanged),
        "alerts": alerts,
    }
    return {**review, "content_hash": stable_content_hash(review)}


def _replay_direct_certificate_with_persisted_timestamp(
    certificate: dict[str, Any],
    proposal: dict[str, Any],
) -> dict[str, Any]:
    """Accept the inspected certificate only after exact independent replay."""
    evidence = proposal.get("certificate_schedule_evidence")
    stored = (
        evidence.get("certificate_record") if isinstance(evidence, dict) else proposal.get("evaluation_certificate")
    )
    if not isinstance(stored, dict) or not isinstance(stored.get("evaluated_at"), str) or not stored["evaluated_at"]:
        raise WorkspaceError("acceptance_proposal_invalid", 409)
    stored_hash = stored.get("content_hash")
    expected_hashes = [
        stored_hash,
        proposal.get("certificate_content_hash"),
        (proposal.get("certificate_identity") or {}).get("content_hash"),
    ]
    if isinstance(evidence, dict):
        expected_hashes.extend(
            (
                evidence.get("certificate_content_hash"),
                (proposal.get("schedule_impact_identity") or {}).get("certificate_content_hash"),
            )
        )
        payload = {key: value for key, value in evidence.items() if key != "content_hash"}
        if stable_content_hash(payload) != evidence.get("content_hash"):
            raise WorkspaceError("acceptance_proposal_invalid", 409)
    stored_payload = {key: value for key, value in stored.items() if key != "content_hash"}
    if (
        any(not isinstance(value, str) or not value for value in expected_hashes)
        or len(set(expected_hashes)) != 1
        or stable_content_hash(stored_payload) != stored_hash
    ):
        raise WorkspaceError("acceptance_proposal_invalid", 409)
    replayed = json.loads(json.dumps(certificate, allow_nan=False))
    replayed["evaluated_at"] = stored["evaluated_at"]
    replayed["content_hash"] = stable_content_hash(
        {key: value for key, value in replayed.items() if key != "content_hash"}
    )
    if replayed != stored:
        raise WorkspaceError("acceptance_proposal_invalid", 409)
    return replayed


def _replay_role_certificate_with_persisted_timestamp(
    certificate: dict[str, Any],
    existing_proposal: dict[str, Any],
) -> dict[str, Any]:
    """Recreate the exact certificate using its persisted evaluation timestamp."""

    evidence = existing_proposal.get("certificate_role_evidence") or {}
    stored = evidence.get("certificate_record")
    if not isinstance(stored, dict):
        raise WorkspaceError("draft_role_proposal_invalid", 409)
    stored_payload = dict(stored)
    stored_hash = stored_payload.pop("content_hash", None)
    outer_payload = dict(evidence)
    outer_hash = outer_payload.pop("content_hash", None)
    certificate_hashes = {
        existing_proposal.get("certificate_content_hash"),
        (existing_proposal.get("certificate_identity") or {}).get("content_hash"),
        evidence.get("certificate_content_hash"),
        (existing_proposal.get("role_impact_identity") or {}).get("certificate_content_hash"),
        stored_hash,
    }
    if (
        stable_content_hash(stored_payload) != stored_hash
        or stable_content_hash(outer_payload) != outer_hash
        or len(certificate_hashes) != 1
        or not isinstance(stored.get("evaluated_at"), str)
        or not stored["evaluated_at"]
    ):
        raise WorkspaceError("draft_role_proposal_invalid", 409)
    replayed = json.loads(json.dumps(certificate, allow_nan=False))
    replayed["evaluated_at"] = stored["evaluated_at"]
    replay_payload = dict(replayed)
    replay_payload.pop("content_hash", None)
    replayed["content_hash"] = stable_content_hash(replay_payload)
    if replayed != stored:
        raise WorkspaceError("draft_role_proposal_invalid", 409)
    return replayed
