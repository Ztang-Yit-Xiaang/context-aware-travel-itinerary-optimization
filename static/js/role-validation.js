import { state } from "./client-state.js?v=716081887ea49012";
import { computedStableContentHash, sameJson } from "./data-integrity.js?v=716081887ea49012";
import {
  EVALUATED_STOP_ROLES, ROLE_SEMANTIC_SCOPE, TYPED_EDIT_VOCABULARIES, exactKeys, exactStringArray,
} from "./draft-rules.js?v=716081887ea49012";
import { durationRouteEvidenceUnchanged } from "./geography-validation.js?v=716081887ea49012";
import { repairCertificateFailureCodes } from "./route-validation.js?v=716081887ea49012";
import { durationScheduleMetricKeys } from "./schedule-validation.js?v=716081887ea49012";
import {
  acceptedPlanTimeWindowTraceStops, normalizeTimeWindowRouteEvidence, normalizeTimeWindowScheduleAccounting,
} from "./window-validation.js?v=716081887ea49012";

async function normalizeRoleConstraintEvidence(value) {
  if (!exactKeys(value, [
    "schema_version", "parent_plan_id", "parent_plan_content_hash", "constraints", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-constraint-evidence-v1"
      || value.parent_plan_id !== state.session?.accepted_plan_id
      || value.parent_plan_content_hash !== state.workspace?.geography?.plans?.find(
        (plan) => plan.plan_id === state.session?.accepted_plan_id,
      )?.content_hash
      || !Array.isArray(value.constraints)) return null;
  const validStrengths = new Set([
    "locked", "booked", "hard", "strong", "soft", "weak", "preference",
  ]);
  const validRelations = new Set([
    "role", "itinerary_role", "role_equals", "set_role", "attribute:role",
  ]);
  const validRelaxation = new Set(["never", "explicit_only", "auto_with_penalty", "always"]);
  const acceptedStops = new Set((acceptedPlanTimeWindowTraceStops() || []).map((stop) => stop.stop_id));
  const seenIds = new Set();
  const roleByTarget = new Map();
  let priorSortKey = null;
  for (const constraint of value.constraints) {
    if (!exactKeys(constraint, [
      "constraint_id", "target_stop_id", "required_role", "strength", "scope", "relation",
      "relaxation_policy", "permission_semantics",
    ])
        || typeof constraint.constraint_id !== "string" || !constraint.constraint_id
        || constraint.constraint_id.length > 128 || seenIds.has(constraint.constraint_id)
        || !acceptedStops.has(constraint.target_stop_id)
        || !TYPED_EDIT_VOCABULARIES.stop_roles.includes(constraint.required_role)
        || !validStrengths.has(constraint.strength)
        || !["stop", "poi"].includes(constraint.scope)
        || !validRelations.has(constraint.relation)
        || !validRelaxation.has(constraint.relaxation_policy)) return null;
    const explicit = ["locked", "booked", "hard"].includes(constraint.strength)
      || ["never", "explicit_only"].includes(constraint.relaxation_policy);
    if (constraint.permission_semantics !== (
      explicit ? "explicit_permission_required_for_mismatch" : "weighted_mismatch_allowed"
    )) return null;
    const priorRole = roleByTarget.get(constraint.target_stop_id);
    const sortKey = `${constraint.target_stop_id}\u0000${constraint.constraint_id}`;
    if ((priorRole !== undefined && priorRole !== constraint.required_role)
        || (priorSortKey !== null && sortKey <= priorSortKey)) return null;
    roleByTarget.set(constraint.target_stop_id, constraint.required_role);
    seenIds.add(constraint.constraint_id);
    priorSortKey = sortKey;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

function roleConstraintStrength(evidence, stopId, costPolicy) {
  let result = "";
  for (const constraint of evidence.constraints.filter((row) => row.target_stop_id === stopId)) {
    if (costPolicy.constraint_strength_weights[constraint.strength]
        >= costPolicy.constraint_strength_weights[result]) result = constraint.strength;
  }
  return result;
}

async function normalizeRolePlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "role_changes",
  ])
      || value.schema_version !== "plan-diff-v4"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.role_changes) || value.role_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const requestedByTarget = new Map();
  for (const operation of draft) {
    const role = operation.parameters?.role;
    if (operation.type !== "set_stop_role" || !EVALUATED_STOP_ROLES.includes(role)
        || requestedByTarget.has(operation.target)) return null;
    requestedByTarget.set(operation.target, role);
  }
  const acceptedPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const acceptedStops = acceptedPlanTimeWindowTraceStops();
  const roleConstraintEvidence = await normalizeRoleConstraintEvidence(
    state.workspace?.role_constraint_evidence,
  );
  const roleCostPolicy = normalizeRoleCostPolicy({
    base_change_cost: 0.25,
    formula: "base_times_role_scoped_strength_weight",
    constraint_strength_weights: {
      "": 1, locked: 1000, booked: 500, hard: 100, strong: 50,
      soft: 10, weak: 5, preference: 1, test_only: 0,
    },
  });
  if (!roleConstraintEvidence || !roleCostPolicy) return null;
  const dayByStop = new Map((acceptedStops || []).map((stop) => [stop.stop_id, stop.day]));
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.role_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_role", "to_role", "from_source", "to_source",
      "owner_strength", "cost",
    ])) return null;
    const requested = requestedByTarget.get(change.stop_id);
    const feature = acceptedPlan?.stops?.features?.find(
      (candidate) => candidate.properties?.stop_id === change.stop_id,
    );
    const parentRole = feature?.properties?.itinerary_role ?? null;
    const parentSource = feature?.properties?.itinerary_role_source;
    if (!requested || change.day !== dayByStop.get(change.stop_id)
        || change.from_role !== parentRole || change.to_role !== requested
        || change.from_source !== (parentRole === null ? "unavailable" : "user_declared_itinerary_role")
        || parentSource !== change.from_source
        || change.to_source !== "user_declared_itinerary_role") return null;
    const ownerStrength = roleConstraintStrength(
      roleConstraintEvidence, change.stop_id, roleCostPolicy,
    );
    const targetConstraints = roleConstraintEvidence.constraints.filter(
      (constraint) => constraint.target_stop_id === change.stop_id,
    );
    if (targetConstraints.some((constraint) => (
      constraint.permission_semantics === "explicit_permission_required_for_mismatch"
        && constraint.required_role !== change.to_role
    ))
        || change.owner_strength !== ownerStrength
        || change.cost !== roleCostPolicy.base_change_cost
          * roleCostPolicy.constraint_strength_weights[ownerStrength]) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    requestedByTarget.delete(change.stop_id);
  }
  const allDays = [...new Set((acceptedStops || []).map((stop) => stop.day))];
  const unchangedDays = allDays.filter((day) => !affectedDays.has(day));
  if (requestedByTarget.size !== 0 || !exactStringArray(value.unchanged_days, unchangedDays)
      || Math.abs(value.weighted_edit_cost - totalCost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

function normalizeRoleCostPolicy(value) {
  const expectedWeights = {
    "": 1,
    locked: 1000,
    booked: 500,
    hard: 100,
    strong: 50,
    soft: 10,
    weak: 5,
    preference: 1,
    test_only: 0,
  };
  if (!exactKeys(value, ["base_change_cost", "formula", "constraint_strength_weights"])
      || value.base_change_cost !== 0.25
      || value.formula !== "base_times_role_scoped_strength_weight"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([strength, weight]) => value.constraint_strength_weights[strength] === weight,
      )) return null;
  return value;
}

function normalizeRoleStates(value, planDiff, child) {
  const acceptedStops = acceptedPlanTimeWindowTraceStops();
  const acceptedPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!acceptedStops || !acceptedPlan || !Array.isArray(value)
      || value.length !== acceptedStops.length) return null;
  const acceptedFeatures = new Map(acceptedPlan.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const changes = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  for (const [index, roleState] of value.entries()) {
    const expected = acceptedStops[index];
    const feature = acceptedFeatures.get(expected.stop_id);
    const parentRole = feature?.properties?.itinerary_role ?? null;
    const parentSource = feature?.properties?.itinerary_role_source;
    const change = changes.get(expected.stop_id);
    const expectedRole = child && change ? change.to_role : parentRole;
    const expectedSource = child && change ? change.to_source : parentSource;
    if (!exactKeys(roleState, [
      "stop_id", "day", "itinerary_role", "itinerary_role_source",
    ])
        || roleState.stop_id !== expected.stop_id || roleState.day !== expected.day
        || roleState.itinerary_role !== expectedRole
        || roleState.itinerary_role_source !== expectedSource
        || (roleState.itinerary_role === null && roleState.itinerary_role_source !== "unavailable")
        || (roleState.itinerary_role !== null
          && (!TYPED_EDIT_VOCABULARIES.stop_roles.includes(roleState.itinerary_role)
            || roleState.itinerary_role_source !== "user_declared_itinerary_role"))) return null;
  }
  return value;
}

function scheduleAccountingWithoutIdentity(value) {
  const copy = structuredClone(value);
  delete copy.plan_id;
  delete copy.plan_content_hash;
  delete copy.content_hash;
  return copy;
}

function normalizeRoleGeography(value, planDiff, roleImpact) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!parentPlan || !["original", "accepted"].includes(parentPlan.role)
      || !durationRouteEvidenceUnchanged(value)) return null;
  const parentByStop = new Map(parentPlan.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const childByStop = new Map(value.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const parentStates = new Map(roleImpact.parent_role_states.map((row) => [row.stop_id, row]));
  const childStates = new Map(roleImpact.child_role_states.map((row) => [row.stop_id, row]));
  const changes = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  if (parentByStop.size !== childByStop.size || parentByStop.size !== parentStates.size) return null;
  for (const [stopId, parentFeature] of parentByStop.entries()) {
    const childFeature = childByStop.get(stopId);
    const parentState = parentStates.get(stopId);
    const childState = childStates.get(stopId);
    const change = changes.get(stopId);
    if (!childFeature || !parentState || !childState
        || !sameJson(parentFeature.geometry, childFeature.geometry)
        || parentFeature.properties?.role !== parentPlan.role
        || childFeature.properties?.role !== "draft_preview"
        || parentFeature.properties?.itinerary_role !== parentState.itinerary_role
        || parentFeature.properties?.itinerary_role_source !== parentState.itinerary_role_source
        || childFeature.properties?.itinerary_role !== childState.itinerary_role
        || childFeature.properties?.itinerary_role_source !== childState.itinerary_role_source
        || (change && (childState.itinerary_role !== change.to_role
          || childState.itinerary_role_source !== change.to_source))
        || (!change && !sameJson(parentState, childState))) return null;
    const stableProperties = (properties) => {
      const copy = structuredClone(properties);
      for (const field of [
        "plan_id", "content_hash", "role", "itinerary_role", "itinerary_role_source",
      ]) delete copy[field];
      return copy;
    };
    if (!sameJson(stableProperties(parentFeature.properties), stableProperties(childFeature.properties))) {
      return null;
    }
  }
  return value;
}

async function normalizeRoleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "configured_day_start_minute", "supported_evaluated_roles", "semantic_scope",
    "role_constraint_evidence", "route_leg_evidence", "role_cost_policy", "target_stop_ids",
    "affected_days", "parent_role_states", "child_role_states", "parent_schedule",
    "child_schedule", "invariance", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || value.configured_day_start_minute !== 540
      || !exactStringArray(value.supported_evaluated_roles, EVALUATED_STOP_ROLES)
      || !sameJson(value.semantic_scope, ROLE_SEMANTIC_SCOPE)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash", "role_constraint_evidence_content_hash",
      ])) return null;
  const workspaceConstraintEvidence = await normalizeRoleConstraintEvidence(
    state.workspace?.role_constraint_evidence,
  );
  const impactConstraintEvidence = await normalizeRoleConstraintEvidence(value.role_constraint_evidence);
  const costPolicy = normalizeRoleCostPolicy(value.role_cost_policy);
  if (!workspaceConstraintEvidence || !impactConstraintEvidence || !costPolicy
      || !sameJson(workspaceConstraintEvidence, impactConstraintEvidence)) return null;
  for (const change of planDiff.role_changes) {
    const strength = roleConstraintStrength(impactConstraintEvidence, change.stop_id, costPolicy);
    if (change.owner_strength !== strength
        || change.cost !== costPolicy.base_change_cost
          * costPolicy.constraint_strength_weights[strength]) return null;
  }
  const affectedDays = [...new Set(planDiff.role_changes.map((change) => change.day))]
    .sort((left, right) => left - right);
  const targetStopIds = planDiff.role_changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)
      || !normalizeRoleStates(value.parent_role_states, planDiff, false)
      || !normalizeRoleStates(value.child_role_states, planDiff, true)
      || !exactKeys(value.invariance, [
        "sequence_unchanged", "ordered_days_unchanged", "route_ids_by_day_unchanged",
        "route_legs_unchanged", "schedule_accounting_unchanged",
      ])
      || !Object.values(value.invariance).every((item) => item === true)) return null;
  const routeLegEvidence = normalizeTimeWindowRouteEvidence(value.route_leg_evidence, routeValidation);
  if (!routeLegEvidence) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
    configuredDefaultVisitMinutes: value.configured_default_visit_minutes,
    configuredDayStartMinute: value.configured_day_start_minute,
    routeLegEvidence,
  };
  const parentSchedule = await normalizeTimeWindowScheduleAccounting(value.parent_schedule, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const childSchedule = await normalizeTimeWindowScheduleAccounting(value.child_schedule, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parentSchedule || !childSchedule
      || !sameJson(
        scheduleAccountingWithoutIdentity(parentSchedule),
        scheduleAccountingWithoutIdentity(childSchedule),
      )) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || identity.content_hash !== hash
      || identity.evaluator_version !== value.evaluator_version
      || identity.route_matrix_id !== value.route_matrix_id
      || identity.parent_plan_id !== proposal.parent_plan_id
      || identity.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || identity.child_plan_id !== proposal.child_plan_id
      || identity.child_plan_content_hash !== proposal.child_plan_content_hash
      || identity.certificate_id !== proposal.certificate_id
      || identity.certificate_content_hash !== proposal.certificate_content_hash
      || identity.role_constraint_evidence_content_hash
        !== impactConstraintEvidence.content_hash) return null;
  return value;
}

