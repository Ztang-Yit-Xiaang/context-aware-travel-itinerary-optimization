import { state } from "./client-state.js?v=b5d8b9a5f746183e";
import { $ } from "./dom.js?v=b5d8b9a5f746183e";
import { exactKeys } from "./draft-rules.js?v=b5d8b9a5f746183e";
import { mapVisitImpact } from "./map-summary.js?v=b5d8b9a5f746183e";
import { acceptedPlan, planPresentationEvidence, planRouteMinutes, proposalCertificate, stopNameForId } from "./plan-view.js?v=b5d8b9a5f746183e";
import { localEditMatchesTrip } from "./preview-validation.js?v=b5d8b9a5f746183e";
import { openingHoursNote } from "./trip-story.js?v=b5d8b9a5f746183e";
import { dayDriving, durationLabel } from "./trip-summary.js?v=b5d8b9a5f746183e";

function normalizeAcceptanceAction(value, expectedDecisionType) {
  const pointerKeys = [
    "schema_version", "trip_id", "run_id", "original_plan_id", "original_plan_content_hash",
    "accepted_plan_id", "accepted_plan_content_hash", "decision_id", "revision", "updated_at", "content_hash",
  ];
  const decisionKeys = [
    "schema_version", "decision_id", "idempotency_key", "decision_type", "trip_id", "run_id",
    "session_id", "session_revision_before", "session_revision_after", "pointer_revision_before",
    "pointer_revision_after", "previous_plan_id", "previous_plan_content_hash", "selected_plan_id",
    "selected_plan_content_hash", "proposal_id", "draft_content_hash", "diff_id", "diff_content_hash",
    "certificate_id", "certificate_content_hash", "snapshot_content_hash", "created_at",
    "request_fingerprint", "content_hash",
  ];
  const sessionKeys = [
    "schema_version", "session_id", "trip_id", "run_id", "revision", "accepted_plan_id",
    "selected_day", "selected_stop_id", "selected_segment_id", "selected_candidate_id",
    "selected_alternative_id", "draft", "proposal", "permission_decisions", "conversation_id",
  ];
  if (!exactKeys(value, ["schema_version", "result", "session", "workspace"])
      || value.schema_version !== "acceptance-action-v1"
      || !value.workspace || typeof value.workspace !== "object"
      || value.workspace.accepted_plan_pointer?.accepted_plan_id !== value.session?.accepted_plan_id
      || !exactKeys(value.result, ["schema_version", "decision", "pointer", "recovery_performed"])
      || value.result.schema_version !== "acceptance-result-v1"
      || typeof value.result.recovery_performed !== "boolean"
      || !exactKeys(value.result.pointer, pointerKeys)
      || !exactKeys(value.result.decision, decisionKeys)
      || !exactKeys(value.session, sessionKeys)) return null;
  const { decision, pointer } = value.result;
  if (pointer.schema_version !== "workspace-pointer-v1"
      || decision.schema_version !== "acceptance-decision-v1"
      || decision.decision_type !== expectedDecisionType
      || !/^decision_[0-9a-f]{32}$/.test(decision.decision_id)
      || pointer.decision_id !== decision.decision_id
      || decision.session_id !== value.session.session_id
      || decision.trip_id !== value.session.trip_id
      || decision.run_id !== value.session.run_id
      || decision.session_revision_after !== decision.session_revision_before + 1
      || decision.pointer_revision_after !== decision.pointer_revision_before + 1
      || pointer.revision !== decision.pointer_revision_after
      || pointer.accepted_plan_id !== decision.selected_plan_id
      || pointer.accepted_plan_content_hash !== decision.selected_plan_content_hash
      || value.session.revision !== decision.session_revision_after
      || value.session.accepted_plan_id !== pointer.accepted_plan_id
      || !Array.isArray(value.session.draft) || value.session.draft.length !== 0
      || value.session.proposal !== null
      || !Array.isArray(value.session.permission_decisions)
      || value.session.permission_decisions.length !== 0
      || !/^[0-9a-f]{64}$/.test(pointer.content_hash)
      || !/^[0-9a-f]{64}$/.test(decision.content_hash)
      || !/^[0-9a-f]{64}$/.test(decision.request_fingerprint)) return null;
  return value;
}

function previewCanBeAccepted() {
  if (state.planningVisit || state.decisionProgress || state.previewRuntime.layoutPending) return false;
  const proposal = state.session?.proposal;
  if (state.visitEdit && state.visitEdit.operation === state.session?.draft?.[0]?.operation_id) return false;
  return !state.pendingSelection && !state.workspaceSyncPending && !state.workspaceConflict
    && ((proposal?.state === "eligible" && proposal.acceptance_eligible === true)
      || Boolean(proposal?.edit_review && localEditMatchesTrip(proposal)))
    && state.previewRuntime.status === "PREVIEW_RENDERED"
    && state.acknowledgedPreviewPlanId === proposal.child_plan_id;
}

