import { state } from "./client-state.js?v=5b28386c783a0ab3";
import { computedStableContentHash, draftHashRecords, sameJson } from "./data-integrity.js?v=5b28386c783a0ab3";
import { draftEndpointRoles, draftStopOrderByDay, normalizeDayMoves } from "./day-order.js?v=5b28386c783a0ab3";
import { ENDPOINT_STOP_ROLES, exactKeys, exactStringArray } from "./draft-rules.js?v=5b28386c783a0ab3";
import { sameCoordinate } from "./geography-validation.js?v=5b28386c783a0ab3";
import { diffChangedDays } from "./route-validation.js?v=5b28386c783a0ab3";
import {
  acceptedScheduleGeography, canonicalDurationConstraint, durationContainsMinutes, durationRuleSatisfaction,
  normalizeDirectCertificateRecord, timeWindowConstraintFromParameters,
} from "./schedule-validation.js?v=5b28386c783a0ab3";

function previewProposalBinding(value) {
  return {
    schema_version: value?.schema_version,
    state: value?.state,
    reason: value?.reason,
    eligibility: value?.eligibility,
    provenance: value?.provenance,
    execution_mode: value?.execution_mode,
    runtime_execution: value?.runtime_execution ?? null,
    message: value?.message,
    expected_revision: value?.expected_revision,
    session_revision: value?.session_revision,
    draft_content_hash: value?.draft_content_hash,
    draft_operation_ids: value?.draft_operation_ids,
    parent_plan_id: value?.parent_plan_id,
    parent_plan_content_hash: value?.parent_plan_content_hash,
    child_plan_id: value?.child_plan_id,
    child_plan_content_hash: value?.child_plan_content_hash,
    certificate_id: value?.certificate_id,
    certificate_content_hash: value?.certificate_content_hash,
    diff_id: value?.diff_id,
    diff_content_hash: value?.diff_content_hash,
    diff_identity: value?.diff_identity,
    evaluation_status: value?.evaluation_status,
    certificate_identity: value?.certificate_identity,
    route_validation_identity: value?.route_validation_identity,
    evidence_status: value?.evidence ? {
      artifact_grounding_status: value.evidence.artifact_grounding_status,
      hard_feasibility_status: value.evidence.hard_feasibility_status,
      evaluation_status: value.evidence.evaluation_status,
      comparison_eligibility: value.evidence.comparison_eligibility,
      requested_method: value.evidence.requested_method,
      executed_method: value.evidence.executed_method,
    } : null,
    compiled_request: value?.compiled_request,
    evaluation_certificate: value?.evaluation_certificate ?? null,
    repair_certificate: value?.repair?.certificate ?? null,
    plan_assessment: value?.repair?.plan_assessment ?? null,
    plan_diff: value?.plan_diff ?? null,
    schedule_impact: value?.schedule_impact ?? null,
    schedule_impact_identity: value?.schedule_impact_identity ?? null,
    certificate_schedule_evidence: value?.certificate_schedule_evidence ?? null,
    role_impact: value?.role_impact ?? null,
    role_impact_identity: value?.role_impact_identity ?? null,
    certificate_role_evidence: value?.certificate_role_evidence ?? null,
    role_proposal_integrity: value?.role_proposal_integrity ?? null,
    decision_eligible: value?.decision_eligible ?? null,
    ranking_eligible: value?.ranking_eligible ?? null,
    acceptance_eligible: value?.acceptance_eligible ?? null,
    acceptance_blocking_code: value?.acceptance_blocking_code ?? null,
    edit_review: value?.edit_review ?? null,
    geography_identity: value?.geography_plan ? {
      plan_id: value.geography_plan.plan_id,
      content_hash: value.geography_plan.content_hash,
      role: value.geography_plan.role,
      status: value.geography_plan.status,
      coverage: value.geography_plan.coverage,
    } : null,
  };
}

