import { state } from "./client-state.js?v=d1dcb2b293e9b64c";
import { canonicalJson, computedStableContentHash, sameJson } from "./data-integrity.js?v=d1dcb2b293e9b64c";
import { acceptedScheduleDays } from "./day-order.js?v=d1dcb2b293e9b64c";
import { exactKeys, exactStringArray } from "./draft-rules.js?v=d1dcb2b293e9b64c";
import { repairCertificateFailureCodes } from "./route-validation.js?v=d1dcb2b293e9b64c";

function canonicalDurationConstraint(value) {
  if (!exactKeys(value, ["mode", "preferred_minutes", "minimum_minutes", "maximum_minutes"])) return null;
  const {mode, preferred_minutes: preferred, minimum_minutes: minimum, maximum_minutes: maximum} = value;
  const minutes = number => Number.isInteger(number) && number >= 15 && number <= 480;
  const valid = mode === "exact" ? minutes(preferred) && minimum === preferred && maximum === preferred
    : mode === "preferred" ? minutes(preferred) && minimum === null && maximum === null
      : mode === "minimum" ? preferred === null && minutes(minimum) && maximum === null
        : mode === "maximum" ? preferred === null && minimum === null && minutes(maximum)
          : mode === "range" && preferred === null && minutes(minimum) && minutes(maximum) && minimum <= maximum;
  return valid ? {mode, preferred_minutes: preferred, minimum_minutes: minimum, maximum_minutes: maximum} : null;
}

function durationContainsMinutes(constraint, minutes) {
  const value = canonicalDurationConstraint(constraint);
  return Boolean(value && Number.isInteger(minutes) && minutes >= 15 && minutes <= 480
    && (value.mode !== "exact" || minutes === value.preferred_minutes)
    && (value.minimum_minutes === null || minutes >= value.minimum_minutes)
    && (value.maximum_minutes === null || minutes <= value.maximum_minutes));
}

function durationRuleSatisfaction(actual, required) {
  const observed = canonicalDurationConstraint(actual);
  if (!observed || observed.mode !== "exact") return "unavailable";
  return durationContainsMinutes(required, observed.preferred_minutes) ? "satisfied" : "unsatisfied";
}

function validLocalClock(value) {
  return value === null || (typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value));
}

function localClockMinute(value) {
  if (!validLocalClock(value) || value === null) return null;
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function canonicalTimeWindowParameters(value) {
  if (!exactKeys(value, ["earliest_arrival", "latest_departure"])) return null;
  const earliest = value.earliest_arrival;
  const latest = value.latest_departure;
  if (!validLocalClock(earliest) || !validLocalClock(latest)
      || (earliest === null && latest === null)
      || (earliest !== null && latest !== null
        && localClockMinute(earliest) > localClockMinute(latest))) return null;
  return { earliest_arrival: earliest, latest_departure: latest };
}

function canonicalTimeWindowConstraint(value) {
  if (!exactKeys(value, [
    "schema_version", "earliest_arrival", "latest_departure",
    "early_arrival_policy", "latest_departure_semantics",
  ])) return null;
  const parameters = canonicalTimeWindowParameters({
    earliest_arrival: value.earliest_arrival,
    latest_departure: value.latest_departure,
  });
  if (!parameters
      || value.schema_version !== "stop-time-window-constraint-v1"
      || value.early_arrival_policy !== "wait_until_earliest_arrival"
      || value.latest_departure_semantics !== "departure_after_visit") return null;
  return { schema_version: value.schema_version, ...parameters,
    early_arrival_policy: value.early_arrival_policy,
    latest_departure_semantics: value.latest_departure_semantics };
}

function timeWindowConstraintFromParameters(value) {
  const parameters = canonicalTimeWindowParameters(value);
  return parameters ? {
    schema_version: "stop-time-window-constraint-v1",
    ...parameters,
    early_arrival_policy: "wait_until_earliest_arrival",
    latest_departure_semantics: "departure_after_visit",
  } : null;
}

function acceptedScheduleGeography(proposal) {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id
    && row.plan_id === proposal.parent_plan_id && row.content_hash === proposal.parent_plan_content_hash);
  if (!Array.isArray(plan?.stops?.features) || !Array.isArray(plan?.validated_legs?.features)) return null;
  const ids = plan.stops.features.map(feature => feature.properties?.stop_id);
  const days = [...new Set([...plan.stops.features, ...plan.validated_legs.features].map(feature => feature.properties?.day))]
    .sort((left, right) => left - right);
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length
      || !days.length || days.some(day => !Number.isInteger(day) || day < 1 || day > 21)) return null;
  return {plan, days};
}