// Copilot restores the conversation before opening the full-width map. A
// narrow map can finish first. Let ResizeObserver invalidate that layout
// before checking readiness again, without manufacturing an acknowledgement.
function holdPreviewLayout() {
  const preview = state.previewRuntime;
  preview.layoutPending = true;
  updateAcceptanceControl();
  return () => requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.previewRuntime !== preview) return;
    delete preview.layoutPending;
    updateAcceptanceControl();
  }));
}

// The draft bar says the change is on the map only after the map confirmed
// that it drew this exact preview, the same check that enables Accept.
function previewClaimText() {
  if (state.decisionProgress) return state.decisionProgress;
  const proposal = state.session?.proposal;
  const status = state.previewRuntime.status;
  if (status === "PREVIEW_RENDERED" && state.acknowledgedPreviewPlanId === proposal?.child_plan_id) {
    if (state.previewRuntime.layoutPending) return "Preparing the map for review…";
    if (proposal?.edit_review) return previewCaution(proposal);
    if (proposal?.runtime_execution?.planning_bundle?.parameters?.end_city) return "Your trip is on the map. Review the stops and stays before saving.";
    if (proposal?.runtime_execution?.planning_bundle?.parameters?.map_visits?.length) {
      return "Route shown on the map. Check which stops and overnight stays changed before saving.";
    }
    const drive = proposal?.acceptance_eligible && proposal.geography_plan && state.workspace?.geography
      ? previewRouteSummary(proposal) : "";
    return proposal?.acceptance_eligible === true
      ? proposal?.plan_diff?.added_stops?.some(change => change.stop_id?.startsWith("waypoint_"))
        ? mapVisitComparison(proposal)
        : [drive, `The route is shown on the map. ${previewCaution(proposal) || "Save to update your trip."}`].filter(Boolean).join(" ")
      : "The route is shown on the map.";
  }
  if (["MAP_RENDER_FAILED", "MAP_IDENTITY_FAILED"].includes(status)) {
    return "The route is ready, but the map could not show it. Review it in the text route description.";
  }
  if (status === "PREVIEW_FAILED") {
    return `The preview is not ready. ${state.previewRuntime.message || "Run the preview again."}`;
  }
  return "Route calculated. Drawing it on the map…";
}

function previewRouteSummary(proposal) {
  const parent = acceptedPlan(state.workspace.geography);
  const child = proposal.geography_plan;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  if (!parent?.content_hash || parent.content_hash !== proposal.parent_plan_content_hash
      || parent.plan_id !== proposal.parent_plan_id || !child?.content_hash
      || child.plan_id !== proposal.child_plan_id || child.content_hash !== proposal.child_plan_content_hash
      || !diff?.diff_id || diff.diff_id !== proposal.diff_id
      || diff.parent_plan_id !== parent.plan_id || diff.child_plan_id !== child.plan_id) return "";
  const impact = mapVisitImpact(proposal, child, parent);
  const sameNights = diff.lodging_changes?.length === 0 && dayDriving(parent).size === dayDriving(child).size
    && Number.isFinite(planRouteMinutes(parent)) && Number.isFinite(planRouteMinutes(child));
  return [impact.driving, impact.lodging || (sameNights ? "Same overnight stays." : "Check overnight stays.")]
    .join(" ");
}

function previewCaution(proposal) {
  const proof = proposal?.certificate_id ? proposalCertificate(proposal) : null;
  const hours = proof && openingHoursNote(proposal.geography_plan, proof);
  const note = other => [other, hours].filter(Boolean).join(" ");
  if (proposal?.edit_review) {
    const stops = proposal.edit_review.alerts.map(({day, stop_id}) =>
      `Day ${day} · ${stopNameForId(stop_id, proposal.geography_plan)}`);
    return note(`Weather alert remains on ${stops.join(", ")}. Saving these changes leaves that visit unchanged.`);
  }
  const start = proposal?.runtime_execution?.planning_bundle?.parameters?.departure_date;
  if (start) return note("Departure " + start + ". See the forecast for your travel dates. Review route warnings in Trip checks.");
  const facts = proposal?.repair?.plan_assessment && proposal.geography_plan
    ? planPresentationEvidence(proposal.geography_plan) : null;
  const weather = facts?.assessment?.weather;
  const warnings = facts?.certificate?.evaluation_status === "PASSED_WITH_WARNINGS"
    || proposal?.evaluation_status === "PASSED_WITH_WARNINGS";
  if (weather && weather.known_stop_count < weather.stop_count) {
    return note(`Saved weather covers ${weather.known_stop_count} of ${weather.stop_count} stops. Check the remaining stops before travel.`);
  }
  if (facts?.assessmentUnavailable) return note("The full assessment is unavailable. Review the route details before saving.");
  const otherWarnings = warnings && (!hours || proof.warnings.some(w => w?.code !== "opening_window_evidence_missing"));
  return note(otherWarnings ? "Passed with warnings. Review the evaluation details before saving." : "");
}

function drivingAccessNote(legs) {
  const stops = new Set(legs.filter(leg => leg.properties.geometry_source === "runtime_ors_geojson")
    .flatMap(({properties}) => [properties.origin_id, properties.destination_id]));
  return [
    stops.has("stearns_wharf") && "Stearns Wharf uses Garden Street parking. Allow extra time to walk to the pier.",
    stops.has("griffith_observatory") && "Griffith Observatory uses parking near the Greek Theatre. Allow time to walk or take DASH.",
    stops.has("los_angeles_international_airport") && "Allow extra time for the terminal shuttle at LAX Economy Parking.",
  ].filter(Boolean).join(" ");
}

