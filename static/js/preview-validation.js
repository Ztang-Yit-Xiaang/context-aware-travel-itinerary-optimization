import { state } from "./client-state.js?v=c91c912af36d6e83";
import {
  canonicalJson, computedDraftContentHash, computedStableContentHash, draftHashRecords,
  normalizeRoleProposalIntegrity, sameJson,
} from "./data-integrity.js?v=c91c912af36d6e83";
import {
  acceptedStopOrderByDay, draftStopOrderByDay, endpointRoleEdit, normalizeDayMoves,
} from "./day-order.js?v=c91c912af36d6e83";
import { MAP_DRAFT_OPERATION_TYPES, exactKeys, exactStringArray, isMapDraft } from "./draft-rules.js?v=c91c912af36d6e83";
import {
  normalizeCombinedAttributeOwnership, normalizeCombinedRuntimeExecution, normalizeRuntimeExecution,
  previewProposalBinding,
} from "./execution-validation.js?v=c91c912af36d6e83";
import { durationRouteEvidenceUnchanged, normalizePreviewGeography } from "./geography-validation.js?v=c91c912af36d6e83";
import { normalizeTripPlanningExecution } from "./planning-validation.js?v=c91c912af36d6e83";
import {
  normalizeRoleCertificateEvidence, normalizeRoleGeography, normalizeRoleImpact, normalizeRolePlanDiff,
} from "./role-validation.js?v=c91c912af36d6e83";
import {
  diffChangedDays, normalizePreviewRepair, normalizeRouteValidation, validUnsafeStopFixes,
} from "./route-validation.js?v=c91c912af36d6e83";
import {
  acceptedScheduleGeography, normalizeCertificateScheduleEvidence, normalizeDirectCertificateRecord,
  normalizeDurationPlanDiff, normalizeDurationScheduleImpact, normalizeTimeWindowPlanDiff,
} from "./schedule-validation.js?v=c91c912af36d6e83";
import {
  normalizeTimeWindowCertificateScheduleEvidence, normalizeTimeWindowScheduleImpact,
} from "./window-validation.js?v=c91c912af36d6e83";

function previewStateForSession(session = state.session) {
  const proposal = session?.proposal;
  if (proposal?.schema_version === "draft-preview-v1"
      && (proposal.state === "eligible" || (proposal.edit_review && localEditMatchesTrip(proposal)))) {
    return "PREVIEW_DATA_READY";
  }
  if (proposal?.schema_version === "draft-preview-v1" && proposal.state === "ineligible") {
    return "PREVIEW_INELIGIBLE";
  }
  if (proposal?.schema_version === "draft-preview-v1") {
    if (proposal.state === "blocked") return "PREVIEW_BLOCKED";
    if (proposal.state === "not_evaluated") return "PREVIEW_NOT_EVALUATED";
    if (proposal.state === "failed") return "PREVIEW_FAILED";
  }
  return "PARENT_RENDERED";
}

function syncPreviewRuntimeFromSession({ invalidate = true } = {}) {
  if (invalidate) state.previewRuntime.epoch += 1;
  state.previewRuntime.status = previewStateForSession();
  state.previewRuntime.requestId = state.session?.proposal?.compiled_request?.source_request_id || null;
  state.previewRuntime.message = null;
  state.previewRuntime.diagnostic = null;
}

function previewRequestIsCurrent(epoch, expected) {
  return epoch === state.previewRuntime.epoch
    && state.session?.session_id === expected.session_id
    && state.session?.trip_id === expected.trip_id
    && state.session?.run_id === expected.run_id
    && state.session?.revision === expected.revision
    && state.session?.accepted_plan_id === expected.accepted_plan_id
    && sameJson(state.session?.draft, expected.draft)
    && sameJson(state.session?.permission_decisions, expected.permission_decisions)
    && state.session?.conversation_id === expected.conversation_id
    && (!expected.replaySession || sameJson(state.session, expected.replaySession));
}