async function normalizeDurationPlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "duration_changes",
  ])
      || value.schema_version !== "plan-diff-v2"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.duration_changes)
      || value.duration_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const acceptedGeo = acceptedScheduleGeography(proposal);
  if (!acceptedGeo) return null;
  const draftByTarget = new Map();
  for (const operation of draft) {
    const requested = canonicalDurationConstraint(operation.parameters?.duration);
    if (operation.type !== "set_stop_duration" || !requested || draftByTarget.has(operation.target)) return null;
    draftByTarget.set(operation.target, requested);
  }
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.duration_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_constraint", "to_constraint", "from_minutes", "to_minutes",
      "from_source", "to_source", "accounting_from_minutes", "accounting_to_minutes",
      "accounting_from_source", "accounting_to_source", "delta_minutes", "owner_strength", "cost",
    ])) return null;
    const requested = draftByTarget.get(change.stop_id);
    const fromConstraint = change.from_constraint === null
      ? null
      : canonicalDurationConstraint(change.from_constraint);
    const acceptedStop = acceptedGeo.plan.stops.features.find(
      (feature) => feature.properties?.stop_id === change.stop_id,
    )?.properties;
    if (!requested || change.day !== acceptedStop?.day || !sameJson(change.to_constraint, requested)
        || (change.from_constraint !== null && !fromConstraint)
        || !(change.from_minutes === null || (
          Number.isInteger(change.from_minutes) && change.from_minutes >= 15 && change.from_minutes <= 480
        ))
        || !durationContainsMinutes(requested, change.to_minutes)
        || !["unavailable", "visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(change.from_source)
        || change.to_source !== "visit_duration_minutes"
        || !Number.isFinite(change.accounting_from_minutes)
        || !Number.isFinite(change.accounting_to_minutes)
        || change.accounting_to_minutes !== change.to_minutes
        || !["configured_evaluator_default", "visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(change.accounting_from_source)
        || change.accounting_to_source !== "visit_duration_minutes"
        || !Number.isFinite(change.delta_minutes)
        || typeof acceptedStop?.ownership_strength !== "string" || change.owner_strength !== acceptedStop.ownership_strength
        || !Number.isFinite(change.cost) || change.cost < 0) return null;
    const rawUnavailable = change.from_source === "unavailable";
    if ((rawUnavailable && (change.from_minutes !== null || change.from_constraint !== null))
        || (!rawUnavailable && !Number.isFinite(change.from_minutes))
        || (fromConstraint && !durationContainsMinutes(fromConstraint, change.from_minutes))
        || (change.accounting_from_source === "configured_evaluator_default" && !rawUnavailable)
        || (change.accounting_from_source !== "configured_evaluator_default" && (
          rawUnavailable
            || change.accounting_from_source !== change.from_source
            || change.accounting_from_minutes !== change.from_minutes
        ))) return null;
    if (Math.abs(
      change.accounting_to_minutes - change.accounting_from_minutes - change.delta_minutes,
    ) > 1e-9) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    draftByTarget.delete(change.stop_id);
  }
  const expectedUnchanged = acceptedGeo.days.filter((day) => !affectedDays.has(day));
  if (draftByTarget.size !== 0 || !exactStringArray(value.unchanged_days, expectedUnchanged)
      || Math.abs(totalCost - value.weighted_edit_cost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

async function normalizeTimeWindowPlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "time_window_changes",
  ])
      || value.schema_version !== "plan-diff-v3"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.time_window_changes)
      || value.time_window_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const draftByTarget = new Map();
  for (const operation of draft) {
    const requested = timeWindowConstraintFromParameters(operation.parameters);
    if (operation.type !== "set_stop_time_window" || !requested || draftByTarget.has(operation.target)) return null;
    draftByTarget.set(operation.target, requested);
  }
  const acceptedGeo = acceptedScheduleGeography(proposal);
  if (!acceptedGeo) return null;
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.time_window_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_constraint", "to_constraint", "from_earliest_arrival",
      "to_earliest_arrival", "from_latest_departure", "to_latest_departure",
      "owner_strength", "cost",
    ])) return null;
    const requested = draftByTarget.get(change.stop_id);
    const fromConstraint = change.from_constraint === null
      ? null
      : canonicalTimeWindowConstraint(change.from_constraint);
    const toConstraint = canonicalTimeWindowConstraint(change.to_constraint);
    const acceptedStop = acceptedGeo.plan.stops.features.find(
      (feature) => feature.properties?.stop_id === change.stop_id,
    )?.properties;
    if (!requested || !toConstraint
        || change.day !== acceptedStop?.day
        || canonicalJson(toConstraint) !== canonicalJson(requested)
        || (change.from_constraint !== null && !fromConstraint)
        || change.from_earliest_arrival !== (fromConstraint?.earliest_arrival ?? null)
        || change.from_latest_departure !== (fromConstraint?.latest_departure ?? null)
        || change.to_earliest_arrival !== requested.earliest_arrival
        || change.to_latest_departure !== requested.latest_departure
        || typeof acceptedStop?.ownership_strength !== "string" || change.owner_strength !== acceptedStop.ownership_strength
        || !Number.isFinite(change.cost) || change.cost < 0) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    draftByTarget.delete(change.stop_id);
  }
  const expectedUnchanged = acceptedGeo.days.filter((day) => !affectedDays.has(day));
  if (draftByTarget.size !== 0 || !exactStringArray(value.unchanged_days, expectedUnchanged)
      || Math.abs(totalCost - value.weighted_edit_cost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

function durationScheduleMetricKeys() {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id);
  const eveningDays = new Set((plan?.stops?.features || [])
    .filter(row => row.properties.evening_visit === true).map(row => row.properties.day));
  const keys = [
    "route_required_leg_count", "route_present_leg_count", "route_road_validated_leg_count",
    "route_fallback_leg_count", "route_missing_leg_count",
  ];
  for (const { day } of acceptedScheduleDays()) {
    for (const metric of ["travel", "visit", "waiting", "total", "limit", "slack", "overrun"]) {
      keys.push(`day_${day}_${metric}_minutes`);
    }
    if (eveningDays.has(day)) keys.push(`day_${day}_break_minutes`);
  }
  return keys;
}

function normalizeDurationCostPolicy(value) {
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
      || value.formula !== "base_times_strength_weight_times_max_1_abs_delta_minutes_over_60"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([name, weight]) => value.constraint_strength_weights[name] === weight,
      )) return null;
  return value;
}

