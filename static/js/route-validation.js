import { state } from "./client-state.js?v=d2846dd442663407";
import { sameJson } from "./data-integrity.js?v=d2846dd442663407";
import { exactKeys } from "./draft-rules.js?v=d2846dd442663407";

function validFiniteOrNull(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function normalizeRouteValidation(value) {
  if (!exactKeys(value, [
    "matrix_id", "context_snapshot_id", "required_leg_count", "present_leg_count",
    "road_validated_leg_count", "fallback_leg_count", "invalid_value_count",
    "missing_leg_count", "publication_ready", "source_bundle_id",
    "source_content_sha256", "errors", "warnings",
  ])) return null;
  const counts = [
    value.required_leg_count, value.present_leg_count, value.road_validated_leg_count,
    value.fallback_leg_count, value.invalid_value_count, value.missing_leg_count,
  ];
  const originalIdentity = /^route_matrix_[0-9a-f]{16}$/.test(value.matrix_id)
    && /^route_bundle_[0-9a-f]{16}$/.test(value.source_bundle_id);
  const deltaPrefix = /^[0-9a-f]{64}$/.test(value.source_content_sha256)
    ? value.source_content_sha256.slice(0, 16) : null;
  const compositeIdentity = deltaPrefix !== null
    && value.matrix_id === `route_matrix_delta_${deltaPrefix}`
    && value.source_bundle_id === `route_bundle_composite_${deltaPrefix}`;
  const editIdentity = deltaPrefix !== null
    && value.matrix_id === `route_matrix_edit_${deltaPrefix}`
    && value.source_bundle_id === `route_bundle_edit_${deltaPrefix}`;
  if ((!originalIdentity && !compositeIdentity && !editIdentity)
      || typeof value.context_snapshot_id !== "string"
      || !value.context_snapshot_id || value.context_snapshot_id.length > 128
      || !/^[0-9a-f]{64}$/.test(value.source_content_sha256)
      || !counts.every((count) => Number.isInteger(count) && count >= 0)
      || value.required_leg_count === 0
      || value.present_leg_count !== value.required_leg_count
      || value.road_validated_leg_count !== value.required_leg_count
      || value.fallback_leg_count !== 0
      || value.invalid_value_count !== 0
      || value.missing_leg_count !== 0
      || value.publication_ready !== true
      || !Array.isArray(value.errors) || value.errors.length !== 0
      || !Array.isArray(value.warnings)
      || !value.warnings.every((item) => typeof item === "string")) return null;
  return value;
}

function repairCertificateFailureCodes(proposal) {
  const failures = proposal?.repair?.certificate?.failures;
  if (!Array.isArray(failures)
      || failures.some((finding) => !exactKeys(finding, [
        "code", "message", "severity", "category", "evidence_refs",
      ])
        || typeof finding.code !== "string" || !finding.code
        || typeof finding.message !== "string" || !finding.message
        || finding.severity !== "failure"
        || typeof finding.category !== "string" || !finding.category
        || !Array.isArray(finding.evidence_refs)
        || !finding.evidence_refs.every((ref) => typeof ref === "string" && ref))) return null;
  return failures.map((finding) => finding.code);
}

function diffChangedDays(diff) {
  if (!diff || typeof diff !== "object") return null;
  const days = new Set();
  for (const key of ["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes",
    "lodging_changes", "road_changes", "duration_changes", "time_window_changes", "role_changes"]) {
    const changes = diff[key] ?? [];
    if (!Array.isArray(changes)) return null;
    for (const change of changes) {
      if (!change || typeof change !== "object") return null;
      for (const field of ["day", "from_day", "to_day"]) {
        const day = change[field];
        if (day === undefined || day === null) continue;
        if (!Number.isInteger(day) || day <= 0) return null;
        days.add(day);
      }
    }
  }
  return [...days].sort((left, right) => left - right);
}

function normalizePreviewRepair(value, proposal) {
  if (!exactKeys(value, [
    "status", "status_state", "result", "changed", "unchanged", "permissions",
    "tradeoffs", "accepted_radius", "certificate", "primary_action",
    ...(Object.hasOwn(value || {}, "plan_assessment") ? ["plan_assessment"] : []),
  ])
      || !exactKeys(value.changed, [
        "added", "removed", "affected_day_count", "road_change_count", "lodging_change_count",
      ])
      || !exactKeys(value.unchanged, ["days", "day_count"])
      || !exactKeys(value.permissions, [
        "booked_change_count", "locked_change_count", "permission_required", "message",
      ])
      || !exactKeys(value.tradeoffs, [
        "weighted_edit_cost", "preservation_rate", "utility_retained", "weather_risk_delta",
      ])
      || !exactKeys(value.certificate, [
        "id", "eligible", "evaluation_status", "failure_count", "failures",
      ])) return null;
  const integers = [
    value.changed.affected_day_count, value.changed.road_change_count,
    value.changed.lodging_change_count, value.unchanged.day_count,
    value.permissions.booked_change_count, value.permissions.locked_change_count,
    value.certificate.failure_count,
  ];
  if (!Array.isArray(value.changed.added) || !Array.isArray(value.changed.removed)
      || !value.changed.added.every((item) => typeof item === "string")
      || !value.changed.removed.every((item) => typeof item === "string")
      || !Array.isArray(value.unchanged.days)
      || !value.unchanged.days.every((day) => Number.isInteger(day) && day > 0)
      || !integers.every((item) => Number.isInteger(item) && item >= 0)
      || value.unchanged.day_count !== value.unchanged.days.length
      || typeof value.permissions.permission_required !== "boolean"
      || typeof value.permissions.message !== "string"
      || !Object.values(value.tradeoffs).every(validFiniteOrNull)
      || repairCertificateFailureCodes({ repair: value }) === null
      || value.certificate.failure_count !== value.certificate.failures.length
      || value.certificate.id !== proposal.certificate_id
      || value.certificate.evaluation_status !== proposal.evaluation_status
      || value.certificate.eligible !== (proposal.state === "eligible")
      || typeof value.result !== "string"
      || value.primary_action !== "Review evidence") return null;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  if (diff) {
    const changedDays = diffChangedDays(diff);
    if (!changedDays || value.changed.affected_day_count !== changedDays.length
        || !sameJson(value.unchanged.days, diff.unchanged_days)) return null;
  }
  // Preserve optional assessment data here; presentation binds it to the exact
  // certificate and diff without adding dependencies to this normalizer slice.
  return value;
}

// An ineligible preview may offer one registered replacement per unsafe stop.
// Each offer must name a parent stop the draft leaves alone and a registered
// candidate for exactly that stop.
function validUnsafeStopFixes(fixes, draft) {
  const parentTargets = new Set(state.workspace?.draft_capabilities?.parent_targets || []);
  const replacements = new Map((state.workspace?.draft_capabilities?.candidate_choices || [])
    .map(choice => [choice.candidate_id, choice.replaces_stop_id]));
  const touched = new Set((draft || []).map(operation => operation.target));
  if (!Array.isArray(fixes) || !fixes.length) return false;
  const stops = new Set();
  const candidates = new Set();
  for (const fix of fixes) {
    if (!exactKeys(fix, ["stop_id", "stop_name", "day", "candidate_id", "candidate_name"])
        || typeof fix.stop_id !== "string" || typeof fix.candidate_id !== "string"
        || typeof fix.stop_name !== "string" || !fix.stop_name
        || typeof fix.candidate_name !== "string" || !fix.candidate_name
        || !Number.isInteger(fix.day) || fix.day < 1
        || !parentTargets.has(fix.stop_id) || touched.has(fix.stop_id)
        || replacements.get(fix.candidate_id) !== fix.stop_id
        || stops.has(fix.stop_id) || candidates.has(fix.candidate_id)) return false;
    stops.add(fix.stop_id);
    candidates.add(fix.candidate_id);
  }
  return true;
}

export {
  validFiniteOrNull, normalizeRouteValidation, repairCertificateFailureCodes, diffChangedDays,
  normalizePreviewRepair, validUnsafeStopFixes,
};
