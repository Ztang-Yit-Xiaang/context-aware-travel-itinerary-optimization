import { state } from "./client-state.js?v=c91c912af36d6e83";
import { installDraftMutationSession, resetPoiDiscovery } from "./discovery-state.js?v=c91c912af36d6e83";
import { $, $$, escapeHtml, savePendingMutationInput, toast } from "./dom.js?v=c91c912af36d6e83";
import { selectedDraftWaypoint } from "./plan-view.js?v=c91c912af36d6e83";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=c91c912af36d6e83";

export function createRecoveryPanel({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, refreshStaleWorkspace,
}) {
  function restoreMutationControls() {
    $$("[data-pending-mutation-disabled]").forEach(control => {
      control.disabled = false;
      delete control.dataset.pendingMutationDisabled;
    });
  }

  function renderMutationRecovery() {
    let banner = $("#mutation-recovery-banner");
    if (!banner) {
      banner = document.createElement("section");
      banner.id = "mutation-recovery-banner";
      banner.className = "runtime-banner";
      banner.setAttribute("role", "status");
      $("#runtime-banner").after(banner);
      new ResizeObserver(updateMutationRecoveryLayout).observe(banner);
    }
    const recovery = state.mutationRecovery;
    const blocked = recovery.blocked || Boolean(state.workspaceConflict) || state.workspaceSyncPending;
    banner.hidden = !blocked;
    const checking = recovery.status === "checking";
    const progressOnly = recovery.blocked && checking && !recovery.unreadable;
    banner.className = progressOnly ? "runtime-banner is-checking" : "runtime-banner";
    $("#app-shell").classList.toggle("has-mutation-recovery", blocked && !progressOnly);
    updateMutationRecoveryLayout();
    if (!blocked) return;
    if (!recovery.blocked && (state.workspaceConflict || state.workspaceSyncPending)) {
      if (state.workspaceConflict) state.workspaceConflict.shown = true;
      const conflict = state.workspaceConflict || { refreshing: true, message:"The trip changed in another tab. Waiting for the current action to finish before loading the saved workspace." };
      banner.innerHTML = `<strong>${conflict.refreshing ? "Refreshing current workspace" : "Workspace changed"}</strong>
      <span>${escapeHtml(conflict.message)}</span>
      <button type="button" class="secondary" data-refresh-current-workspace ${conflict.refreshing ? "disabled" : ""}>Refresh current workspace</button>`;
      banner.querySelector("[data-refresh-current-workspace]").addEventListener("click", () => refreshStaleWorkspace());
    } else if (recovery.unreadable) {
      banner.innerHTML = `<strong>${checking ? "Refreshing protected workspace" : "Saved action unavailable"}</strong>
      <span>${escapeHtml(recovery.message)} Already saved changes will be kept. A protected refresh blocks unfinished edits based on the previous workspace version; their original outcome may remain unknown.</span>
      <button type="button" class="secondary" data-repair-pending-mutation ${checking ? "disabled" : ""}>Refresh protected workspace</button>`;
      banner.querySelector("[data-repair-pending-mutation]").addEventListener("click", () => recoverPendingMutation(false, false, true));
    } else {
      // While the app checks a just-sent action on its own, say so calmly; the
      // recovery buttons only matter once that check needs the traveler.
      banner.innerHTML = `<strong>${checking ? "Updating…" : "Action awaiting confirmation"}</strong>
      <span>${checking ? "This usually takes a few seconds. Please wait before making another edit." : `${escapeHtml(recovery.message || "Check the saved action before making another edit. Your message has not been sent.")} Cancellation leaves any already saved changes in place.`}</span>
      <button type="button" class="secondary" data-check-pending-mutation ${checking ? "disabled" : ""}>Check saved action</button>
      <button type="button" class="secondary" data-retry-pending-mutation ${checking ? "disabled" : ""}>Retry saved action</button>
      <button type="button" class="secondary" data-cancel-pending-mutation ${checking ? "disabled" : ""}>Cancel pending action</button>`;
      banner.querySelector("[data-check-pending-mutation]").addEventListener("click", () => recoverPendingMutation(false));
      banner.querySelector("[data-retry-pending-mutation]").addEventListener("click", () => recoverPendingMutation(true));
      banner.querySelector("[data-cancel-pending-mutation]").addEventListener("click", () => recoverPendingMutation(false, true));
    }
    updateMutationRecoveryLayout();
    $$(".flow button, #map-edit-dialog button, #typed-edit-surface button, .copilot-proposal-actions button, [data-accept-action], [data-skip-visit], #inline-undo, #inline-preview, #accept-repair, #copilot-submit[data-mode=send]")
      .filter(control => !control.disabled).forEach(control => {
        control.dataset.pendingMutationDisabled = "true";
        control.disabled = true;
      });
  }

  function updateMutationRecoveryLayout() {
    const banner = $("#mutation-recovery-banner");
    if (banner && !banner.hidden) {
      $("#app-shell").style.setProperty("--mutation-recovery-bottom", `${banner.getBoundingClientRect().bottom}px`);
    } else {
      $("#app-shell").style.removeProperty("--mutation-recovery-bottom");
    }
  }

  async function recoverPendingMutation(retry = false, cancel = false, repair = false) {
    try {
      const payload = await (repair ? mutationRecovery.repair() : cancel ? mutationRecovery.cancel() : retry ? mutationRecovery.retry() : mutationRecovery.check());
      installDraftMutationSession(payload.session, payload);
      syncPreviewRuntimeFromSession();
      state.tripPreviewPlanId = null;
      state.acknowledgedPreviewPlanId = null;
      resetPoiDiscovery({ keepReplacementTarget: false });
      if (state.mapInteraction.selectedWaypointId && !selectedDraftWaypoint()) {
        state.mapInteraction.selectionKind = null;
        state.mapInteraction.selectedWaypointId = null;
      }
      savePendingMutationInput();
      const impact = loadDraftImpactPreview({ render: false });
      renderAll();
      toast(payload.recovery_outcome === "refreshed"
        ? "Protected workspace refreshed. Saved changes were kept and unfinished edits from the previous workspace version are blocked. Review the current draft before continuing."
        : payload.recovery_outcome === "applied"
        ? (state.session.draft?.length && !state.session.proposal
          ? "Saved action confirmed. Your draft is staged; select Preview repair to evaluate it and update the map."
          : "Saved action confirmed. The current workspace has been refreshed.")
        : "That action was not applied. Saved draft changes were kept; review the refreshed workspace before continuing.");
      await impact;
      renderAll();
      await copilot.restore();
      return true;
    } catch (error) {
      toast(error.message, true);
      renderAll();
      return false;
    }
  }

  return { restoreMutationControls, renderMutationRecovery, recoverPendingMutation };
}