function durationDiffMatchesCostPolicy(planDiff, policy) {
  if (!policy) return false;
  let total = 0;
  for (const change of planDiff.duration_changes) {
    const weight = policy.constraint_strength_weights[change.owner_strength];
    if (!Number.isFinite(weight)) return false;
    const expectedCost = policy.base_change_cost * weight
      * Math.max(1, Math.abs(change.delta_minutes) / 60);
    if (Math.abs(change.cost - expectedCost) > 1e-9) return false;
    total += expectedCost;
  }
  return Math.abs(total - planDiff.weighted_edit_cost) <= 1e-9;
}

async function normalizeScheduleAccounting(
  value, { evaluatorVersion, routeMatrixId, planId, planContentHash, routeValidation },
) {
  const allowedBlockingCodes = new Set(["opening_window_missed", "day_time_exceeded"]);
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "plan_id", "plan_content_hash", "route_matrix_id",
    "status", "blocking_codes", "missing_opening_window_stop_ids", "modeled_components",
    "unavailable_components", "metrics", "content_hash",
  ])
      || value.schema_version !== "evaluated-schedule-accounting-v1"
      || value.evaluator_version !== evaluatorVersion
      || value.plan_id !== planId || value.plan_content_hash !== planContentHash
      || value.route_matrix_id !== routeMatrixId
      || !["failed", "incomplete_evidence", "passed"].includes(value.status)
      || !Array.isArray(value.blocking_codes)
      || !value.blocking_codes.every((code) => allowedBlockingCodes.has(code))
      || new Set(value.blocking_codes).size !== value.blocking_codes.length
      || !Array.isArray(value.missing_opening_window_stop_ids)
      || !value.missing_opening_window_stop_ids.every((stopId) => typeof stopId === "string" && stopId)
      || !exactStringArray(
        value.missing_opening_window_stop_ids,
        [...value.missing_opening_window_stop_ids].sort(),
      )
      || !exactStringArray(value.modeled_components, [
        "road_travel", "visit_duration", "opening_wait_when_window_available", "day_limit",
      ])
      || !exactStringArray(value.unavailable_components, [
        "parking_dropoff", "walking_transfer", "queue_wait", "service_buffer",
      ])
      || !exactKeys(value.metrics, durationScheduleMetricKeys())
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.route_required_leg_count !== routeValidation.required_leg_count
      || value.metrics.route_present_leg_count !== routeValidation.present_leg_count
      || value.metrics.route_road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.metrics.route_fallback_leg_count !== routeValidation.fallback_leg_count
      || value.metrics.route_missing_leg_count !== routeValidation.missing_leg_count) return null;
  const expectedStatus = value.blocking_codes.length
    ? "failed"
    : value.missing_opening_window_stop_ids.length
      ? "incomplete_evidence"
      : "passed";
  if (value.status !== expectedStatus) return null;
  for (const { day } of acceptedScheduleDays()) {
    const travel = value.metrics[`day_${day}_travel_minutes`];
    const visit = value.metrics[`day_${day}_visit_minutes`];
    const waiting = value.metrics[`day_${day}_waiting_minutes`];
    const total = value.metrics[`day_${day}_total_minutes`];
    const limit = value.metrics[`day_${day}_limit_minutes`];
    const slack = value.metrics[`day_${day}_slack_minutes`];
    const overrun = value.metrics[`day_${day}_overrun_minutes`];
    const breaks = value.metrics[`day_${day}_break_minutes`] ?? 0;
    if (Math.abs(total - travel - visit - waiting - breaks) > 1e-8
        || Math.abs(slack - Math.max(0, limit - total)) > 1e-8
        || Math.abs(overrun - Math.max(0, total - limit)) > 1e-8) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

async function normalizeDurationScheduleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "duration_cost_policy", "affected_days", "target_stop_ids", "parent", "child", "content_hash",
  ])
      || value.schema_version !== "evaluated-duration-schedule-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || !normalizeDurationCostPolicy(value.duration_cost_policy)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash",
      ])) return null;
  const changes = planDiff.duration_changes;
  const affectedDays = [...new Set(changes.map((change) => change.day))].sort((left, right) => left - right);
  const targetStopIds = changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)) return null;
  for (const change of changes) {
    if (change.accounting_from_source === "configured_evaluator_default"
        && change.accounting_from_minutes !== value.configured_default_visit_minutes) return null;
  }
  if (!durationDiffMatchesCostPolicy(planDiff, value.duration_cost_policy)) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
  };
  const parent = await normalizeScheduleAccounting(value.parent, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const child = await normalizeScheduleAccounting(value.child, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parent || !child
      || !exactStringArray(parent.missing_opening_window_stop_ids, child.missing_opening_window_stop_ids)) return null;
  const deltaByDay = new Map();
  for (const change of changes) {
    deltaByDay.set(change.day, (deltaByDay.get(change.day) || 0) + change.delta_minutes);
  }
  for (const { day } of acceptedScheduleDays()) {
    const parentMetrics = parent.metrics;
    const childMetrics = child.metrics;
    const delta = deltaByDay.get(day) || 0;
    for (const name of ["travel", "limit", "break"]) {
      if (childMetrics[`day_${day}_${name}_minutes`] !== parentMetrics[`day_${day}_${name}_minutes`]) return null;
    }
    const waitingDelta = childMetrics[`day_${day}_waiting_minutes`]
      - parentMetrics[`day_${day}_waiting_minutes`];
    if (Math.abs(
      childMetrics[`day_${day}_visit_minutes`] - parentMetrics[`day_${day}_visit_minutes`] - delta,
    ) > 1e-8 || Math.abs(
      childMetrics[`day_${day}_total_minutes`] - parentMetrics[`day_${day}_total_minutes`]
        - delta - waitingDelta,
    ) > 1e-8) return null;
  }
  for (const key of durationScheduleMetricKeys().filter((name) => name.startsWith("route_"))) {
    if (parent.metrics[key] !== child.metrics[key]) return null;
  }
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
      || identity.certificate_content_hash !== proposal.certificate_content_hash) return null;
  return value;
}