async function normalizeRoleCertificateRecord(
  value, proposal, roleImpact, expectedWarningRecords, expectedFailures,
) {
  if (!exactKeys(value, [
    "certificate_id", "evaluation_id", "plan_id", "source_run_id", "plan_content_hash",
    "evaluator_version", "artifact_grounding_status", "hard_feasibility_status",
    "evaluation_status", "comparison_eligibility", "eligible", "reward_eligibility",
    "failures", "warnings", "failure_count", "warning_count", "blocking_warning_count",
    "nonblocking_warning_count", "metrics", "route_validation", "evaluated_at",
    "schema_version", "content_hash",
  ])
      || value.schema_version !== "plan-evaluation-certificate-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.evaluation_id !== proposal.certificate_id
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || !/^w4r_role_run_[0-9a-f]{16}$/.test(value.source_run_id)
      || value.evaluator_version !== roleImpact.evaluator_version
      || value.artifact_grounding_status !== proposal.evidence.artifact_grounding_status
      || value.hard_feasibility_status !== proposal.evidence.hard_feasibility_status
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || value.eligible !== (proposal.eligibility === "eligible")
      || value.reward_eligibility !== value.eligible
      || !Array.isArray(value.failures) || !Array.isArray(value.warnings)
      || value.failure_count !== value.failures.length
      || value.warning_count !== value.warnings.length
      || value.blocking_warning_count !== value.failure_count
      || value.nonblocking_warning_count !== value.warning_count
      || !exactStringArray(value.failures.map((finding) => finding?.code), expectedFailures)
      || !sameJson(value.warnings, expectedWarningRecords)
      || !exactKeys(value.metrics, [
        "selected_stop_count", "sequence_stop_count", "preserved_stop_count", "preservation_rate",
        ...(Object.hasOwn(value.metrics || {}, "weather_risk_delta") ? ["weather_risk_delta"] : []),
        ...durationScheduleMetricKeys(),
        "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.selected_stop_count !== roleImpact.child_role_states.length
      || value.metrics.sequence_stop_count !== roleImpact.child_role_states.length
      || value.metrics.preserved_stop_count !== roleImpact.child_role_states.length
      || value.metrics.preservation_rate !== 1
      || (value.metrics.weather_risk_delta !== undefined && value.metrics.weather_risk_delta !== 0)
      || proposal.repair.tradeoffs.weather_risk_delta !== (value.metrics.weather_risk_delta ?? null)
      || !sameJson(value.route_validation, proposal.route_validation)
      || typeof value.evaluated_at !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.evaluated_at)) return null;
  for (const failure of value.failures) {
    if (!exactKeys(failure, ["code", "message", "severity", "category", "evidence_refs"])
        || typeof failure.message !== "string" || !failure.message
        || failure.severity !== "failure"
        || typeof failure.category !== "string" || !failure.category
        || !Array.isArray(failure.evidence_refs)
        || !failure.evidence_refs.every((ref) => typeof ref === "string" && ref)) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || hash !== proposal.certificate_content_hash
      || hash !== proposal.certificate_identity.content_hash) return null;
  return value;
}

async function normalizeRoleCertificateEvidence(value, proposal, roleImpact, planDiff) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "semantic_scope",
    "role_constraint_evidence_content_hash", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-certificate-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== roleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || !sameJson(value.semantic_scope, ROLE_SEMANTIC_SCOPE)
      || value.role_constraint_evidence_content_hash
        !== roleImpact.role_constraint_evidence.content_hash
      || !exactKeys(value.schedule_metrics, [
        ...durationScheduleMetricKeys(), "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.schedule_metrics).every(
        (metric) => Number.isFinite(metric) && metric >= 0,
      )) return null;
  const child = roleImpact.child_schedule;
  for (const [name, metric] of Object.entries(child.metrics)) {
    if (value.schedule_metrics[name] !== metric) return null;
  }
  const changeByTarget = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  const weightedMismatches = roleImpact.role_constraint_evidence.constraints.filter((constraint) => {
    const change = changeByTarget.get(constraint.target_stop_id);
    return change && constraint.required_role !== change.to_role
      && constraint.permission_semantics === "weighted_mismatch_allowed";
  });
  const missingCount = child.missing_opening_window_stop_ids.length;
  const expectedWarnings = [
    ...weightedMismatches.map(() => "owned_role_constraint_unsatisfied"),
    ...(missingCount ? ["opening_window_evidence_missing"] : []),
  ];
  const expectedWarningRecords = [
    ...weightedMismatches.map((constraint) => ({
      code: "owned_role_constraint_unsatisfied",
      message: `Owned itinerary-role constraint '${constraint.constraint_id}' is not satisfied.`,
      severity: "warning",
      category: "soft",
      evidence_refs: [constraint.constraint_id],
    })),
    ...(missingCount ? [{
      code: "opening_window_evidence_missing",
      message: "Opening-window evidence is unavailable for one or more evaluated stops.",
      severity: "warning",
      category: "soft",
      evidence_refs: child.missing_opening_window_stop_ids,
    }] : []),
  ];
  const expectedFailures = repairCertificateFailureCodes(proposal);
  if (expectedFailures === null
      || !child.blocking_codes.every((code) => expectedFailures.includes(code))) return null;
  const expectedEvaluation = expectedFailures.length
    ? "FAILED"
    : expectedWarnings.length ? "PASSED_WITH_WARNINGS" : "PASSED";
  const expectedEligibility = expectedFailures.length ? "ineligible" : "eligible";
  if (value.schedule_metrics.schedule_missing_opening_window_count !== missingCount
      || !exactStringArray(value.warning_codes, expectedWarnings)
      || !exactStringArray(value.failure_codes, expectedFailures)
      || value.evaluation_status !== expectedEvaluation
      || value.comparison_eligibility !== expectedEligibility
      || proposal.state !== expectedEligibility || proposal.eligibility !== expectedEligibility
      || proposal.decision_eligible !== (expectedEligibility === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (expectedEligibility === "eligible")
      || proposal.acceptance_blocking_code !== (expectedEligibility === "eligible" ? null : "proposal_not_eligible")
      || proposal.repair.certificate.failure_count !== expectedFailures.length) return null;
  const certificateRecord = await normalizeRoleCertificateRecord(
    value.certificate_record, proposal, roleImpact, expectedWarningRecords, expectedFailures,
  );
  if (!certificateRecord) return null;
  for (const [name, metric] of Object.entries(value.schedule_metrics)) {
    if (certificateRecord.metrics[name] !== metric) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

export {
  normalizeRolePlanDiff, normalizeRoleGeography, normalizeRoleImpact, normalizeRoleCertificateEvidence,
};
