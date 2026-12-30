import { state } from "./client-state.js?v=1b203e5c532b477f";
import { MAP_DRAFT_OPERATION_TYPES } from "./draft-rules.js?v=1b203e5c532b477f";
import { reduceConfirmedMapDraftOperations } from "./map.js?v=1b203e5c532b477f";
import { localEditMatchesTrip } from "./preview-validation.js?v=1b203e5c532b477f";
import { normalizeRouteValidation, validUnsafeStopFixes } from "./route-validation.js?v=1b203e5c532b477f";

function currentUnsafeStopFixes() {
  const proposal = state.session?.proposal;
  if (!proposal && !state.session?.draft?.length && !state.workspaceSyncPending && !state.workspaceConflict
      && state.workspace?.accepted_plan_pointer?.accepted_plan_id === state.session?.accepted_plan_id) {
    const saved = state.workspace?.remaining_weather_fixes;
    return validUnsafeStopFixes(saved, []) ? saved : [];
  }
  if (proposal?.schema_version !== "draft-preview-v1" || proposal.state !== "ineligible") return [];
  return validUnsafeStopFixes(proposal.unsafe_stop_fixes, state.session.draft) ? proposal.unsafe_stop_fixes : [];
}

function skipWeatherMessage(fix) {
  const skipped = state.session.draft.filter(row => row.type === "remove_stop")
    .map(row => stopNameForId(row.target, acceptedPlan(state.workspace.geography)));
  if (!skipped.length) return "";
  return `Your draft skips ${skipped.join(" and ")}. Day ${fix.day} still has a weather conflict at ${fix.stop_name}. Try ${fix.candidate_name} there and keep your other changes?`;
}

function unsafeStopFixLabel(fixes) {
  return fixes.map(fix => `Also replace ${fix.stop_name} with ${fix.candidate_name}`).join(" and ");
}

function recommendedAlternativeId() {
  return (state.workspace?.alternatives || []).find((option) => (
    option.role === "recommended"
    && option.ranking_eligible === true
    && (option.status === "eligible" || option.display_status === "Eligible")
  ))?.plan_id || null;
}

function activeAlternativeId() {
  return activeRenderPlan()?.plan_id || null;
}

function activeProposalPlan() {
  if (state.workspaceSyncPending) return null;
  const proposal = state.session.proposal;
  const plan = proposal?.geography_plan;
  const routeValidation = normalizeRouteValidation(proposal?.route_validation);
  if (proposal?.schema_version !== "draft-preview-v1"
      || proposal.execution_mode === "registered_independent_evaluation"
      || (proposal.state !== "eligible" && !(proposal.edit_review && localEditMatchesTrip(proposal)))
      || plan?.plan_id !== proposal.child_plan_id
      || plan?.content_hash !== proposal.child_plan_content_hash
      || plan?.role !== "draft_preview"
      || plan?.status !== "ready"
      || plan?.coverage?.status !== "complete"
      || plan.coverage.complete !== true
      || plan.coverage.itinerary_sequence_accounted !== true
      || !Number.isInteger(plan.coverage.route_path_node_count)
      || !Number.isInteger(plan.coverage.required_leg_count)
      || !Number.isInteger(plan.coverage.road_validated_leg_count)
      || !routeValidation
      || routeValidation?.required_leg_count !== plan.coverage.required_leg_count
      || routeValidation?.road_validated_leg_count !== plan.coverage.road_validated_leg_count
      || plan.coverage.required_leg_count !== plan.coverage.road_validated_leg_count
      || plan.coverage.gap_count !== 0) return null;
  for (const name of ["route_path", "stops", "validated_legs", "gaps"]) {
    if (plan[name]?.type !== "FeatureCollection"
        || !Array.isArray(plan[name].features)
        || (["route_path", "stops"].includes(name) && plan[name].features.length === 0)
        || plan[name].features.some((feature) => (
          feature?.properties?.plan_id !== proposal.child_plan_id
          || feature?.properties?.content_hash !== proposal.child_plan_content_hash
          || feature?.properties?.role !== "draft_preview"
        ))) return null;
  }
  if (plan.coverage.route_path_node_count !== plan.route_path.features.length
      || plan.coverage.required_leg_count !== plan.validated_legs.features.length
      || plan.route_path.features.length !== plan.coverage.required_leg_count + 1
      || plan.gaps.features.length !== 0) return null;
  return plan;
}