async function normalizeDayPlanDiff(diff, proposal, draft) {
  const days = draftStopOrderByDay(draft);
  const groups = ["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"];
  const owned = diff?.schema_version === "plan-diff-v5";
  if (!days || !exactKeys(diff, ["diff_id", "parent_plan_id", "child_plan_id", ...groups,
    "unchanged_days", "weighted_edit_cost", "schema_version", ...(owned ? ["attribute_ownership_evidence"] : [])])
      || !["plan-diff-v1", "plan-diff-v5"].includes(diff.schema_version)
      || !groups.every(key => Array.isArray(diff[key])) || !normalizeDayMoves(diff, days)
      || ["added_stops", "deleted_stops", "time_shifts", "lodging_changes"].some(key => diff[key].length)) return null;
  const costs = groups.flatMap(key => diff[key]);
  if (!Number.isFinite(diff.weighted_edit_cost) || costs.some(row => !Number.isFinite(row?.cost) || row.cost < 0)
      || Math.abs(costs.reduce((sum, row) => sum + row.cost, 0) - diff.weighted_edit_cost) > 1e-8) return null;
  const before = acceptedStopOrderByDay();
  const parentOrders = new Map([...before].flatMap(([, ids]) => ids.map((id, index) => [id, index + 1])));
  const expectedReorders = [...days].flatMap(([day, ids]) => ids.flatMap((id, index) => parentOrders.get(id) !== index + 1
    ? [{stop_id: id, day, from_order: parentOrders.get(id), to_order: index + 1}] : []));
  if (!sameJson(diff.reorder_changes.map(({stop_id, day, from_order, to_order}) => ({stop_id, day, from_order, to_order}))
    .sort((a, b) => a.stop_id.localeCompare(b.stop_id)), expectedReorders.sort((a, b) => a.stop_id.localeCompare(b.stop_id)))) return null;
  const changed = [...days.keys()].filter(day => !sameJson(days.get(day), before.get(day)));
  if (!sameJson(diff.road_changes.map(row => row.day).sort((a, b) => a - b), changed)
      || !sameJson(diff.unchanged_days, [...days.keys()].filter(day => !changed.includes(day)))) return null;
  const seed = {parent_plan_id: diff.parent_plan_id, child_plan_id: diff.child_plan_id,
    added: diff.added_stops, deleted: diff.deleted_stops, day_moves: diff.day_moves, time_shifts: diff.time_shifts,
    reorder: diff.reorder_changes, lodging: diff.lodging_changes, road: diff.road_changes,
    unchanged_days: diff.unchanged_days, weighted_edit_cost: diff.weighted_edit_cost};
  if (owned) seed.attribute_ownership_evidence = diff.attribute_ownership_evidence;
  if (`diff_${await computedStableContentHash(seed)}` !== diff.diff_id) return null;
  const requiresOwned = (state.workspace?.attribute_diff_context?.attribute_constraints || []).some(rule =>
    ({day: diff.day_moves, order: diff.reorder_changes})[rule.attribute]?.some(row => row.stop_id === rule.target_stop_id));
  if ((requiresOwned && !owned) || (owned && (proposal.evaluation_certificate?.evaluator_version !== "verify-001-plan-evaluator-v3"
      || !await normalizeCombinedAttributeOwnership(diff, proposal, null)))) return null;
  return diff;
}

// The trip still fails its weather check. A separate review can cover only
// edits on other days. Recheck the binding on restore as well as on preview.
function localEditMatchesTrip(proposal) {
  const review = proposal?.edit_review;
  const keys = ["parent_plan_id", "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
    "certificate_content_hash", "diff_content_hash"];
  if (proposal?.state !== "ineligible" || proposal.reason !== "independent_evaluation_failed"
      || proposal.acceptance_eligible !== false || proposal.decision_eligible !== false
      || proposal.ranking_eligible !== false || proposal.evaluation_status !== "FAILED"
      || !exactKeys(review, ["schema_version", ...keys, "edited_days", "alerts", "content_hash"])
      || review.schema_version !== "local-edit-review-v1" || !/^[0-9a-f]{16}$/.test(review.content_hash)
      || !keys.every(key => review[key] && review[key] === proposal[key])
      || !Array.isArray(review.alerts) || !review.alerts.length
      || !Array.isArray(review.edited_days) || !review.edited_days.length) return false;
  const parent = acceptedScheduleGeography(proposal);
  const before = state.workspace?.plan_assessments?.[proposal.parent_plan_id]?.certificate;
  const after = proposal.evaluation_certificate || proposal.certificate_schedule_evidence?.certificate_record
    || proposal.runtime_execution?.evaluation_certificate;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const child = proposal.geography_plan;
  if (!parent || !Array.isArray(child?.stops?.features)
      || !Array.isArray(before?.failures) || before.plan_content_hash !== proposal.parent_plan_content_hash
      || after?.content_hash !== proposal.certificate_content_hash || after.artifact_grounding_status !== "PASSED"
      || after.evaluation_status !== "FAILED" || after.reward_eligibility !== false
      || !Array.isArray(after.failures) || after.failures.length !== review.alerts.length
      || !sameJson(diffChangedDays(diff), review.edited_days) || diff?.lodging_changes?.length
      || !sameJson(diff?.unchanged_days, parent.days.filter(day => !review.edited_days.includes(day)))) return false;
  const visit = (plan, id) => plan.stops.features.find(f => f.properties?.stop_id === id);
  return review.alerts.every((alert, i) => {
    if (!exactKeys(alert, ["day", "stop_id"]) || !diff.unchanged_days.includes(alert.day)) return false;
    const failure = after.failures[i];
    const old = visit(parent.plan, alert.stop_id);
    const next = visit(child, alert.stop_id);
    return failure?.code === "weather_infeasible" && failure.category === "hard"
      && sameJson(failure.evidence_refs, [alert.stop_id]) && before.failures.some(f => sameJson(f, failure))
      && old?.properties.day === alert.day && old.properties.inspector_metadata?.weather_feasible === false
      && next?.properties.day === alert.day && sameJson(old.geometry, next.geometry)
      && ["name", "stop_order", "visit_duration_minutes", "inspector_metadata"].every(key =>
        sameJson(old.properties[key], next.properties[key]));
  });
}

