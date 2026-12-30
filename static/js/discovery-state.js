import { state, workspaceStorage } from "./client-state.js?v=c91c912af36d6e83";
import { toast } from "./dom.js?v=c91c912af36d6e83";
import { acceptedPlan, findRouteLeg, selectedDraftWaypoint } from "./plan-view.js?v=c91c912af36d6e83";

const interestPreferencesKey = () => `itinerary-repair-copilot.interest.v1:${state.session.trip_id}`;
function saveInterestPreferences() {
  const {enabled, radiusKm, naturePreference, massLevel, searchArea} = state.interestRegions;
  try { workspaceStorage.setItem(interestPreferencesKey(), JSON.stringify({enabled, radiusKm, naturePreference, massLevel, searchArea})); }
  catch { toast("Interest settings could not be saved for reopening.", true); }
}

function resetPoiDiscovery({ keepReplacementTarget = true } = {}) {
  state.poiDiscovery.generation += 1;
  resetInterestRegions();
  state.poiDiscovery.status = "idle";
  state.poiDiscovery.response = null;
  state.poiDiscovery.selectedCandidateId = null;
  state.poiDiscovery.showLayer = true;
  state.poiDiscovery.error = null;
  if (!keepReplacementTarget) state.poiDiscovery.replacementTargetId = null;
}

function resetInterestRegions({hide = false} = {}) {
  state.interestRegions.controller?.abort();
  state.interestRegions.controller = null;
  state.interestRegions.generation += 1;
  if (hide) {
    state.interestRegions.enabled = false;
    state.interestRegions.summaryFrame = null;
    saveInterestPreferences();
  }
  state.interestRegions.status = "idle";
  state.interestRegions.response = null;
  state.interestRegions.selectedId = null;
  state.interestRegions.focusStopId = null;
  state.interestRegions.pendingPick = null;
  state.interestRegions.pendingAnswer = null;
  state.interestRegions.error = null;
}

function installDraftMutationSession(nextSession, payload = null) {
  const previous = state.session;
  const proposal = previous?.proposal;
  const withdrewPreview = (proposal?.state === "eligible" || proposal?.edit_review)
    && typeof proposal.child_plan_id === "string" && proposal.child_plan_id.trim()
    && proposal.geography_plan?.plan_id === proposal.child_plan_id
    && proposal.geography_plan?.content_hash === proposal.child_plan_content_hash
    && nextSession.proposal === null
    && nextSession.session_id === previous.session_id
    && nextSession.accepted_plan_id === previous.accepted_plan_id;
  if (payload?.workspace) state.workspace = payload.workspace;
  if (payload?.registry) state.registry = payload.registry;
  state.session = nextSession;
  const changedPlan = previous?.session_id === nextSession.session_id
    && previous?.accepted_plan_id !== nextSession.accepted_plan_id && !nextSession.proposal;
  if (!withdrewPreview && !changedPlan) return;
  if (changedPlan && state.interestRegions?.enabled) resetInterestRegions();
  // After a save, rollback or discarded preview, the inspector and the editor
  // must use the same stop on the newly accepted plan, even when its ID repeats.
  const interaction = state.mapInteraction;
  if (!changedPlan && interaction.selectionKind === "custom_waypoint" && selectedDraftWaypoint()) return;
  const accepted = acceptedPlan(state.workspace.geography);
  const stop = accepted?.stops?.features?.find(
    feature => feature.properties?.stop_id === nextSession.selected_stop_id,
  );
  const leg = nextSession.selected_segment_id && findRouteLeg(accepted, nextSession.selected_segment_id);
  interaction.selectedStopPlanId = stop ? accepted.plan_id : null;
  interaction.selectedRouteLeg = leg ? { ...leg.properties } : null;
  interaction.selectionKind = stop ? "stop" : leg ? "route_leg" : null;
}

export {
  interestPreferencesKey, saveInterestPreferences, resetPoiDiscovery, resetInterestRegions,
  installDraftMutationSession,
};