function copilotPreviewState() {
  const plan = activeProposalPlan();
  const fixes = state.previewRuntime.status === "PREVIEW_INELIGIBLE" ? currentUnsafeStopFixes() : [];
  const mapFailureMessage = {
    MAP_RENDER_FAILED: "The map could not be verified. Review the evaluated text route and scores. Acceptance stays disabled until a map retry succeeds.",
    MAP_IDENTITY_FAILED: plan
      ? "The map identity could not be verified for this preview. Review the evaluated text route and scores. Acceptance stays disabled until a map retry succeeds."
      : "The map identity could not be verified. Retry the map to see the saved itinerary.",
  }[state.previewRuntime.status];
  return {
    status: state.previewRuntime.status,
    editReview: plan && state.session.proposal?.edit_review ? state.session.proposal.edit_review : null,
    planId: plan?.plan_id || state.session?.proposal?.child_plan_id || null,
    contentHash: plan?.content_hash || state.session?.proposal?.child_plan_content_hash || null,
    mapPlanId: state.acknowledgedPreviewPlanId,
    message: mapFailureMessage || state.previewRuntime.message || (fixes.length === 1 && skipWeatherMessage(fixes[0]))
      || state.session?.proposal?.message || null,
    fixLabel: fixes.length ? unsafeStopFixLabel(fixes) : null,
  };
}

function activeGeography() {
  const geography = state.workspace.geography;
  const proposalPlan = activeProposalPlan();
  if (!proposalPlan || !Array.isArray(geography?.plans)) return geography;
  return {
    ...geography,
    plans: [...geography.plans.filter((plan) => plan.plan_id !== proposalPlan.plan_id), proposalPlan],
  };
}

function activeRenderPlan(geography = activeGeography()) {
  const proposalPlan = activeProposalPlan();
  if (proposalPlan) return proposalPlan;
  const explicitTripPreview = geography?.plans?.find(
    (plan) => plan.plan_id === state.tripPreviewPlanId,
  );
  return explicitTripPreview
    || acceptedPlan(geography)
    || geography?.plans?.find((plan) => plan.role === "original")
    || null;
}

function routeSummaryForPlan(plan) {
  const byDay = new Map();
  (plan?.stops?.features || []).forEach((feature) => {
    const stop = feature.properties || {};
    const day = Number(stop.day);
    if (!Number.isInteger(day)) return;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({
      name: stop.name || stop.stop_id,
      order: Number(stop.stop_order ?? Number.MAX_SAFE_INTEGER),
    });
  });
  return [...byDay.entries()]
    .sort(([left], [right]) => left - right)
    .map(([day, stops]) => `Day ${day}: ${stops.sort((left, right) => left.order - right.order).map((stop) => stop.name).join(", ")}.`)
    .join(" ");
}

function validatedRouteFeatures(plan) {
  return plan?.validated_legs?.features || plan?.routes?.features || [];
}

function routeGapFeatures(plan) {
  return plan?.gaps?.features || plan?.route_gaps?.features || [];
}

function readableRouteAnchor(value, plan = null) {
  if (plan?.plan_id && plan.content_hash) {
    const preview = state.session?.proposal;
    const saved = state.workspace?.accepted_plan_pointer;
    let useSavedLabels = saved?.accepted_plan_id === plan.plan_id && saved.accepted_plan_content_hash === plan.content_hash;
    if ((preview?.state === "eligible" || preview?.edit_review) && preview.child_plan_id === plan.plan_id
        && preview.child_plan_content_hash === plan.content_hash) {
      const bundle = preview.runtime_execution?.planning_bundle;
      const name = bundle?.place_sources?.find(row => row.entity_id === value)?.name;
      if (name) return name;
      useSavedLabels = !bundle && Boolean(preview.edit_review || tripProfileForPlan(plan));
    } else if (!useSavedLabels && saved?.accepted_plan_id && saved.accepted_plan_content_hash
        && saved.accepted_plan_id === state.session?.accepted_plan_id
        && (plan.role === "registered_repair" || plan.role === "alternative")) {
      // Compare can show a route before there is a draft. Its verified parent
      // owns the hotel names, keyed by the same overnight IDs as the itinerary.
      const { assessment } = planPresentationEvidence(plan);
      useSavedLabels = assessment?.parent_plan_id === saved.accepted_plan_id
        && assessment?.parent_plan_content_hash === saved.accepted_plan_content_hash;
    }
    if (useSavedLabels) {
      const name = state.workspace.trip_place_labels?.[value];
      if (typeof name === "string" && name) return name;
    }
  }
  return String(value || "Unknown anchor").split("_").map((word) => (
    word.toLowerCase() === "la"
      ? "LA"
      : `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`
  )).join(" ");
}