async function normalizeEvaluatedPreviewResponse(value, expected) {
  if (!exactKeys(value, ["proposal", "session"])) return null;
  const { proposal, session } = value;
  // A repeat may return the exact saved evaluation without advancing the revision.
  const replay = session?.revision === expected.revision
    && ["eligible", "ineligible"].includes(expected.replaySession?.proposal?.state)
    && sameJson(session, expected.replaySession)
    && sameJson(proposal, expected.replaySession.proposal);
  const orderOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_order");
  const dayOnly = expected.draft.length > 0
    && expected.draft.every((operation) => ["set_stop_day", "move_day"].includes(operation.type));
  const durationDraftOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_duration");
  const timeWindowDraftOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_time_window");
  const ownedScheduleEdit = (durationDraftOnly || timeWindowDraftOnly)
    && (state.workspace?.attribute_diff_context?.attribute_constraints || []).some(rule =>
      rule.attribute === (durationDraftOnly ? "duration" : "time_window")
        && expected.draft.some(operation => operation.target === rule.target_stop_id));
  const durationOnly = durationDraftOnly && !ownedScheduleEdit;
  const timeWindowOnly = timeWindowDraftOnly && !ownedScheduleEdit;
  const allRoles = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_role");
  const roleOnly = allRoles && !endpointRoleEdit(expected.draft);
  const mapStopOnly = isMapDraft(expected.draft);
  const directEditOnly = dayOnly || orderOnly || durationOnly || timeWindowOnly || roleOnly || mapStopOnly;
  const combined = ownedScheduleEdit || (!directEditOnly && expected.draft.some(operation => [
    "set_stop_day", "move_day", "set_stop_order", "set_stop_duration", "set_stop_time_window", "set_stop_role",
  ].includes(operation.type)));
  if (!exactKeys(session, [
    "schema_version", "session_id", "trip_id", "run_id", "revision", "accepted_plan_id",
    "selected_day", "selected_stop_id", "selected_segment_id", "selected_candidate_id",
    "selected_alternative_id", "draft", "proposal", "permission_decisions", "conversation_id",
  ])
      || session.schema_version !== "workspace-context-v1"
      || session.session_id !== expected.session_id
      || session.trip_id !== expected.trip_id || session.run_id !== expected.run_id
      || session.accepted_plan_id !== expected.accepted_plan_id
      || (!replay && session.revision !== expected.revision + 1)
      || canonicalJson(session.draft) !== canonicalJson(expected.draft)
      || !sameJson(session.permission_decisions, expected.permission_decisions)
      || session.conversation_id !== expected.conversation_id) return null;
  const proposalKeys = [
    "schema_version", "state", "reason", "eligibility", "provenance", "execution_mode",
    "expected_revision", "session_revision", "draft_content_hash", "draft_operation_ids",
    "message", "parent_plan_id", "parent_plan_content_hash", "child_plan_id",
    "child_plan_content_hash", "certificate_id", "certificate_content_hash", "diff_id",
    "diff_content_hash", "diff_identity", "evaluation_status", "certificate_identity",
    "route_validation", "route_validation_identity", "evidence", "geography_plan",
    "compiled_request", "repair",
    ...(proposal?.child_plan_id === null ? ["blocking_findings"] : []),
    ...(["deterministic_repair_pipeline", "atomic_combined_independent_evaluation", "trip_replan_independent_evaluation"].includes(proposal?.execution_mode) ? ["runtime_execution"] : []),
    "decision_eligible", "ranking_eligible", "acceptance_eligible", "acceptance_blocking_code",
    ...(proposal?.state === "ineligible" && proposal && Object.hasOwn(proposal, "unsafe_stop_fixes") ? ["unsafe_stop_fixes"] : []),
    ...(proposal?.state === "ineligible" && Object.hasOwn(proposal, "edit_review") ? ["edit_review"] : []),
    ...((orderOnly || dayOnly || mapStopOnly) ? ["evaluation_certificate", "plan_diff"] : []),
    ...((durationOnly || timeWindowOnly) ? [
      "plan_diff", "schedule_impact", "schedule_impact_identity", "certificate_schedule_evidence",
    ] : []),
    ...(allRoles ? ["role_proposal_integrity"] : []),
    ...(roleOnly ? [
      "plan_diff", "role_impact", "role_impact_identity", "certificate_role_evidence",
    ] : []),
  ];
  const draftHash = await computedDraftContentHash(expected.draft);
  const operationIds = expected.draft.map((operation) => operation.operation_id);
  if (!exactKeys(proposal, proposalKeys)
      || proposal.schema_version !== "draft-preview-v1"
      || !["eligible", "ineligible", "blocked", "failed", "not_evaluated"].includes(proposal.state)
      || proposal.eligibility !== (["eligible", "ineligible"].includes(proposal.state)
        ? proposal.state : "not_evaluated")
      || !(proposal.reason === null || typeof proposal.reason === "string")
      || !["deterministic_repair_pipeline", "independent_evaluated_direct_edit", "independent_evaluated_combined_edit"].includes(proposal.provenance)
      || !["deterministic_repair_pipeline", "typed_direct_edit_independent_evaluation", "atomic_combined_independent_evaluation", "trip_replan_independent_evaluation"].includes(proposal.execution_mode)
      || proposal.expected_revision !== session.revision - 1
      || proposal.session_revision !== session.revision
      || draftHash === null || proposal.draft_content_hash !== draftHash
      || !exactStringArray(proposal.draft_operation_ids, operationIds)
      || typeof proposal.message !== "string"
      || proposal.parent_plan_id !== expected.accepted_plan_id
      || proposal.parent_plan_content_hash !== expected.parent_plan_content_hash
      || !/^[0-9a-f]{16}$/.test(proposal.parent_plan_content_hash)
      || !exactKeys(proposal.compiled_request, ["schema_version", "source_request_id", "operations"])
      || proposal.compiled_request.schema_version !== "typed-repair-request-v1"
      || typeof proposal.compiled_request.source_request_id !== "string"
      || !proposal.compiled_request.source_request_id
      || proposal.compiled_request.source_request_id.length > 128
      || canonicalJson(proposal.compiled_request.operations)
        !== canonicalJson(draftHashRecords(expected.draft))
      || proposal.decision_eligible !== (proposal.state === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (proposal.state === "eligible")
      || proposal.acceptance_blocking_code !== (proposal.state === "eligible" ? null : "proposal_not_eligible")) return null;
  if (!exactKeys(session.proposal, proposalKeys)
      || !sameJson(previewProposalBinding(session.proposal), previewProposalBinding(proposal))) return null;
  if (Object.hasOwn(proposal, "unsafe_stop_fixes")
      && (!validUnsafeStopFixes(proposal.unsafe_stop_fixes, expected.draft)
        || !sameJson(session.proposal.unsafe_stop_fixes, proposal.unsafe_stop_fixes))) return null;
  if (proposal.execution_mode === "deterministic_repair_pipeline"
      && !normalizeRuntimeExecution(proposal.runtime_execution, proposal)) return null;
  if (proposal.execution_mode === "atomic_combined_independent_evaluation"
      && !await normalizeCombinedRuntimeExecution(proposal.runtime_execution, proposal, expected.draft)) return null;
  if (proposal.execution_mode === "trip_replan_independent_evaluation"
      && !await normalizeTripPlanningExecution(proposal.runtime_execution, proposal, expected.draft)) return null;
  const roleProposalIntegrity = allRoles
    ? await normalizeRoleProposalIntegrity(proposal.role_proposal_integrity, proposal)
    : null;
  if (allRoles && !roleProposalIntegrity) return null;
  const deterministicPipeline = proposal.provenance === "deterministic_repair_pipeline"
    && proposal.execution_mode === "deterministic_repair_pipeline";
  if ((directEditOnly && (
    proposal.provenance !== "independent_evaluated_direct_edit"
      || proposal.execution_mode !== "typed_direct_edit_independent_evaluation"
  )) || (combined && (proposal.provenance !== "independent_evaluated_combined_edit"
    || proposal.execution_mode !== "atomic_combined_independent_evaluation"))
    || (!directEditOnly && !combined && !deterministicPipeline
      && !(proposal.execution_mode === "trip_replan_independent_evaluation"
        && expected.draft.length === 1 && expected.draft[0].type === "replan_trip"))) return null;
  const identityKeys = ["matrix_id", "context_snapshot_id", "source_bundle_id", "source_content_sha256"];
  if (!exactKeys(proposal.route_validation_identity, identityKeys)
      || !exactKeys(proposal.diff_identity, ["diff_id", "parent_plan_id", "child_plan_id", "content_hash"])
      || !exactKeys(proposal.certificate_identity, [
        "certificate_id", "plan_id", "plan_content_hash", "content_hash",
      ])
      || !exactKeys(proposal.evidence, [
        "artifact_grounding_status", "hard_feasibility_status", "evaluation_status",
        "comparison_eligibility", "route_validation", "requested_method", "executed_method",
      ])) return null;
  const hasChild = proposal.child_plan_id !== null;
  if (!hasChild) {
    if (!["blocked", "failed", "not_evaluated"].includes(proposal.state) || proposal.reason === null
        || !Array.isArray(proposal.blocking_findings)
        || proposal.blocking_findings.some((finding) => !finding || typeof finding.code !== "string"
          || typeof finding.corrective_action !== "string")
        || proposal.child_plan_content_hash !== null || proposal.certificate_id !== null
        || proposal.certificate_content_hash !== null || proposal.diff_id !== null
        || proposal.diff_content_hash !== null || proposal.evaluation_status !== null
        || proposal.geography_plan !== null || proposal.repair !== null
        || Object.keys(proposal.route_validation).length !== 0
        || Object.values(proposal.diff_identity).some((item) => item !== null)
        || Object.values(proposal.certificate_identity).some((item) => item !== null)
        || Object.values(proposal.route_validation_identity).some((item) => item !== null)) return null;
    return { proposal, session: { ...session, proposal } };
  }
  if (!["eligible", "ineligible"].includes(proposal.state)
      || !/^plan_[0-9a-f]{16}$/.test(proposal.child_plan_id)
      || !/^[0-9a-f]{16}$/.test(proposal.child_plan_content_hash)
      || !/^diff_[0-9a-f]{16}$/.test(proposal.diff_id)
      || !/^[0-9a-f]{16}$/.test(proposal.diff_content_hash)
      || !/^cert_[0-9a-f]{16}$/.test(proposal.certificate_id)
      || !/^[0-9a-f]{16}$/.test(proposal.certificate_content_hash)
      || proposal.diff_identity.diff_id !== proposal.diff_id
      || proposal.diff_identity.parent_plan_id !== proposal.parent_plan_id
      || proposal.diff_identity.child_plan_id !== proposal.child_plan_id
      || proposal.diff_identity.content_hash !== proposal.diff_content_hash
      || proposal.certificate_identity.certificate_id !== proposal.certificate_id
      || proposal.certificate_identity.plan_id !== proposal.child_plan_id
      || proposal.certificate_identity.plan_content_hash !== proposal.child_plan_content_hash
      || proposal.certificate_identity.content_hash !== proposal.certificate_content_hash) return null;
  if ((orderOnly || dayOnly || mapStopOnly) && (
    !await normalizeDirectCertificateRecord(proposal.evaluation_certificate, proposal)
    || proposal.plan_diff?.diff_id !== proposal.diff_id
    || proposal.plan_diff?.parent_plan_id !== proposal.parent_plan_id
    || proposal.plan_diff?.child_plan_id !== proposal.child_plan_id
    || await computedStableContentHash(proposal.plan_diff) !== proposal.diff_content_hash
  )) return null;
  if (mapStopOnly) {
    const certificate = proposal.evaluation_certificate;
    const pins = expected.draft.filter(row => MAP_DRAFT_OPERATION_TYPES.has(row.type));
    const waypointIds = [...new Set(pins.map(row => row.parameters?.waypoint_id))];
    const swaps = expected.draft.filter(row => row.type === "replace_nearby");
    const expectedAdded = [...waypointIds, ...swaps.map(row => row.parameters.candidate_id)];
    const expectedRemoved = new Set(expected.draft
      .filter(row => row.type === "replace_nearby" || row.type === "remove_stop").map(row => row.target));
    for (const pin of pins) {
      const leg = pin.parameters?.insertion?.route_leg_id;
      if (leg?.startsWith("swap_visit__")) expectedRemoved.add(leg.slice("swap_visit__".length));
    }
    const removed = (proposal.plan_diff.deleted_stops || []).map(change => change?.stop_id);
    const added = Array.isArray(proposal.plan_diff.added_stops)
      ? proposal.plan_diff.added_stops.map(change => change?.stop_id) : [];
    if (waypointIds.some(id => typeof id !== "string" || !/^waypoint_[0-9a-f]{32}$/.test(id))
        || canonicalJson([...added].sort()) !== canonicalJson(expectedAdded.sort())
        || canonicalJson(removed.sort()) !== canonicalJson([...expectedRemoved].sort())
        || proposal.state !== (certificate.failure_count ? "ineligible" : "eligible")
        || proposal.evaluation_status !== (certificate.failure_count ? "FAILED"
          : certificate.warning_count ? "PASSED_WITH_WARNINGS" : "PASSED")) return null;
  }
  if (dayOnly) {
    const certificate = proposal.evaluation_certificate;
    if (!await normalizeDayPlanDiff(proposal.plan_diff, proposal, expected.draft)
        || proposal.repair?.tradeoffs?.weighted_edit_cost !== proposal.plan_diff.weighted_edit_cost
        || proposal.repair?.tradeoffs?.preservation_rate !== 1
        || proposal.state !== (certificate.failure_count ? "ineligible" : "eligible")
        || proposal.evaluation_status !== (certificate.failure_count ? "FAILED"
          : certificate.warning_count ? "PASSED_WITH_WARNINGS" : "PASSED")) return null;
  }
  const routeValidation = normalizeRouteValidation(proposal.route_validation);
  if (!routeValidation) return null;
  const planDiff = durationOnly
    ? await normalizeDurationPlanDiff(proposal.plan_diff, proposal, expected.draft)
    : timeWindowOnly
      ? await normalizeTimeWindowPlanDiff(proposal.plan_diff, proposal, expected.draft)
      : roleOnly
        ? await normalizeRolePlanDiff(proposal.plan_diff, proposal, expected.draft)
        : null;
  const scheduleImpact = planDiff && (durationOnly || timeWindowOnly)
    ? await (durationOnly ? normalizeDurationScheduleImpact : normalizeTimeWindowScheduleImpact)(
      proposal.schedule_impact,
      proposal.schedule_impact_identity,
      proposal,
      planDiff,
      routeValidation,
    ) : null;
  const certificateScheduleEvidence = scheduleImpact && (durationOnly || timeWindowOnly)
    ? await (durationOnly
      ? normalizeCertificateScheduleEvidence
      : normalizeTimeWindowCertificateScheduleEvidence)(
      proposal.certificate_schedule_evidence, proposal, scheduleImpact,
    ) : null;
  const roleImpact = planDiff && roleOnly
    ? await normalizeRoleImpact(
      proposal.role_impact, proposal.role_impact_identity,
      proposal, planDiff, routeValidation,
    ) : null;
  const certificateRoleEvidence = roleImpact && roleOnly
    ? await normalizeRoleCertificateEvidence(
      proposal.certificate_role_evidence, proposal, roleImpact, planDiff,
    ) : null;
  if (!routeValidation
      || !identityKeys.every((key) => proposal.route_validation_identity[key] === routeValidation[key])
      || !sameJson(proposal.evidence.route_validation, routeValidation)
      || proposal.evidence.evaluation_status !== proposal.evaluation_status
      || proposal.evidence.comparison_eligibility !== proposal.eligibility
      || !["PASSED", "PASSED_WITH_WARNINGS", "FAILED"].includes(proposal.evaluation_status)
      || !normalizePreviewRepair(proposal.repair, proposal)
      || !normalizePreviewGeography(
        proposal.geography_plan, proposal, routeValidation, expected.draft,
      )
      || (durationOnly && (
        !planDiff
          || !scheduleImpact
          || !certificateScheduleEvidence
          || !durationRouteEvidenceUnchanged(proposal.geography_plan)
          || planDiff.duration_changes.some(change => {
            const stop = proposal.geography_plan.stops.features.find(feature => feature.properties.stop_id === change.stop_id);
            return !stop || stop.properties.visit_duration_minutes !== change.to_minutes
              || !sameJson(stop.properties.inspector_metadata?.duration_constraint, change.to_constraint);
          })
          || proposal.repair.changed.added.length !== 0
          || proposal.repair.changed.removed.length !== 0
          || proposal.repair.changed.road_change_count !== 0
          || proposal.repair.changed.lodging_change_count !== 0
          || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
          || proposal.repair.tradeoffs.preservation_rate !== 1
          || proposal.repair.tradeoffs.utility_retained !== null
          || (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== undefined
            && certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== 0)
          || proposal.repair.tradeoffs.weather_risk_delta
            !== (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
          || proposal.evaluation_status !== certificateScheduleEvidence.evaluation_status
          || proposal.evidence.hard_feasibility_status !== (
            certificateScheduleEvidence.failure_codes.length ? "FAILED" : "PASSED"
          )
          || proposal.state !== (
            certificateScheduleEvidence.failure_codes.length ? "ineligible" : "eligible"
          )
          || proposal.reason !== (
            certificateScheduleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
          )
      ))) return null;
  if (timeWindowOnly && (
    !planDiff
      || !scheduleImpact
      || !certificateScheduleEvidence
      || !durationRouteEvidenceUnchanged(proposal.geography_plan)
      || proposal.repair.changed.added.length !== 0
      || proposal.repair.changed.removed.length !== 0
      || proposal.repair.changed.road_change_count !== 0
      || proposal.repair.changed.lodging_change_count !== 0
      || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
      || proposal.repair.tradeoffs.preservation_rate !== 1
      || proposal.repair.tradeoffs.utility_retained !== null
      || (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== undefined
        && certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== 0)
      || proposal.repair.tradeoffs.weather_risk_delta
        !== (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
      || proposal.evaluation_status !== certificateScheduleEvidence.evaluation_status
      || proposal.evidence.hard_feasibility_status !== (
        certificateScheduleEvidence.failure_codes.length ? "FAILED" : "PASSED"
      )
      || proposal.state !== (
        certificateScheduleEvidence.failure_codes.length ? "ineligible" : "eligible"
      )
      || proposal.reason !== (
        certificateScheduleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
      )
  )) return null;
  if (roleOnly && (
    !planDiff
      || !roleImpact
      || !certificateRoleEvidence
      || !normalizeRoleGeography(proposal.geography_plan, planDiff, roleImpact)
      || proposal.repair.changed.added.length !== 0
      || proposal.repair.changed.removed.length !== 0
      || proposal.repair.changed.road_change_count !== 0
      || proposal.repair.changed.lodging_change_count !== 0
      || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
      || proposal.repair.tradeoffs.preservation_rate !== 1
      || proposal.repair.tradeoffs.utility_retained !== null
      || proposal.repair.tradeoffs.weather_risk_delta
        !== (certificateRoleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
      || proposal.evaluation_status !== certificateRoleEvidence.evaluation_status
      || proposal.evidence.hard_feasibility_status !== (
        certificateRoleEvidence.failure_codes.length ? "FAILED" : "PASSED"
      )
      || proposal.state !== (
        certificateRoleEvidence.failure_codes.length ? "ineligible" : "eligible"
      )
      || proposal.reason !== (
        certificateRoleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
      )
  )) return null;
  if (Object.hasOwn(proposal, "edit_review")) {
    if (!localEditMatchesTrip(proposal)) return null;
    const {content_hash, ...proof} = proposal.edit_review;
    if (await computedStableContentHash(proof) !== content_hash) return null;
  }
  return { proposal, session: { ...session, proposal } };
}

export {
  previewStateForSession, syncPreviewRuntimeFromSession, previewRequestIsCurrent, localEditMatchesTrip,
  normalizeEvaluatedPreviewResponse,
};