function normalizeRuntimeExecution(value, proposal) {
  if (!exactKeys(value, [
    "schema_version", "execution_id", "started_at", "completed_at", "request_id",
    "request_content_hash", "parent_plan_id", "parent_plan_content_hash", "planner_run",
    "repair_request", "planner_trace", "child_plan_id", "child_plan_content_hash",
    "evaluation_id", "evaluation_content_hash", "child_plan", "plan_diff",
    "evaluation_certificate", "evaluation_executed", "evaluator",
  ]) || value.schema_version !== "runtime-repair-execution-v1"
      || !/^execution_[0-9a-f]{32}$/.test(value.execution_id)
      || !/^[0-9a-f]{16}$/.test(value.request_content_hash)
      || value.request_id !== proposal.compiled_request.source_request_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || value.child_plan_id !== proposal.child_plan_id
      || value.child_plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluation_id !== proposal.certificate_id
      || value.evaluation_content_hash !== proposal.certificate_content_hash
      || value.repair_request?.request_id !== value.request_id
      || value.repair_request?.parent_plan_id !== value.parent_plan_id
      || value.planner_run?.planning_request_id !== value.request_id
      || value.planner_trace?.request_id !== value.request_id
      || value.planner_trace?.parent_plan_id !== value.parent_plan_id
      || !sameJson(value.planner_trace?.planner_run, value.planner_run)) return null;
  const started = Date.parse(value.started_at);
  const completed = Date.parse(value.completed_at);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) return null;
  const constraints = value.repair_request.confirmed_constraints;
  if (!constraints || !Array.isArray(constraints.must_include)
      || !Array.isArray(constraints.must_delete)) return null;
  // A removal-only draft deletes exactly its stops and adds none; a removal next to other
  // edits keeps the per-operation checks below and the backend's independent evaluation.
  const removals = proposal.compiled_request.operations.filter(row => row.type === "remove_stop")
    .map(row => row.target).sort();
  const removalOnly = removals.length === proposal.compiled_request.operations.length;
  for (const operation of proposal.compiled_request.operations) {
    if (operation.type === "remove_stop" && value.child_plan?.sequence?.includes(operation.target)) return null;
    if (operation.type === "remove_stop" && removalOnly && (constraints.remove_only !== true
        || !exactStringArray(constraints.must_delete, removals)
        || (value.child_plan !== null && (
          !exactStringArray(value.plan_diff?.deleted_stops?.map(row => row.stop_id)?.sort(), removals)
          || value.plan_diff?.added_stops?.length !== 0 || value.plan_diff?.lodging_changes?.length !== 0)))) return null;
    if (operation.type === "replace_nearby"
        && (!constraints.must_delete.includes(operation.target)
          || !constraints.must_include.includes(operation.parameters.candidate_id))) return null;
    if (operation.type === "add_candidate"
        && !constraints.must_include.includes(operation.target)) return null;
    if (operation.type === "remove_stop"
        && (!constraints.must_delete.includes(operation.target)
          || constraints.must_include.includes(operation.target))) return null;
    if (operation.type === "keep_stop" && !constraints.must_include.includes(operation.target)
        && !constraints.preserved_stop_ids?.includes(operation.target)) return null;
  }
  if (proposal.child_plan_id === null) {
    return value.child_plan === null && value.plan_diff === null
      && value.evaluation_certificate === null && value.evaluation_executed === false ? value : null;
  }
  const certificate = value.evaluation_certificate;
  const evaluated = Date.parse(certificate?.evaluated_at);
  if (value.evaluation_executed !== true || value.evaluator !== "PlanEvaluator.evaluate_final_plan"
      || value.planner_run.result_plan_id !== proposal.child_plan_id
      || value.planner_run.execution_status !== "COMPLETED"
      || value.planner_run.method_executed !== proposal.evidence.executed_method
      || value.planner_run.method_requested !== proposal.evidence.requested_method
      || value.child_plan?.plan_id !== proposal.child_plan_id
      || value.child_plan?.content_hash !== proposal.child_plan_content_hash
      || value.child_plan?.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan?.planning_request_id !== value.request_id
      || value.child_plan?.source_run_id !== value.planner_run.run_id
      || value.child_plan?.context_snapshot_id !== value.planner_run.context_snapshot_id
      || value.child_plan?.catalog_snapshot_id !== value.planner_run.catalog_snapshot_id
      || value.plan_diff?.diff_id !== proposal.diff_id
      || value.plan_diff?.parent_plan_id !== proposal.parent_plan_id
      || value.plan_diff?.child_plan_id !== proposal.child_plan_id
      || certificate?.certificate_id !== proposal.certificate_id
      || certificate?.plan_id !== proposal.child_plan_id
      || certificate?.plan_content_hash !== proposal.child_plan_content_hash
      || certificate?.content_hash !== proposal.certificate_content_hash
      || certificate?.source_run_id !== value.planner_run.run_id
      || !sameJson(certificate?.route_validation, proposal.route_validation)
      || proposal.route_validation?.context_snapshot_id !== value.child_plan.context_snapshot_id
      || certificate?.evaluation_status !== proposal.evaluation_status
      || !Number.isFinite(evaluated) || evaluated < started || evaluated > completed) return null;
  return value;
}

