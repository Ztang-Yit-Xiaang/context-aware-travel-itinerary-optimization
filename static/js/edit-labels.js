import { state } from "./client-state.js?v=6d3c61274f261966";
import { $, escapeHtml, unavailable } from "./dom.js?v=6d3c61274f261966";
import { TYPED_EDIT_VOCABULARIES } from "./draft-rules.js?v=6d3c61274f261966";
import {
  acceptedPlan, activeGeography, confirmedMapDraftState, findRouteLeg, humanLabel, routeNamePair,
  stopNameForId,
} from "./plan-view.js?v=6d3c61274f261966";

function formatDurationConstraint(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Unavailable";
  const mode = value.mode;
  if (!TYPED_EDIT_VOCABULARIES.duration_modes.includes(mode)) return "Unavailable";
  const parts = [];
  if (Number.isInteger(value.preferred_minutes)) parts.push(`${value.preferred_minutes} min preferred`);
  if (Number.isInteger(value.minimum_minutes)) parts.push(`${value.minimum_minutes} min minimum`);
  if (Number.isInteger(value.maximum_minutes)) parts.push(`${value.maximum_minutes} min maximum`);
  return parts.length ? `${humanLabel(mode)} · ${parts.join(" · ")}` : "Unavailable";
}

function stopDraftOperations(stopId) {
  return (state.session?.draft || []).filter((operation) => operation.target === stopId);
}

function routeDraftOperations(routeLegId) {
  return (state.session?.draft || []).filter(
    (operation) => operation.target === routeLegId
      || operation.parameters?.route_leg_id === routeLegId,
  );
}

function impactRow(operationId) {
  return state.typedImpact.response?.operations?.find(
    (row) => row.operation_id === operationId,
  ) || null;
}

function operationDisplayName(type) {
  const names = {
    set_stop_role: "Role change",
    set_stop_day: "Day change",
    set_stop_order: "Order change",
    set_stop_duration: "Duration rule",
    set_stop_time_window: "Time window",
    set_stop_commitment: "Commitment",
    set_attribute_constraint: "Attribute constraint",
    change_route_preference: "Route preference",
    report_route_issue: "Route issue",
    move_day: "Day change",
    keep_stop: "Keep stop",
    lock_stop: "Lock stop",
    mark_flexible: "Flexible stop",
    replan_trip: "Trip replan",
    route_feedback: "Route feedback",
    replace_nearby: "Replacement",
    remove_stop: "Removed stop",
    add_candidate: "Added candidate",
    add_custom_waypoint: "Custom stop",
    add_route_waypoint: "Route waypoint",
    relocate_custom_waypoint: "Waypoint relocation",
  };
  return names[type] || "Typed draft change";
}

function draftStateHtml(operations) {
  if (!operations.length && state.session.proposal?.execution_mode === "trip_replan_independent_evaluation"
      && state.session.proposal?.state === "eligible") {
    return '<span class="status-pill warning">Trip replan preview</span><p>This selection belongs to the evaluated trip preview. Accepting the new itinerary remains separate.</p>';
  }
  if (!operations.length) return '<span class="status-pill">Matches accepted parent</span><p>No active draft changes target this selection.</p>';
  const rows = operations.map((operation) => {
    const impact = impactRow(operation.operation_id);
    const tier = impact?.feedback_tier === "evaluated" ? "Evaluated-preview capable" : "Draft only; not evaluated";
    const attributes = impact?.changed_attributes?.length
      ? impact.changed_attributes.map(humanLabel).join(", ") : "Impact details unavailable";
    return `<li><strong>${escapeHtml(operationDisplayName(operation.type))}</strong><span>${escapeHtml(tier)} · ${escapeHtml(attributes)}</span></li>`;
  }).join("");
  return `<span class="status-pill warning">Draft differs from parent</span><ul class="selection-draft-list">${rows}</ul>`;
}

function routeDurationLabel(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? `${Math.round(value / 60)} min`
    : "Unavailable";
}

function routeDistanceLabel(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? `${(value / 1609.344).toFixed(1)} mi`
    : "Unavailable";
}

function draftTargetLabel(operation) {
  const geography = activeGeography();
  const parentPlan = acceptedPlan(geography);
  if (["report_route_issue", "route_feedback"].includes(operation.type)) {
    const route = findRouteLeg(parentPlan, operation.target);
    if (!route) return "Selected itinerary route";
    const names = routeNamePair(route.properties, parentPlan);
    return `${names.origin} to ${names.destination}`;
  }
  const waypoint = confirmedMapDraftState().waypoints.find(
    (candidate) => candidate.waypoint_id === operation.target,
  );
  if (waypoint) return waypoint.name;
  const candidate = (state.workspace?.draft_capabilities?.candidate_choices || []).find(
    (choice) => choice.candidate_id === operation.target,
  );
  if (candidate) return candidate.label || candidate.name || "Registered candidate";
  return stopNameForId(operation.target, parentPlan);
}

function sourceFreshnessHtml(properties) {
  const source = properties?.source_type || properties?.source || properties?.provider || null;
  const freshness = properties?.source_freshness || properties?.freshness || properties?.checked_at || null;
  return `${escapeHtml(unavailable(source, humanLabel))} · ${escapeHtml(unavailable(freshness))}`;
}

function snapOperationIntent(intent, pin = state.mapInteraction.exploratoryPin) {
  if (pin?.targetWaypointId) return "relocate_custom_waypoint";
  if (intent === "possible_stop") return "add_custom_waypoint";
  if (intent === "route_waypoint") return "add_route_waypoint";
  return "explore_only";
}

function durationFromConfirmationForm() {
  const mode = $("#waypoint-duration-mode")?.value;
  const number = (selector) => {
    const field = $(selector);
    if (!field || field.disabled || field.value === "") return null;
    const value = Number(field.value);
    return Number.isInteger(value) && value >= 15 && value <= 480 ? value : Number.NaN;
  };
  const preferred = number("#waypoint-duration-preferred");
  const minimum = number("#waypoint-duration-minimum");
  const maximum = number("#waypoint-duration-maximum");
  if (mode === "exact" && Number.isFinite(preferred)) {
    return { mode, preferred_minutes: preferred, minimum_minutes: preferred, maximum_minutes: preferred };
  }
  if (mode === "preferred" && Number.isFinite(preferred)) {
    return { mode, preferred_minutes: preferred, minimum_minutes: null, maximum_minutes: null };
  }
  if (mode === "minimum" && Number.isFinite(minimum)) {
    return { mode, preferred_minutes: null, minimum_minutes: minimum, maximum_minutes: null };
  }
  if (mode === "maximum" && Number.isFinite(maximum)) {
    return { mode, preferred_minutes: null, minimum_minutes: null, maximum_minutes: maximum };
  }
  if (mode === "range" && Number.isFinite(minimum) && Number.isFinite(maximum)
      && minimum <= maximum) {
    return { mode, preferred_minutes: null, minimum_minutes: minimum, maximum_minutes: maximum };
  }
  return null;
}

export {
  formatDurationConstraint, stopDraftOperations, routeDraftOperations, operationDisplayName, draftStateHtml,
  routeDurationLabel, routeDistanceLabel, draftTargetLabel, sourceFreshnessHtml, snapOperationIntent,
  durationFromConfirmationForm,
};