function tripProfileForPlan(plan) {
  if (!plan?.plan_id || !plan.content_hash) return null;
  const saved = state.workspace.accepted_plan_pointer;
  const profile = state.workspace.draft_capabilities?.operations?.replan_trip?.accepted_profile;
  if (saved?.accepted_plan_id === plan.plan_id && saved.accepted_plan_content_hash === plan.content_hash) return profile;
  const preview = state.session?.proposal;
  if (preview?.state !== "eligible" || preview.child_plan_id !== plan.plan_id
      || preview.child_plan_content_hash !== plan.content_hash) return null;
  const bundle = preview.runtime_execution?.planning_bundle;
  if (bundle) return bundle.parameters;
  // A duration or stop edit still belongs to this trip, but its draft contains only the changed fields.
  return saved?.accepted_plan_id && saved.accepted_plan_content_hash
    && saved.accepted_plan_id === state.session.accepted_plan_id && saved.accepted_plan_id === preview.parent_plan_id
    && saved.accepted_plan_content_hash === preview.parent_plan_content_hash
    && !state.session.draft?.some(edit => edit.type === "replan_trip") ? profile : null;
}

function proposalCertificate(proposal) {
  const record = proposal?.runtime_execution?.evaluation_certificate
    || proposal?.evaluation_certificate
    || proposal?.certificate_schedule_evidence?.certificate_record
    || proposal?.certificate_role_evidence?.certificate_record;
  return record?.plan_id === proposal?.child_plan_id
    && record?.plan_content_hash === proposal?.child_plan_content_hash
    && record?.certificate_id === proposal?.certificate_id
    && record?.content_hash === proposal?.certificate_content_hash ? record : null;
}

