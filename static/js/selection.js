import { updateAcceptanceControl } from "./acceptance.js?v=171b02e35eaa9d95";
import { api } from "./client-api.js?v=171b02e35eaa9d95";
import { state } from "./client-state.js?v=171b02e35eaa9d95";
import { toast } from "./dom.js?v=171b02e35eaa9d95";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=171b02e35eaa9d95";

export function createSelection({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, refreshStaleWorkspace,
  scheduleInterestRefresh,
}) {
  async function updateSelection(patch) {
    if (state.workspaceConflict || state.workspaceSyncPending) return false;
    // Compare against the committed choice here, after earlier taps settle.
    // Re-selecting the same route must not reset the maps or close details.
    if (state.route === "/app/compare" && patch.selected_alternative_id
        && patch.selected_alternative_id === state.session.selected_alternative_id
        && Object.keys(patch).length === 1) return true;
    const origin = { ...state.session };
    const ownsSession = (session) => session
      && ["session_id", "trip_id", "run_id"].every((field) => session[field] === origin[field])
      && Number.isSafeInteger(session.revision) && session.revision >= 0;
    let saved = false;
    try {
      const stopExplicit = Object.hasOwn(patch, "selected_stop_id");
      const candidateExplicit = Object.hasOwn(patch, "selected_candidate_id");
      const selectedStopId = stopExplicit ? patch.selected_stop_id : state.session.selected_stop_id;
      let selectedCandidateId = candidateExplicit
        ? patch.selected_candidate_id
        : state.session.selected_candidate_id;
      if (stopExplicit && !candidateExplicit && selectedCandidateId) {
        const selectedCandidate = (state.workspace.draft_capabilities?.candidate_choices || [])
          .find((candidate) => candidate.candidate_id === selectedCandidateId);
        if (
          selectedCandidate?.replaces_stop_id
          && selectedCandidate.replaces_stop_id !== selectedStopId
        ) selectedCandidateId = null;
      }

      let payload = await mutationRecovery.submit("selection", {
          expected_revision: state.session.revision,
          selected_day: Object.hasOwn(patch, "selected_day") ? patch.selected_day : state.session.selected_day,
          selected_stop_id: selectedStopId,
          selected_segment_id: Object.hasOwn(patch, "selected_segment_id") ? patch.selected_segment_id : state.session.selected_segment_id,
          selected_candidate_id: selectedCandidateId,
          selected_alternative_id: Object.hasOwn(patch, "selected_alternative_id") ? patch.selected_alternative_id : state.session.selected_alternative_id,
          ...(patch.choice_operation_id ? { choice_operation_id: patch.choice_operation_id } : {}),
      });
      if (!ownsSession(payload?.session)) throw new Error("The selection response did not match its workspace.");
      saved = true;
      if (!ownsSession(state.session)) throw new Error("The visible workspace changed while saving selection.");
      if (state.session.conversation_id !== origin.conversation_id
          || payload.session.revision < state.session.revision) {
        // Conversation deletion/rebinding does not advance itinerary revision.
        // Read the committed selection and current conversation together; never
        // merge a stale response's trip fields with guessed conversation metadata.
        let reconciled = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const beforeRead = { ...state.session };
          payload = await api(`/api/sessions/${encodeURIComponent(origin.session_id)}`);
          if (!ownsSession(state.session) || !ownsSession(payload?.session)) {
            throw new Error("The selection refresh did not match its workspace.");
          }
          if (state.session.revision !== beforeRead.revision
              || state.session.conversation_id !== beforeRead.conversation_id
              || payload.session.revision < state.session.revision) continue;
          reconciled = true;
          break;
        }
        if (!reconciled) throw new Error("The workspace kept changing. Refresh to read the saved selection.");
        if (payload.workspace) state.workspace = payload.workspace;
        if (payload.registry) state.registry = payload.registry;
      }
      if (payload.workspace) state.workspace = payload.workspace;
      if (payload.registry) state.registry = payload.registry;
      state.session = payload.session;
      // Return the map and trip checks to the same route in one render. A
      // failed selection must leave the viewed option in place.
      if (Object.hasOwn(patch, "selected_alternative_id")
          && state.tripPreviewPlanId !== state.session.selected_alternative_id) {
        state.tripPreviewPlanId = null;
      }
      syncPreviewRuntimeFromSession();
      renderAll();
      if (patch.choice_operation_id) void copilot.refreshChoices();
      await loadDraftImpactPreview();
      return true;
    } catch (error) {
      if (!saved && error.status === 409 && error.code === "stale_session_revision" && await refreshStaleWorkspace(error)) return false;
      toast(saved ? `Selection was saved, but its current workspace could not be refreshed. ${error.message}` : error.message, true);
      return false;
    }
  }

  function selectContext(patch) {
    const sessionId = state.session?.session_id;
    // Keep taps made during a focus read only if it confirms the same workspace.
    // Every tap in the queue must observe that result, even after the read ends.
    const check = state.workspaceCheck;
    const previous = state.pendingSelection || Promise.resolve();
    // Resolve defaults and the revision only after earlier selection writes finish.
    const request = previous.catch(() => false).then(async () => {
      if (check && !(await check)) return false;
      return state.session?.session_id === sessionId ? updateSelection({ ...patch }) : false;
    });
    state.pendingSelection = request;
    updateAcceptanceControl();
    return request.finally(() => {
      if (state.pendingSelection === request) state.pendingSelection = null;
      updateAcceptanceControl();
      scheduleInterestRefresh();
    });
  }

  return { selectContext };
}