async function normalizeCombinedAttributeOwnership(diff, proposal, child) {
  const context = state.workspace?.attribute_diff_context;
  const evidence = diff.attribute_ownership_evidence;
  const mixed = diff.schema_version === "plan-diff-v7";
  // Direct day responses expose geography and diff, not the hidden child record.
  const directDay = child === null && proposal.execution_mode === "typed_direct_edit_independent_evaluation";
  const selectedStops = directDay ? proposal.geography_plan?.stops?.features?.map(row => row.properties) : child?.selected_stops;
  if (!exactKeys(context, ["schema_version", "parent_plan_id", "parent_plan_content_hash",
    "owned_constraints", "attribute_constraints", "stops", "route_ids_by_day",
    "default_visit_minutes", "ownership_policy", "content_hash"])
      || context.schema_version !== "accepted-attribute-diff-context-v1"
      || context.parent_plan_id !== proposal.parent_plan_id
      || context.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || !Array.isArray(context.stops) || !Array.isArray(context.attribute_constraints)
      || !Array.isArray(context.owned_constraints)
      || (!directDay && (!Array.isArray(child?.owned_constraints)
        || !sameJson([...child.owned_constraints].sort((a, b) => a.constraint_id.localeCompare(b.constraint_id)),
          [...context.owned_constraints].sort((a, b) => a.constraint_id.localeCompare(b.constraint_id)))))
      || !exactKeys(evidence, ["schema_version", "parent_plan_id", "parent_plan_content_hash",
        "semantic_scope", "ownership_policy", "constraints", "changes", "content_hash"])
      || evidence.schema_version !== `plan-diff-attribute-ownership-evidence-v${mixed ? 2 : 1}`
      || evidence.parent_plan_id !== context.parent_plan_id
      || evidence.parent_plan_content_hash !== context.parent_plan_content_hash
      || !sameJson(evidence.ownership_policy, context.ownership_policy)
      || !sameJson(evidence.semantic_scope, {
        cost_semantics: "attribute_sensitivity", permission_claim: "not_evaluated",
        feasibility_claim: "not_evaluated", cost_coverage: "all_listed_diff_changes",
        relation_specific_attributes: ["day", "duration", "end_time", "existence", "order", ...(mixed ? ["role"] : []), "start_time", "time_window"],
        lodging_and_road_relations: "not_migrated",
      }) || !Array.isArray(evidence.constraints) || !evidence.constraints.length
      || !Array.isArray(evidence.changes) || !Array.isArray(selectedStops)) return null;
  for (const record of [context, evidence]) {
    const payload = {...record};
    delete payload.content_hash;
    if (await computedStableContentHash(payload) !== record.content_hash) return null;
  }
  const policy = context.ownership_policy;
  if (!exactKeys(policy, ["change_type_weights", "constraint_strength_weights"])
      || [policy.change_type_weights, policy.constraint_strength_weights].some(weights => !weights
        || typeof weights !== "object" || Array.isArray(weights)
        || Object.values(weights).some(weight => !Number.isFinite(weight) || weight < 0))) return null;
  const parents = new Map(context.stops.map(stop => [stop.stop_id, stop]));
  const children = new Map(selectedStops.map(stop => [stop.stop_id || stop.poi_id, stop]));
  if (parents.size !== context.stops.length || children.size !== selectedStops.length) return null;
  const expected = [];
  const consumed = new Set();
  const families = {added_stops: ["added_stop", "existence"], deleted_stops: ["deleted_stop", "existence"],
    day_moves: ["day_move", "day"],
    duration_changes: ["duration_change", "duration"], time_window_changes: ["time_window_change", "time_window"],
    role_changes: ["role_change", "role"], reorder_changes: ["order_change", "order"], road_changes: ["road_change", "road"]};
  const weight = strength => strength ? (policy.constraint_strength_weights[strength] ?? 1) : 1;
  const ownedCost = (id, attribute, kind, scale) => {
    const rules = context.attribute_constraints.filter(rule => rule.target_stop_id === id && rule.attribute === attribute);
    const top = rules.reduce((best, rule) => Math.max(best, weight(rule.strength)), rules.length ? 0 : 1);
    return (policy.change_type_weights[kind] ?? 1) * (rules.length ? top : 1) * scale;
  };
  // Rule A, as in PlanDiff: on each day, as many added stops as stops deleted from that day are
  // free (most expensive first, ties by stop id). A free add has cost 0 and no evidence row.
  const waivedAdds = new Set();
  const deletedByDay = new Map();
  for (const row of diff.deleted_stops || []) deletedByDay.set(row.day, (deletedByDay.get(row.day) ?? 0) + 1);
  for (const [day, count] of deletedByDay) {
    if (day === null || day === undefined) continue;
    (diff.added_stops || []).filter(row => row.day === day)
      .map(row => ({id: row.stop_id, cost: ownedCost(row.stop_id, "existence", "added_stop", 1)}))
      .sort((a, b) => b.cost - a.cost || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, count).forEach(row => waivedAdds.add(row.id));
  }
  for (const [group, [kind, attribute]] of Object.entries(families)) {
    for (const row of diff[group] || []) {
      const id = attribute === "road" ? `route:${row.day}` : row.stop_id;
      if (kind === "added_stop" && waivedAdds.has(id)) {
        if (row.cost !== 0 || parents.has(id) || !children.has(id)) return null;
        continue;
      }
      const parent = parents.get(id), stop = children.get(id);
      let before, after, scale = 1;
      if (attribute === "existence") {
        before = parents.has(id); after = children.has(id);
        if (before === after || (kind === "added_stop") !== after) return null;
      } else if (attribute === "road") {
        before = context.route_ids_by_day[row.day] ?? null;
        after = directDay ? row.to_route_id : child.route_ids_by_day?.[row.day] ?? null;
        if (row.from_route_id !== before || row.to_route_id !== after
            || (directDay && (typeof after !== "string" || !after))) return null;
      } else {
        if (!parent || !stop) return null;
        if (attribute === "day") {
          before = parent.day; after = stop.day;
          if (row.from_day !== before || row.to_day !== after) return null;
        } else if (attribute === "duration") {
          const durationValue = (constraint, minutes) => minutes == null ? canonicalDurationConstraint(constraint)
            : canonicalDurationConstraint({mode: "exact", preferred_minutes: minutes, minimum_minutes: minutes, maximum_minutes: minutes});
          before = durationValue(parent.duration_constraint, parent.duration_minutes);
          after = durationValue(stop.duration_constraint, stop.visit_duration_minutes);
          const accountingFrom = parent.duration_minutes ?? context.default_visit_minutes;
          const accountingTo = stop.visit_duration_minutes ?? context.default_visit_minutes;
          if (!sameJson(row.from_constraint, parent.duration_constraint)
              || row.from_minutes !== parent.duration_minutes || row.from_source !== parent.duration_source
              || row.accounting_from_minutes !== accountingFrom || row.accounting_to_minutes !== accountingTo
              || row.delta_minutes !== accountingTo - accountingFrom) return null;
          scale = Math.max(1, Math.abs(row.delta_minutes) / 60);
        } else if (attribute === "time_window") {
          before = parent.time_window_constraint; after = stop.time_window_constraint ?? null;
          if (!sameJson(row.from_constraint, before)
              || row.from_earliest_arrival !== (before?.earliest_arrival ?? null)
              || row.from_latest_departure !== (before?.latest_departure ?? null)) return null;
        } else if (attribute === "role") {
          before = parent.itinerary_role; after = stop.itinerary_role ?? null;
          if (row.from_role !== before || row.from_source !== parent.itinerary_role_source) return null;
        } else {
          before = parent.order; after = stop.stop_order;
          if (row.from_order !== before || row.to_order !== after) return null;
        }
      }
      const rules = context.attribute_constraints.filter(rule => rule.target_stop_id === id && rule.attribute === attribute);
      const satisfaction = (actual, required) => attribute === "duration" ? durationRuleSatisfaction(actual, required)
        : actual === null ? "unavailable" : sameJson(actual, required) ? "satisfied" : "unsatisfied";
      if (proposal.eligibility === "eligible" && rules.some(rule => satisfaction(after, rule.canonical_value) !== "satisfied"
          && (["locked", "booked", "hard"].includes(rule.strength)
            || !["auto_with_penalty", "always"].includes(rule.relaxation_policy)))) return null;
      for (const rule of rules) consumed.add(rule.constraint_id);
      const ranked = [...rules].sort((a, b) => weight(b.strength) - weight(a.strength)
        || (a.strength < b.strength ? 1 : a.strength > b.strength ? -1 : 0));
      const owner = ranked[0]?.strength ?? "";
      const multiplier = weight(owner), base = policy.change_type_weights[kind] ?? 1;
      const cost = base * multiplier * scale;
      if (row.owner_strength !== owner || row.cost !== cost || before === undefined || after === undefined) return null;
      expected.push({change_kind: kind, target_stop_id: id, attributes: [attribute],
        applicable_constraint_ids: rules.map(rule => rule.constraint_id).sort(),
        selected_constraint_ids: rules.filter(rule => weight(rule.strength) === multiplier).map(rule => rule.constraint_id).sort(),
        before_value: {[attribute]: before}, after_value: {[attribute]: after},
        constraint_satisfaction: rules.map(rule => ({constraint_id: rule.constraint_id, attribute,
          canonical_value: rule.canonical_value,
          satisfaction_before: satisfaction(before, rule.canonical_value),
          satisfaction_after: satisfaction(after, rule.canonical_value),
        })), owner_strength: owner, base_change_weight: base, strength_multiplier: multiplier,
        delta_scale: scale, cost});
    }
  }
  expected.sort((a, b) => a.change_kind.localeCompare(b.change_kind) || a.target_stop_id.localeCompare(b.target_stop_id));
  const constraints = context.attribute_constraints.filter(rule => consumed.has(rule.constraint_id));
  return sameJson(evidence.changes, expected) && sameJson(evidence.constraints, constraints) ? evidence : null;
}

