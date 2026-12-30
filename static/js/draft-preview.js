import { API_ERROR_COPY, api, apiErrorMessage, quietWorkspaceCheck } from "./client-api.js?v=1b203e5c532b477f";
import { state } from "./client-state.js?v=1b203e5c532b477f";
import {
  copilotOperationForIntent, sameCopilotDraftOperation,
} from "./copilot.js?v=1b203e5c532b477f";
import { installDraftMutationSession, resetInterestRegions, resetPoiDiscovery } from "./discovery-state.js?v=1b203e5c532b477f";
import { $, toast } from "./dom.js?v=1b203e5c532b477f";
import { draftCombinationBlocker } from "./draft-rules.js?v=1b203e5c532b477f";
import { canRunEvaluatedPreview, hasRouteCheckedOnlyDraft, selectedDraftWaypoint } from "./plan-view.js?v=1b203e5c532b477f";
import {
  normalizeEvaluatedPreviewResponse, previewRequestIsCurrent, previewStateForSession,
  syncPreviewRuntimeFromSession,
} from "./preview-validation.js?v=1b203e5c532b477f";

export function createDraftPreview({
  copilot, mutationRecovery, renderAll, draftImpactRequestIsCurrent, loadDraftImpactPreview,
  refreshStaleWorkspace, refreshMapEditDialog,
}) {
  function previewExpectedContext({ allowReplay = false } = {}) {
    return {
      session_id: state.session.session_id,
      trip_id: state.session.trip_id,
      run_id: state.session.run_id,
      revision: state.session.revision,
      accepted_plan_id: state.session.accepted_plan_id,
      parent_plan_content_hash: state.typedImpact.response?.parent_plan_content_hash,
      draft: structuredClone(state.session.draft),
      permission_decisions: structuredClone(state.session.permission_decisions),
      conversation_id: state.session.conversation_id,
      ...(allowReplay && ["eligible", "ineligible"].includes(state.session.proposal?.state)
        ? { replaySession: structuredClone(state.session) } : {}),
    };
  }

  async function submitDraftMutation(action, body = {}) {
    const revision = state.session?.revision;
    const quietCheck = quietWorkspaceCheck();
    if (quietCheck) await quietCheck;
    // A check that found a newer workspace installed it; this action was aimed at the old one.
    if (state.workspaceConflict || state.workspaceSyncPending || state.session?.revision !== revision) {
      throw new Error("Refresh the current workspace before making another change.");
    }
    if (!["operations", "undo"].includes(action)) throw new Error("unsupported_draft_mutation");
    const expected = previewExpectedContext();
    const supersedesPreview = state.previewRuntime.status === "PREVIEW_RUNNING";
    if (supersedesPreview) state.previewRuntime.epoch += 1;
    const epoch = state.previewRuntime.epoch;
    let completed = false;
    try {
      let payload;
      try {
        payload = await mutationRecovery.submit(action, { ...body, expected_revision: expected.revision });
      } catch (error) {
        if (!supersedesPreview || error.status !== 409 || error.code !== "stale_session_revision"
            || !previewRequestIsCurrent(epoch, expected)) throw error;
        const current = await api(`/api/sessions/${expected.session_id}`);
        const normalized = await normalizeEvaluatedPreviewResponse({
          proposal: current?.session?.proposal, session: current?.session,
        }, expected);
        // Only an independently checked preview of this exact draft may advance
        // our revision. Never install that older proposal or retry another action.
        if (!normalized || !previewRequestIsCurrent(epoch, expected)) throw error;
        // The journal checks its request against the live session revision.
        // Advance only the validated revision; keep the superseded proposal out
        // of local state and keep checking this same draft and request epoch.
        expected.revision = normalized.session.revision;
        state.session = { ...state.session, revision: expected.revision };
        payload = await mutationRecovery.submit(action, { ...body, expected_revision: expected.revision });
      }
      if (!previewRequestIsCurrent(epoch, expected)) throw new Error(apiErrorMessage("stale_session_revision"));
      completed = true;
      return payload;
    } finally {
      if (!completed && supersedesPreview && epoch === state.previewRuntime.epoch) {
        syncPreviewRuntimeFromSession();
        renderAll();
        copilot.previewStateChanged();
      }
    }
  }

  async function addDraft(type, parameters, explicitTarget, source = "map", outcome = null) {
    if (state.pendingSelection && !(await state.pendingSelection)) {
      toast("Selection could not be updated. No draft was added.", true);
      return false;
    }
    const target = explicitTarget || state.session.selected_stop_id;
    const operations = Array.isArray(type) ? type : [{ type, target: target || "selected_route", parameters }];
    if (Array.isArray(type) ? operations.some(operation => !operation?.target) : !target && type !== "route_feedback") return toast("Select a stop before adding this draft.", true);
    const replaceIds = source === "copilot" && outcome?.replaceIds;
    if (!replaceIds && !outcome?.reviseTripId && state.session.draft.length
        && [...state.session.draft, ...operations].some(row => row.type === "replan_trip")) {
      toast("Finish or undo your current draft before replanning the trip. Your draft is unchanged.", true);
      return false;
    }
    const reviseTripId = source === "map" && outcome?.reviseTripId;
    const blocker = draftCombinationBlocker(replaceIds || reviseTripId ? operations : [...state.session.draft, ...operations]);
    if (blocker) {
      toast(apiErrorMessage(blocker, 409), true);
      return false;
    }
    try {
      const payload = await submitDraftMutation("operations", Array.isArray(type) || replaceIds || reviseTripId ? {
        ...(replaceIds ? { copilot_draft_ids: replaceIds } : {}),
        ...(reviseTripId ? { revise_trip_id: reviseTripId } : {}),
        operations: operations.map(operation => ({ ...operation, source })),
      } : {
        type, target: target || "selected_route", parameters, source,
      });
      installDraftMutationSession(payload.session, payload);
      syncPreviewRuntimeFromSession();
      state.tripPreviewPlanId = null;
      state.acknowledgedPreviewPlanId = null;
      resetPoiDiscovery({ keepReplacementTarget: false });
      const impactPending = loadDraftImpactPreview({ render: false, included: payload.draft_impact });
      const impactRequest = state.typedImpact.request;
      if (state.planningVisit?.label) toast("Ready to check roads and timing.", false, true);
      else if (source !== "copilot") toast("Change added to draft. Your saved trip is unchanged.");
      renderAll();
      if ($("#map-edit-dialog").open) refreshMapEditDialog();
      if (state.typedImpact.status === "ready") return true;
      await impactPending;
      if (!draftImpactRequestIsCurrent(impactRequest)) return true;
      renderAll();
      if ($("#map-edit-dialog").open) refreshMapEditDialog();
      return true;
    } catch (error) {
      if (outcome) outcome.code = error.code || null;
      if (!(error.status === 409 && error.code === "stale_session_revision" && await refreshStaleWorkspace(error))) toast(error.message, true);
      return false;
    }
  }

  async function addCopilotDraft(intent, replaceIds = null) {
    // The chat reads why staging failed: an edit the plan already matches is an
    // answer ("nothing to change"), not a failure.
    const outcome = { code: null, replaceIds };
    state.lastDraftErrorCode = null;
    try {
      return await addCopilotDraftOperations(intent, outcome);
    } finally {
      state.lastDraftErrorCode = outcome.code;
    }
  }

  async function addCopilotDraftOperations(intent, outcome) {
    if (Array.isArray(intent)) {
      const operations = intent.map(item => copilotOperationForIntent(item));
      if (operations.some(operation => !operation?.target)) return false;
      return addDraft(operations, null, null, "copilot", outcome);
    }
    const operation = copilotOperationForIntent(
      intent,
      state.session.selected_stop_id,
      state.session.selected_day,
    );
    if (operation?.target) {
      return addDraft(
        operation.type,
        operation.parameters,
        operation.target,
        "copilot",
        outcome,
      );
    }
    toast("This Copilot suggestion is advisory and cannot be added as a typed draft.", true);
    return false;
  }

  async function undoDraft() {
    return undoDraftOperations(null);
  }

  async function undoDraftOperations(copilotIds) {
    if (state.undoPending || state.decisionProgress) return;
    state.undoPending = true;
    const pointAction = $("#remove-custom-waypoint:not(:disabled)");
    if (pointAction) pointAction.disabled = true;
    let committed = false;
    copilot.update();
    try {
      if (state.pendingSelection && !(await state.pendingSelection)) return toast("Selection could not be updated. No undo was sent.", true);
      const payload = await submitDraftMutation("undo", copilotIds ? { copilot_draft_ids: copilotIds } : {});
      installDraftMutationSession(payload.session, payload);
      if (payload.undone?.parameters?.timed_id || payload.undone?.parameters?.indoor_id) void copilot.refreshChoices();
      committed = true;
      syncPreviewRuntimeFromSession();
      state.tripPreviewPlanId = null;
      state.acknowledgedPreviewPlanId = null;
      resetPoiDiscovery({ keepReplacementTarget: false });
      if (state.mapInteraction.selectedWaypointId && !selectedDraftWaypoint()) {
        state.mapInteraction.selectionKind = null;
        state.mapInteraction.selectedWaypointId = null;
      }
      const impactPending = loadDraftImpactPreview({ render: false, included: payload.draft_impact });
      const impactRequest = state.typedImpact.request;
      toast(copilotIds ? "Chat draft removed." : "Latest draft operation removed.");
      renderAll();
      if ($("#map-edit-dialog").open) refreshMapEditDialog();
      await impactPending;
      if (!draftImpactRequestIsCurrent(impactRequest)) return;
    } catch (error) { if (!(error.status === 409 && error.code === "stale_session_revision" && await refreshStaleWorkspace(error))) toast(error.message, true); } finally {
      state.undoPending = false;
      copilot.update();
      if (committed) {
        renderAll();
        if ($("#map-edit-dialog").open) refreshMapEditDialog();
      } else {
        const disabled = state.session.draft.length === 0 || state.mutationRecovery?.blocked
          || state.workspaceConflict || state.workspaceSyncPending || state.buildRecovery;
        // A quiet check redraws on completion only when something was shown; disabling
        // these controls counts, or they would stay disabled after an unchanged check.
        if (state.workspaceConflict?.refreshing) state.workspaceConflict.shown = true;
        if (pointAction?.isConnected) pointAction.disabled = Boolean(disabled);
        for (const selector of ["#inline-undo", "#context-undo", "#draft-undo"]) {
          const control = $(selector);
          if (control) control.disabled = Boolean(disabled);
        }
      }
    }
  }

  async function previewDraft(options = null) {
    // DOM click handlers pass an Event; only an explicit Copilot option narrows scope.
    const scopedToCopilot = options && (Object.hasOwn(options, "expectedCopilotOperation") || Object.hasOwn(options, "expectedCopilotOperations"));
    const expectedCopilotOperations = scopedToCopilot
      ? structuredClone(options.expectedCopilotOperations || [options.expectedCopilotOperation]) : null;
    const copilotOrigin = scopedToCopilot ? Object.fromEntries(
      ["session_id", "trip_id", "run_id", "accepted_plan_id", "conversation_id"].map(key => [key, state.session[key]]),
    ) : null;
    if (state.pendingSelection && !(await state.pendingSelection)) {
      toast("Selection could not be updated. No preview was sent.", true);
      return false;
    }
    if (scopedToCopilot && !Object.entries(copilotOrigin).every(([key, value]) => state.session[key] === value)) {
      toast("This queued Copilot preview belongs to an older workspace or conversation. No preview was sent; review the preserved draft in Repairs.", true);
      return false;
    }
    if (hasRouteCheckedOnlyDraft()) {
      toast("Road access is checked. Keep only compatible map stops, skipped visits and weather replacements in this draft to preview it.", true);
      return false;
    }
    if (!canRunEvaluatedPreview()) {
      toast("This draft contains changes that are not enabled for evaluated repair. Inspect the server-owned draft impact, then undo or revise those changes.", true);
      return false;
    }
    // Show progress and any failure alongside the route as soon as preview starts.
    $("#map-edit-dialog").close();
    const previewEpoch = state.previewRuntime.epoch + 1;
    state.previewRuntime = {
      epoch: previewEpoch,
      status: "PREVIEW_RUNNING",
      requestId: null,
    };
    state.acknowledgedPreviewPlanId = null;
    renderAll();
    copilot.previewStateChanged();
    let expected = null;
    let responseDiagnostic = null;
    try {
      if (scopedToCopilot && (state.session.draft.length !== expectedCopilotOperations.length
          || !state.session.draft.every((operation, index) => sameCopilotDraftOperation(operation, expectedCopilotOperations[index])))) {
        throw Object.assign(new Error(API_ERROR_COPY.preview_draft_scope_changed), {
          code: "preview_draft_scope_changed", stage: "workspace_check",
        });
      }
      expected = previewExpectedContext({ allowReplay: true });
      // Route comparison cards enter through the map editor, even in chat.
      const [first] = expected.draft;
      const includeContext = !expected.replaySession && expected.conversation_id
        && expected.draft.length === 1 && first.type === "replan_trip" && first.parameters?.end_city
        && (scopedToCopilot || first.parameters.route_objective === "drive");
      const envelope = await api(`/api/sessions/${state.session.session_id}/preview`, {
        method: "POST", body: { expected_revision: state.session.revision,
          ...(expected.replaySession ? {} : { include_edit_review: true }),
          ...(includeContext ? { include_trip_context: true } : {}) },
        onResponse: response => {
          const id = response.headers.get("X-Preview-Id");
          const stage = response.headers.get("X-Preview-Stage");
          const code = response.headers.get("X-Preview-Code");
          responseDiagnostic = {
            id: /^[a-f0-9]{32}$/.test(id || "") ? id : null,
            stage: /^[a-z_]{1,32}$/.test(stage || "") ? stage : null,
            code: /^[a-z][a-z0-9_]{0,79}$/.test(code || "") ? code : null,
          };
        },
      });
      if (!previewRequestIsCurrent(previewEpoch, expected)) {
        settleIgnoredPreview(previewEpoch);
        toast("An older preview response was ignored because the workspace changed.");
        return false;
      }
      // Only the requested sibling may accompany the strict preview envelope.
      const { trip_context: reads, ...evaluation } = envelope || {};
      const payload = includeContext ? evaluation : envelope;
      const normalized = await normalizeEvaluatedPreviewResponse(payload, expected);
      if (!normalized) {
        throw Object.assign(new Error(apiErrorMessage("invalid_evaluated_preview")), {
          code: "invalid_evaluated_preview", stage: "browser_response",
        });
      }
      if (!previewRequestIsCurrent(previewEpoch, expected)) {
        settleIgnoredPreview(previewEpoch);
        toast("An older preview response was ignored because the workspace changed.");
        return false;
      }
      // An exact replay still needs a fresh map acknowledgement. It must not
      // take over the map again after the traveler has resumed exploring.
      const newPreview = normalized.session.revision !== expected.revision;
      state.session = normalized.session;
      if (newPreview && (normalized.proposal.state === "eligible" || normalized.proposal.edit_review)) {
        resetInterestRegions();
        const interaction = state.mapInteraction;
        if (!interaction.exploratoryPin && !interaction.pendingVisit && interaction.selectionKind !== "moving_waypoint") {
          interaction.selectedStopPlanId = normalized.proposal.child_plan_id;
          interaction.selectedRouteLeg = null;
          interaction.selectionKind = state.session.selected_stop_id ? "stop" : null;
          if (normalized.proposal.state === "eligible" && interaction.mode === "edit") interaction.mode = "select";
        }
        // Show the route first when opening a new trip or reviewing a chat edit.
        // Explore remains one tap away. Leave saved nearby-place settings intact.
        if (normalized.proposal.runtime_execution?.planning_bundle?.parameters?.end_city
            || normalized.session.draft.some(row => row.source === "copilot")) {
          state.interestRegions.enabled = false;
          state.destinationCollapsed = true;
        }
        const edit = normalized.session.draft[0]?.parameters;
        state.mapInteraction.focusDay = Boolean(edit?.indoor_id || edit?.timed_id
          || normalized.proposal.runtime_execution?.planning_bundle?.parameters?.map_visits);
      }
      state.previewRuntime.status = previewStateForSession(normalized.session);
      state.previewRuntime.requestId = normalized.proposal.compiled_request?.source_request_id || null;
      if (state.previewRuntime.status === "PREVIEW_INELIGIBLE"
          && responseDiagnostic?.stage === "evaluation" && responseDiagnostic.id) {
        state.previewRuntime.diagnostic = {
          ...responseDiagnostic,
          certificateId: normalized.proposal.certificate_id,
          revision: normalized.session.revision,
        };
      }
      state.tripPreviewPlanId = null;
      state.acknowledgedPreviewPlanId = null;
      // The current draft's controls can refresh independently of the evaluated
      // child. The impact read already guards its own result against replacement.
      const context = includeContext && newPreview && normalized.proposal.state === "eligible"
        && reads?.session_id === expected.session_id && reads.revision === normalized.session.revision
        && reads.plan_id === normalized.proposal.child_plan_id && reads.conversation_id === expected.conversation_id
        ? reads : null;
      if (newPreview) void loadDraftImpactPreview({ included: context?.draft_impact });
      const shownInChat = scopedToCopilot && $("#copilot-dock")?.hidden === false;
      if (!shownInChat && state.route !== "/app/map" && normalized.proposal.state !== "eligible" && !normalized.proposal.edit_review) {
        toast(normalized.proposal.message, true);
      }
      renderAll({ undated: context?.undated });
      copilot.previewStateChanged();
      const params = normalized.session.draft[0]?.parameters;
      if (normalized.proposal.state === "eligible" && (params?.indoor_id || params?.timed_id)) void copilot.refreshChoices(context);
      if (state.route === "/app/map" && normalized.proposal.state === "ineligible" && !normalized.proposal.edit_review) {
        $(".draft-blocker")?.scrollIntoView({block: "nearest"});
      }
      return context || true;
    } catch (error) {
      if (previewEpoch !== state.previewRuntime.epoch) return false;
      if (error.status === 409 && error.code === "stale_session_revision" && await refreshStaleWorkspace(error)) return false;
      state.previewRuntime.status = "PREVIEW_FAILED";
      state.previewRuntime.requestId = null;
      const code = error.stage === "browser_response" ? error.code : responseDiagnostic?.code
        || (/^[a-z][a-z0-9_]{0,79}$/.test(error.code || "") ? error.code
        : error instanceof SyntaxError ? "preview_response_unreadable"
        : error instanceof TypeError && !responseDiagnostic ? "preview_network_error" : "preview_request_failed");
      state.previewRuntime.message = API_ERROR_COPY[code] || (code === "preview_request_failed"
        ? "Preview could not finish. Review your draft and try again." : error.message);
      state.previewRuntime.diagnostic = {
        code,
        id: responseDiagnostic?.id,
        stage: error.stage || responseDiagnostic?.stage
          || (code === "preview_network_error" ? "network" : "browser_response"),
      };
      renderAll();
      copilot.previewStateChanged();
      toast(state.previewRuntime.message, true);
      return false;
    }
  }

  // A response dropped because the workspace changed (for example the
  // conversation was deleted) must not leave this preview "running" forever.
  // A newer preview owns the runtime once the epoch moved on.
  function settleIgnoredPreview(previewEpoch) {
    if (previewEpoch !== state.previewRuntime.epoch || state.previewRuntime.status !== "PREVIEW_RUNNING") return;
    syncPreviewRuntimeFromSession({ invalidate: false });
    renderAll();
    copilot.previewStateChanged();
  }

  return { addDraft, addCopilotDraft, undoDraft, undoDraftOperations, previewDraft };
}