async function normalizeDirectCertificateRecord(record, proposal, evidence = null) {
  // Order edits have no schedule envelope; their full record is still hash/identity bound.
  evidence ||= {evaluator_version: record?.evaluator_version,
    failure_codes: repairCertificateFailureCodes(proposal),
    warning_codes: (record?.warnings || []).map(finding => finding?.code), schedule_metrics: {}};
  if (!exactKeys(record, [
    "certificate_id", "evaluation_id", "plan_id", "source_run_id", "plan_content_hash",
    "evaluator_version", "artifact_grounding_status", "hard_feasibility_status",
    "evaluation_status", "comparison_eligibility", "eligible", "reward_eligibility",
    "failures", "warnings", "failure_count", "warning_count", "blocking_warning_count",
    "nonblocking_warning_count", "metrics", "route_validation", "evaluated_at",
    "schema_version", "content_hash",
  ]) || record.schema_version !== "plan-evaluation-certificate-v1"
      || record.certificate_id !== proposal.certificate_id
      || record.evaluation_id !== proposal.certificate_id
      || record.plan_id !== proposal.child_plan_id
      || record.plan_content_hash !== proposal.child_plan_content_hash
      || record.content_hash !== proposal.certificate_content_hash
      || record.content_hash !== proposal.certificate_identity.content_hash
      || record.evaluator_version !== evidence.evaluator_version
      || record.artifact_grounding_status !== proposal.evidence.artifact_grounding_status
      || record.hard_feasibility_status !== proposal.evidence.hard_feasibility_status
      || record.evaluation_status !== proposal.evaluation_status
      || record.comparison_eligibility !== proposal.eligibility
      || record.eligible !== (proposal.eligibility === "eligible")
      || record.reward_eligibility !== record.eligible
      || typeof record.source_run_id !== "string" || !record.source_run_id
      || !Array.isArray(record.failures) || !Array.isArray(record.warnings)
      || record.failure_count !== record.failures.length || record.warning_count !== record.warnings.length
      || record.blocking_warning_count !== record.failure_count
      || record.nonblocking_warning_count !== record.warning_count
      || !exactStringArray(record.failures.map((finding) => finding?.code), evidence.failure_codes)
      || !exactStringArray(record.warnings.map((finding) => finding?.code), evidence.warning_codes)
      || !record.metrics || !Object.values(record.metrics).every(Number.isFinite)
      || Object.entries(evidence.schedule_metrics).some(([key, value]) => record.metrics[key] !== value)
      || !sameJson(record.route_validation, proposal.route_validation)
      || typeof record.evaluated_at !== "string" || !Number.isFinite(Date.parse(record.evaluated_at))) return null;
  const payload = {...record};
  delete payload.content_hash;
  return await computedStableContentHash(payload) === record.content_hash ? record : null;
}