function boundPlanAssessment(value, plan, certificate = null, diff = null, proposal = null) {
  if (!value || value.schema_version !== "plan-assessment-v1"
      || !plan?.plan_id || !plan.content_hash
      || value.plan_id !== plan.plan_id || value.plan_content_hash !== plan.content_hash
      || value.source_scope !== "saved_plan_context"
      || typeof value.parent_plan_id !== "string" || !value.parent_plan_id
      || typeof value.context_snapshot_id !== "string" || !value.context_snapshot_id
      || ![value.parent_plan_content_hash, value.certificate_content_hash,
        value.diff_content_hash, value.content_hash].every(hash => typeof hash === "string" && /^[0-9a-f]{16}$/.test(hash))
      || typeof value.diff_id !== "string" || !value.diff_id) return null;
  const record = value.certificate;
  if (!record || record.plan_id !== plan.plan_id || record.plan_content_hash !== plan.content_hash
      || !value.certificate_id || record.certificate_id !== value.certificate_id
      || record.content_hash !== value.certificate_content_hash
      || record.route_validation?.context_snapshot_id !== value.context_snapshot_id
      || !["PASSED", "PASSED_WITH_WARNINGS", "FAILED"].includes(record.evaluation_status)
      || !Array.isArray(record.failures) || !Array.isArray(record.warnings)
      || record.failure_count !== record.failures.length || record.warning_count !== record.warnings.length
      || (certificate && (certificate.certificate_id !== value.certificate_id
        || certificate.content_hash !== value.certificate_content_hash
        || certificate.plan_id !== plan.plan_id || certificate.plan_content_hash !== plan.content_hash))
      || (diff && (diff.diff_id !== value.diff_id || diff.child_plan_id !== plan.plan_id
        || diff.parent_plan_id !== value.parent_plan_id))
      || (value.parent_plan_id === plan.plan_id && value.parent_plan_content_hash !== plan.content_hash)) return null;
  if (proposal && (!certificate || !diff
      || proposal.parent_plan_id !== value.parent_plan_id
      || proposal.parent_plan_content_hash !== value.parent_plan_content_hash
      || proposal.certificate_id !== value.certificate_id
      || proposal.certificate_content_hash !== value.certificate_content_hash
      || proposal.diff_id !== value.diff_id || proposal.diff_content_hash !== value.diff_content_hash)) return null;
  const weather = value.weather, preservation = value.preservation, cost = value.edit_cost;
  const count = number => Number.isInteger(number) && number >= 0;
  const nonnegative = number => Number.isFinite(number) && number >= 0;
  if (!weather || !preservation || !cost
      || !["complete", "partial", "unavailable"].includes(weather.state)
      || !count(weather.known_stop_count) || !count(weather.stop_count)
      || weather.known_stop_count > weather.stop_count || !Array.isArray(weather.missing_stop_ids)
      || weather.missing_stop_ids.length !== weather.stop_count - weather.known_stop_count
      || !weather.missing_stop_ids.every(id => typeof id === "string" && id)
      || new Set(weather.missing_stop_ids).size !== weather.missing_stop_ids.length
      || (weather.state === "complete") !== (weather.stop_count > 0 && weather.known_stop_count === weather.stop_count)
      || (weather.state === "unavailable") !== (weather.known_stop_count === 0)
      || (weather.state === "complete"
        ? !nonnegative(weather.mean) || !nonnegative(weather.total)
          || Math.abs(weather.mean * weather.known_stop_count - weather.total) > 1e-8
        : weather.mean !== null || weather.total !== null)
      || !(weather.reference_mean === null || nonnegative(weather.reference_mean))
      || typeof weather.comparable !== "boolean"
      || (weather.comparable
        ? weather.state !== "complete" || !nonnegative(weather.reference_mean)
          || value.reference_context_snapshot_id !== value.context_snapshot_id
          || !Number.isFinite(weather.mean_change)
          || Math.abs(weather.mean - weather.reference_mean - weather.mean_change) > 1e-8
        : weather.mean_change !== null)
      || ![preservation.preserved_stop_count, preservation.reference_stop_count,
        preservation.unchanged_day_count, preservation.reference_day_count].every(count)
      || preservation.preserved_stop_count > preservation.reference_stop_count
      || preservation.unchanged_day_count > preservation.reference_day_count
      || (preservation.reference_stop_count === 0 ? preservation.rate !== null
        : !nonnegative(preservation.rate) || preservation.rate > 1
          || Math.abs(preservation.rate - preservation.preserved_stop_count / preservation.reference_stop_count) > 1e-8)
      || !nonnegative(cost.weighted) || !count(cost.change_count) || !Array.isArray(cost.components)
      || cost.components.some(row => !row || typeof row.kind !== "string" || !row.kind
        || !count(row.count) || !nonnegative(row.cost))
      || cost.components.reduce((sum, row) => sum + row.count, 0) !== cost.change_count
      || Math.abs(cost.components.reduce((sum, row) => sum + row.cost, 0) - cost.weighted) > 1e-8
      || (diff && cost.weighted !== diff.weighted_edit_cost)) return null;
  return value;
}

