import {
  acceptedChangeCanBeUndone, mapVisitComparison, normalizeAcceptanceAction, previewCanBeAccepted,
  previewCaution, previewRouteSummary, undoAcceptanceTarget, updateAcceptanceControl,
} from "./acceptance.js?v=dec4427cc78a1e01";
import { api, quietWorkspaceCheck } from "./client-api.js?v=dec4427cc78a1e01";
import { state } from "./client-state.js?v=dec4427cc78a1e01";
import { installDraftMutationSession } from "./discovery-state.js?v=dec4427cc78a1e01";
import { $, toast } from "./dom.js?v=dec4427cc78a1e01";
import { mapVisitImpact, personalDays, plannedVisits } from "./map-summary.js?v=dec4427cc78a1e01";
import { acceptedPlan } from "./plan-view.js?v=dec4427cc78a1e01";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=dec4427cc78a1e01";
import { durationLabel } from "./trip-summary.js?v=dec4427cc78a1e01";

export function createSaveTrip({
  copilot, forecast, renderAll, refreshStaleWorkspace, undoDraft, undoDraftOperations,
}) {
  async function submitAcceptance(decisionType, { targetDecisionId = null, undo = false } = {}) {
    // "undo" marks a keep_original or rollback that the user asked for as an undo
    // of their last accepted change; it only changes the wording of the dialog.
    if (state.pendingSelection && !(await state.pendingSelection)) { toast("Selection could not be updated. No acceptance was sent.", true); return false; }
    const acceptRepair = decisionType === "accept_repair";
    const rollback = decisionType === "rollback_to_eligible_plan";
    if (rollback && !/^decision_[0-9a-f]{32}$/.test(String(targetDecisionId))) return false;
    if (acceptRepair && !previewCanBeAccepted()) {
      toast("Wait for the eligible preview to finish rendering before accepting it.", true);
      return;
    }
    const dialog = $("#acceptance-dialog");
    if (dialog.open || dialog.dataset.submitting) return;
    const sessionId = state.session.session_id;
    const revision = state.session.revision;
    const parentPlanId = state.session.accepted_plan_id;
    const conversationId = state.session.conversation_id;
    const childPlanId = state.session.proposal?.child_plan_id;
    const childContentHash = state.session.proposal?.child_plan_content_hash;
    const previewEpoch = state.previewRuntime.epoch;
    const editReview = acceptRepair && state.session.proposal?.edit_review;
    const sameDecision = () => state.session?.session_id === sessionId && state.session.revision === revision
      && state.session.accepted_plan_id === parentPlanId && state.session.conversation_id === conversationId
      && (!acceptRepair || (state.previewRuntime.epoch === previewEpoch
        && state.session.proposal?.child_plan_id === childPlanId
        && state.session.proposal?.child_plan_content_hash === childContentHash
        && state.session.proposal?.edit_review?.content_hash === editReview?.content_hash));
    const bundle = acceptRepair && state.session.proposal?.runtime_execution?.planning_bundle;
    const mapTrip = bundle?.parameters?.map_visits?.length || bundle?.parameters?.end_city;
    const description = $("#acceptance-summary");
    if (description) {
      description.textContent = acceptRepair ? state.session.proposal?.repair?.result || "" : "";
      const addedPin = acceptRepair && state.session.draft.some(row =>
        row.type === "add_custom_waypoint" || row.type === "add_route_waypoint");
      if (addedPin) description.textContent += "\n" + mapVisitComparison(state.session.proposal);
      if (acceptRepair && !addedPin && !mapTrip && state.session.proposal?.geography_plan) {
        const impact = previewRouteSummary(state.session.proposal);
        if (impact) description.textContent += "\n" + impact;
      }
      if (acceptRepair && !mapTrip && state.session.proposal?.repair?.plan_assessment?.day_budget) {
        const timing = forecast.timingForPreview();
        if (timing) description.textContent += "\n" + timing;
      }
      if (mapTrip) {
        const proposal = state.session.proposal;
        const impact = mapVisitImpact(proposal, proposal.geography_plan, acceptedPlan(state.workspace.geography));
        const days = bundle.parameters.end_city
          ? personalDays(bundle).map(({visits, end}, i) => ({day: i + 1, visits, end}))
          : plannedVisits(proposal).map(stop => ({
            day: stop.day, visits: `${stop.attraction_name} · ${durationLabel(stop.visit_duration_minutes)}`,
          }));
        const kept = forecast.timingForPreview() || (bundle.parameters.overnight_ids?.length
          ? "This option keeps the overnight stops from your planning request." : "");
        description.replaceChildren();
        for (const { day, visits, end } of days) {
          const row = document.createElement("div");
          row.className = "review-day";
          const title = document.createElement("strong");
          title.textContent = `Day ${day} · ${visits}`;
          row.append(title);
          if (end) row.append(end);
          description.append(row);
        }
        const changes = document.createElement("div");
        changes.className = "review-impact";
        changes.textContent = [kept, impact.driving, impact.longest, impact.limited, impact.removed,
          impact.lodging, ...impact.changedNights, impact.kept].filter(Boolean).join("\n");
        description.append(changes);
      }
      const caution = $("#acceptance-caution");
      caution.textContent = acceptRepair && (!addedPin || editReview) ? previewCaution(state.session.proposal) : "";
      caution.hidden = !caution.textContent;
      description.hidden = !description.textContent;
    }
    $("#acceptance-message").textContent = editReview ? "Save just these changes?" : mapTrip ? "Save this preview as your trip?" : acceptRepair
      ? "Save this route as your current itinerary?"
      : rollback ? "Undo your last accepted change and go back to the trip you had before it?"
      : undo ? "Undo your last accepted change and go back to the original trip?"
      : "Restore the original itinerary as your saved trip?";
    $("#acceptance-confirm").textContent = editReview ? "Save edits only" : mapTrip ? "Save trip" : acceptRepair ? "Save changes" : undo || rollback ? "Undo change" : "Keep original";
    dialog.dataset.decision = acceptRepair ? "accept" : "keep";
    dialog.returnValue = "cancel";
    dialog.dataset.submitting = "true";
    const progress = $("#decision-status");
    try {
      const confirmed = await new Promise((resolve) => {
        dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
        dialog.showModal();
        if (description) description.scrollTop = 0;
      });
      if (!confirmed) return;
      // Dismissing the dialog can resize the canvas. Acknowledge this exact
      // preview again before sending anything. Never retry a submitted save.
      const check = state.workspaceConflict?.automatic && quietWorkspaceCheck();
      if (check) await check;
      if (acceptRepair && sameDecision() && state.previewRuntime.status === "PREVIEW_DATA_READY") {
        toast("Checking the map again before saving…");
        const ready = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), 6000);
          state.confirmRender = () => {
            if (sameDecision() && state.previewRuntime.status === "PREVIEW_DATA_READY") return;
            clearTimeout(timer);
            resolve(previewCanBeAccepted());
          };
        });
        state.confirmRender = null;
        if (!ready) {
          toast("The map could not confirm this route. Your trip is unchanged. Check the preview and try again.", true);
          return;
        }
      }
      if (!sameDecision() || state.workspaceConflict || state.workspaceSyncPending || (acceptRepair && !previewCanBeAccepted())) {
        toast("The trip or preview changed while confirmation was open. Review it and confirm again.", true);
        return;
      }
      const confirmation = acceptRepair ? "accept_evaluated_repair" : rollback ? "rollback_to_prior_decision" : "keep_original_plan";
      const endpoint = acceptRepair ? "accept" : rollback ? "rollback" : "keep-original";
      const path = rollback
        ? `acceptance-decisions/${encodeURIComponent(targetDecisionId)}/rollback` : endpoint;
      state.decisionProgress = acceptRepair ? "Saving trip…" : undo || rollback ? "Undoing…" : "Restoring…";
      if (progress) {
        progress.textContent = state.decisionProgress;
        updateAcceptanceControl();
      }
      const payload = await api(`/api/sessions/${encodeURIComponent(sessionId)}/${path}`, {
        method: "POST",
        body: {
          expected_revision: revision,
          confirmation: editReview ? "save_edit_with_existing_alert" : confirmation,
          idempotency_key: `${endpoint}:${crypto.randomUUID()}`,
        },
      });
      const normalized = normalizeAcceptanceAction(payload, decisionType);
      if (!normalized) throw new Error("invalid_acceptance_response");
      if (state.session?.session_id !== sessionId || state.session.revision !== revision
          || state.session.accepted_plan_id !== parentPlanId || state.session.conversation_id !== conversationId) {
        toast("The trip changed while the decision was saving. Reload that trip to review its saved decision.", true);
        return;
      }
      const refreshChoices = !acceptRepair || bundle?.parameters?.timed_id || bundle?.parameters?.indoor_id;
      installDraftMutationSession(normalized.session, normalized);
      state.tripPreviewPlanId = null;
      syncPreviewRuntimeFromSession();
      state.typedImpact = { status: "idle", response: null, error: null };
      renderAll();
      if (refreshChoices) void copilot.refreshChoices();
      toast(acceptRepair
        ? "Trip saved. You can review or undo this change in your itinerary."
        : undo || rollback ? "Change undone. Your previous trip is back."
        : "Original plan kept. The durable decision was recorded.");
      return true;
    } catch (error) {
      if (!(error.status === 409 && error.code === "stale_session_revision" && await refreshStaleWorkspace(error))) toast(error.message, true);
      return false;
    } finally {
      delete dialog.dataset.submitting;
      state.decisionProgress = "";
      if (progress?.textContent) {
        progress.textContent = "";
        updateAcceptanceControl();
      }
    }
  }

  // Returns "done", "cancelled" or "nothing".
  async function undoLastAcceptedChange() {
    if (!acceptedChangeCanBeUndone()) return "nothing";
    let history;
    try {
      history = await api(`/api/sessions/${encodeURIComponent(state.session.session_id)}/acceptance-decisions`);
    } catch (error) {
      toast(error.message, true);
      return "cancelled";
    }
    const target = undoAcceptanceTarget(history);
    if (!target) return "nothing";
    const done = await submitAcceptance(target.decisionType, { targetDecisionId: target.targetDecisionId, undo: true });
    return done ? "done" : "cancelled";
  }

  // Chat "undo that": first the change that is not accepted yet, then the last
  // accepted change (which asks the user to confirm). Returns the reply to show.
  async function undoLastChangeFromChat() {
    const draft = Array.isArray(state.session.draft) ? state.session.draft : [];
    if (draft.length) {
      const before = draft.length;
      if (draft.every((operation) => operation?.source === "copilot")) await undoDraftOperations(draft.map(row => row.operation_id));
      else await undoDraft();
      const after = Array.isArray(state.session.draft) ? state.session.draft.length : before;
      const removed = before - after;
      if (state.mutationRecovery?.blocked) return "Undo has not been confirmed. Check the recovery notice before trying again.";
      if (removed <= 0) return "Nothing was undone. The change you have not accepted yet is still staged. Use Undo on the trip page.";
      return `Undone. I removed ${removed === 1 ? "the change" : `${removed} changes`} you had not accepted yet. Your accepted trip is unchanged.`;
    }
    const result = await undoLastAcceptedChange();
    if (result === "done") return "Undone. Your trip is back to how it was before your last accepted change.";
    if (result === "nothing") return "There is nothing to undo. No change is staged, and your trip is the original plan.";
    return "Nothing was undone. Your accepted trip stays as it is.";
  }

  return { submitAcceptance, undoLastAcceptedChange, undoLastChangeFromChat };
}