async function normalizeCertificateScheduleEvidence(value, proposal, scheduleImpact) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-duration-certificate-schedule-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== scheduleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || !Array.isArray(value.warning_codes)
      || !value.warning_codes.every((code) => typeof code === "string" && code)
      || !Array.isArray(value.failure_codes)
      || !value.failure_codes.every((code) => typeof code === "string" && code)
      || !exactKeys(value.schedule_metrics, [
        ...durationScheduleMetricKeys(), "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.schedule_metrics).every((metric) => Number.isFinite(metric) && metric >= 0)) return null;
  if (!await normalizeDirectCertificateRecord(value.certificate_record, proposal, value)) return null;
  const child = scheduleImpact.child;
  for (const [name, metric] of Object.entries(child.metrics)) {
    if (value.schedule_metrics[name] !== metric) return null;
  }
  const missingCount = child.missing_opening_window_stop_ids.length;
  const expectedWarnings = missingCount > 0 ? ["opening_window_evidence_missing"] : [];
  const expectedFailures = repairCertificateFailureCodes(proposal);
  if (expectedFailures === null
      || !child.blocking_codes.every((code) => expectedFailures.includes(code))) return null;
  const expectedEvaluation = expectedFailures.length
    ? "FAILED"
    : child.status === "incomplete_evidence"
      ? "PASSED_WITH_WARNINGS"
      : "PASSED";
  const expectedEligibility = expectedFailures.length ? "ineligible" : "eligible";
  if (value.schedule_metrics.schedule_missing_opening_window_count !== missingCount
      || !exactStringArray(value.warning_codes, expectedWarnings)
      || !exactStringArray(value.failure_codes, expectedFailures)
      || value.evaluation_status !== expectedEvaluation
      || value.comparison_eligibility !== expectedEligibility
      || proposal.state !== expectedEligibility
      || proposal.eligibility !== expectedEligibility
      || proposal.decision_eligible !== (expectedEligibility === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (expectedEligibility === "eligible")
      || proposal.acceptance_blocking_code !== (expectedEligibility === "eligible" ? null : "proposal_not_eligible")
      || proposal.repair.certificate.failure_count !== value.failure_codes.length) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

export {
  canonicalDurationConstraint, durationContainsMinutes, durationRuleSatisfaction, localClockMinute,
  canonicalTimeWindowParameters, canonicalTimeWindowConstraint, timeWindowConstraintFromParameters,
  acceptedScheduleGeography, normalizeDurationPlanDiff, normalizeTimeWindowPlanDiff,
  durationScheduleMetricKeys, normalizeDurationScheduleImpact, normalizeDirectCertificateRecord,
  normalizeCertificateScheduleEvidence,
};
