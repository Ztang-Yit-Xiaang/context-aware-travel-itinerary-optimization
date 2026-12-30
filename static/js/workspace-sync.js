import { api } from "./client-api.js?v=1b203e5c532b477f";
import { state } from "./client-state.js?v=1b203e5c532b477f";
import { installDraftMutationSession, resetPoiDiscovery } from "./discovery-state.js?v=1b203e5c532b477f";
import { $, toast } from "./dom.js?v=1b203e5c532b477f";
import { normalizeDraftImpactPreview } from "./draft-rules.js?v=1b203e5c532b477f";
import { selectedDraftWaypoint } from "./plan-view.js?v=1b203e5c532b477f";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=1b203e5c532b477f";

export function createWorkspaceSync({ copilot, renderAll }) {
  let workspaceRefreshQueued = false;
  let workspaceRefreshTimer = null;
  let workspaceNoticeEpoch = 0;

  function flushQueuedWorkspaceRefresh() {
    if (!workspaceRefreshQueued || workspaceRefreshTimer !== null) return;
    workspaceRefreshTimer = setTimeout(async () => {
      workspaceRefreshTimer = null;
      if (!state.session || state.mutationRecovery.blocked || state.workspaceConflict
          || state.undoPending || state.pendingSelection || copilot.isBusy()
          || state.previewRuntime.status === "PREVIEW_RUNNING") return;
      workspaceRefreshQueued = false;
      await refreshStaleWorkspace(null, true);
    }, 0);
  }

  function requestWorkspaceRefresh() {
    workspaceRefreshQueued = true;
    flushQueuedWorkspaceRefresh();
  }

  function bindWorkspaceSynchronization() {
    const receive = ({ data }) => {
      if (!data || typeof data !== "object" || Array.isArray(data)
          || Object.keys(data).sort().join("|") !== "conversation_id|revision|schema_version|session_id"
          || data.schema_version !== "product-workspace-invalidation-v1"
          || data.session_id !== state.session?.session_id
          || !Number.isSafeInteger(data.revision) || data.revision < state.session.revision
          || !(data.conversation_id === null || typeof data.conversation_id === "string")) return;
      if (data.revision > state.session.revision || data.conversation_id !== state.session.conversation_id) {
        workspaceNoticeEpoch += 1;
        state.workspaceSyncPending = true;
        renderAll();
        requestWorkspaceRefresh();
      }
    };
    try {
      if (typeof BroadcastChannel === "function") {
        state.workspaceChannel = new BroadcastChannel("itinerary-repair-copilot.workspace.v1");
        state.workspaceChannel.addEventListener("message", receive);
      }
    } catch { state.workspaceChannel = null; }
    window.addEventListener("focus", requestWorkspaceRefresh);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") requestWorkspaceRefresh();
    });
  }

  async function refreshStaleWorkspace(error = null, automatic = false) {
    if (error && (error.status !== 409 || error.code !== "stale_session_revision")) return false;
    if (state.mutationRecovery.blocked || !state.session) return false;
    if (state.workspaceConflict?.refreshing) return true;
    automatic ||= state.workspaceConflict?.automatic === true;
    const noticeEpoch = workspaceNoticeEpoch;
    const origin = { ...state.session };
    const invalidatePreview = () => {
      state.previewRuntime = { epoch: state.previewRuntime.epoch + 1, status: "PREVIEW_FAILED", requestId: null, message: "The saved workspace needs to be checked before this preview can be used." };
      state.tripPreviewPlanId = null;
      state.acknowledgedPreviewPlanId = null;
    };
    state.workspaceConflict = { refreshing: true, automatic, message: automatic
      ? "Checking the saved workspace for changes. Your message draft will be kept."
      : "The trip changed in another action. Reading the saved workspace; your rejected action will not be retried automatically." };
    if (!automatic) { state.workspaceSyncPending = true; invalidatePreview(); }
    if (!automatic || state.workspaceSyncPending) {
      renderAll();
      copilot.previewStateChanged();
    }
    const controller = new AbortController();
    let deadline;
    let settleCheck;
    let unchanged = false;
    const check = new Promise(resolve => { settleCheck = resolve; });
    state.workspaceCheck = check;
    try {
      const expired = new Promise((_resolve, reject) => {
        deadline = setTimeout(() => {
          reject(new Error("The saved workspace did not respond in time."));
          controller.abort();
        }, 20000);
      });
      const payload = await Promise.race([api(`/api/sessions/${encodeURIComponent(origin.session_id)}`, { signal: controller.signal }), expired]);
      clearTimeout(deadline);
      const owns = session => session && ["session_id", "trip_id", "run_id"].every(key => session[key] === origin[key]);
      if (!owns(state.session) || !owns(payload?.session)
          || !Number.isSafeInteger(payload.session.revision) || payload.session.revision < state.session.revision
          || !payload.workspace || !payload.registry) throw new Error("The refreshed workspace did not match the current trip.");
      if (workspaceNoticeEpoch !== noticeEpoch) {
        state.workspaceConflict = null;
        renderAll();
        return true;
      }
      if (automatic && !state.workspaceSyncPending && ["revision", "accepted_plan_id", "conversation_id"].every(key => payload.session[key] === state.session[key])) {
        // A render during the check may have shown its banner and disabled the
        // controls; only then redraw, so a quiet check never rebuilds the map.
        const shown = state.workspaceConflict?.shown === true;
        state.workspaceConflict = null;
        state.workspaceSyncPending = false;
        if (shown) {
          renderAll();
          copilot.previewStateChanged();
        }
        unchanged = true;
        return true;
      }
      if (automatic) invalidatePreview();
      installDraftMutationSession(payload.session, payload);
      syncPreviewRuntimeFromSession();
      resetPoiDiscovery({ keepReplacementTarget: false });
      if (state.mapInteraction.selectedWaypointId && !selectedDraftWaypoint()) {
        state.mapInteraction.selectionKind = null;
        state.mapInteraction.selectedWaypointId = null;
      }
      state.workspaceConflict = null;
      state.workspaceSyncPending = false;
      const impact = loadDraftImpactPreview({ render: false });
      renderAll();
      toast(automatic ? "Workspace updated from another action. Review the current draft before continuing."
        : "Workspace refreshed. The rejected action was not applied. Review the current draft before trying again.");
      await impact;
      renderAll();
      await copilot.restore();
    } catch (refreshError) {
      if (state.session?.session_id === origin.session_id) {
        invalidatePreview();
        state.workspaceSyncPending = true;
        state.workspaceConflict = { refreshing: false, automatic, message: "The current workspace could not be loaded. Check the connection and refresh before making another change." };
        renderAll();
        toast(state.workspaceConflict.message, true);
      }
    } finally {
      clearTimeout(deadline);
      if (state.workspaceCheck === check) state.workspaceCheck = null;
      settleCheck(unchanged);
    }
    return true;
  }

  function draftImpactRequestIsCurrent(request) {
    return Boolean(request && state.typedImpact.request === request
      && Object.entries(request).every(([key, value]) => state.session?.[key] === value));
  }

  async function loadDraftImpactPreview({ render = true, included = null } = {}) {
    if (!state.session?.session_id) return null;
    const request = Object.fromEntries(
      ["session_id", "trip_id", "run_id", "revision", "accepted_plan_id"].map(key => [key, state.session[key]]),
    );
    state.typedImpact.request = request;
    state.typedImpact.status = "loading";
    state.typedImpact.response = null;
    state.typedImpact.error = null;
    const checked = included && normalizeDraftImpactPreview(included);
    if (checked) {
      state.typedImpact.status = "ready";
      state.typedImpact.response = checked;
      // A synchronous receipt is painted by its caller. On a missing or
      // invalid receipt the asynchronous read below still owns its repaint.
      return checked;
    }
    const controller = new AbortController();
    let deadline;
    try {
      const expired = new Promise((_resolve, reject) => {
        deadline = setTimeout(() => {
          reject(new Error("Draft impact check timed out. Your saved draft is unchanged. Retry the check when the server responds."));
          controller.abort();
        }, 20000);
      });
      const payload = await Promise.race([api(`/api/sessions/${state.session.session_id}/draft/impact-preview`, {
        method: "POST", signal: controller.signal,
        body: { expected_revision: state.session.revision },
      }), expired]);
      if (!draftImpactRequestIsCurrent(request)) return null;
      const normalized = normalizeDraftImpactPreview(payload);
      if (!normalized) throw new Error("invalid_draft_impact_preview");
      state.typedImpact.status = "ready";
      state.typedImpact.response = normalized;
      // The impact belongs to the draft editor. A successful read changes
      // nothing in a checked trip review and must not replace a pressed button.
      const reviewingTrip = ["/app/itinerary", "/app/map"].includes(state.route)
        && state.mapInteraction.mode !== "edit" && state.session.draft[0]?.type === "replan_trip"
        && state.session.proposal?.state === "eligible" && state.session.proposal.acceptance_eligible
        && normalized.summary.can_run_evaluated_preview && $("#inline-accept");
      if (render && !reviewingTrip) renderAll({ statusOnly: true });
      return normalized;
    } catch (error) {
      if (!draftImpactRequestIsCurrent(request)) return null;
      state.typedImpact.status = "failed";
      state.typedImpact.response = null;
      state.typedImpact.error = error.message;
      if (render) renderAll({ statusOnly: true });
      return null;
    } finally {
      clearTimeout(deadline);
    }
  }

  return {
    flushQueuedWorkspaceRefresh, bindWorkspaceSynchronization, refreshStaleWorkspace,
    draftImpactRequestIsCurrent, loadDraftImpactPreview,
  };
}
