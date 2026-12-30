import { state } from "./client-state.js?v=c91c912af36d6e83";
import { canonicalJson, computedStableContentHash } from "./data-integrity.js?v=c91c912af36d6e83";
import { acceptedScheduleDays } from "./day-order.js?v=c91c912af36d6e83";
import { exactKeys, exactStringArray } from "./draft-rules.js?v=c91c912af36d6e83";
import { repairCertificateFailureCodes, validFiniteOrNull } from "./route-validation.js?v=c91c912af36d6e83";
import {
  canonicalTimeWindowConstraint, durationScheduleMetricKeys, localClockMinute,
  normalizeDirectCertificateRecord,
} from "./schedule-validation.js?v=c91c912af36d6e83";

function normalizeTimeWindowCostPolicy(value) {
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
      || value.formula !== "base_times_strength_weight"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([name, weight]) => value.constraint_strength_weights[name] === weight,
      )) return null;
  return value;
}

function timeWindowDiffMatchesCostPolicy(planDiff, policy) {
  if (!policy) return false;
  let total = 0;
  for (const change of planDiff.time_window_changes) {
    const weight = policy.constraint_strength_weights[change.owner_strength];
    if (!Number.isFinite(weight)) return false;
    const expectedCost = policy.base_change_cost * weight;
    if (Math.abs(change.cost - expectedCost) > 1e-9) return false;
    total += expectedCost;
  }
  return Math.abs(total - planDiff.weighted_edit_cost) <= 1e-9;
}

// Both time windows and role edits reuse the accepted route. A map insertion
// can add full runtime identifiers among the original cached road segments.
function scheduleQueryMatchesSource(hash, source) {
  if (typeof hash !== "string") return false;
  if (source === "cached_osrm_route_geometry") return /^[0-9a-f]{16}$/.test(hash);
  return ["runtime_osrm_geojson", "runtime_ors_geojson"].includes(source) && /^[0-9a-f]{64}$/.test(hash);
}

function normalizeTimeWindowRouteEvidence(value, routeValidation) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const geographicLegs = [...(parentPlan?.validated_legs?.features || [])].sort(
    (left, right) => left.properties?.leg_index - right.properties?.leg_index,
  );
  if (!Array.isArray(value)
      || value.length !== routeValidation.required_leg_count
      || geographicLegs.length !== routeValidation.required_leg_count) return null;
  const seen = new Set();
  for (const [index, row] of value.entries()) {
    const properties = geographicLegs[index]?.properties;
    const key = `${row?.day}:${row?.origin_id}:${row?.destination_id}`;
    if (!exactKeys(row, [
      "day", "origin_id", "destination_id", "duration_minutes", "query_hash",
      "road_validated", "fallback_used",
    ])
        || !Number.isInteger(row.day) || row.day <= 0
        || typeof row.origin_id !== "string" || !row.origin_id
        || typeof row.destination_id !== "string" || !row.destination_id
        || !Number.isFinite(row.duration_minutes) || row.duration_minutes <= 0
        || !scheduleQueryMatchesSource(row.query_hash, properties?.geometry_source)
        || row.road_validated !== true || row.fallback_used !== false
        || seen.has(key)
        || properties?.day !== row.day
        || properties?.origin_id !== row.origin_id
        || properties?.destination_id !== row.destination_id
        || properties?.road_validated !== true || properties?.fallback_used !== false
        || !Number.isFinite(properties?.duration_s)
        || Math.abs(row.duration_minutes - properties.duration_s / 60) > 1e-8) return null;
    seen.add(key);
  }
  return value;
}