function planPresentationEvidence(plan) {
  const proposal = state.session.proposal;
  const proposalExact = Boolean(plan?.plan_id && plan?.content_hash)
    && proposal?.child_plan_id === plan?.plan_id
    && proposal?.child_plan_content_hash === plan?.content_hash
    && proposal?.certificate_identity?.plan_id === plan?.plan_id
    && proposal?.certificate_identity?.plan_content_hash === plan?.content_hash;
  const proposalRecord = proposalExact ? proposalCertificate(proposal) : null;
  const record = state.workspace.alternative_evidence?.[plan?.plan_id];
  const certificate = record?.certificate;
  const exact = Boolean(plan?.plan_id && plan?.content_hash)
    && record?.plan_id === plan?.plan_id && record?.plan_content_hash === plan?.content_hash
    && certificate?.plan_id === plan?.plan_id && certificate?.plan_content_hash === plan?.content_hash;
  const rawAssessment = proposalExact ? proposal.repair?.plan_assessment : state.workspace.plan_assessments?.[plan?.plan_id];
  const diff = proposalExact ? proposal.plan_diff || proposal.runtime_execution?.plan_diff : record?.diff;
  const assessment = (proposalExact || !record || exact) ? boundPlanAssessment(
    rawAssessment, plan, proposalExact ? proposalRecord : exact ? certificate : null,
    diff, proposalExact ? proposal : null,
  ) : null;
  const parent = state.workspace.geography?.plans?.find(row => row.plan_id === assessment?.parent_plan_id);
  const assessmentExact = assessment
    && (!parent || parent.content_hash === assessment.parent_plan_content_hash)
    && (!record?.parent_plan_id || record.parent_plan_id === assessment.parent_plan_id)
    && (!record?.certificate_id || record.certificate_id === assessment.certificate_id)
    && (!record?.diff_id || record.diff_id === assessment.diff_id)
    && (!record?.source_hashes?.diff || record.source_hashes.diff === assessment.diff_content_hash);
  const assessmentFacts = {
    assessment: assessmentExact ? assessment : null,
    assessmentUnavailable: rawAssessment != null && !assessmentExact,
    certificate: proposalExact ? proposalRecord : exact ? certificate : assessmentExact ? assessment.certificate : null,
  };
  if (proposalExact) return {
    ...assessmentFacts,
    eligibility: proposalRecord?.comparison_eligibility || "Not evaluated",
    certificateId: proposalRecord?.certificate_id || null,
    permissions: proposalRecord ? proposal.repair?.permissions || null : null,
    repair: proposalRecord ? proposal.repair || null : null,
    metrics: proposalRecord?.metrics || {},
    weightedEditCost: proposalRecord ? proposal.repair?.tradeoffs?.weighted_edit_cost ?? null : null,
  };
  return {
    ...assessmentFacts,
    eligibility: assessmentExact ? assessment.certificate.comparison_eligibility : exact ? certificate.comparison_eligibility || "Not evaluated" : "Not evaluated",
    certificateId: assessmentExact ? assessment.certificate_id : exact ? certificate.certificate_id : null,
    permissions: exact && plan?.role === "registered_repair" ? state.workspace.repair?.permissions : null,
    repair: exact && plan?.role === "registered_repair" ? state.workspace.repair : null,
    metrics: exact ? certificate.metrics || {} : {},
    weightedEditCost: exact ? record.diff?.weighted_edit_cost ?? null : null,
  };
}

function routeLegMinutes(feature) {
  const seconds = feature?.properties?.duration_s;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds / 60 : null;
}

function planRouteMinutes(plan) {
  const legs = validatedRouteFeatures(plan);
  if (!legs.length || plan?.coverage?.complete !== true || routeGapFeatures(plan).length
      || plan.coverage.gap_count !== 0 || legs.length !== plan.coverage.required_leg_count
      || legs.length !== plan.coverage.road_validated_leg_count
      || legs.some((leg) => leg.properties?.plan_id !== plan.plan_id
        || leg.properties?.road_validated !== true || leg.properties?.fallback_used !== false)) return null;
  const minutes = legs.map(routeLegMinutes);
  return minutes.every((value) => value !== null) ? minutes.reduce((total, value) => total + value, 0) : null;
}

function activeDisplayedPlan(geography) {
  const activeId = activeAlternativeId();
  return geography?.plans?.find((plan) => plan.plan_id === activeId)
    || geography?.plans?.find((plan) => plan.role === "registered_repair")
    || geography?.plans?.find((plan) => plan.role === "original")
    || null;
}

function findRouteLeg(plan, routeLegId) {
  return validatedRouteFeatures(plan).find(
    (feature) => feature.properties?.route_leg_id === routeLegId,
  ) || null;
}