async function normalizeCombinedRuntimeExecution(value, proposal, draft) {
  if (!exactKeys(value, [
    "schema_version", "execution_id", "started_at", "completed_at", "request_id",
    "parent_plan_id", "parent_plan_content_hash", "operations", "repair_request",
    "request_content_hash", "optimizer_execution", "planner_run", "child_plan", "plan_diff",
    "evaluation_certificate", "child_plan_id", "child_plan_content_hash", "evaluation_id",
    "evaluation_content_hash", "evaluation_executed", "evaluator",
  ]) || value.schema_version !== "atomic-combined-repair-execution-v1"
      || !/^execution_[0-9a-f]{32}$/.test(value.execution_id)
      || value.request_id !== proposal.compiled_request.source_request_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || value.child_plan_id !== proposal.child_plan_id
      || value.child_plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluation_id !== proposal.certificate_id
      || value.evaluation_content_hash !== proposal.certificate_content_hash
      || value.evaluator !== "PlanEvaluator.evaluate_final_plan"
      || !sameJson(value.operations, draftHashRecords(draft))) return null;
  const started = Date.parse(value.started_at);
  const completed = Date.parse(value.completed_at);
  const request = value.repair_request;
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started
      || !exactKeys(request, ["schema_version", "request_id", "parent_plan_id", "request_family",
        "user_intent", "operations", "confirmed_constraints"])
      || request.schema_version !== "atomic-combined-repair-request-v1"
      || request.request_id !== value.request_id || request.parent_plan_id !== value.parent_plan_id
      || request.request_family !== "combined_typed_edit"
      || request.user_intent !== "Review the complete staged draft as one independently evaluated child."
      || !sameJson(request.operations, value.operations) || !exactKeys(request.confirmed_constraints, [])
      || await computedStableContentHash(request) !== value.request_content_hash) return null;
  // Every edit that is not a day move or a direct attribute or order edit runs through the selection
  // optimizer; day moves are placed by the evaluated day phase first, as the backend does.
  const selection = draft.filter(operation => ![
    "move_day", "set_stop_day", "set_stop_order", "set_stop_duration", "set_stop_time_window", "set_stop_role",
  ].includes(operation.type));
  const optimizer = value.optimizer_execution;
  if (selection.length) {
    const certificate = optimizer?.evaluation_certificate;
    if (!optimizer || !normalizeRuntimeExecution(optimizer, {
      compiled_request: {source_request_id: optimizer.request_id, operations: selection},
      parent_plan_id: optimizer.parent_plan_id, parent_plan_content_hash: optimizer.parent_plan_content_hash,
      child_plan_id: optimizer.child_plan_id, child_plan_content_hash: optimizer.child_plan_content_hash,
      certificate_id: optimizer.evaluation_id, certificate_content_hash: optimizer.evaluation_content_hash,
      diff_id: optimizer.plan_diff?.diff_id,
      route_validation: certificate?.route_validation,
      evaluation_status: certificate?.evaluation_status,
      evidence: {requested_method: optimizer.planner_run?.method_requested,
        executed_method: optimizer.planner_run?.method_executed},
    }) || Date.parse(optimizer.started_at) < started || Date.parse(optimizer.completed_at) > completed) return null;
  } else if (optimizer !== null) return null;
  if (proposal.child_plan_id === null) {
    return value.evaluation_executed === false && value.child_plan === null
      && value.plan_diff === null && value.evaluation_certificate === null && value.planner_run === null ? value : null;
  }
  const child = value.child_plan;
  const run = value.planner_run;
  const certificate = value.evaluation_certificate;
  if (value.evaluation_executed !== true
      || child?.plan_id !== proposal.child_plan_id || child.content_hash !== proposal.child_plan_content_hash
      || child.parent_plan_id !== proposal.parent_plan_id || child.planning_request_id !== value.request_id
      || child.source_run_id !== run?.run_id || child.context_snapshot_id !== run?.context_snapshot_id
      || child.catalog_snapshot_id !== run?.catalog_snapshot_id
      || run?.planning_request_id !== value.request_id || run.result_plan_id !== child.plan_id
      || run.execution_status !== "COMPLETED"
      || run.method_requested !== "atomic_combined_repair_v1" || run.method_executed !== run.method_requested
      || run.method_requested !== proposal.evidence.requested_method || run.method_executed !== proposal.evidence.executed_method
      || run.solver_backend !== (selection.length ? "deterministic_context_aware_heuristic" : "typed_direct_edits")
      || !await normalizeDirectCertificateRecord(certificate, proposal)
      || certificate.source_run_id !== run.run_id
      || certificate.route_validation.context_snapshot_id !== child.context_snapshot_id
      || Date.parse(certificate.evaluated_at) < started || Date.parse(certificate.evaluated_at) > completed) return null;
  const diff = value.plan_diff;
  const groups = ["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"];
  const typedGroups = ["duration_changes", "time_window_changes", "role_changes"];
  const typed = typedGroups.filter(key => diff?.[key]?.length);
  const owned = ["plan-diff-v5", "plan-diff-v7"].includes(diff?.schema_version);
  const ownershipGroups = {added_stops: "existence", deleted_stops: "existence", day_moves: "day",
    reorder_changes: "order", duration_changes: "duration", time_window_changes: "time_window"};
  const requiresOwnedEvidence = (state.workspace?.attribute_diff_context?.attribute_constraints || []).some(rule =>
    Object.entries(ownershipGroups).some(([key, attribute]) => rule.attribute === attribute
      && (diff?.[key] || []).some(row => row.stop_id === rule.target_stop_id)));
  if (requiresOwnedEvidence && !owned) return null;
  const schema = owned ? diff.schema_version : typed.length > 1 ? "plan-diff-v6" : typed.includes("role_changes") ? "plan-diff-v4"
    : typed.includes("time_window_changes") ? "plan-diff-v3" : typed.includes("duration_changes") ? "plan-diff-v2" : "plan-diff-v1";
  // v6 serializes only the non-empty attribute families, not all three.
  const typedKeys = typed;
  if (!exactKeys(diff, ["diff_id", "parent_plan_id", "child_plan_id", ...groups,
    "unchanged_days", "weighted_edit_cost", "schema_version", ...typedKeys,
    ...(owned ? ["attribute_ownership_evidence"] : [])])
      || diff.schema_version !== schema || diff.diff_id !== proposal.diff_id
      || diff.parent_plan_id !== proposal.parent_plan_id || diff.child_plan_id !== child.plan_id
      || ![...groups, ...typedKeys].every(key => Array.isArray(diff[key]))
      || diff.time_shifts.length || diff.lodging_changes.length
      || !Number.isFinite(diff.weighted_edit_cost)
      || await computedStableContentHash(diff) !== proposal.diff_content_hash) return null;
  if (owned && (certificate.evaluator_version !== "verify-001-plan-evaluator-v3"
      || (diff.schema_version === "plan-diff-v7" && typed.length < 2 && !typed.includes("role_changes"))
      || (diff.schema_version === "plan-diff-v5" && (typed.length > 1 || typed.includes("role_changes")))
      || !await normalizeCombinedAttributeOwnership(diff, proposal, child))) return null;
  const costRows = [...groups, ...typedKeys].flatMap(key => diff[key]);
  if (costRows.some(row => !Number.isFinite(row.cost) || row.cost < 0)
      || Math.abs(costRows.reduce((sum, row) => sum + row.cost, 0) - diff.weighted_edit_cost) > 1e-8) return null;
  const diffSeed = {parent_plan_id: diff.parent_plan_id, child_plan_id: diff.child_plan_id,
    added: diff.added_stops, deleted: diff.deleted_stops, day_moves: diff.day_moves, time_shifts: diff.time_shifts,
    reorder: diff.reorder_changes, lodging: diff.lodging_changes, road: diff.road_changes,
    unchanged_days: diff.unchanged_days, weighted_edit_cost: diff.weighted_edit_cost};
  for (const key of typed) diffSeed[key] = diff[key];
  if (owned) diffSeed.attribute_ownership_evidence = diff.attribute_ownership_evidence;
  if (`diff_${await computedStableContentHash(diffSeed)}` !== diff.diff_id) return null;
  const expectedDays = draftStopOrderByDay(draft);
  if (!expectedDays) return null;
  if (!normalizeDayMoves(diff, expectedDays)) return null;
  const orderedDays = [...expectedDays].map(([day, stop_ids]) => ({day, stop_ids}));
  const sequence = orderedDays.flatMap(day => day.stop_ids);
  const assignments = Object.fromEntries(orderedDays.flatMap(day => day.stop_ids.map(id => [id, day.day])));
  if (!sameJson(child.ordered_days, orderedDays) || !sameJson(child.sequence, sequence)
      || !sameJson(child.day_assignments, assignments) || !Array.isArray(child.selected_stops)
      || child.selected_stops.length !== sequence.length) return null;
  const stops = new Map(child.selected_stops.map(stop => [stop.stop_id || stop.poi_id, stop]));
  const endpoints = draftEndpointRoles(draft);
  if (!endpoints || ENDPOINT_STOP_ROLES.some(role => !sameJson(
    child.selected_stops.filter(stop => stop.itinerary_role === role).map(stop => stop.stop_id || stop.poi_id),
    endpoints.has(role) ? [endpoints.get(role)] : [],
  ))) return null;
  const geography = proposal.geography_plan?.stops?.features;
  if (stops.size !== sequence.length || !Array.isArray(geography) || geography.length !== sequence.length) return null;
  for (const [index, id] of sequence.entries()) {
    const stop = stops.get(id);
    const feature = geography.find(row => row.properties.stop_id === id);
    if (!stop || !feature || stop.day !== assignments[id] || feature.properties.day !== stop.day
        || feature.properties.sequence_index !== index + 1 || feature.properties.stop_order !== (stop.stop_order ?? index + 1)
        || !sameCoordinate(feature.geometry?.coordinates, [stop.longitude, stop.latitude])
        || feature.properties.itinerary_role !== (stop.itinerary_role ?? null)
        || feature.properties.itinerary_role_source !== (stop.itinerary_role_source || "unavailable")
        || feature.properties.visit_duration_minutes !== (stop.visit_duration_minutes ?? null)
        || !sameJson(feature.properties.inspector_metadata?.duration_constraint, stop.duration_constraint ?? null)) return null;
  }
  const operationGroups = {set_stop_duration: "duration_changes", set_stop_time_window: "time_window_changes", set_stop_role: "role_changes"};
  for (const [type, key] of Object.entries(operationGroups)) {
    const operations = draft.filter(row => row.type === type);
    const changes = diff[key] || [];
    if (changes.length !== operations.length || new Set(changes.map(row => row.stop_id)).size !== changes.length) return null;
    for (const operation of operations) {
      const stop = stops.get(operation.target);
      const change = changes.find(row => row.stop_id === operation.target);
      if (!stop || !change || change.day !== stop.day) return null;
      if (!owned && type !== "set_stop_role") {
        const acceptedStop = acceptedScheduleGeography(proposal)?.plan.stops.features
          .find(feature => feature.properties.stop_id === operation.target)?.properties;
        if (typeof acceptedStop?.ownership_strength !== "string"
            || change.owner_strength !== acceptedStop.ownership_strength) return null;
      }
      if (type === "set_stop_duration") {
        const requested = canonicalDurationConstraint(operation.parameters.duration);
        if (!requested || !sameJson(stop.duration_constraint, requested)
            || !durationContainsMinutes(requested, stop.visit_duration_minutes)
            || !sameJson(change.to_constraint, requested) || change.to_minutes !== stop.visit_duration_minutes
            || change.accounting_to_minutes !== stop.visit_duration_minutes
            || change.to_source !== "visit_duration_minutes" || change.accounting_to_source !== "visit_duration_minutes"
            || !Number.isFinite(change.accounting_from_minutes) || !Number.isFinite(change.delta_minutes)
            || Math.abs(change.accounting_to_minutes - change.accounting_from_minutes - change.delta_minutes) > 1e-9) return null;
      } else if (type === "set_stop_time_window") {
        const requested = timeWindowConstraintFromParameters(operation.parameters);
        if (!requested || !sameJson(stop.time_window_constraint, requested)
            || !sameJson(change.to_constraint, requested)
            || change.to_earliest_arrival !== requested.earliest_arrival
            || change.to_latest_departure !== requested.latest_departure) return null;
      } else if (stop.itinerary_role !== operation.parameters.role
          || stop.itinerary_role_source !== "user_declared_itinerary_role"
          || change.to_role !== stop.itinerary_role || change.to_source !== stop.itinerary_role_source) return null;
    }
  }
  const added = selection.filter(row => ["replace_nearby", "add_candidate"].includes(row.type)).map(row => row.type === "replace_nearby" ? row.parameters.candidate_id : row.target).sort();
  const deleted = selection.filter(row => ["replace_nearby", "remove_stop"].includes(row.type)).map(row => row.target).sort();
  const changedDays = diffChangedDays(diff);
  if (!sameJson(diff.added_stops.map(row => row.stop_id).sort(), added)
      || !sameJson(diff.deleted_stops.map(row => row.stop_id).sort(), deleted)
      || selection.some(row => row.type === "keep_stop" && !stops.has(row.target))
      || !changedDays || !sameJson(diff.unchanged_days, [...expectedDays.keys()].filter(day => !changedDays.includes(day)))) return null;
  return value;
}

export {
  previewProposalBinding, normalizeRuntimeExecution, normalizeCombinedAttributeOwnership,
  normalizeCombinedRuntimeExecution,
};