function acceptedPlanTimeWindowTraceStops() {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const path = [...(parentPlan?.route_path?.features || [])].sort(
    (left, right) => left.properties?.occurrence_index - right.properties?.occurrence_index,
  );
  const stopFeatures = new Map((parentPlan?.stops?.features || []).map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const sequenceByDay = new Map();
  const stops = [];
  for (const feature of path) {
    const properties = feature?.properties;
    if (properties?.selected_stop !== true) continue;
    const stopProperties = stopFeatures.get(properties.node_id)?.properties;
    const day = properties.arrival_day ?? (
      properties.occurrence_index === 0 && properties.departure_day === stopProperties?.day
        ? properties.departure_day : null
    );
    if (typeof properties.node_id !== "string" || !properties.node_id
        || !Number.isInteger(day) || day <= 0) return null;
    const visitMinutes = stopProperties?.visit_duration_minutes;
    const visitSource = stopProperties?.visit_duration_source;
    const visitMissing = visitMinutes === null;
    // A route-only map waypoint is driven through: the server keeps its real 0 minutes.
    const passThrough = visitMinutes === 0
      && stopProperties?.inspector_metadata?.source_list === "confirmed_map_interaction"
      && stopProperties?.inspector_metadata?.duration_constraint === null;
    if ((!visitMissing && (
      !Number.isFinite(visitMinutes) || (!passThrough && (visitMinutes < 15 || visitMinutes > 480))
        || !["visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(visitSource)
    )) || (visitMissing && visitSource !== "unavailable")) return null;
    const sequenceIndex = sequenceByDay.get(day) || 0;
    stops.push({
      stop_id: properties.node_id,
      day,
      sequence_index: sequenceIndex,
      visit_duration_minutes: visitMinutes,
      visit_duration_source: visitSource,
    });
    sequenceByDay.set(day, sequenceIndex + 1);
  }
  const stopUniverse = new Set((parentPlan?.stops?.features || []).map(
    (feature) => feature.properties?.stop_id,
  ));
  if (!stops.length || stopUniverse.size !== stops.length
      || stops.some((stop) => !stopUniverse.has(stop.stop_id))) return null;
  return stops;
}

function normalizeTimeWindowTrace(
  value, configuredDefaultVisitMinutes, { expected, incoming, expectedRoadArrival } = {},
) {
  if (!exactKeys(value, [
    "stop_id", "day", "sequence_index", "incoming_origin_id", "incoming_travel_minutes",
    "incoming_route_query_hash", "road_arrival_minute", "opening_start_minute",
    "opening_end_minute", "opening_wait_minutes", "opening_window_source", "time_window_constraint",
    "time_window_source", "required_window_wait_minutes", "service_start_minute",
    "visit_minutes", "visit_duration_source", "departure_minute",
    "latest_departure_status", "latest_departure_overrun_minutes", "failure_codes",
  ])
      || typeof value.stop_id !== "string" || !value.stop_id
      || !Number.isInteger(value.day) || value.day <= 0
      || !Number.isInteger(value.sequence_index) || value.sequence_index < 0
      || (incoming === null
        ? value.sequence_index !== 0 || value.incoming_origin_id !== null
          || value.incoming_travel_minutes !== 0 || value.incoming_route_query_hash !== null
        : typeof value.incoming_origin_id !== "string" || !value.incoming_origin_id
          || !Number.isFinite(value.incoming_travel_minutes) || value.incoming_travel_minutes <= 0
          || typeof value.incoming_route_query_hash !== "string"
          || !(/^[0-9a-f]{16}$/.test(value.incoming_route_query_hash)
            || (incoming && /^[0-9a-f]{64}$/.test(value.incoming_route_query_hash))))
      || !Number.isFinite(value.road_arrival_minute) || value.road_arrival_minute < 0
      || !validFiniteOrNull(value.opening_start_minute)
      || !validFiniteOrNull(value.opening_end_minute)
      || !validFiniteOrNull(value.opening_wait_minutes)
      || typeof value.opening_window_source !== "string" || !value.opening_window_source
      || !validFiniteOrNull(value.required_window_wait_minutes)
      || !Number.isFinite(value.service_start_minute) || value.service_start_minute < 0
      || !Number.isFinite(value.visit_minutes)
      || (value.visit_minutes === 0
        ? expected?.visit_duration_minutes !== 0
        : value.visit_minutes < 15 || value.visit_minutes > 480)
      || !Number.isFinite(value.departure_minute) || value.departure_minute < 0
      || !["not_set", "satisfied", "violated"].includes(value.latest_departure_status)
      || !validFiniteOrNull(value.latest_departure_overrun_minutes)
      || !Array.isArray(value.failure_codes)) return null;
  const openingMissing = value.opening_start_minute === null && value.opening_end_minute === null;
  if ((value.opening_start_minute !== null
      && (value.opening_start_minute < 0 || value.opening_start_minute >= 1440))
      || (value.opening_end_minute !== null
        && (value.opening_end_minute < 0 || value.opening_end_minute >= 1440))
      || (value.opening_start_minute !== null && value.opening_end_minute !== null
        && value.opening_start_minute > value.opening_end_minute)
      || (openingMissing && value.opening_wait_minutes !== null)
      || (!openingMissing && (
        !Number.isFinite(value.opening_wait_minutes) || value.opening_wait_minutes < 0
      ))
      || (openingMissing && value.opening_window_source !== "unavailable")
      || (!openingMissing && !value.opening_window_source.startsWith("plan_stop_fields:"))) return null;
  const expectedVisitMinutes = expected?.visit_duration_minutes === null
    ? configuredDefaultVisitMinutes
    : expected?.visit_duration_minutes;
  const expectedVisitSource = expected?.visit_duration_minutes === null
    ? "configured_evaluator_default"
    : expected?.visit_duration_source;
  if (expected && (
    value.stop_id !== expected.stop_id
      || value.day !== expected.day
      || value.sequence_index !== expected.sequence_index
      || value.visit_minutes !== expectedVisitMinutes
      || value.visit_duration_source !== expectedVisitSource
  )) return null;
  if (incoming && (
    value.incoming_origin_id !== incoming.origin_id
      || value.incoming_travel_minutes !== incoming.duration_minutes
      || value.incoming_route_query_hash !== incoming.query_hash
  )) return null;
  if (Number.isFinite(expectedRoadArrival)
      && Math.abs(value.road_arrival_minute - expectedRoadArrival) > 1e-8) return null;
  const expectedOpeningWait = value.opening_start_minute === null
    ? (openingMissing ? null : 0)
    : Math.max(0, value.opening_start_minute - value.road_arrival_minute);
  if (value.opening_wait_minutes !== expectedOpeningWait) return null;
  const constraint = value.time_window_constraint === null
    ? null
    : canonicalTimeWindowConstraint(value.time_window_constraint);
  if ((value.time_window_constraint !== null && !constraint)
      || value.time_window_source !== (constraint ? "trip_specific_user_constraint" : null)) return null;
  const afterOpening = value.road_arrival_minute + (value.opening_wait_minutes ?? 0);
  const earliestMinute = constraint ? localClockMinute(constraint.earliest_arrival) : null;
  const expectedRequiredWait = earliestMinute === null ? null : Math.max(0, earliestMinute - afterOpening);
  if (value.required_window_wait_minutes !== expectedRequiredWait
      || Math.abs(
        value.service_start_minute - afterOpening - (value.required_window_wait_minutes ?? 0),
      ) > 1e-8
      || Math.abs(value.departure_minute - value.service_start_minute - value.visit_minutes) > 1e-8) return null;
  const latestMinute = constraint ? localClockMinute(constraint.latest_departure) : null;
  const expectedOverrun = latestMinute === null
    ? null
    : Math.max(0, value.departure_minute - latestMinute);
  const expectedLatestStatus = latestMinute === null
    ? "not_set"
    : expectedOverrun > 0 ? "violated" : "satisfied";
  const expectedFailures = [];
  if (value.opening_end_minute !== null && value.service_start_minute > value.opening_end_minute) {
    expectedFailures.push("opening_window_missed");
  }
  if (expectedOverrun > 0) expectedFailures.push("stop_time_window_latest_departure_exceeded");
  if (value.latest_departure_status !== expectedLatestStatus
      || value.latest_departure_overrun_minutes !== expectedOverrun
      || !exactStringArray(value.failure_codes, expectedFailures)) return null;
  return value;
}

async function normalizeTimeWindowScheduleAccounting(
  value, {
    evaluatorVersion, routeMatrixId, planId, planContentHash, routeValidation,
    configuredDefaultVisitMinutes, configuredDayStartMinute, routeLegEvidence,
  },
) {
  const allowedBlockingCodes = new Set([
    "opening_window_missed", "stop_time_window_latest_departure_exceeded", "day_time_exceeded",
  ]);
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "plan_id", "plan_content_hash", "route_matrix_id",
    "status", "modeled_components", "unavailable_components", "blocking_codes",
    "missing_opening_window_stop_ids", "metrics", "stop_traces", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-schedule-accounting-v1"
      || value.evaluator_version !== evaluatorVersion
      || value.plan_id !== planId || value.plan_content_hash !== planContentHash
      || value.route_matrix_id !== routeMatrixId
      || !["failed", "incomplete_evidence", "passed"].includes(value.status)
      || !exactStringArray(value.modeled_components, [
        "road_travel", "visit_duration", "opening_wait_when_window_available",
        "required_time_window_wait", "required_latest_departure", "day_limit",
      ])
      || !exactStringArray(value.unavailable_components, [
        "parking_dropoff", "walking_transfer", "queue_wait", "service_buffer",
      ])
      || !Array.isArray(value.blocking_codes)
      || !value.blocking_codes.every((code) => allowedBlockingCodes.has(code))
      || new Set(value.blocking_codes).size !== value.blocking_codes.length
      || !Array.isArray(value.missing_opening_window_stop_ids)
      || !value.missing_opening_window_stop_ids.every((stopId) => typeof stopId === "string" && stopId)
      || !exactStringArray(
        value.missing_opening_window_stop_ids,
        [...value.missing_opening_window_stop_ids].sort(),
      )
      || !exactKeys(value.metrics, durationScheduleMetricKeys())
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.route_required_leg_count !== routeValidation.required_leg_count
      || value.metrics.route_present_leg_count !== routeValidation.present_leg_count
      || value.metrics.route_road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.metrics.route_fallback_leg_count !== routeValidation.fallback_leg_count
      || value.metrics.route_missing_leg_count !== routeValidation.missing_leg_count
      || !Array.isArray(value.stop_traces)) return null;
  const expectedStatus = value.blocking_codes.length
    ? "failed"
    : value.missing_opening_window_stop_ids.length ? "incomplete_evidence" : "passed";
  if (value.status !== expectedStatus) return null;
  const timelineStops = acceptedPlanTimeWindowTraceStops();
  if (!timelineStops) return null;
  if (value.stop_traces.length !== timelineStops.length) return null;
  const incomingByStop = new Map();
  const firstOriginByDay = new Map();
  const routeMinutesByDay = new Map();
  for (const leg of routeLegEvidence) {
    if (!firstOriginByDay.has(leg.day)) firstOriginByDay.set(leg.day, leg.origin_id);
    const key = `${leg.day}:${leg.destination_id}`;
    if (incomingByStop.has(key)) return null;
    incomingByStop.set(key, leg);
    routeMinutesByDay.set(
      leg.day, (routeMinutesByDay.get(leg.day) || 0) + leg.duration_minutes,
    );
  }
  const tracesByDay = new Map();
  const priorDepartureByDay = new Map();
  for (const [index, rawTrace] of value.stop_traces.entries()) {
    const expected = timelineStops[index];
    const startsAtStop = expected.sequence_index === 0
      && firstOriginByDay.get(expected.day) === expected.stop_id;
    const incoming = startsAtStop ? null : incomingByStop.get(`${expected.day}:${expected.stop_id}`);
    const expectedOrigin = expected.sequence_index === 0
      ? incoming?.origin_id
      : timelineStops[index - 1]?.stop_id;
    if (!startsAtStop && (!incoming || incoming.origin_id !== expectedOrigin)) return null;
    const expectedRoadArrival = (
      priorDepartureByDay.get(expected.day) ?? configuredDayStartMinute
    ) + (incoming?.duration_minutes ?? 0);
    const trace = normalizeTimeWindowTrace(rawTrace, configuredDefaultVisitMinutes, {
      expected, incoming, expectedRoadArrival,
    });
    if (!trace) return null;
    priorDepartureByDay.set(trace.day, trace.departure_minute);
    if (!tracesByDay.has(trace.day)) tracesByDay.set(trace.day, []);
    tracesByDay.get(trace.day).push(trace);
  }
  const missingOpeningFromTraces = value.stop_traces
    .filter((trace) => trace.opening_start_minute === null && trace.opening_end_minute === null)
    .map((trace) => trace.stop_id)
    .sort();
  if (missingOpeningFromTraces.length !== timelineStops.length
      || !exactStringArray(value.missing_opening_window_stop_ids, missingOpeningFromTraces)) return null;
  for (const { day } of acceptedScheduleDays()) {
    const travel = value.metrics[`day_${day}_travel_minutes`];
    const visit = value.metrics[`day_${day}_visit_minutes`];
    const waiting = value.metrics[`day_${day}_waiting_minutes`];
    const total = value.metrics[`day_${day}_total_minutes`];
    const limit = value.metrics[`day_${day}_limit_minutes`];
    const slack = value.metrics[`day_${day}_slack_minutes`];
    const overrun = value.metrics[`day_${day}_overrun_minutes`];
    const traces = tracesByDay.get(day) || [];
    const traceVisit = traces.reduce((sum, trace) => sum + trace.visit_minutes, 0);
    const traceWaiting = traces.reduce(
      (sum, trace) => sum + (trace.opening_wait_minutes ?? 0)
        + (trace.required_window_wait_minutes ?? 0),
      0,
    );
    const breaks = value.metrics[`day_${day}_break_minutes`] ?? 0;
    if (Math.abs(travel - (routeMinutesByDay.get(day) || 0)) > 1e-8
        || Math.abs(total - travel - visit - waiting - breaks) > 1e-8
        || Math.abs(slack - Math.max(0, limit - total)) > 1e-8
        || Math.abs(overrun - Math.max(0, total - limit)) > 1e-8
        || Math.abs(visit - traceVisit) > 1e-8
        || Math.abs(waiting - traceWaiting) > 1e-8) return null;
  }
  const expectedBlockingCodes = [];
  for (const { day } of acceptedScheduleDays()) {
    for (const trace of tracesByDay.get(day) || []) {
      for (const code of trace.failure_codes) {
        if (!expectedBlockingCodes.includes(code)) expectedBlockingCodes.push(code);
      }
    }
    if (value.metrics[`day_${day}_overrun_minutes`] > 0
        && !expectedBlockingCodes.includes("day_time_exceeded")) {
      expectedBlockingCodes.push("day_time_exceeded");
    }
  }
  if (!exactStringArray(value.blocking_codes, expectedBlockingCodes)) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

async function normalizeTimeWindowScheduleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "configured_day_start_minute", "route_leg_evidence", "time_window_cost_policy",
    "affected_days", "target_stop_ids", "parent", "child", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-schedule-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || value.configured_day_start_minute !== 540
      || !normalizeTimeWindowCostPolicy(value.time_window_cost_policy)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash",
      ])) return null;
  const changes = planDiff.time_window_changes;
  const affectedDays = [...new Set(changes.map((change) => change.day))].sort((left, right) => left - right);
  const targetStopIds = changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)
      || !timeWindowDiffMatchesCostPolicy(planDiff, value.time_window_cost_policy)) return null;
  const routeLegEvidence = normalizeTimeWindowRouteEvidence(
    value.route_leg_evidence, routeValidation,
  );
  if (!routeLegEvidence) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
    configuredDefaultVisitMinutes: value.configured_default_visit_minutes,
    configuredDayStartMinute: value.configured_day_start_minute,
    routeLegEvidence,
  };
  const parent = await normalizeTimeWindowScheduleAccounting(value.parent, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const child = await normalizeTimeWindowScheduleAccounting(value.child, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parent || !child
      || !exactStringArray(parent.missing_opening_window_stop_ids, child.missing_opening_window_stop_ids)) return null;
  const changeByTarget = new Map(changes.map((change) => [change.stop_id, change]));
  for (const [index, parentTrace] of parent.stop_traces.entries()) {
    const childTrace = child.stop_traces[index];
    const change = changeByTarget.get(parentTrace.stop_id);
    if (parentTrace.stop_id !== childTrace.stop_id
        || parentTrace.day !== childTrace.day
        || parentTrace.sequence_index !== childTrace.sequence_index
        || parentTrace.opening_start_minute !== childTrace.opening_start_minute
        || parentTrace.opening_end_minute !== childTrace.opening_end_minute
        || parentTrace.opening_window_source !== childTrace.opening_window_source
        || parentTrace.incoming_origin_id !== childTrace.incoming_origin_id
        || parentTrace.incoming_travel_minutes !== childTrace.incoming_travel_minutes
        || parentTrace.incoming_route_query_hash !== childTrace.incoming_route_query_hash
        || parentTrace.visit_minutes !== childTrace.visit_minutes
        || parentTrace.visit_duration_source !== childTrace.visit_duration_source
        || canonicalJson(parentTrace.time_window_constraint)
          !== canonicalJson(change ? change.from_constraint : childTrace.time_window_constraint)
        || canonicalJson(childTrace.time_window_constraint)
          !== canonicalJson(change ? change.to_constraint : parentTrace.time_window_constraint)) return null;
    if (parentTrace.sequence_index === 0) {
      if (parentTrace.road_arrival_minute !== childTrace.road_arrival_minute) return null;
    } else {
      const parentPrevious = parent.stop_traces[index - 1];
      const childPrevious = child.stop_traces[index - 1];
      if (Math.abs(
        childTrace.road_arrival_minute - parentTrace.road_arrival_minute
          - childPrevious.departure_minute + parentPrevious.departure_minute,
      ) > 1e-8) return null;
    }
  }
  for (const { day } of acceptedScheduleDays()) {
    const parentMetrics = parent.metrics;
    const childMetrics = child.metrics;
    for (const name of ["travel", "visit", "limit", "break"]) {
      if (childMetrics[`day_${day}_${name}_minutes`] !== parentMetrics[`day_${day}_${name}_minutes`]) return null;
    }
    const waitingDelta = childMetrics[`day_${day}_waiting_minutes`]
      - parentMetrics[`day_${day}_waiting_minutes`];
    if (Math.abs(
      childMetrics[`day_${day}_total_minutes`] - parentMetrics[`day_${day}_total_minutes`]
        - waitingDelta,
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

async function normalizeTimeWindowCertificateScheduleEvidence(value, proposal, scheduleImpact) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-certificate-schedule-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== scheduleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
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
    : child.status === "incomplete_evidence" ? "PASSED_WITH_WARNINGS" : "PASSED";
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
      || proposal.repair.certificate.failure_count !== value.failure_codes.length) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

export {
  normalizeTimeWindowRouteEvidence, acceptedPlanTimeWindowTraceStops, normalizeTimeWindowScheduleAccounting,
  normalizeTimeWindowScheduleImpact, normalizeTimeWindowCertificateScheduleEvidence,
};