function mapEditCapability(type) {
  const capabilities = state.workspace?.map_edit_capabilities;
  if (capabilities?.schema_version !== "map-edit-capabilities-v1") return null;
  const capability = capabilities.operations?.[type];
  // Route-checked only (no compiler) or evaluated (a map-stop draft can be previewed).
  const routeChecked = capability?.feedback_tier === "route_checked"
    && capability.preview_executable === false && capability.evaluated_repair === false;
  const evaluated = capability?.feedback_tier === "evaluated"
    && capability.preview_executable === true && capability.evaluated_repair === true;
  return capability?.enabled === true && (routeChecked || evaluated) ? capability : null;
}

function confirmedMapDraftState() {
  return reduceConfirmedMapDraftOperations(
    state.session?.draft || [],
    state.workspace?.trip?.day_count || state.workspace?.timeline?.length || 0,
  );
}

function selectedDraftWaypoint() {
  return confirmedMapDraftState().waypoints.find(
    (waypoint) => waypoint.waypoint_id === state.mapInteraction.selectedWaypointId,
  ) || null;
}

// A map stop draft is evaluated once the server's draft impact says it can be;
// when the finished check says no (or it is mixed with other edits) it stays
// route-checked only. While the check runs, Preview stays off without this note.
function hasRouteCheckedOnlyDraft() {
  return state.session?.draft?.some((operation) => MAP_DRAFT_OPERATION_TYPES.has(operation.type)) === true
    && state.typedImpact.status !== "loading"
    && !canRunEvaluatedPreview();
}

function durationInputRows(mode) {
  const preferred = ["exact", "preferred"].includes(mode);
  const minimum = ["minimum", "range"].includes(mode);
  const maximum = ["maximum", "range"].includes(mode);
  const row = (id, label, enabled, required) => `<label class="duration-field" ${enabled ? "" : "hidden"} for="${id}">${label}
    <input id="${id}" type="number" min="15" max="480" step="15" ${enabled ? "" : "disabled"} ${required ? "required" : ""}>
  </label>`;
  return `${row("waypoint-duration-preferred", mode === "exact" ? "Visit duration (minutes)" : "Preferred duration (minutes)", preferred, preferred)}
    ${row("waypoint-duration-minimum", "Minimum duration (minutes)", minimum, mode !== "preferred" && minimum)}
    ${row("waypoint-duration-maximum", "Maximum duration (minutes)", maximum, mode !== "preferred" && maximum)}`;
}

function roadCheckedPreviewCanConfirm(preview) {
  return preview?.schema_version === "map-snap-preview-v1"
    && preview.persisted === false
    && preview.validation_state === "route_checked"
    && preview.draft_append_allowed === true
    && Number.isFinite(preview.snapped_coordinate?.longitude) && Math.abs(preview.snapped_coordinate.longitude) <= 180
    && Number.isFinite(preview.snapped_coordinate?.latitude) && Math.abs(preview.snapped_coordinate.latitude) <= 90
    && preview.selected_access_point?.road_validated === true
    && ["runtime_osrm", "openrouteservice"].includes(preview.selected_access_point.source)
    && Array.isArray(preview.affected_route_legs)
    && preview.affected_route_legs.length > 0
    && preview.affected_route_legs.every((leg) => leg?.road_validated === true
      && leg.validation_status === "road_validated"
      && leg.fallback_used === false
      && leg.provider === preview.selected_access_point.source
      && /^[0-9a-f]{64}$/.test(leg.query_hash || ""));
}

function selectedPoiCandidate() {
  const candidates = state.poiDiscovery.response?.candidates || [];
  return candidates.find(
    (candidate) => candidate.candidate_id === state.poiDiscovery.selectedCandidateId,
  ) || null;
}