function mapVisitComparison(proposal) {
  const before = dayDriving(acceptedPlan(state.workspace.geography));
  const after = dayDriving(proposal.geography_plan);
  const changes = [...(proposal.plan_diff?.added_stops || []), ...(proposal.plan_diff?.deleted_stops || [])];
  const days = [...new Set(changes.map(row => row.day).filter(Number.isInteger))].sort((a, b) => a - b);
  const drive = days.map(day =>
    `Day ${day} driving ${durationLabel(before.get(day))} → ${durationLabel(after.get(day))}`);
  const nights = proposal.plan_diff?.lodging_changes;
  const lodging = nights?.length === 0 ? "Same overnight stays" : "Review overnight stays";
  const added = new Set((proposal.plan_diff?.added_stops || []).map(row => row.stop_id));
  const visits = (proposal.geography_plan.stops?.features || []).map(f => f.properties)
    .filter(stop => added.has(stop.stop_id) && Number.isFinite(stop.visit_duration_minutes))
    .map(stop => `${stop.name} · ${durationLabel(stop.visit_duration_minutes)} visit`);
  const legs = (proposal.geography_plan.validated_legs?.features || []).filter(f => days.includes(f.properties.day));
  const access = drivingAccessNote(legs);
  return [...visits, ...drive, lodging, access, previewCaution(proposal) || "New stops have no saved forecast."].filter(Boolean).join("\n");
}

// The draft-bar Accept follows the same readiness as the panel's Accept: it
// is enabled only while the map shows this exact eligible preview.
function syncInlineAccept() {
  const inlineAccept = $("#inline-accept");
  if (!inlineAccept) return;
  inlineAccept.disabled = !previewCanBeAccepted();
  inlineAccept.textContent = state.decisionProgress || "Review & save…";
  const discard = $("#inline-undo");
  if (discard && !state.mutationRecovery?.blocked) discard.disabled = Boolean(state.decisionProgress || state.undoPending);
  inlineAccept.title = state.decisionProgress || (!inlineAccept.disabled ? "" : state.visitEdit && state.visitEdit.operation === state.session?.draft?.[0]?.operation_id
    ? "Update the preview or reset your visit times first." : "Waiting for the map to show this change");
}

function updateAcceptanceControl() {
  state.confirmRender?.();
  const control = $("#accept-repair");
  if (control) control.disabled = !previewCanBeAccepted();
  const claim = $("[data-preview-claim]");
  if (claim) claim.textContent = previewClaimText();
  // The Trip changes panel repeats the same claim, so it follows the same map readiness.
  const panelClaim = $("[data-panel-preview-claim]");
  if (panelClaim) panelClaim.textContent = previewClaimText();
  syncInlineAccept();
}

// The plan in force before the current accepted decision. Undoing goes back to
// it: the original plan through keep_original, a later plan through a rollback
// to the decision that selected it. Returns null when there is nothing to undo.
function undoAcceptanceTarget(history) {
  const pointer = history?.pointer;
  const decisions = Array.isArray(history?.decisions) ? history.decisions : [];
  if (!pointer?.decision_id || pointer.accepted_plan_id === pointer.original_plan_id) return null;
  // Each rollback records its source decision in proposal_id. Walk back to that
  // edit before looking for its parent, or a second undo just redoes the first.
  let source = pointer.decision_id;
  for (let i = decisions.length - 1; i >= 0; i--) {
    const current = decisions[i];
    if (current.decision_id !== source) continue;
    if (current.selected_plan_id !== pointer.accepted_plan_id) return null;
    if (current.decision_type === "rollback_to_eligible_plan") {
      source = current.proposal_id;
      continue;
    }
    if (!current.previous_plan_id) return null;
    if (current.previous_plan_id === pointer.original_plan_id) return { decisionType: "keep_original", targetDecisionId: null };
    const target = decisions.slice(0, i).findLast((row) => row.selected_plan_id === current.previous_plan_id);
    return target ? { decisionType: "rollback_to_eligible_plan", targetDecisionId: target.decision_id } : null;
  }
  return null;
}

// True while the accepted trip came from a decision and is not the original
// plan. (The workspace pointer does not carry original_plan_id; the map does.)
function acceptedChangeCanBeUndone() {
  const pointer = state.workspace.accepted_plan_pointer;
  const original = state.workspace.geography?.plans?.find((plan) => plan.role === "original");
  return Boolean(pointer?.decision_id && original?.plan_id && pointer.accepted_plan_id !== original.plan_id);
}

export {
  normalizeAcceptanceAction, previewCanBeAccepted, holdPreviewLayout, previewClaimText, previewRouteSummary,
  previewCaution, drivingAccessNote, mapVisitComparison, syncInlineAccept, updateAcceptanceControl,
  undoAcceptanceTarget, acceptedChangeCanBeUndone,
};