function humanLabel(value) {
  return String(value || "Unavailable").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function stopNameForId(stopId, plan = null) {
  if (!stopId) return "Stop unavailable";
  const planFeature = plan?.stops?.features?.find(
    (feature) => feature.properties?.stop_id === stopId,
  );
  if (planFeature?.properties?.name) return planFeature.properties.name;
  for (const day of state.workspace?.timeline || []) {
    const stop = day.stops.find((candidate) => candidate.id === stopId);
    if (stop?.name) return stop.name;
  }
  const geographyFeature = state.workspace?.geography?.plans
    ?.flatMap((row) => row.stops?.features || [])
    .find((feature) => feature.properties?.stop_id === stopId);
  return geographyFeature?.properties?.name || humanLabel(stopId);
}

function acceptedPlan(geography) {
  return geography?.plans?.find((plan) => plan.plan_id === state.session?.accepted_plan_id) || null;
}

function selectedAcceptedStopFeature(geography) {
  if (!state.session?.selected_stop_id) return null;
  const selectedPlanId = state.mapInteraction.selectedStopPlanId;
  if (selectedPlanId && selectedPlanId !== state.session.accepted_plan_id) return null;
  return acceptedPlan(geography)?.stops?.features?.find(
    (feature) => feature.properties?.stop_id === state.session.selected_stop_id,
  ) || null;
}

// Names the accepted-plan leg a map point will be inserted into, as the server chose it.
function insertionSlotLabel(preview) {
  const plan = acceptedPlan(state.workspace?.geography);
  const leg = findRouteLeg(plan, preview?.selected_route_segment_id);
  const pair = preview?.affected_route_legs;
  const slot = leg?.properties || (pair?.length === 2 && {
    origin_id: pair[0].origin_id, destination_id: pair[1].destination_id,
  });
  if (!slot) return "in the checked route slot";
  const skipped = state.session.draft?.find(row => row.type === "remove_stop"
    && (row.target === slot.origin_id || row.target === slot.destination_id));
  if (skipped) {
    return `on Day ${state.session.selected_day}. Preview will check the new connection without ${stopNameForId(skipped.target, plan)}`;
  }
  const names = routeNamePair(slot, plan);
  return `between ${names.origin} and ${names.destination}`;
}

function selectedAcceptedRouteFeature(geography) {
  const selected = state.mapInteraction.selectedRouteLeg;
  if (!selected?.route_leg_id || selected.plan_id !== state.session?.accepted_plan_id) return null;
  return findRouteLeg(acceptedPlan(geography), selected.route_leg_id);
}

function routeNamePair(properties, plan) {
  return {
    origin: stopNameForId(properties?.origin_id, plan),
    destination: stopNameForId(properties?.destination_id, plan),
  };
}

function operationEnabled(type) {
  return state.workspace.draft_capabilities?.operations?.[type]?.enabled === true;
}

function canRunEvaluatedPreview() {
  const response = state.typedImpact.response;
  return response?.session_revision === state.session?.revision
    && response?.summary?.can_run_evaluated_preview === true;
}

function findSelectedStop() {
  const geography = activeGeography();
  const explicitPlan = geography?.plans?.find(
    (plan) => plan.plan_id === state.mapInteraction.selectedStopPlanId,
  );
  const hasSelectedStop = (plan) => plan?.stops?.features?.some(
    (feature) => feature.properties?.stop_id === state.session.selected_stop_id,
  );
  const selectedPlan = hasSelectedStop(explicitPlan) ? explicitPlan : activeRenderPlan(geography);
  const feature = selectedPlan?.stops?.features?.find(
    (candidate) => candidate.properties?.stop_id === state.session.selected_stop_id,
  );
  if (feature) {
    return {
      id: feature.properties.stop_id,
      name: feature.properties.name || feature.properties.stop_id,
      day: feature.properties.day,
      plan_id: selectedPlan.plan_id,
    };
  }
  return null;
}

export {
  currentUnsafeStopFixes, skipWeatherMessage, unsafeStopFixLabel, recommendedAlternativeId,
  activeAlternativeId, activeProposalPlan, copilotPreviewState, activeGeography, activeRenderPlan,
  routeSummaryForPlan, validatedRouteFeatures, routeGapFeatures, readableRouteAnchor, tripProfileForPlan,
  proposalCertificate, boundPlanAssessment, planPresentationEvidence, routeLegMinutes, planRouteMinutes,
  findRouteLeg, mapEditCapability, confirmedMapDraftState, selectedDraftWaypoint, hasRouteCheckedOnlyDraft,
  durationInputRows, roadCheckedPreviewCanConfirm, selectedPoiCandidate, humanLabel, stopNameForId,
  acceptedPlan, selectedAcceptedStopFeature, insertionSlotLabel, selectedAcceptedRouteFeature,
  routeNamePair, operationEnabled, canRunEvaluatedPreview, findSelectedStop,
};
