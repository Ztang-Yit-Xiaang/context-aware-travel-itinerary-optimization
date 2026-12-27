import {
  disposeGeographicMap,
  normalizePoiCandidateResponse,
  reduceConfirmedMapDraftOperations,
  renderGeographicMap,
  restoreMapLines,
} from "./map.js?v=362e73141d345f94";
import {
  copilotOperationForIntent,
  createCopilotController,
  sameCopilotDraftOperation,
} from "./copilot.js?v=362e73141d345f94";
import {
  disposeCompareWorkspace,
  renderCompareWorkspace,
  resolveCompareSelection,
} from "./compare.js?v=362e73141d345f94";

import { dayDirectionsUrls, hasSeaCrossing, dayDriving, durationLabel, stayDays, tripDifference, weatherReplacement } from "./trip-summary.js?v=362e73141d345f94";
import { checkedDayBudget, createForecast } from "./trip-forecast.js?v=362e73141d345f94";
import { createMutationRecovery } from "./mutation-recovery.js?v=362e73141d345f94";
import { interestPlacesInRegion, normalizeInterestResponse } from "./interest-regions.js?v=362e73141d345f94";

import { createWorkspaceStorage, restoreInterestPreferences } from "./workspace-storage.js?v=362e73141d345f94";
import { productFetch as fetch, currentAppPath, appRouteUrl, ensureHostedLogin, loadTripHealth, signOutHosted, workspaceAccountScope, accountName } from "./deployment-client.js?v=362e73141d345f94";

const SKIP_HISTORY = "Skip past preferences for this trip.\n";
const state = {
  clientBuildId: document.querySelector('meta[name="product-build-id"]')?.content || "",
  buildRecovery: null,
  health: null,
  mapConfig: null,
  workspace: null,
  session: null,
  token: null,
  undoPending: false,
  workspaceConflict: null,
  workspaceSyncPending: false,
  sessionRecoveryNotice: null,
  mutationRecovery: { status: "idle", blocked: false, message: "" },
  registry: null,
  route: normalizeRoute(currentAppPath()),
  navigationRevision: 0,
  tripPreviewPlanId: null,
  acknowledgedPreviewPlanId: null,
  mapInteraction: {
    mode: "select",
    selectionKind: null,
    selectedStopPlanId: null,
    selectedRouteLeg: null,
    selectedWaypointId: null,
    exploratoryPin: null,
    snapPreview: null,
    snapState: "idle",
  },
  poiDiscovery: {
    generation: 0,
    status: "idle",
    response: null,
    selectedCandidateId: null,
    replacementTargetId: null,
    showLayer: true,
    role: "",
    maxDetourMinutes: 60,
    limit: 5,
    error: null,
  },
  interestRegions: {
    enabled: false, status: "idle", response: null, error: null,
    naturePreference: 0, massLevel: 0.8, selectedId: null, generation: 0, controller: null, queuedRefresh: null,
    placeSearch: "", placeScope: "all", radiusKm: 5, focusStopId: null, searchArea: "visitor_area",
  },
  typedImpact: {
    request: null,
    status: "idle",
    response: null,
    error: null,
  },
  previewRuntime: {
    epoch: 0,
    status: "PARENT_RENDERED",
    requestId: null,
  },
};
let pendingSelection = null;
let workspaceChannel = null;
let workspaceRefreshQueued = false;
let workspaceRefreshTimer = null;
let workspaceNoticeEpoch = 0;

const SESSION_STORAGE_KEY = "itinerary-repair-copilot.session.v1";
const PENDING_MUTATION_KEY = "itinerary-repair-copilot.pending-mutation.v1";
const PENDING_INPUT_KEY = "itinerary-repair-copilot.pending-input.v1";
const PENDING_MESSAGE_KEY = "itinerary-repair-copilot.pending-message.v1";

// Reading window.localStorage throws when a browser blocks site data; without this guard the
// module stops before startup can show anything. The storage wrapper treats null as unavailable.
const browserStorage = name => { try { return window[name]; } catch { return null; } };
const workspaceStorage = createWorkspaceStorage({
  persistent: browserStorage("localStorage"), tab: browserStorage("sessionStorage"), sessionKey: SESSION_STORAGE_KEY,
  scopedKeys: [PENDING_MUTATION_KEY, PENDING_INPUT_KEY, PENDING_MESSAGE_KEY],
  accountScope: workspaceAccountScope,
});
let interestRefreshRunning = false;
let interestRefreshTimer = null;
const interestPreferencesKey = () => `itinerary-repair-copilot.interest.v1:${state.session.trip_id}`;
function saveInterestPreferences() {
  const {enabled, radiusKm, naturePreference, massLevel, searchArea} = state.interestRegions;
  try { workspaceStorage.setItem(interestPreferencesKey(), JSON.stringify({enabled, radiusKm, naturePreference, massLevel, searchArea})); }
  catch { toast("Interest settings could not be saved for reopening.", true); }
}
function scheduleInterestRefresh() {
  clearTimeout(interestRefreshTimer);
  if (!state.interestRegions.enabled || state.interestRegions.status !== "idle"
      || interestRefreshRunning || pendingSelection || state.route !== "/app/map"
      || state.previewRuntime?.status === "PREVIEW_RUNNING") return;
  interestRefreshTimer = setTimeout(() => { void fetchInterestRegions(); }, 0);
}

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const forecast = createForecast({ $, $$, api, escapeHtml, state, getPlan: activeRenderPlan, preview: previewMapPlan });

const copilot = createCopilotController({
  getState: () => state,
  api,
  streamMessage: streamCopilotMessage,
  selectContext: patch => patch.selected_day != null && !patch.selected_segment_id && !patch.selected_candidate_id
    ? selectMapStop({ ...patch, plan_id: activeProposalPlan()?.plan_id || state.session.accepted_plan_id, focusDay: true })
    : selectContext(patch),
  addDraft: addCopilotDraft,
  previewWithMapVisits: previewMapPlan,
  reviseBrief: text => {
    $("#brief-history").checked = !text.startsWith(SKIP_HISTORY);
    if (!$("#brief-history").checked) text = text.slice(SKIP_HISTORY.length);
    const selected = /^Departure: (\d{4}-\d{2}-\d{2})\n/.exec(text);
    $("#brief-date").value = selected?.[1] || "";
    $("#brief-text").value = text.slice(selected?.[0].length || 0);
    openTripBrief();
  },
  undoLastChange: undoLastChangeFromChat,
  settleSelection: () => pendingSelection || Promise.resolve(true),
  previewDraft,
  getPreviewState: copilotPreviewState,
  getSelectedStop: findSelectedStop,
  navigate,
  toast,
  renderAll,
  syncPreviewRuntime: syncPreviewRuntimeFromSession,
  holdPreviewLayout,
  onComposerChange: savePendingMutationInput,
  onIdle: flushQueuedWorkspaceRefresh,
  messageMemory: {
    read: () => JSON.parse(workspaceStorage.getItem(PENDING_MESSAGE_KEY) || "null"),
    write: record => record ? workspaceStorage.setItem(PENDING_MESSAGE_KEY, JSON.stringify(record))
      : workspaceStorage.removeItem(PENDING_MESSAGE_KEY),
  },
  onPreferenceChange() {
    if (state.session && state.workspace) void forecast.preferencesChanged();
    if (!state.interestRegions.enabled) return;
    if (state.route === "/app/map" && interestRefreshRunning) {
      void fetchInterestRegions();
      return;
    }
    resetInterestRegions();
    scheduleInterestRefresh();
  },
  reviewVisit,
  exploreAnswer(answer) {
    if (activeRenderPlan()?.plan_id !== state.session.accepted_plan_id) {
      return toast("Return to your saved route to explore around this stop.", true);
    }
    const view = state.interestRegions;
    view.placeSearch = "";
    view.placeScope = "all";
    view.pendingPick = null;
    view.pendingAnswer = {answer, revision: state.session.revision, stop: state.session.selected_stop_id};
    void fetchInterestRegions();
  },
  async showNearbyPick(offer, visit = null) {
    if (offer.plan_id !== activeRenderPlan()?.plan_id || offer.plan_id !== state.session.accepted_plan_id) {
      return toast("This pick belongs to a different itinerary. Return to that route to locate it.", true);
    }
    const origin = state.session.session_id;
    copilot.close();
    if (state.route !== "/app/map") navigate("/app/map");
    if (state.session.selected_day !== offer.day || state.session.selected_stop_id !== offer.focus) {
      if (!await selectMapStop({plan_id: offer.plan_id, selected_day: offer.day, selected_stop_id: offer.focus})) return;
    }
    if (state.session.session_id !== origin || state.route !== "/app/map" || offer.plan_id !== activeRenderPlan()?.plan_id
        || state.session.selected_day !== offer.day || state.session.selected_stop_id !== offer.focus) return;
    if (state.mapInteraction.selectionKind === "stop") state.mapInteraction.selectionKind = null;
    const view = state.interestRegions;
    view.enabled = true;
    view.radiusKm = offer.radius_km;
    view.searchArea = offer.search_area;
    view.placeScope = "all";
    view.placeSearch = "";
    view.naturePreference = 0;
    view.pendingAnswer = null;
    view.pendingPick = {offer, visit, session: origin};
    void fetchInterestRegions();
  },
});

const mutationRecovery = createMutationRecovery({
  api: (path, options = {}) => api(path, {...options, pendingMutation: true}),
  storage: {
    getItem: key => workspaceStorage.getItem(key),
    setItem: (key, value) => workspaceStorage.setItem(key, value),
    removeItem: key => workspaceStorage.removeItem(key),
  },
  key: PENDING_MUTATION_KEY,
  getSession: () => state.session,
  onChange: value => {
    state.mutationRecovery = value;
    if (value.blocked) savePendingMutationInput();
    if (state.session && !$("#app-shell").hidden) renderAll();
  },
});

function savePendingMutationInput() {
  if (!state.session) return;
  try {
    workspaceStorage.setItem(PENDING_INPUT_KEY, JSON.stringify({
      session_id: state.session.session_id, text: $("#copilot-input")?.value || "",
    }));
  } catch {
    toast("This unsent message could not be saved for reload.", true);
  }
}

function restorePendingMutationInput() {
  try {
    const saved = JSON.parse(workspaceStorage.getItem(PENDING_INPUT_KEY) || "null");
    if (saved?.session_id === state.session.session_id && typeof saved.text === "string" && saved.text.length <= 20_000) {
      $("#copilot-input").value = saved.text;
    }
  } catch {
    toast("The unsent message could not be restored.", true);
  }
}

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

function flushQueuedWorkspaceRefresh() {
  if (!workspaceRefreshQueued || workspaceRefreshTimer !== null) return;
  workspaceRefreshTimer = setTimeout(async () => {
    workspaceRefreshTimer = null;
    if (!state.session || state.mutationRecovery.blocked || state.workspaceConflict
        || state.undoPending || pendingSelection || copilot.isBusy()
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
      workspaceChannel = new BroadcastChannel("itinerary-repair-copilot.workspace.v1");
      workspaceChannel.addEventListener("message", receive);
    }
  } catch { workspaceChannel = null; }
  window.addEventListener("focus", requestWorkspaceRefresh);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") requestWorkspaceRefresh();
  });
}

function announceWorkspaceChange(payload) {
  const session = payload?.session;
  if (!session || typeof session.session_id !== "string" || !Number.isSafeInteger(session.revision)) return;
  try {
    workspaceChannel?.postMessage({ schema_version: "product-workspace-invalidation-v1",
      session_id: session.session_id, revision: session.revision, conversation_id: session.conversation_id ?? null });
  } catch { workspaceChannel = null; }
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
  const check = new Promise(resolve => { settleCheck = resolve; });
  workspaceCheck = check;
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
    if (workspaceCheck === check) workspaceCheck = null;
    settleCheck();
  }
  return true;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function unavailable(value, formatter = (item) => String(item)) {
  return value === null || value === undefined || value === "" ? "Unavailable" : formatter(value);
}

const TYPED_EDIT_OPERATIONS = [
  "set_stop_role",
  "set_stop_day",
  "set_stop_order",
  "set_stop_duration",
  "set_stop_time_window",
  "set_stop_commitment",
  "set_attribute_constraint",
  "change_route_preference",
  "report_route_issue",
];

const MAP_DRAFT_OPERATION_TYPES = new Set([
  "add_custom_waypoint",
  "add_route_waypoint",
  "relocate_custom_waypoint",
]);

const TYPED_EDIT_VOCABULARIES = {
  stop_roles: ["attraction", "activity", "meal", "lodging", "transport_hub", "rest_stop", "scenic_stop", "route_waypoint", "origin", "destination"],
  duration_modes: ["exact", "preferred", "minimum", "maximum", "range"],
  commitment_strengths: ["optional", "prefer_keep", "strong_preference", "must_keep", "booked", "excluded"],
  scope_lifetimes: ["current_draft_only", "current_repair_session", "remainder_of_trip"],
  attributes: ["existence", "day", "duration", "sequence_order", "role"],
  route_issue_types: ["suspected_closure", "access_problem", "route_quality"],
};

function exactKeys(value, expected) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("|") === [...expected].sort().join("|");
}

function exactStringArray(value, expected) {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((item, index) => item === expected[index]);
}

function normalizeTypedEditCapabilities(value) {
  if (!exactKeys(value, ["schema_version", "vocabularies", "operations"])
      || value.schema_version !== "product-typed-edit-capabilities-v1"
      || !exactKeys(value.vocabularies, Object.keys(TYPED_EDIT_VOCABULARIES))) return null;
  if (!Object.entries(TYPED_EDIT_VOCABULARIES).every(
    ([name, expected]) => exactStringArray(value.vocabularies[name], expected),
  )) return null;
  if (!exactKeys(value.operations, TYPED_EDIT_OPERATIONS)) return null;
  for (const [name, capability] of Object.entries(value.operations)) {
    const combinable = state.workspace?.draft_capabilities?.executable_combinations
      ?.find((combination) => combination.operations.includes(name))?.operations || [name];
    const protectedOperation = ["set_stop_commitment", "set_attribute_constraint"].includes(name);
    const orderOperation = name === "set_stop_order";
    const roleOperation = name === "set_stop_role";
    const durationOperation = name === "set_stop_duration";
    const timeWindowOperation = name === "set_stop_time_window";
    const expectedKeys = [
      "enabled", "feedback_tier", "preview_executable", "evaluated_repair", "blocking_code",
      ...(protectedOperation ? ["protected_strengths", "protected_strengths_blocking_code"] : []),
      ...(orderOperation ? ["supported_scope", "sequence_index_base"] : []),
      ...(roleOperation ? [
        "supported_evaluated_roles", "draft_only_roles", "unsupported_role_blocking_code",
        "typed_plan_field", "typed_source_field", "typed_source_value",
        "combinable_operation_types",
      ] : []),
      ...(durationOperation ? [
        "supported_evaluated_modes", "draft_only_modes", "unsupported_mode_blocking_code",
        "scalar_plan_field", "typed_plan_field",
      ] : []),
      ...(timeWindowOperation ? [
        "typed_plan_field", "constraint_schema_version", "early_arrival_policy",
        "latest_departure_semantics", "combinable_operation_types",
      ] : []),
    ];
    if (!exactKeys(capability, expectedKeys)
        || typeof capability.enabled !== "boolean"
        || !["evaluated", "draft_only", "conditional"].includes(capability.feedback_tier)
        || typeof capability.preview_executable !== "boolean"
        || typeof capability.evaluated_repair !== "boolean"
        || !(capability.blocking_code === null || typeof capability.blocking_code === "string")) return null;
    const expectedBlockingCode = name === "change_route_preference"
      ? "route_preference_not_supported"
      : "full_evaluation_not_supported";
    const optimizerMappingUnsupported = name === "set_stop_day"
      && capability.blocking_code === "unsupported_optimizer_mapping";
    const acceptedReadOnly = capability.blocking_code === "accepted_plan_requires_new_repair_baseline";
    const expectedSemantics = acceptedReadOnly
      ? [false, capability.feedback_tier, false, false, "accepted_plan_requires_new_repair_baseline"]
      : optimizerMappingUnsupported
      ? [false, "draft_only", false, false, "unsupported_optimizer_mapping"]
      : ["set_stop_day", "set_stop_order", "set_stop_time_window"].includes(name)
      ? [true, "evaluated", true, true, null]
      : (durationOperation || roleOperation)
        ? [true, "conditional", true, true, null]
        : [name !== "change_route_preference", "draft_only", false, false, expectedBlockingCode];
    if ([
      capability.enabled,
      capability.feedback_tier,
      capability.preview_executable,
      capability.evaluated_repair,
      capability.blocking_code,
    ].some((item, index) => item !== expectedSemantics[index])) return null;
    if (protectedOperation
        && (!exactStringArray(capability.protected_strengths, ["must_keep", "booked"])
          || capability.protected_strengths_blocking_code !== "commitment_permission_required")) return null;
    if (orderOperation
        && (capability.supported_scope !== "same_day"
          || capability.sequence_index_base !== 0)) return null;
    const historicalReadOnlyRoles = acceptedReadOnly
      && exactStringArray(capability.supported_evaluated_roles, EVALUATED_STOP_ROLES)
      && exactStringArray(capability.draft_only_roles, ["lodging", "transport_hub", "route_waypoint", "origin", "destination"]);
    if (roleOperation
        && ((!historicalReadOnlyRoles && (!exactStringArray(capability.supported_evaluated_roles, [...EVALUATED_STOP_ROLES, ...ENDPOINT_STOP_ROLES])
          || !exactStringArray(capability.draft_only_roles, ["lodging", "transport_hub", "route_waypoint"])))
          || capability.unsupported_role_blocking_code !== "stop_role_evaluation_not_supported"
          || capability.typed_plan_field !== "itinerary_role"
          || capability.typed_source_field !== "itinerary_role_source"
          || capability.typed_source_value !== "user_declared_itinerary_role"
          || !exactStringArray(capability.combinable_operation_types, combinable))) return null;
    const historicalReadOnlyDuration = acceptedReadOnly
      && exactStringArray(capability.supported_evaluated_modes, ["exact"])
      && exactStringArray(capability.draft_only_modes, ["preferred", "minimum", "maximum", "range"]);
    if (durationOperation
        && ((!historicalReadOnlyDuration && (!exactStringArray(capability.supported_evaluated_modes, TYPED_EDIT_VOCABULARIES.duration_modes)
          || !exactStringArray(capability.draft_only_modes, [])))
          || capability.unsupported_mode_blocking_code !== "duration_mode_evaluation_not_supported"
          || capability.scalar_plan_field !== "visit_duration_minutes"
          || capability.typed_plan_field !== "duration_constraint")) return null;
    if (timeWindowOperation
        && (capability.typed_plan_field !== "time_window_constraint"
          || capability.constraint_schema_version !== "stop-time-window-constraint-v1"
          || capability.early_arrival_policy !== "wait_until_earliest_arrival"
          || capability.latest_departure_semantics !== "departure_after_visit"
          || !exactStringArray(capability.combinable_operation_types, combinable))) return null;
  }
  return value;
}

function isMapDraft(draft) {
  return draft.some(row => MAP_DRAFT_OPERATION_TYPES.has(row.type))
    && draft.every(row => MAP_DRAFT_OPERATION_TYPES.has(row.type) || row.type === "replace_nearby"
      || (row.type === "remove_stop" && state.workspace?.draft_capabilities?.operations?.remove_stop?.preview_executable === true));
}

function draftCombinationBlocker(draft) {
  // A confirmed swap already includes the removal. Match the server's narrow
  // refinement rule without clearing the staged skip on cancel or road failure.
  if (draft.length === 2 && draft[0].source === "copilot" && draft[0].type === "remove_stop"
      && draft[1].type === "add_custom_waypoint" && draft[1].replaceId
      && draft[1].replaceId === draft[0].target) return null;
  if (draft.some(row => row.type === "remove_stop" && draft.some(pin =>
    pin.replaceId === row.target || pin.parameters?.insertion?.route_leg_id === "swap_visit__" + row.target))) {
    return "draft_conflicts_with_removal";
  }
  if (draft.length > 1 && draft.some(row => row.type === "replan_trip")) return "trip_planning_requires_separate_draft";
  if (draft.some(row => MAP_DRAFT_OPERATION_TYPES.has(row.type)) && !isMapDraft(draft)) return "map_stop_requires_separate_draft";
  const directTypes = new Set([
    "set_stop_day", "move_day", "set_stop_order", "set_stop_role", "set_stop_duration", "set_stop_time_window",
  ]);
  const present = new Set(draft.map(operation => operation.type).filter(type => directTypes.has(type)));
  const modes = new Set(draft.filter(operation => operation.type === "set_stop_duration")
    .map(operation => operation.parameters?.duration?.mode).filter(Boolean));
  const mixed = present.size > 0 && (present.size !== 1 || draft.some(operation => !present.has(operation.type)));
  const combination = state.workspace?.draft_capabilities?.executable_combinations?.some(
    (row) => draft.length <= row.cardinality && draft.every((operation) => row.operations.includes(operation.type)),
  );
  const supportedModes = state.workspace?.typed_edit_capabilities?.operations?.set_stop_duration?.supported_evaluated_modes || ["exact"];
  return (mixed && !combination) || [...modes].some(mode => !supportedModes.includes(mode))
    ? "draft_evaluated_operation_combination_unsupported" : null;
}

function normalizeDraftImpactPreview(value) {
  const topKeys = [
    "schema_version", "session_id", "session_revision", "parent_plan_id", "parent_plan_content_hash",
    "certification_status", "is_certified", "operations", "summary",
  ];
  if (!exactKeys(value, topKeys)
      || value.schema_version !== "product-draft-impact-preview-v1"
      || value.session_id !== state.session?.session_id
      || value.session_revision !== state.session?.revision
      || value.parent_plan_id !== state.session?.accepted_plan_id
      || typeof value.parent_plan_content_hash !== "string"
      || !/^[0-9a-f]{16}$/.test(value.parent_plan_content_hash)
      || value.certification_status !== "not_certified"
      || value.is_certified !== false
      || !Array.isArray(value.operations)
      || !exactKeys(value.summary, [
        "operation_count", "evaluated_executable_count", "draft_only_count",
        "can_run_evaluated_preview", "blocking_codes",
      ])) return null;
  const draft = state.session?.draft;
  const capabilities = normalizeTypedEditCapabilities(state.workspace?.typed_edit_capabilities);
  if (!Array.isArray(draft) || !capabilities
      || !Number.isInteger(value.summary.operation_count)
      || value.summary.operation_count !== value.operations.length
      || value.operations.length !== draft.length
      || !Number.isInteger(value.summary.evaluated_executable_count)
      || !Number.isInteger(value.summary.draft_only_count)
      || typeof value.summary.can_run_evaluated_preview !== "boolean"
      || !Array.isArray(value.summary.blocking_codes)
      || !value.summary.blocking_codes.every((code) => typeof code === "string")) return null;
  const changedAttributes = {
    set_stop_role: ["itinerary_role"],
    set_stop_day: ["day"],
    move_day: ["day"],
    set_stop_order: ["day", "sequence_order"],
    set_stop_duration: ["duration"],
    set_stop_time_window: ["time_window"],
    set_stop_commitment: ["commitment"],
    report_route_issue: ["user_route_report"],
    change_route_preference: ["route_preference"],
  };
  for (const [index, row] of value.operations.entries()) {
    const draftOperation = draft[index];
    if (!exactKeys(row, [
      "operation_id", "type", "target", "feedback_tier", "preview_executable",
      "evaluated_repair", "changed_attributes", "blocking_codes",
    ])
        || typeof row.operation_id !== "string"
        || typeof row.type !== "string"
        || typeof row.target !== "string"
        || row.operation_id !== draftOperation?.operation_id
        || row.type !== draftOperation?.type
        || row.target !== draftOperation?.target
        || !["evaluated", "draft_only"].includes(row.feedback_tier)
        || typeof row.preview_executable !== "boolean"
        || typeof row.evaluated_repair !== "boolean"
        || !Array.isArray(row.changed_attributes)
        || !row.changed_attributes.every((attribute) => typeof attribute === "string")
        || !Array.isArray(row.blocking_codes)
        || !row.blocking_codes.every((code) => typeof code === "string")) return null;
    const typedCapability = capabilities.operations[row.type];
    const legacyCapability = state.workspace?.draft_capabilities?.operations?.[row.type];
    const mapCapability = state.workspace?.map_edit_capabilities?.operations?.[row.type];
    const durationMode = draftOperation?.parameters?.duration?.mode;
    const requestedRole = draftOperation?.parameters?.role;
    const additionReadiness = row.type === "add_candidate"
      ? legacyCapability?.candidate_day_readiness?.find(item => item.candidate_id === row.target
        && item.day === draftOperation?.parameters?.day
        && item.parent_plan_id === value.parent_plan_id
        && item.parent_plan_content_hash === value.parent_plan_content_hash) : null;
    const additionSemantics = additionReadiness ? {
      feedback_tier: additionReadiness.preview_executable ? "evaluated" : "draft_only",
      preview_executable: additionReadiness.preview_executable,
      evaluated_repair: additionReadiness.preview_executable,
      blocking_codes: additionReadiness.preview_executable ? [] : [additionReadiness.status],
    } : null;
    const typedRoleSemantics = row.type === "set_stop_role" && typedCapability
      ? typedCapability.supported_evaluated_roles.includes(requestedRole)
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : typedCapability.draft_only_roles.includes(requestedRole)
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: [typedCapability.unsupported_role_blocking_code],
          }
          : null
      : null;
    const typedDurationSemantics = row.type === "set_stop_duration" && typedCapability
      ? typedCapability.supported_evaluated_modes.includes(durationMode)
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : typedCapability.draft_only_modes.includes(durationMode)
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: [typedCapability.unsupported_mode_blocking_code],
          }
          : null
      : null;
    const expected = additionSemantics || typedDurationSemantics || typedRoleSemantics || (typedCapability
      && !["set_stop_duration", "set_stop_role"].includes(row.type)
      ? {
        feedback_tier: typedCapability.feedback_tier,
        preview_executable: typedCapability.preview_executable,
        evaluated_repair: typedCapability.evaluated_repair,
        blocking_codes: typedCapability.blocking_code ? [typedCapability.blocking_code] : [],
      }
      : legacyCapability?.enabled === true && legacyCapability.preview_executable === true
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : legacyCapability?.enabled === false && legacyCapability.status === "unsupported_optimizer_mapping"
          ? { feedback_tier: "draft_only", preview_executable: false, evaluated_repair: false,
            blocking_codes: [legacyCapability.status] }
        : mapCapability?.enabled === true && mapCapability.preview_executable === true
          ? isMapDraft(state.session?.draft || [])
            ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
            : { feedback_tier: "draft_only", preview_executable: false, evaluated_repair: false,
              blocking_codes: ["map_stop_requires_separate_draft"] }
        : mapCapability?.enabled === true && mapCapability.preview_executable === false
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: ["full_evaluation_not_supported"],
          }
          : null);
    const expectedChangedAttributes = row.type === "set_attribute_constraint"
      ? [String(draftOperation.parameters?.attribute || "")]
      : changedAttributes[row.type] || [];
    if (!expected
        || row.feedback_tier !== expected.feedback_tier
        || row.preview_executable !== expected.preview_executable
        || row.evaluated_repair !== expected.evaluated_repair
        || !exactStringArray(row.blocking_codes, expected.blocking_codes)
        || !exactStringArray(row.changed_attributes, expectedChangedAttributes)) return null;
  }
  const evaluatedCount = value.operations.filter((row) => row.preview_executable).length;
  const draftOnlyCount = value.operations.length - evaluatedCount;
  const blockingCodes = [...new Set(value.operations.flatMap((row) => row.blocking_codes))];
  const combinationBlocker = draftCombinationBlocker(draft);
  if (combinationBlocker) blockingCodes.push(combinationBlocker);
  if (value.summary.evaluated_executable_count !== evaluatedCount
      || value.summary.draft_only_count !== draftOnlyCount
      || value.summary.can_run_evaluated_preview !== (
        value.operations.length > 0
          && evaluatedCount === value.operations.length
          && blockingCodes.length === 0
      )
      || !exactStringArray(value.summary.blocking_codes, blockingCodes)) return null;
  return value;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  ).join(",")}}`;
}

function sameJson(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function previewStateForSession(session = state.session) {
  const proposal = session?.proposal;
  if (proposal?.schema_version === "draft-preview-v1"
      && (proposal.state === "eligible" || (proposal.edit_review && localEditMatchesTrip(proposal)))) {
    return "PREVIEW_DATA_READY";
  }
  if (proposal?.schema_version === "draft-preview-v1" && proposal.state === "ineligible") {
    return "PREVIEW_INELIGIBLE";
  }
  if (proposal?.schema_version === "draft-preview-v1") {
    if (proposal.state === "blocked") return "PREVIEW_BLOCKED";
    if (proposal.state === "not_evaluated") return "PREVIEW_NOT_EVALUATED";
    if (proposal.state === "failed") return "PREVIEW_FAILED";
  }
  return "PARENT_RENDERED";
}

function syncPreviewRuntimeFromSession({ invalidate = true } = {}) {
  if (invalidate) state.previewRuntime.epoch += 1;
  state.previewRuntime.status = previewStateForSession();
  state.previewRuntime.requestId = state.session?.proposal?.compiled_request?.source_request_id || null;
  state.previewRuntime.message = null;
  state.previewRuntime.diagnostic = null;
}

function previewRequestIsCurrent(epoch, expected) {
  return epoch === state.previewRuntime.epoch
    && state.session?.session_id === expected.session_id
    && state.session?.trip_id === expected.trip_id
    && state.session?.run_id === expected.run_id
    && state.session?.revision === expected.revision
    && state.session?.accepted_plan_id === expected.accepted_plan_id
    && sameJson(state.session?.draft, expected.draft)
    && sameJson(state.session?.permission_decisions, expected.permission_decisions)
    && state.session?.conversation_id === expected.conversation_id
    && (!expected.replaySession || sameJson(state.session, expected.replaySession));
}

function draftHashRecords(draft) {
  return draft.map((operation) => ({
    operation_id: operation.operation_id,
    type: operation.type,
    target: operation.target,
    parameters: operation.parameters,
    source: operation.source,
    evidence_refs: operation.evidence_refs,
  }));
}

async function computedDraftContentHash(draft) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function") return null;
  const bytes = new TextEncoder().encode(canonicalJson({ operations: draftHashRecords(draft) }));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

const STABLE_FLOAT_FIELDS = new Set([
  "from_minutes", "to_minutes", "accounting_from_minutes", "accounting_to_minutes",
  "delta_minutes", "cost", "weighted_edit_cost", "configured_default_visit_minutes",
  "configured_day_start_minute", "duration_minutes", "incoming_travel_minutes",
  "base_change_cost", "road_arrival_minute", "opening_start_minute", "opening_end_minute",
  "opening_wait_minutes", "required_window_wait_minutes", "service_start_minute",
  "visit_minutes", "visit_duration_minutes", "departure_minute", "latest_departure_overrun_minutes",
  "distance_m", "duration_s", "preservation_rate", "weather_risk_delta", "weather_risk", "source_confidence",
  "base_change_weight", "strength_multiplier", "delta_scale", "default_visit_minutes",
]);
const STABLE_FLOAT_OBJECTS = new Set(["metrics", "constraint_strength_weights", "change_type_weights", "schedule_metrics"]);

function pythonStableJson(value, parentKey = null, assessmentSection = null) {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const assessmentFloat = (assessmentSection === "weather"
      && ["mean", "total", "reference_mean", "mean_change"].includes(parentKey))
      || (assessmentSection === "preservation" && parentKey === "rate")
      || (assessmentSection === "edit_cost" && parentKey === "weighted");
    if (assessmentFloat || STABLE_FLOAT_OBJECTS.has(parentKey) || STABLE_FLOAT_FIELDS.has(parentKey)) {
      return Number.isInteger(value) ? `${value}.0` : String(value);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => pythonStableJson(item, parentKey, assessmentSection));
    return items.includes(null) ? null : `[${items.join(",")}]`;
  }
  if (!value || typeof value !== "object") return null;
  const fields = [];
  for (const key of Object.keys(value).sort()) {
    // Guide-reference durations are integer metadata, unlike itinerary-stop durations.
    const scopeKey = parentKey === "destination_places" && key === "visit_duration_minutes"
      ? null : STABLE_FLOAT_OBJECTS.has(parentKey) ? parentKey : key;
    const section = value.schema_version === "plan-assessment-v1" ? key : assessmentSection;
    const serialized = pythonStableJson(value[key], scopeKey, section);
    if (serialized === null) return null;
    fields.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return `{${fields.join(",")}}`;
}

async function computedStableContentHash(value) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function") return null;
  const serialized = pythonStableJson(value);
  if (serialized === null) return null;
  const bytes = new TextEncoder().encode(serialized);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function computedRoleProposalIntegrityDigest(value) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function"
      || typeof state.token !== "string" || !state.token) return null;
  const payload = { ...value };
  delete payload.role_proposal_integrity;
  const serialized = pythonStableJson(payload);
  if (serialized === null) return null;
  const encoder = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(state.token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await globalThis.crypto.subtle.sign(
    "HMAC", key, encoder.encode(serialized),
  );
  return [...new Uint8Array(digest)]
    .map((item) => item.toString(16).padStart(2, "0"))
    .join("");
}

async function normalizeRoleProposalIntegrity(value, proposal) {
  if (!exactKeys(value, ["schema_version", "algorithm", "digest"])
      || value.schema_version !== "evaluated-role-proposal-integrity-v1"
      || value.algorithm !== "hmac-sha256-session-token-v1"
      || typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) return null;
  const digest = await computedRoleProposalIntegrityDigest(proposal);
  return digest !== null && digest === value.digest ? value : null;
}

function canonicalDurationConstraint(value) {
  if (!exactKeys(value, ["mode", "preferred_minutes", "minimum_minutes", "maximum_minutes"])) return null;
  const {mode, preferred_minutes: preferred, minimum_minutes: minimum, maximum_minutes: maximum} = value;
  const minutes = number => Number.isInteger(number) && number >= 15 && number <= 480;
  const valid = mode === "exact" ? minutes(preferred) && minimum === preferred && maximum === preferred
    : mode === "preferred" ? minutes(preferred) && minimum === null && maximum === null
      : mode === "minimum" ? preferred === null && minutes(minimum) && maximum === null
        : mode === "maximum" ? preferred === null && minimum === null && minutes(maximum)
          : mode === "range" && preferred === null && minutes(minimum) && minutes(maximum) && minimum <= maximum;
  return valid ? {mode, preferred_minutes: preferred, minimum_minutes: minimum, maximum_minutes: maximum} : null;
}

function durationContainsMinutes(constraint, minutes) {
  const value = canonicalDurationConstraint(constraint);
  return Boolean(value && Number.isInteger(minutes) && minutes >= 15 && minutes <= 480
    && (value.mode !== "exact" || minutes === value.preferred_minutes)
    && (value.minimum_minutes === null || minutes >= value.minimum_minutes)
    && (value.maximum_minutes === null || minutes <= value.maximum_minutes));
}

function durationRuleSatisfaction(actual, required) {
  const observed = canonicalDurationConstraint(actual);
  if (!observed || observed.mode !== "exact") return "unavailable";
  return durationContainsMinutes(required, observed.preferred_minutes) ? "satisfied" : "unsatisfied";
}

function validLocalClock(value) {
  return value === null || (typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value));
}

function localClockMinute(value) {
  if (!validLocalClock(value) || value === null) return null;
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function canonicalTimeWindowParameters(value) {
  if (!exactKeys(value, ["earliest_arrival", "latest_departure"])) return null;
  const earliest = value.earliest_arrival;
  const latest = value.latest_departure;
  if (!validLocalClock(earliest) || !validLocalClock(latest)
      || (earliest === null && latest === null)
      || (earliest !== null && latest !== null
        && localClockMinute(earliest) > localClockMinute(latest))) return null;
  return { earliest_arrival: earliest, latest_departure: latest };
}

function canonicalTimeWindowConstraint(value) {
  if (!exactKeys(value, [
    "schema_version", "earliest_arrival", "latest_departure",
    "early_arrival_policy", "latest_departure_semantics",
  ])) return null;
  const parameters = canonicalTimeWindowParameters({
    earliest_arrival: value.earliest_arrival,
    latest_departure: value.latest_departure,
  });
  if (!parameters
      || value.schema_version !== "stop-time-window-constraint-v1"
      || value.early_arrival_policy !== "wait_until_earliest_arrival"
      || value.latest_departure_semantics !== "departure_after_visit") return null;
  return { schema_version: value.schema_version, ...parameters,
    early_arrival_policy: value.early_arrival_policy,
    latest_departure_semantics: value.latest_departure_semantics };
}

function timeWindowConstraintFromParameters(value) {
  const parameters = canonicalTimeWindowParameters(value);
  return parameters ? {
    schema_version: "stop-time-window-constraint-v1",
    ...parameters,
    early_arrival_policy: "wait_until_earliest_arrival",
    latest_departure_semantics: "departure_after_visit",
  } : null;
}

function acceptedScheduleGeography(proposal) {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id
    && row.plan_id === proposal.parent_plan_id && row.content_hash === proposal.parent_plan_content_hash);
  if (!Array.isArray(plan?.stops?.features) || !Array.isArray(plan?.validated_legs?.features)) return null;
  const ids = plan.stops.features.map(feature => feature.properties?.stop_id);
  const days = [...new Set([...plan.stops.features, ...plan.validated_legs.features].map(feature => feature.properties?.day))]
    .sort((left, right) => left - right);
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length
      || !days.length || days.some(day => !Number.isInteger(day) || day < 1 || day > 21)) return null;
  return {plan, days};
}

async function normalizeDurationPlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "duration_changes",
  ])
      || value.schema_version !== "plan-diff-v2"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.duration_changes)
      || value.duration_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const acceptedGeo = acceptedScheduleGeography(proposal);
  if (!acceptedGeo) return null;
  const draftByTarget = new Map();
  for (const operation of draft) {
    const requested = canonicalDurationConstraint(operation.parameters?.duration);
    if (operation.type !== "set_stop_duration" || !requested || draftByTarget.has(operation.target)) return null;
    draftByTarget.set(operation.target, requested);
  }
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.duration_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_constraint", "to_constraint", "from_minutes", "to_minutes",
      "from_source", "to_source", "accounting_from_minutes", "accounting_to_minutes",
      "accounting_from_source", "accounting_to_source", "delta_minutes", "owner_strength", "cost",
    ])) return null;
    const requested = draftByTarget.get(change.stop_id);
    const fromConstraint = change.from_constraint === null
      ? null
      : canonicalDurationConstraint(change.from_constraint);
    const acceptedStop = acceptedGeo.plan.stops.features.find(
      (feature) => feature.properties?.stop_id === change.stop_id,
    )?.properties;
    if (!requested || change.day !== acceptedStop?.day || !sameJson(change.to_constraint, requested)
        || (change.from_constraint !== null && !fromConstraint)
        || !(change.from_minutes === null || (
          Number.isInteger(change.from_minutes) && change.from_minutes >= 15 && change.from_minutes <= 480
        ))
        || !durationContainsMinutes(requested, change.to_minutes)
        || !["unavailable", "visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(change.from_source)
        || change.to_source !== "visit_duration_minutes"
        || !Number.isFinite(change.accounting_from_minutes)
        || !Number.isFinite(change.accounting_to_minutes)
        || change.accounting_to_minutes !== change.to_minutes
        || !["configured_evaluator_default", "visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(change.accounting_from_source)
        || change.accounting_to_source !== "visit_duration_minutes"
        || !Number.isFinite(change.delta_minutes)
        || typeof acceptedStop?.ownership_strength !== "string" || change.owner_strength !== acceptedStop.ownership_strength
        || !Number.isFinite(change.cost) || change.cost < 0) return null;
    const rawUnavailable = change.from_source === "unavailable";
    if ((rawUnavailable && (change.from_minutes !== null || change.from_constraint !== null))
        || (!rawUnavailable && !Number.isFinite(change.from_minutes))
        || (fromConstraint && !durationContainsMinutes(fromConstraint, change.from_minutes))
        || (change.accounting_from_source === "configured_evaluator_default" && !rawUnavailable)
        || (change.accounting_from_source !== "configured_evaluator_default" && (
          rawUnavailable
            || change.accounting_from_source !== change.from_source
            || change.accounting_from_minutes !== change.from_minutes
        ))) return null;
    if (Math.abs(
      change.accounting_to_minutes - change.accounting_from_minutes - change.delta_minutes,
    ) > 1e-9) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    draftByTarget.delete(change.stop_id);
  }
  const expectedUnchanged = acceptedGeo.days.filter((day) => !affectedDays.has(day));
  if (draftByTarget.size !== 0 || !exactStringArray(value.unchanged_days, expectedUnchanged)
      || Math.abs(totalCost - value.weighted_edit_cost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

async function normalizeTimeWindowPlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "time_window_changes",
  ])
      || value.schema_version !== "plan-diff-v3"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.time_window_changes)
      || value.time_window_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const draftByTarget = new Map();
  for (const operation of draft) {
    const requested = timeWindowConstraintFromParameters(operation.parameters);
    if (operation.type !== "set_stop_time_window" || !requested || draftByTarget.has(operation.target)) return null;
    draftByTarget.set(operation.target, requested);
  }
  const acceptedGeo = acceptedScheduleGeography(proposal);
  if (!acceptedGeo) return null;
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.time_window_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_constraint", "to_constraint", "from_earliest_arrival",
      "to_earliest_arrival", "from_latest_departure", "to_latest_departure",
      "owner_strength", "cost",
    ])) return null;
    const requested = draftByTarget.get(change.stop_id);
    const fromConstraint = change.from_constraint === null
      ? null
      : canonicalTimeWindowConstraint(change.from_constraint);
    const toConstraint = canonicalTimeWindowConstraint(change.to_constraint);
    const acceptedStop = acceptedGeo.plan.stops.features.find(
      (feature) => feature.properties?.stop_id === change.stop_id,
    )?.properties;
    if (!requested || !toConstraint
        || change.day !== acceptedStop?.day
        || canonicalJson(toConstraint) !== canonicalJson(requested)
        || (change.from_constraint !== null && !fromConstraint)
        || change.from_earliest_arrival !== (fromConstraint?.earliest_arrival ?? null)
        || change.from_latest_departure !== (fromConstraint?.latest_departure ?? null)
        || change.to_earliest_arrival !== requested.earliest_arrival
        || change.to_latest_departure !== requested.latest_departure
        || typeof acceptedStop?.ownership_strength !== "string" || change.owner_strength !== acceptedStop.ownership_strength
        || !Number.isFinite(change.cost) || change.cost < 0) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    draftByTarget.delete(change.stop_id);
  }
  const expectedUnchanged = acceptedGeo.days.filter((day) => !affectedDays.has(day));
  if (draftByTarget.size !== 0 || !exactStringArray(value.unchanged_days, expectedUnchanged)
      || Math.abs(totalCost - value.weighted_edit_cost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

const EVALUATED_STOP_ROLES = ["attraction", "activity", "meal", "rest_stop", "scenic_stop"];
const ENDPOINT_STOP_ROLES = ["origin", "destination"];
const ROLE_SEMANTIC_SCOPE = {
  itinerary_role_semantics: "trip_specific_user_declared_use",
  place_identity_unchanged: true,
  place_categories_unchanged: true,
  route_schedule_effect: "none_for_supported_visit_roles",
  semantic_fit_claim: "unavailable",
  recommendation_claim: "unavailable",
};

async function normalizeRoleConstraintEvidence(value) {
  if (!exactKeys(value, [
    "schema_version", "parent_plan_id", "parent_plan_content_hash", "constraints", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-constraint-evidence-v1"
      || value.parent_plan_id !== state.session?.accepted_plan_id
      || value.parent_plan_content_hash !== state.workspace?.geography?.plans?.find(
        (plan) => plan.plan_id === state.session?.accepted_plan_id,
      )?.content_hash
      || !Array.isArray(value.constraints)) return null;
  const validStrengths = new Set([
    "locked", "booked", "hard", "strong", "soft", "weak", "preference",
  ]);
  const validRelations = new Set([
    "role", "itinerary_role", "role_equals", "set_role", "attribute:role",
  ]);
  const validRelaxation = new Set(["never", "explicit_only", "auto_with_penalty", "always"]);
  const acceptedStops = new Set((acceptedPlanTimeWindowTraceStops() || []).map((stop) => stop.stop_id));
  const seenIds = new Set();
  const roleByTarget = new Map();
  let priorSortKey = null;
  for (const constraint of value.constraints) {
    if (!exactKeys(constraint, [
      "constraint_id", "target_stop_id", "required_role", "strength", "scope", "relation",
      "relaxation_policy", "permission_semantics",
    ])
        || typeof constraint.constraint_id !== "string" || !constraint.constraint_id
        || constraint.constraint_id.length > 128 || seenIds.has(constraint.constraint_id)
        || !acceptedStops.has(constraint.target_stop_id)
        || !TYPED_EDIT_VOCABULARIES.stop_roles.includes(constraint.required_role)
        || !validStrengths.has(constraint.strength)
        || !["stop", "poi"].includes(constraint.scope)
        || !validRelations.has(constraint.relation)
        || !validRelaxation.has(constraint.relaxation_policy)) return null;
    const explicit = ["locked", "booked", "hard"].includes(constraint.strength)
      || ["never", "explicit_only"].includes(constraint.relaxation_policy);
    if (constraint.permission_semantics !== (
      explicit ? "explicit_permission_required_for_mismatch" : "weighted_mismatch_allowed"
    )) return null;
    const priorRole = roleByTarget.get(constraint.target_stop_id);
    const sortKey = `${constraint.target_stop_id}\u0000${constraint.constraint_id}`;
    if ((priorRole !== undefined && priorRole !== constraint.required_role)
        || (priorSortKey !== null && sortKey <= priorSortKey)) return null;
    roleByTarget.set(constraint.target_stop_id, constraint.required_role);
    seenIds.add(constraint.constraint_id);
    priorSortKey = sortKey;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

function roleConstraintStrength(evidence, stopId, costPolicy) {
  let result = "";
  for (const constraint of evidence.constraints.filter((row) => row.target_stop_id === stopId)) {
    if (costPolicy.constraint_strength_weights[constraint.strength]
        >= costPolicy.constraint_strength_weights[result]) result = constraint.strength;
  }
  return result;
}

async function normalizeRolePlanDiff(value, proposal, draft) {
  if (!exactKeys(value, [
    "diff_id", "parent_plan_id", "child_plan_id", "added_stops", "deleted_stops",
    "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes",
    "unchanged_days", "weighted_edit_cost", "schema_version", "role_changes",
  ])
      || value.schema_version !== "plan-diff-v4"
      || value.diff_id !== proposal.diff_id
      || value.parent_plan_id !== proposal.parent_plan_id
      || value.child_plan_id !== proposal.child_plan_id
      || !["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"]
        .every((key) => Array.isArray(value[key]) && value[key].length === 0)
      || !Array.isArray(value.role_changes) || value.role_changes.length !== draft.length
      || !Number.isFinite(value.weighted_edit_cost) || value.weighted_edit_cost < 0) return null;
  const requestedByTarget = new Map();
  for (const operation of draft) {
    const role = operation.parameters?.role;
    if (operation.type !== "set_stop_role" || !EVALUATED_STOP_ROLES.includes(role)
        || requestedByTarget.has(operation.target)) return null;
    requestedByTarget.set(operation.target, role);
  }
  const acceptedPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const acceptedStops = acceptedPlanTimeWindowTraceStops();
  const roleConstraintEvidence = await normalizeRoleConstraintEvidence(
    state.workspace?.role_constraint_evidence,
  );
  const roleCostPolicy = normalizeRoleCostPolicy({
    base_change_cost: 0.25,
    formula: "base_times_role_scoped_strength_weight",
    constraint_strength_weights: {
      "": 1, locked: 1000, booked: 500, hard: 100, strong: 50,
      soft: 10, weak: 5, preference: 1, test_only: 0,
    },
  });
  if (!roleConstraintEvidence || !roleCostPolicy) return null;
  const dayByStop = new Map((acceptedStops || []).map((stop) => [stop.stop_id, stop.day]));
  const affectedDays = new Set();
  let totalCost = 0;
  for (const change of value.role_changes) {
    if (!exactKeys(change, [
      "stop_id", "day", "from_role", "to_role", "from_source", "to_source",
      "owner_strength", "cost",
    ])) return null;
    const requested = requestedByTarget.get(change.stop_id);
    const feature = acceptedPlan?.stops?.features?.find(
      (candidate) => candidate.properties?.stop_id === change.stop_id,
    );
    const parentRole = feature?.properties?.itinerary_role ?? null;
    const parentSource = feature?.properties?.itinerary_role_source;
    if (!requested || change.day !== dayByStop.get(change.stop_id)
        || change.from_role !== parentRole || change.to_role !== requested
        || change.from_source !== (parentRole === null ? "unavailable" : "user_declared_itinerary_role")
        || parentSource !== change.from_source
        || change.to_source !== "user_declared_itinerary_role") return null;
    const ownerStrength = roleConstraintStrength(
      roleConstraintEvidence, change.stop_id, roleCostPolicy,
    );
    const targetConstraints = roleConstraintEvidence.constraints.filter(
      (constraint) => constraint.target_stop_id === change.stop_id,
    );
    if (targetConstraints.some((constraint) => (
      constraint.permission_semantics === "explicit_permission_required_for_mismatch"
        && constraint.required_role !== change.to_role
    ))
        || change.owner_strength !== ownerStrength
        || change.cost !== roleCostPolicy.base_change_cost
          * roleCostPolicy.constraint_strength_weights[ownerStrength]) return null;
    affectedDays.add(change.day);
    totalCost += change.cost;
    requestedByTarget.delete(change.stop_id);
  }
  const allDays = [...new Set((acceptedStops || []).map((stop) => stop.day))];
  const unchangedDays = allDays.filter((day) => !affectedDays.has(day));
  if (requestedByTarget.size !== 0 || !exactStringArray(value.unchanged_days, unchangedDays)
      || Math.abs(value.weighted_edit_cost - totalCost) > 1e-9) return null;
  const hash = await computedStableContentHash(value);
  if (hash === null || hash !== proposal.diff_content_hash
      || proposal.diff_identity.content_hash !== hash) return null;
  return value;
}

function durationScheduleMetricKeys() {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id);
  const eveningDays = new Set((plan?.stops?.features || [])
    .filter(row => row.properties.evening_visit === true).map(row => row.properties.day));
  const keys = [
    "route_required_leg_count", "route_present_leg_count", "route_road_validated_leg_count",
    "route_fallback_leg_count", "route_missing_leg_count",
  ];
  for (const { day } of acceptedScheduleDays()) {
    for (const metric of ["travel", "visit", "waiting", "total", "limit", "slack", "overrun"]) {
      keys.push(`day_${day}_${metric}_minutes`);
    }
    if (eveningDays.has(day)) keys.push(`day_${day}_break_minutes`);
  }
  return keys;
}

function normalizeDurationCostPolicy(value) {
  const expectedWeights = {
    "": 1,
    locked: 1000,
    booked: 500,
    hard: 100,
    strong: 50,
    soft: 10,
    weak: 5,
    preference: 1,
    test_only: 0,
  };
  if (!exactKeys(value, ["base_change_cost", "formula", "constraint_strength_weights"])
      || value.base_change_cost !== 0.25
      || value.formula !== "base_times_strength_weight_times_max_1_abs_delta_minutes_over_60"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([name, weight]) => value.constraint_strength_weights[name] === weight,
      )) return null;
  return value;
}

function durationDiffMatchesCostPolicy(planDiff, policy) {
  if (!policy) return false;
  let total = 0;
  for (const change of planDiff.duration_changes) {
    const weight = policy.constraint_strength_weights[change.owner_strength];
    if (!Number.isFinite(weight)) return false;
    const expectedCost = policy.base_change_cost * weight
      * Math.max(1, Math.abs(change.delta_minutes) / 60);
    if (Math.abs(change.cost - expectedCost) > 1e-9) return false;
    total += expectedCost;
  }
  return Math.abs(total - planDiff.weighted_edit_cost) <= 1e-9;
}

async function normalizeScheduleAccounting(
  value, { evaluatorVersion, routeMatrixId, planId, planContentHash, routeValidation },
) {
  const allowedBlockingCodes = new Set(["opening_window_missed", "day_time_exceeded"]);
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "plan_id", "plan_content_hash", "route_matrix_id",
    "status", "blocking_codes", "missing_opening_window_stop_ids", "modeled_components",
    "unavailable_components", "metrics", "content_hash",
  ])
      || value.schema_version !== "evaluated-schedule-accounting-v1"
      || value.evaluator_version !== evaluatorVersion
      || value.plan_id !== planId || value.plan_content_hash !== planContentHash
      || value.route_matrix_id !== routeMatrixId
      || !["failed", "incomplete_evidence", "passed"].includes(value.status)
      || !Array.isArray(value.blocking_codes)
      || !value.blocking_codes.every((code) => allowedBlockingCodes.has(code))
      || new Set(value.blocking_codes).size !== value.blocking_codes.length
      || !Array.isArray(value.missing_opening_window_stop_ids)
      || !value.missing_opening_window_stop_ids.every((stopId) => typeof stopId === "string" && stopId)
      || !exactStringArray(
        value.missing_opening_window_stop_ids,
        [...value.missing_opening_window_stop_ids].sort(),
      )
      || !exactStringArray(value.modeled_components, [
        "road_travel", "visit_duration", "opening_wait_when_window_available", "day_limit",
      ])
      || !exactStringArray(value.unavailable_components, [
        "parking_dropoff", "walking_transfer", "queue_wait", "service_buffer",
      ])
      || !exactKeys(value.metrics, durationScheduleMetricKeys())
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.route_required_leg_count !== routeValidation.required_leg_count
      || value.metrics.route_present_leg_count !== routeValidation.present_leg_count
      || value.metrics.route_road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.metrics.route_fallback_leg_count !== routeValidation.fallback_leg_count
      || value.metrics.route_missing_leg_count !== routeValidation.missing_leg_count) return null;
  const expectedStatus = value.blocking_codes.length
    ? "failed"
    : value.missing_opening_window_stop_ids.length
      ? "incomplete_evidence"
      : "passed";
  if (value.status !== expectedStatus) return null;
  for (const { day } of acceptedScheduleDays()) {
    const travel = value.metrics[`day_${day}_travel_minutes`];
    const visit = value.metrics[`day_${day}_visit_minutes`];
    const waiting = value.metrics[`day_${day}_waiting_minutes`];
    const total = value.metrics[`day_${day}_total_minutes`];
    const limit = value.metrics[`day_${day}_limit_minutes`];
    const slack = value.metrics[`day_${day}_slack_minutes`];
    const overrun = value.metrics[`day_${day}_overrun_minutes`];
    const breaks = value.metrics[`day_${day}_break_minutes`] ?? 0;
    if (Math.abs(total - travel - visit - waiting - breaks) > 1e-8
        || Math.abs(slack - Math.max(0, limit - total)) > 1e-8
        || Math.abs(overrun - Math.max(0, total - limit)) > 1e-8) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

async function normalizeDurationScheduleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "duration_cost_policy", "affected_days", "target_stop_ids", "parent", "child", "content_hash",
  ])
      || value.schema_version !== "evaluated-duration-schedule-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || !normalizeDurationCostPolicy(value.duration_cost_policy)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash",
      ])) return null;
  const changes = planDiff.duration_changes;
  const affectedDays = [...new Set(changes.map((change) => change.day))].sort((left, right) => left - right);
  const targetStopIds = changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)) return null;
  for (const change of changes) {
    if (change.accounting_from_source === "configured_evaluator_default"
        && change.accounting_from_minutes !== value.configured_default_visit_minutes) return null;
  }
  if (!durationDiffMatchesCostPolicy(planDiff, value.duration_cost_policy)) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
  };
  const parent = await normalizeScheduleAccounting(value.parent, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const child = await normalizeScheduleAccounting(value.child, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parent || !child
      || !exactStringArray(parent.missing_opening_window_stop_ids, child.missing_opening_window_stop_ids)) return null;
  const deltaByDay = new Map();
  for (const change of changes) {
    deltaByDay.set(change.day, (deltaByDay.get(change.day) || 0) + change.delta_minutes);
  }
  for (const { day } of acceptedScheduleDays()) {
    const parentMetrics = parent.metrics;
    const childMetrics = child.metrics;
    const delta = deltaByDay.get(day) || 0;
    for (const name of ["travel", "limit", "break"]) {
      if (childMetrics[`day_${day}_${name}_minutes`] !== parentMetrics[`day_${day}_${name}_minutes`]) return null;
    }
    const waitingDelta = childMetrics[`day_${day}_waiting_minutes`]
      - parentMetrics[`day_${day}_waiting_minutes`];
    if (Math.abs(
      childMetrics[`day_${day}_visit_minutes`] - parentMetrics[`day_${day}_visit_minutes`] - delta,
    ) > 1e-8 || Math.abs(
      childMetrics[`day_${day}_total_minutes`] - parentMetrics[`day_${day}_total_minutes`]
        - delta - waitingDelta,
    ) > 1e-8) return null;
  }
  for (const key of durationScheduleMetricKeys().filter((name) => name.startsWith("route_"))) {
    if (parent.metrics[key] !== child.metrics[key]) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || identity.content_hash !== hash
      || identity.evaluator_version !== value.evaluator_version
      || identity.route_matrix_id !== value.route_matrix_id
      || identity.parent_plan_id !== proposal.parent_plan_id
      || identity.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || identity.child_plan_id !== proposal.child_plan_id
      || identity.child_plan_content_hash !== proposal.child_plan_content_hash
      || identity.certificate_id !== proposal.certificate_id
      || identity.certificate_content_hash !== proposal.certificate_content_hash) return null;
  return value;
}

async function normalizeDirectCertificateRecord(record, proposal, evidence = null) {
  // Order edits have no schedule envelope; their full record is still hash/identity bound.
  evidence ||= {evaluator_version: record?.evaluator_version,
    failure_codes: repairCertificateFailureCodes(proposal),
    warning_codes: (record?.warnings || []).map(finding => finding?.code), schedule_metrics: {}};
  if (!exactKeys(record, [
    "certificate_id", "evaluation_id", "plan_id", "source_run_id", "plan_content_hash",
    "evaluator_version", "artifact_grounding_status", "hard_feasibility_status",
    "evaluation_status", "comparison_eligibility", "eligible", "reward_eligibility",
    "failures", "warnings", "failure_count", "warning_count", "blocking_warning_count",
    "nonblocking_warning_count", "metrics", "route_validation", "evaluated_at",
    "schema_version", "content_hash",
  ]) || record.schema_version !== "plan-evaluation-certificate-v1"
      || record.certificate_id !== proposal.certificate_id
      || record.evaluation_id !== proposal.certificate_id
      || record.plan_id !== proposal.child_plan_id
      || record.plan_content_hash !== proposal.child_plan_content_hash
      || record.content_hash !== proposal.certificate_content_hash
      || record.content_hash !== proposal.certificate_identity.content_hash
      || record.evaluator_version !== evidence.evaluator_version
      || record.artifact_grounding_status !== proposal.evidence.artifact_grounding_status
      || record.hard_feasibility_status !== proposal.evidence.hard_feasibility_status
      || record.evaluation_status !== proposal.evaluation_status
      || record.comparison_eligibility !== proposal.eligibility
      || record.eligible !== (proposal.eligibility === "eligible")
      || record.reward_eligibility !== record.eligible
      || typeof record.source_run_id !== "string" || !record.source_run_id
      || !Array.isArray(record.failures) || !Array.isArray(record.warnings)
      || record.failure_count !== record.failures.length || record.warning_count !== record.warnings.length
      || record.blocking_warning_count !== record.failure_count
      || record.nonblocking_warning_count !== record.warning_count
      || !exactStringArray(record.failures.map((finding) => finding?.code), evidence.failure_codes)
      || !exactStringArray(record.warnings.map((finding) => finding?.code), evidence.warning_codes)
      || !record.metrics || !Object.values(record.metrics).every(Number.isFinite)
      || Object.entries(evidence.schedule_metrics).some(([key, value]) => record.metrics[key] !== value)
      || !sameJson(record.route_validation, proposal.route_validation)
      || typeof record.evaluated_at !== "string" || !Number.isFinite(Date.parse(record.evaluated_at))) return null;
  const payload = {...record};
  delete payload.content_hash;
  return await computedStableContentHash(payload) === record.content_hash ? record : null;
}

async function normalizeCertificateScheduleEvidence(value, proposal, scheduleImpact) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-duration-certificate-schedule-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== scheduleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || !Array.isArray(value.warning_codes)
      || !value.warning_codes.every((code) => typeof code === "string" && code)
      || !Array.isArray(value.failure_codes)
      || !value.failure_codes.every((code) => typeof code === "string" && code)
      || !exactKeys(value.schedule_metrics, [
        ...durationScheduleMetricKeys(), "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.schedule_metrics).every((metric) => Number.isFinite(metric) && metric >= 0)) return null;
  if (!await normalizeDirectCertificateRecord(value.certificate_record, proposal, value)) return null;
  const child = scheduleImpact.child;
  for (const [name, metric] of Object.entries(child.metrics)) {
    if (value.schedule_metrics[name] !== metric) return null;
  }
  const missingCount = child.missing_opening_window_stop_ids.length;
  const expectedWarnings = missingCount > 0 ? ["opening_window_evidence_missing"] : [];
  const expectedFailures = repairCertificateFailureCodes(proposal);
  if (expectedFailures === null
      || !child.blocking_codes.every((code) => expectedFailures.includes(code))) return null;
  const expectedEvaluation = expectedFailures.length
    ? "FAILED"
    : child.status === "incomplete_evidence"
      ? "PASSED_WITH_WARNINGS"
      : "PASSED";
  const expectedEligibility = expectedFailures.length ? "ineligible" : "eligible";
  if (value.schedule_metrics.schedule_missing_opening_window_count !== missingCount
      || !exactStringArray(value.warning_codes, expectedWarnings)
      || !exactStringArray(value.failure_codes, expectedFailures)
      || value.evaluation_status !== expectedEvaluation
      || value.comparison_eligibility !== expectedEligibility
      || proposal.state !== expectedEligibility
      || proposal.eligibility !== expectedEligibility
      || proposal.decision_eligible !== (expectedEligibility === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (expectedEligibility === "eligible")
      || proposal.acceptance_blocking_code !== (expectedEligibility === "eligible" ? null : "proposal_not_eligible")
      || proposal.repair.certificate.failure_count !== value.failure_codes.length) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

function normalizeTimeWindowCostPolicy(value) {
  const expectedWeights = {
    "": 1,
    locked: 1000,
    booked: 500,
    hard: 100,
    strong: 50,
    soft: 10,
    weak: 5,
    preference: 1,
    test_only: 0,
  };
  if (!exactKeys(value, ["base_change_cost", "formula", "constraint_strength_weights"])
      || value.base_change_cost !== 0.25
      || value.formula !== "base_times_strength_weight"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([name, weight]) => value.constraint_strength_weights[name] === weight,
      )) return null;
  return value;
}

function timeWindowDiffMatchesCostPolicy(planDiff, policy) {
  if (!policy) return false;
  let total = 0;
  for (const change of planDiff.time_window_changes) {
    const weight = policy.constraint_strength_weights[change.owner_strength];
    if (!Number.isFinite(weight)) return false;
    const expectedCost = policy.base_change_cost * weight;
    if (Math.abs(change.cost - expectedCost) > 1e-9) return false;
    total += expectedCost;
  }
  return Math.abs(total - planDiff.weighted_edit_cost) <= 1e-9;
}

// Both time windows and role edits reuse the accepted route. A map insertion
// can add full runtime identifiers among the original cached road segments.
function scheduleQueryMatchesSource(hash, source) {
  if (typeof hash !== "string") return false;
  if (source === "cached_osrm_route_geometry") return /^[0-9a-f]{16}$/.test(hash);
  return ["runtime_osrm_geojson", "runtime_ors_geojson"].includes(source) && /^[0-9a-f]{64}$/.test(hash);
}

function normalizeTimeWindowRouteEvidence(value, routeValidation) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const geographicLegs = [...(parentPlan?.validated_legs?.features || [])].sort(
    (left, right) => left.properties?.leg_index - right.properties?.leg_index,
  );
  if (!Array.isArray(value)
      || value.length !== routeValidation.required_leg_count
      || geographicLegs.length !== routeValidation.required_leg_count) return null;
  const seen = new Set();
  for (const [index, row] of value.entries()) {
    const properties = geographicLegs[index]?.properties;
    const key = `${row?.day}:${row?.origin_id}:${row?.destination_id}`;
    if (!exactKeys(row, [
      "day", "origin_id", "destination_id", "duration_minutes", "query_hash",
      "road_validated", "fallback_used",
    ])
        || !Number.isInteger(row.day) || row.day <= 0
        || typeof row.origin_id !== "string" || !row.origin_id
        || typeof row.destination_id !== "string" || !row.destination_id
        || !Number.isFinite(row.duration_minutes) || row.duration_minutes <= 0
        || !scheduleQueryMatchesSource(row.query_hash, properties?.geometry_source)
        || row.road_validated !== true || row.fallback_used !== false
        || seen.has(key)
        || properties?.day !== row.day
        || properties?.origin_id !== row.origin_id
        || properties?.destination_id !== row.destination_id
        || properties?.road_validated !== true || properties?.fallback_used !== false
        || !Number.isFinite(properties?.duration_s)
        || Math.abs(row.duration_minutes - properties.duration_s / 60) > 1e-8) return null;
    seen.add(key);
  }
  return value;
}

function acceptedPlanTimeWindowTraceStops() {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  const path = [...(parentPlan?.route_path?.features || [])].sort(
    (left, right) => left.properties?.occurrence_index - right.properties?.occurrence_index,
  );
  const stopFeatures = new Map((parentPlan?.stops?.features || []).map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const sequenceByDay = new Map();
  const stops = [];
  for (const feature of path) {
    const properties = feature?.properties;
    if (properties?.selected_stop !== true) continue;
    const stopProperties = stopFeatures.get(properties.node_id)?.properties;
    const day = properties.arrival_day ?? (
      properties.occurrence_index === 0 && properties.departure_day === stopProperties?.day
        ? properties.departure_day : null
    );
    if (typeof properties.node_id !== "string" || !properties.node_id
        || !Number.isInteger(day) || day <= 0) return null;
    const visitMinutes = stopProperties?.visit_duration_minutes;
    const visitSource = stopProperties?.visit_duration_source;
    const visitMissing = visitMinutes === null;
    // A route-only map waypoint is driven through: the server keeps its real 0 minutes.
    const passThrough = visitMinutes === 0
      && stopProperties?.inspector_metadata?.source_list === "confirmed_map_interaction"
      && stopProperties?.inspector_metadata?.duration_constraint === null;
    if ((!visitMissing && (
      !Number.isFinite(visitMinutes) || (!passThrough && (visitMinutes < 15 || visitMinutes > 480))
        || !["visit_duration_minutes", "duration_minutes", "service_minutes", "dwell_minutes"].includes(visitSource)
    )) || (visitMissing && visitSource !== "unavailable")) return null;
    const sequenceIndex = sequenceByDay.get(day) || 0;
    stops.push({
      stop_id: properties.node_id,
      day,
      sequence_index: sequenceIndex,
      visit_duration_minutes: visitMinutes,
      visit_duration_source: visitSource,
    });
    sequenceByDay.set(day, sequenceIndex + 1);
  }
  const stopUniverse = new Set((parentPlan?.stops?.features || []).map(
    (feature) => feature.properties?.stop_id,
  ));
  if (!stops.length || stopUniverse.size !== stops.length
      || stops.some((stop) => !stopUniverse.has(stop.stop_id))) return null;
  return stops;
}

function normalizeTimeWindowTrace(
  value, configuredDefaultVisitMinutes, { expected, incoming, expectedRoadArrival } = {},
) {
  if (!exactKeys(value, [
    "stop_id", "day", "sequence_index", "incoming_origin_id", "incoming_travel_minutes",
    "incoming_route_query_hash", "road_arrival_minute", "opening_start_minute",
    "opening_end_minute", "opening_wait_minutes", "opening_window_source", "time_window_constraint",
    "time_window_source", "required_window_wait_minutes", "service_start_minute",
    "visit_minutes", "visit_duration_source", "departure_minute",
    "latest_departure_status", "latest_departure_overrun_minutes", "failure_codes",
  ])
      || typeof value.stop_id !== "string" || !value.stop_id
      || !Number.isInteger(value.day) || value.day <= 0
      || !Number.isInteger(value.sequence_index) || value.sequence_index < 0
      || (incoming === null
        ? value.sequence_index !== 0 || value.incoming_origin_id !== null
          || value.incoming_travel_minutes !== 0 || value.incoming_route_query_hash !== null
        : typeof value.incoming_origin_id !== "string" || !value.incoming_origin_id
          || !Number.isFinite(value.incoming_travel_minutes) || value.incoming_travel_minutes <= 0
          || typeof value.incoming_route_query_hash !== "string"
          || !(/^[0-9a-f]{16}$/.test(value.incoming_route_query_hash)
            || (incoming && /^[0-9a-f]{64}$/.test(value.incoming_route_query_hash))))
      || !Number.isFinite(value.road_arrival_minute) || value.road_arrival_minute < 0
      || !validFiniteOrNull(value.opening_start_minute)
      || !validFiniteOrNull(value.opening_end_minute)
      || !validFiniteOrNull(value.opening_wait_minutes)
      || typeof value.opening_window_source !== "string" || !value.opening_window_source
      || !validFiniteOrNull(value.required_window_wait_minutes)
      || !Number.isFinite(value.service_start_minute) || value.service_start_minute < 0
      || !Number.isFinite(value.visit_minutes)
      || (value.visit_minutes === 0
        ? expected?.visit_duration_minutes !== 0
        : value.visit_minutes < 15 || value.visit_minutes > 480)
      || !Number.isFinite(value.departure_minute) || value.departure_minute < 0
      || !["not_set", "satisfied", "violated"].includes(value.latest_departure_status)
      || !validFiniteOrNull(value.latest_departure_overrun_minutes)
      || !Array.isArray(value.failure_codes)) return null;
  const openingMissing = value.opening_start_minute === null && value.opening_end_minute === null;
  if ((value.opening_start_minute !== null
      && (value.opening_start_minute < 0 || value.opening_start_minute >= 1440))
      || (value.opening_end_minute !== null
        && (value.opening_end_minute < 0 || value.opening_end_minute >= 1440))
      || (value.opening_start_minute !== null && value.opening_end_minute !== null
        && value.opening_start_minute > value.opening_end_minute)
      || (openingMissing && value.opening_wait_minutes !== null)
      || (!openingMissing && (
        !Number.isFinite(value.opening_wait_minutes) || value.opening_wait_minutes < 0
      ))
      || (openingMissing && value.opening_window_source !== "unavailable")
      || (!openingMissing && !value.opening_window_source.startsWith("plan_stop_fields:"))) return null;
  const expectedVisitMinutes = expected?.visit_duration_minutes === null
    ? configuredDefaultVisitMinutes
    : expected?.visit_duration_minutes;
  const expectedVisitSource = expected?.visit_duration_minutes === null
    ? "configured_evaluator_default"
    : expected?.visit_duration_source;
  if (expected && (
    value.stop_id !== expected.stop_id
      || value.day !== expected.day
      || value.sequence_index !== expected.sequence_index
      || value.visit_minutes !== expectedVisitMinutes
      || value.visit_duration_source !== expectedVisitSource
  )) return null;
  if (incoming && (
    value.incoming_origin_id !== incoming.origin_id
      || value.incoming_travel_minutes !== incoming.duration_minutes
      || value.incoming_route_query_hash !== incoming.query_hash
  )) return null;
  if (Number.isFinite(expectedRoadArrival)
      && Math.abs(value.road_arrival_minute - expectedRoadArrival) > 1e-8) return null;
  const expectedOpeningWait = value.opening_start_minute === null
    ? (openingMissing ? null : 0)
    : Math.max(0, value.opening_start_minute - value.road_arrival_minute);
  if (value.opening_wait_minutes !== expectedOpeningWait) return null;
  const constraint = value.time_window_constraint === null
    ? null
    : canonicalTimeWindowConstraint(value.time_window_constraint);
  if ((value.time_window_constraint !== null && !constraint)
      || value.time_window_source !== (constraint ? "trip_specific_user_constraint" : null)) return null;
  const afterOpening = value.road_arrival_minute + (value.opening_wait_minutes ?? 0);
  const earliestMinute = constraint ? localClockMinute(constraint.earliest_arrival) : null;
  const expectedRequiredWait = earliestMinute === null ? null : Math.max(0, earliestMinute - afterOpening);
  if (value.required_window_wait_minutes !== expectedRequiredWait
      || Math.abs(
        value.service_start_minute - afterOpening - (value.required_window_wait_minutes ?? 0),
      ) > 1e-8
      || Math.abs(value.departure_minute - value.service_start_minute - value.visit_minutes) > 1e-8) return null;
  const latestMinute = constraint ? localClockMinute(constraint.latest_departure) : null;
  const expectedOverrun = latestMinute === null
    ? null
    : Math.max(0, value.departure_minute - latestMinute);
  const expectedLatestStatus = latestMinute === null
    ? "not_set"
    : expectedOverrun > 0 ? "violated" : "satisfied";
  const expectedFailures = [];
  if (value.opening_end_minute !== null && value.service_start_minute > value.opening_end_minute) {
    expectedFailures.push("opening_window_missed");
  }
  if (expectedOverrun > 0) expectedFailures.push("stop_time_window_latest_departure_exceeded");
  if (value.latest_departure_status !== expectedLatestStatus
      || value.latest_departure_overrun_minutes !== expectedOverrun
      || !exactStringArray(value.failure_codes, expectedFailures)) return null;
  return value;
}

async function normalizeTimeWindowScheduleAccounting(
  value, {
    evaluatorVersion, routeMatrixId, planId, planContentHash, routeValidation,
    configuredDefaultVisitMinutes, configuredDayStartMinute, routeLegEvidence,
  },
) {
  const allowedBlockingCodes = new Set([
    "opening_window_missed", "stop_time_window_latest_departure_exceeded", "day_time_exceeded",
  ]);
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "plan_id", "plan_content_hash", "route_matrix_id",
    "status", "modeled_components", "unavailable_components", "blocking_codes",
    "missing_opening_window_stop_ids", "metrics", "stop_traces", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-schedule-accounting-v1"
      || value.evaluator_version !== evaluatorVersion
      || value.plan_id !== planId || value.plan_content_hash !== planContentHash
      || value.route_matrix_id !== routeMatrixId
      || !["failed", "incomplete_evidence", "passed"].includes(value.status)
      || !exactStringArray(value.modeled_components, [
        "road_travel", "visit_duration", "opening_wait_when_window_available",
        "required_time_window_wait", "required_latest_departure", "day_limit",
      ])
      || !exactStringArray(value.unavailable_components, [
        "parking_dropoff", "walking_transfer", "queue_wait", "service_buffer",
      ])
      || !Array.isArray(value.blocking_codes)
      || !value.blocking_codes.every((code) => allowedBlockingCodes.has(code))
      || new Set(value.blocking_codes).size !== value.blocking_codes.length
      || !Array.isArray(value.missing_opening_window_stop_ids)
      || !value.missing_opening_window_stop_ids.every((stopId) => typeof stopId === "string" && stopId)
      || !exactStringArray(
        value.missing_opening_window_stop_ids,
        [...value.missing_opening_window_stop_ids].sort(),
      )
      || !exactKeys(value.metrics, durationScheduleMetricKeys())
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.route_required_leg_count !== routeValidation.required_leg_count
      || value.metrics.route_present_leg_count !== routeValidation.present_leg_count
      || value.metrics.route_road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.metrics.route_fallback_leg_count !== routeValidation.fallback_leg_count
      || value.metrics.route_missing_leg_count !== routeValidation.missing_leg_count
      || !Array.isArray(value.stop_traces)) return null;
  const expectedStatus = value.blocking_codes.length
    ? "failed"
    : value.missing_opening_window_stop_ids.length ? "incomplete_evidence" : "passed";
  if (value.status !== expectedStatus) return null;
  const timelineStops = acceptedPlanTimeWindowTraceStops();
  if (!timelineStops) return null;
  if (value.stop_traces.length !== timelineStops.length) return null;
  const incomingByStop = new Map();
  const firstOriginByDay = new Map();
  const routeMinutesByDay = new Map();
  for (const leg of routeLegEvidence) {
    if (!firstOriginByDay.has(leg.day)) firstOriginByDay.set(leg.day, leg.origin_id);
    const key = `${leg.day}:${leg.destination_id}`;
    if (incomingByStop.has(key)) return null;
    incomingByStop.set(key, leg);
    routeMinutesByDay.set(
      leg.day, (routeMinutesByDay.get(leg.day) || 0) + leg.duration_minutes,
    );
  }
  const tracesByDay = new Map();
  const priorDepartureByDay = new Map();
  for (const [index, rawTrace] of value.stop_traces.entries()) {
    const expected = timelineStops[index];
    const startsAtStop = expected.sequence_index === 0
      && firstOriginByDay.get(expected.day) === expected.stop_id;
    const incoming = startsAtStop ? null : incomingByStop.get(`${expected.day}:${expected.stop_id}`);
    const expectedOrigin = expected.sequence_index === 0
      ? incoming?.origin_id
      : timelineStops[index - 1]?.stop_id;
    if (!startsAtStop && (!incoming || incoming.origin_id !== expectedOrigin)) return null;
    const expectedRoadArrival = (
      priorDepartureByDay.get(expected.day) ?? configuredDayStartMinute
    ) + (incoming?.duration_minutes ?? 0);
    const trace = normalizeTimeWindowTrace(rawTrace, configuredDefaultVisitMinutes, {
      expected, incoming, expectedRoadArrival,
    });
    if (!trace) return null;
    priorDepartureByDay.set(trace.day, trace.departure_minute);
    if (!tracesByDay.has(trace.day)) tracesByDay.set(trace.day, []);
    tracesByDay.get(trace.day).push(trace);
  }
  const missingOpeningFromTraces = value.stop_traces
    .filter((trace) => trace.opening_start_minute === null && trace.opening_end_minute === null)
    .map((trace) => trace.stop_id)
    .sort();
  if (missingOpeningFromTraces.length !== timelineStops.length
      || !exactStringArray(value.missing_opening_window_stop_ids, missingOpeningFromTraces)) return null;
  for (const { day } of acceptedScheduleDays()) {
    const travel = value.metrics[`day_${day}_travel_minutes`];
    const visit = value.metrics[`day_${day}_visit_minutes`];
    const waiting = value.metrics[`day_${day}_waiting_minutes`];
    const total = value.metrics[`day_${day}_total_minutes`];
    const limit = value.metrics[`day_${day}_limit_minutes`];
    const slack = value.metrics[`day_${day}_slack_minutes`];
    const overrun = value.metrics[`day_${day}_overrun_minutes`];
    const traces = tracesByDay.get(day) || [];
    const traceVisit = traces.reduce((sum, trace) => sum + trace.visit_minutes, 0);
    const traceWaiting = traces.reduce(
      (sum, trace) => sum + (trace.opening_wait_minutes ?? 0)
        + (trace.required_window_wait_minutes ?? 0),
      0,
    );
    const breaks = value.metrics[`day_${day}_break_minutes`] ?? 0;
    if (Math.abs(travel - (routeMinutesByDay.get(day) || 0)) > 1e-8
        || Math.abs(total - travel - visit - waiting - breaks) > 1e-8
        || Math.abs(slack - Math.max(0, limit - total)) > 1e-8
        || Math.abs(overrun - Math.max(0, total - limit)) > 1e-8
        || Math.abs(visit - traceVisit) > 1e-8
        || Math.abs(waiting - traceWaiting) > 1e-8) return null;
  }
  const expectedBlockingCodes = [];
  for (const { day } of acceptedScheduleDays()) {
    for (const trace of tracesByDay.get(day) || []) {
      for (const code of trace.failure_codes) {
        if (!expectedBlockingCodes.includes(code)) expectedBlockingCodes.push(code);
      }
    }
    if (value.metrics[`day_${day}_overrun_minutes`] > 0
        && !expectedBlockingCodes.includes("day_time_exceeded")) {
      expectedBlockingCodes.push("day_time_exceeded");
    }
  }
  if (!exactStringArray(value.blocking_codes, expectedBlockingCodes)) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

async function normalizeTimeWindowScheduleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "configured_day_start_minute", "route_leg_evidence", "time_window_cost_policy",
    "affected_days", "target_stop_ids", "parent", "child", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-schedule-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || value.configured_day_start_minute !== 540
      || !normalizeTimeWindowCostPolicy(value.time_window_cost_policy)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash",
      ])) return null;
  const changes = planDiff.time_window_changes;
  const affectedDays = [...new Set(changes.map((change) => change.day))].sort((left, right) => left - right);
  const targetStopIds = changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)
      || !timeWindowDiffMatchesCostPolicy(planDiff, value.time_window_cost_policy)) return null;
  const routeLegEvidence = normalizeTimeWindowRouteEvidence(
    value.route_leg_evidence, routeValidation,
  );
  if (!routeLegEvidence) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
    configuredDefaultVisitMinutes: value.configured_default_visit_minutes,
    configuredDayStartMinute: value.configured_day_start_minute,
    routeLegEvidence,
  };
  const parent = await normalizeTimeWindowScheduleAccounting(value.parent, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const child = await normalizeTimeWindowScheduleAccounting(value.child, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parent || !child
      || !exactStringArray(parent.missing_opening_window_stop_ids, child.missing_opening_window_stop_ids)) return null;
  const changeByTarget = new Map(changes.map((change) => [change.stop_id, change]));
  for (const [index, parentTrace] of parent.stop_traces.entries()) {
    const childTrace = child.stop_traces[index];
    const change = changeByTarget.get(parentTrace.stop_id);
    if (parentTrace.stop_id !== childTrace.stop_id
        || parentTrace.day !== childTrace.day
        || parentTrace.sequence_index !== childTrace.sequence_index
        || parentTrace.opening_start_minute !== childTrace.opening_start_minute
        || parentTrace.opening_end_minute !== childTrace.opening_end_minute
        || parentTrace.opening_window_source !== childTrace.opening_window_source
        || parentTrace.incoming_origin_id !== childTrace.incoming_origin_id
        || parentTrace.incoming_travel_minutes !== childTrace.incoming_travel_minutes
        || parentTrace.incoming_route_query_hash !== childTrace.incoming_route_query_hash
        || parentTrace.visit_minutes !== childTrace.visit_minutes
        || parentTrace.visit_duration_source !== childTrace.visit_duration_source
        || canonicalJson(parentTrace.time_window_constraint)
          !== canonicalJson(change ? change.from_constraint : childTrace.time_window_constraint)
        || canonicalJson(childTrace.time_window_constraint)
          !== canonicalJson(change ? change.to_constraint : parentTrace.time_window_constraint)) return null;
    if (parentTrace.sequence_index === 0) {
      if (parentTrace.road_arrival_minute !== childTrace.road_arrival_minute) return null;
    } else {
      const parentPrevious = parent.stop_traces[index - 1];
      const childPrevious = child.stop_traces[index - 1];
      if (Math.abs(
        childTrace.road_arrival_minute - parentTrace.road_arrival_minute
          - childPrevious.departure_minute + parentPrevious.departure_minute,
      ) > 1e-8) return null;
    }
  }
  for (const { day } of acceptedScheduleDays()) {
    const parentMetrics = parent.metrics;
    const childMetrics = child.metrics;
    for (const name of ["travel", "visit", "limit", "break"]) {
      if (childMetrics[`day_${day}_${name}_minutes`] !== parentMetrics[`day_${day}_${name}_minutes`]) return null;
    }
    const waitingDelta = childMetrics[`day_${day}_waiting_minutes`]
      - parentMetrics[`day_${day}_waiting_minutes`];
    if (Math.abs(
      childMetrics[`day_${day}_total_minutes`] - parentMetrics[`day_${day}_total_minutes`]
        - waitingDelta,
    ) > 1e-8) return null;
  }
  for (const key of durationScheduleMetricKeys().filter((name) => name.startsWith("route_"))) {
    if (parent.metrics[key] !== child.metrics[key]) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || identity.content_hash !== hash
      || identity.evaluator_version !== value.evaluator_version
      || identity.route_matrix_id !== value.route_matrix_id
      || identity.parent_plan_id !== proposal.parent_plan_id
      || identity.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || identity.child_plan_id !== proposal.child_plan_id
      || identity.child_plan_content_hash !== proposal.child_plan_content_hash
      || identity.certificate_id !== proposal.certificate_id
      || identity.certificate_content_hash !== proposal.certificate_content_hash) return null;
  return value;
}

async function normalizeTimeWindowCertificateScheduleEvidence(value, proposal, scheduleImpact) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-time-window-certificate-schedule-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== scheduleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || !exactKeys(value.schedule_metrics, [
        ...durationScheduleMetricKeys(), "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.schedule_metrics).every((metric) => Number.isFinite(metric) && metric >= 0)) return null;
  if (!await normalizeDirectCertificateRecord(value.certificate_record, proposal, value)) return null;
  const child = scheduleImpact.child;
  for (const [name, metric] of Object.entries(child.metrics)) {
    if (value.schedule_metrics[name] !== metric) return null;
  }
  const missingCount = child.missing_opening_window_stop_ids.length;
  const expectedWarnings = missingCount > 0 ? ["opening_window_evidence_missing"] : [];
  const expectedFailures = repairCertificateFailureCodes(proposal);
  if (expectedFailures === null
      || !child.blocking_codes.every((code) => expectedFailures.includes(code))) return null;
  const expectedEvaluation = expectedFailures.length
    ? "FAILED"
    : child.status === "incomplete_evidence" ? "PASSED_WITH_WARNINGS" : "PASSED";
  const expectedEligibility = expectedFailures.length ? "ineligible" : "eligible";
  if (value.schedule_metrics.schedule_missing_opening_window_count !== missingCount
      || !exactStringArray(value.warning_codes, expectedWarnings)
      || !exactStringArray(value.failure_codes, expectedFailures)
      || value.evaluation_status !== expectedEvaluation
      || value.comparison_eligibility !== expectedEligibility
      || proposal.state !== expectedEligibility || proposal.eligibility !== expectedEligibility
      || proposal.decision_eligible !== (expectedEligibility === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (expectedEligibility === "eligible")
      || proposal.acceptance_blocking_code !== (expectedEligibility === "eligible" ? null : "proposal_not_eligible")
      || proposal.repair.certificate.failure_count !== value.failure_codes.length) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

function normalizeRoleCostPolicy(value) {
  const expectedWeights = {
    "": 1,
    locked: 1000,
    booked: 500,
    hard: 100,
    strong: 50,
    soft: 10,
    weak: 5,
    preference: 1,
    test_only: 0,
  };
  if (!exactKeys(value, ["base_change_cost", "formula", "constraint_strength_weights"])
      || value.base_change_cost !== 0.25
      || value.formula !== "base_times_role_scoped_strength_weight"
      || !exactKeys(value.constraint_strength_weights, Object.keys(expectedWeights))
      || !Object.entries(expectedWeights).every(
        ([strength, weight]) => value.constraint_strength_weights[strength] === weight,
      )) return null;
  return value;
}

function normalizeRoleStates(value, planDiff, child) {
  const acceptedStops = acceptedPlanTimeWindowTraceStops();
  const acceptedPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!acceptedStops || !acceptedPlan || !Array.isArray(value)
      || value.length !== acceptedStops.length) return null;
  const acceptedFeatures = new Map(acceptedPlan.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const changes = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  for (const [index, roleState] of value.entries()) {
    const expected = acceptedStops[index];
    const feature = acceptedFeatures.get(expected.stop_id);
    const parentRole = feature?.properties?.itinerary_role ?? null;
    const parentSource = feature?.properties?.itinerary_role_source;
    const change = changes.get(expected.stop_id);
    const expectedRole = child && change ? change.to_role : parentRole;
    const expectedSource = child && change ? change.to_source : parentSource;
    if (!exactKeys(roleState, [
      "stop_id", "day", "itinerary_role", "itinerary_role_source",
    ])
        || roleState.stop_id !== expected.stop_id || roleState.day !== expected.day
        || roleState.itinerary_role !== expectedRole
        || roleState.itinerary_role_source !== expectedSource
        || (roleState.itinerary_role === null && roleState.itinerary_role_source !== "unavailable")
        || (roleState.itinerary_role !== null
          && (!TYPED_EDIT_VOCABULARIES.stop_roles.includes(roleState.itinerary_role)
            || roleState.itinerary_role_source !== "user_declared_itinerary_role"))) return null;
  }
  return value;
}

function scheduleAccountingWithoutIdentity(value) {
  const copy = structuredClone(value);
  delete copy.plan_id;
  delete copy.plan_content_hash;
  delete copy.content_hash;
  return copy;
}

function normalizeRoleGeography(value, planDiff, roleImpact) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!parentPlan || !["original", "accepted"].includes(parentPlan.role)
      || !durationRouteEvidenceUnchanged(value)) return null;
  const parentByStop = new Map(parentPlan.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const childByStop = new Map(value.stops.features.map(
    (feature) => [feature.properties?.stop_id, feature],
  ));
  const parentStates = new Map(roleImpact.parent_role_states.map((row) => [row.stop_id, row]));
  const childStates = new Map(roleImpact.child_role_states.map((row) => [row.stop_id, row]));
  const changes = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  if (parentByStop.size !== childByStop.size || parentByStop.size !== parentStates.size) return null;
  for (const [stopId, parentFeature] of parentByStop.entries()) {
    const childFeature = childByStop.get(stopId);
    const parentState = parentStates.get(stopId);
    const childState = childStates.get(stopId);
    const change = changes.get(stopId);
    if (!childFeature || !parentState || !childState
        || !sameJson(parentFeature.geometry, childFeature.geometry)
        || parentFeature.properties?.role !== parentPlan.role
        || childFeature.properties?.role !== "draft_preview"
        || parentFeature.properties?.itinerary_role !== parentState.itinerary_role
        || parentFeature.properties?.itinerary_role_source !== parentState.itinerary_role_source
        || childFeature.properties?.itinerary_role !== childState.itinerary_role
        || childFeature.properties?.itinerary_role_source !== childState.itinerary_role_source
        || (change && (childState.itinerary_role !== change.to_role
          || childState.itinerary_role_source !== change.to_source))
        || (!change && !sameJson(parentState, childState))) return null;
    const stableProperties = (properties) => {
      const copy = structuredClone(properties);
      for (const field of [
        "plan_id", "content_hash", "role", "itinerary_role", "itinerary_role_source",
      ]) delete copy[field];
      return copy;
    };
    if (!sameJson(stableProperties(parentFeature.properties), stableProperties(childFeature.properties))) {
      return null;
    }
  }
  return value;
}

async function normalizeRoleImpact(value, identity, proposal, planDiff, routeValidation) {
  if (!exactKeys(value, [
    "schema_version", "evaluator_version", "route_matrix_id", "configured_default_visit_minutes",
    "configured_day_start_minute", "supported_evaluated_roles", "semantic_scope",
    "role_constraint_evidence", "route_leg_evidence", "role_cost_policy", "target_stop_ids",
    "affected_days", "parent_role_states", "child_role_states", "parent_schedule",
    "child_schedule", "invariance", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-impact-v1"
      || typeof value.evaluator_version !== "string" || !value.evaluator_version
      || value.route_matrix_id !== routeValidation.matrix_id
      || value.configured_default_visit_minutes !== 45
      || value.configured_day_start_minute !== 540
      || !exactStringArray(value.supported_evaluated_roles, EVALUATED_STOP_ROLES)
      || !sameJson(value.semantic_scope, ROLE_SEMANTIC_SCOPE)
      || !exactKeys(identity, [
        "content_hash", "evaluator_version", "route_matrix_id", "parent_plan_id",
        "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
        "certificate_id", "certificate_content_hash", "role_constraint_evidence_content_hash",
      ])) return null;
  const workspaceConstraintEvidence = await normalizeRoleConstraintEvidence(
    state.workspace?.role_constraint_evidence,
  );
  const impactConstraintEvidence = await normalizeRoleConstraintEvidence(value.role_constraint_evidence);
  const costPolicy = normalizeRoleCostPolicy(value.role_cost_policy);
  if (!workspaceConstraintEvidence || !impactConstraintEvidence || !costPolicy
      || !sameJson(workspaceConstraintEvidence, impactConstraintEvidence)) return null;
  for (const change of planDiff.role_changes) {
    const strength = roleConstraintStrength(impactConstraintEvidence, change.stop_id, costPolicy);
    if (change.owner_strength !== strength
        || change.cost !== costPolicy.base_change_cost
          * costPolicy.constraint_strength_weights[strength]) return null;
  }
  const affectedDays = [...new Set(planDiff.role_changes.map((change) => change.day))]
    .sort((left, right) => left - right);
  const targetStopIds = planDiff.role_changes.map((change) => change.stop_id).sort();
  if (!exactStringArray(value.affected_days, affectedDays)
      || !exactStringArray(value.target_stop_ids, targetStopIds)
      || !normalizeRoleStates(value.parent_role_states, planDiff, false)
      || !normalizeRoleStates(value.child_role_states, planDiff, true)
      || !exactKeys(value.invariance, [
        "sequence_unchanged", "ordered_days_unchanged", "route_ids_by_day_unchanged",
        "route_legs_unchanged", "schedule_accounting_unchanged",
      ])
      || !Object.values(value.invariance).every((item) => item === true)) return null;
  const routeLegEvidence = normalizeTimeWindowRouteEvidence(value.route_leg_evidence, routeValidation);
  if (!routeLegEvidence) return null;
  const common = {
    evaluatorVersion: value.evaluator_version,
    routeMatrixId: value.route_matrix_id,
    routeValidation,
    configuredDefaultVisitMinutes: value.configured_default_visit_minutes,
    configuredDayStartMinute: value.configured_day_start_minute,
    routeLegEvidence,
  };
  const parentSchedule = await normalizeTimeWindowScheduleAccounting(value.parent_schedule, {
    ...common, planId: proposal.parent_plan_id, planContentHash: proposal.parent_plan_content_hash,
  });
  const childSchedule = await normalizeTimeWindowScheduleAccounting(value.child_schedule, {
    ...common, planId: proposal.child_plan_id, planContentHash: proposal.child_plan_content_hash,
  });
  if (!parentSchedule || !childSchedule
      || !sameJson(
        scheduleAccountingWithoutIdentity(parentSchedule),
        scheduleAccountingWithoutIdentity(childSchedule),
      )) return null;
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || identity.content_hash !== hash
      || identity.evaluator_version !== value.evaluator_version
      || identity.route_matrix_id !== value.route_matrix_id
      || identity.parent_plan_id !== proposal.parent_plan_id
      || identity.parent_plan_content_hash !== proposal.parent_plan_content_hash
      || identity.child_plan_id !== proposal.child_plan_id
      || identity.child_plan_content_hash !== proposal.child_plan_content_hash
      || identity.certificate_id !== proposal.certificate_id
      || identity.certificate_content_hash !== proposal.certificate_content_hash
      || identity.role_constraint_evidence_content_hash
        !== impactConstraintEvidence.content_hash) return null;
  return value;
}

async function normalizeRoleCertificateRecord(
  value, proposal, roleImpact, expectedWarningRecords, expectedFailures,
) {
  if (!exactKeys(value, [
    "certificate_id", "evaluation_id", "plan_id", "source_run_id", "plan_content_hash",
    "evaluator_version", "artifact_grounding_status", "hard_feasibility_status",
    "evaluation_status", "comparison_eligibility", "eligible", "reward_eligibility",
    "failures", "warnings", "failure_count", "warning_count", "blocking_warning_count",
    "nonblocking_warning_count", "metrics", "route_validation", "evaluated_at",
    "schema_version", "content_hash",
  ])
      || value.schema_version !== "plan-evaluation-certificate-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.evaluation_id !== proposal.certificate_id
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || !/^w4r_role_run_[0-9a-f]{16}$/.test(value.source_run_id)
      || value.evaluator_version !== roleImpact.evaluator_version
      || value.artifact_grounding_status !== proposal.evidence.artifact_grounding_status
      || value.hard_feasibility_status !== proposal.evidence.hard_feasibility_status
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || value.eligible !== (proposal.eligibility === "eligible")
      || value.reward_eligibility !== value.eligible
      || !Array.isArray(value.failures) || !Array.isArray(value.warnings)
      || value.failure_count !== value.failures.length
      || value.warning_count !== value.warnings.length
      || value.blocking_warning_count !== value.failure_count
      || value.nonblocking_warning_count !== value.warning_count
      || !exactStringArray(value.failures.map((finding) => finding?.code), expectedFailures)
      || !sameJson(value.warnings, expectedWarningRecords)
      || !exactKeys(value.metrics, [
        "selected_stop_count", "sequence_stop_count", "preserved_stop_count", "preservation_rate",
        ...(Object.hasOwn(value.metrics || {}, "weather_risk_delta") ? ["weather_risk_delta"] : []),
        ...durationScheduleMetricKeys(),
        "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.metrics).every((metric) => Number.isFinite(metric) && metric >= 0)
      || value.metrics.selected_stop_count !== roleImpact.child_role_states.length
      || value.metrics.sequence_stop_count !== roleImpact.child_role_states.length
      || value.metrics.preserved_stop_count !== roleImpact.child_role_states.length
      || value.metrics.preservation_rate !== 1
      || (value.metrics.weather_risk_delta !== undefined && value.metrics.weather_risk_delta !== 0)
      || proposal.repair.tradeoffs.weather_risk_delta !== (value.metrics.weather_risk_delta ?? null)
      || !sameJson(value.route_validation, proposal.route_validation)
      || typeof value.evaluated_at !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.evaluated_at)) return null;
  for (const failure of value.failures) {
    if (!exactKeys(failure, ["code", "message", "severity", "category", "evidence_refs"])
        || typeof failure.message !== "string" || !failure.message
        || failure.severity !== "failure"
        || typeof failure.category !== "string" || !failure.category
        || !Array.isArray(failure.evidence_refs)
        || !failure.evidence_refs.every((ref) => typeof ref === "string" && ref)) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash
      || hash !== proposal.certificate_content_hash
      || hash !== proposal.certificate_identity.content_hash) return null;
  return value;
}

async function normalizeRoleCertificateEvidence(value, proposal, roleImpact, planDiff) {
  if (!exactKeys(value, [
    "schema_version", "certificate_id", "certificate_content_hash", "plan_id",
    "plan_content_hash", "evaluator_version", "evaluation_status", "comparison_eligibility",
    "warning_codes", "failure_codes", "schedule_metrics", "semantic_scope",
    "role_constraint_evidence_content_hash", "certificate_record", "content_hash",
  ])
      || value.schema_version !== "evaluated-role-certificate-evidence-v1"
      || value.certificate_id !== proposal.certificate_id
      || value.certificate_content_hash !== proposal.certificate_content_hash
      || value.plan_id !== proposal.child_plan_id
      || value.plan_content_hash !== proposal.child_plan_content_hash
      || value.evaluator_version !== roleImpact.evaluator_version
      || value.evaluation_status !== proposal.evaluation_status
      || value.comparison_eligibility !== proposal.eligibility
      || !sameJson(value.semantic_scope, ROLE_SEMANTIC_SCOPE)
      || value.role_constraint_evidence_content_hash
        !== roleImpact.role_constraint_evidence.content_hash
      || !exactKeys(value.schedule_metrics, [
        ...durationScheduleMetricKeys(), "schedule_missing_opening_window_count",
      ])
      || !Object.values(value.schedule_metrics).every(
        (metric) => Number.isFinite(metric) && metric >= 0,
      )) return null;
  const child = roleImpact.child_schedule;
  for (const [name, metric] of Object.entries(child.metrics)) {
    if (value.schedule_metrics[name] !== metric) return null;
  }
  const changeByTarget = new Map(planDiff.role_changes.map((change) => [change.stop_id, change]));
  const weightedMismatches = roleImpact.role_constraint_evidence.constraints.filter((constraint) => {
    const change = changeByTarget.get(constraint.target_stop_id);
    return change && constraint.required_role !== change.to_role
      && constraint.permission_semantics === "weighted_mismatch_allowed";
  });
  const missingCount = child.missing_opening_window_stop_ids.length;
  const expectedWarnings = [
    ...weightedMismatches.map(() => "owned_role_constraint_unsatisfied"),
    ...(missingCount ? ["opening_window_evidence_missing"] : []),
  ];
  const expectedWarningRecords = [
    ...weightedMismatches.map((constraint) => ({
      code: "owned_role_constraint_unsatisfied",
      message: `Owned itinerary-role constraint '${constraint.constraint_id}' is not satisfied.`,
      severity: "warning",
      category: "soft",
      evidence_refs: [constraint.constraint_id],
    })),
    ...(missingCount ? [{
      code: "opening_window_evidence_missing",
      message: "Opening-window evidence is unavailable for one or more evaluated stops.",
      severity: "warning",
      category: "soft",
      evidence_refs: child.missing_opening_window_stop_ids,
    }] : []),
  ];
  const expectedFailures = repairCertificateFailureCodes(proposal);
  if (expectedFailures === null
      || !child.blocking_codes.every((code) => expectedFailures.includes(code))) return null;
  const expectedEvaluation = expectedFailures.length
    ? "FAILED"
    : expectedWarnings.length ? "PASSED_WITH_WARNINGS" : "PASSED";
  const expectedEligibility = expectedFailures.length ? "ineligible" : "eligible";
  if (value.schedule_metrics.schedule_missing_opening_window_count !== missingCount
      || !exactStringArray(value.warning_codes, expectedWarnings)
      || !exactStringArray(value.failure_codes, expectedFailures)
      || value.evaluation_status !== expectedEvaluation
      || value.comparison_eligibility !== expectedEligibility
      || proposal.state !== expectedEligibility || proposal.eligibility !== expectedEligibility
      || proposal.decision_eligible !== (expectedEligibility === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (expectedEligibility === "eligible")
      || proposal.acceptance_blocking_code !== (expectedEligibility === "eligible" ? null : "proposal_not_eligible")
      || proposal.repair.certificate.failure_count !== expectedFailures.length) return null;
  const certificateRecord = await normalizeRoleCertificateRecord(
    value.certificate_record, proposal, roleImpact, expectedWarningRecords, expectedFailures,
  );
  if (!certificateRecord) return null;
  for (const [name, metric] of Object.entries(value.schedule_metrics)) {
    if (certificateRecord.metrics[name] !== metric) return null;
  }
  const payload = { ...value };
  delete payload.content_hash;
  const hash = await computedStableContentHash(payload);
  if (hash === null || hash !== value.content_hash) return null;
  return value;
}

function validFiniteOrNull(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function normalizeRouteValidation(value) {
  if (!exactKeys(value, [
    "matrix_id", "context_snapshot_id", "required_leg_count", "present_leg_count",
    "road_validated_leg_count", "fallback_leg_count", "invalid_value_count",
    "missing_leg_count", "publication_ready", "source_bundle_id",
    "source_content_sha256", "errors", "warnings",
  ])) return null;
  const counts = [
    value.required_leg_count, value.present_leg_count, value.road_validated_leg_count,
    value.fallback_leg_count, value.invalid_value_count, value.missing_leg_count,
  ];
  const originalIdentity = /^route_matrix_[0-9a-f]{16}$/.test(value.matrix_id)
    && /^route_bundle_[0-9a-f]{16}$/.test(value.source_bundle_id);
  const deltaPrefix = /^[0-9a-f]{64}$/.test(value.source_content_sha256)
    ? value.source_content_sha256.slice(0, 16) : null;
  const compositeIdentity = deltaPrefix !== null
    && value.matrix_id === `route_matrix_delta_${deltaPrefix}`
    && value.source_bundle_id === `route_bundle_composite_${deltaPrefix}`;
  const editIdentity = deltaPrefix !== null
    && value.matrix_id === `route_matrix_edit_${deltaPrefix}`
    && value.source_bundle_id === `route_bundle_edit_${deltaPrefix}`;
  if ((!originalIdentity && !compositeIdentity && !editIdentity)
      || typeof value.context_snapshot_id !== "string"
      || !value.context_snapshot_id || value.context_snapshot_id.length > 128
      || !/^[0-9a-f]{64}$/.test(value.source_content_sha256)
      || !counts.every((count) => Number.isInteger(count) && count >= 0)
      || value.required_leg_count === 0
      || value.present_leg_count !== value.required_leg_count
      || value.road_validated_leg_count !== value.required_leg_count
      || value.fallback_leg_count !== 0
      || value.invalid_value_count !== 0
      || value.missing_leg_count !== 0
      || value.publication_ready !== true
      || !Array.isArray(value.errors) || value.errors.length !== 0
      || !Array.isArray(value.warnings)
      || !value.warnings.every((item) => typeof item === "string")) return null;
  return value;
}

function repairCertificateFailureCodes(proposal) {
  const failures = proposal?.repair?.certificate?.failures;
  if (!Array.isArray(failures)
      || failures.some((finding) => !exactKeys(finding, [
        "code", "message", "severity", "category", "evidence_refs",
      ])
        || typeof finding.code !== "string" || !finding.code
        || typeof finding.message !== "string" || !finding.message
        || finding.severity !== "failure"
        || typeof finding.category !== "string" || !finding.category
        || !Array.isArray(finding.evidence_refs)
        || !finding.evidence_refs.every((ref) => typeof ref === "string" && ref))) return null;
  return failures.map((finding) => finding.code);
}

function diffChangedDays(diff) {
  if (!diff || typeof diff !== "object") return null;
  const days = new Set();
  for (const key of ["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes",
    "lodging_changes", "road_changes", "duration_changes", "time_window_changes", "role_changes"]) {
    const changes = diff[key] ?? [];
    if (!Array.isArray(changes)) return null;
    for (const change of changes) {
      if (!change || typeof change !== "object") return null;
      for (const field of ["day", "from_day", "to_day"]) {
        const day = change[field];
        if (day === undefined || day === null) continue;
        if (!Number.isInteger(day) || day <= 0) return null;
        days.add(day);
      }
    }
  }
  return [...days].sort((left, right) => left - right);
}

function planningCanonicalText(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, value, false);
    return "#" + [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  if (Array.isArray(value)) {
    const parts = value.map(planningCanonicalText);
    return parts.includes(null) ? null : `[${parts.join(",")}]`;
  }
  if (!value || typeof value !== "object") return null;
  const parts = Object.keys(value).sort().map(key => {
    const part = planningCanonicalText(value[key]);
    return part === null ? null : `${JSON.stringify(key)}:${part}`;
  });
  return parts.includes(null) ? null : `{${parts.join(",")}}`;
}

async function normalizeTripPlanningExecution(value, proposal, draft) {
  const bundle = value?.planning_bundle;
  if (value?.schema_version !== "trip-planning-execution-v1" || !bundle
      || bundle.schema_version !== "trip-planning-bundle-v1"
      || draft.length !== 1 || draft[0].type !== "replan_trip"
      || !sameJson(bundle.parameters, draft[0].parameters)
      || bundle.parent_plan_id !== proposal.parent_plan_id
      || bundle.parent_content_hash !== proposal.parent_plan_content_hash
      || bundle.plan?.plan_id !== proposal.child_plan_id
      || bundle.plan?.content_hash !== proposal.child_plan_content_hash
      || !["OPTIMAL", "FEASIBLE"].includes(bundle.solver?.status)
      || bundle.plan?.parent_plan_id !== proposal.parent_plan_id
      || value.plan_diff?.parent_plan_id !== proposal.parent_plan_id
      || value.plan_diff?.child_plan_id !== proposal.child_plan_id
      || await computedStableContentHash(value.plan_diff) !== proposal.diff_content_hash
      || !await normalizeDirectCertificateRecord(value.evaluation_certificate, proposal)
      || !Array.isArray(bundle.official_sources)) return null;
  const sources = new Map([
    ["big_sur_park", "https://www.parks.ca.gov/?page_id=570"],
    ["highway_1", "https://roads.dot.ca.gov/roadscell.php?roadnumber=1"],
    ["hearst_castle", "https://hearstcastle.org/plan/faqs/"],
  ]);
  if (bundle.parameters.end_city) {
    const p = bundle.parameters;
    const airports = {"San Francisco": "san_francisco_international_airport", "Los Angeles": "los_angeles_international_airport"};
    if (!sameJson(p, bundle.effective_parameters) || !Array.isArray(bundle.days)
        || bundle.days[0]?.start_anchor_id !== airports[p.start_city]
        || bundle.days.at(-1)?.end_anchor_id !== airports[p.end_city]
        || bundle.days.slice(0, -1).some((day, i) => day.end_anchor_id !== bundle.days[i + 1]?.start_anchor_id
          || day.end_anchor_id !== bundle.plan.lodging_assignments?.[String(i + 1)])
        || p.required_place_ids.some(key => !bundle.plan.sequence.includes(key))
        || p.excluded_place_ids.some(key => bundle.plan.sequence.includes(key))
        || Object.entries(p.visit_days).some(([key, day]) => !bundle.days[day - 1]?.stop_ids.includes(key)
          || bundle.plan.day_assignments[key] !== day)
        || Object.entries(p.visit_minutes).some(([key, minutes]) =>
          bundle.plan.selected_stops.find(s => s.poi_id === key)?.visit_duration_minutes !== minutes)) return null;
  }
  if (!sameJson(bundle.parameters.map_visits || [], bundle.effective_parameters?.map_visits || [])) return null;
  if (!sameJson(bundle.parameters.locked_nights || [], bundle.effective_parameters?.locked_nights || [])) return null;
  for (const visit of bundle.parameters.map_visits || []) {
    const pins = bundle.plan.selected_stops.filter(s =>
      sameJson(s.road_access?.raw_point, [visit.latitude_e6 / 1e6, visit.longitude_e6 / 1e6]) &&
      s.source_list === "traveler_map_visit");
    if (pins.length !== 1 || pins[0].attraction_name !== visit.name || pins[0].itinerary_role !== visit.role
        || pins[0].visit_duration_minutes !== visit.minutes || !bundle.required_stop_ids.includes(pins[0].poi_id)
        || !bundle.days.some(d => d.day === pins[0].day && d.stop_ids.includes(pins[0].poi_id))) return null;
  }
  if (bundle.parameters.start_date !== undefined) {
    sources.delete("big_sur_park");
    sources.delete("hearst_castle");
    sources.set("golden_gate_parking", "https://www.goldengate.org/bridge/visiting-the-bridge/directions-parking/");
    sources.set("grant_grove_roads", "https://www.nps.gov/seki/planyourvisit/road-conditions.htm");
    sources.set("point_lobos_hours", "https://www.parks.ca.gov/?page_id=571");
    if (bundle.official_sources.find(row => row.source_id === "grant_grove_roads")?.park_access !== "open") return null;
  }
  if (bundle.plan.sequence.includes("redwood_national_park")) {
    sources.set("redwood_lodging", "https://www.nps.gov/redw/planyourvisit/lodging.htm");
    sources.set("redwood_walk", "https://www.nps.gov/thingstodo/lbjgrove.htm");
    sources.set("redwood_conditions", "https://www.nps.gov/redw/planyourvisit/conditions.htm");
    const stops = bundle.plan.selected_stops.filter(s => (s.poi_id || s.stop_id) === "redwood_national_park");
    const conditions = bundle.official_sources.find(s => s.source_id === "redwood_conditions");
    if (stops.length !== 1 || stops[0].visit_duration_minutes !== 90
        || stops[0].latitude !== 41.304183 || stops[0].longitude !== -124.018552
        || !["open", "open_with_hazards"].includes(conditions?.park_access)) return null;
  }
  if (bundle.parameters.additional_yosemite_days !== undefined) {
    if (bundle.parameters.additional_yosemite_days !== 3 || bundle.days?.length !== 10) return null;
    const groups = [["yosemite_lower_fall","yosemite_cooks_meadow"],["yosemite_glacier_point","yosemite_sentinel_dome"],["yosemite_mariposa_grove","yosemite_wawona_history"]];
    const urls = YOSEMITE_SOURCE_URLS;
    Object.entries(urls).forEach(([id,url])=>sources.set(id,url));
    const original = bundle.plan.selected_stops.find(s=>s.poi_id==="yosemite_national_park");
    if (!original || bundle.official_sources.find(s=>s.source_id==="yosemite_conditions")?.park_access!=="open_with_hazards") return null;
    for (const [offset,ids] of groups.entries()) {
      const day=original.day+offset+1;
      const stops=bundle.plan.selected_stops.filter(s=>ids.includes(s.poi_id));
      if (stops.length!==2 || new Set(stops.map(s=>s.poi_id)).size!==2 || stops.some(s=>s.day!==day || !validYosemiteGuide(s.guide))) return null;
      const route=bundle.days.find(d=>d.day===day);
      if (!route || !sameJson([...route.stop_ids].sort(),[...ids].sort())) return null;
    }
  }
  const stayPins = bundle.effective_parameters?.stay_days ?? [];
  const requestedStays = bundle.parameters.stay_days ?? [];
  if (!Array.isArray(stayPins) || !Array.isArray(requestedStays) || requestedStays.some(d => !stayPins.includes(d))) return null;
  if (stayPins.length || bundle.parameters.map_days !== undefined || bundle.parameters.total_days !== undefined) {
    if (!Array.isArray(bundle.days) || !Array.isArray(bundle.plan.selected_stops)) return null;
    const stays = stayDays(proposal.geography_plan);
    if (stayPins.some((d,i) => !Number.isInteger(d) || d <= 1 || d >= bundle.days.length ||
        (i && d <= stayPins[i - 1]) || !stays.has(d))) return null;
    const nights = bundle.plan.lodging_assignments;
    if (bundle.days.some((day, index) => {
      if (day?.day !== index + 1 || !Array.isArray(day.stop_ids)) return true;
      const stops = bundle.plan.selected_stops.filter(stop => stop.day === day.day);
      if (!sameJson(day.stop_ids, stops.map(stop => stop.poi_id || stop.stop_id))) return true;
      const anchor = stays.get(day.day)?.properties.node_id;
      return stops.length ? !!anchor : !anchor || anchor !== day.start_anchor_id || anchor !== day.end_anchor_id
        || anchor !== nights?.[index] || anchor !== nights?.[index + 1];
    }) || bundle.days.flatMap(day => day.stop_ids).length !== bundle.plan.selected_stops.length) return null;
  }
  if (bundle.parameters.map_days !== undefined) {
    const count = bundle.parameters.map_days;
    const effective = bundle.effective_parameters;
    if (!bundle.parameters.map_visits?.length || !Number.isInteger(count) || count < 1 || count > 21
        || (effective?.map_days ?? effective?.total_days) !== count
        || bundle.days.length !== count) return null;
  }
  if (bundle.parameters.total_days !== undefined) {
    const count = bundle.parameters.total_days;
    const effective = bundle.effective_parameters || bundle.parameters;
    const limit = {relaxed: 2, balanced: 3, active: 4}[effective.pace];
    if (!Number.isInteger(count) || count < 1 || count > 21 || !limit
        || effective.total_days !== count
        || (bundle.parameters.profile_updates || []).some(key => !sameJson(effective[key], bundle.parameters[key]))
        || bundle.days.length !== count || bundle.days.some(day => day.stop_ids.length > limit)) return null;
  }
  const hasIsland = bundle.plan.sequence.includes("channel_islands");
  if (hasIsland) {
    sources.set("channel_islands_nps", "https://www.nps.gov/chis/planyourvisit/directions.htm");
    sources.set("channel_islands_operator", "https://www.islandpackers.com/santa-cruz-island/");
    const stop = bundle.plan.selected_stops.find(s => (s.poi_id || s.stop_id) === "channel_islands");
    const excursion = stop?.excursion;
    const routes = proposal.geography_plan?.marine_routes?.features;
    const islands = proposal.geography_plan?.offshore_stops?.features;
    if (!excursion || stop.visit_duration_minutes !== 480 || excursion.planning_minutes !== 480
        || excursion.travel_mode !== "passenger_ferry" || excursion.round_trip !== true
        || excursion.geometry_kind !== "schematic_not_navigation"
        || excursion.schedule_status !== "not_verified" || excursion.reservation_status !== "not_verified"
        || !sameJson(excursion.departure_coordinates, [stop.longitude, stop.latitude])
        || !sameJson(excursion.destination_coordinates, [-119.5562112, 34.0493266])
        || !sameJson(excursion.time_allowance, {check_in_minutes:45, boat_each_way_minutes:90, island_minutes:210, contingency_minutes:45})
        || routes?.length !== 1 || islands?.length !== 1
        || !sameJson(routes[0].geometry, {type:"LineString", coordinates:[excursion.departure_coordinates, excursion.destination_coordinates]})
        || !sameJson(islands[0].geometry, {type:"Point", coordinates:excursion.destination_coordinates})
        || [routes[0], islands[0]].some(f => f.properties?.plan_id !== bundle.plan.plan_id
          || f.properties?.content_hash !== bundle.plan.content_hash || f.properties?.day !== stop.day
          || f.properties?.source_stop_id !== "channel_islands" || f.properties?.road_validated !== false
          || f.properties?.geometry_source !== "schematic_port_to_island"
          || f.properties?.schedule_verified !== false || f.properties?.reservation_verified !== false
          || f.properties?.travel_mode !== "passenger_ferry" || f.properties?.round_trip !== true)) return null;
  } else if ((proposal.geography_plan?.marine_routes?.features || []).length
      || (proposal.geography_plan?.offshore_stops?.features || []).length) return null;
  if (bundle.official_sources.length !== sources.size
      || new Set(bundle.official_sources.map(row => row.source_id)).size !== sources.size
      || bundle.official_sources.some(row => sources.get(row.source_id) !== row.url
        || row.status !== "retrieved" || !Number.isFinite(Date.parse(row.retrieved_at))
        || typeof row.excerpt !== "string")) return null;
  const bundlePayload = { ...bundle };
  delete bundlePayload.content_hash;
  for (const [payload, expected] of [[bundlePayload, bundle.content_hash],
    [bundle.route_matrix?.cells, bundle.route_matrix?.source_content_sha256]]) {
    const serialized = planningCanonicalText(payload);
    if (serialized === null || typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return null;
    const bytes = new TextEncoder().encode(serialized);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const actual = [...new Uint8Array(digest)].map(item => item.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) return null;
  }
  const cells = new Map(bundle.route_matrix.cells.map(cell => [JSON.stringify([cell.origin_id, cell.destination_id]), cell]));
  for (const feature of proposal.geography_plan?.validated_legs?.features || []) {
    const props = feature.properties;
    const cell = cells.get(JSON.stringify([props.origin_id, props.destination_id]));
    if (!cell || props.distance_m !== cell.distance_m || props.duration_s !== cell.duration_s
        || props.geometry_source !== cell.geometry_source
        || !sameJson(feature.geometry.coordinates, cell.geometry.map(([lat, lon]) => [lon, lat]))) return null;
    if (cell.geometry_source === "runtime_ors_geojson" && (cell.provider !== "openrouteservice"
        || cell.road_validated !== true || cell.fallback_used !== false
        || !["ors_route_validated", "ors_waypoint_detour_validated"].includes(cell.routing_status))) return null;
  }
  if (bundle.parameters.required_place_ids.some(id => !bundle.plan.sequence.includes(id))
      || bundle.parameters.excluded_place_ids.some(id => bundle.plan.sequence.includes(id))) return null;
  if (bundle.parameters.start_date !== undefined) {
    const schedule = value.official_visit_schedule;
    const access = bundle.official_visit_access;
    if (!access || schedule?.schema_version !== "evaluated-time-window-schedule-accounting-v1"
        || schedule.plan_id !== proposal.child_plan_id || schedule.plan_content_hash !== proposal.child_plan_content_hash
        || schedule.route_matrix_id !== bundle.route_matrix.matrix_id
        || !exactStringArray(Object.keys(access).sort(), [...bundle.plan.sequence].sort())
        || !Array.isArray(schedule.stop_traces)
        || !exactStringArray(schedule.stop_traces.map(row => row.stop_id), bundle.plan.sequence)
        || schedule.stop_traces.some(row => row.day !== bundle.plan.day_assignments[row.stop_id]
          || row.opening_window_source !== access[row.stop_id].source_url
          || row.opening_start_minute !== access[row.stop_id].opens
          || row.opening_end_minute !== access[row.stop_id].closes
          || ![row.road_arrival_minute, row.service_start_minute, row.departure_minute].every(Number.isFinite)
          || !Array.isArray(row.failure_codes))
        || !sameJson(schedule.metrics, Object.fromEntries(Object.entries(value.evaluation_certificate.metrics)
          .filter(([key]) => Object.hasOwn(schedule.metrics || {}, key))))) return null;
    const {content_hash, ...accounting} = schedule;
    if (await computedStableContentHash(accounting) !== content_hash) return null;
  }
  return value;
}

function normalizePreviewRepair(value, proposal) {
  if (!exactKeys(value, [
    "status", "status_state", "result", "changed", "unchanged", "permissions",
    "tradeoffs", "accepted_radius", "certificate", "primary_action",
    ...(Object.hasOwn(value || {}, "plan_assessment") ? ["plan_assessment"] : []),
  ])
      || !exactKeys(value.changed, [
        "added", "removed", "affected_day_count", "road_change_count", "lodging_change_count",
      ])
      || !exactKeys(value.unchanged, ["days", "day_count"])
      || !exactKeys(value.permissions, [
        "booked_change_count", "locked_change_count", "permission_required", "message",
      ])
      || !exactKeys(value.tradeoffs, [
        "weighted_edit_cost", "preservation_rate", "utility_retained", "weather_risk_delta",
      ])
      || !exactKeys(value.certificate, [
        "id", "eligible", "evaluation_status", "failure_count", "failures",
      ])) return null;
  const integers = [
    value.changed.affected_day_count, value.changed.road_change_count,
    value.changed.lodging_change_count, value.unchanged.day_count,
    value.permissions.booked_change_count, value.permissions.locked_change_count,
    value.certificate.failure_count,
  ];
  if (!Array.isArray(value.changed.added) || !Array.isArray(value.changed.removed)
      || !value.changed.added.every((item) => typeof item === "string")
      || !value.changed.removed.every((item) => typeof item === "string")
      || !Array.isArray(value.unchanged.days)
      || !value.unchanged.days.every((day) => Number.isInteger(day) && day > 0)
      || !integers.every((item) => Number.isInteger(item) && item >= 0)
      || value.unchanged.day_count !== value.unchanged.days.length
      || typeof value.permissions.permission_required !== "boolean"
      || typeof value.permissions.message !== "string"
      || !Object.values(value.tradeoffs).every(validFiniteOrNull)
      || repairCertificateFailureCodes({ repair: value }) === null
      || value.certificate.failure_count !== value.certificate.failures.length
      || value.certificate.id !== proposal.certificate_id
      || value.certificate.evaluation_status !== proposal.evaluation_status
      || value.certificate.eligible !== (proposal.state === "eligible")
      || typeof value.result !== "string"
      || value.primary_action !== "Review evidence") return null;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  if (diff) {
    const changedDays = diffChangedDays(diff);
    if (!changedDays || value.changed.affected_day_count !== changedDays.length
        || !sameJson(value.unchanged.days, diff.unchanged_days)) return null;
  }
  // Preserve optional assessment data here; presentation binds it to the exact
  // certificate and diff without adding dependencies to this normalizer slice.
  return value;
}

function validCoordinate(value) {
  return Array.isArray(value) && value.length === 2
    && Number.isFinite(value[0]) && value[0] >= -180 && value[0] <= 180
    && Number.isFinite(value[1]) && value[1] >= -90 && value[1] <= 90;
}

function sameCoordinate(left, right) {
  return validCoordinate(left) && validCoordinate(right)
    && Math.abs(left[0] - right[0]) <= 1e-6
    && Math.abs(left[1] - right[1]) <= 1e-6;
}

function lineDistanceMeters(coordinates) {
  let total = 0;
  const radians = (value) => value * Math.PI / 180;
  for (let index = 1; index < coordinates.length; index += 1) {
    const left = coordinates[index - 1];
    const right = coordinates[index];
    if (!validCoordinate(left) || !validCoordinate(right)) return null;
    const latitudeDelta = radians(right[1] - left[1]);
    const longitudeDelta = radians(right[0] - left[0]);
    const leftLatitude = radians(left[1]);
    const rightLatitude = radians(right[1]);
    const haversine = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(leftLatitude) * Math.cos(rightLatitude) * Math.sin(longitudeDelta / 2) ** 2;
    total += 6371008.8 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  }
  return total;
}

function routeChainMatchesEvidence(value, routeValidation, runtimeRoute = false, evaluatedDay = false) {
  const path = [...value.route_path.features].sort(
    (left, right) => left.properties?.occurrence_index - right.properties?.occurrence_index,
  );
  const legs = [...value.validated_legs.features].sort(
    (left, right) => left.properties?.leg_index - right.properties?.leg_index,
  );
  if (path.length !== routeValidation.required_leg_count + 1
      || legs.length !== routeValidation.required_leg_count
      || value.gaps.features.length !== 0) return false;
  const pathPropertyKeys = [
    "plan_id", "content_hash", "role", "occurrence_index", "node_id", "selected_stop",
    "selected_sequence_index", "route_anchor", "arrival_day", "departure_day", "coordinate_source",
  ];
  const legPropertyKeys = [
    "plan_id", "content_hash", "role", "leg_index", "requirement_id", "day", "from_day",
    "to_day", "cross_day", "travel_mode", "evidence_scope", "origin_id", "destination_id",
    "validation_status", "route_leg_id", "road_validated", "fallback_used", "geometry_source",
    "distance_m", "duration_s",
  ];
  for (const [index, feature] of path.entries()) {
    if (!exactKeys(feature, ["type", "id", "geometry", "properties"])
        || feature.type !== "Feature"
        || !exactKeys(feature.properties, pathPropertyKeys)
        || feature.properties.occurrence_index !== index
        || typeof feature.properties.node_id !== "string" || !feature.properties.node_id
        || feature.id !== `${value.plan_id}:route-path-node:${index}`
        || !exactKeys(feature.geometry, ["type", "coordinates"])
        || feature.geometry.type !== "Point" || !validCoordinate(feature.geometry.coordinates)) return false;
  }
  for (const [index, feature] of legs.entries()) {
    const properties = feature.properties;
    const geometry = feature.geometry;
    const origin = path[index];
    const destination = path[index + 1];
    if (!exactKeys(feature, ["type", "id", "geometry", "properties"])
        || feature.type !== "Feature"
        || !exactKeys(properties, legPropertyKeys)
        || properties.leg_index !== index + 1
        || feature.id !== `${value.plan_id}:leg:${index + 1}`
        || properties.requirement_id !== `${value.plan_id}:required-leg:${index + 1}`
        || properties.origin_id !== origin.properties.node_id
        || properties.destination_id !== destination.properties.node_id
        || properties.route_leg_id !== `leg_${properties.origin_id}_${properties.destination_id}`
        || properties.travel_mode !== "driving"
        || typeof properties.evidence_scope !== "string" || !properties.evidence_scope
        || properties.validation_status !== "road_validated"
        || properties.road_validated !== true || properties.fallback_used !== false
        || !["cached_osrm_route_geometry", ...(runtimeRoute ? ["runtime_osrm_geojson", "runtime_ors_geojson"] : []),
          ...(evaluatedDay && routeValidation.matrix_id.startsWith("route_matrix_edit_")
            ? ["runtime_osrm_geojson", "runtime_ors_geojson"] : [])].includes(properties.geometry_source)
        || typeof properties.cross_day !== "boolean"
        || !Number.isInteger(properties.day) || !Number.isInteger(properties.from_day)
        || !Number.isInteger(properties.to_day)
        || !Number.isFinite(properties.distance_m) || properties.distance_m <= 0
        || !Number.isFinite(properties.duration_s) || properties.duration_s <= 0
        || !exactKeys(geometry, ["type", "coordinates"])
        || geometry.type !== "LineString" || !Array.isArray(geometry.coordinates)
        || geometry.coordinates.length < 2
        || !sameCoordinate(geometry.coordinates[0], origin.geometry.coordinates)
        || !sameCoordinate(geometry.coordinates.at(-1), destination.geometry.coordinates)) return false;
    const geometryDistance = lineDistanceMeters(geometry.coordinates);
    if (geometryDistance === null
        || Math.abs(geometryDistance - properties.distance_m) / properties.distance_m > 0.08) return false;
  }
  return true;
}

// Moving a whole hotel outing can change the dates without adding a single
// road. Accept only directed legs already drawn for this exact trip matrix.
// The structural check below still verifies every day's anchors and order.
function reusesCheckedTripRoads(parent, child, route) {
  const digest = route.source_content_sha256.slice(0, 16);
  if (route.matrix_id !== `route_matrix_${digest}` || route.source_bundle_id !== `route_bundle_${digest}`
      || parent.gaps.features.length || !Array.isArray(child.validated_legs?.features)) return false;
  const saved = new Map(parent.validated_legs.features.map(leg => [leg.properties.route_leg_id, leg]));
  return child.validated_legs.features.every(feature => {
    const p = feature?.properties;
    const leg = saved.get(p?.route_leg_id);
    return leg && leg.properties.plan_id === parent.plan_id && leg.properties.content_hash === parent.content_hash
      && p.from_day === p.day && p.to_day === p.day && p.cross_day === false
      && ["origin_id", "destination_id", "travel_mode", "road_validated", "fallback_used", "validation_status",
        "duration_s", "distance_m", "geometry_source"].every(key => p[key] === leg.properties[key])
      && sameJson(feature.geometry, leg.geometry);
  });
}

function durationRouteEvidenceUnchanged(childPlan) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!parentPlan) return false;
  const pathProjection = (plan) => [...plan.route_path.features]
    .sort((left, right) => left.properties.occurrence_index - right.properties.occurrence_index)
    .map((feature) => ({
      geometry: feature.geometry,
      occurrence_index: feature.properties.occurrence_index,
      node_id: feature.properties.node_id,
      selected_stop: feature.properties.selected_stop,
      selected_sequence_index: feature.properties.selected_sequence_index,
      route_anchor: feature.properties.route_anchor,
      arrival_day: feature.properties.arrival_day,
      departure_day: feature.properties.departure_day,
      coordinate_source: feature.properties.coordinate_source,
    }));
  const legProjection = (plan) => [...plan.validated_legs.features]
    .sort((left, right) => left.properties.leg_index - right.properties.leg_index)
    .map((feature) => ({
      geometry: feature.geometry,
      leg_index: feature.properties.leg_index,
      day: feature.properties.day,
      from_day: feature.properties.from_day,
      to_day: feature.properties.to_day,
      cross_day: feature.properties.cross_day,
      travel_mode: feature.properties.travel_mode,
      origin_id: feature.properties.origin_id,
      destination_id: feature.properties.destination_id,
      validation_status: feature.properties.validation_status,
      route_leg_id: feature.properties.route_leg_id,
      road_validated: feature.properties.road_validated,
      fallback_used: feature.properties.fallback_used,
      geometry_source: feature.properties.geometry_source,
      distance_m: feature.properties.distance_m,
      duration_s: feature.properties.duration_s,
    }));
  return sameJson(pathProjection(childPlan), pathProjection(parentPlan))
    && sameJson(legProjection(childPlan), legProjection(parentPlan))
    && childPlan.gaps.features.length === 0
    && parentPlan.gaps.features.length === 0;
}

function acceptedStopOrderByDay() {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id);
  if (!plan?.stops?.features) return null;
  const days = new Map();
  for (const row of acceptedScheduleDays()) {
    if (!Number.isInteger(row.day) || row.day <= 0 || row.day > 21 || days.has(row.day)) return null;
    days.set(row.day, []);
  }
  for (const feature of [...plan.stops.features].sort((a, b) => a.properties.sequence_index - b.properties.sequence_index)) {
    const {day, stop_id: id} = feature.properties;
    if (!Number.isInteger(day) || day <= 0 || day > 21 || typeof id !== "string"
        || [...days.values()].some(ids => ids.includes(id))) return null;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(id);
  }
  return new Map([...days].sort(([left], [right]) => left - right));
}

function acceptedScheduleDays() {
  // The registered example's timeline remains available for comparison.
  // The session's accepted plan determines every metric and editable day.
  const count = state.workspace?.trip?.day_count;
  if (Number.isInteger(count) && count >= 1 && count <= 21) {
    return Array.from({length: count}, (_, i) => ({day: i + 1}));
  }
  return state.workspace?.timeline || [];
}

function acceptedStopRoles() {
  const features = state.workspace?.geography?.plans?.find(plan => plan.plan_id === state.session?.accepted_plan_id)?.stops?.features;
  return Array.isArray(features) ? new Map(features.map(feature => [feature.properties.stop_id, feature.properties.itinerary_role])) : null;
}

function endpointRoleEdit(draft) {
  const roles = acceptedStopRoles();
  return draft.some(row => row.type === "set_stop_role"
    && (ENDPOINT_STOP_ROLES.includes(row.parameters?.role) || ENDPOINT_STOP_ROLES.includes(roles?.get(row.target))));
}

function draftEndpointRoles(draft) {
  const roles = acceptedStopRoles();
  if (!roles) return null;
  const seen = new Set();
  for (const row of draft.filter(operation => operation.type === "set_stop_role")) {
    if (!roles.has(row.target) || seen.has(row.target) || !exactKeys(row.parameters, ["role"])
        || ![...EVALUATED_STOP_ROLES, ...ENDPOINT_STOP_ROLES].includes(row.parameters.role)) return null;
    seen.add(row.target);
    roles.set(row.target, row.parameters.role);
  }
  const endpoints = new Map();
  for (const [id, role] of roles) {
    if (!ENDPOINT_STOP_ROLES.includes(role)) continue;
    if (endpoints.has(role)) return null;
    endpoints.set(role, id);
  }
  return endpoints;
}

function draftStopOrderByDay(draft) {
  const days = acceptedStopOrderByDay();
  if (!days) return null;
  const moves = draft.filter(row => ["set_stop_day", "move_day"].includes(row.type));
  const targets = new Set();
  for (const operation of moves) {
    const source = [...days].find(([, ids]) => ids.includes(operation.target));
    if (!source || targets.has(operation.target) || !exactKeys(operation.parameters, ["day"])
        || !days.has(operation.parameters.day) || source[0] === operation.parameters.day) return null;
    targets.add(operation.target);
  }
  for (const [day, ids] of days) days.set(day, ids.filter(id => !targets.has(id)));
  for (const operation of moves) days.get(operation.parameters.day).push(operation.target);
  // Locate pins on the original roads before removing either neighbor.
  // Relocations keep the same insertion slot on the server.
  const pins = draft.filter(row => row.type === "add_custom_waypoint" || row.type === "add_route_waypoint");
  if (pins.length && draft.some(row => row.type === "remove_stop")) {
    const parent = state.workspace.geography.plans.find(row => row.plan_id === state.session.accepted_plan_id);
    const swaps = new Map();
    for (const row of pins) {
      const {day, insertion: slot, waypoint_id: pin} = row.parameters;
      const ids = days.get(day);
      if (!ids || !slot || pin !== row.target) return null;
      if (slot.route_leg_id?.startsWith("swap_visit__")) {
        const id = slot.route_leg_id.slice("swap_visit__".length);
        if (!ids.includes(id) || swaps.has(id)) return null;
        swaps.set(id, pin);
        continue;
      }
      if (!parent.validated_legs.features.some(({properties: leg}) => leg.day === day
          && leg.route_leg_id === slot.route_leg_id && leg.origin_id === slot.predecessor_id
          && leg.destination_id === slot.successor_id)) return null;
      const at = ids.indexOf(slot.successor_id);
      ids.splice(at < 0 ? ids.length : at, 0, pin);
    }
    for (const [day, ids] of days) days.set(day, ids.map(id => swaps.get(id) || id));
  }
  for (const operation of draft) {
    if (operation.type === "replace_nearby" || operation.type === "remove_stop") {
      const order = [...days.values()].find(ids => ids.includes(operation.target));
      if (!order) return null;
      const replacement = operation.type === "replace_nearby" ? [operation.parameters.candidate_id] : [];
      order.splice(order.indexOf(operation.target), 1, ...replacement);
    } else if (operation.type === "add_candidate") {
      const order = days.get(operation.parameters.day);
      if (!order || [...days.values()].some(ids => ids.includes(operation.target))) return null;
      order.push(operation.target);
    }
  }
  const endpoints = draftEndpointRoles(draft);
  if (!endpoints) return null;
  const endpointDays = {origin: [...days.keys()][0], destination: [...days.keys()].at(-1)};
  for (const [role, id] of endpoints) {
    const source = [...days.values()].find(ids => ids.includes(id));
    if (!source || moves.some(row => row.target === id && row.parameters.day !== endpointDays[role])) return null;
    source.splice(source.indexOf(id), 1);
    if (role === "origin") days.get(endpointDays[role]).unshift(id);
    else days.get(endpointDays[role]).push(id);
  }
  for (const operation of draft.filter(row => row.type === "set_stop_order")) {
    const order = days.get(operation.parameters.day);
    const index = order?.indexOf(operation.target) ?? -1;
    if (index < 0 || !Number.isInteger(operation.parameters.sequence_index)
        || operation.parameters.sequence_index < 0 || operation.parameters.sequence_index >= order.length) return null;
    order.splice(index, 1);
    order.splice(operation.parameters.sequence_index, 0, operation.target);
  }
  for (const [role, id] of endpoints) {
    const order = days.get(endpointDays[role]);
    if ((role === "origin" ? order[0] : order.at(-1)) !== id) return null;
  }
  return days;
}

function normalizeDayMoves(diff, days) {
  const parent = acceptedStopOrderByDay();
  if (!parent || !Array.isArray(diff?.day_moves)) return null;
  const before = new Map([...parent].flatMap(([day, ids]) => ids.map(id => [id, day])));
  const expected = [...days].flatMap(([day, ids]) => ids.filter(id => before.has(id) && before.get(id) !== day)
    .map(id => ({stop_id: id, from_day: before.get(id), to_day: day})));
  if (diff.day_moves.some(row => !exactKeys(row, ["stop_id", "from_day", "to_day", "owner_strength", "cost"]))
      || !sameJson(diff.day_moves.map(({stop_id, from_day, to_day}) => ({stop_id, from_day, to_day}))
        .sort((a, b) => a.stop_id.localeCompare(b.stop_id)), expected.sort((a, b) => a.stop_id.localeCompare(b.stop_id)))) return null;
  return diff;
}

async function normalizeDayPlanDiff(diff, proposal, draft) {
  const days = draftStopOrderByDay(draft);
  const groups = ["added_stops", "deleted_stops", "day_moves", "time_shifts", "reorder_changes", "lodging_changes", "road_changes"];
  const owned = diff?.schema_version === "plan-diff-v5";
  if (!days || !exactKeys(diff, ["diff_id", "parent_plan_id", "child_plan_id", ...groups,
    "unchanged_days", "weighted_edit_cost", "schema_version", ...(owned ? ["attribute_ownership_evidence"] : [])])
      || !["plan-diff-v1", "plan-diff-v5"].includes(diff.schema_version)
      || !groups.every(key => Array.isArray(diff[key])) || !normalizeDayMoves(diff, days)
      || ["added_stops", "deleted_stops", "time_shifts", "lodging_changes"].some(key => diff[key].length)) return null;
  const costs = groups.flatMap(key => diff[key]);
  if (!Number.isFinite(diff.weighted_edit_cost) || costs.some(row => !Number.isFinite(row?.cost) || row.cost < 0)
      || Math.abs(costs.reduce((sum, row) => sum + row.cost, 0) - diff.weighted_edit_cost) > 1e-8) return null;
  const before = acceptedStopOrderByDay();
  const parentOrders = new Map([...before].flatMap(([, ids]) => ids.map((id, index) => [id, index + 1])));
  const expectedReorders = [...days].flatMap(([day, ids]) => ids.flatMap((id, index) => parentOrders.get(id) !== index + 1
    ? [{stop_id: id, day, from_order: parentOrders.get(id), to_order: index + 1}] : []));
  if (!sameJson(diff.reorder_changes.map(({stop_id, day, from_order, to_order}) => ({stop_id, day, from_order, to_order}))
    .sort((a, b) => a.stop_id.localeCompare(b.stop_id)), expectedReorders.sort((a, b) => a.stop_id.localeCompare(b.stop_id)))) return null;
  const changed = [...days.keys()].filter(day => !sameJson(days.get(day), before.get(day)));
  if (!sameJson(diff.road_changes.map(row => row.day).sort((a, b) => a - b), changed)
      || !sameJson(diff.unchanged_days, [...days.keys()].filter(day => !changed.includes(day)))) return null;
  const seed = {parent_plan_id: diff.parent_plan_id, child_plan_id: diff.child_plan_id,
    added: diff.added_stops, deleted: diff.deleted_stops, day_moves: diff.day_moves, time_shifts: diff.time_shifts,
    reorder: diff.reorder_changes, lodging: diff.lodging_changes, road: diff.road_changes,
    unchanged_days: diff.unchanged_days, weighted_edit_cost: diff.weighted_edit_cost};
  if (owned) seed.attribute_ownership_evidence = diff.attribute_ownership_evidence;
  if (`diff_${await computedStableContentHash(seed)}` !== diff.diff_id) return null;
  const requiresOwned = (state.workspace?.attribute_diff_context?.attribute_constraints || []).some(rule =>
    ({day: diff.day_moves, order: diff.reorder_changes})[rule.attribute]?.some(row => row.stop_id === rule.target_stop_id));
  if ((requiresOwned && !owned) || (owned && (proposal.evaluation_certificate?.evaluator_version !== "verify-001-plan-evaluator-v3"
      || !await normalizeCombinedAttributeOwnership(diff, proposal, null)))) return null;
  return diff;
}

function normalizePreviewGeography(value, proposal, routeValidation, draft) {
  const parent = state.workspace?.geography?.plans?.find(plan => plan.plan_id === state.session?.accepted_plan_id);
  if (!parent || parent.plan_id !== proposal.parent_plan_id
      || parent.content_hash !== proposal.parent_plan_content_hash) return null;
  const moved = draft.some(operation => ["set_stop_day", "move_day"].includes(operation.type));
  const removing = draft.some(operation => operation.type === "remove_stop");
  const endpoints = draftEndpointRoles(draft);
  if (!endpoints) return null;
  const structural = proposal.execution_mode !== "trip_replan_independent_evaluation"
    && (moved || removing || endpointRoleEdit(draft) || endpoints.size > 0);
  const assessment = state.workspace?.plan_assessments?.[state.session?.accepted_plan_id];
  const acceptedRoute = assessment?.plan_id === proposal.parent_plan_id
    && assessment.plan_content_hash === proposal.parent_plan_content_hash
    && assessment.certificate?.plan_id === proposal.parent_plan_id
    && assessment.certificate.plan_content_hash === proposal.parent_plan_content_hash
    && assessment.context_snapshot_id === assessment.certificate.route_validation?.context_snapshot_id
    ? assessment.certificate.route_validation : null;
  const inheritedEditRoute = acceptedRoute && ["matrix_id", "context_snapshot_id", "source_bundle_id", "source_content_sha256"]
    .every(key => acceptedRoute[key] === routeValidation[key]);
  // A map stop's two new legs come from the runtime router, recorded in the edit matrix.
  const mapStopRoute = isMapDraft(draft);
  const unchangedCombinedRoute = proposal.execution_mode === "atomic_combined_independent_evaluation"
    && !endpointRoleEdit(draft)
    && draft.every(operation => ["set_stop_duration", "set_stop_time_window", "set_stop_role"].includes(operation.type));
  if (unchangedCombinedRoute && (!inheritedEditRoute || !durationRouteEvidenceUnchanged(value))) return null;
  const savedExcursion = value?.marine_routes?.features?.length > 0
    && value.marine_routes.features.every(row => row.properties?.road_validated === false
      && row.properties?.plan_id === proposal.child_plan_id && row.properties?.travel_mode === "passenger_ferry"
      && row.properties?.schedule_verified === false && row.properties?.reservation_verified === false
      && row.properties?.geometry_source === "schematic_port_to_island"
      && value.stops?.features?.some(stop => stop.properties.stop_id === row.properties.source_stop_id));
  const marineKeys = savedExcursion || proposal.execution_mode === "trip_replan_independent_evaluation"
    && proposal.runtime_execution?.planning_bundle?.plan?.sequence?.includes("channel_islands")
    ? ["marine_routes", "offshore_stops"] : [];
  if (!exactKeys(value, [
    "plan_id", "content_hash", "role", "label", "status", "coverage",
    "route_path", "stops", "validated_legs", "gaps", ...marineKeys,
  ])
      || value.plan_id !== proposal.child_plan_id
      || value.content_hash !== proposal.child_plan_content_hash
      || value.role !== "draft_preview"
      || value.label !== "Evaluated draft preview"
      || value.status !== "ready"
      || !exactKeys(value.coverage, [
        "schema_version", "status", "route_path_node_count", "required_leg_count",
        "road_validated_leg_count", "gap_count", "itinerary_sequence_accounted", "complete",
      ])
      || value.coverage.status !== "complete"
      || value.coverage.complete !== true
      || value.coverage.itinerary_sequence_accounted !== true
      || value.coverage.required_leg_count !== routeValidation.required_leg_count
      || value.coverage.road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.coverage.gap_count !== 0
      || (structural && routeValidation.context_snapshot_id !== acceptedRoute?.context_snapshot_id)
      // A runtime trip matrix must match the parent's certificate source.
      // Schedule-only edits also have to preserve day and path metadata.
      || !routeChainMatchesEvidence(value, routeValidation,
        proposal.execution_mode === "trip_replan_independent_evaluation"
          || (inheritedEditRoute && /^context_trip_[0-9a-f]{16}$/.test(routeValidation.context_snapshot_id)
            && !mapStopRoute && (structural
              ? (moved || removing) && reusesCheckedTripRoads(parent, value, routeValidation)
              : durationRouteEvidenceUnchanged(value))),
        structural || inheritedEditRoute || mapStopRoute)) return null;
  for (const name of ["route_path", "stops", "validated_legs", "gaps"]) {
    const collection = value[name];
    if (!exactKeys(collection, ["type", "features"])
        || collection.type !== "FeatureCollection" || !Array.isArray(collection.features)) return null;
    for (const feature of collection.features) {
      if (!feature || typeof feature !== "object" || Array.isArray(feature)
          || !feature.properties || feature.properties.plan_id !== value.plan_id
          || feature.properties.content_hash !== value.content_hash
          || feature.properties.role !== "draft_preview") return null;
    }
  }
  const acceptedByDay = draftStopOrderByDay(draft);
  if (!acceptedByDay) return null;
  const reorderedDays = structural ? new Set(acceptedByDay.keys())
    : new Set(draft.filter(operation => operation.type === "set_stop_order").map(operation => operation.parameters.day));
  for (const day of reorderedDays) {
    const expectedOrder = acceptedByDay.get(day);
    // The day phase appends a moved stop to its new day unless an order row places it.
    const actualOrder = value.stops.features
      .filter((feature) => feature.properties.day === day)
      .sort((left, right) => left.properties.sequence_index - right.properties.sequence_index)
      .map((feature) => feature.properties.stop_id);
    if (!exactStringArray(actualOrder, expectedOrder)) return null;
  }
  if (structural) {
    const stops = [...value.stops.features].sort((a, b) => a.properties.sequence_index - b.properties.sequence_index);
    const expectedStops = [...acceptedByDay].flatMap(([day, ids]) => ids.map((id, index) => ({id, day, order: index + 1})));
    if (stops.length !== expectedStops.length || stops.some((feature, index) => {
      const expected = expectedStops[index];
      return feature.properties.stop_id !== expected.id || feature.properties.day !== expected.day
        || feature.properties.stop_order !== expected.order || feature.properties.sequence_index !== index + 1;
    })) return null;
    const parentEndpoints = new Map([...acceptedStopRoles()].filter(([, role]) => ENDPOINT_STOP_ROLES.includes(role))
      .map(([id, role]) => [role, id]));
    const firstDay = [...acceptedByDay.keys()][0], lastDay = [...acceptedByDay.keys()].at(-1);
    const path = [...value.route_path.features].sort((a, b) => a.properties.occurrence_index - b.properties.occurrence_index);
    if ((endpoints.has("origin") && path[0]?.properties.node_id !== endpoints.get("origin"))
        || (endpoints.has("destination") && path.at(-1)?.properties.node_id !== endpoints.get("destination"))) return null;
    for (const [day, ids] of acceptedByDay) {
      const byDay = plan => [...plan.validated_legs.features].filter(row => row.properties.day === day)
        .sort((a, b) => a.properties.leg_index - b.properties.leg_index);
      const before = byDay(parent), after = byDay(value);
      // A stay has two verified neighboring legs at one hotel, never a self-road.
      // The draft can gain or lose a stay, but it cannot invent either endpoint.
      const hotel = !before.length && stayDays(parent).get(day)?.properties.node_id;
      if (!before.length && !hotel) return null;
      let origin = hotel || before[0].properties.origin_id;
      let destination = hotel || before.at(-1).properties.destination_id;
      if (!after.length) {
        if (ids.length || !origin || origin !== destination
            || stayDays(value).get(day)?.properties.node_id !== origin) return null;
        continue;
      }
      if (day === firstDay) origin = endpoints.get("origin")
        || (parentEndpoints.has("origin") ? after[0].properties.origin_id : origin);
      if (day === lastDay) destination = endpoints.get("destination")
        || (parentEndpoints.has("destination") ? after.at(-1).properties.destination_id : destination);
      // Cleared endpoints use certificate-bound roads; declared fallback anchors are not public.
      const nodes = [origin, ...ids, destination].filter((id, index, rows) => index === 0 || id !== rows[index - 1]);
      if (after.length !== nodes.length - 1 || after.some((leg, index) =>
        leg.properties.origin_id !== nodes[index] || leg.properties.destination_id !== nodes[index + 1])) return null;
    }
    if (value.validated_legs.features.some(leg => !acceptedByDay.has(leg.properties.day))) return null;
  }
  return value;
}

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

// An ineligible preview may offer one registered replacement per unsafe stop.
// Each offer must name a parent stop the draft leaves alone and a registered
// candidate for exactly that stop.
function validUnsafeStopFixes(fixes, draft) {
  const parentTargets = new Set(state.workspace?.draft_capabilities?.parent_targets || []);
  const replacements = new Map((state.workspace?.draft_capabilities?.candidate_choices || [])
    .map(choice => [choice.candidate_id, choice.replaces_stop_id]));
  const touched = new Set((draft || []).map(operation => operation.target));
  if (!Array.isArray(fixes) || !fixes.length) return false;
  const stops = new Set();
  const candidates = new Set();
  for (const fix of fixes) {
    if (!exactKeys(fix, ["stop_id", "stop_name", "day", "candidate_id", "candidate_name"])
        || typeof fix.stop_id !== "string" || typeof fix.candidate_id !== "string"
        || typeof fix.stop_name !== "string" || !fix.stop_name
        || typeof fix.candidate_name !== "string" || !fix.candidate_name
        || !Number.isInteger(fix.day) || fix.day < 1
        || !parentTargets.has(fix.stop_id) || touched.has(fix.stop_id)
        || replacements.get(fix.candidate_id) !== fix.stop_id
        || stops.has(fix.stop_id) || candidates.has(fix.candidate_id)) return false;
    stops.add(fix.stop_id);
    candidates.add(fix.candidate_id);
  }
  return true;
}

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

// The traveler's edit stays in the draft; the replacement joins it and the
// whole draft is previewed once, so both changes are checked together.
let unsafeStopFixActive = false;
async function applyUnsafeStopFixes() {
  const fixes = currentUnsafeStopFixes();
  if (unsafeStopFixActive || !fixes.length || state.undoPending
      || state.previewRuntime.status === "PREVIEW_RUNNING") return false;
  unsafeStopFixActive = true;
  document.querySelectorAll("[data-unsafe-stop-fix]").forEach(button => { button.disabled = true; });
  try {
    const draft = state.session.draft || [];
    const source = draft.length && draft.every(operation => operation.source === "copilot") ? "copilot" : "map";
    const added = await addDraft(fixes.map(fix => ({
      type: "replace_nearby",
      target: fix.stop_id,
      parameters: { candidate_id: fix.candidate_id },
    })), null, null, source);
    if (!added) return false;
    return await previewDraft();
  } finally {
    unsafeStopFixActive = false;
    document.querySelectorAll("[data-unsafe-stop-fix]").forEach(button => { button.disabled = false; });
  }
}

// The trip still fails its weather check. A separate review can cover only
// edits on other days. Recheck the binding on restore as well as on preview.
function localEditMatchesTrip(proposal) {
  const review = proposal?.edit_review;
  const keys = ["parent_plan_id", "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash",
    "certificate_content_hash", "diff_content_hash"];
  if (proposal?.state !== "ineligible" || proposal.reason !== "independent_evaluation_failed"
      || proposal.acceptance_eligible !== false || proposal.decision_eligible !== false
      || proposal.ranking_eligible !== false || proposal.evaluation_status !== "FAILED"
      || !exactKeys(review, ["schema_version", ...keys, "edited_days", "alerts", "content_hash"])
      || review.schema_version !== "local-edit-review-v1" || !/^[0-9a-f]{16}$/.test(review.content_hash)
      || !keys.every(key => review[key] && review[key] === proposal[key])
      || !Array.isArray(review.alerts) || !review.alerts.length
      || !Array.isArray(review.edited_days) || !review.edited_days.length) return false;
  const parent = acceptedScheduleGeography(proposal);
  const before = state.workspace?.plan_assessments?.[proposal.parent_plan_id]?.certificate;
  const after = proposal.evaluation_certificate || proposal.certificate_schedule_evidence?.certificate_record
    || proposal.runtime_execution?.evaluation_certificate;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const child = proposal.geography_plan;
  if (!parent || !Array.isArray(child?.stops?.features)
      || !Array.isArray(before?.failures) || before.plan_content_hash !== proposal.parent_plan_content_hash
      || after?.content_hash !== proposal.certificate_content_hash || after.artifact_grounding_status !== "PASSED"
      || after.evaluation_status !== "FAILED" || after.reward_eligibility !== false
      || !Array.isArray(after.failures) || after.failures.length !== review.alerts.length
      || !sameJson(diffChangedDays(diff), review.edited_days) || diff?.lodging_changes?.length
      || !sameJson(diff?.unchanged_days, parent.days.filter(day => !review.edited_days.includes(day)))) return false;
  const visit = (plan, id) => plan.stops.features.find(f => f.properties?.stop_id === id);
  return review.alerts.every((alert, i) => {
    if (!exactKeys(alert, ["day", "stop_id"]) || !diff.unchanged_days.includes(alert.day)) return false;
    const failure = after.failures[i];
    const old = visit(parent.plan, alert.stop_id);
    const next = visit(child, alert.stop_id);
    return failure?.code === "weather_infeasible" && failure.category === "hard"
      && sameJson(failure.evidence_refs, [alert.stop_id]) && before.failures.some(f => sameJson(f, failure))
      && old?.properties.day === alert.day && old.properties.inspector_metadata?.weather_feasible === false
      && next?.properties.day === alert.day && sameJson(old.geometry, next.geometry)
      && ["name", "stop_order", "visit_duration_minutes", "inspector_metadata"].every(key =>
        sameJson(old.properties[key], next.properties[key]));
  });
}

async function normalizeEvaluatedPreviewResponse(value, expected) {
  if (!exactKeys(value, ["proposal", "session"])) return null;
  const { proposal, session } = value;
  // A repeat may return the exact saved evaluation without advancing the revision.
  const replay = session?.revision === expected.revision
    && ["eligible", "ineligible"].includes(expected.replaySession?.proposal?.state)
    && sameJson(session, expected.replaySession)
    && sameJson(proposal, expected.replaySession.proposal);
  const orderOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_order");
  const dayOnly = expected.draft.length > 0
    && expected.draft.every((operation) => ["set_stop_day", "move_day"].includes(operation.type));
  const durationDraftOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_duration");
  const timeWindowDraftOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_time_window");
  const ownedScheduleEdit = (durationDraftOnly || timeWindowDraftOnly)
    && (state.workspace?.attribute_diff_context?.attribute_constraints || []).some(rule =>
      rule.attribute === (durationDraftOnly ? "duration" : "time_window")
        && expected.draft.some(operation => operation.target === rule.target_stop_id));
  const durationOnly = durationDraftOnly && !ownedScheduleEdit;
  const timeWindowOnly = timeWindowDraftOnly && !ownedScheduleEdit;
  const roleOnly = expected.draft.length > 0
    && expected.draft.every((operation) => operation.type === "set_stop_role") && !endpointRoleEdit(expected.draft);
  const mapStopOnly = isMapDraft(expected.draft);
  const directEditOnly = dayOnly || orderOnly || durationOnly || timeWindowOnly || roleOnly || mapStopOnly;
  const combined = ownedScheduleEdit || (!directEditOnly && expected.draft.some(operation => [
    "set_stop_day", "move_day", "set_stop_order", "set_stop_duration", "set_stop_time_window", "set_stop_role",
  ].includes(operation.type)));
  if (!exactKeys(session, [
    "schema_version", "session_id", "trip_id", "run_id", "revision", "accepted_plan_id",
    "selected_day", "selected_stop_id", "selected_segment_id", "selected_candidate_id",
    "selected_alternative_id", "draft", "proposal", "permission_decisions", "conversation_id",
  ])
      || session.schema_version !== "workspace-context-v1"
      || session.session_id !== expected.session_id
      || session.trip_id !== expected.trip_id || session.run_id !== expected.run_id
      || session.accepted_plan_id !== expected.accepted_plan_id
      || (!replay && session.revision !== expected.revision + 1)
      || canonicalJson(session.draft) !== canonicalJson(expected.draft)
      || !sameJson(session.permission_decisions, expected.permission_decisions)
      || session.conversation_id !== expected.conversation_id) return null;
  const proposalKeys = [
    "schema_version", "state", "reason", "eligibility", "provenance", "execution_mode",
    "expected_revision", "session_revision", "draft_content_hash", "draft_operation_ids",
    "message", "parent_plan_id", "parent_plan_content_hash", "child_plan_id",
    "child_plan_content_hash", "certificate_id", "certificate_content_hash", "diff_id",
    "diff_content_hash", "diff_identity", "evaluation_status", "certificate_identity",
    "route_validation", "route_validation_identity", "evidence", "geography_plan",
    "compiled_request", "repair",
    ...(proposal?.child_plan_id === null ? ["blocking_findings"] : []),
    ...(["deterministic_repair_pipeline", "atomic_combined_independent_evaluation", "trip_replan_independent_evaluation"].includes(proposal?.execution_mode) ? ["runtime_execution"] : []),
    "decision_eligible", "ranking_eligible", "acceptance_eligible", "acceptance_blocking_code",
    ...(proposal?.state === "ineligible" && proposal && Object.hasOwn(proposal, "unsafe_stop_fixes") ? ["unsafe_stop_fixes"] : []),
    ...(proposal?.state === "ineligible" && Object.hasOwn(proposal, "edit_review") ? ["edit_review"] : []),
    ...((orderOnly || dayOnly || mapStopOnly) ? ["evaluation_certificate", "plan_diff"] : []),
    ...((durationOnly || timeWindowOnly) ? [
      "plan_diff", "schedule_impact", "schedule_impact_identity", "certificate_schedule_evidence",
    ] : []),
    ...(roleOnly ? [
      "plan_diff", "role_impact", "role_impact_identity", "certificate_role_evidence",
      "role_proposal_integrity",
    ] : []),
  ];
  const draftHash = await computedDraftContentHash(expected.draft);
  const operationIds = expected.draft.map((operation) => operation.operation_id);
  if (!exactKeys(proposal, proposalKeys)
      || proposal.schema_version !== "draft-preview-v1"
      || !["eligible", "ineligible", "blocked", "failed", "not_evaluated"].includes(proposal.state)
      || proposal.eligibility !== (["eligible", "ineligible"].includes(proposal.state)
        ? proposal.state : "not_evaluated")
      || !(proposal.reason === null || typeof proposal.reason === "string")
      || !["deterministic_repair_pipeline", "independent_evaluated_direct_edit", "independent_evaluated_combined_edit"].includes(proposal.provenance)
      || !["deterministic_repair_pipeline", "typed_direct_edit_independent_evaluation", "atomic_combined_independent_evaluation", "trip_replan_independent_evaluation"].includes(proposal.execution_mode)
      || proposal.expected_revision !== session.revision - 1
      || proposal.session_revision !== session.revision
      || draftHash === null || proposal.draft_content_hash !== draftHash
      || !exactStringArray(proposal.draft_operation_ids, operationIds)
      || typeof proposal.message !== "string"
      || proposal.parent_plan_id !== expected.accepted_plan_id
      || proposal.parent_plan_content_hash !== expected.parent_plan_content_hash
      || !/^[0-9a-f]{16}$/.test(proposal.parent_plan_content_hash)
      || !exactKeys(proposal.compiled_request, ["schema_version", "source_request_id", "operations"])
      || proposal.compiled_request.schema_version !== "typed-repair-request-v1"
      || typeof proposal.compiled_request.source_request_id !== "string"
      || !proposal.compiled_request.source_request_id
      || proposal.compiled_request.source_request_id.length > 128
      || canonicalJson(proposal.compiled_request.operations)
        !== canonicalJson(draftHashRecords(expected.draft))
      || proposal.decision_eligible !== (proposal.state === "eligible")
      || proposal.ranking_eligible !== false
      || proposal.acceptance_eligible !== (proposal.state === "eligible")
      || proposal.acceptance_blocking_code !== (proposal.state === "eligible" ? null : "proposal_not_eligible")) return null;
  if (!exactKeys(session.proposal, proposalKeys)
      || !sameJson(previewProposalBinding(session.proposal), previewProposalBinding(proposal))) return null;
  if (Object.hasOwn(proposal, "unsafe_stop_fixes")
      && (!validUnsafeStopFixes(proposal.unsafe_stop_fixes, expected.draft)
        || !sameJson(session.proposal.unsafe_stop_fixes, proposal.unsafe_stop_fixes))) return null;
  if (proposal.execution_mode === "deterministic_repair_pipeline"
      && !normalizeRuntimeExecution(proposal.runtime_execution, proposal)) return null;
  if (proposal.execution_mode === "atomic_combined_independent_evaluation"
      && !await normalizeCombinedRuntimeExecution(proposal.runtime_execution, proposal, expected.draft)) return null;
  if (proposal.execution_mode === "trip_replan_independent_evaluation"
      && !await normalizeTripPlanningExecution(proposal.runtime_execution, proposal, expected.draft)) return null;
  const roleProposalIntegrity = roleOnly
    ? await normalizeRoleProposalIntegrity(proposal.role_proposal_integrity, proposal)
    : null;
  if (roleOnly && !roleProposalIntegrity) return null;
  const deterministicPipeline = proposal.provenance === "deterministic_repair_pipeline"
    && proposal.execution_mode === "deterministic_repair_pipeline";
  if ((directEditOnly && (
    proposal.provenance !== "independent_evaluated_direct_edit"
      || proposal.execution_mode !== "typed_direct_edit_independent_evaluation"
  )) || (combined && (proposal.provenance !== "independent_evaluated_combined_edit"
    || proposal.execution_mode !== "atomic_combined_independent_evaluation"))
    || (!directEditOnly && !combined && !deterministicPipeline
      && !(proposal.execution_mode === "trip_replan_independent_evaluation"
        && expected.draft.length === 1 && expected.draft[0].type === "replan_trip"))) return null;
  const identityKeys = ["matrix_id", "context_snapshot_id", "source_bundle_id", "source_content_sha256"];
  if (!exactKeys(proposal.route_validation_identity, identityKeys)
      || !exactKeys(proposal.diff_identity, ["diff_id", "parent_plan_id", "child_plan_id", "content_hash"])
      || !exactKeys(proposal.certificate_identity, [
        "certificate_id", "plan_id", "plan_content_hash", "content_hash",
      ])
      || !exactKeys(proposal.evidence, [
        "artifact_grounding_status", "hard_feasibility_status", "evaluation_status",
        "comparison_eligibility", "route_validation", "requested_method", "executed_method",
      ])) return null;
  const hasChild = proposal.child_plan_id !== null;
  if (!hasChild) {
    if (!["blocked", "failed", "not_evaluated"].includes(proposal.state) || proposal.reason === null
        || !Array.isArray(proposal.blocking_findings)
        || proposal.blocking_findings.some((finding) => !finding || typeof finding.code !== "string"
          || typeof finding.corrective_action !== "string")
        || proposal.child_plan_content_hash !== null || proposal.certificate_id !== null
        || proposal.certificate_content_hash !== null || proposal.diff_id !== null
        || proposal.diff_content_hash !== null || proposal.evaluation_status !== null
        || proposal.geography_plan !== null || proposal.repair !== null
        || Object.keys(proposal.route_validation).length !== 0
        || Object.values(proposal.diff_identity).some((item) => item !== null)
        || Object.values(proposal.certificate_identity).some((item) => item !== null)
        || Object.values(proposal.route_validation_identity).some((item) => item !== null)) return null;
    return { proposal, session: { ...session, proposal } };
  }
  if (!["eligible", "ineligible"].includes(proposal.state)
      || !/^plan_[0-9a-f]{16}$/.test(proposal.child_plan_id)
      || !/^[0-9a-f]{16}$/.test(proposal.child_plan_content_hash)
      || !/^diff_[0-9a-f]{16}$/.test(proposal.diff_id)
      || !/^[0-9a-f]{16}$/.test(proposal.diff_content_hash)
      || !/^cert_[0-9a-f]{16}$/.test(proposal.certificate_id)
      || !/^[0-9a-f]{16}$/.test(proposal.certificate_content_hash)
      || proposal.diff_identity.diff_id !== proposal.diff_id
      || proposal.diff_identity.parent_plan_id !== proposal.parent_plan_id
      || proposal.diff_identity.child_plan_id !== proposal.child_plan_id
      || proposal.diff_identity.content_hash !== proposal.diff_content_hash
      || proposal.certificate_identity.certificate_id !== proposal.certificate_id
      || proposal.certificate_identity.plan_id !== proposal.child_plan_id
      || proposal.certificate_identity.plan_content_hash !== proposal.child_plan_content_hash
      || proposal.certificate_identity.content_hash !== proposal.certificate_content_hash) return null;
  if ((orderOnly || dayOnly || mapStopOnly) && (
    !await normalizeDirectCertificateRecord(proposal.evaluation_certificate, proposal)
    || proposal.plan_diff?.diff_id !== proposal.diff_id
    || proposal.plan_diff?.parent_plan_id !== proposal.parent_plan_id
    || proposal.plan_diff?.child_plan_id !== proposal.child_plan_id
    || await computedStableContentHash(proposal.plan_diff) !== proposal.diff_content_hash
  )) return null;
  if (mapStopOnly) {
    const certificate = proposal.evaluation_certificate;
    const pins = expected.draft.filter(row => MAP_DRAFT_OPERATION_TYPES.has(row.type));
    const waypointIds = [...new Set(pins.map(row => row.parameters?.waypoint_id))];
    const swaps = expected.draft.filter(row => row.type === "replace_nearby");
    const expectedAdded = [...waypointIds, ...swaps.map(row => row.parameters.candidate_id)];
    const expectedRemoved = new Set(expected.draft
      .filter(row => row.type === "replace_nearby" || row.type === "remove_stop").map(row => row.target));
    for (const pin of pins) {
      const leg = pin.parameters?.insertion?.route_leg_id;
      if (leg?.startsWith("swap_visit__")) expectedRemoved.add(leg.slice("swap_visit__".length));
    }
    const removed = (proposal.plan_diff.deleted_stops || []).map(change => change?.stop_id);
    const added = Array.isArray(proposal.plan_diff.added_stops)
      ? proposal.plan_diff.added_stops.map(change => change?.stop_id) : [];
    if (waypointIds.some(id => typeof id !== "string" || !/^waypoint_[0-9a-f]{32}$/.test(id))
        || canonicalJson([...added].sort()) !== canonicalJson(expectedAdded.sort())
        || canonicalJson(removed.sort()) !== canonicalJson([...expectedRemoved].sort())
        || proposal.state !== (certificate.failure_count ? "ineligible" : "eligible")
        || proposal.evaluation_status !== (certificate.failure_count ? "FAILED"
          : certificate.warning_count ? "PASSED_WITH_WARNINGS" : "PASSED")) return null;
  }
  if (dayOnly) {
    const certificate = proposal.evaluation_certificate;
    if (!await normalizeDayPlanDiff(proposal.plan_diff, proposal, expected.draft)
        || proposal.repair?.tradeoffs?.weighted_edit_cost !== proposal.plan_diff.weighted_edit_cost
        || proposal.repair?.tradeoffs?.preservation_rate !== 1
        || proposal.state !== (certificate.failure_count ? "ineligible" : "eligible")
        || proposal.evaluation_status !== (certificate.failure_count ? "FAILED"
          : certificate.warning_count ? "PASSED_WITH_WARNINGS" : "PASSED")) return null;
  }
  const routeValidation = normalizeRouteValidation(proposal.route_validation);
  if (!routeValidation) return null;
  const planDiff = durationOnly
    ? await normalizeDurationPlanDiff(proposal.plan_diff, proposal, expected.draft)
    : timeWindowOnly
      ? await normalizeTimeWindowPlanDiff(proposal.plan_diff, proposal, expected.draft)
      : roleOnly
        ? await normalizeRolePlanDiff(proposal.plan_diff, proposal, expected.draft)
        : null;
  const scheduleImpact = planDiff && (durationOnly || timeWindowOnly)
    ? await (durationOnly ? normalizeDurationScheduleImpact : normalizeTimeWindowScheduleImpact)(
      proposal.schedule_impact,
      proposal.schedule_impact_identity,
      proposal,
      planDiff,
      routeValidation,
    ) : null;
  const certificateScheduleEvidence = scheduleImpact && (durationOnly || timeWindowOnly)
    ? await (durationOnly
      ? normalizeCertificateScheduleEvidence
      : normalizeTimeWindowCertificateScheduleEvidence)(
      proposal.certificate_schedule_evidence, proposal, scheduleImpact,
    ) : null;
  const roleImpact = planDiff && roleOnly
    ? await normalizeRoleImpact(
      proposal.role_impact, proposal.role_impact_identity,
      proposal, planDiff, routeValidation,
    ) : null;
  const certificateRoleEvidence = roleImpact && roleOnly
    ? await normalizeRoleCertificateEvidence(
      proposal.certificate_role_evidence, proposal, roleImpact, planDiff,
    ) : null;
  if (!routeValidation
      || !identityKeys.every((key) => proposal.route_validation_identity[key] === routeValidation[key])
      || !sameJson(proposal.evidence.route_validation, routeValidation)
      || proposal.evidence.evaluation_status !== proposal.evaluation_status
      || proposal.evidence.comparison_eligibility !== proposal.eligibility
      || !["PASSED", "PASSED_WITH_WARNINGS", "FAILED"].includes(proposal.evaluation_status)
      || !normalizePreviewRepair(proposal.repair, proposal)
      || !normalizePreviewGeography(
        proposal.geography_plan, proposal, routeValidation, expected.draft,
      )
      || (durationOnly && (
        !planDiff
          || !scheduleImpact
          || !certificateScheduleEvidence
          || !durationRouteEvidenceUnchanged(proposal.geography_plan)
          || planDiff.duration_changes.some(change => {
            const stop = proposal.geography_plan.stops.features.find(feature => feature.properties.stop_id === change.stop_id);
            return !stop || stop.properties.visit_duration_minutes !== change.to_minutes
              || !sameJson(stop.properties.inspector_metadata?.duration_constraint, change.to_constraint);
          })
          || proposal.repair.changed.added.length !== 0
          || proposal.repair.changed.removed.length !== 0
          || proposal.repair.changed.road_change_count !== 0
          || proposal.repair.changed.lodging_change_count !== 0
          || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
          || proposal.repair.tradeoffs.preservation_rate !== 1
          || proposal.repair.tradeoffs.utility_retained !== null
          || (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== undefined
            && certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== 0)
          || proposal.repair.tradeoffs.weather_risk_delta
            !== (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
          || proposal.evaluation_status !== certificateScheduleEvidence.evaluation_status
          || proposal.evidence.hard_feasibility_status !== (
            certificateScheduleEvidence.failure_codes.length ? "FAILED" : "PASSED"
          )
          || proposal.state !== (
            certificateScheduleEvidence.failure_codes.length ? "ineligible" : "eligible"
          )
          || proposal.reason !== (
            certificateScheduleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
          )
      ))) return null;
  if (timeWindowOnly && (
    !planDiff
      || !scheduleImpact
      || !certificateScheduleEvidence
      || !durationRouteEvidenceUnchanged(proposal.geography_plan)
      || proposal.repair.changed.added.length !== 0
      || proposal.repair.changed.removed.length !== 0
      || proposal.repair.changed.road_change_count !== 0
      || proposal.repair.changed.lodging_change_count !== 0
      || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
      || proposal.repair.tradeoffs.preservation_rate !== 1
      || proposal.repair.tradeoffs.utility_retained !== null
      || (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== undefined
        && certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta !== 0)
      || proposal.repair.tradeoffs.weather_risk_delta
        !== (certificateScheduleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
      || proposal.evaluation_status !== certificateScheduleEvidence.evaluation_status
      || proposal.evidence.hard_feasibility_status !== (
        certificateScheduleEvidence.failure_codes.length ? "FAILED" : "PASSED"
      )
      || proposal.state !== (
        certificateScheduleEvidence.failure_codes.length ? "ineligible" : "eligible"
      )
      || proposal.reason !== (
        certificateScheduleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
      )
  )) return null;
  if (roleOnly && (
    !planDiff
      || !roleImpact
      || !certificateRoleEvidence
      || !normalizeRoleGeography(proposal.geography_plan, planDiff, roleImpact)
      || proposal.repair.changed.added.length !== 0
      || proposal.repair.changed.removed.length !== 0
      || proposal.repair.changed.road_change_count !== 0
      || proposal.repair.changed.lodging_change_count !== 0
      || proposal.repair.tradeoffs.weighted_edit_cost !== planDiff.weighted_edit_cost
      || proposal.repair.tradeoffs.preservation_rate !== 1
      || proposal.repair.tradeoffs.utility_retained !== null
      || proposal.repair.tradeoffs.weather_risk_delta
        !== (certificateRoleEvidence.certificate_record.metrics.weather_risk_delta ?? null)
      || proposal.evaluation_status !== certificateRoleEvidence.evaluation_status
      || proposal.evidence.hard_feasibility_status !== (
        certificateRoleEvidence.failure_codes.length ? "FAILED" : "PASSED"
      )
      || proposal.state !== (
        certificateRoleEvidence.failure_codes.length ? "ineligible" : "eligible"
      )
      || proposal.reason !== (
        certificateRoleEvidence.failure_codes.length ? "independent_evaluation_failed" : null
      )
  )) return null;
  if (Object.hasOwn(proposal, "edit_review")) {
    if (!localEditMatchesTrip(proposal)) return null;
    const {content_hash, ...proof} = proposal.edit_review;
    if (await computedStableContentHash(proof) !== content_hash) return null;
  }
  return { proposal, session: { ...session, proposal } };
}

function typedEditContract() {
  return normalizeTypedEditCapabilities(state.workspace?.typed_edit_capabilities);
}

function typedEditCapability(type) {
  return typedEditContract()?.operations?.[type] || null;
}

function safeExternalLink(value, label) {
  if (typeof value !== "string") return "Unavailable";
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)
        || parsed.username || parsed.password || !parsed.hostname) return "Unavailable";
    return `<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)} · ${escapeHtml(parsed.hostname)}</a>`;
  } catch {
    return "Unavailable";
  }
}

function candidateStateLabel(burden) {
  const labels = {
    unavailable: "Unavailable / insufficient evidence",
    nearby: "Nearby",
    route_near: "Route-near",
    likely_feasible: "Likely feasible",
    evaluated_feasible: "Evaluated feasible",
    recommended: "Recommended",
  };
  if (burden?.candidate_state === "recommended"
      && !(burden.recommended === true && burden.ranking_eligible === true)) {
    return labels.unavailable;
  }
  return labels[burden?.candidate_state] || labels.unavailable;
}

function normalizeRoute(path) {
  if (path === "/app" || path === "/app/") return "/app/itinerary";
  const allowed = ["/app/itinerary", "/app/map", "/app/repairs", "/app/compare", "/app/evidence"];
  return allowed.includes(path) ? path : "/app/itinerary";
}

const API_ERROR_COPY = {
  owner_sign_in_required: "Please sign in again to open your private workspace.",
  hosted_auth_unavailable: "Sign-in is temporarily unavailable. Your workspace has been kept. Please try again.",
  hosted_state_unavailable: "Your workspace is temporarily unavailable. Saved changes are protected; please try again after the service restarts.",
  invalid_copilot_stream: "The reply could not be read. Check the saved conversation before trying again.",
  copilot_stream_incomplete: "The connection closed before the reply finished. Check its saved status before sending it again.",
  copilot_outcome_unknown: "The provider outcome is unknown. This message will not be sent again automatically; checking it only reconciles saved status.",
  copilot_operation_completed: "This request already has a reply. Nothing was sent again.",
  copilot_retry_target_unknown: "The message to retry is no longer in this conversation. Send it as a new message.",
  copilot_step_record_unavailable: "Copilot could not record this request, so it was not sent. Nothing was changed. Try again in a moment.",
  copilot_result_context_stale: "The itinerary changed while the reply was running. The reply is retained in history but cannot stage changes for this newer itinerary.",
  conversation_turn_limit_reached: "This conversation is full. Start a new conversation before sending another message. No provider call was made.",
  conversation_size_limit_reached: "This conversation has reached its storage limit. Start a new conversation. No provider call was made.",
  draft_pipeline_execution_timed_out: "The repair timed out before evaluation. Your accepted itinerary and staged draft are unchanged.",
  preview_capacity_reached: "The local repair engine is busy. Your draft is unchanged. Wait for a running preview to finish, then try again.",
  preview_execution_timeout: "The repair did not finish in time. No result was applied; your accepted itinerary and staged draft are unchanged.",
  preview_client_disconnected: "The preview connection closed before its result could be applied. Your accepted itinerary is unchanged.",
  official_source_unavailable: "The official road or park bulletin could not be retrieved. The preview is paused, and your saved itinerary is still active. Try again later.",
  trip_planning_evidence_expired: "The road or park checks expired before evaluation. Run Preview again to refresh the checks for this draft.",
  trip_planning_official_access_unresolved: "The official source did not confirm access for this route. Check the park's current access notice before previewing again.",
  trip_planning_avoidance_route_unavailable: "A verified road connection avoiding the requested corridor is unavailable. Review the route and try again. Your draft is still saved.",
  trip_planning_road_connection_unavailable: "The routing service could not verify a driving connection. Your draft is still saved.",
  trip_planning_constraints_infeasible: "No route satisfies the trip constraints together. Review the trip length, required stops and daily driving limit before trying again.",
  trip_planning_required_place_unavailable: "A requested stop is unavailable under the current road or weather checks. Undo this draft and try another stop.",
  trip_planning_driving_limit_exceeded: "The validated driving route exceeds your daily driving limit. Increase the limit or change the stops.",
  trip_planning_dated_profile_requires_clarification: "This trip was planned with rest days, and the dated swap cannot check them. Your saved trip is unchanged. Ask for a new whole-trip plan with your travel dates instead.",
  trip_planning_extension_profile_requires_clarification: "This trip was planned with a pace, interests or rest days that the extra Yosemite days cannot keep. Your saved trip is unchanged. Ask for a new whole-trip plan with the longer stay instead.",
  trip_indoor_budget_exceeded: "The latest drive and visit times exceed your limit. Keep your trip or ask for a shorter stop.",
  trip_planning_solver_timeout: "The optimizer ran out of time before finding a feasible itinerary. Try a simpler draft or preview again.",
  trip_planning_solver_quality: "The search stopped before it could rule out a much shorter route. We kept your saved trip. Retry or set a daily driving limit.",
  trip_planning_stay_day_conflict: "This change would use your hotel rest day. Keep the extra night or move the visit to a different day.",
  trip_planning_stay_hotel_conflict: "A hotel rest day needs the same hotel the night before and after. Unlock one of those nights or move the rest day.",
  trip_planning_overnight_unavailable: "That overnight is outside this trip or unavailable. Review the trip length and the nights you want to keep.",
  trip_map_visit_access_unverified: "Choose a point within 50 m of a drivable road. Your saved trip is unchanged.",
  trip_map_visit_already_present: "This pin is already on your trip. Edit the existing visit instead.",
  trip_revision_mismatch: "The trip or its requirements changed. Review the current draft before trying again.",
  trip_map_visit_mismatch: "The route could not be matched to your pin. Please run the preview again.",
  routing_timeout: "The road service took too long to verify the routes. Try again.",
  routing_rate_limited: "The road service is receiving too many requests. Wait a little, then run Preview again.",
  routing_minute_budget_exceeded: "The road service has reached its short-term request limit. Wait a minute, then run Preview again.",
  routing_daily_budget_exceeded: "The road service has reached its daily request limit. Try Preview again after the quota resets.",
  routing_forbidden_or_quota_exceeded: "The road service rejected access or reached its quota. Try again after its access or quota is restored.",
  preview_network_error: "The connection closed before the browser received the preview result. Reconnect and retry Preview.",
  preview_response_unreadable: "The browser could not read the preview response. Retry Preview.",
  preview_draft_scope_changed: "The draft no longer contains only these exact staged suggestions. No preview was sent; review the current draft in Repairs.",
  request_validation_failed: "The browser and local service use different API versions. Stop the service, restart it, then refresh this page.",
  draft_candidate_target_mismatch: "That candidate cannot replace the selected stop. Choose a compatible candidate.",
  draft_duplicate_operation: "That change is already in the draft.",
  stale_session_revision: "The workspace changed in another action. Refresh the page and try again.",
  invalid_draft_target: "Select an editable stop from the accepted plan, not a repair-preview marker.",
  stop_removal_protected: "This stop is a protected commitment, lodging, a trip endpoint, or the only remaining stop.",
  stop_removal_requires_separate_draft: "Preview or undo the current draft before skipping a stop.",
  routing_unavailable: "Road checks are temporarily unavailable. Try again later.",
  routing_http_error: "The routing service could not check this point. Try again or choose a nearby road.",
  routing_response_invalid: "The road check returned incomplete directions. Try again or choose a nearby road.",
  routing_transport_failure: "Could not reach the routing service. Try the road check again.",
  route_endpoint_mismatch: "The route misses the selected access point. Choose another point on a nearby road.",
  invalid_confirmed_map_operation: "This change could not be saved. Check the location again or choose a nearby road.",
  snap_preview_not_found: "That road-check preview expired. Check road access again.",
  stale_snap_preview: "The draft changed after this road check. Check road access again.",
  snap_preview_expired: "That road-check preview expired. Check road access again.",
  snap_preview_already_consumed: "That road-check preview was already confirmed.",
  snap_warning_acknowledgement_required: "Review and acknowledge the long snap before confirming this waypoint.",
  waypoint_insertion_context_mismatch: "This waypoint's route insertion context changed. Restore its selected route and try again.",
  commitment_permission_required: "This protected commitment needs an explicit permission flow that is not enabled yet. No draft was added.",
  trip_planning_requires_separate_draft: "Finish or undo your current draft before planning a new trip. Your changes are still here.",
  map_stop_requires_separate_draft: "Map visits work with skipped stops and weather replacements. Save or undo the other changes first.",
  draft_conflicts_with_removal: "This stop is already marked to skip. Undo the skip before replacing it.",
  island_excursion_fixed_duration: "Allow 480 minutes for the island excursion. For a shorter visit, replace it with a harbor stop.",
  island_excursion_duplicate: "This trip already includes the ferry excursion. Keep only one crossing in the draft.",
  draft_no_effect: "The trip already matches this edit, so nothing was added.",
  draft_conflicting_day_moves: "This stop already has a conflicting day change in the draft. Undo or revise that change first.",
  draft_conflicting_day_order: "The selected order conflicts with this stop's drafted day. Use the same day or revise the day change first.",
  draft_contains_non_executable_operation: "This draft contains route- or schedule-impact edits that are not enabled for full evaluation. Undo or revise those edits before running evaluated repair.",
  draft_pipeline_diff_invalid: "This draft could not be compared with your accepted trip, so no preview was made. Undo the last change and try again; your accepted trip is unchanged.",
  invalid_route_issue: "Choose a supported route issue and keep the note within 500 characters.",
  invalid_draft_impact_preview: "The local service returned an invalid draft-impact contract. Restart the product before editing.",
  invalid_evaluated_preview: "The evaluated repair response did not match this exact draft, parent, route evidence, or certificate. Nothing was shown as evaluated.",
  unsupported_optimizer_mapping: "This action does not yet have an implemented optimizer mapping. No evaluated repair was run.",
  draft_optimizer_mapping_unsupported: "This draft contains an action without an implemented optimizer mapping. Remove or revise that action before previewing.",
  draft_evaluated_operation_combination_unsupported: "These edits cannot be previewed together. Exact durations, time windows, roles and reorders combine with keep, lock, move, remove, replacement and addition edits; remove any other edit, or any non-exact duration, before previewing.",
  draft_order_index_invalid: "Choose a valid position within the stop's accepted day.",
  duration_mode_evaluation_not_supported: "Preferred, minimum, maximum, and range duration rules remain draft only. Choose Exact to run an evaluated preview.",
  invalid_stop_duration: "Enter an exact whole-minute duration from 15 through 480. No draft was added.",
  invalid_stop_time_window: "Provide at least one zero-padded local-time bound, with earliest service admission no later than latest departure. Cross-midnight windows are not supported.",
  stop_role_evaluation_not_supported: "Structural itinerary roles remain draft only and cannot run an evaluated preview in this slice.",
  invalid_stop_role: "Choose a supported trip-specific itinerary role. No draft was added.",
  copilot_draft_changed: "The draft has changed. Review the current edits before trying again.",
  acceptance_confirmation_required: "Confirm the durable decision before continuing.",
  acceptance_proposal_required: "Run and review an eligible evaluated preview before accepting.",
  acceptance_proposal_invalid: "The evaluated proposal no longer matches the immutable artifacts. Run Preview again.",
  acceptance_pointer_conflict: "Another decision changed the accepted plan. Reload before deciding again.",
  acceptance_idempotency_conflict: "This decision key was already used for a different request.",
  interest_preview_unavailable: "This preview has changed. Preview your changes again to explore nearby places.",
  accepted_plan_requires_new_repair_baseline: "This accepted plan is durable. Start a new repair baseline before adding more edits.",
};

function apiErrorMessage(detail, status) {
  return API_ERROR_COPY[detail] || detail || `Request failed (${status})`;
}

function isBuildMismatch(code) {
  return ["product_client_build_mismatch", "product_server_build_changed"].includes(code);
}

function renderBuildRecovery(code) {
  state.buildRecovery = code;
  state.previewRuntime.epoch += 1;
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#app-shell").hidden = true;
  const screen = $("#loading-screen");
  screen.hidden = false;
  screen.classList.add("recovery-screen");
  const restart = code === "product_server_build_changed";
  screen.innerHTML = `<section class="recovery-card" data-build-recovery="${code}">
    <p class="eyebrow">Workspace update</p><h1>${restart ? "Restart the local app, then reload" : "Reload to use the updated app"}</h1>
    <p>${restart ? "The source files changed after this server started. It cannot safely combine the old backend with new website files. Restart the launcher before continuing." : "This page belongs to a different app build. No new edit or chat request will be sent from this page."}</p>
    <p>Your stored session, drafts, accepted itinerary and conversation have not been cleared.</p>
    <button class="primary" id="reload-current-build" type="button">${restart ? "Reload after restarting" : "Reload updated app"}</button>
  </section>`;
  $("#reload-current-build").addEventListener("click", () => location.reload());
  $("#reload-current-build").focus();
}

async function api(path, { method = "GET", body, headers: extraHeaders = {}, signal, pendingMutation = false, onResponse } = {}) {
  const quietCheck = method !== "GET" && !path.endsWith("/draft/impact-preview") && !pendingMutation
    ? quietWorkspaceCheck() : null;
  if (quietCheck) await quietCheck;
  if (state.mutationRecovery?.blocked && method !== "GET" && !path.endsWith("/draft/impact-preview") && !pendingMutation) {
    throw Object.assign(new Error("Resolve the saved action before continuing. Your message has not been sent."), {code:"mutation_outcome_uncertain"});
  }
  if ((state.workspaceConflict || state.workspaceSyncPending) && method !== "GET" && !path.endsWith("/draft/impact-preview")
      && !(pendingMutation && state.mutationRecovery?.blocked)) {
    throw Object.assign(new Error("Refresh the current workspace before making another change."), {code:"workspace_refresh_required"});
  }
  if (state.buildRecovery) throw Object.assign(new Error(state.buildRecovery), {code:state.buildRecovery, status:409});
  const headers = { Accept: "application/json; profile=trip-map-v1", ...extraHeaders, "X-Product-Build-Id":state.clientBuildId || "" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (state.token) headers["X-Session-Token"] = state.token;
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  onResponse?.(response);
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : null;
  if (!response.ok) {
    if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
    const error = new Error(apiErrorMessage(payload?.detail, response.status));
    error.code = payload?.detail;
    error.status = response.status;
    throw error;
  }
  if (payload?.map_lines_v1 !== undefined) restoreMapLines(payload);
  if (method !== "GET" && !path.endsWith("/draft/impact-preview")) announceWorkspaceChange(payload);
  return payload;
}

function copilotStreamError(code, status = 500, retryable = false) {
  const error = new Error(apiErrorMessage(code, status));
  error.code = code;
  error.status = status;
  error.retryable = retryable;
  return error;
}

function copilotStreamFrame(block) {
  const data = block.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch {
    throw copilotStreamError("invalid_copilot_stream", 502, true);
  }
}

async function streamCopilotMessage(
  path,
  { body, signal, onEvent = () => {} },
) {
  if (state.workspaceConflict || state.workspaceSyncPending) throw copilotStreamError("workspace_refresh_required", 409, false);
  if (state.mutationRecovery?.blocked) throw copilotStreamError("mutation_outcome_uncertain", 409, false);
  if (state.buildRecovery) throw copilotStreamError(state.buildRecovery, 409, false);
  const headers = {
    Accept: "text/event-stream",
    "Content-Type": "application/json",
    "X-Product-Build-Id": state.clientBuildId || "",
  };
  if (state.token) headers["X-Session-Token"] = state.token;
  const response = await fetch(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const payload = contentType.includes("application/json") ? await response.json() : null;
    if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
    throw copilotStreamError(payload?.detail, response.status, response.status >= 500 && !isBuildMismatch(payload?.detail));
  }
  if (contentType.includes("application/json")) return response.json();
  if (!contentType.includes("text/event-stream")) {
    throw copilotStreamError("invalid_copilot_stream", 502, true);
  }

  let buffer = "";
  let completed = null;
  let terminal = false;
  let lastSequence = 0;
  const consume = (block) => {
    const event = copilotStreamFrame(block);
    if (!event) return;
    if (
      event.schema_version !== "copilot-stream-v1"
      || event.client_message_id !== body.client_message_id
      || !Number.isInteger(event.sequence)
      || event.sequence <= lastSequence
      || typeof event.request_id !== "string"
    ) {
      throw copilotStreamError("invalid_copilot_stream", 502, true);
    }
    lastSequence = event.sequence;
    onEvent(event);
    if (event.type === "turn.completed") {
      if (terminal || !event.payload) throw copilotStreamError("invalid_copilot_stream", 502, true);
      terminal = true;
      completed = event.payload;
    } else if (event.type === "turn.failed") {
      if (terminal) throw copilotStreamError("invalid_copilot_stream", 502, true);
      terminal = true;
      throw copilotStreamError(event.code, event.status, event.retryable === true);
    } else if (!["message.accepted", "assistant.status"].includes(event.type)) {
      throw copilotStreamError("invalid_copilot_stream", 502, true);
    }
  };

  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";
      frames.forEach(consume);
      if (done) break;
    }
  } else {
    buffer = await response.text();
  }
  if (buffer.trim()) consume(buffer);
  if (!terminal || !completed) throw copilotStreamError("copilot_stream_incomplete", 502, true);
  return completed;
}

async function boot() {
  try {
    const health = await loadTripHealth(api, text => {
      const label = $("#loading-screen > p");
      if (label) label.textContent = text;
    });
    if (health?.schema_version !== "product-health-v2" || health?.product_id !== "itinerary-repair-copilot") {
      throw new Error("invalid_product_health");
    }
    state.health = health;
    if (!health.core_ready) {
      renderCoreRecovery(health);
      return;
    }

    // The session does not depend on map tiles. Let both start after core health is verified.
    const [payload] = await Promise.all([restoreOrCreateSession(), refreshMapRuntime(health)]);
    state.workspace = payload.workspace;
    state.session = payload.session;
    syncPreviewRuntimeFromSession({ invalidate: false });
    if (payload.mutation_token) state.token = payload.mutation_token;
    state.registry = payload.registry;
    Object.assign(state.interestRegions, restoreInterestPreferences(workspaceStorage, interestPreferencesKey()));
    restorePendingMutationInput();
    try { await mutationRecovery.restore(); } catch { /* The recovery panel retains an unreadable record. */ }
    await loadDraftImpactPreview({ render: false });
    bindEvents();
    applyRuntimeAvailability();
    $("#loading-screen").hidden = true;
    $("#app-shell").hidden = false;
    if (findSelectedStop()) {
      state.mapInteraction.selectionKind = "stop";
      state.mapInteraction.selectedStopPlanId = findSelectedStop().plan_id;
      state.destinationCollapsed = true;
      if (state.session.proposal?.runtime_execution?.planning_bundle?.parameters?.end_city) {
        state.interestRegions.enabled = false;
      }
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const defaultCompareId = state.route === "/app/compare"
      && !state.session.selected_alternative_id
      && !activeProposalPlan() ? recommendedAlternativeId() : null;
    if (defaultCompareId) await selectContext({ selected_alternative_id: defaultCompareId });
    else renderAll();
    if (mutationRecovery.pending) await recoverPendingMutation(false);
    else await copilot.restore();
    if (state.sessionRecoveryNotice) toast(state.sessionRecoveryNotice, true);
    if ($("#loading-screen").dataset?.planTrip === "yes") openTripBrief();
  } catch (error) {
    renderStartupFailure(error);
  }
}

async function refreshMapRuntime(initialHealth = null) {
  if (state.mapRecoveryPending) return false;
  state.mapRecoveryPending = true;
  state.mapConfig = null;
  try {
    for (const delay of [0, 1000, 2000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const health = delay === 0 && initialHealth ? initialHealth : await api("/api/health");
        if (health?.schema_version !== "product-health-v2"
            || health.product_id !== "itinerary-repair-copilot" || !health.core_ready) continue;
        state.health = health;
        const config = await api("/api/map/config");
        state.mapConfig = config?.schema_version === "product-map-configuration-v2" ? config : null;
        if (state.mapConfig?.status === "ready" && component("map")?.status === "ready") return true;
      } catch {
        state.mapConfig = null;
      }
    }
    state.mapConfig = null;
    return false;
  } finally {
    state.mapRecoveryPending = false;
  }
}

async function restoreOrCreateSession() {
  let saved = null;
  try {
    saved = JSON.parse(workspaceStorage.getItem(SESSION_STORAGE_KEY) || "null");
  } catch {
    workspaceStorage.removeItem(SESSION_STORAGE_KEY);
  }
  if (saved?.session_id && saved?.mutation_token) {
    state.token = saved.mutation_token;
    try {
      return await api(`/api/sessions/${encodeURIComponent(saved.session_id)}`);
    } catch (error) {
      if (isBuildMismatch(error?.code)) throw error;
      if (error.status !== 404 || workspaceStorage.getItem(PENDING_MUTATION_KEY)
          || !["unknown_session", "session_not_found", "session_expired"].includes(error.code)) {
        // Only a failed GET for this exact link can offer a fresh editing session.
        if (error.status === 404) error.missingSession = saved.session_id;
        throw error;
      }
      if (error.code === "session_expired") {
        state.sessionRecoveryNotice = "Your editing session expired. Your accepted itinerary is current. Earlier drafts are retained for recovery and have not been reapplied.";
      }
      state.token = null;
      workspaceStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }
  if (workspaceStorage.getItem(PENDING_MUTATION_KEY)) {
    throw new Error("The pending action's workspace credentials could not be restored. Its saved record has been preserved.");
  }
  const payload = await api("/api/sessions", { method: "POST", body: {} });
  state.token = payload.mutation_token;
  workspaceStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
    session_id: payload.session.session_id,
    mutation_token: payload.mutation_token,
  }));
  return payload;
}

function leaveMissingSession(sessionId) {
  const raw = workspaceStorage.getItem(SESSION_STORAGE_KEY);
  const saved = JSON.parse(raw || "null");
  if (!sessionId || saved?.session_id !== sessionId || saved.mutation_token !== state.token) return false;
  // Keep the link with its session-scoped journal. Never replay it on a different trip.
  const archive = SESSION_STORAGE_KEY + ".unavailable:" + sessionId;
  workspaceStorage.setItem(archive, raw);
  if (workspaceStorage.getItem(archive) !== raw) return false;
  workspaceStorage.removeItem(SESSION_STORAGE_KEY);
  return true;
}

const COMPONENT_COPY = {
  registry: "The run registry could not be validated.",
  default_workspace: "The pinned default workspace could not be loaded.",
  state_store: "Local product state is not writable or could not be verified.",
  map: "The selected local map service is unavailable. The textual route remains available.",
  openai: "The selected Copilot provider is not configured. No deterministic fallback was selected.",
};

const STATUS_CODE_COPY = {
  legacy_state_deferred: "Existing local decisions were preserved for validated review in W5; no automatic import occurs.",
  openai_not_configured: "The selected OpenAI provider is not configured. No deterministic fallback was used.",
  openai_transport_unavailable: "The selected OpenAI provider could not be initialized. No deterministic fallback was used.",
};

function componentMessage(component) {
  return STATUS_CODE_COPY[component.code] || COMPONENT_COPY[component.name] || component.code;
}

function componentEntries(health, statuses) {
  return Object.values(health?.components || {}).filter((component) => statuses.includes(component.status));
}

function renderCoreRecovery(health) {
  const failures = componentEntries(health, ["failed"]);
  const items = failures.length ? failures : [{ name: "runtime", code: "product_core_not_ready" }];
  $("#loading-screen").classList.add("recovery-screen");
  $("#loading-screen").innerHTML = `<section class="recovery-card" aria-labelledby="recovery-title">
    <span class="recovery-mark" aria-hidden="true">!</span>
    <p class="eyebrow">Local product recovery</p>
    <h1 id="recovery-title">The workspace is not ready</h1>
    <p>No session was created and all mutation controls remain unavailable.</p>
    <ul class="component-list">${items.map((component) => `<li><strong>${escapeHtml(component.name.replaceAll("_", " "))}</strong><span>${escapeHtml(componentMessage(component) || "A required runtime component failed validation.")}</span><code>${escapeHtml(component.code)}</code></li>`).join("")}</ul>
    <button class="primary" type="button" id="retry-runtime">Retry readiness check</button>
  </section>`;
  $("#retry-runtime").addEventListener("click", () => location.reload());
}

function renderStartupFailure(error) {
  if ($("#loading-screen")?.querySelector?.(".hosted-login")) return;
  if (isBuildMismatch(error?.code)) return renderBuildRecovery(error.code);
  const full = error?.code === "session_capacity_reached";
  const missing = error?.missingSession;
  const code = missing ? "editing_session_unavailable" : full ? error.code
    : error?.message === "invalid_product_health" ? "invalid_product_health"
    : state.health?.core_ready ? "workspace_unavailable" : "health_unavailable";
  const copy = missing
    ? ["Your previous editing session is unavailable", "The server could not find this session. Start a new one to continue. Unconfirmed changes stay on this device and won’t be applied automatically.", "Try the previous session again"]
    : full
    ? ["Too many trips are open right now", "Every trip workspace on this server was used within the last hour, so a new one could not be started. Return to a tab that is already open, or try again later.", "Try again"]
    : code === "workspace_unavailable"
    ? ["We couldn’t open your trip", "The trip server is online. Retry opening your workspace or return to sign in.", "Try again"]
    : ["Copilot could not start", "Check your connection and try again in a moment.", "Try again"];
  $("#loading-screen").classList.add("recovery-screen");
  $("#loading-screen").innerHTML = `<section class="recovery-card" aria-labelledby="recovery-title">
    <span class="recovery-mark" aria-hidden="true">!</span>
    <p class="eyebrow">California Coast</p>
    <h1 id="recovery-title">${copy[0]}</h1>
    <p>${copy[1]}</p>
    <details><summary>Connection details</summary><code>${code}</code></details>
    ${missing ? `<button class="primary" type="button" id="resume-saved-trip">${accountName() ? "Open my saved trip" : "Start a new session"}</button>` : ""}
    <button class="${missing ? "secondary" : "primary"}" type="button" id="retry-runtime">${copy[2]}</button>
    ${window.PRODUCT_DEPLOYMENT?.username_accounts ? '<button type="button" id="startup-sign-in">Back to sign in</button>' : ""}
  </section>`;
  $("#retry-runtime").addEventListener("click", () => location.reload());
  $("#resume-saved-trip")?.addEventListener("click", () => {
    try {
      if (leaveMissingSession(missing)) return location.reload();
    } catch { /* Preserve the only copy when storage is blocked. */ }
    $("#recovery-title").textContent = "Couldn’t preserve the previous session. Try again in the original tab.";
  });
  $("#startup-sign-in")?.addEventListener("click", async () => {
    try { await signOutHosted(); } finally { location.reload(); }
  });
}

function component(name) {
  return state.health?.components?.[name] || null;
}

function applyRuntimeAvailability() {
  const unavailable = componentEntries(state.health, ["degraded", "failed"]);
  if (component("map")?.status === "ready" && state.mapConfig?.status !== "ready") {
    unavailable.push({ name: "map", code: "map_configuration_unavailable" });
  }
  const banner = $("#runtime-banner");
  const mapReady = component("map")?.status === "ready" && state.mapConfig?.status === "ready";
  banner.hidden = unavailable.length === 0;
  $("#app-shell").classList.toggle("has-runtime-banner", unavailable.length > 0);
  if (unavailable.length) {
    const mapOnly = unavailable.every(item => item.name === "map");
    const notice = mapOnly ? "Map offline · You can still review the route."
      : `<strong>Limited local runtime</strong> ${unavailable.map(item => escapeHtml(componentMessage(item))).join(" ")}`;
    banner.innerHTML = `<span>${notice}</span>${mapReady ? "" : '<button type="button" id="retry-map-runtime">Retry map</button>'}`;
    $("#retry-map-runtime")?.addEventListener("click", async () => {
      if (state.mapRecoveryPending) return;
      $("#retry-map-runtime").disabled = true;
      $("#retry-map-runtime").textContent = "Checking map…";
      await refreshMapRuntime();
      applyRuntimeAvailability();
      renderAll();
    });
  } else {
    banner.innerHTML = "";
  }

  $("#layers-button").disabled = !mapReady;
  $("#layers-button").title = mapReady ? "Show route layers" : "Local map layers are unavailable";

  copilot.update();
}

function openTripBrief() {
  if (!copilot.available() || !state.workspace.draft_capabilities?.operations?.replan_trip?.preview_executable) {
    return toast("Trip planning is unavailable in this workspace.", true);
  }
  if (state.session.draft.length) return toast("Save or undo the pending changes first. Your trip text will stay here.", true);
  if (copilot.isBusy() || state.mutationRecovery?.blocked) return toast("Finish the pending action before planning another trip.", true);
  $("#brief-notice").textContent = state.workspace.interaction.provider === "openai"
    ? "Your text goes to OpenAI and appears in chat. Personal interests can guide future trips. For a one-time request, say “just for this trip.”"
    : "Offline demo · Only recognized places and details will appear. Check the list before previewing.";
  $("#trip-brief").showModal();
}

function bindEvents() {
  const signOut = $("#hosted-sign-out");
  const deployment = window.PRODUCT_DEPLOYMENT;
  const accounts = deployment?.username_accounts === true;
  signOut.hidden = deployment?.static_frontend !== true || (deployment?.public_trial === true && !accounts);
  if (accounts) {
    const user = accountName();
    const badge = $(".experiment-badge");
    badge.textContent = user || "Guest";
    badge.title = user ? "Travel preferences saved to this account" : "Sign in to remember preferences across visits";
    if (!user) {
      signOut.textContent = "Sign in";
      signOut.classList.add("guest-sign-in");
    }
  }
  if (!signOut.hidden) signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    const signOutRequest = signOutHosted();
    if (accounts) await signOutRequest;
    // A new traveler should land on their itinerary, even after signing out from Trip checks.
    history.replaceState({}, "", appRouteUrl("/app/itinerary"));
    location.reload();
  });
  $$("[data-route]").forEach((button) => button.addEventListener("click", () => navigate(button.dataset.route)));
  const seeWeather = () => $("#forecast-dialog").showModal();
  $("#forecast-open").addEventListener("click", seeWeather);
  $("#forecast-map").addEventListener("click", seeWeather);
  $("#forecast-close").addEventListener("click", () => $("#forecast-dialog").close());
  $("#forecast-refresh").addEventListener("click", () => void forecast.update(true));
  $("#forecast-options").addEventListener("click", forecast.choose);
  $("#forecast-reschedule").addEventListener("submit", forecast.reschedule);
  $("#toggle-checks").addEventListener("click", event => {
    const button = event.currentTarget;
    button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
  });
  $("#jump-weather").addEventListener("click", () => {
    const alert = $("#day-weather");
    if (alert) alert.open = true;
    $("#preview-weather")?.focus({preventScroll: true});
    $("#repair-panel").scrollIntoView({block: "center"});
  });
  copilot.bind();
  $("#plan-own-trip").addEventListener("click", openTripBrief);
  $("#brief-cancel").addEventListener("click", () => $("#trip-brief").close());
  const brief = $("#brief-text");
  const example = text => {
    brief.value = text;
    brief.focus();
  };
  $("#brief-story").addEventListener("click", () => example("Plan a 3-day drive from San Francisco to Los Angeles. Just for this trip, favor coastal views.\nDay 1 at Golden Gate Bridge (60 min)\nDay 2 at Hearst Castle\nDay 3 at Stearns Wharf."));
  $("#brief-days").addEventListener("click", () => example("San Francisco to Los Angeles\nDay 1: Golden Gate Bridge (60 min)\nDay 2: Hearst Castle\nDay 3: Stearns Wharf"));
  $("#brief-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!brief.value.trim()) return brief.focus();
    const start = $("#brief-date").value;
    const history = $("#brief-history").checked ? "" : SKIP_HISTORY;
    const message = "Plan my California trip\n" + history + (start ? "Departure: " + start + "\n" : "") + brief.value.trim();
    if (message.length > 2000) {
      $("#brief-notice").textContent = `Shorten your request by ${message.length - 2000} characters to include these settings.`;
      return brief.focus();
    }
    $("#trip-brief").close();
    copilot.open($("#plan-own-trip"));
    void copilot.startMessage(message);
  });
  bindWorkspaceSynchronization();
  $("#copilot-input").addEventListener("input", savePendingMutationInput);
  window.addEventListener("pagehide", savePendingMutationInput);
  $("#map-select-button").addEventListener("click", () => setMapInteractionMode("select"));
  $("#map-edit-button").addEventListener("click", () => setMapInteractionMode("edit"));
  $("#map-interest-button").addEventListener("click", () => {
    if (state.route === "/app/itinerary") {
      navigate("/app/map");
      if (state.interestRegions.enabled) {
        $(".interest-region-panel")?.scrollIntoView({ block: "start" });
        return;
      }
    }
    if (state.interestRegions.enabled) {
      resetInterestRegions({hide: true});
      renderMap();
    } else {
      void fetchInterestRegions();
      if (window.matchMedia("(max-width: 820px)").matches) {
        $(".geographic-canvas")?.scrollIntoView({ block: "start" });
      }
    }
  });
  $("#close-map-edit").addEventListener("click", () => $("#map-edit-dialog").close());
  $("#layers-button").addEventListener("click", () => {
    if (state.poiDiscovery.response?.candidates?.length) {
      state.poiDiscovery.showLayer = !state.poiDiscovery.showLayer;
      renderMap();
      toast(`Candidate layer ${state.poiDiscovery.showLayer ? "shown" : "hidden"}. It remains an inspectable discovery layer, not route-valid itinerary evidence.`);
      return;
    }
    const legend = $(".geographic-map-stage .map-legend");
    if (!legend) return;
    legend.hidden = !legend.hidden;
    $("#layers-button").setAttribute("aria-pressed", String(!legend.hidden));
  });
  $("#help-button").addEventListener("click", () => $("#info-dialog").showModal());

  $("#draft-move").addEventListener("click", () => addDraft("move_day", { day: Number($("#destination-day").value) }));
  $("#draft-keep").addEventListener("click", () => addDraft("keep_stop", {}));
  $("#draft-lock").addEventListener("click", () => addDraft("lock_stop", {}));
  $("#draft-remove").addEventListener("click", () => addDraft("remove_stop", {}));
  $("#draft-flexible").addEventListener("click", () => addDraft("mark_flexible", {}));
  $("#draft-feedback").addEventListener("click", () => addDraft(
    "route_feedback",
    { preference: "reduce_contextual_risk" },
    "selected_route",
  ));
  $("#registered-candidate").addEventListener("change", (event) => {
    void selectContext({ selected_candidate_id: event.currentTarget.value || null });
  });
  $("#destination-day").addEventListener("change", refreshCandidateAdditionAvailability);
  $("#draft-replace").addEventListener("click", () => addDraft("replace_nearby", { candidate_id: $("#registered-candidate").value }));
  // The fix offer appears in the chat card and the repair card; both re-render often.
  document.addEventListener("click", (event) => {
    if (!event.target.closest?.("[data-unsafe-stop-fix]")) return;
    event.preventDefault();
    applyUnsafeStopFixes();
  });
  $("#draft-add").addEventListener("click", () => addDraft("add_candidate", { day: Number($("#destination-day").value) }, $("#registered-candidate").value));
  $("#draft-undo").addEventListener("click", undoDraft);
  $("#draft-preview").addEventListener("click", previewDraft);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.mapInteraction.selectionKind === "moving_waypoint"
        && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      selectCustomWaypoint(state.mapInteraction.selectedWaypointId);
    }
    if (event.key === "Escape"
        && state.mapInteraction.selectionKind === "exploratory"
        && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      cancelExploratoryPin();
    }
  });
  window.addEventListener("popstate", () => {
    if (state.planningVisit) state.planningVisit.nextRoute = null;
    const normalized = normalizeRoute(currentAppPath());
    const enteringView = state.route !== normalized;
    state.navigationRevision += 1;
    state.route = normalized;
    renderAll();
    if (enteringView) {
      $("#workspace-content").scrollTop = 0;
      document.scrollingElement.scrollTop = 0;
    }
  });
  setupDockResize();
}

function navigate(route, showingPreview = false) {
  // A card click stages and then checks one trip. Opening Checks between
  // those requests would show the previous route and abandon the second step.
  if (state.planningVisit && !showingPreview) {
    state.planningVisit.nextRoute = route;
    toast("Checking your new route first. The view will open when it’s ready.");
    return;
  }
  const normalized = normalizeRoute(route);
  const enteringView = state.route !== normalized;
  if (currentAppPath() !== normalized) history.pushState({}, "", appRouteUrl(normalized));
  state.navigationRevision += 1;
  state.route = normalized;
  const proposal = state.workspaceSyncPending ? null : state.session.proposal;
  const blockedDatedRepair = proposal?.state === "ineligible" && proposal.runtime_execution?.official_visit_schedule;
  if (enteringView) {
    $("#workspace-content").scrollTop = 0;
    document.scrollingElement.scrollTop = 0;
  }
  if (normalized === "/app/compare" && !blockedDatedRepair && !state.session.selected_alternative_id && !activeProposalPlan()) {
    const recommendedId = recommendedAlternativeId();
    if (recommendedId) {
      void selectContext({ selected_alternative_id: recommendedId });
      return;
    }
  }
  renderAll();
  $("#main-workspace").focus({ preventScroll: true });
}

function recommendedAlternativeId() {
  return (state.workspace?.alternatives || []).find((option) => (
    option.role === "recommended"
    && option.ranking_eligible === true
    && (option.status === "eligible" || option.display_status === "Eligible")
  ))?.plan_id || null;
}

function renderAll() {
  restoreMutationControls();
  renderTrip();
  renderWorkspace();
  renderContextPanel();
  renderMetrics();
  copilot.update();
  updateActiveNav();
  $("#map-interest-button").hidden = !["/app/map", "/app/itinerary"].includes(state.route);
  syncMapModeButtons();
  const shell = $("#app-shell");
  shell.dataset.view = state.route.split("/").at(-1);
  const reviewing = Boolean(state.session.draft.length || state.session.proposal);
  shell.classList.toggle("has-draft", reviewing);
  void forecast.update();
  $("#toggle-checks").hidden = !["/app/itinerary", "/app/map"].includes(state.route);
  const candidates = Boolean(state.poiDiscovery.response?.candidates?.length);
  const layers = $("#layers-button");
  layers.querySelector("span").textContent = candidates ? "Candidates" : "Legend";
  layers.setAttribute("aria-pressed", String(candidates ? state.poiDiscovery.showLayer : true));
  if (!layers.disabled) layers.title = candidates ? "Show or hide candidate places" : "Show or hide the map legend";
  renderMutationRecovery();
}

function syncMapModeButtons() {
  const editButton = $("#map-edit-button");
  const selectButton = $("#map-select-button");
  editButton.classList.toggle("is-active", state.mapInteraction.mode === "edit");
  editButton.setAttribute("aria-pressed", String(state.mapInteraction.mode === "edit"));
  editButton.querySelector("span").textContent = state.mapInteraction.mode === "edit" ? "Editing" : "Edit";
  selectButton.classList.toggle("is-active", state.mapInteraction.mode === "select");
  selectButton.setAttribute("aria-pressed", String(state.mapInteraction.mode === "select"));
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

function timelineForPlan(plan) {
  const accepted = acceptedPlan(state.workspace.geography)
    || state.workspace.geography?.plans?.find((candidate) => candidate.role === "original");
  const proposal = state.session.proposal;
  const previewDays = (proposal?.state === "eligible" || proposal?.edit_review) && proposal.child_plan_id === plan?.plan_id
    && proposal.child_plan_content_hash === plan?.content_hash
    ? diffChangedDays(proposal.plan_diff || proposal.runtime_execution?.plan_diff) || [] : [];
  const templateByDay = new Map(
    (state.workspace.timeline || []).map((day) => [Number(day.day), day]),
  );
  const stopsByDay = new Map();
  (plan?.stops?.features || []).forEach((feature) => {
    const stop = feature.properties || {};
    const day = Number(stop.day);
    if (!Number.isInteger(day)) return;
    if (!stopsByDay.has(day)) stopsByDay.set(day, []);
    stopsByDay.get(day).push({
      id: stop.stop_id,
      name: stop.name || stop.stop_id,
      city: stop.city || null,
      visit: stop.visit_duration_minutes ?? null,
      missingWeather: !Number.isFinite(stop.inspector_metadata?.weather_risk),
      order: Number(stop.stop_order),
    });
  });
  const acceptedByDay = new Map();
  (accepted?.stops?.features || []).forEach((feature) => {
    const stop = feature.properties || {};
    const day = Number(stop.day);
    if (!acceptedByDay.has(day)) acceptedByDay.set(day, []);
    acceptedByDay.get(day).push(`${stop.stop_id}:${Number(stop.stop_order)}`);
  });
  const replan = proposal?.state === "eligible" && proposal.child_plan_id === plan?.plan_id
    && proposal.child_plan_content_hash === plan?.content_hash
    ? state.session.draft?.find(operation => operation.type === "replan_trip")?.parameters : null;
  const count = replan?.total_days ?? replan?.map_days ?? (Number(state.workspace.trip?.day_count) || templateByDay.size);
  const dayCount = Math.max(count, ...stopsByDay.keys(), ...(plan?.validated_legs?.features || [])
    .map(leg => leg.properties?.day).filter(Number.isInteger));
  return Array.from({ length: dayCount }, (_, index) => {
    const day = index + 1;
    const template = templateByDay.get(day) || {};
    const stops = (stopsByDay.get(day) || []).sort((left, right) => left.order - right.order);
    const activeIdentity = stops.map((stop) => `${stop.id}:${stop.order}`);
    const acceptedIdentity = (acceptedByDay.get(day) || []).sort();
    const changed = previewDays.includes(day)
      || [...activeIdentity].sort().join("|") !== acceptedIdentity.join("|");
    return {
      ...template,
      day,
      stops: stops.map((stop) => ({ ...stop, changed })),
      states: [
        ...(plan?.role === "original" && state.workspace.trip?.affected_days?.includes(day) ? ["affected"] : []),
        ...(changed ? ["changed"] : []),
      ],
    };
  });
}
function renderTrip() {
  const { trip } = state.workspace;
  const renderedPlan = activeRenderPlan();
  const timeline = timelineForPlan(renderedPlan);
  const routeNodes = [...(renderedPlan?.route_path?.features || [])]
    .sort((left, right) => Number(left.properties?.occurrence_index) - Number(right.properties?.occurrence_index));
  const accepted = acceptedPlan(state.workspace.geography);
  state.acceptedTimeline = accepted ? (accepted === renderedPlan ? timeline : timelineForPlan(accepted)) : state.workspace.timeline;
  state.previewTimeline = renderedPlan?.plan_id === state.session.proposal?.child_plan_id
    && renderedPlan?.role === "draft_preview" ? timeline : null;
  const endpoint = node => readableRouteAnchor(node?.properties?.node_id).replace(/ International Airport$/i, "");
  $("#trip-kind").textContent = renderedPlan?.plan_id !== accepted?.plan_id ? "Trip preview"
    : state.workspace.accepted_plan_pointer?.decision_id ? "Saved trip" : "Original trip";
  const tripName = state.registry.label?.split(" · ")[0]?.trim();
  const itinerary = tripProfileForPlan(renderedPlan);
  const ownTrip = itinerary?.end_city;
  const dated = Boolean(itinerary?.departure_date);
  $("#trip-title").textContent = ownTrip ? "My California trip" : tripName || trip.title;
  $("#trip-endpoints").textContent = routeNodes.length ? `${endpoint(routeNodes[0])} → ${endpoint(routeNodes.at(-1))}` : "";
  $("#run-label").textContent = state.registry.label;
  const selectedDay = timeline.find(day => day.day === state.session.selected_day);
  const dayLabel = $("#map-day-label");
  if (state.route === "/app/map" && timeline.length) {
    dayLabel.innerHTML = `<select aria-label="Map day" id="map-day-select">${selectedDay ? "" : '<option value="" selected disabled>Day</option>'}${timeline.map(({day}) => `<option value="${day}" ${day === selectedDay?.day ? "selected" : ""}>Day ${day}</option>`).join("")}</select>`;
    dayLabel.querySelector("select").addEventListener("change", event => {
      void selectMapStop({plan_id: renderedPlan?.plan_id, selected_day: Number(event.currentTarget.value)});
    });
  } else dayLabel.textContent = selectedDay ? `Day ${selectedDay.day}` : "Overview";
  const driving = dayDriving(renderedPlan);
  const stays = stayDays(renderedPlan);
  const total = planRouteMinutes(renderedPlan);
  const stopCount = renderedPlan?.stops?.features?.length ?? trip.stop_count;
  $("#trip-metrics").innerHTML = `
    <span>${timeline.length} day${timeline.length === 1 ? "" : "s"}</span>
    <span>${stopCount} stop${stopCount === 1 ? "" : "s"}</span>
    <span>${total === null ? "Drive time unknown" : durationLabel(total) + " driving"}</span>`;
  $("#day-list").innerHTML = timeline.map((day) => {
    const selected = day.day === state.session.selected_day;
    const affected = day.states.includes("affected");
    const weatherConflict = renderedPlan?.stops?.features?.some(({ properties }) =>
      properties?.day === day.day && properties.inspector_metadata?.weather_feasible === false);
    const changed = day.states.includes("changed") || (dated && renderedPlan !== accepted
      && itinerary.departure_date !== state.workspace.draft_capabilities?.operations?.replan_trip?.accepted_profile?.departure_date);
    const minutes = driving.get(day.day);
    const stay = stays.get(day.day)?.properties.node_id;
    const names = day.stops.map(stop => Number.isFinite(stop.visit) ? `${stop.name} (${stop.visit} min)` : stop.name).join(" · ") || (stay ? "Rest day" : minutes > 0 ? "Transfer day" : "No scheduled visits");
    const driveLabel = Number.isFinite(minutes) ? `${durationLabel(minutes)} driving` : "Drive time unavailable";
    const lastLeg = renderedPlan?.validated_legs?.features?.filter(f => f.properties?.day === day.day).at(-1);
    const night = day.day < timeline.length && (stay || lastLeg?.properties?.destination_id);
    return `<button type="button" class="day-card ${selected ? "is-selected" : ""} ${affected ? "is-affected" : ""}" data-day="${day.day}" data-stop="${escapeHtml(day.stops[0]?.id || "")}" title="${escapeHtml(names)}" aria-pressed="${selected}">
      <span class="day-number"><small>Day</small> ${day.day}</span>
      <span class="day-copy"><span class="day-forecast"></span><strong>${escapeHtml(names)}</strong><span>${escapeHtml(driveLabel)}${weatherConflict ? " · Weather" : affected ? " · Disruption" : !dated && day.stops.some(s => s.missingWeather) ? " · Weather incomplete" : changed ? " · Changed" : ""}</span>${night ? `<span>Stay · ${escapeHtml(readableRouteAnchor(night, renderedPlan))}</span>` : ""}<span class="day-budget"></span></span>
      <span class="day-state" aria-label="${changed ? "Changed from accepted itinerary" : affected ? "Original disruption day" : "Recorded day"}">${changed ? "↻" : affected ? "!" : "›"}</span>
    </button>`;
  }).join("");
  $$(".day-card").forEach((button) => button.addEventListener("click", async () => {
    const day = Number(button.dataset.day);
    const selection = { plan_id: renderedPlan?.plan_id, selected_day: day, selected_stop_id: button.dataset.stop || null };
    const revision = state.navigationRevision;
    const ok = await selectMapStop({ ...selection, focusDay: true });
    if (ok && state.navigationRevision === revision && state.route === "/app/itinerary"
        && window.matchMedia("(max-width: 820px)").matches) navigate("/app/map");
  }));
}

function renderWorkspace() {
  if (state.route === "/app/compare") { disposeGeographicMap(); return renderCompare(); }
  disposeCompareWorkspace();
  if (state.route === "/app/evidence") { disposeGeographicMap(); return renderEvidence(); }
  if (state.route === "/app/repairs") { disposeGeographicMap(); return renderRepairHistory(); }
  renderMap();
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

function textualRouteEvidence(plan, daySummary) {
  const routes = [...validatedRouteFeatures(plan)]
    .sort((left, right) => Number(left.properties?.leg_index) - Number(right.properties?.leg_index));
  const gaps = routeGapFeatures(plan);
  const day = Number(state.session.selected_day);
  const firstLeg = routes.find(feature => feature.properties?.day === day)?.properties;
  const continuity = firstLeg && firstLeg.plan_id === plan.plan_id
    && firstLeg.road_validated === true && firstLeg.fallback_used === false
    ? `Day ${day} starts with a verified drive from ${readableRouteAnchor(firstLeg.origin_id)} to ${readableRouteAnchor(firstLeg.destination_id)}.`
    : `No verified first drive is available for Day ${day}.`;
  const validatedCount = routes.filter((feature) => (
    feature.properties?.road_validated === true && feature.properties?.fallback_used === false
  )).length;
  const { eligibility, permissions, certificate } = planPresentationEvidence(plan);
  const bookingImpact = permissions
    ? `${permissions.booked_change_count ?? "Unavailable"} booked changes and ${permissions.locked_change_count ?? "Unavailable"} locked changes recorded.`
    : "No plan-specific booking-change metric is available.";
  const requiredCount = Number(plan?.coverage?.required_leg_count) || routes.length + gaps.length;
  const gapSummary = gaps.length
    ? `${gaps.length} required connection${gaps.length === 1 ? " is" : "s are"} an explicit unvalidated route gap.`
    : "No required route gaps are hidden.";
  const review = state.session.proposal?.edit_review;
  const scope = review && review.child_plan_id === plan.plan_id && review.child_plan_content_hash === plan.content_hash
    && review.certificate_content_hash === certificate?.content_hash
    ? `These changes leave the existing weather alert on Day ${review.alerts.map(a => a.day).join(", ")}. Whole trip`
    : "Eligibility";
  return `${daySummary} ${continuity} ${scope}: ${eligibility}; ${validatedCount}/${requiredCount} required route legs are road validated with no fallback. ${gapSummary} Booking impact: ${bookingImpact}`;
}

function savedDriveLink(plan, day) {
  if (state.workspaceSyncPending || state.workspaceConflict || state.session.draft.length
      || state.session.proposal || state.tripPreviewPlanId || plan?.plan_id !== state.session.accepted_plan_id
      || planRouteMinutes(plan) === null) return "";
  const urls = dayDirectionsUrls(plan, day, state.workspace.accepted_plan_pointer);
  if (!urls) return "";
  const parts = urls.map((url, i) => {
    const label = urls.length > 1 ? ` · Part ${i + 1} of ${urls.length}` : "";
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Day ${day} in Google Maps${label} <span aria-hidden="true">↗</span></a>`;
  });
  return `<div class="drive-link">
    ${urls.length > 1 ? "<small>Open each part in order to keep all stops on mobile.</small>" : ""}
    ${parts.join("<br>")}
    <small>Google recalculates the drive. Check the stops before leaving.</small>
  </div>`;
}

// The saved drive can still be read and edited if the basemap fails. Leave
// incomplete routes and previews in the full review with all their warnings.
function dayJourneyHtml(plan, routeLegs) {
  if (state.session.proposal || state.session.draft.length || state.tripPreviewPlanId
      || state.mapInteraction.mode !== "select" || plan?.plan_id !== state.session.accepted_plan_id
      || planRouteMinutes(plan) === null || hasSeaCrossing(plan, state.session.selected_day)) return "";
  const day = state.session.selected_day;
  const legs = routeLegs.map(leg => leg.properties)
    .filter(leg => leg.day === day).sort((a, b) => a.leg_index - b.leg_index);
  const stay = stayDays(plan).get(day)?.properties.node_id;
  if (stay) return `<section class="day-journey" aria-label="Rest day">
    <header><h2>Day ${escapeHtml(day)} · Rest day</h2><span>No driving</span></header>
    <ol><li><div>Stay at ${escapeHtml(readableRouteAnchor(stay, plan))}</div></li></ol>
  </section>`;
  if (!legs.length || legs.some((leg, i) => i && leg.origin_id !== legs[i - 1].destination_id)) return "";
  const stops = new Map(plan.stops.features.filter(row => row.properties.day === day)
    .map(({properties}) => [properties.stop_id, properties]));
  const editable = state.workspace.draft_capabilities?.parent_targets || [];
  const points = [legs[0].origin_id, ...legs.map(leg => leg.destination_id)];
  const rows = points.map((id, i) => {
    const stop = stops.get(id);
    const label = i === 0 ? "Start" : i === legs.length ? "Finish" : "Stop";
    const edit = stop && editable.includes(id)
      ? `<div class="visit-actions"><button type="button" data-edit-visit="${escapeHtml(id)}" data-icon="edit" aria-label="Edit visit to ${escapeHtml(stop.name || id)}">Edit visit</button>
        ${skipVisitButton(stop, plan)}</div>` : "";
    const drive = legs[i] ? `<span class="journey-drive">${durationLabel(legs[i].duration_s / 60)} drive</span>` : "";
    return `<li><div><div><small>${label}</small><strong>${escapeHtml(stopNameForId(id, plan))}</strong></div>${edit}</div>${drive}</li>`;
  }).join("");
  return `<section class="day-journey" aria-label="Daily drive">
    <header><h2>Day ${escapeHtml(day)}</h2><span>${durationLabel(dayDriving(plan).get(day))} driving</span></header>
    <ol>${rows}</ol>
    ${savedDriveLink(plan, day)}
  </section>`;
}

function textRoutePanelHtml(plan, originalPlan) {
  const selectedDay = Number(state.session.selected_day);
  const stay = stayDays(plan).get(selectedDay)?.properties.node_id;
  const stops = (plan?.stops?.features || [])
    .filter((feature) => Number(feature.properties?.day) === selectedDay)
    .sort((left, right) => Number(left.properties?.stop_order) - Number(right.properties?.stop_order));
  const legs = validatedRouteFeatures(plan)
    .filter((feature) => Number(feature.properties?.day) === selectedDay)
    .sort((left, right) => Number(left.properties?.leg_index) - Number(right.properties?.leg_index));
  const durations = legs.map(routeLegMinutes);
  const duration = stay ? "0 min" : planRouteMinutes(plan) !== null && durations.length && durations.every(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  ) ? durationLabel(durations.reduce((total, value) => total + value, 0)) : "Unavailable";
  const { eligibility, permissions } = planPresentationEvidence(plan);
  const bookingImpact = permissions
    ? `${permissions.booked_change_count ?? "Unavailable"} booked; ${permissions.locked_change_count ?? "Unavailable"} locked changes`
    : "Unavailable";
  const stopOrder = stay ? `Rest day at ${readableRouteAnchor(stay, plan)}` : stops.length
    ? stops.map((feature, index) => `${index + 1}. ${feature.properties?.name || feature.properties?.stop_id}`).join(" → ")
    : legs.length && plan?.stops?.features ? "No sightseeing stops" : "Unavailable";
  const travelLegs = legs.length ? `<ol>${legs.map((feature) => {
    const properties = feature.properties || {};
    const names = routeNamePair(properties, plan);
    const durationMinutes = routeLegMinutes(feature);
    const minutes = durationMinutes !== null
      ? durationLabel(durationMinutes) : "duration unavailable";
    const checked = properties.plan_id === plan.plan_id && properties.road_validated === true && properties.fallback_used === false;
    return `<li>${escapeHtml(names.origin)} → ${escapeHtml(names.destination)} · ${escapeHtml(minutes)} · ${checked ? "road validated" : "unverified"}</li>`;
  }).join("")}</ol>` : stay ? "<p>No driving today.</p>" : "<p>Travel legs are Unavailable for this day.</p>";
  const originalDay = routeSummaryForPlan(originalPlan).split(/(?=Day \d+:)/)
    .find((row) => row.startsWith(`Day ${selectedDay}:`)) || "Unavailable";
  const comparing = originalPlan && (originalPlan.plan_id !== plan?.plan_id || originalPlan.content_hash !== plan?.content_hash);
  const changedRoute = comparing ? `<dt>Original route</dt><dd>${escapeHtml(originalDay)}</dd>` : "";
  return `<section class="text-route-summary" data-plan-id="${escapeHtml(plan?.plan_id || "")}" data-plan-content-hash="${escapeHtml(plan?.content_hash || "")}" aria-label="Selected day route summary">
    <h3>Day ${escapeHtml(selectedDay)} route</h3>
    <dl><dt>Stop order</dt><dd>${escapeHtml(stopOrder)}</dd><dt>Travel duration</dt><dd>${escapeHtml(duration)}</dd>
      ${plan?.plan_id === originalPlan?.plan_id && state.workspace.trip?.affected_days?.includes(selectedDay)
        ? `<dt>Disruption</dt><dd>${escapeHtml(state.workspace.issue.summary)}</dd>` : ""}
      ${changedRoute}<dt>Booking impact</dt><dd>${escapeHtml(bookingImpact)}</dd><dt>Eligibility</dt><dd>${escapeHtml(eligibility)}</dd></dl>
    <h3>Travel legs</h3>${travelLegs}
  </section>`;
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

function candidateCoordinates(candidate) {
  const display = candidate.place?.display_coordinate;
  const access = candidate.selected_access_point?.coordinate;
  const coordinate = (value) => value
    ? `${Number(value.latitude).toFixed(5)}, ${Number(value.longitude).toFixed(5)}`
    : "Unavailable";
  return { display: coordinate(display), access: coordinate(access) };
}

function candidateCardHtml(candidate) {
  const place = candidate.place || {};
  const burden = candidate.burden || {};
  const precheck = candidate.precheck || {};
  const coordinates = candidateCoordinates(candidate);
  const replacement = candidate.registered_replacement;
  const canReplace = replacement?.draft_type === "replace_nearby"
    && replacement.candidate_id === candidate.candidate_id
    && replacement.candidate_id === place.place_id
    && replacement.target_stop_id === state.poiDiscovery.response?.context?.replacement_target_id
    && operationEnabled("replace_nearby");
  const minutes = (value) => unavailable(value, (item) => `${Number(item).toFixed(1)} min`);
  const signedMinutes = (value) => unavailable(value, (item) => {
    const amount = Number(item);
    if (amount < 0) return `${Math.abs(amount).toFixed(1)} min less travel`;
    if (amount > 0) return `${amount.toFixed(1)} min more travel`;
    return "No travel-time change";
  });
  const signedMiles = (value) => unavailable(value, (item) => {
    const amount = Number(item) / 1609.344;
    if (amount < 0) return `${Math.abs(amount).toFixed(1)} mi less`;
    if (amount > 0) return `${amount.toFixed(1)} mi more`;
    return "No distance change";
  });
  const infoLink = place.informational_urls?.length
    ? safeExternalLink(place.informational_urls[0], "Informational source") : "Unavailable";
  const sourceLink = candidate.sources?.length
    ? safeExternalLink(candidate.sources[0].source_url, candidate.sources[0].source_type || "Catalog source")
    : "Unavailable";
  return `<article class="poi-candidate-card" aria-labelledby="poi-candidate-title">
    <span class="status-pill ${burden.recommended === true ? "success" : ""}">${escapeHtml(candidateStateLabel(burden))}</span>
    <h3 id="poi-candidate-title">${escapeHtml(place.name)}</h3>
    <p>${escapeHtml(place.description || "Description unavailable")}</p>
    <dl>
      <dt>Category</dt><dd>${escapeHtml(place.place_categories?.join(", ") || "Unavailable")}</dd>
      <dt>Display point</dt><dd>${escapeHtml(coordinates.display)}</dd>
      <dt>Route access</dt><dd>${escapeHtml(coordinates.access)} · ${escapeHtml(unavailable(candidate.selected_access_point?.access_type))}</dd>
      <dt>Access evidence</dt><dd>${candidate.selected_access_point?.road_validated === true ? "Road-validated access point" : "Not road validated"} · ${escapeHtml(unavailable(candidate.selected_access_point?.access_confidence))}</dd>
      <dt>Marginal travel</dt><dd>${escapeHtml(signedMinutes(burden.marginal_travel_minutes))} · ${escapeHtml(signedMiles(burden.marginal_travel_distance_m))}</dd>
      <dt>Total insertion</dt><dd>${escapeHtml(minutes(burden.total_insertion_minutes))}</dd>
      <dt>Predicted arrival</dt><dd>${escapeHtml(unavailable(precheck.predicted_arrival))}</dd>
      <dt>Open at arrival</dt><dd>${escapeHtml(precheck.open_at_arrival === null ? "Unavailable" : precheck.open_at_arrival ? "Open" : "Closed")}</dd>
      <dt>Visit duration</dt><dd>${escapeHtml(minutes(place.recommended_visit_minutes ?? burden.visit_minutes))}</dd>
      <dt>Parking</dt><dd>${escapeHtml(minutes(burden.parking_minutes))}</dd>
      <dt>Walking</dt><dd>${escapeHtml(minutes(burden.walking_minutes))}</dd>
      <dt>Waiting</dt><dd>${escapeHtml(minutes(burden.waiting_minutes))}</dd>
      <dt>Weather suitability</dt><dd>${escapeHtml(unavailable(place.weather_suitability))}</dd>
      <dt>Schedule precheck</dt><dd>${escapeHtml(unavailable(precheck.status))}</dd>
      <dt>Evaluator state</dt><dd>${burden.evaluated_feasible === true ? "Evaluated feasible" : "Not evaluated feasible"}; ranking ${burden.ranking_eligible === true ? "eligible" : "unavailable"}</dd>
      <dt>Freshness</dt><dd>${escapeHtml(unavailable(place.source_freshness))}</dd>
      <dt>Source IDs</dt><dd>${escapeHtml(place.source_refs?.join(", ") || "Unavailable")}</dd>
    </dl>
    <p class="candidate-links">Official: ${safeExternalLink(place.official_url, "Official site")}<br>Information: ${infoLink}<br>Catalog source: ${sourceLink}</p>
    <p><strong>Blocking evidence:</strong> ${escapeHtml(burden.blocking_codes?.join(", ") || "None recorded")}</p>
    <button type="button" id="use-candidate-replacement" class="primary" ${canReplace ? "" : "disabled title=\"Only an exact server-registered replacement for the selected accepted-plan stop can become a draft\""}>Use as replacement</button>
    <p class="truth-note">Candidate coordinates are display/access evidence only. This card does not make the candidate part of the itinerary or certify feasibility.</p>
  </article>`;
}

function candidateExplorerHtml() {
  const discovery = state.poiDiscovery;
  if (discovery.status === "idle") return "";
  const response = discovery.response;
  const candidates = response?.candidates || [];
  const selected = selectedPoiCandidate();
  const context = response?.context;
  const list = candidates.map((candidate) => {
    const selectedRow = candidate.candidate_id === discovery.selectedCandidateId;
    return `<li><button type="button" data-poi-candidate="${escapeHtml(candidate.candidate_id)}" aria-pressed="${selectedRow}">
      <strong>${escapeHtml(candidate.place?.name || "Unavailable")}</strong>
      <span>${escapeHtml(candidateStateLabel(candidate.burden))}</span>
      <small>${escapeHtml(unavailable(candidate.burden?.marginal_travel_minutes, (value) => Number(value) < 0 ? `${Math.abs(Number(value)).toFixed(1)} min less travel` : `${Number(value).toFixed(1)} min more travel`))}</small>
    </button></li>`;
  }).join("");
  return `<aside class="poi-candidate-drawer" aria-labelledby="poi-candidate-heading">
    <header><div><span class="eyebrow">Route-aware discovery</span><h2 id="poi-candidate-heading">Candidates for this exact route slot</h2></div>
      <button type="button" id="close-poi-candidates" aria-label="Close candidate discovery"></button></header>
    <p class="candidate-context">${context
      ? `Day ${escapeHtml(context.day)} · ${escapeHtml(context.predecessor_id)} → ${escapeHtml(context.successor_id)} · ${escapeHtml(context.kind)}`
      : "Waiting for exact route context."}</p>
    <form id="poi-candidate-filter" class="poi-candidate-filter">
      <label for="poi-role-filter">Role/category <select id="poi-role-filter"><option value="">Any supported role</option>${["attraction", "activity", "meal", "rest_stop", "scenic_stop"].map((role) => `<option value="${role}" ${discovery.role === role ? "selected" : ""}>${escapeHtml(role.replaceAll("_", " "))}</option>`).join("")}</select></label>
      <label for="poi-detour-filter">Maximum detour <select id="poi-detour-filter">${[15, 30, 60, 120].map((value) => `<option value="${value}" ${discovery.maxDetourMinutes === value ? "selected" : ""}>${value} min</option>`).join("")}</select></label>
      <label for="poi-limit-filter">Results <select id="poi-limit-filter">${[3, 5, 10].map((value) => `<option value="${value}" ${discovery.limit === value ? "selected" : ""}>Top ${value}</option>`).join("")}</select></label>
      <button type="submit">Refresh candidates</button>
    </form>
    <label class="candidate-layer-toggle"><input id="poi-layer-toggle" type="checkbox" ${discovery.showLayer ? "checked" : ""} ${candidates.length ? "" : "disabled"}> Show candidate layer (${candidates.length}/10 maximum)</label>
    <div class="candidate-results" role="status">${discovery.status === "loading" ? "Loading route-aware candidate evidence…" : discovery.status === "failed" ? `Candidate discovery unavailable: ${escapeHtml(discovery.error || "Unavailable")}` : candidates.length ? `${candidates.length} candidate${candidates.length === 1 ? "" : "s"}; no automatic recommendation is inferred.` : "No candidates are available for this exact route context."}</div>
    ${list ? `<ol class="poi-candidate-list" aria-label="Route-aware candidates">${list}</ol>` : ""}
    ${selected ? candidateCardHtml(selected) : candidates.length ? "<p>Select a candidate marker or list item to inspect exact evidence.</p>" : ""}
  </aside>`;
}

function currentInterestResponse() {
  const value = state.interestRegions.response;
  const parent = acceptedPlan(activeGeography());
  const displayed = activeRenderPlan();
  return state.interestRegions.enabled && value?.session_id === state.session?.session_id
    && value.session_revision === state.session.revision
    && value.accepted_plan_id === state.session.accepted_plan_id
    && value.accepted_plan_content_hash === parent?.content_hash
    && value.exploration_plan_id === displayed?.plan_id
    && value.exploration_plan_content_hash === displayed?.content_hash
    && value.context.day === state.session.selected_day
    && value.search_context?.area_mode === state.interestRegions.searchArea
    && value.search_context?.radius_km === state.interestRegions.radiusKm
    && value.search_context?.stop_id === state.interestRegions.focusStopId
    && value.context.route_leg_id === interestRouteForDay(displayed)?.route_leg_id ? value : null;
}

// Only locate a unique catalog name. Text never supplies coordinates or permission to edit.
function namedNearbyPlace(answer, points) {
  const words = text => " " + text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  const message = words(answer);
  const matches = points.filter(point => {
    const name = words(point.name);
    return name.length >= 6 && message.includes(name);
  });
  return matches.length === 1 ? matches[0] : null;
}

function selectInterestPlace(placeId) {
  state.interestRegions.selectedId = placeId;
  renderMap();
  // During a refresh the previous canvas is still loading or has been replaced.
  // Locate the new one even when its tiles have not finished loading yet.
  const summary = placeId && $("#check-nearby-stop");
  const target = summary || $(".geographic-canvas") || $(".interest-place-detail");
  target?.scrollIntoView({block: summary ? "end" : "center"});
}

function interestPlaceListHtml(response) {
  if (!response) return "";
  const view = state.interestRegions;
  const query = view.placeSearch.trim().toLocaleLowerCase();
  const regionPoints = interestPlacesInRegion(response, view.massLevel);
  const inside = new Set(regionPoints.map(point => point.place_id));
  const points = (view.placeScope === "region" ? regionPoints : response.poi_predictions)
    .filter(point => `${point.name} ${(point.place_categories || []).join(" ")}`.toLocaleLowerCase().includes(query));
  if (!response.personalization) points.sort((a, b) => (a.distance_from_focus_km || 0) - (b.distance_from_focus_km || 0)
      || b.interest_probability_mean - a.interest_probability_mean || a.name.localeCompare(b.name));
  const hasRegion = response.surface.status === "ready";
  return `<p role="status">${points.length} matching ${points.length === 1 ? "place" : "places"} · ${response.poi_predictions.length} nearby in this catalog.</p>
    ${points.length ? `<ol class="interest-place-list">${points.map(point => `<li><button type="button" data-interest-place="${escapeHtml(point.place_id)}" aria-pressed="${point.place_id === view.selectedId}">
      <strong>${escapeHtml(point.name)}${point.feedback === 1 ? " · Liked" : point.feedback === -1 ? " · Disliked" : ""}</strong>
      <span>${escapeHtml((point.place_categories || []).map(humanLabel).join(" · ") || "Map location")}${Number.isFinite(point.distance_from_focus_km) ? ` · ${point.distance_from_focus_km.toFixed(1)} km from search center` : ""}</span>
      ${point.description && !/^(Community-mapped place\.|California State Parks mapped park entry\.)/.test(point.description)
        ? `<small>${escapeHtml(point.description.slice(0, 112))}${point.description.length > 112 ? "…" : ""}</small>` : ""}
      <small>Locate on map · Check access before visiting</small>
    </button><details><summary>Why this place?</summary>
      <small>${hasRegion ? inside.has(point.place_id) ? "Inside selected boundary" : "Outside selected boundary" : "Boundary unavailable"} · ${Math.round(point.interest_probability_mean * 100)}% estimated interest · 90% model interval: ${point.interest_probability_interval.map(value => `${Math.round(value * 100)}%`).join("–")} · ${escapeHtml(humanLabel(point.feasibility_status))}</small>
    </details></li>`).join("")}</ol>` : response.poi_predictions.length ? "<p>No catalog places match this filter. Try All nearby places or another search.</p>" : "<p>No nearby places are recorded for this route yet. Choose another day or route to explore.</p>"}`;
}

function interestPlaceDataHtml(data) {
  if (!data) return "";
  const label = {live: "Online places", fresh_cache: "Saved online places", stale_cache: "Older saved online places", bundled_fallback: "Saved place catalog"}[data.status] || "Place data";
  const date = Date.parse(data.fetched_at || data.bundled_snapshot_at || "");
  const updated = Number.isFinite(date) ? ` · ${data.fetched_at ? "fetched" : "map snapshot"} ${new Date(date).toLocaleString()}` : "";
  const note = data.error_code === "nearby_cache_write_failed" ? " These online results could not be saved for reopening."
    : data.error_code === "nearby_response_limit_exceeded" ? " Online search was too broad; try a smaller radius."
    : ["nearby_refresh_cooldown", "nearby_refresh_in_progress"].includes(data.error_code) ? " Online refresh is temporarily paused; saved places remain available."
    : data.error_code ? " Online refresh is unavailable; showing saved places." : "";
  return `<small class="interest-place-source" role="status">${escapeHtml(label + updated + note)}</small>`;
}

function interestLayerVisible() {
  // Explore on the itinerary opens the Map view, where estimates are shown.
  return state.interestRegions.enabled && state.route === "/app/map";
}

function interestMapSummaryHtml(response) {
  const view = state.interestRegions;
  if (!interestLayerVisible() || ["exploratory", "custom_waypoint", "moving_waypoint"].includes(state.mapInteraction.selectionKind)) return "";
  if (state.mapInteraction.mode === "edit" && !view.selectedId) return "";
  if (!response) {
    if (view.status === "empty_day") {
      return `<aside class="interest-map-summary" aria-label="Interest places">
        <strong>Day ${escapeHtml(state.session.selected_day)} has no sightseeing stops.</strong>
        <span>Choose another day to see nearby places.</span></aside>`;
    }
    const failed = view.status === "failed";
    const loading = view.status === "loading";
    const frame = view.summaryFrame;
    if (frame && (loading || view.status === "idle") && frame.session === state.session.session_id
        && frame.plan === activeRenderPlan()?.content_hash && frame.day === state.session.selected_day
        && frame.stop === state.session.selected_stop_id && frame.leg === state.session.selected_segment_id
        && (!view.focusStopId || frame.focus === view.focusStopId)
        && frame.radius === view.radiusKm && frame.area === view.searchArea) {
      // Keep the controls in place. No previous predictions or actions survive a revision change.
      return `<aside class="interest-map-summary" aria-label="Interest places" aria-busy="true">
        <strong>Nearby places</strong><span>Around ${escapeHtml(frame.name)}</span>
        <label>Nearby places<select disabled><option>Choose a place</option></select></label>
        <label>Search radius <select disabled><option>${escapeHtml(frame.radius)} km</option></select></label>
        ${frame.areaName ? `<label>Search area <select disabled><option>${escapeHtml(frame.areaName)}</option></select></label>` : ""}
        <small>Straight-line distance from this search center</small>
        <span role="status">Checking places along your route…</span>
        <div class="nearby-actions"><button type="button" disabled>Browse places ↓</button>
          ${frame.canAsk ? '<button type="button" disabled>Ask Copilot</button>' : ""}</div></aside>`;
    }
    const message = view.error === "poi_route_matrix_invalid"
      ? "The route evidence could not be read. Retry to check again."
      : view.error || (loading ? "Finding nearby places for this route…"
        : state.route === "/app/map" ? "Nearby places have not been loaded for this context."
          : "Open Map to explore nearby places for this itinerary.");
    return `<aside class="interest-map-summary" aria-label="Interest places">
      <strong>${failed ? "Interest region unavailable" : loading ? "Loading interest region…" : "Interest region not loaded"}</strong>
      <span role="${failed ? "alert" : "status"}">${escapeHtml(message)}</span>
      ${failed ? '<button type="button" id="retry-interest-regions">Retry interest region</button>' : ""}</aside>`;
  }
  const selected = response.poi_predictions.find(point => point.place_id === view.selectedId);
  const required = response.required_points.find(point => point.place_id === view.selectedId);
  const search = response.search_context;
  return `<aside class="interest-map-summary" aria-label="Interest places"><strong>${selected ? escapeHtml(selected.name)
    : `${response.poi_predictions.length} nearby ${response.poi_predictions.length === 1 ? "place" : "places"}`}</strong>
    <span>${selected ? `${selected.distance_from_focus_km.toFixed(1)} km from` : "Around"} ${escapeHtml(search.name)}</span>
    ${response.personalization ? '<span class="interest-learning">Using your saved preferences</span>' : ""}
    ${selected && response.plan_scope !== "evaluated_preview" ? '<button class="primary" type="button" id="check-nearby-stop">Try in my trip</button>' : ""}
    ${response.poi_predictions.length ? `<label>Nearby places<select id="quick-interest-place" aria-label="Nearby places"><option value="">Choose a place</option>${response.poi_predictions.map(p => `<option value="${escapeHtml(p.place_id)}" ${p.place_id === view.selectedId ? "selected" : ""}>${escapeHtml(p.name)} · ${p.distance_from_focus_km.toFixed(1)} km</option>`).join("")}</select></label>` : ""}
    <label>Search radius <select id="interest-radius" aria-label="Nearby search radius">${[...new Set([1, 2, 5, 10, search.radius_km])].sort((a,b) => a-b).map(radius => `<option value="${radius}" ${radius === search.radius_km ? "selected" : ""}>${radius} km</option>`).join("")}</select></label>
    ${search.visitor_area ? `<label>Search area <select id="interest-search-area" aria-label="Nearby search area"><option value="visitor_area" ${view.searchArea === "visitor_area" ? "selected" : ""}>${escapeHtml(search.visitor_area.name)}</option><option value="itinerary_pin" ${view.searchArea === "itinerary_pin" ? "selected" : ""}>Original itinerary pin</option></select></label>` : ""}
    <small>Straight-line distance from this search center</small>
    ${selected ? `
      ${selected.description ? `<small>${escapeHtml(selected.description.slice(0, 138))}${selected.description.length > 138 ? "…" : ""}</small>` : ""}
      <details><summary>Why this place?</summary><small>${Math.round(selected.interest_probability_mean * 100)}% estimated interest · 90% interval ${selected.interest_probability_interval.map(value => `${Math.round(value * 100)}%`).join("–")} · Estimate only. Road access and opening hours need separate checks.</small></details>`
      : required ? `<strong>Must-go: ${escapeHtml(required.name)}</strong>
        <small>${required.conflict_status === "satisfied" ? "Included in your saved trip." : "Missing from your saved trip."}</small>`
      : response.poi_predictions.length ? "<span>Choose a blue pin to see how a stop fits your day.</span>" : "<span>No nearby places are recorded within this radius. Try a larger radius.</span>"}
    ${response.poi_predictions.length && response.surface.status !== "ready" ? '<small role="status">Continuous shading is unavailable for this route. You can still inspect the listed places.</small>' : ""}
    <div class="nearby-actions"><button type="button" id="browse-interest-places">Browse all ${response.poi_predictions.length} ↓</button>
      ${response.plan_scope !== "evaluated_preview" && response.poi_predictions.length ? '<button type="button" id="ask-nearby-pick">Ask Copilot</button>' : ""}</div>
    ${view.selectedId ? '<button type="button" id="show-whole-interest-region">Show whole region</button>' : ""}</aside>`;
}

function interestExplorerHtml() {
  const view = state.interestRegions;
  if (!interestLayerVisible() || view.status === "empty_day") return "";
  const response = currentInterestResponse();
  const points = response?.poi_predictions || [];
  const selected = points.find(point => point.place_id === view.selectedId);
  const required = response?.required_points || [];
  const selectedRequired = required.find(point => point.place_id === view.selectedId);
  const region = response?.surface?.regions_geojson?.features.find(feature => feature.properties.mass_level === view.massLevel);
  const previewExploration = response?.plan_scope === "evaluated_preview";
  const preferences = response?.personalization;
  const tastes = Object.entries(preferences?.topics || {}).map(([key, value]) =>
    `${value > 0 ? "Prefer" : "Avoid"} ${escapeHtml(humanLabel(key))}`);
  if (preferences) {
    const reactions = preferences.chat_reaction_count || 0;
    const ratings = preferences.feedback_count - reactions;
    if (ratings) tastes.push(`${ratings} place ${ratings === 1 ? "rating" : "ratings"}`);
    const counts = preferences.trip_choices?.counts;
    if (counts) {
      const n = Object.values(counts).reduce((a,b) => a + b, 0);
      tastes.push(n + " route choice" + (n === 1 ? "" : "s"));
    }
    if (reactions) tastes.push(`${reactions} chat reaction${reactions === 1 ? "" : "s"}`);
  }
  const percent = value => `${Math.round(value * 100)}%`;
  return `<section class="interest-region-panel" aria-labelledby="interest-region-heading"${response ? ` data-plan-id="${escapeHtml(response.exploration_plan_id)}" data-plan-content-hash="${escapeHtml(response.exploration_plan_content_hash)}" data-route-leg-id="${escapeHtml(response.context.route_leg_id)}" data-day="${escapeHtml(response.context.day)}"` : ""}>
    <header><div><span class="eyebrow">Explore places</span><h2 id="interest-region-heading">Your interest region</h2></div><button type="button" id="close-interest-regions">Hide interest layer</button></header>
    ${response ? `<p>${points.length === 1 ? "1 place" : points.length + " places"} within ${response.search_context.radius_km} km of <strong>${escapeHtml(response.search_context.name)}</strong> in a straight line. Driving distances may be longer.</p>` : ""}
    ${preferences ? `<p class="interest-learning">Saved preferences · ${tastes.join(" · ")}. ${view.naturePreference ? "Manual category selected." : "Personalized ranking."}</p>` : ""}
    ${!previewExploration ? `<details class="interest-help"><summary>How to personalize these places</summary>
      <p>Tell Copilot what you enjoy, such as “I like coastal walks and prefer to avoid museums.” Comparing routes, choosing a stop and saving a trip can also guide suggestions. Ratings are optional. Open Travel preferences in Copilot to review or clear them.</p>
      <p>Say “Reset travel preferences” to clear this ranking history. Your messages stay in the conversation.</p></details>` : ""}
    ${previewExploration ? '<p class="interest-region-caveat">Browsing near the preview route. Your saved trip is unchanged. Road and travel updates may be out of date.</p>' : ""}
    <div class="interest-region-legend" aria-label="Interest layer legend"><span><i class="interest-density-swatch" aria-hidden="true"></i>Lower → higher model density</span><span><i class="interest-required-swatch" aria-hidden="true"></i>Confirmed must-go</span></div>
    <div class="interest-region-controls">
      <label>Stated preference<select id="interest-preference"><option value="1" ${view.naturePreference === 1 ? "selected" : ""}>More nature</option><option value="0" ${view.naturePreference === 0 ? "selected" : ""}>${response?.personalization ? "Use chat preferences" : "Balanced"}</option><option value="-1" ${view.naturePreference === -1 ? "selected" : ""}>More culture</option></select></label>
      <label>Model interest mass<select id="interest-mass-level">${[0.5, 0.8, 0.95].map(level => `<option value="${level}" ${view.massLevel === level ? "selected" : ""}>${percent(level)} region</option>`).join("")}</select></label>
      <button type="button" id="refresh-interest-regions" ${view.status === "loading" ? "disabled" : ""}>Refresh estimates</button>
      <button type="button" id="refresh-interest-place-data" ${view.status === "loading" ? "disabled" : ""}>Refresh online places</button>
    </div>
    ${response?.place_data ? interestPlaceDataHtml(response.place_data) : ""}
    ${view.status === "loading" || view.error || !response || !points.length ? `<p role="status">${view.status === "loading" ? "Finding places nearby…" : view.error ? escapeHtml(view.error) : response ? "No places here yet. Try a wider search or another stop." : "Select part of the route to find places nearby."}</p>` : ""}
    ${response ? `<details class="interest-help"><summary>How these places were picked</summary>
      <div class="interest-region-status">${response.personalization ? "Personalized estimate" : response.model.evidence_mode === "prior_only" ? "Prior estimate" : "Feedback-based estimate"} · not calibrated · ${points.length} places · ${response.candidate_universe.route_checked_candidate_count} route-checked candidates. ${region ? `Boundary contains ${percent(region.properties.achieved_mass)} of the model distribution.` : points.length ? `Continuous region unavailable: ${humanLabel(response.surface.unavailable_reason)}. Places remain inspectable.` : "No nearby places are recorded for this route yet. Choose another day or route to explore."}</div>
      <p class="interest-region-caveat">${escapeHtml(response.surface.support_note || "Geographic support is unavailable.")} ${response.surface.excluded_candidate_count || 0} places excluded from the land-supported density. The boundary percentage describes model mass, not the chance that every place is suitable.</p>
    </details>` : ""}
    ${points.length ? `<label>Inspect a place<select id="interest-place-selector"><option value="">Choose a place (${points.length})</option>${points.map(point => `<option value="${escapeHtml(point.place_id)}" ${point.place_id === view.selectedId ? "selected" : ""}>${escapeHtml(point.name)}</option>`).join("")}</select></label>` : ""}
    ${selected ? `<article class="interest-place-detail"><h3>${escapeHtml(selected.name)}</h3>
      <p>${escapeHtml((selected.place_categories || []).map(humanLabel).join(" · "))} · ${selected.distance_from_focus_km.toFixed(1)} km from the search center</p>
      ${selected.description ? `<p>${escapeHtml(selected.description)}</p>` : ""}
      <details><summary>Interest estimate, location and sources</summary>
      <p>Estimated interest: <strong>${percent(selected.interest_probability_mean)}</strong> · 90% model uncertainty interval: ${selected.interest_probability_interval.map(percent).join("–")}.</p>
      <p>${selected.display_coordinate.latitude.toFixed(5)}, ${selected.display_coordinate.longitude.toFixed(5)}</p>
      <p>Sources: ${(selected.source_refs || []).map(source => safeExternalLink(source, source)).join(" · ") || "Unavailable"}</p>
      <p>Route status: ${escapeHtml(humanLabel(selected.feasibility_status))}. ${selected.candidate?.burden?.recommended === true ? "Existing evaluator recommendation is available." : "No automatic recommendation."}</p></details><button type="button" id="explore-interest-place" ${!previewExploration ? "" : 'disabled aria-describedby="interest-edit-hint"'}>Check this place on the map</button>${previewExploration ? '<p id="interest-edit-hint">Accept this evaluated itinerary before creating a stop draft on its routes.</p>' : ""}<p>Choose a visit length and keep the selected day, or let the planner find a day. Preview the full trip before saving.</p></article>` : ""}
    ${selectedRequired ? `<article class="interest-place-detail"><h3>Must-go: ${escapeHtml(selectedRequired.name)}</h3><p>${selectedRequired.conflict_status === "satisfied" ? "Confirmed constraint is satisfied by the accepted itinerary." : `Conflict: ${escapeHtml(humanLabel(selectedRequired.conflict_status))}`}</p><p>Estimated interest: ${selectedRequired.interest_probability_mean == null ? "insufficient model features" : percent(selectedRequired.interest_probability_mean)}. Its darkest color represents the confirmed constraint, not a probability of 100%.</p></article>` : ""}
    <details ${required.length ? "open" : ""}><summary>Confirmed must-go points (${required.length})</summary>${required.length ? `<ul>${required.map(point => `<li><button type="button" data-interest-place="${escapeHtml(point.place_id)}" aria-pressed="${point.place_id === view.selectedId}">Must-go: ${escapeHtml(point.name)}</button> · ${point.conflict_status === "satisfied" ? "present in accepted itinerary" : `Conflict: ${escapeHtml(humanLabel(point.conflict_status))}`}${point.coordinate ? "" : " · coordinate unavailable"}</li>`).join("")}</ul>` : "<p>No confirmed hard existence constraints for this day. Map selection alone does not create one.</p>"}</details>
    ${response ? `<h3>Browse specific places</h3><div class="interest-region-controls">
      <label>Show places<select id="interest-place-scope"><option value="region" ${view.placeScope === "region" ? "selected" : ""}>Inside selected region</option><option value="all" ${view.placeScope === "all" ? "selected" : ""}>All nearby places</option></select></label>
      <label>Search name or category<input id="interest-place-search" type="search" value="${escapeHtml(view.placeSearch)}" placeholder="e.g. beach, museum, Point Lobos"></label></div>
      <p>These are catalog locations. Shading between them does not imply additional known places or confirmed road access.</p>
      <div id="interest-place-results">${interestPlaceListHtml(response)}</div>` : ""}
  </section>`;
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

function routeNamePair(properties, plan) {
  return {
    origin: stopNameForId(properties?.origin_id, plan),
    destination: stopNameForId(properties?.destination_id, plan),
  };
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

function mapInspectorHtml(geography, displayedPlan) {
  const interaction = state.mapInteraction;
  if (["custom_waypoint", "moving_waypoint"].includes(interaction.selectionKind)) {
    const waypoint = selectedDraftWaypoint();
    if (!waypoint) return "";
    const relocateEnabled = interaction.mode === "edit"
      && Boolean(mapEditCapability("relocate_custom_waypoint"));
    const latestDraft = state.session.draft.at(-1);
    const removeEnabled = MAP_DRAFT_OPERATION_TYPES.has(latestDraft?.type)
      && latestDraft?.target === waypoint.waypoint_id;
    const undoMove = removeEnabled && latestDraft.type === "relocate_custom_waypoint";
    const skippedNeighbor = state.session.draft.find(row => row.type === "remove_stop"
      && [waypoint.insertion?.predecessor_id, waypoint.insertion?.successor_id].includes(row.target));
    const actionLabel = state.undoPending ? "Updating draft…" : undoMove ? "Undo move" : "Remove this draft waypoint";
    const unavailable = !removeEnabled ? 'disabled title="Undo newer draft changes before removing this waypoint"'
      : state.undoPending ? "disabled" : "";
    const moving = interaction.selectionKind === "moving_waypoint";
    const visit = waypoint.duration?.mode === "exact" ? `${waypoint.duration.preferred_minutes} min`
      : waypoint.duration ? formatDurationConstraint(waypoint.duration) : "Drive through";
    return `<section class="map-context-card draft-waypoint" aria-labelledby="map-context-title">
      <span class="status-pill route-checked">Route-checked draft</span>
      <h3 id="map-context-title">${escapeHtml(waypoint.name)}</h3>
      <dl><dt>Type</dt><dd>${escapeHtml(humanLabel(waypoint.role))}</dd>
        <dt>Visit</dt><dd>${escapeHtml(visit)}</dd>
        <dt>Day</dt><dd>${escapeHtml(waypoint.day ?? "Unavailable")}</dd>
        <dt>Insertion</dt><dd>${skippedNeighbor
          ? `Skipping ${escapeHtml(stopNameForId(skippedNeighbor.target, acceptedPlan(geography)))}. Preview checks the new connection.`
          : `${escapeHtml(stopNameForId(waypoint.insertion?.predecessor_id, acceptedPlan(geography)))} → ${escapeHtml(stopNameForId(waypoint.insertion?.successor_id, acceptedPlan(geography)))}`}</dd>
        <dt>State</dt><dd>${state.session.proposal?.state === "ineligible" && !state.session.proposal.edit_review ? "Preview blocked" : "Road checked · in draft"}</dd></dl>
      <p>The accepted itinerary is unchanged.</p>
      ${moving ? '<p class="road-check" role="status">Choose an empty spot on the map or drag the purple pin. You can review the new position before saving.</p>' : ""}
      <div class="map-context-actions">
        <button type="button" id="relocate-custom-waypoint" ${relocateEnabled ? "" : "disabled title=\"Switch to Edit mode to move this point\""}>${moving ? "Cancel move" : "Move on map"}</button>
        ${moving ? "" : `<button type="button" id="remove-custom-waypoint" ${undoMove ? 'class="undo-move"' : ""} ${unavailable}>${actionLabel}</button>`}
      </div>
      ${removeEnabled ? "" : "<p>Only the latest draft operation can be undone. Undo newer changes first.</p>"}
    </section>`;
  }
  if (interaction.selectionKind === "stop") {
    const stop = findSelectedStop();
    if (!stop) return "";
    const acceptedPlanId = state.session.accepted_plan_id;
    const selectedPlanId = stop.plan_id;
    const stopPlan = geography?.plans?.find(
      (plan) => plan.plan_id === selectedPlanId,
    );
    const feature = stopPlan?.stops?.features?.find(
      (candidate) => candidate.properties?.stop_id === stop.id,
    );
    const canonicalPlan = state.session.proposal?.runtime_execution?.planning_bundle?.plan;
    const canonicalStop = canonicalPlan?.plan_id === selectedPlanId && canonicalPlan?.content_hash === stopPlan?.content_hash
      ? canonicalPlan.selected_stops?.find(row => (row.stop_id || row.poi_id) === stop.id) : null;
    const properties = {...canonicalStop, ...feature?.properties};
    const reference = geography?.plans?.flatMap(plan => plan.stops?.features || []).find(row =>
      row.properties?.stop_id === stop.id && Array.isArray(row.properties.destination_places));
    if (!properties.destination_places && reference) properties.destination_places = reference.properties.destination_places;
    const acceptedTarget = selectedPlanId === acceptedPlanId
      && (state.workspace.draft_capabilities?.parent_targets || []).includes(stop.id);
    if (interaction.mode === "edit") {
      const edits = stopDraftOperations(stop.id).map(({type, parameters}) => {
        if (type === "set_stop_duration") {
          const duration = parameters.duration;
          return duration.mode === "exact" ? `${duration.preferred_minutes} min visit` : formatDurationConstraint(duration);
        }
        if (type === "move_day" || type === "set_stop_day") return `Move to Day ${parameters.day}`;
        if (type === "set_stop_order") return `Day ${parameters.day}, position ${parameters.sequence_index + 1}`;
        if (type === "set_stop_time_window") return timeWindowLabel(parameters);
        return operationDisplayName(type);
      });
      return `<section class="map-context-card edit-stop" aria-labelledby="map-context-title">
        <h3 id="map-context-title">${escapeHtml(stop.name)}</h3>
        ${edits.length ? `<div class="road-check" role="status"><strong>In draft</strong><p>${edits.map(escapeHtml).join(" · ")}</p></div>` : ""}
        <p>${acceptedTarget ? "Set a visit time, move this stop or swap it for another." : "Select a stop on your saved trip to edit it."}</p>
        <div class="map-context-actions">
          <button type="button" class="primary" id="inspect-edit-stop" ${acceptedTarget ? "" : "disabled"}>Edit visit time</button>
          <button type="button" id="inspect-edit-day" ${acceptedTarget ? "" : "disabled"}>Move or reorder</button>
          <button type="button" id="prepare-replacement-candidates" ${acceptedTarget ? "" : "disabled"}>Find a replacement</button>
          ${acceptedTarget && feature ? skipVisitButton(properties, stopPlan) : ""}
        </div>
        <p>To add a new stop, click an empty spot on the map.</p>
      </section>`;
    }
    const metadata = properties.inspector_metadata?.schema_version === "plan-stop-inspector-v1"
      ? properties.inspector_metadata : {};
    const duration = metadata.duration_constraint || properties.duration_constraint || null;
    const dayStops = (stopPlan?.stops?.features || [])
      .filter(item => item.properties?.day === properties.day)
      .sort((left, right) => left.properties.sequence_index - right.properties.sequence_index);
    const dayPosition = dayStops.findIndex(item => item.properties?.stop_id === stop.id) + 1;
    const visitDuration = Number.isFinite(properties.visit_duration_minutes)
      ? `${formatMetric(properties.visit_duration_minutes)} min · plan value` : "Unavailable";
    const recordedContext = [
      typeof metadata.weather_feasible === "boolean"
        ? `Recorded weather feasibility: ${metadata.weather_feasible ? "feasible" : "not feasible"}` : null,
      Number.isFinite(metadata.weather_risk) ? `Recorded contextual risk: ${formatMetric(metadata.weather_risk)}` : null,
    ].filter(Boolean).join(" · ");
    const recordedSource = typeof metadata.source_list === "string" ? metadata.source_list
      : Array.isArray(metadata.source_list) && metadata.source_list.every(item => typeof item === "string")
        ? metadata.source_list.join(", ") : null;
    const sourceText = recordedSource
      ? `${humanLabel(recordedSource)}${Number.isFinite(metadata.source_confidence) ? ` · confidence ${formatMetric(metadata.source_confidence)}` : ""} · freshness unavailable`
      : null;
    const access = properties.selected_access_point || properties.route_access_point || null;
    const attributeConstraints = Array.isArray(properties.attribute_constraints)
      ? properties.attribute_constraints.map((row) => humanLabel(row.attribute || row)).join(", ")
      : "Unavailable";
    const placeLink = properties.official_url
      ? safeExternalLink(properties.official_url, "Official source")
      : safeExternalLink(properties.informational_url, "Informational source");
    const activeDraft = stopDraftOperations(stop.id);
    const selectionKey = `${selectedPlanId}:${stopPlan?.content_hash}:${stop.id}`;
    if (state.destinationDetails?.selectionKey !== selectionKey) {
      state.destinationDetails = {selectionKey, tab: "overview", expanded: false};
    }
    const information = destinationInformationHtml(properties, stop.name);
    const mapVisit = properties.source_list === "traveler_map_visit" || recordedSource === "traveler_map_visit"
      || /^visit_[a-f0-9]{24}$/.test(stop.id);
    const pinOverview = mapVisit
      ? `You picked this stop on the map.${Number.isFinite(properties.visit_duration_minutes) && properties.day
        ? ` Your plan allows ${durationLabel(properties.visit_duration_minutes)} on day ${properties.day}.` : ""}
        The route leads to a nearby road. Check the visitor entrance, hours and weather before you go.`
      : "";
    const visitOverview = [
      properties.day ? `Day ${properties.day}` : "",
      dayPosition ? `Stop ${dayPosition} of ${dayStops.length}` : "",
      Number.isFinite(properties.visit_duration_minutes) ? `${properties.visit_duration_minutes} min to visit` : "",
    ].filter(Boolean).join(" · ");
    const panels = {
      overview: `<p>${escapeHtml(properties.description || properties.guide?.intro || pinOverview || visitOverview || "See Visit details for the schedule.")}</p>${information.overview}`,
      visit: `<dl><dt>Itinerary role</dt><dd>${escapeHtml(unavailable(properties.itinerary_role, humanLabel))}</dd>
        <dt>Role source</dt><dd>${escapeHtml(unavailable(properties.itinerary_role_source, humanLabel))}</dd>
        <dt>Place categories</dt><dd>${escapeHtml(unavailable(
    Array.isArray(properties.place_categories) && properties.place_categories.length
      ? properties.place_categories.map(humanLabel).join(", ")
      : null,
  ))}</dd>
        <dt>Day and order</dt><dd>Day ${escapeHtml(properties.day ?? stop.day ?? "Unavailable")} · ${dayPosition > 0 ? `position ${dayPosition} in day` : "Unavailable"}</dd>
        <dt>Arrival</dt><dd>${escapeHtml(unavailable(properties.arrival_time || properties.expected_arrival))}</dd>
        <dt>Departure</dt><dd>${escapeHtml(unavailable(properties.departure_time || properties.expected_departure))}</dd>
        <dt>Visit duration</dt><dd>${escapeHtml(visitDuration)}</dd>
        <dt>Duration rule</dt><dd>${duration ? escapeHtml(formatDurationConstraint(duration)) : "Not specified"}</dd>
        <dt>Commitment</dt><dd>${escapeHtml(unavailable(properties.commitment_strength || properties.ownership_strength, humanLabel))}</dd>
        <dt>Attribute constraints</dt><dd>${escapeHtml(attributeConstraints)}</dd>
        <dt>Weather / context</dt><dd>${recordedContext ? `${escapeHtml(recordedContext)} · recorded plan context, not a live forecast` : "Unavailable"}</dd>
        <dt>Visit guidance</dt><dd>${escapeHtml(unavailable(properties.visit_guidance || properties.access_note || properties.guide?.access_name))}</dd>
        <dt>Route access</dt><dd>${access?.road_validated === true ? `${escapeHtml(humanLabel(access.access_type))} · road validated` : "Unavailable"}</dd></dl>
      <div class="selection-draft-state">${draftStateHtml(activeDraft)}</div>
      <p>Editing this stop creates a draft for review.</p>
      <div class="map-context-actions"><button type="button" id="inspect-edit-stop" ${acceptedTarget ? "" : "disabled title=\"Only an accepted-parent stop can be edited\""}>Open typed stop edits</button>
        <button type="button" id="prepare-replacement-candidates" ${acceptedTarget ? "" : "disabled title=\"Replacement discovery requires an accepted-parent stop\""}>Find a replacement</button></div>`,
      photos: information.photos,
      reviews: information.reviews,
      sources: `<dl><dt>Source / freshness</dt><dd>${sourceText ? escapeHtml(sourceText) : sourceFreshnessHtml(properties)}</dd>
        <dt>Place link</dt><dd>${placeLink}</dd></dl>${information.sources}`,
    };
    const labels = {overview: "Overview", visit: "Visit details", photos: "Photos", reviews: "Reviews", sources: "Sources"};
    const collapsed = (state.destinationCollapsed ?? interaction.focusDay) && !state.destinationDetails.expanded;
    return `<section class="map-context-card destination-details ${state.destinationDetails.expanded ? "is-expanded" : ""}${collapsed ? " is-collapsed" : ""}" aria-labelledby="map-context-title">
      <header class="destination-heading"><div>
      <span class="status-pill">${selectedPlanId === displayedPlan?.plan_id ? "Selected stop" : "Original plan stop"}</span>
      <h3 id="map-context-title">${escapeHtml(stop.name)}</h3></div>
      <div class="destination-heading-actions">${acceptedTarget ? '<button type="button" id="edit-stop-quick" class="primary">Edit this stop</button>' : ""}<button type="button" id="expand-destination-details" aria-expanded="${state.destinationDetails.expanded}" aria-controls="destination-content">${state.destinationDetails.expanded ? "Compact view" : "Expand details"}</button>
      <button type="button" id="collapse-destination-details" aria-expanded="${!collapsed}" aria-controls="destination-content" title="${collapsed ? "Show the stop details" : "Hide the details to see more of the map"}">${collapsed ? "Show" : "Hide"}</button></div></header>
      <div class="destination-tabs" role="tablist" aria-label="Destination details">${Object.keys(panels).map(key => `<button type="button" role="tab" id="destination-tab-${key}" data-destination-tab="${key}" aria-controls="destination-panel-${key}" aria-selected="${state.destinationDetails.tab === key}" tabindex="${state.destinationDetails.tab === key ? "0" : "-1"}">${labels[key]}</button>`).join("")}</div>
      <div class="destination-content" id="destination-content">${Object.entries(panels).map(([key, html]) => `<section role="tabpanel" id="destination-panel-${key}" aria-labelledby="destination-tab-${key}" tabindex="0" ${state.destinationDetails.tab === key ? "" : "hidden"}>${html}</section>`).join("")}</div>
    </section>`;
  }
  if (interaction.selectionKind === "route_leg") {
    if (state.interestRegions.enabled) return "";
    const selected = interaction.selectedRouteLeg;
    const routePlan = geography?.plans?.find((plan) => plan.plan_id === selected?.plan_id)
      || displayedPlan;
    const feature = findRouteLeg(routePlan, selected?.route_leg_id);
    const properties = feature?.properties || selected || {};
    const minutes = routeDurationLabel(properties.duration_s);
    const miles = routeDistanceLabel(properties.distance_m);
    const names = routeNamePair(properties, routePlan);
    const activeDraft = routeDraftOperations(properties.route_leg_id);
    const issueCapability = typedEditCapability("report_route_issue");
    const preferenceCapability = typedEditCapability("change_route_preference");
    const acceptedRouteTarget = selectedAcceptedRouteFeature(geography) !== null;
    return `<section class="map-context-card" aria-labelledby="map-context-title">
      <span class="status-pill success">Road-validated route leg</span>
      <h3 id="map-context-title">${escapeHtml(names.origin)} → ${escapeHtml(names.destination)}</h3>
      <dl><dt>Day</dt><dd>${escapeHtml(properties.day ?? "Unavailable")}</dd>
        <dt>Mode</dt><dd>${escapeHtml(properties.travel_mode || "Unavailable")}</dd>
        <dt>Distance</dt><dd>${escapeHtml(miles)}</dd><dt>Duration</dt><dd>${escapeHtml(minutes)}</dd>
        <dt>Route source</dt><dd>${sourceFreshnessHtml(properties)}</dd>
        <dt>Closure / weather</dt><dd>${escapeHtml(unavailable(properties.context_summary || properties.closure_weather_context))}</dd>
        <dt>Validation</dt><dd>${properties.road_validated === true && properties.fallback_used === false ? "Road validated · no fallback" : "Unvalidated"}</dd></dl>
      <div class="selection-draft-state">${draftStateHtml(activeDraft)}</div>
      <p>Clicking a road line selects router evidence; it does not make the polyline freely draggable.</p>
      ${state.poiDiscovery.replacementTargetId ? `<p><strong>Replacement target:</strong> ${escapeHtml(stopNameForId(state.poiDiscovery.replacementTargetId, routePlan))}. The server will require this leg to touch that exact stop.</p>` : ""}
      <div class="map-context-actions"><button type="button" id="find-route-candidates" ${interaction.mode === "edit" && acceptedRouteTarget ? "" : "disabled title=\"Select an accepted-plan route leg in Edit mode\""}>Find route-aware candidates</button>
        <button type="button" id="explore-interest-regions" ${selected?.plan_id === displayedPlan?.plan_id ? "" : "disabled"}>Explore interest region</button>
        <button type="button" id="inspect-route-edit" ${issueCapability?.enabled === true && acceptedRouteTarget ? "" : `disabled title=\"${escapeHtml(acceptedRouteTarget ? issueCapability?.blocking_code || "Route issue reporting is unavailable" : "Only an accepted-plan route leg can be edited")}\"`}>Add supported route feedback</button>
        <button type="button" disabled data-icon="route-preference" title="${escapeHtml(preferenceCapability?.blocking_code || "Route preference editing is unavailable")}">Change route preference</button></div>
    </section>`;
  }
  if (interaction.selectionKind === "exploratory" && interaction.exploratoryPin) {
    const pin = interaction.exploratoryPin;
    const preview = interaction.snapPreview;
    const isRelocation = Boolean(pin.targetWaypointId);
    const operationType = preview?.operation_intent || snapOperationIntent(pin.intent, pin);
    const confirmable = roadCheckedPreviewCanConfirm(preview)
      && Boolean(mapEditCapability(operationType));
    const snapped = preview?.snapped_coordinate || preview?.snapped || null;
    const snappedLabel = snapped && Number.isFinite(Number(snapped.longitude)) && Number.isFinite(Number(snapped.latitude))
      ? `${Number(snapped.longitude).toFixed(5)}, ${Number(snapped.latitude).toFixed(5)}`
      : null;
    const checking = interaction.snapState === "checking";
    const routeOnly = pin.intent === "route_waypoint";
    const visits = (geography?.plans?.find(plan => plan.plan_id === state.session?.accepted_plan_id)?.stops?.features || []).map(feature => feature.properties)
      .filter(row => row.day === state.session.selected_day && !["origin","destination","lodging"].includes(row.itinerary_role));
    const replaced = visits.find(row => row.stop_id === pin.replaceId);
    const previewSwap = confirmable && replaced && !state.session.draft?.length
      && mapEditCapability(operationType)?.preview_executable === true;
    const distance = Number.isFinite(preview?.snap_distance_m) ? ` · ${Math.round(preview.snap_distance_m)} m from pin` : "";
    const description = checking ? "Checking road access…"
      : confirmable ? `Road access checked${distance}`
      : preview?.code === "map_snap_too_far" ? "No road close enough. Pick a point nearer a road."
      : preview?.validation_state === "snap_only" && pin.intent === "explore_only" ? `Road found${distance}. Choose a stop or waypoint to check the route.`
      : preview?.validation_state === "route_checked" ? "This road connection cannot be used for this edit. Try a different point."
      : preview ? "No route through this point. Choose a road segment or move the pin and try again."
      : interaction.snapState === "failed" ? "Road check failed. Try again or move the pin."
      : "Check the road connection before adding this point.";
    const visit = !isRelocation && pin.intent === "possible_stop";
    const canChooseDay = confirmable && visit && !pin.replaceId && !preview.confirmation_required
      && Number.isFinite(preview.snap_distance_m) && preview.snap_distance_m <= 50 && Boolean(mapPlanBase());
    const tripDraft = state.session?.draft?.[0]?.type === "replan_trip";
    const blocked = tripDraft && !canChooseDay;
    const flexible = canChooseDay && (tripDraft || pin.flexible);
    const scope = canChooseDay && !tripDraft ? `<fieldset class="pin-scope">
      <legend>When would you like to go?</legend>
      <label><input type="radio" name="pin-scope" value="day" ${flexible ? "" : "checked"}><span>Day ${state.session.selected_day}</span></label>
      <label><input type="radio" name="pin-scope" value="trip" ${flexible ? "checked" : ""}><span>Find a day</span></label>
    </fieldset>` : "";
    const pinOptions = `${isRelocation ? "" : `<label for="exploratory-meaning">Use this pin as</label>
      <select id="exploratory-meaning">
        <option value="possible_stop" ${pin.intent === "possible_stop" ? "selected" : ""}>Stop with a visit</option>
        <option value="route_waypoint" ${routeOnly ? "selected" : ""}>Drive-through waypoint</option>
        <option value="explore_only" ${pin.intent === "explore_only" ? "selected" : ""}>Explore only</option>
      </select>`}
      ${!isRelocation && pin.intent === "possible_stop" && visits.length ? `<label for="pin-placement">Add or replace on Day ${state.session.selected_day}</label>
      <select id="pin-placement" ${checking ? "disabled" : ""}>
        <option value="">Add a stop · ${state.session.draft?.length ? "keep my other changes" : "keep all visits"}</option>
        ${visits.map(row => `<option value="${escapeHtml(row.stop_id)}" ${row === replaced ? "selected" : ""}>Replace ${escapeHtml(row.name)}</option>`).join("")}
      </select>` : ""}`;
    const customForm = visit ? `<div id="waypoint-duration-fields">${durationInputRows("exact")}</div>
      <div class="duration-presets" aria-label="Quick duration">
        ${[15,30,60,90].map(minutes => `<button type="button" data-visit-minutes="${minutes}">${minutes} min</button>`).join("")}
      </div>` : "";
    const confirmForm = confirmable && !blocked ? `<form id="confirm-map-waypoint-form" data-preview="${escapeHtml(preview.snap_preview_id)}">
      ${isRelocation ? `<p>Moving ${escapeHtml(pin.retainedName || pin.targetWaypointId)} keeps its name, role, duration and day.</p>`
        : `<label for="waypoint-name">${routeOnly ? "Waypoint label" : "Stop name"}</label>
        <input id="waypoint-name" name="waypoint-name" type="text" placeholder="${routeOnly ? "e.g. Coast Road" : "e.g. Scenic overlook"}" value="${escapeHtml(pin.placeName || "")}" minlength="1" maxlength="120" required>
        <div data-day-options>${pinOptions}</div>
        ${customForm}
        ${canChooseDay ? overnightOptions([...(mapPlanBase().locked_nights || []), pin.lockedNight].filter(Boolean)) : ""}
        ${visit ? `<details class="pin-options" ${pin.optionsOpen ? "open" : ""}>
          <summary>Stop type and timing options</summary>
          <div class="visit-settings">
      <label>Stop type
        <select id="waypoint-role" required>
          ${["attraction", "activity", "meal", "rest_stop", "scenic_stop"].map(
            role => `<option value="${role}">${escapeHtml(humanLabel(role))}</option>`,
          ).join("")}
        </select>
      </label>
      <label>Duration rule
        <select id="waypoint-duration-mode" required>
          ${["exact", "preferred", "minimum", "maximum", "range"].map(
            mode => `<option value="${mode}">${escapeHtml(humanLabel(mode))}</option>`,
          ).join("")}
        </select>
      </label></div>
        </details>` : ""}`}
      ${preview.confirmation_required ? `<label class="snap-warning-ack"><input id="snap-warning-ack" type="checkbox" required> Use the road ${escapeHtml(Math.round(Number(preview.snap_distance_m)))} m from my pin.</label>` : ""}
    </form>` : "";
    return `<section class="map-context-card exploratory" aria-labelledby="map-context-title">
      <h3 id="map-context-title">${isRelocation ? "Move a stop" : replaced ? "Replace a stop" : routeOnly ? "Add a waypoint" : pin.intent === "explore_only" ? "Explore a point" : "Add a stop"}</h3>
      ${pin.note ? `<p>${escapeHtml(pin.note)}</p>` : ""}
      ${scope}
      ${canChooseDay && tripDraft ? "<strong>Find a day in your current draft</strong>" : ""}
      <div class="road-check ${confirmable && !blocked ? "verified" : checking ? "checking" : "attention"}" role="status">
        <strong>${escapeHtml(description)}</strong>
        ${blocked && !checking ? "<p>This point can’t join your current trip draft. Try another point or finish the draft first.</p>" : ""}
        ${confirmable && !blocked ? `<p data-day-hint>${replaced ? `Replace ${escapeHtml(replaced.name)}` : "Insert"} ${escapeHtml(insertionSlotLabel(preview))}.</p>${preview.affected_route_legs?.some(leg => [leg.origin_id, leg.destination_id].includes("stearns_wharf")) ? "<p>Stearns Wharf · drive to the Garden Street lot, then walk to the pier. Allow extra walking time.</p>" : ""}${preview.affected_route_legs?.some(leg => [leg.origin_id, leg.destination_id].includes("griffith_observatory")) ? "<p>Griffith Observatory · park near the Greek Theatre. Allow time for the shuttle or walk uphill.</p>" : ""}${preview.affected_route_legs?.some(leg => ["griffith_observatory", "los_angeles_international_airport"].includes(leg.destination_id)) ? "<p>On this airport route, allow time for the shuttle from LAX Economy Parking to the terminal.</p>" : ""}` : ""}
        ${canChooseDay ? "<p data-trip-hint hidden>We’ll choose a day. Other stops and overnight stays may move. Stops with weather conflicts may be skipped.</p>" : ""}
      </div>
      ${confirmForm || (!tripDraft && !checking ? pinOptions : "")}
      ${confirmable && !isRelocation && !blocked ? "<small>New pins have no forecast or opening hours.</small>" : ""}
      <details class="pin-coordinates"><summary>Location details</summary>
        <p>Preview checks the whole trip, including weather. Only stops with available weather data can be assessed.</p>
        <p>Pin · ${pin.longitude.toFixed(5)}, ${pin.latitude.toFixed(5)}</p>
        ${snappedLabel ? `<p>Nearest road · ${escapeHtml(snappedLabel)}</p>` : ""}
      </details>
      <div class="pin-actions">
        ${confirmable && !blocked ? `<button type="submit" class="primary" data-confirm-pin data-preview-day="${Boolean(previewSwap)}" form="confirm-map-waypoint-form">${isRelocation ? "Move in draft" : previewSwap ? "Preview replacement" : replaced ? "Replace in draft" : "Add to draft"}</button>` : blocked ? "" :
          `<button type="button" id="check-road-access" ${checking ? "disabled" : ""}>${checking ? "Checking…" : "Check road access"}</button>`}
        <button type="button" id="cancel-exploratory">Cancel point</button>
      </div>
    </section>`;
  }
  if (interaction.mode === "edit") {
    // Exploring a park can center the map on a valley far from its road stop.
    const visits = (displayedPlan?.stops?.features || [])
      .map(feature => feature.properties)
      .filter(stop => stop.day === state.session.selected_day && stop.stop_id
        && displayedPlan.plan_id === state.session.accepted_plan_id
        && state.workspace.draft_capabilities?.parent_targets?.includes(stop.stop_id))
      .map(stop => `<button type="button" data-geo-stop="${escapeHtml(stop.stop_id)}"
        data-geo-day="${escapeHtml(stop.day)}" data-geo-plan="${escapeHtml(displayedPlan.plan_id)}">${escapeHtml(stop.name || stop.stop_id)}</button>`).join("");
    return `<section class="map-context-card edit-start" aria-labelledby="map-context-title">
      <h3 id="map-context-title">Edit your route</h3>
      <p>Choose a point on the map. Changes stay in a draft until you accept them.</p>
      <ol><li><strong>Add a stop</strong>Click empty map space. We'll check the road and show where the stop fits.</li>
      <li><strong>Change a visit</strong>Select a stop to change its timing, move it, swap it or skip it.
        ${visits ? `<div class="map-context-actions">${visits}</div>` : ""}</li>
      <li><strong>Inspect a drive</strong>Select a route line for alternatives and road details.</li></ol>
    </section>`;
  }
  return `<section class="map-context-card guidance" aria-labelledby="map-context-title">
    <span class="status-pill">Select mode</span>
    <h3 id="map-context-title">Inspect the itinerary</h3>
    <p>Click a stop or route leg for details, or ask the Copilot to change the trip.</p>
  </section>`;
}

function overnightOptions(locked, disabled = false) {
  const draft = state.session.draft[0]?.parameters;
  const saved = state.workspace?.trip?.day_count || state.workspace?.timeline?.length || 0;
  const count = Math.min(saved, draft?.total_days || draft?.map_days || saved, 21) - 1;
  if (count < 1) return "";
  return `<details class="hotel-choice" ${locked.length ? "open" : ""}>
    <summary>Keep specific hotels</summary>
    <small>Choose the nights that must stay at your saved hotels.</small>
    <div>${Array.from({length: count}, (_, i) => `<label>
      <input id="keep-night-${i+1}" type="checkbox" name="keep-night" value="${i+1}"
        ${locked.includes(i+1) ? "checked" : ""} ${disabled ? "disabled" : ""}>Night ${i+1}</label>`).join("")}</div>
  </details>`;
}

const YOSEMITE_SOURCE_URLS = {"yosemite_lower_fall": "https://www.nps.gov/yose/planyourvisit/lowerfalltrail.htm", "yosemite_cooks_meadow": "https://www.nps.gov/yose/planyourvisit/cooksmeadowtrail.htm", "yosemite_glacier_point": "https://www.nps.gov/yose/planyourvisit/glacierpoint.htm", "yosemite_sentinel_dome": "https://www.nps.gov/places/000/sentinel-dome-and-taft-point-trailhead.htm", "yosemite_mariposa_grove": "https://www.nps.gov/yose/planyourvisit/mg.htm", "yosemite_wawona_history": "https://www.nps.gov/yose/learn/historyculture/historycenter.htm", "yosemite_conditions": "https://www.nps.gov/yose/planyourvisit/conditions.htm"};
function validYosemiteGuide(guide) {
  if (guide?.schema_version!=="yosemite-stop-guide-v1" || typeof guide.intro!=="string" || !guide.intro
      || !Array.isArray(guide.visitor_reviews) || !guide.photo?.alt || !guide.photo?.credit) return false;
  try {
    const image=new URL(guide.photo.url);
    if (image.origin!=="https://www.nps.gov" || !["/yose/","/common/uploads/"].some(p=>image.pathname.startsWith(p))) return false;
    return guide.visitor_reviews.every(r=>typeof r.summary==="string" && r.author && new URL(r.source_url).origin==="https://www.reddit.com");
  } catch {return false;}
}
function destinationInformationHtml(properties, name) {
  const regional = Array.isArray(properties.destination_places) ? properties.destination_places : [];
  const places = (regional.length ? regional : [{attraction_name: name, guide: properties.guide, official_url: properties.official_url}])
    .filter(place => validYosemiteGuide(place.guide));
  const overview = regional.length && places.length ? `<h4>Places within this destination</h4><p class="truth-note">Reference guide only. These places have not been added to your itinerary. Opening hours and seasonal access need confirmation.</p>${places.map(place => `<details><summary>${escapeHtml(place.attraction_name)}</summary><p>${escapeHtml(place.guide.intro)}</p><p>Access: ${escapeHtml(place.guide.access_name)}</p>${safeExternalLink(place.official_url, "Official place information")}</details>`).join("")}` : "";
  const photos = places.map(place => {
    const photo = place.guide.photo;
    return `<figure><h4>${escapeHtml(place.attraction_name)}</h4><img loading="lazy" src="${escapeHtml(photo.url)}" alt="${escapeHtml(photo.alt)}" referrerpolicy="no-referrer"><figcaption>${escapeHtml(photo.caption_and_credit || photo.alt)}<br>${escapeHtml(photo.credit)} · ${safeExternalLink(photo.source_url, "Photo source")}</figcaption></figure>`;
  }).join("") || "<p>No sourced photos are available for this destination.</p>";
  const reviews = places.map(place => `<article><h4>${escapeHtml(place.attraction_name)}</h4>${place.guide.visitor_reviews.length ? place.guide.visitor_reviews.map(review => `<blockquote><p>${escapeHtml(review.summary)}</p><footer>${escapeHtml(review.author)} · ${escapeHtml(review.date_label)} · ${safeExternalLink(review.source_url, "Read visitor report")}</footer></blockquote>`).join("") : "<p>No verified visitor reports are available for this place.</p>"}<p class="truth-note">${escapeHtml(place.guide.review_disclosure)}</p></article>`).join("") || "<p>No verified visitor reports are available for this destination.</p>";
  const sources = places.map(place => `<p><strong>${escapeHtml(place.attraction_name)}</strong> · ${safeExternalLink(place.official_url, "Official place information")}</p>`).join("");
  return {overview, photos, reviews, sources};
}

function yosemiteGuideHtml(planId) {
  const bundle=state.session.proposal?.runtime_execution?.planning_bundle;
  if (bundle?.parameters?.additional_yosemite_days!==3 || bundle.plan.plan_id!==planId) return "";
  const guides=bundle.plan.selected_stops.filter(s=>s.guide);
  if (!guides.every(s=>validYosemiteGuide(s.guide))) return "";
  return `<section class="yosemite-guide" id="yosemite-guide" aria-label="新增三天優勝美地圖文"><h2>新增三天 · 優勝美地圖文導覽</h2><p>三天使用不同景點與主題；共同進出道路可能重疊。照片與個人遊記均附來源，飯店、季節道路和接駁須按實際日期再確認。</p><div class="yosemite-guide-grid">${guides.map(stop=>{const g=stop.guide;return `<article class="yosemite-guide-card" data-yosemite-stop="${escapeHtml(stop.poi_id)}"><p class="eyebrow">Day ${stop.day} · ${escapeHtml(g.theme)}</p><h3>${escapeHtml(stop.attraction_name)}</h3><figure><img src="${escapeHtml(g.photo.url)}" alt="${escapeHtml(g.photo.alt)}" referrerpolicy="no-referrer"><figcaption>${escapeHtml(g.photo.caption_and_credit || g.photo.alt)}<br>${escapeHtml(g.photo.credit)} · ${safeExternalLink(g.photo.source_url,"照片原頁")}</figcaption></figure><p>${escapeHtml(g.intro)}</p><p><strong>預留 ${stop.visit_duration_minutes} 分鐘</strong> · 車程終點：${escapeHtml(g.access_name)}</p><h4>遊客分享</h4>${g.visitor_reviews.length?g.visitor_reviews.map(r=>`<blockquote><p>${escapeHtml(r.summary)}</p><footer>${escapeHtml(r.author)} · ${escapeHtml(r.date_label)} · ${safeExternalLink(r.source_url,"閱讀原始遊記")}</footer></blockquote>`).join(""):"<p>目前未取得可核實的遊客評論。</p>"}<p class="truth-note">${escapeHtml(g.review_disclosure)}</p><p>${safeExternalLink(stop.official_url,"NPS 官方簡介")}</p><button type="button" data-yosemite-day="${stop.day}" data-yosemite-stop-id="${escapeHtml(stop.poi_id)}">在地圖查看 ${escapeHtml(stop.attraction_name)}</button></article>`}).join("")}</div></section>`;
}

// The preview and its confirmation compare the same child with the saved trip.
function mapVisitImpact(proposal, displayed, parent) {
  const before = planRouteMinutes(parent);
  const after = planRouteMinutes(displayed);
  const delta = Number.isFinite(before) && Number.isFinite(after) ? Math.round(after - before) : null;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const skipped = (diff?.deleted_stops || []).map(s => stopNameForId(s.stop_id, parent));
  const bundle = proposal.runtime_execution?.planning_bundle;
  const locks = bundle?.parameters?.locked_nights || [];
  const hotels = new Map((bundle?.place_sources || []).map(row => [row.entity_id, row.name]));
  const oldDays = dayDriving(parent).size;
  const newDays = bundle?.days?.length;
  // The artifact also stores a lodging ID on the departure day. The last
  // leg that day goes to the airport, so it never represents another night.
  const changedNights = (diff?.lodging_changes || [])
    .filter(row => !oldDays || !newDays || row.day < Math.min(oldDays, newDays))
    .map(row => {
      const from = hotels.get(row.from_lodging_id);
      const to = hotels.get(row.to_lodging_id);
      return from && to ? `Night ${row.day} · ${from} → ${to}` : `Night ${row.day}`;
    });
  for (let day = Math.min(oldDays, newDays); oldDays && newDays && day < Math.max(oldDays, newDays); day++) {
    const hotel = hotels.get(bundle.days[day - 1]?.end_anchor_id);
    changedNights.push(newDays > oldDays ? `Night ${day} added${hotel ? " · " + hotel : ""}` : `Night ${day} removed`);
  }
  const count = changedNights.length;
  const longest = Number.isFinite(after) && [...dayDriving(displayed)]
    .filter(([, minutes]) => Number.isFinite(minutes))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  return {
    driving: delta === null ? "Driving time unavailable." : delta === 0 ? "Same total driving time."
      : `${durationLabel(Math.abs(delta))} ${delta > 0 ? "more" : "less"} driving than your saved trip.`,
    moreDriving: delta > 0,
    longest: longest ? `Most driving on Day ${longest[0]} · ${durationLabel(Math.round(longest[1]))} total.` : "",
    removed: skipped.length ? `No longer visiting ${skipped.join(", ")}.` : "",
    lodging: count ? `Compared with your saved trip, ${count} overnight ${count === 1 ? "stay changes" : "stays change"}.` : "",
    changedNights,
    lengthHint: delta > 0 && oldDays && newDays > oldDays
      ? `Each day needs a stop. To compare, try ${oldDays} days again with the same visits.` : "",
    kept: locks.length ? "Keeping your hotel on " + locks.map(d => "night " + d).join(", ") + "." : "",
    limited: proposal.runtime_execution?.planning_bundle?.solver?.status === "FEASIBLE"
      ? "A shorter route may be possible." : "",
  };
}

function personalDays(bundle) {
  const names = new Map(bundle.place_sources.map(row => [row.entity_id, row.name]));
  const stops = new Map(bundle.plan.selected_stops.map(s => [s.poi_id, s]));
  return bundle.days.map((day, i) => ({
    visits: day.stop_ids.map(id => {
      const stop = stops.get(id);
      return stop.attraction_name + " · " + durationLabel(stop.visit_duration_minutes)
        + (stop.evening_visit ? " within 18:00–20:30" : "")
        + (bundle.parameters.required_place_ids.includes(id) ? ""
          : (bundle.parameters.day_preference_minutes?.[i + 1] ?? bundle.parameters.preference_minutes)?.[id] > 0
            ? " (matches your preferences)" : " (suggested)");
    }).join(" · ") || "Rest day · No driving",
    end: (i === bundle.days.length - 1 ? "Finish · " : "Stay · ") + (names.get(day.end_anchor_id) || readableRouteAnchor(day.end_anchor_id)),
  }));
}

function mapPreviewSummaryHtml(proposal, displayed, parent) {
  const diff = proposal?.plan_diff || proposal?.runtime_execution?.plan_diff;
  if ((proposal?.state !== "eligible" && !proposal?.edit_review) || !displayed?.plan_id
      || proposal.child_plan_id !== displayed.plan_id
      || proposal.child_plan_content_hash !== displayed.content_hash
      || diff?.parent_plan_id !== parent?.plan_id || diff?.child_plan_id !== displayed.plan_id) return "";
  if (proposal.runtime_execution?.official_visit_schedule) {
    const details = datedRepairDetailsHtml(proposal, parent);
    if (details) return `<section class="map-preview-summary" aria-label="Preview changes" data-plan-id="${escapeHtml(displayed.plan_id)}" data-plan-content-hash="${escapeHtml(displayed.content_hash)}">
      ${details}<a class="repair-evidence-link" href="${escapeHtml(appRouteUrl("/app/evidence"))}">View all visit times and access checks</a>
    </section>`;
  }
  const bundle = proposal.runtime_execution?.planning_bundle;
  if (bundle?.parameters?.end_city) {
    const impact = mapVisitImpact(proposal, displayed, parent);
    const driving = dayDriving(displayed);
    return `<section class="map-preview-summary" aria-label="Preview changes" data-plan-id="${escapeHtml(displayed.plan_id)}" data-plan-content-hash="${escapeHtml(displayed.content_hash)}">
      <details class="preview-itinerary">
        <summary><strong>${escapeHtml(bundle.parameters.start_city)} → ${escapeHtml(bundle.parameters.end_city)}</strong>
          <small>${escapeHtml(impact.driving)} See days &amp; stays</small></summary>
      <ol class="personal-route">${personalDays(bundle).map(({visits, end}, i) => `<li><strong>Day ${i+1} · ${durationLabel(driving.get(i+1))} driving</strong>
        <small>${escapeHtml(visits)}</small><small>${escapeHtml(end)}</small></li>`).join("")}</ol>
      <p>These stays are suggestions. No rooms or tickets have been booked.</p>
      <p>${bundle.parameters.departure_date ? "Departure " + escapeHtml(bundle.parameters.departure_date) + " · " : ""}Check opening hours before leaving. Save to replace your current route.</p>
      </details>
    </section>`;
  }
  const days = diffChangedDays(diff) || [];
  const visits = proposal.runtime_execution?.planning_bundle?.parameters?.map_visits;
  const rows = days.map(day => {
    const changes = [];
    const removed = (diff.deleted_stops || []).filter(row => row.day === day)
      .map(row => stopNameForId(row.stop_id, parent));
    const added = (diff.added_stops || []).filter(row => row.day === day)
      .map(row => {
        const name = stopNameForId(row.stop_id, displayed);
        const visit = displayed.stops?.features?.find(f => f.properties.stop_id === row.stop_id)?.properties;
        return Number.isFinite(visit?.visit_duration_minutes) ? `${name} (${visit.visit_duration_minutes} min)` : name;
      });
    if (removed.length && added.length) changes.push(`${removed.join(", ")} → ${added.join(", ")}`);
    else {
      if (removed.length) changes.push(`Removed: ${removed.join(", ")}`);
      if (added.length) changes.push(`Added: ${added.join(", ")}`);
    }
    for (const move of diff.day_moves || []) {
      if (move.to_day === day) changes.push(`${stopNameForId(move.stop_id, displayed)} moved from Day ${move.from_day}`);
      if (move.from_day === day) changes.push(`${stopNameForId(move.stop_id, parent)} moved to Day ${move.to_day}`);
    }
    const durations = (diff.duration_changes || []).filter(row => row.day === day);
    if (durations.length) {
      for (const {stop_id, from_minutes: from, to_minutes: to} of durations) {
        const name = days.length > 1 || durations.length > 1 || proposal.edit_review ? stopNameForId(stop_id, displayed) : "Visit";
        changes.push(Number.isFinite(from) && Number.isFinite(to) && from !== to
          ? `${name} ${from} → ${to} min` : `${name} duration changed`);
      }
      const budget = checkedDayBudget(displayed, proposal.repair?.plan_assessment);
      const checked = budget?.checked_days?.find(row => row.day === day);
      const limit = budget?.base?.day_time_limit;
      if (limit && Number.isFinite(checked?.active) && !checked.extra && checked.active <= limit)
        changes.push(`${limit - checked.active} min left`);
    }
    for (const [key, label] of [["reorder_changes", "Stop order changed"], ["time_window_changes", "Visit time changed"],
      ["role_changes", "Visit role changed"], ["time_shifts", "Schedule changed"],
      ["lodging_changes", "Lodging changed"], ["road_changes", "Route changed"]]) {
      if (visits && key === "lodging_changes") continue;
      if ((diff[key] || []).some(row => [row.day, row.from_day, row.to_day].includes(day))) changes.push(label);
    }
    return `<li><strong>Day ${escapeHtml(day)}</strong>: ${escapeHtml(changes.join(" · ") || "Evaluated changes")}</li>`;
  }).join("");
  const list = `<ul>${rows}</ul>`;
  const impact = visits ? mapVisitImpact(proposal, displayed, parent) : null;
  const visitSummary = visits ? `<p>${plannedVisits(proposal).map(s =>
    `<strong>Day ${s.day} · ${escapeHtml(s.attraction_name)}</strong> · ${durationLabel(s.visit_duration_minutes)}`
  ).join("<br>")}</p><p>${impact.moreDriving ? `<strong class="drive-increase">${escapeHtml(impact.driving)}</strong>` : escapeHtml(impact.driving)}
    ${escapeHtml(impact.limited)}
    ${impact.longest ? `<strong>${escapeHtml(impact.longest)}</strong>` : ""}
    ${impact.removed ? `<strong>${escapeHtml(impact.removed)}</strong>` : ""}
    ${impact.lengthHint ? `<span class="trip-length-hint">${escapeHtml(impact.lengthHint)}</span>` : ""}
    ${escapeHtml(impact.kept)}
    Check entrance, hours and weather before visiting.</p>
    ${impact.lodging ? `<details class="night-changes" ${impact.changedNights.length === 1 ? "open" : ""}>
      <summary>${escapeHtml(impact.lodging)}</summary>
      <ul>${impact.changedNights.map(text => `<li>${escapeHtml(text)}</li>`).join("")}</ul>
    </details>` : ""}` : "";
  return `<section class="map-preview-summary" aria-label="Preview changes" data-plan-id="${escapeHtml(displayed.plan_id)}" data-plan-content-hash="${escapeHtml(displayed.content_hash)}">
    <strong>What would change</strong>
    <small>Evaluated preview · not accepted</small>
    ${visitSummary}
    ${days.length > 3 ? `<details><summary>${days.length} changed days</summary>${list}</details>` : list}
    ${!visits && proposal.parent_plan_content_hash && proposal.geography_plan
      ? `<p class="drive-impact">${escapeHtml(previewRouteSummary(proposal))}</p>` : ""}
    ${visits ? "" : (diff.added_stops || []).some(row => row.stop_id?.startsWith("waypoint_"))
      ? "<p>Driving was recalculated. Visit time is separate. Check weather at the new stop.</p>"
      : "<p>Your trip stays the same until you confirm.</p>"}
  </section>`;
}

function renderMap() {
  const regions = state.interestRegions;
  if (regions?.enabled && (
    (regions.status === "ready" && regions.response?.session_revision !== state.session.revision)
    || (regions.status === "empty_day" && activeRenderPlan()?.stops?.features?.some(
      row => row.properties.day === state.session.selected_day
    ))
  )) {
    resetInterestRegions();
  }
  scheduleInterestRefresh();
  const interestButton = $("#map-interest-button");
  if (interestButton) {
    interestButton.classList.toggle("is-active", interestLayerVisible());
    interestButton.setAttribute("aria-pressed", String(interestLayerVisible()));
    interestButton.title = "Explore nearby places for the displayed itinerary and day. Viewing does not create a draft.";
  }
  // Restoring the same checked point must not wipe edits when the interest layer refreshes.
  const previousForm = $("#confirm-map-waypoint-form");
  // On phones, nearby results load above the editor. Preserve the current
  // position only while the traveler is actually looking at the stop actions.
  const visibleEditor = regions?.enabled && state.mapInteraction.mode === "edit"
    && window.matchMedia("(max-width: 820px)").matches
    && $("#repair-panel .edit-stop")?.getBoundingClientRect();
  const priorRoute = $(".textual-map-alternative");
  const textRouteOpen = priorRoute?.open === true && !priorRoute.dataset?.fallback;
  const geography = activeGeography();
  const geographyReady = geography?.schema_version === "product-geography-v2"
    && ["ready", "ready_with_gaps"].includes(geography.status);
  const original = geographyReady ? geography.plans?.find((plan) => plan.role === "original") : null;
  const accepted = geographyReady ? acceptedPlan(geography) : null;
  const editReview = state.session.proposal?.edit_review && localEditMatchesTrip(state.session.proposal);
  const proposalEligible = state.session.proposal?.schema_version === "draft-preview-v1"
    && (state.session.proposal?.state === "eligible" || editReview)
    && Boolean(state.session.proposal?.child_plan_id);
  // Show the next step where the traveler is looking. The button stays
  // disabled until the map has drawn this exact preview; acceptance still
  // asks for explicit confirmation.
  const inlineAcceptReady = proposalEligible && (state.session.proposal.acceptance_eligible === true || editReview);
  const weatherFixes = (state.previewRuntime.status === "PREVIEW_INELIGIBLE" || editReview) ? currentUnsafeStopFixes() : [];
  const weatherFix = weatherFixes.length === 1 ? weatherFixes[0] : null;
  const selectedAlternative = geographyReady ? geography.plans?.find(
    (plan) => plan.plan_id === activeAlternativeId() && plan.plan_id !== accepted?.plan_id,
  ) : null;
  const displayed = selectedAlternative || accepted || original;
  // After evaluation, only the verified final route may be drawn. The temporary
  // pin legs can still pass through a visit removed by the same repair.
  const mapDraft = displayed?.role === "draft_preview" && displayed.plan_id === state.session.proposal?.child_plan_id
    ? {waypoints: [], routeLegs: []} : confirmedMapDraftState();
  const displayedStopIds = new Set(displayed?.stops?.features?.map((feature) => feature.properties?.stop_id) || []);
  const accessibleStops = [
    ...(displayed?.stops?.features || []).map((feature) => ({ feature, removed: false })),
    ...(original?.stops?.features || [])
      .filter((feature) => !displayedStopIds.has(feature.properties?.stop_id))
      .map((feature) => ({ feature, removed: true })),
  ];
  const dayRouteDescription = routeSummaryForPlan(displayed);
  const routeDescription = textualRouteEvidence(displayed, dayRouteDescription);
  const routeLegs = validatedRouteFeatures(displayed);
  const journey = routeLegs.length ? dayJourneyHtml(displayed, routeLegs) : "";
  const stay = stayDays(displayed).get(state.session.selected_day)?.properties.node_id;
  const routeGaps = routeGapFeatures(displayed);
  const islandTrips = displayed?.marine_routes?.features || [];
  const islandNote = islandTrips.length ? `<p class="truth-note"><strong>Channel Islands · Day ${escapeHtml(islandTrips[0].properties.day)}</strong>: Drive to Ventura Harbor · Island Packers (1691 Spinnaker Dr), then passenger ferry to Santa Cruz Island / Scorpion Anchorage and back. Purple dashed line = schematic sea route. 480-minute allowance; sailing schedule, tickets and landing conditions remain unverified.</p>` : "";
  const yosemiteGuide = yosemiteGuideHtml(displayed?.plan_id);
  const removedByLabel = selectedAlternative ? "selected preview" : "active itinerary";
  const stopButtons = accessibleStops.map(({ feature, removed }) => {
    const stop = feature.properties || {};
    const selected = stop.stop_id === state.session.selected_stop_id;
    return `<li><button type="button" class="${removed ? "is-removed" : ""}" data-geo-stop="${escapeHtml(stop.stop_id)}" data-geo-day="${escapeHtml(stop.day)}" data-geo-plan="${escapeHtml(stop.plan_id || "")}" aria-pressed="${selected}">
      <span>Day ${escapeHtml(stop.day)}</span><strong>${escapeHtml(stop.name || stop.stop_id)}</strong><small>${escapeHtml(stop.city || "City unavailable")}${removed ? ` · Original only; removed by ${removedByLabel}` : ""}</small>
    </button></li>`;
  }).join("") || "";
  const routeButtons = routeLegs.map((feature) => {
    const leg = feature.properties || {};
    const selected = leg.route_leg_id === state.session.selected_segment_id;
    const names = routeNamePair(leg, displayed);
    return `<li><button type="button" data-geo-route-leg="${escapeHtml(leg.route_leg_id)}" aria-pressed="${selected}">
      <strong>${escapeHtml(names.origin)} → ${escapeHtml(names.destination)}</strong>
      <small>Day ${escapeHtml(leg.day ?? "Unavailable")} · ${escapeHtml(leg.travel_mode || "Unavailable")} · road validated</small>
    </button></li>`;
  }).join("");
  const gapItems = routeGaps.map((feature) => {
    const gap = feature.properties || {};
    return `<li><strong>Unvalidated route gap:</strong> ${escapeHtml(stopNameForId(gap.origin_id, displayed))} → ${escapeHtml(stopNameForId(gap.destination_id, displayed))} (${escapeHtml(humanLabel(gap.failure_code || "evidence unavailable"))})</li>`;
  }).join("");
  const customWaypointItems = mapDraft.waypoints.map((waypoint) => {
    const selected = waypoint.waypoint_id === state.mapInteraction.selectedWaypointId;
    const relocateEnabled = state.mapInteraction.mode === "edit"
      && Boolean(mapEditCapability("relocate_custom_waypoint"));
    return `<li class="accessible-draft-waypoint">
      <button type="button" data-draft-waypoint="${escapeHtml(waypoint.waypoint_id)}" aria-pressed="${selected}">
        <strong>${escapeHtml(waypoint.name)}</strong>
        <small>Day ${escapeHtml(waypoint.day ?? "Unavailable")} · ${escapeHtml(waypoint.role)} · route-checked draft</small>
      </button>
      <button type="button" data-relocate-waypoint="${escapeHtml(waypoint.waypoint_id)}" ${relocateEnabled ? "" : "disabled"} aria-label="Relocate ${escapeHtml(waypoint.name)}">Relocate</button>
    </li>`;
  }).join("");
  const draftCount = state.session.draft.length;
  const interest = currentInterestResponse();
  const inspectingOtherPlace = interest && state.interestRegions.selectedId
    && state.interestRegions.selectedId !== state.session.selected_stop_id
    && state.mapInteraction.selectionKind === "stop";
  if (interest && regions) {
    const search = interest.search_context;
    regions.summaryFrame = {
      session: state.session.session_id, plan: displayed.content_hash, day: state.session.selected_day,
      stop: state.session.selected_stop_id, leg: state.session.selected_segment_id,
      focus: search.stop_id, radius: search.radius_km, area: search.area_mode, name: search.name,
      areaName: search.visitor_area && (regions.searchArea === "visitor_area" ? search.visitor_area.name : "Original itinerary pin"),
      canAsk: interest.plan_scope !== "evaluated_preview" && interest.poi_predictions.length > 0,
    };
  }
  const routeCheckedOnly = hasRouteCheckedOnlyDraft();
  const impactSummary = state.typedImpact.response?.summary;
  const impactCurrent = state.typedImpact.response?.session_revision === state.session.revision;
  const evaluatedPreviewReady = impactCurrent && impactSummary?.can_run_evaluated_preview === true;
  const impactNote = impactCurrent && impactSummary
    ? impactSummary.draft_only_count
      ? `${impactSummary.draft_only_count} of ${draftCount} changes need review before previewing.`
      : `${impactSummary.evaluated_executable_count} ready to preview. Check driving time and stops before saving.`
    : "Checking what this change affects…";
  const impactBlockerLabel = impactSummary?.blocking_codes?.length
    ? `Preview blocked: ${impactSummary.blocking_codes.map(humanLabel).join(", ")}.`
    : null;
  const workspace = $("#workspace-content");
  const stage = $(".geographic-map-stage:not(.compare-map-stage)");
  const canvas = stage?.querySelector(":scope > .geographic-canvas");
  const template = canvas ? document.createElement("template") : workspace;
  template.innerHTML = `${yosemiteGuide ? '<button type="button" id="open-yosemite-guide">查看新增三天圖文</button>' : ""}<div class="map-stage geographic-map-stage" data-preview-state="${escapeHtml(state.previewRuntime.status)}" data-preview-request-epoch="${escapeHtml(state.previewRuntime.epoch)}" data-preview-request-id="${escapeHtml(state.previewRuntime.requestId || "")}">
    ${mapPreviewSummaryHtml(state.session.proposal, displayed, accepted)}
    <div class="geographic-canvas"><div id="geographic-map" class="geographic-map" aria-hidden="true"></div></div>
    <div class="map-note">${islandTrips.length ? `<strong>Ventura ↔ Channel Islands · Day ${escapeHtml(islandTrips[0].properties.day)}</strong><br>Purple dashed sea route · schematic; sailing unverified.<br>` : ""}<strong>Day ${escapeHtml(state.session.selected_day)} highlighted</strong><br>${displayed?.plan_id === original?.plan_id && state.workspace.trip?.affected_days?.includes(state.session.selected_day)
      ? escapeHtml(state.workspace.issue.summary)
      : escapeHtml((displayed?.stops?.features || []).filter(row => row.properties.day === state.session.selected_day)
        .map(row => row.properties.name).join(" · ") || (stay ? "Rest day · No driving" : "No scheduled visits"))}</div>
    <div class="map-accessibility-panel">
    <div id="map-render-status" class="map-render-status" role="status">
      ${geographyReady ? "Loading your map…" : "Geographic evidence is unavailable. Use the text route description."}
    </div>
    ${proposalEligible && selectedAlternative ? `<div id="preview-map-recovery" class="preview-map-recovery" hidden>
      <button type="button" id="retry-preview-map">Retry map</button>
      ${state.route === "/app/itinerary" ? '<button type="button" id="explore-preview-interest">Explore interest region</button>' : ""}
    </div>` : ""}
    <details class="textual-map-alternative" ${textRouteOpen ? "open" : ""}>
      ${journey ? "<summary>Stops &amp; driving times</summary>" : "<summary>Text route description</summary>"}
      ${journey}
      ${journey ? '<details class="full-route"><summary>All stops and route checks</summary>' : ""}
      ${textRoutePanelHtml(displayed, original)}
      <p>${escapeHtml(routeDescription)}</p>
      ${islandNote}
      ${stopButtons ? `<ol class="accessible-stop-list">${stopButtons}</ol>` : ""}
      ${routeButtons ? `<h3>Validated route legs</h3><ol class="accessible-route-list">${routeButtons}</ol>` : ""}
      ${customWaypointItems ? `<h3>Confirmed custom draft waypoints</h3><ol class="accessible-draft-waypoint-list">${customWaypointItems}</ol>` : ""}
      ${gapItems ? `<div class="route-gap-summary" role="alert"><h3>Required route gaps</h3><ul>${gapItems}</ul></div>` : ""}
      ${journey ? "</details>" : ""}
    </details>
    </div>
    <div class="map-legend" aria-label="Map legend">
      <span><i class="line-swatch original"></i>Original</span>
      ${islandTrips.length ? `<span style="color:#7445b0;border-top:3px dashed #7445b0">Ferry round trip · schematic</span>` : ""}
      ${displayed?.plan_id && displayed.plan_id !== original?.plan_id ? `<span><i class="line-swatch repair"></i>${displayed.plan_id === accepted?.plan_id ? "Accepted route" : displayed.role === "draft_preview" ? "Evaluated preview" : "Selected alternative"}</span>` : ""}
      ${stay ? `<span><i class="marker-swatch changed"></i>Rest day · ${escapeHtml(readableRouteAnchor(stay, displayed))}</span>`
        : `<span><i class="line-swatch selected-day"></i>Selected Day ${escapeHtml(state.session.selected_day)}</span>`}
      ${routeGaps.length ? `<span><i class="marker-swatch gap"></i>Unvalidated gap</span>` : ""}
      ${mapDraft.waypoints.length ? `<span><i class="marker-swatch draft-waypoint"></i>Route-checked draft waypoint</span><span><i class="line-swatch draft-route"></i>Affected draft route</span>` : ""}
      ${state.poiDiscovery.response?.candidates?.length ? `<span><i class="marker-swatch poi-candidate"></i>POI candidate · discovery only</span>` : ""}
      ${stay ? "" : '<span><i class="marker-swatch changed"></i>Selected-day stop</span>'}
    </div>
    ${mapAttribution(geography)}
    ${state.mapInteraction.mode === "edit" || inspectingOtherPlace ? "" : mapInspectorHtml(geography, displayed)}
    ${candidateExplorerHtml()}
    ${interestMapSummaryHtml(interest)}
    <div class="draft-bar${draftCount || state.previewRuntime.status === "PREVIEW_RUNNING" ? "" : " is-idle"}">
      ${editReview ? `<div class="edit-alert" role="status">
        <b>Day ${state.session.proposal.edit_review.alerts.map(row => row.day).join(", ")} · Weather alert remains</b>
        ${weatherFix ? `<button type="button" data-unsafe-stop-fix title="${escapeHtml(unsafeStopFixLabel(weatherFixes))}">Preview a fix</button>` : ""}
      </div>` : `<strong>${draftCount} unsaved ${draftCount === 1 ? "change" : "changes"}</strong>`}
      ${state.previewRuntime.status === "PREVIEW_RUNNING"
        ? `<p class="preview-progress" role="status"><progress aria-label="Checking your route"></progress>${escapeHtml(state.planningVisit?.label || "Change prepared")} · Checking roads and timing…</p>` : ""}
      ${draftCount && state.previewRuntime.status === "PREVIEW_INELIGIBLE" && state.session.proposal?.state === "ineligible"
        ? `<p class="draft-blocker" role="status">${weatherFix
          ? escapeHtml(skipWeatherMessage(weatherFix) || `Day ${weatherFix.day} · Weather conflict at ${weatherFix.stop_name}. Keep your draft and try ${weatherFix.candidate_name} instead?`)
          : escapeHtml(state.session.proposal.message || "Preview blocked. Review the evaluation details in Evidence.")}</p>` : ""}
      ${editReview ? "" : `<span>${state.previewRuntime.status === "PREVIEW_RUNNING" ? "Your trip stays the same while we check." : routeCheckedOnly ? "This draft can combine map stops, skipped visits and weather replacements. Undo incompatible edits before previewing." : proposalEligible ? `<span data-preview-claim>${escapeHtml(previewClaimText())}</span>` : draftCount ? escapeHtml(impactCurrent && impactBlockerLabel || impactNote) : state.mapInteraction.mode === "edit" ? "Map clicks remain exploratory until road checking and explicit confirmation." : "Pick a stop or route on the map, or ask the Copilot for a change."}</span>`}
      ${weatherFixes.length && !editReview
        ? `<button type="button" class="primary" data-unsafe-stop-fix>${weatherFix ? "Preview with swap" : escapeHtml(unsafeStopFixLabel(weatherFixes))}</button>` : ""}
      ${draftCount !== 1
        ? `<button type="button" id="inline-undo" ${draftCount && !state.undoPending ? "" : "disabled"}>Undo latest draft</button>`
        : `<button type="button" id="inline-undo" ${state.undoPending ? "disabled" : ""}>Discard change</button>`}
      <button type="button" id="inline-preview" class="${inlineAcceptReady ? "" : "primary"}" ${draftCount && evaluatedPreviewReady && state.previewRuntime.status !== "PREVIEW_RUNNING" ? "" : `disabled title="${state.previewRuntime.status === "PREVIEW_RUNNING" ? "Preview request in progress" : draftCount ? escapeHtml(impactBlockerLabel || "This draft includes non-executable or not-yet-classified operations") : "Add a draft before preview"}"`}>${state.previewRuntime.status === "PREVIEW_RUNNING" ? "Checking…" : "Preview route"}</button>
      ${inlineAcceptReady ? `<button type="button" id="inline-accept" class="primary" aria-describedby="map-render-status" ${previewCanBeAccepted() ? "" : 'disabled title="Waiting for the map to show this change"'}>Review &amp; save…</button>` : ""}
    </div>
  </div>${yosemiteGuide}${interestExplorerHtml()}`;
  // The WebGL canvas must stay connected even while the controls are rebuilt.
  if (canvas) {
    const next = template.content.querySelector(".geographic-map-stage");
    const slot = next.querySelector(".geographic-canvas");
    for (const child of [...workspace.children]) if (child !== stage) child.remove();
    for (const child of [...stage.children]) if (child !== canvas) child.remove();
    Object.assign(stage.dataset, next.dataset);
    while (next.firstElementChild !== slot) stage.insertBefore(next.firstElementChild, canvas);
    slot.remove();
    stage.append(...next.childNodes);
    while (template.content.firstElementChild !== next) workspace.insertBefore(template.content.firstElementChild, stage);
    next.remove();
    workspace.append(template.content);
  }
  if (state.mapInteraction.mode === "edit") {
    const editor = $("#repair-panel");
    const inspector = mapInspectorHtml(geography, displayed);
    editor.innerHTML = `<header class="edit-header"><h2 id="repair-heading">Day ${escapeHtml(state.session.selected_day)} · Map editor</h2>
      <button type="button" id="finish-map-edit">Done</button></header>
      ${!state.mapInteraction.exploratoryPin && state.mapConfig?.coast_visits ? `<div class="map-context-card">
        ${pendingVisit() ? `<p role="status"><strong>${escapeHtml(pendingVisit().manual_name)}</strong> · ${pendingVisit().minutes} min<br>Click the entrance on the map to check road access.</p>` : ""}
        <label for="coast-visit">Add or replace a visit</label>
        <select id="coast-visit">
          <option value="">Choose a place…</option>
          ${Object.entries(state.mapConfig.coast_visits).map(([id, place]) =>
            `<option value="${escapeHtml(id)}">${escapeHtml(place.name)}</option>`).join("")}
        </select><p>Or click any point on the map. Choose a visit to replace after checking the road.</p>
      </div>` : ""}
      ${inspector || ""}`;
    $("#coast-visit")?.addEventListener("change", event => {
      if (event.target.value) void reviewVisit({
        place_id: event.target.value, plan_id: state.session.accepted_plan_id, day: state.session.selected_day,
      });
    });
    $("#finish-map-edit").addEventListener("click", () => setMapInteractionMode("select"));
    if (visibleEditor && visibleEditor.bottom > 0 && visibleEditor.top < window.innerHeight) {
      const card = editor.querySelector(".edit-stop");
      if (card) window.scrollBy(0, card.getBoundingClientRect().top - visibleEditor.top);
    }
    if (!previousForm || previousForm.dataset.preview !== $("#confirm-map-waypoint-form")?.dataset.preview) editor.scrollTop = 0;
  }
  $("#open-yosemite-guide")?.addEventListener("click",()=>$("#yosemite-guide")?.scrollIntoView({block:"start"}));
  $$("#workspace-content [data-skip-visit], #repair-panel .edit-stop [data-skip-visit]").forEach(button => button.addEventListener("click", previewSkipVisit));
  $$("[data-edit-visit]").forEach(button => button.addEventListener("click", async () => {
    await editVisitTime(displayed, button.dataset.editVisit);
  }));
  $$('[data-yosemite-day]').forEach(button=>button.addEventListener("click",async()=>{await selectMapStop({plan_id:displayed.plan_id,selected_day:Number(button.dataset.yosemiteDay),selected_stop_id:button.dataset.yosemiteStopId}); $("#workspace-content").scrollTop=0;}));
  $$('[data-geo-stop]').forEach((button) => button.addEventListener("click", () => selectMapStop({
    plan_id: button.dataset.geoPlan || null,
    selected_day: Number(button.dataset.geoDay),
    selected_stop_id: button.dataset.geoStop,
  })));
  $$('[data-geo-route-leg]').forEach((button) => button.addEventListener("click", () => {
    const feature = routeLegs.find(
      (candidate) => candidate.properties?.route_leg_id === button.dataset.geoRouteLeg,
    );
    selectRouteLeg(feature?.properties || null);
  }));
  $$('[data-draft-waypoint]').forEach((button) => button.addEventListener("click", () => {
    selectCustomWaypoint(button.dataset.draftWaypoint);
  }));
  $$('[data-relocate-waypoint]').forEach((button) => button.addEventListener("click", () => {
    beginCustomWaypointRelocation(button.dataset.relocateWaypoint);
  }));
  $("#inspect-edit-stop")?.addEventListener("click", event => openMapEdit(event.currentTarget.closest(".edit-stop") ? "time" : "general"));
  $("#inspect-edit-day")?.addEventListener("click", () => openMapEdit("day"));
  $("#edit-stop-quick")?.addEventListener("click", openMapEdit);
  const destinationTabs = $$("[data-destination-tab]");
  const selectDestinationTab = key => {
    state.destinationDetails.tab = key;
    destinationTabs.forEach(tab => {
      const selected = tab.dataset.destinationTab === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $(`#destination-panel-${tab.dataset.destinationTab}`).hidden = !selected;
    });
    $("#destination-content").scrollTop = 0;
  };
  destinationTabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectDestinationTab(tab.dataset.destinationTab));
    tab.addEventListener("keydown", event => {
      const next = event.key === "Home" ? 0 : event.key === "End" ? destinationTabs.length - 1
        : event.key === "ArrowRight" ? (index + 1) % destinationTabs.length
        : event.key === "ArrowLeft" ? (index + destinationTabs.length - 1) % destinationTabs.length : null;
      if (next === null) return;
      event.preventDefault();
      selectDestinationTab(destinationTabs[next].dataset.destinationTab);
      destinationTabs[next].focus();
    });
  });
  $("#expand-destination-details")?.addEventListener("click", event => {
    state.destinationDetails.expanded = !state.destinationDetails.expanded;
    $(".destination-details").classList.toggle("is-expanded", state.destinationDetails.expanded);
    event.currentTarget.setAttribute("aria-expanded", String(state.destinationDetails.expanded));
    event.currentTarget.textContent = state.destinationDetails.expanded ? "Compact view" : "Expand details";
  });
  $("#collapse-destination-details")?.addEventListener("click", event => {
    // The choice carries over to the next selected stop, so the map stays clear.
    state.destinationCollapsed = event.currentTarget.getAttribute("aria-expanded") === "true";
    $(".destination-details").classList.toggle("is-collapsed", state.destinationCollapsed);
    event.currentTarget.setAttribute("aria-expanded", String(!state.destinationCollapsed));
    event.currentTarget.textContent = state.destinationCollapsed ? "Show" : "Hide";
  });
  $("#prepare-replacement-candidates")?.addEventListener("click", prepareReplacementDiscovery);
  $("#find-route-candidates")?.addEventListener("click", fetchPoiCandidates);
  $("#explore-interest-regions")?.addEventListener("click", fetchInterestRegions);
  $("#refresh-interest-regions")?.addEventListener("click", fetchInterestRegions);
  $("#refresh-interest-place-data")?.addEventListener("click", () => fetchInterestRegions({refreshPlaces: true}));
  $("#retry-interest-regions")?.addEventListener("click", fetchInterestRegions);
  $("#interest-search-area")?.addEventListener("change", event => {
    state.interestRegions.searchArea = event.currentTarget.value;
    void fetchInterestRegions();
  });
  $("#interest-radius")?.addEventListener("change", event => {
    state.interestRegions.radiusKm = Number(event.currentTarget.value);
    void fetchInterestRegions();
  });
  $("#browse-interest-places")?.addEventListener("click", () => {
    $("#interest-place-search")?.scrollIntoView({block: "center"});
    $("#interest-place-search")?.focus({preventScroll: true});
  });
  $("#show-whole-interest-region")?.addEventListener("click", () => selectInterestPlace(null));
  $("#interest-place-search")?.addEventListener("input", event => {
    state.interestRegions.placeSearch = event.currentTarget.value;
    $("#interest-place-results").innerHTML = interestPlaceListHtml(currentInterestResponse());
  });
  $("#interest-place-scope")?.addEventListener("change", event => {
    state.interestRegions.placeScope = event.currentTarget.value;
    $("#interest-place-results").innerHTML = interestPlaceListHtml(currentInterestResponse());
  });
  $(".interest-region-panel")?.addEventListener("click", event => {
    const button = event.target.closest("[data-interest-place]");
    if (!button) return;
    selectInterestPlace(button.dataset.interestPlace);
  });
  $("#close-interest-regions")?.addEventListener("click", () => { resetInterestRegions({hide: true}); renderMap(); });
  $("#interest-preference")?.addEventListener("change", event => {
    state.interestRegions.naturePreference = Number(event.currentTarget.value);
    void fetchInterestRegions();
  });
  $("#interest-mass-level")?.addEventListener("change", event => {
    state.interestRegions.massLevel = Number(event.currentTarget.value);
    saveInterestPreferences();
    renderMap();
  });
  $("#interest-place-selector")?.addEventListener("change", event => {
    selectInterestPlace(event.currentTarget.value || null);
  });
  $("#quick-interest-place")?.addEventListener("change", event => selectInterestPlace(event.currentTarget.value || null));
  $("#ask-nearby-pick")?.addEventListener("click", event => {
    copilot.open(event.currentTarget);
    const search = currentInterestResponse()?.search_context;
    if (!search) return;
    const center = search.area_mode === "itinerary_pin" ? " of the original itinerary pin" : "";
    void copilot.startMessage(`Recommend a nearby place for me on Day ${state.session.selected_day} within ${search.radius_km} km${center}.`);
  });
  for (const id of ["#explore-interest-place", "#check-nearby-stop"]) $(id)?.addEventListener("click", () => {
    const point = currentInterestResponse()?.poi_predictions.find(row => row.place_id === state.interestRegions.selectedId);
    if (!point || currentInterestResponse().plan_scope === "evaluated_preview") return;
    reviewInterestPlace(point);
  });
  $("#relocate-custom-waypoint")?.addEventListener("click", () => {
    beginCustomWaypointRelocation(state.mapInteraction.selectedWaypointId);
  });
  $("#remove-custom-waypoint")?.addEventListener("click", () => {
    if (state.undoPending) return;
    const undoMove = state.session.draft.at(-1)?.type === "relocate_custom_waypoint";
    const confirmed = undoMove
      ? window.confirm("Undo the last move and keep this point at its previous position?")
      : window.confirm("Remove this latest staged waypoint? The accepted itinerary will remain unchanged.");
    if (confirmed) void undoDraft();
  });
  $("#inspect-route-edit")?.addEventListener("click", openMapEdit);
  if (state.mapInteraction.selectionKind === "exploratory") bindPinEditor(previousForm);
  $("#close-poi-candidates")?.addEventListener("click", closePoiDiscovery);
  $("#poi-candidate-filter")?.addEventListener("submit", refreshPoiCandidateFilters);
  $("#poi-layer-toggle")?.addEventListener("change", (event) => {
    state.poiDiscovery.showLayer = event.currentTarget.checked;
    renderMap();
  });
  $$('[data-poi-candidate]').forEach((button) => button.addEventListener("click", () => {
    void selectPoiCandidate(button.dataset.poiCandidate);
  }));
  $("#use-candidate-replacement")?.addEventListener("click", useSelectedCandidateReplacement);
  $("#inline-undo").addEventListener("click", undoDraft);
  $("#inline-preview").addEventListener("click", previewDraft);
  $("#inline-accept")?.addEventListener("click", () => submitAcceptance("accept_repair"));
  $("#retry-preview-map")?.addEventListener("click", (event) => {
    if (state.mapRecoveryPending) return;
    const runtimeRetry = $("#retry-map-runtime");
    if (runtimeRetry) {
      event.currentTarget.disabled = true;
      runtimeRetry.click();
    } else renderMap();
  });
  $("#explore-preview-interest")?.addEventListener("click", () => {
    state.interestRegions.enabled = true;
    navigate("/app/map");
  });

  if (proposalEligible && !selectedAlternative) {
    disposeGeographicMap();
    updateGeographicMapStatus({ state: "failed", code: "evaluated_preview_geography_unavailable" });
    return;
  }
  const container = $("#geographic-map");
  let mapAcknowledgementTimer = null;
  container.cancelMapAcknowledgement?.();
  container.cancelMapAcknowledgement = () => clearTimeout(mapAcknowledgementTimer);
  const reportStatus = (status) => {
    if (!container.isConnected) return;
    if (status.state !== "loading") {
      clearTimeout(mapAcknowledgementTimer);
      mapAcknowledgementTimer = null;
    } else if (proposalEligible && mapAcknowledgementTimer === null) {
      mapAcknowledgementTimer = setTimeout(() => {
        reportStatus({ state: "failed", code: "map_acknowledgement_timeout" });
      }, 8000);
    }
    updateGeographicMapStatus(status, displayed);
  };
  renderGeographicMap({
    container,
    geography,
    mapConfig: state.mapConfig,
    selectedStopId: state.session.selected_stop_id,
    selectedAlternativeId: activeAlternativeId(),
    selectedDay: state.session.selected_day,
    selectedRouteLegId: state.session.selected_segment_id,
    interactionMode: state.mapInteraction.mode,
    exploratoryPin: state.mapInteraction.exploratoryPin,
    draftWaypoints: mapDraft.waypoints,
    draftRouteLegs: mapDraft.routeLegs,
    selectedWaypointId: state.mapInteraction.selectedWaypointId,
    poiCandidates: state.poiDiscovery.response?.candidates || [],
    selectedCandidateId: state.poiDiscovery.selectedCandidateId,
    showPoiCandidates: state.poiDiscovery.showLayer,
    interestRegions: interestLayerVisible() ? currentInterestResponse() : null,
    interestViewContext: state.interestRegions.enabled ? {
      stop_id: state.interestRegions.focusStopId,
      radius_km: state.interestRegions.radiusKm,
      area_mode: state.interestRegions.searchArea,
    } : null,
    interestMassLevel: state.interestRegions.massLevel,
    selectedInterestId: state.interestRegions.selectedId,
    onSelectInterest: selectInterestPlace,
    onSelectStop: async selection => {
      const editing = state.mapInteraction.mode === "edit";
      const selected = await selectMapStop({ ...selection, mapTap: true });
      if (editing && selected && !pendingSelection && state.mapInteraction.mode === "edit"
          && state.session?.selected_stop_id === selection.stop_id && state.route === "/app/map"
          && window.matchMedia("(max-width: 820px)").matches) {
        $("#repair-panel .edit-stop")?.scrollIntoView({block: "center"});
      }
    },
    onSelectRouteLeg: selectRouteLeg,
    onSelectCandidate: (candidate) => selectPoiCandidate(candidate.candidate_id),
    onSelectCustomWaypoint: (waypoint) => selectCustomWaypoint(waypoint.waypoint_id),
    onCustomWaypointDrag: beginCustomWaypointDragPreview,
    onEmptyMapClick: createExploratoryPin,
    onStatus: reportStatus,
  });
}

function bindPinEditor(previousForm) {
  for (const select of $$("#exploratory-meaning, #pin-placement")) select.addEventListener("change", () => {
    const pin = state.mapInteraction.exploratoryPin;
    const fields = Object.fromEntries(Array.from($("#confirm-map-waypoint-form")?.elements || [])
      .filter(field => field.id.startsWith("waypoint-")).map(field => [field.id, field.value]));
    state.mapInteraction.exploratoryPin = {
      ...pin,
      fields: { ...pin.fields, ...fields },
      optionsOpen: Boolean($(".pin-options")?.open),
      flexible: false,
      intent: $("#exploratory-meaning").value,
      replaceId: $("#exploratory-meaning").value === "possible_stop" ? $("#pin-placement")?.value : null,
    };
    state.mapInteraction.snapPreview = null;
    state.mapInteraction.snapState = "idle";
    void requestExploratorySnapPreview(false);
  });
  $("#check-road-access")?.addEventListener("click", () => requestExploratorySnapPreview(false));
  $("#cancel-exploratory")?.addEventListener("click", cancelExploratoryPin);
  const currentForm = $("#confirm-map-waypoint-form");
  if (previousForm?.dataset?.preview && previousForm.dataset.preview === currentForm?.dataset?.preview) {
    const options = currentForm.querySelector(".pin-options");
    if (options) options.open = previousForm.querySelector(".pin-options")?.open || false;
    const mode = previousForm.querySelector("#waypoint-duration-mode")?.value;
    if (mode) $("#waypoint-duration-fields").innerHTML = durationInputRows(mode);
    for (const field of previousForm.querySelectorAll("input[id], select[id]")) {
      const next = currentForm.querySelector("#" + field.id);
      if (next && field.type !== "checkbox") next.value = field.value;
      if (next && field.type === "checkbox") next.checked = field.checked;
    }
  } else if (currentForm && state.mapInteraction.exploratoryPin?.fields) {
    const fields = state.mapInteraction.exploratoryPin.fields;
    const mode = fields["waypoint-duration-mode"];
    if (mode && $("#waypoint-duration-fields")) $("#waypoint-duration-fields").innerHTML = durationInputRows(mode);
    for (const field of currentForm.querySelectorAll("input[id], select[id]")) {
      if (fields[field.id] != null && field.type !== "checkbox") field.value = fields[field.id];
    }
  }
  if (!currentForm) return;
  const pin = state.mapInteraction.exploratoryPin;
  const submit = $("[data-confirm-pin]");
  const choice = $(".pin-scope");
  const tripHint = $("[data-trip-hint]");
  const initialMinutes = $("#waypoint-duration-preferred");
  if (initialMinutes && !previousForm && !pin.fields?.["waypoint-duration-preferred"]) initialMinutes.value = "60";
  const updateScope = () => {
    if (!tripHint) return;
    const rule = $("#waypoint-duration-mode");
    const exact = rule.value === "exact";
    if (choice) {
      choice.querySelector('[value="trip"]').disabled = !exact;
      if (!exact) choice.querySelector('[value="day"]').checked = true;
    }
    pin.flexible = !choice || choice.querySelector('[value="trip"]').checked;
    rule.disabled = pin.flexible;
    rule.closest("label").hidden = pin.flexible;
    $("[data-day-options]").hidden = pin.flexible;
    $("[data-day-hint]").hidden = pin.flexible;
    tripHint.hidden = !pin.flexible;
    const hotels = currentForm.querySelector(".hotel-choice");
    if (hotels) hotels.hidden = !pin.flexible;
    const autoPreview = !pin.flexible && !state.session.draft.length
      && mapEditCapability("add_custom_waypoint")?.preview_executable === true;
    submit.dataset.previewDay = String(autoPreview);
    submit.id = pin.flexible ? "plan-map-visit" : "add-day-visit";
    submit.textContent = pin.flexible ? "Preview full trip"
      : autoPreview ? `Preview Day ${state.session.selected_day}` : "Add to draft";
  };
  choice?.addEventListener("change", updateScope);
  updateScope();
  const updateDuration = () => {
    const input = $("#waypoint-duration-preferred");
    const presets = $(".duration-presets");
    if (!presets) return;
    presets.hidden = !input || input.disabled;
    for (const button of presets.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(input?.value === button.dataset.visitMinutes));
    }
  };
  $("#waypoint-duration-mode")?.addEventListener("change", (event) => {
    const value = $("#waypoint-duration-preferred")?.value;
    $("#waypoint-duration-fields").innerHTML = durationInputRows(event.currentTarget.value);
    if (value) $("#waypoint-duration-preferred").value = value;
    updateScope();
    updateDuration();
  });
  $("#waypoint-duration-fields")?.addEventListener("input", updateDuration);
  $$(".duration-presets button").forEach(button => button.addEventListener("click", () => {
    $("#waypoint-duration-preferred").value = button.dataset.visitMinutes;
    updateDuration();
  }));
  updateDuration();
  currentForm.addEventListener("submit", event => {
    if (!pin.flexible || !tripHint) return confirmMapWaypoint(event);
    event.preventDefault();
    if (submit.disabled || state.planningVisit) return;
    void planMapVisit(submit);
  });
}

// The pin has not moved. A road response or a change of purpose only needs
// the form to refresh, so keep the live map and its camera in place.
function refreshPinEditor() {
  const card = $("#repair-panel .map-context-card.exploratory");
  if (!card || state.mapInteraction.selectionKind !== "exploratory") return;
  const focused = document.activeElement?.id;
  card.outerHTML = mapInspectorHtml(activeGeography(), activeRenderPlan());
  bindPinEditor(null);
  if (["exploratory-meaning", "pin-placement", "check-road-access", "map-context-title"].includes(focused)) {
    ($("#waypoint-name") || $("#exploratory-meaning") || $("#cancel-exploratory"))?.focus({preventScroll: true});
  }
}

function mapAttribution(geography) {
  const attribution = geography?.attribution || {};
  const label = attribution.label || state.mapConfig?.attribution;
  const url = attribution.url || state.mapConfig?.attribution_url;
  if (!label) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("invalid_attribution_url");
    return `<div class="map-attribution"><a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a></div>`;
  } catch {
    return `<div class="map-attribution">${escapeHtml(label)}</div>`;
  }
}

function updateGeographicMapStatus(status, expectedPlan = activeRenderPlan()) {
  const renderedPlan = activeRenderPlan();
  if (expectedPlan?.plan_id !== renderedPlan?.plan_id
      || expectedPlan?.content_hash !== renderedPlan?.content_hash) return;
  const element = $("#map-render-status");
  if (!element) return;
  const previousPreview = copilotPreviewState();
  const notifyPreviewChanged = () => {
    const preview = copilotPreviewState();
    // Camera and size checks must not replace a reader's unchanged transcript.
    if (["status", "planId", "mapPlanId", "message"].some(field => preview[field] !== previousPreview[field])) {
      copilot.previewStateChanged();
    }
  };
  element.dataset.mapStatusCode = status.code || "unknown";
  element.classList.remove("is-warning", "is-error", "is-info");
  const stage = element.closest(".map-stage");
  const proposalPlan = activeProposalPlan();
  const previewRunning = state.previewRuntime.status === "PREVIEW_RUNNING";
  const recovery = stage?.querySelector?.("#preview-map-recovery");
  if (recovery) recovery.hidden = true;
  const showTextReview = () => {
    if (previewRunning) return;
    const textRoute = stage?.querySelector?.(".textual-map-alternative");
    if (textRoute && !textRoute.open) {
      if (textRoute.dataset) textRoute.dataset.fallback = "true";
      textRoute.open = true;
    }
    if (proposalPlan && recovery) recovery.hidden = false;
  };
  if (stage) {
    if (renderedPlan) {
      stage.dataset.activePlanId = renderedPlan.plan_id;
      stage.dataset.activePlanContentHash = renderedPlan.content_hash;
    } else {
      delete stage.dataset.activePlanId;
      delete stage.dataset.activePlanContentHash;
    }
  }
  if (["ready", "ready_with_gaps"].includes(status.state)) {
    const expectedMarkerIds = (renderedPlan?.stops?.features || [])
      .map((feature) => feature.properties?.stop_id)
      .filter(Boolean)
      .sort();
    const acknowledgedMarkerIds = Array.isArray(status.activeMarkerIds)
      ? [...status.activeMarkerIds].sort() : [];
    const identityExact = Boolean(
      renderedPlan
      && status.activePlanId === renderedPlan.plan_id
      && status.activePlanContentHash === renderedPlan.content_hash
      && typeof status.activeGeometryHash === "string"
      && /^[0-9a-f]{64}$/.test(status.activeGeometryHash)
      && JSON.stringify(acknowledgedMarkerIds) === JSON.stringify(expectedMarkerIds),
    );
    if (!identityExact) {
      state.acknowledgedPreviewPlanId = null;
      if (!previewRunning) state.previewRuntime.status = "MAP_IDENTITY_FAILED";
      if (stage) {
        stage.dataset.previewState = state.previewRuntime.status;
        delete stage.dataset.renderedMapPlanId;
        delete stage.dataset.renderedGeometryHash;
        delete stage.dataset.renderedMarkerIds;
      }
      element.hidden = false;
      element.classList.add("is-error");
      element.textContent = proposalPlan && !previewRunning
        ? "The map could not verify this preview. Review the evaluated text route and scores. Accept requires a verified map."
        : "The map rendered, but its plan identity could not be verified. The accepted itinerary remains authoritative.";
      showTextReview();
      notifyPreviewChanged();
      updateAcceptanceControl();
      return;
    }
    if (stage) {
      stage.dataset.renderedMapPlanId = status.activePlanId;
      stage.dataset.renderedGeometryHash = status.activeGeometryHash;
      stage.dataset.renderedMarkerIds = JSON.stringify(acknowledgedMarkerIds);
      if (proposalPlan && !previewRunning) state.previewRuntime.status = "PREVIEW_RENDERED";
      else if (!["PREVIEW_RUNNING", "PREVIEW_FAILED", "PREVIEW_INELIGIBLE", "PREVIEW_BLOCKED", "PREVIEW_NOT_EVALUATED"].includes(
        state.previewRuntime.status,
      )) state.previewRuntime.status = "PARENT_RENDERED";
      stage.dataset.previewState = state.previewRuntime.status;
      stage.dataset.previewRequestEpoch = String(state.previewRuntime.epoch);
      stage.dataset.previewRequestId = state.previewRuntime.requestId || "";
    }
    if (proposalPlan && !previewRunning && state.acknowledgedPreviewPlanId !== renderedPlan.plan_id) {
      state.acknowledgedPreviewPlanId = renderedPlan.plan_id;
      // The visible draft bar already says this. Announce it without covering Trip checks.
      const visible = stage?.querySelector?.("[data-preview-claim]") || stage?.querySelector?.(".edit-alert");
      toast("Preview ready. Review the route before saving.", false, Boolean(visible));
    }
    notifyPreviewChanged();
    updateAcceptanceControl();
    const fallback = stage?.querySelector?.(".textual-map-alternative");
    if (fallback?.dataset?.fallback && !fallback.contains(document.activeElement)) {
      fallback.open = false;
      delete fallback.dataset.fallback;
    }
    const notices = [];
    if (status.gapCount) notices.push(`${status.gapCount} required route connection${status.gapCount === 1 ? " is" : "s are"} shown as an explicit unvalidated gap.`);
    if (!notices.length && status.basemapOverviewOnly) {
      // Coverage is a caveat, not a problem: keep it as a small note so the
      // route stays visible. Roads and stop positions are still verified.
      element.hidden = false;
      element.classList.add("is-info");
      element.textContent = "Overview map: street detail is limited here. Roads and stops are verified.";
    } else if (!notices.length) {
      element.textContent = "Map ready with loaded local tiles and road-validated route layers.";
      element.hidden = true;
    } else {
      if (status.basemapOverviewOnly) notices.push("Street detail is limited outside the local map area.");
      element.hidden = false;
      element.classList.add("is-warning");
      element.textContent = notices.join(" ");
    }
    return;
  }
  state.acknowledgedPreviewPlanId = null;
  if (proposalPlan && !previewRunning) {
    state.previewRuntime.status = status.state === "loading" ? "PREVIEW_DATA_READY" : "MAP_RENDER_FAILED";
  }
  if (stage) {
    stage.dataset.previewState = state.previewRuntime.status;
    delete stage.dataset.renderedMapPlanId;
    delete stage.dataset.renderedGeometryHash;
    delete stage.dataset.renderedMarkerIds;
  }
  element.hidden = false;
  element.classList.add(status.state === "loading" ? "is-warning" : "is-error");
  if (status.state === "loading") {
    // A live canvas stays usable while its size or overlays are rechecked.
    // The acceptance gate above still waits for this exact render.
    element.hidden = Boolean($(".geographic-map canvas")?.isConnected);
    element.textContent = proposalPlan && !previewRunning
      ? "Evaluation complete. Review the text route and scores while the map loads."
      : "Loading the current itinerary map…";
  } else {
    const dailyDrive = stage?.querySelector?.(".day-journey");
    element.textContent = proposalPlan && !previewRunning
      ? "Map unavailable. Review the evaluated text route and scores. Accept requires a verified map."
      : dailyDrive ? "Showing the saved route while the map is offline."
      : "Map unavailable. Follow the route below or retry the map.";
    showTextReview();
  }
  notifyPreviewChanged();
  updateAcceptanceControl();
}

function timeWindowLabel(value) {
  if (!value) return "Unavailable";
  const parts = [];
  if (value.earliest_arrival) parts.push(`earliest service admission ${value.earliest_arrival}`);
  if (value.latest_departure) parts.push(`latest departure after visit ${value.latest_departure}`);
  return parts.join(" · ") || "Unavailable";
}

function scheduleClockLabel(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "Unavailable";
  const wholeSeconds = Math.round(value * 60);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}${seconds ? `:${String(seconds).padStart(2, "0")}` : ""}`;
}

function evaluatedEditEvidenceHtml(proposal) {
  if (proposal?.schema_version !== "draft-preview-v1"
      || !["eligible", "ineligible"].includes(proposal.state)) return "";
  const operations = proposal.compiled_request?.operations || [];
  const operationRows = operations.map((operation) => {
    const pin = MAP_DRAFT_OPERATION_TYPES.has(operation.type) ? operation.parameters : null;
    const target = pin?.name || stopNameForId(operation.target, acceptedPlan(activeGeography()));
    const removed = pin?.insertion?.route_leg_id?.startsWith("swap_visit__")
      ? stopNameForId(pin.insertion.route_leg_id.slice("swap_visit__".length), acceptedPlan(activeGeography())) : "";
    const request = pin
      ? `Day ${pin.day} · ${pin.duration ? formatDurationConstraint(pin.duration) : "Drive through"}${removed ? ` · replaces ${removed}` : ""}`
      : ["set_stop_day", "move_day"].includes(operation.type)
      ? `Move to Day ${operation.parameters.day}`
      : operation.type === "set_stop_order"
      ? `Day ${operation.parameters.day} · position ${operation.parameters.sequence_index + 1}`
      : operation.type === "set_stop_duration"
        ? formatDurationConstraint(operation.parameters.duration)
        : operation.type === "set_stop_time_window"
          ? timeWindowLabel(operation.parameters)
          : operation.type === "set_stop_role"
            ? `${humanLabel(operation.parameters.role)} · trip-specific user-declared use`
            : operationDisplayName(operation.type);
    return `<li><strong>${escapeHtml(operationDisplayName(operation.type))}</strong><span>${escapeHtml(target)} · ${escapeHtml(request)}</span></li>`;
  }).join("");
  const route = proposal.route_validation || {};
  const repair = proposal.repair;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const roleEvidence = diff?.schema_version === "plan-diff-v4";
  const schedule = proposal.schedule_impact || proposal.role_impact;
  const scheduleAccounting = roleEvidence ? schedule?.child_schedule : schedule?.child;
  const timeWindowEvidence = diff?.schema_version === "plan-diff-v3";
  const datedSchedule = proposal.runtime_execution?.official_visit_schedule;
  const scheduleStatus = datedSchedule
    ? `${humanLabel(datedSchedule.status)} · see the arrival and opening-hours check in Evidence`
    : schedule
    ? `${humanLabel(scheduleAccounting.status)} · evaluator-owned modeled accounting`
    : proposal.evidence?.hard_feasibility_status === "PASSED"
      ? "Hard feasibility passed; stop-by-stop schedule accounting is Unavailable in this response."
      : "Unavailable";
  const durationChanges = diff?.duration_changes || [];
  const dayRows = (diff?.day_moves || []).map(change => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>Day ${escapeHtml(change.from_day)} → Day ${escapeHtml(change.to_day)} · ${escapeHtml(formatMetric(change.cost))} edit points</span></li>`).join("");
  const durationRows = durationChanges.map((change) => {
    const explicitFrom = change.from_minutes == null
      ? "Explicit parent duration Unavailable"
      : `${formatMetric(change.from_minutes)} min explicit parent duration`;
    const accountingFrom = change.accounting_from_minutes == null
      ? "accounting baseline Unavailable"
      : `${formatMetric(change.accounting_from_minutes)} min accounting baseline (${humanLabel(change.accounting_from_source)})`;
    return `<li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong><span>${escapeHtml(explicitFrom)} · ${escapeHtml(accountingFrom)} · requested ${escapeHtml(formatDurationConstraint(change.to_constraint))} → ${escapeHtml(formatMetric(change.to_minutes))} min solver-selected visit · ${escapeHtml(formatMetric(change.delta_minutes))} min modeled change</span></li>`;
  }).join("");
  const timeWindowChanges = diff?.time_window_changes || [];
  const timeWindowRows = timeWindowChanges.map((change) => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>${escapeHtml(timeWindowLabel(change.from_constraint))} → ${escapeHtml(timeWindowLabel(change.to_constraint))} · trip-specific user constraint</span></li>`).join("");
  const roleChanges = diff?.role_changes || [];
  const roleRows = roleChanges.map((change) => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>${escapeHtml(unavailable(change.from_role, humanLabel))} → ${escapeHtml(humanLabel(change.to_role))} · ${escapeHtml(humanLabel(change.to_source))}</span></li>`).join("");
  const targetStopIds = new Set(schedule?.target_stop_ids || []);
  const traceRows = timeWindowEvidence ? (schedule?.child?.stop_traces || [])
    .filter((trace) => targetStopIds.has(trace.stop_id))
    .map((trace) => {
      const visitSource = trace.visit_duration_source === "configured_evaluator_default"
        ? "configured evaluator fallback; not source-observed"
        : humanLabel(trace.visit_duration_source);
      const arrivalEvidence = trace.incoming_origin_id === null
        ? "Starts at this stop"
        : `Incoming road leg from ${escapeHtml(trace.incoming_origin_id)} · ${escapeHtml(formatMetric(trace.incoming_travel_minutes))} min · route query <code>${escapeHtml(trace.incoming_route_query_hash)}</code>`;
      return `<li><strong>${escapeHtml(stopNameForId(trace.stop_id, acceptedPlan(activeGeography())))}</strong><span>
        ${arrivalEvidence} · raw road arrival ${escapeHtml(scheduleClockLabel(trace.road_arrival_minute))} · opening-hours evidence ${escapeHtml(humanLabel(trace.opening_window_source))} · opening-hours wait ${escapeHtml(formatMetric(trace.opening_wait_minutes))} min · required-window wait ${escapeHtml(formatMetric(trace.required_window_wait_minutes))} min · service starts ${escapeHtml(scheduleClockLabel(trace.service_start_minute))} · visit ${escapeHtml(formatMetric(trace.visit_minutes))} min (${escapeHtml(visitSource)}) · departs ${escapeHtml(scheduleClockLabel(trace.departure_minute))} · latest-departure status ${escapeHtml(humanLabel(trace.latest_departure_status))} · overrun ${escapeHtml(formatMetric(trace.latest_departure_overrun_minutes))} min</span></li>`;
    }).join("") : "";
  const modeledSchedule = schedule ? schedule.affected_days.map((day) => {
    const metrics = scheduleAccounting.metrics;
    return `<li><strong>Day ${escapeHtml(day)}</strong><span>Road travel ${escapeHtml(formatMetric(metrics[`day_${day}_travel_minutes`]))} min · visit ${escapeHtml(formatMetric(metrics[`day_${day}_visit_minutes`]))} min · modeled wait ${escapeHtml(formatMetric(metrics[`day_${day}_waiting_minutes`]))} min${metrics[`day_${day}_break_minutes`] ? ` · driving breaks ${escapeHtml(formatMetric(metrics[`day_${day}_break_minutes`]))} min` : ""} · modeled total ${escapeHtml(formatMetric(metrics[`day_${day}_total_minutes`]))} min · limit ${escapeHtml(formatMetric(metrics[`day_${day}_limit_minutes`]))} min · slack ${escapeHtml(formatMetric(metrics[`day_${day}_slack_minutes`]))} min · overrun ${escapeHtml(formatMetric(metrics[`day_${day}_overrun_minutes`]))} min</span></li>`;
  }).join("") : "";
  const scheduleDisclosure = schedule ? `<p><strong>Modeled components:</strong> ${timeWindowEvidence ? "road travel, visit duration, opening wait when window evidence exists, required-window wait, required latest departure, and day limit" : "road travel, visit duration, opening wait when window evidence exists, and day limit"}.</p>
    <p><strong>Unavailable components:</strong> parking/drop-off, walking transfer, queue wait, and service buffer.</p>
    ${timeWindowEvidence ? `<p><strong>Window semantics:</strong> Each day starts at the configured ${escapeHtml(scheduleClockLabel(schedule.configured_day_start_minute))} accounting anchor. Raw road arrival is reconstructed from the exact validated incoming route leg and prior departure; it may be earlier than the trip-specific bound. Service waits until earliest arrival. Latest departure is checked after the visit. These constraints are separate from place opening hours.</p>` : ""}
    <p><strong>Opening-window evidence:</strong> ${scheduleAccounting.missing_opening_window_stop_ids.length ? `${escapeHtml(scheduleAccounting.missing_opening_window_stop_ids.length)} stops unavailable; modeled accounting is incomplete evidence.` : "Available for all modeled stops."}</p>
    ${roleEvidence ? '<p><strong>Role semantics:</strong> This is a trip-specific user-declared use. Place identity and categories are unchanged; semantic fit and recommendation are Unavailable. Supported visit roles have no route or schedule effect.</p>' : ""}` : "";
  const outcome = proposal.state === "eligible"
    ? '<span class="status-pill success">Evaluated eligible</span>'
    : proposal.edit_review ? '<span class="status-pill warning">Trip check failed · existing weather alert</span>'
    : `<span class="status-pill warning">Evaluated ineligible</span><p>Blocking reason: ${escapeHtml(humanLabel(proposal.reason || "Unavailable"))}</p>`;
  return `<details class="evaluated-edit-evidence">
    <summary>Evaluated edit evidence (advanced)</summary>
    <p>The parent plan is unchanged. These checks describe the proposed route.</p>
    <div class="evaluated-edit-evidence-grid">
      <section><h4>Requested draft</h4><ol>${operationRows || "<li>Unavailable</li>"}</ol><p>Draft hash <code>${escapeHtml(proposal.draft_content_hash)}</code></p></section>
      <section><h4>Child and diff</h4><dl>
        <dt>Parent</dt><dd>${escapeHtml(proposal.parent_plan_id)}</dd>
        <dt>In-memory child</dt><dd>${escapeHtml(unavailable(proposal.child_plan_id))}</dd>
        <dt>Diff</dt><dd>${escapeHtml(unavailable(proposal.diff_id))}</dd>
        <dt>Affected days</dt><dd>${escapeHtml(unavailable(repair?.changed?.affected_day_count))}</dd>
        <dt>Road changes</dt><dd>${escapeHtml(unavailable(repair?.changed?.road_change_count))}</dd>
        <dt>Weighted edit cost</dt><dd>${escapeHtml(formatMetric(repair?.tradeoffs?.weighted_edit_cost))}</dd>
      </dl></section>
      <section><h4>Schedule and route</h4><dl>
        <dt>Schedule detail</dt><dd>${escapeHtml(scheduleStatus)}</dd>
        <dt>Road-validated legs</dt><dd>${route.road_validated_leg_count == null || route.required_leg_count == null ? "Unavailable" : `${escapeHtml(route.road_validated_leg_count)}/${escapeHtml(route.required_leg_count)}`}</dd>
        <dt>Fallback legs</dt><dd>${escapeHtml(unavailable(route.fallback_leg_count))}</dd>
        <dt>Route matrix</dt><dd>${escapeHtml(unavailable(proposal.route_validation_identity?.matrix_id))}</dd>
      </dl>${scheduleDisclosure}${modeledSchedule ? `<ol>${modeledSchedule}</ol>` : ""}</section>
      ${dayRows ? `<section><h4>Evaluated day changes</h4><ol>${dayRows}</ol><p>The proposed day assignments and route legs were independently evaluated. This preview has not been accepted.</p></section>` : ""}
      ${durationRows ? `<section><h4>Typed duration diff</h4><ol>${durationRows}</ol><p>Duration changes are ${escapeHtml(diff.schema_version)} evidence; they are not time shifts or road changes.</p></section>` : ""}
      ${timeWindowRows ? `<section><h4>Typed time-window diff</h4><ol>${timeWindowRows}</ol><p>Time-window changes are ${escapeHtml(diff.schema_version)} trip constraints. They are not place opening hours, latest-start bounds, or time shifts.</p></section>` : ""}
      ${roleRows ? `<section><h4>Typed itinerary-role diff</h4><ol>${roleRows}</ol><p>Role changes are ${escapeHtml(diff.schema_version)} trip-use evidence. They do not change PlaceEntity identity or place categories. Visit roles preserve road geometry; origin and destination change the global trip endpoints and require a complete route evaluation.</p></section>` : ""}
      ${traceRows ? `<section><h4>Required-window schedule trace</h4><ol>${traceRows}</ol></section>` : ""}
      ${proposal.execution_mode === "trip_replan_independent_evaluation" ? tripPlanningEvidenceHtml(proposal) : ""}
      <section><h4>Independent certificate</h4>${outcome}<dl>
        <dt>Certificate</dt><dd>${escapeHtml(unavailable(proposal.certificate_id))}</dd>
        <dt>Evaluation</dt><dd>${escapeHtml(unavailable(proposal.evaluation_status))}</dd>
        <dt>Artifact grounding</dt><dd>${escapeHtml(unavailable(proposal.evidence?.artifact_grounding_status))}</dd>
      </dl></section>
    </div>
    <p class="truth-note">${proposal.edit_review ? escapeHtml(proposal.message) : proposal.state === "ineligible"
      ? "This independently evaluated session preview is ineligible for acceptance."
      : "This is a route-validated, independently evaluated session preview. Accepting it requires explicit confirmation and a fresh server-side revalidation against the immutable parent, diff, route evidence, and certificate."}</p>
  </details>`;
}

function tripPlanningEvidenceHtml(proposal) {
  const value = proposal.runtime_execution;
  const solver = value?.solver || {};
  const sources = (value?.official_sources || []).map(row => `<li><a href="${escapeHtml(row.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(row.source_id)}</a><p>Retrieved ${escapeHtml(row.retrieved_at)} · ${escapeHtml(row.park_access || row.status)}</p><p>${escapeHtml(row.excerpt)}</p></li>`).join("");
  const notices = (value?.notices || []).map(text => `<li>${escapeHtml(text)}</li>`).join("");
  return `<section><h4>Trip planning result</h4><p>${solver.status === "OPTIMAL" ? "Optimal within this finite candidate model" : "Feasible plan; optimality not proven"} · ${escapeHtml(solver.objective)}.</p><p>${escapeHtml(solver.scope)}. Gap: ${escapeHtml(solver.optimality_gap == null ? "Unavailable" : solver.optimality_gap)}.</p><h4>Official travel sources</h4><ul>${sources}</ul><ul>${notices}</ul></section>`;
}

function datedRepairDetailsHtml(proposal, parent, showDays = false) {
  const execution = proposal?.runtime_execution;
  const bundle = execution?.planning_bundle;
  const diff = execution?.plan_diff;
  const schedule = execution?.official_visit_schedule;
  const child = proposal?.geography_plan;
  if (!schedule || !bundle?.official_visit_access || !parent || !child
      || !["eligible", "ineligible"].includes(proposal.state)
      || parent.plan_id !== proposal.parent_plan_id || parent.content_hash !== proposal.parent_plan_content_hash
      || child.plan_id !== proposal.child_plan_id || child.content_hash !== proposal.child_plan_content_hash
      || bundle.plan?.plan_id !== child.plan_id || bundle.plan.content_hash !== child.content_hash
      || diff?.parent_plan_id !== parent.plan_id || diff?.child_plan_id !== child.plan_id
      || schedule.plan_id !== child.plan_id || schedule.plan_content_hash !== child.content_hash) return "";

  const route = proposal.route_validation;
  const changes = bundle.days.flatMap(({ day }) => {
    const removed = diff.deleted_stops.filter(stop => stop.day === day).map(stop => stopNameForId(stop.stop_id, parent));
    const added = diff.added_stops.filter(stop => stop.day === day).map(stop => stopNameForId(stop.stop_id, child));
    return removed.length || added.length
      ? [`<li><strong>Day ${day}</strong> · ${escapeHtml(removed.length && added.length
        ? `${removed.join(", ")} → ${added.join(", ")}`
        : removed.length ? `Removed ${removed.join(", ")}` : `Added ${added.join(", ")}`)}</li>`] : [];
  });
  for (const stop of bundle.plan.selected_stops.filter(stop =>
    ["golden_gate_bridge", "kings_canyon_national_park"].includes(stop.poi_id) && stop.access_note)) {
    const trace = schedule.stop_traces.find(row => row.stop_id === stop.poi_id);
    if (!trace) continue;
    changes.push(`<li><strong>Day ${trace.day} · ${escapeHtml(stop.attraction_name)}</strong><br>${escapeHtml(stop.access_note)}
      ${safeExternalLink(bundle.official_visit_access[stop.poi_id]?.access_source_url, "Official access details")}
      ${trace.failure_codes.length ? `<br>${escapeHtml(trace.failure_codes.map(humanLabel).join(" · "))}` : ""}</li>`);
  }
  const before = planRouteMinutes(parent);
  const after = planRouteMinutes(child);
  const driving = before === null || after === null ? "Driving comparison unavailable"
    : `${formatMetric(before)} → ${formatMetric(after)} min${before === after ? "" : ` · ${formatMetric(Math.abs(after - before))} min ${after < before ? "less" : "more"}`}`;
  const rerouted = new Set(diff.road_changes.map(row => row.day)).size;
  const lodging = Object.values(bundle.plan.lodging_assignments || {}).length;
  const retained = execution.evaluation_certificate?.metrics?.preserved_stop_count;
  const parentStops = parent.stops?.features?.length;
  const accessNotes = new Map(bundle.plan.selected_stops.map(stop => [stop.poi_id, stop.access_note]));
  const days = showDays ? `<details><summary>See all ${bundle.days.length} days</summary><ol class="repair-day-list">
    ${bundle.days.map(({ day, stop_ids }) => {
      const original = parent.stops.features.filter(feature => feature.properties.day === day)
        .sort((a, b) => a.properties.stop_order - b.properties.stop_order)
        .map(feature => feature.properties.name).join(" → ");
      const proposed = stop_ids.map(id => stopNameForId(id, child)).join(" → ");
      const hotelId = bundle.plan.lodging_assignments?.[day];
      const hotel = bundle.place_sources?.find(place => place.entity_id === hotelId)?.name;
      const firstStop = stop_ids[0];
      return `<li><strong>Day ${day} · ${escapeHtml(bundle.official_visit_access[firstStop]?.date)}</strong>
        <p>${original === proposed ? escapeHtml(proposed) : `<strong>Current</strong> ${escapeHtml(original || "No visits")}<br><strong>Preview</strong> ${escapeHtml(proposed)}`}</p>
        ${stop_ids.filter(id => accessNotes.get(id)).map(id => `<p>${escapeHtml(accessNotes.get(id))}</p>`).join("")}
        ${hotelId ? `<p>Lodging assignment: ${escapeHtml(hotel || humanLabel(hotelId))}</p>` : ""}</li>`;
    }).join("")}</ol></details>` : "";
  return `<article class="dated-repair-details" data-repair-plan-id="${escapeHtml(child.plan_id)}">
    <h3>What the repair changes</h3>
    <p class="repair-decision-status">${proposal.state === "eligible" ? "Evaluated preview · awaiting your decision" : "Evaluated preview · acceptance blocked"}</p>
    <ul class="repair-change-summary">${changes.join("")}</ul>
    <dl class="repair-impact">
      <dt>Estimated driving</dt><dd>${escapeHtml(driving)}</dd>
      <dt>Original stops retained</dt><dd>${escapeHtml(Number.isInteger(retained) && parentStops ? `${retained} of ${parentStops}` : "Unavailable")}</dd>
      <dt>Day and lodging changes</dt><dd>${diff.day_moves.length} stops moved between days · ${diff.lodging_changes.length} of ${lodging} lodging assignments changed</dd>
      <dt>Road routing</dt><dd>${rerouted} of ${bundle.days.length} days rerouted · ${escapeHtml(route?.road_validated_leg_count ?? "?")}/${escapeHtml(route?.required_leg_count ?? "?")} legs verified</dd>
    </dl>
    ${bundle.enforced_avoid_big_sur === true ? `<p>Preview routes avoid the Big Sur corridor. ${safeExternalLink(bundle.official_sources.find(source => source.source_id === "highway_1")?.url, "Caltrans road conditions")}</p>` : ""}
    ${days}
    ${showDays ? `<details><summary>Route and booking notes</summary><ul>${bundle.notices.map(note => `<li>${escapeHtml(note)}</li>`).join("")}</ul></details>` : ""}
  </article>`;
}

function officialVisitScheduleHtml(proposal) {
  const value = proposal?.runtime_execution;
  const schedule = value?.official_visit_schedule;
  const bundle = value?.planning_bundle;
  if (!schedule || schedule.plan_id !== proposal.child_plan_id || !bundle?.official_visit_access) return "";
  const names = new Map(bundle.plan.selected_stops.map(stop => [stop.poi_id, stop.attraction_name || stop.name]));
  const statusLabels = {
    bridge_visit_parking_connection_required: "Visitor access missing",
    cedar_grove_winter_road_closure: "SR 180 winter closure",
    cedar_grove_reopening_unverified: "Reopening unconfirmed",
    griffith_observatory_closed_monday: "Closed Monday",
  };
  const rows = schedule.stop_traces.map(trace => {
    const access = bundle.official_visit_access[trace.stop_id];
    const status = trace.failure_codes.length
      ? trace.failure_codes.map(code => statusLabels[code] || humanLabel(code)).join(". ")
      : access.opens === null ? "Outdoor visit, hours not posted" : "Within modeled hours";
    const time = value => escapeHtml(scheduleClockLabel(Math.round(value)));
    return `<tr role="row"><td role="cell">Day ${trace.day}<br>${escapeHtml(access.date)}</td><th scope="row" role="rowheader">${escapeHtml(names.get(trace.stop_id) || humanLabel(trace.stop_id))}</th>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Road arrival</span>${time(trace.road_arrival_minute)}</td>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Visit time</span>${time(trace.service_start_minute)}–${time(trace.departure_minute)}</td>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Access check</span>${escapeHtml(status)}</td></tr>`;
  }).join("");
  const sources = Object.entries(bundle.official_visit_access).map(([id, access]) => `<li><strong>${escapeHtml(names.get(id) || humanLabel(id))}</strong> · ${escapeHtml(access.scope)} ${access.blocking_code ? escapeHtml(access.blocking_message) : ""} ${safeExternalLink(access.source_url, "Official source")} ${access.access_source_url ? safeExternalLink(access.access_source_url, "Access details") : ""}</li>`).join("");
  return `<article id="official-visit-schedule" class="evidence-card"><h3>Arrival and opening-hours check</h3>
    <p>Departure date ${escapeHtml(bundle.parameters.start_date)} · Daily start 09:00 · California local time</p>
    <p>${proposal.state === "ineligible" ? "This Point Lobos draft is blocked. Times for blocked stops are estimates only." : "This schedule fits the modeled access windows."} Hours reviewed on ${escapeHtml(Object.values(bundle.official_visit_access)[0].verified_on)}. Transfer allowances are estimates.</p>
    <div class="visit-schedule-scroll" role="region" aria-label="Visit times and access checks" tabindex="0"><table class="comparison-table" role="table"><thead role="rowgroup"><tr role="row"><th scope="col">Day</th><th scope="col">Visit</th><th scope="col">Road arrival</th><th scope="col">Visit time</th><th scope="col">Access check</th></tr></thead><tbody role="rowgroup">${rows}</tbody></table></div>
    <details><summary>Official hours and access sources</summary><ul>${sources}</ul></details></article>`;
}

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
  return !pendingSelection && !state.workspaceSyncPending && !state.workspaceConflict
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
  if (proposal?.edit_review) {
    const stops = proposal.edit_review.alerts.map(({day, stop_id}) =>
      `Day ${day} · ${stopNameForId(stop_id, proposal.geography_plan)}`);
    return `Weather alert remains on ${stops.join(", ")}. Saving these changes leaves that visit unchanged.`;
  }
  const start = proposal?.runtime_execution?.planning_bundle?.parameters?.departure_date;
  if (start) return "Departure " + start + ". See the forecast for your travel dates. Review route warnings in Trip checks.";
  const facts = proposal?.repair?.plan_assessment && proposal.geography_plan
    ? planPresentationEvidence(proposal.geography_plan) : null;
  const weather = facts?.assessment?.weather;
  const warnings = facts?.certificate?.evaluation_status === "PASSED_WITH_WARNINGS"
    || proposal?.evaluation_status === "PASSED_WITH_WARNINGS";
  if (weather && weather.known_stop_count < weather.stop_count) {
    return `Saved weather covers ${weather.known_stop_count} of ${weather.stop_count} stops. Check the remaining stops before travel.`;
  }
  if (facts?.assessmentUnavailable) return "The full assessment is unavailable. Review the route details before saving.";
  return warnings ? "Passed with warnings. Review the evaluation details before saving." : "";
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

async function submitAcceptance(decisionType, { targetDecisionId = null, undo = false } = {}) {
  // "undo" marks a keep_original or rollback that the user asked for as an undo
  // of their last accepted change; it only changes the wording of the dialog.
  if (pendingSelection && !(await pendingSelection)) { toast("Selection could not be updated. No acceptance was sent.", true); return false; }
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
function registeredWeatherChoice(parent) {
  if (state.workspaceSyncPending || state.workspaceConflict || state.session.draft.length
      || state.session.proposal || state.undoPending || state.previewRuntime.status === "PREVIEW_RUNNING") return null;
  const planId = state.tripPreviewPlanId || recommendedAlternativeId();
  if (!planId) return null;
  const resolved = resolveCompareSelection(state.workspace, { ...state.session, selected_alternative_id: planId });
  if (!resolved.evidenceExact || resolved.option.ranking_eligible !== true || resolved.option.status !== "eligible") return null;
  const alternative = resolved.plan;
  const assessment = planPresentationEvidence(alternative).assessment;
  const difference = tripDifference(parent, alternative, assessment, planRouteMinutes);
  const candidate = weatherReplacement(state.workspace, state.session, parent, alternative, difference);
  return candidate && { candidate, difference, alternative };
}

async function previewWeatherChoice(button, choice) {
  const parent = acceptedPlan(state.workspace.geography);
  const current = registeredWeatherChoice(parent);
  if (pendingSelection || !current || current.alternative.content_hash !== choice.alternative.content_hash
      || current.candidate.candidate_id !== choice.candidate.candidate_id) return;
  button.disabled = true;
  button.textContent = "Checking route…";
  const { candidate_id, replaces_stop_id } = current.candidate;
  const sessionId = state.session.session_id;
  const navigation = state.navigationRevision;
  try {
    // A traveler can start the swap while reading a different day's route.
    const day = current.difference.removed[0].day;
    if (state.session.selected_day !== day) {
      const selected = await selectMapStop({
        plan_id: parent.plan_id, selected_day: day, selected_stop_id: replaces_stop_id,
      });
      if (!selected || pendingSelection || navigation !== state.navigationRevision
          || sessionId !== state.session.session_id || state.session.selected_day !== day
          || acceptedPlan(state.workspace.geography)?.content_hash !== parent.content_hash
          || registeredWeatherChoice(parent)?.alternative.content_hash !== current.alternative.content_hash) return;
    }
    if (!await addDraft("replace_nearby", { candidate_id }, replaces_stop_id)) return;
    const [op] = state.session.draft;
    if (sessionId !== state.session.session_id || parent.plan_id !== state.session.accepted_plan_id
        || state.session.draft.length !== 1 || op.type !== "replace_nearby"
        || op.target !== replaces_stop_id || op.parameters?.candidate_id !== candidate_id
        || pendingSelection || !canRunEvaluatedPreview()) return;
    // The day list moves below the workspace once a draft is staged.
    if (window.matchMedia("(max-width: 820px)").matches) document.scrollingElement.scrollTop = 0;
    await previewDraft();
    if (navigation === state.navigationRevision && state.session.session_id === sessionId
        && state.session.proposal && window.matchMedia("(max-width: 820px)").matches) {
      document.scrollingElement.scrollTop = 0;
    }
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = "Preview replacement";
    }
  }
}

function weatherChoiceHtml({ difference }, inspecting) {
  const { added: [next], removed: [stop], minutes, weather, kept } = difference;
  const time = minutes == null ? "Unknown" : minutes === 0 ? "Same drive time"
    : `${minutes > 0 ? "+" : "−"}${durationLabel(Math.abs(minutes))} driving`;
  return `<section class="weather-choice">
    <div class="weather-heading"><span class="eyebrow">Day ${stop.day} · Weather alert</span>
      <h2 id="repair-heading">${escapeHtml(stop.name)}</h2>
      <p>The demo weather makes this stop unsuitable. Try a different stop on the same day.</p>
    </div>
    <div class="swap-details">
      <span class="eyebrow">${inspecting ? "Viewing alternative" : "Suggested replacement"}</span>
      <h3>${escapeHtml(next.name)}</h3>
      <div class="swap-values"><strong>${escapeHtml(time)}</strong>
        <span>${kept.preserved_stop_count} of ${kept.reference_stop_count} stops kept</span></div>
      <details class="weather-index">
        <summary>${weather ? weather.mean < weather.reference_mean ? "Lower weather exposure" : weather.mean > weather.reference_mean ? "Higher weather exposure" : "Same weather exposure" : "Weather comparison unavailable"}</summary>
        <p>${weather ? `Trip average ${weather.reference_mean.toFixed(4)} → ${weather.mean.toFixed(4)}. Lower is better. These are simulated scores, not a forecast.` : "The saved scores could not be compared."}</p>
      </details>
    </div>
    <div class="action-stack">
      <button type="button" class="primary" id="preview-weather" data-icon="preview">Preview replacement</button>
      <button type="button" id="compare-repair">Compare alternatives</button>
    </div>
    <p class="truth-note">Preview first. Your trip stays the same until you confirm.</p>
    <div class="weather-secondary">
      ${inspecting ? '<button type="button" id="return-to-accepted">Show current trip</button>' : ""}
      <button type="button" id="review-evidence">See trip checks</button>
      <button type="button" id="keep-original">Keep original</button>
    </div>
  </section>`;
}

function skipVisitButton(stop, plan) {
  const capability = state.workspace.draft_capabilities?.operations?.remove_stop;
  if (!capability?.preview_executable || !capability.enabled || plan?.plan_id !== state.session.accepted_plan_id
      || !stop.stop_id || state.previewRuntime.status === "PREVIEW_RUNNING"
      || state.session.draft.some(row => row.target === stop.stop_id)
      || draftCombinationBlocker([...state.session.draft, {type: "remove_stop", target: stop.stop_id}])
      || !state.workspace.draft_capabilities.parent_targets.includes(stop.stop_id)
      || ["origin", "destination", "lodging"].includes(stop.itinerary_role)) return "";
  return `<button type="button" data-skip-visit="${escapeHtml(stop.stop_id)}" aria-label="Preview skipping ${escapeHtml(stop.name)}">Skip this stop</button>`;
}

async function previewSkipVisit(event) {
  const target = event.currentTarget.dataset.skipVisit;
  if (pendingSelection || state.workspaceSyncPending || state.undoPending) return;
  const parent = state.session.accepted_plan_id;
  $$("[data-skip-visit]").forEach(control => { control.disabled = true; });
  try {
    const staged = await addDraft("remove_stop", {}, target);
    const draft = state.session.draft;
    if (staged && parent === state.session.accepted_plan_id
        && draft.at(-1)?.type === "remove_stop" && draft.at(-1).target === target && canRunEvaluatedPreview()) {
      if (state.mapInteraction.mode === "edit" && state.session.selected_stop_id === target) {
        setMapInteractionMode("select");
      }
      await previewDraft();
    }
  } finally {
    $$("[data-skip-visit]").forEach(control => { control.disabled = false; });
  }
}

async function editVisitTime(plan, stop) {
  const day = state.session.selected_day;
  const revision = state.navigationRevision;
  const current = () => revision === state.navigationRevision && !pendingSelection && !state.workspaceSyncPending
    && !state.workspaceConflict && !state.mutationRecovery?.blocked
    && state.session.accepted_plan_id === plan.plan_id && activeRenderPlan()?.content_hash === plan.content_hash
    && !state.session.proposal && !state.session.draft.length && state.session.selected_day === day;
  if (!current() || !state.workspace.draft_capabilities?.parent_targets?.includes(stop)
      || !plan.stops.features.some(f => f.properties?.day === day && f.properties.stop_id === stop)) return;
  // Opening an editor for the already selected saved visit needs no new selection receipt.
  if (state.session.selected_stop_id === stop && state.mapInteraction.selectionKind === "stop"
      && state.mapInteraction.selectedStopPlanId === plan.plan_id) return openMapEdit("time");
  const ok = await selectMapStop({plan_id:plan.plan_id, selected_day:day, selected_stop_id:stop, focusDay:true});
  if (ok && current() && state.session.selected_stop_id === stop) await openMapEdit("time");
}

function dayActionsHtml(acceptedBaseline, day, extra = "") {
  const stops = acceptedBaseline.stops.features.map(f => f.properties)
    .filter(s => s.day === day).sort((a, b) => a.sequence_index - b.sequence_index);
  const minutes = dayDriving(acceptedBaseline).get(day);
  const stay = !stops.length && minutes === 0 && stayDays(acceptedBaseline).get(day)?.properties.node_id;
  if (stay) return `<section class="day-actions">
    <span class="eyebrow">Day ${day} · No driving</span>
    <h2 id="repair-heading">Rest day</h2>
    <p>Another night at ${escapeHtml(readableRouteAnchor(stay, acceptedBaseline))}. Your day is free.</p>
    ${extra}
  </section>`;
  const editable = state.workspace.draft_capabilities?.parent_targets || [];
  return `<section class="day-actions">
    <span class="eyebrow">Day ${day}${Number.isFinite(minutes) ? ` · ${durationLabel(minutes)} driving` : ""}</span>
    <h2 id="repair-heading">Plan this day</h2>
    <ul>${stops.map(s => `<li><strong>${escapeHtml(s.name)}</strong>
      ${Number.isFinite(s.visit_duration_minutes) ? `<small>${durationLabel(s.visit_duration_minutes)} visit</small>` : ""}
      <div class="visit-actions">
        ${editable.includes(s.stop_id) ? `<button type="button" data-day-edit-time="${escapeHtml(s.stop_id)}" data-icon="edit" aria-label="Edit visit time for ${escapeHtml(s.name)}">Edit visit time</button>` : ""}
        ${skipVisitButton(s, acceptedBaseline)}
      </div></li>`).join("")}</ul>
    <div class="action-stack">
      <button type="button" class="primary" id="day-add-stop">Add a stop on the map</button>
      <button type="button" id="day-nearby">Explore nearby places</button>
    </div>
    ${savedDriveLink(acceptedBaseline, day)}
    ${extra}
  </section>`;
}

function bindDayActions() {
  const plan = acceptedPlan(state.workspace.geography);
  $$("[data-day-edit-time]").forEach(button => button.addEventListener("click", () => editVisitTime(plan, button.dataset.dayEditTime)));
  $$("#repair-panel [data-skip-visit]").forEach(button => button.addEventListener("click", previewSkipVisit));
  $("#day-add-stop")?.addEventListener("click", () => {
    state.mapInteraction.selectionKind = null;
    setMapInteractionMode("edit");
  });
  $("#day-nearby")?.addEventListener("click", () => $("#map-interest-button").click());
}

function renderRepair() {
  const issue = state.workspace.issue;
  const proposal = state.workspaceSyncPending ? null : state.session.proposal;
  const evaluated = proposal?.schema_version === "draft-preview-v1" && ["eligible", "ineligible"].includes(proposal.state);
  const eligible = evaluated && proposal.state === "eligible";
  const localEdit = evaluated && proposal.edit_review && localEditMatchesTrip(proposal);
  const reviewable = eligible || localEdit;
  const registered = proposal?.state === "eligible" && proposal?.provenance === "registered_fixture_artifacts";
  const unevaluated = proposal?.schema_version === "draft-preview-v1" && !evaluated && !registered;
  const acceptedBaseline = acceptedPlan(state.workspace.geography);
  const remaining = !proposal && state.workspace.remaining_weather_fixes ? currentUnsafeStopFixes() : [];
  const choice = !remaining.length && !proposal && !state.session.draft?.length && acceptedBaseline && state.workspace.draft_capabilities && registeredWeatherChoice(acceptedBaseline);
  if (choice) {
    const stop = choice.difference.removed[0];
    $("#jump-weather").innerHTML = `<span>Day ${escapeHtml(stop.day)} · Weather alert<strong>${escapeHtml(stop.name)}</strong></span><span>See option ↓</span>`;
    const weather = weatherChoiceHtml(choice, Boolean(state.tripPreviewPlanId));
    const day = state.session.selected_day;
    const showDay = day && day !== stop.day && !state.tripPreviewPlanId;
    if (showDay) {
      $("#repair-panel").innerHTML = dayActionsHtml(acceptedBaseline, day,
        `<details id="day-weather"><summary>Day ${stop.day} · Weather alert</summary>
          ${weather.replace('id="repair-heading"', 'id="weather-heading"')}
        </details>`);
      bindDayActions();
    } else {
      $("#repair-panel").innerHTML = weather;
    }
    $("#preview-weather").addEventListener("click", event => previewWeatherChoice(event.currentTarget, choice));
    $("#compare-repair").addEventListener("click", () => navigate("/app/compare"));
    $("#review-evidence").addEventListener("click", async () => {
      const navigation = state.navigationRevision;
      const id = choice.alternative.plan_id;
      if (state.session.selected_alternative_id !== id && !await selectContext({ selected_alternative_id: id })) return;
      if (navigation === state.navigationRevision && state.session.selected_alternative_id === id) navigate("/app/evidence");
    });
    $("#keep-original").addEventListener("click", () => submitAcceptance("keep_original"));
    $("#return-to-accepted")?.addEventListener("click", () => { state.tripPreviewPlanId = null; renderAll(); });
    return;
  }
  const hasAcceptedRepair = state.workspace.accepted_plan_pointer?.decision_id
    && acceptedBaseline?.plan_id !== state.workspace.accepted_plan_pointer.original_plan_id
    && acceptedBaseline?.content_hash === state.workspace.accepted_plan_pointer.accepted_plan_content_hash
    && planPresentationEvidence(acceptedBaseline).certificateId;
  const acceptedChild = !proposal && hasAcceptedRepair && activeRenderPlan()?.plan_id === acceptedBaseline.plan_id;
  const continuePlanning = acceptedChild && !state.session.draft.length && state.session.selected_day
    && !state.workspaceSyncPending && state.workspace.draft_capabilities && state.route === "/app/itinerary";
  // The issue is resolved once none of its target stops is in the accepted trip.
  const acceptedStopNames = new Set((acceptedBaseline?.stops?.features || []).map((feature) => feature.properties?.name));
  const issueResolved = Boolean(hasAcceptedRepair) && Array.isArray(issue?.targets) && issue.targets.length > 0
    && issue.targets.every((name) => typeof name === "string" && !acceptedStopNames.has(name));
  const displayed = activeRenderPlan();
  const hasRenderedRepair = hasAcceptedRepair || (reviewable && displayed?.plan_id === proposal.child_plan_id
    && displayed?.content_hash === proposal.child_plan_content_hash);
  const canAccept = reviewable && previewCanBeAccepted();
  const parameters = proposal?.runtime_execution?.planning_bundle?.parameters;
  const showMapPlan = eligible && (parameters?.map_visits || parameters?.end_city);
  const datedDetails = evaluated && proposal.runtime_execution?.official_visit_schedule
    ? datedRepairDetailsHtml(proposal, acceptedBaseline) : "";
  const repair = evaluated || registered ? proposal.repair : state.workspace.repair;
  const repairPlan = proposal?.geography_plan || state.workspace.geography?.plans?.find(plan =>
    plan.plan_id === proposal?.child_plan_id && plan.content_hash === proposal?.child_plan_content_hash);
  const repairFacts = (evaluated || registered) && repairPlan?.plan_id === proposal?.child_plan_id
    && repairPlan?.content_hash === proposal?.child_plan_content_hash ? planPresentationEvidence(repairPlan) : null;
  const assessment = repairFacts?.assessment;
  const checking = state.previewRuntime?.status === "PREVIEW_RUNNING";
  const statusLabel = checking ? "Checking the route…" : localEdit ? "Weather alert remains" : eligible ? "Route checked" : evaluated ? "Needs changes" : unevaluated ? "Check incomplete" : acceptedChild ? "Saved trip" : registered ? "Sample route · preview needed" : "Preview needed";
  const repairTitle = checking ? "Checking your change" : reviewable ? "What changes" : evaluated ? "What needs to change" : unevaluated ? "We couldn’t check this route" : acceptedChild ? "Your saved route" : registered ? "Suggested change" : "Proposed change";
  const repairBody = checking
    ? '<p role="status">Checking roads and visit times. Your saved trip stays in place.</p>'
    : unevaluated
    ? `<ul>${(proposal.blocking_findings || []).map((finding) => `<li>${escapeHtml(humanLabel(finding.code))}: ${escapeHtml(finding.origin_id || "")} ${finding.destination_id ? `→ ${escapeHtml(finding.destination_id)}` : ""}. ${escapeHtml(finding.corrective_action)}</li>`).join("")}</ul><p>Your edits are still here. Your saved route is unchanged.</p>`
    : acceptedChild ? `<p>These checks reflect conditions when you saved the route.</p>`
    : !evaluated && !registered
    ? `<p>${state.session.draft?.length ? "Preview the route to see how this affects your day." : "Compare available options or ask Copilot to suggest a change."}</p>`
    : repair ? `
      <p>${escapeHtml(repair.result)}</p>
      <ul class="change-list">
        <li>${repair.changed.affected_day_count} day${repair.changed.affected_day_count === 1 ? "" : "s"} changed</li>
        ${repair.permissions.booked_change_count || repair.permissions.locked_change_count
          ? `<li>${repair.permissions.booked_change_count} booked and ${repair.permissions.locked_change_count} locked stop${repair.permissions.booked_change_count + repair.permissions.locked_change_count === 1 ? "" : "s"} changed</li>`
          : "<li>No booked or locked stop changed</li>"}
        ${assessment?.weather?.comparable ? `<li>${assessment.weather.mean_change < 0 ? "Less exposure to bad weather" : assessment.weather.mean_change > 0 ? "More exposure to bad weather" : "Same weather exposure"} in this scenario</li>` : ""}
      </ul>
      <details class="decision-detail"><summary>Weather calculation</summary>
        <p>${assessment ? `Saved weather mean change: ${assessment.weather.comparable
          ? `${assessment.weather.mean_change > 0 ? "+" : ""}${Number(assessment.weather.mean_change.toFixed(4))}`
          : "Unavailable; saved coverage or reference context is not comparable"}`
          : repairFacts && !repairFacts.certificateId ? "Weather risk change: Unavailable"
          : `Weather risk change: ${formatMetric(repair.tradeoffs.weather_risk_delta)}`}</p>
      </details>` : `<p>This route can’t be saved yet. ${escapeHtml(humanLabel(proposal?.reason || "Unavailable"))}</p>`;
  // The workspace issue belongs to the sample trip, even after a traveler starts their own route.
  const ownTrip = parameters?.end_city || state.session.draft?.[0]?.parameters?.end_city
    || state.workspace.draft_capabilities?.operations?.replan_trip?.accepted_profile?.end_city;
  const issueCard = ownTrip ? "" : `<article class="issue-card">
    <h3>${issueResolved ? "Original issue · resolved" : hasRenderedRepair ? "Original repair context" : "Issue detected"}</h3>
    ${issueResolved ? `<p>Resolved in your accepted trip: ${escapeHtml(issue.targets.join(", "))} ${issue.targets.length === 1 ? "is" : "are"} no longer on it.</p><p class="truth-note">Original issue: ${escapeHtml(issue.summary)}</p>` : `<p>${escapeHtml(issue.summary)}</p>`}
  </article>`;
  const nextAlert = remaining.length === 1 ? remaining[0] : null;
  $("#repair-panel").innerHTML = `
    ${nextAlert ? `<section class="remaining-weather">
      <span class="eyebrow">Day ${nextAlert.day} · Weather alert</span>
      <h3>${escapeHtml(nextAlert.stop_name)}</h3>
      <p>Try ${escapeHtml(nextAlert.candidate_name)} with your saved changes.</p>
      <button type="button" class="secondary" data-unsafe-stop-fix>Preview replacement</button>
    </section>` : ""}
    ${continuePlanning ? dayActionsHtml(acceptedBaseline, state.session.selected_day) +
      '<details class="decision-detail"><summary>Saved trip details and undo</summary>' :
      `<span class="eyebrow">Trip changes</span>
      <h2 id="repair-heading">${showMapPlan ? "Your trip preview" : "Review the change"}</h2>`}
    <span class="status-pill ${eligible || registered ? "success" : "warning"}">${escapeHtml(statusLabel)}</span>
    ${showMapPlan
      ? mapPreviewSummaryHtml(proposal, displayed, acceptedBaseline) : ""}
    ${state.session.draft?.[0]?.parameters?.map_visits ? mapVisitEditorHtml() : ""}
    ${datedDetails || showMapPlan || reviewable || checking ? "" : issueCard}
    ${showMapPlan
      ? '<details class="repair-card"><summary>Route checks and full comparison</summary>' : '<article class="repair-card">'}
      ${datedDetails || `<h3>${escapeHtml(checking && state.planningVisit?.label || repairTitle)}</h3>
      ${proposal?.message && !reviewable ? `<p class="truth-note">${escapeHtml(proposal.message)}</p>` : ""}
      ${!reviewable && !nextAlert && currentUnsafeStopFixes().length ? `<button type="button" class="primary" data-unsafe-stop-fix>${escapeHtml(unsafeStopFixLabel(currentUnsafeStopFixes()))}</button>` : ""}
      ${reviewable ? `<p data-panel-preview-claim>${escapeHtml(previewClaimText())}</p>` : ""}
      ${repairBody}
      ${evaluatedEditEvidenceHtml(proposal)}`}
    ${showMapPlan ? "</details>" : "</article>"}
    ${showMapPlan ? "<details class=\"decision-detail\"><summary>Other options</summary>" : ""}
    <div class="action-stack">
      <button class="primary" id="accept-repair" ${canAccept ? "" : "disabled"} ${reviewable && !showMapPlan ? "" : "hidden"}>Review &amp; save…</button>
      <button id="compare-repair">Compare alternatives</button>
      <button id="review-evidence">${datedDetails ? "View repair details and visit times" : "View trip checks"}</button>
      <button id="keep-original">Keep original</button>
      ${!proposal && acceptedChangeCanBeUndone()
        ? '<button id="undo-accepted">Undo last accepted change</button>' : ""}
    </div>
    ${datedDetails ? `${issueCard}${evaluatedEditEvidenceHtml(proposal)}` : ""}
    ${issueCard && eligible && !showMapPlan && !datedDetails ? `<details class="decision-detail"><summary>Why this trip needed a change</summary>${issueCard}</details>` : ""}
    <p class="truth-note">You can undo a saved change later.</p>
    ${showMapPlan ? "</details>" : ""}
    <details class="decision-detail"><summary>How decisions are saved</summary><p>Each confirmed change creates a new entry in your trip history. You can undo it without losing the previous plan.</p></details>
    ${continuePlanning ? "</details>" : ""}`;
  if (continuePlanning) bindDayActions();
  $("#compare-repair").addEventListener("click", () => navigate("/app/compare"));
  $("#review-evidence").addEventListener("click", () => navigate("/app/evidence"));
  $("#accept-repair").addEventListener("click", () => submitAcceptance("accept_repair"));
  if (state.session.draft?.[0]?.parameters?.map_visits) bindMapVisitEditor();
  $("#keep-original").addEventListener("click", () => submitAcceptance("keep_original"));
  $("#undo-accepted")?.addEventListener("click", () => { void undoLastAcceptedChange(); });
}

function renderContextPanel() {
  syncInlineAccept();
  if (["/app/map", "/app/itinerary"].includes(state.route) && state.mapInteraction.mode === "edit" && $("#finish-map-edit")) return;
  if (state.route === "/app/map") return renderMapContextPanel();
  if (state.route === "/app/repairs") return renderDraftContextPanel();
  if (state.route === "/app/compare") return renderCompareContextPanel();
  if (state.route === "/app/evidence") return renderEvidenceContextPanel();
  return renderRepair();
}

function renderMapContextPanel() {
  if (state.session.draft[0]?.parameters?.map_visits) return renderRepair();
  const stop = findSelectedStop();
  const leg = state.mapInteraction.selectedRouteLeg;
  const selected = stop
    ? `<span class="status-pill success">Selected stop</span><h3>${escapeHtml(stop.name)}</h3><dl><dt>Day</dt><dd>${escapeHtml(stop.day ?? "Unavailable")}</dd><dt>Map mode</dt><dd>${escapeHtml(humanLabel(state.mapInteraction.mode))}</dd></dl>`
    : leg
      ? `<span class="status-pill success">Selected route</span><h3>${escapeHtml(stopNameForId(leg.origin_id))} → ${escapeHtml(stopNameForId(leg.destination_id))}</h3><dl><dt>Day</dt><dd>${escapeHtml(leg.day ?? "Unavailable")}</dd><dt>Evidence</dt><dd>Road validated</dd></dl>`
      : '<span class="status-pill">No map selection</span><p>Select a stop or road segment. The timeline and this panel will follow the same session selection.</p>';
  $("#repair-panel").innerHTML = `<span class="eyebrow">Map context</span><h2 id="repair-heading">Selection</h2>
    <article class="repair-card">${selected}</article>
    <div class="action-stack"><button id="context-select-mode" type="button">Select mode</button><button id="context-edit-mode" type="button">Edit selected item</button></div>`;
  $("#context-select-mode").addEventListener("click", () => setMapInteractionMode("select"));
  $("#context-edit-mode").addEventListener("click", () => setMapInteractionMode("edit"));
}

function renderDraftContextPanel() {
  const impact = state.typedImpact.response?.summary;
  const operations = state.session.draft.map((operation) => `<li><strong>${escapeHtml(operationDisplayName(operation.type))}</strong><span>${escapeHtml(stopNameForId(operation.target))}</span></li>`).join("");
  $("#repair-panel").innerHTML = `<span class="eyebrow">Repair draft</span><h2 id="repair-heading">Validation</h2>
    <span class="status-pill ${!state.session.draft.length ? "" : impact?.can_run_evaluated_preview ? "success" : "warning"}">${!state.session.draft.length ? "No pending changes" : impact?.can_run_evaluated_preview ? "Ready to preview" : "Preview blocked or unavailable"}</span>
    <article class="repair-card"><h3>${state.session.draft.length} draft ${state.session.draft.length === 1 ? "operation" : "operations"}</h3>${operations ? `<ul class="selection-draft-list">${operations}</ul>` : "<p>No draft operations yet. Select a map item and switch to Edit.</p>"}</article>
    <div class="action-stack" ${state.session.draft.length ? "" : "hidden"}><button id="context-undo" type="button" ${state.session.draft.length && !state.undoPending ? "" : "disabled"}>Undo latest</button><button id="context-preview" class="primary" type="button" ${canRunEvaluatedPreview() ? "" : "disabled"}>Preview repair</button></div>`;
  $("#context-undo").addEventListener("click", undoDraft);
  $("#context-preview").addEventListener("click", previewDraft);
}

function renderCompareContextPanel() {
  const proposal = state.workspaceSyncPending ? null : state.session.proposal;
  if (proposal?.state === "ineligible" && proposal.runtime_execution?.official_visit_schedule) {
    $("#repair-panel").innerHTML = `<h2 id="repair-heading">Comparison blocked</h2><p>Review the access checks for this draft in Evidence.</p>`;
    return;
  }
  const context = evaluatedProposalCompareContext();
  const resolution = resolveCompareSelection(
    context?.workspace || state.workspace,
    context?.session || state.session,
  );
  const option = resolution.state === "selected" ? resolution.option : null;
  $("#repair-panel").innerHTML = `<span class="eyebrow">Selected alternative</span><h2 id="repair-heading">Tradeoff</h2>
    ${option ? `<span class="status-pill success">${escapeHtml(option.display_status || option.status || "Selected")}</span><article class="repair-card"><h3>${escapeHtml(option.method_label || "Selected repair")}</h3><dl><dt>Route time</dt><dd>${escapeHtml(option.route_total_minutes == null ? "Unavailable" : `${formatMetric(option.route_total_minutes)} minutes`)}</dd><dt>Edit cost</dt><dd>${escapeHtml(formatMetric(option.weighted_edit_cost))}</dd><dt>Road route</dt><dd>${option.route_validated ? "Validated" : "Unavailable"}</dd></dl><p>The maps, metrics, changes, and Evidence button refer to this same selected repair.</p></article>` : '<article class="repair-card"><h3>Choose a repair</h3><p>Select one available option in Compare.</p></article>'}
    <div class="action-stack"><button id="context-choose" class="primary" type="button" ${option ? "" : "disabled"} title="Selects this option for Trip preview; acceptance requires an eligible evaluated preview and confirmation">Choose option for Trip preview</button><button id="context-evidence" type="button" ${resolution.evidenceExact ? "" : "disabled"}>View advanced Evidence</button></div>`;
  $("#context-choose").addEventListener("click", () => {
    if (!option) return;
    state.tripPreviewPlanId = option.plan_id;
    navigate("/app/itinerary");
  });
  $("#context-evidence").addEventListener("click", () => navigate("/app/evidence"));
}

function originalTripAssessment() {
  const pointer = state.workspace.accepted_plan_pointer;
  const id = state.session.accepted_plan_id;
  if (!id || state.session.selected_alternative_id || state.session.proposal || pointer?.accepted_plan_id !== id) return null;
  const matches = state.workspace.geography?.plans?.filter(plan => plan.plan_id === id) || [];
  if (matches.length !== 1 || matches[0].role !== "original"
      || matches[0].content_hash !== pointer.accepted_plan_content_hash) return null;
  const facts = planPresentationEvidence(matches[0]);
  return facts.assessment ? { plan: matches[0], assessment: facts.assessment } : null;
}

function renderEvidenceContextPanel() {
  if (["PREVIEW_RUNNING", "PREVIEW_FAILED"].includes(state.previewRuntime?.status)) {
    const running = state.previewRuntime.status === "PREVIEW_RUNNING";
    $("#repair-panel").innerHTML = `<span class="eyebrow">Evidence summary</span><h2 id="repair-heading">Eligibility checks</h2>
      <span class="status-pill warning">${running ? "Evaluation pending" : "Preview incomplete"}</span>`;
    return;
  }
  const proposal = state.session.proposal;
  const ineligible = proposal?.state === "ineligible";
  const exactPreview = ineligible ? ineligiblePreviewEvidence() : null;
  const dated = !state.workspaceSyncPending && (!ineligible || exactPreview)
    && proposal?.runtime_execution?.official_visit_schedule;
  if (dated) {
    const eligible = state.session.proposal.state === "eligible";
    const coverage = state.session.proposal.route_validation;
    $("#repair-panel").innerHTML = `<span class="eyebrow">Visit schedule</span><h2 id="repair-heading">Access verification</h2>
      <span class="status-pill ${eligible ? "success" : "warning"}">${eligible ? "Eligible" : "Ineligible"}</span>
      <article class="repair-card"><p>${escapeHtml(coverage.road_validated_leg_count)}/${escapeHtml(coverage.required_leg_count)} routed legs. ${eligible ? "Modeled visit access checked." : "See blocked visits in the schedule."}</p></article>`;
    return;
  }
  if (ineligible) {
    $("#repair-panel").innerHTML = `<span class="eyebrow">Evidence summary</span><h2 id="repair-heading">Eligibility checks</h2>
      <span class="status-pill warning">${exactPreview && proposal.edit_review ? "Existing weather alert" : exactPreview ? "Evaluated ineligible" : "Evidence unavailable"}</span>`;
    return;
  }
  const context = evidencePresentationContext();
  const resolution = resolveCompareSelection(
    context?.workspace || state.workspace, context?.session || state.session,
  );
  const evaluated = proposal?.schema_version === "draft-preview-v1"
    && ["eligible", "ineligible"].includes(proposal.state);
  const exact = resolution.state === "selected" && resolution.evidenceExact;
  let tripSummary = "";
  if (exact && context?.scope === "accepted") {
    const check = resolution.evidence.certificate;
    const roads = check.route_validation;
    const reminders = (check.failures || []).filter(f => f.code === "weather_infeasible")
      .map(f => resolution.plan.stops.features.find(stop => stop.properties.stop_id === f.evidence_refs?.[0])?.properties)
      .filter(Boolean);
    const passed = check.evaluation_status === "PASSED";
    const status = passed ? "Trip checked" : reminders.length ? "Weather alert remains" : "Trip needs review";
    tripSummary = `<span class="eyebrow">Saved trip</span><h2 id="repair-heading">Trip checks</h2>
      <span class="status-pill ${passed ? "success" : "warning"}">${status}</span>
      <article class="repair-card">
        ${reminders.map(stop => `<h3>Day ${stop.day} · ${escapeHtml(stop.name)}</h3>
          <p>This stop still conflicts with the saved weather check.</p>`).join("")}
        <p>${roads?.publication_ready === true ? `${roads.road_validated_leg_count} of ${roads.required_leg_count} route legs checked.` : "Road checks incomplete."}</p>
        <p>These checks cover your saved itinerary. Review any new change on the map before saving it.</p>
      </article>`;
  } else if (!exact && !context && !state.session.selected_alternative_id
    && state.workspace.accepted_plan_pointer && originalTripAssessment()) {
    tripSummary = `<span class="eyebrow">Current trip</span><h2 id="repair-heading">Weather check</h2>
      <p class="truth-note">This report uses the saved trip and simulated weather. Check current conditions before you travel.</p>`;
  }
  if (tripSummary) {
    $("#repair-panel").innerHTML = `${tripSummary}
      <div class="action-stack"><button id="context-back-compare" type="button">Compare alternatives</button></div>`;
    $("#context-back-compare").addEventListener("click", () => navigate("/app/compare"));
    return;
  }
  $("#repair-panel").innerHTML = `<span class="eyebrow">Evidence summary</span><h2 id="repair-heading">Eligibility checks</h2>
    <span class="status-pill ${evaluated || exact ? "success" : "warning"}">${evaluated ? escapeHtml(humanLabel(proposal.state)) : exact ? "Exact selected evidence" : "Selection required"}</span>
    <article class="repair-card"><h3>Current scope</h3><ul class="change-list"><li>Exact selected option: ${exact ? "verified" : "Unavailable"}</li><li>Road validation: ${(evaluated ? proposal.route_validation?.publication_ready : exact) ? "checked" : "Unavailable"}</li><li>Acceptance requires an eligible rendered preview and explicit confirmation in Trip.</li></ul><p>Technical plan, hash, diff, method, and certificate details are shown in the main Evidence view.</p></article>
    <div class="action-stack"><button id="context-back-compare" type="button">Back to Compare</button></div>`;
  $("#context-back-compare").addEventListener("click", () => navigate("/app/compare"));
}

function renderMetrics() {
  const plan = activeRenderPlan();
  const facts = planPresentationEvidence(plan);
  const preservation = facts.repair?.tradeoffs?.preservation_rate ?? facts.metrics.preservation_rate;
  const risk = facts.repair?.tradeoffs?.weather_risk_delta ?? facts.metrics.weather_risk_delta;
  const routeMinutes = planRouteMinutes(plan);
  const scope = facts.certificateId ? "Exact displayed-plan evidence" : "Not evaluated for this plan";
  const assessment = facts.assessment;
  const certificate = facts.certificate;
  const readable = value => String(value).replaceAll("_", " ");
  const exposure = value => Number(value.toFixed(4)).toString();
  const disclosure = (title, paragraphs, items = []) => `<details class="metric-details"><summary>${escapeHtml(title)}</summary>${paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join("")}${items.length ? `<ul>${items.map(text => `<li>${escapeHtml(text)}</li>`).join("")}</ul>` : ""}</details>`;
  const missingNote = facts.assessmentUnavailable
    ? "Assessment identity or accounting does not match this plan; only existing exact evidence is shown."
    : facts.certificateId ? "This certificate does not supply this metric." : "No exact independent evaluation is available for this plan.";
  const evaluationStatus = certificate?.evaluation_status;
  const evaluationLabel = {PASSED: "Passed", PASSED_WITH_WARNINGS: "Passed with warnings", FAILED: "Failed"}[evaluationStatus];
  const evaluationNote = certificate
    ? `${certificate.failure_count ?? certificate.failures?.length ?? 0} failures · ${certificate.warning_count ?? certificate.warnings?.length ?? 0} warnings`
    : scope;
  const findings = [
    ...(certificate?.failures || []).map(finding => `Failure: ${readable(finding.code)}${finding.message ? ` — ${finding.message}` : ""}`),
    ...(certificate?.warnings || []).map(finding => `Warning: ${readable(finding.code)}${finding.message ? ` — ${finding.message}` : ""}`),
  ];
  const evaluationDetails = disclosure("Evaluation details", certificate ? [
    `Eligibility: ${certificate.comparison_eligibility || facts.eligibility}. Evaluation checks modeled feasibility and saved evidence; it is not a guarantee of current travel conditions.`,
    assessment ? "Source: saved plan context. Acceptance is a separate decision." : scope,
  ] : [missingNote], findings);
  const metrics = [
    ["Route time", routeMinutes === null ? "Unavailable" : Math.round(routeMinutes) >= 60
      ? `${Math.floor(Math.round(routeMinutes) / 60)} h ${String(Math.round(routeMinutes) % 60).padStart(2, "0")} min` : `${formatMetric(routeMinutes)} min`, routeMinutes === null ? "Complete road duration evidence is missing." : "Exact road-evidence duration"],
    ["Contextual risk delta", risk == null ? "Unavailable" : formatMetric(risk), risk == null ? missingNote : "Legacy contextual-risk change; not an exposure mean.", disclosure("Risk source", [risk == null ? missingNote : scope, "This legacy value is a change in the saved contextual-risk metric, not a probability or current forecast."])],
    ["Preservation", preservation == null ? "Unavailable" : `${Math.round(preservation * 100)}%`, preservation == null ? missingNote : "Stop retention; attribute changes may still occur."],
    ["Edit cost", facts.weightedEditCost == null ? "Unavailable" : `${formatMetric(facts.weightedEditCost)} points`, facts.weightedEditCost == null ? missingNote : "Weighted change points, not money."],
    ["Certificate", evaluationLabel || facts.eligibility, evaluationNote, evaluationDetails],
  ];
  if (assessment) {
    const weather = assessment.weather, retained = assessment.preservation, cost = assessment.edit_cost;
    const selfBaseline = assessment.parent_plan_id === assessment.plan_id;
    const reference = selfBaseline ? "This plan is its own comparison baseline." : "Compared with the saved parent at evaluation, including after acceptance.";
    const weatherChange = weather.comparable
      ? `Mean change: ${weather.mean_change > 0 ? "+" : ""}${exposure(weather.mean_change)} vs saved parent mean ${exposure(weather.reference_mean)}.`
      : "Mean change is unavailable because coverage or reference evidence is not comparable.";
    const datedTrip = plan?.plan_id === state.session?.accepted_plan_id
      ? state.workspace?.draft_capabilities?.operations?.replan_trip?.accepted_profile?.departure_date
      : state.session?.proposal?.runtime_execution?.planning_bundle?.parameters?.departure_date;
    metrics[1] = [datedTrip ? "Saved weather model" : "Weather exposure", weather.mean === null ? "Unavailable" : exposure(weather.mean),
      `${weather.known_stop_count}/${weather.stop_count} stops · ${weather.state} saved context`,
      disclosure("Weather source and change", [
        "Arithmetic mean of per-stop saved scores; not duration-weighted. Raw saved model index, not a probability or current forecast. Lower values mean less modeled exposure.",
        weather.state === "partial" ? "No mean is computed until every stop has a saved value; missing data is not zero." : weather.state === "unavailable" ? "No saved exposure values are available; no zero is inferred." : "Saved exposure values cover every stop.",
        weather.total === null ? "Known-stop total unavailable." : `Known-stop total: ${exposure(weather.total)}.`,
        weatherChange, reference,
      ], weather.missing_stop_ids.map(id => `Missing saved exposure: ${readable(id)}`))];
    metrics[2] = ["Stop preservation", retained.rate === null ? "Unavailable" : `${Math.round(retained.rate * 100)}%`,
      `${retained.preserved_stop_count}/${retained.reference_stop_count} parent stops retained`,
      disclosure("What is preserved", [reference,
        `${retained.unchanged_day_count}/${retained.reference_day_count} parent days unchanged. Stop retention does not mean order, duration, role, or other attributes are unchanged.`])];
    metrics[3] = ["Edit cost", `${formatMetric(cost.weighted)} points`, `${cost.change_count} recorded changes · not money`,
      disclosure("Change cost components", [reference, "Weighted plan-change points; these are not prices or travel minutes."],
        cost.components.map(row => `${readable(row.kind)}: ${row.count} changes · ${formatMetric(row.cost)} points`))];
  }
  const strip = $("#metric-strip");
  $("#toggle-checks").textContent = evaluationStatus === "FAILED" ? "Trip checks · Review issues" : "Route, weather and trip checks";
  // Compare and Evidence render their own selected-artifact summaries. Keep
  // the Trip summary from appearing as an unlabeled competing plan there.
  strip.hidden = state.route === "/app/compare" || state.route === "/app/evidence";
  strip.dataset.planId = plan?.plan_id || "";
  strip.dataset.checks = facts.assessmentUnavailable ? "unknown" : evaluationStatus === "FAILED" ? "review"
    : evaluationStatus === "PASSED_WITH_WARNINGS" || (assessment && assessment.weather.known_stop_count < assessment.weather.stop_count)
      ? "notes" : evaluationStatus === "PASSED" ? "checked" : "unknown";
  strip.dataset.planContentHash = plan?.content_hash || "";
  strip.dataset.evaluationId = facts.certificateId || "";
  strip.dataset.assessmentHash = assessment?.content_hash || "";
  strip.innerHTML = metrics.map(([label, value, note, details]) => `<div class="metric${["Unavailable", "Not evaluated"].includes(value) ? " is-empty" : ""}" data-plan-id="${escapeHtml(plan?.plan_id || "")}" data-plan-content-hash="${escapeHtml(plan?.content_hash || "")}"><span>${label}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(note)}</small>${details || ""}</div>`).join("");
}

function evaluatedProposalCompareContext() {
  const proposal = state.session.proposal;
  const plan = activeProposalPlan();
  if (!plan || proposal?.child_plan_id !== plan.plan_id) return null;
  const option = {
    plan_id: proposal.child_plan_id,
    plan_content_hash: proposal.child_plan_content_hash,
    role: "evaluated_preview",
    status: proposal.state,
    display_status: proposal.state === "eligible" ? "Eligible" : "Ineligible",
    ranking_eligible: proposal.ranking_eligible === true,
    method_label: "Evaluated draft repair",
    route_total_minutes: planRouteMinutes(plan),
    weighted_edit_cost: proposal.repair?.tradeoffs?.weighted_edit_cost ?? null,
    route_validated: proposal.route_validation?.publication_ready === true,
  };
  const evidence = {
    parent_plan_id: proposal.parent_plan_id,
    plan_id: proposal.child_plan_id,
    plan_content_hash: proposal.child_plan_content_hash,
    diff_id: proposal.diff_id,
    certificate_id: proposal.certificate_id,
    certificate: proposalCertificate(proposal),
    diff: proposal.runtime_execution?.plan_diff || proposal.plan_diff || null,
    source_hashes: {child: proposal.child_plan_content_hash, diff: proposal.diff_content_hash,
      certificate: proposal.certificate_content_hash},
    methods: {requested: [proposal.evidence?.requested_method || "Unavailable"],
      executed: [proposal.evidence?.executed_method || proposal.execution_mode]},
  };
  return {
    scope: "preview",
    workspace: {
      ...state.workspace,
      alternatives: [option],
      alternative_evidence: { [proposal.child_plan_id]: evidence },
      geography: activeGeography(),
    },
    session: { ...state.session, selected_alternative_id: proposal.child_plan_id },
  };
}

function evidencePresentationContext() {
  const preview = evaluatedProposalCompareContext();
  if (preview) return preview;
  // Explicit Compare selection wins; otherwise inspect the exact accepted snapshot.
  if (state.session.selected_alternative_id) return null;
  const pointer = state.workspace.accepted_plan_pointer;
  const id = state.session.accepted_plan_id;
  const plans = activeGeography()?.plans?.filter(plan => plan.plan_id === id) || [];
  const evidence = state.workspace.alternative_evidence?.[id];
  const certificate = evidence?.certificate;
  if (!pointer?.decision_id || pointer.accepted_plan_id !== id || plans.length !== 1
      || plans[0].content_hash !== pointer.accepted_plan_content_hash
      || evidence?.plan_id !== id || evidence.plan_content_hash !== plans[0].content_hash
      || certificate?.plan_id !== id || certificate.plan_content_hash !== plans[0].content_hash
      || certificate.certificate_id !== evidence.certificate_id
      || evidence.diff?.child_plan_id !== id || evidence.diff.diff_id !== evidence.diff_id
      || evidence.diff.parent_plan_id !== evidence.parent_plan_id) return null;
  return {
    scope: "accepted",
    workspace: { ...state.workspace, geography: activeGeography(), alternatives: [{
      plan_id: id, plan_content_hash: plans[0].content_hash, role: "accepted",
      method_label: "Accepted evaluated itinerary", status: certificate.comparison_eligibility,
      display_status: "Accepted", ranking_eligible: false,
    }] },
    session: { ...state.session, selected_alternative_id: id },
  };
}

function renderCompare() {
  const dated = state.workspaceSyncPending ? null : state.session.proposal;
  if (dated?.state === "ineligible" && dated.runtime_execution?.official_visit_schedule) {
    disposeCompareWorkspace();
    $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><h2>Compare repairs</h2><p>This evaluated preview is blocked. Review its checks before choosing a repair.</p></div></header>
      ${datedRepairDetailsHtml(dated, acceptedPlan(state.workspace.geography))}
      <a class="repair-evidence-link" href="${escapeHtml(appRouteUrl("/app/evidence"))}">View repair details and blocked visits</a></div>`;
    return;
  }
  const context = evaluatedProposalCompareContext();
  const sourceWorkspace = context?.workspace || state.workspace;
  const assessments = {};
  for (const plan of sourceWorkspace.geography?.plans || []) {
    const proposal = context?.scope === "preview" && state.session.proposal?.child_plan_id === plan.plan_id
      ? state.session.proposal : null;
    const evidence = sourceWorkspace.alternative_evidence?.[plan.plan_id];
    const raw = proposal ? proposal.repair?.plan_assessment : sourceWorkspace.plan_assessments?.[plan.plan_id];
    const facts = planPresentationEvidence(plan);
    const assessment = facts.assessment && boundPlanAssessment(raw, plan,
      evidence?.certificate || facts.certificate, evidence?.diff, proposal);
    if (assessment) assessments[plan.plan_id] = assessment;
  }
  renderCompareWorkspace({
    container: $("#workspace-content"),
    workspace: sourceWorkspace,
    session: context?.session || state.session,
    assessments,
    repairDetails: context?.scope === "preview" && state.session.proposal.runtime_execution?.official_visit_schedule
      ? datedRepairDetailsHtml(state.session.proposal, acceptedPlan(state.workspace.geography)) : "",
    mapConfig: state.mapConfig,
    onBack: () => navigate("/app/itinerary"),
    onSelectAlternative: context
      ? () => {}
      : (planId) => selectContext({ selected_alternative_id: planId }),
    onChooseAlternative: (planId) => { state.tripPreviewPlanId = planId; },
    onOpenEvidence: (planId) => {
      if (context?.session.selected_alternative_id === planId
          || state.session.selected_alternative_id === planId) navigate("/app/evidence");
    },
  });
}

async function downloadEvidenceBundle(runId, planId, button) {
  if (button.disabled) return;
  button.disabled = true;
  let objectUrl;
  let download;
  try {
    const headers = {Accept: "application/zip", "X-Product-Build-Id": state.clientBuildId || ""};
    if (state.token) headers["X-Session-Token"] = state.token;
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/evidence-bundle?plan_id=${encodeURIComponent(planId)}`, {headers});
    if (!response.ok) {
      const payload = (response.headers.get("content-type") || "").includes("application/json") ? await response.json() : null;
      if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
      throw new Error("evidence_download_failed");
    }
    objectUrl = URL.createObjectURL(await response.blob());
    download = document.createElement("a");
    download.href = objectUrl;
    download.download = `${runId}-${planId}-evidence.zip`.replace(/[^\w.-]/g, "_");
    document.body.append(download);
    download.click();
  } catch {
    toast("Evidence could not be downloaded. Please try again.", true);
  } finally {
    download?.remove();
    if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    button.disabled = false;
  }
}

function ineligiblePreviewEvidence() {
  const { proposal, draft, revision } = state.session;
  if (state.workspaceSyncPending || state.workspaceConflict
      || proposal?.schema_version !== "draft-preview-v1" || proposal.state !== "ineligible"
      || proposal.acceptance_eligible !== false || proposal.session_revision !== revision
      || !Array.isArray(draft) || !draft.length
      || !exactStringArray(proposal.draft_operation_ids, draft.map(op => op.operation_id))
      || !sameJson(proposal.compiled_request?.operations, draftHashRecords(draft))) return null;
  const parent = acceptedPlan(state.workspace.geography);
  const child = proposal.geography_plan;
  const certificate = proposalCertificate(proposal);
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const schedule = proposal.schedule_impact?.child || proposal.role_impact?.child_schedule
    || proposal.runtime_execution?.official_visit_schedule;
  if (!parent?.content_hash || parent.plan_id !== proposal.parent_plan_id
      || parent.content_hash !== proposal.parent_plan_content_hash
      || !child?.content_hash || child.plan_id !== proposal.child_plan_id
      || child.content_hash !== proposal.child_plan_content_hash || child.role !== "draft_preview"
      || !certificate || certificate.comparison_eligibility !== "ineligible"
      || certificate.evaluation_status !== proposal.evaluation_status
      || diff?.diff_id !== proposal.diff_id || diff?.parent_plan_id !== parent.plan_id
      || diff?.child_plan_id !== child.plan_id
      || (schedule && (schedule.plan_id !== child.plan_id
        || schedule.plan_content_hash !== child.content_hash))) return null;
  return { parent, certificate };
}

function ineligiblePreviewResultHtml(proposal, { parent, certificate }) {
  const diagnostic = state.previewRuntime?.diagnostic;
  const reference = diagnostic?.stage === "evaluation"
    && diagnostic.certificateId === proposal.certificate_id
    && diagnostic.revision === proposal.session_revision
    && /^[a-f0-9]{32}$/.test(diagnostic.id || "") ? diagnostic.id : null;
  const findings = certificate.failures.map(({ code, message, evidence_refs }) => {
    const codeLabel = `<code>${escapeHtml(code)}</code>`;
    if (code === "stop_time_window_latest_departure_exceeded") {
      const trace = proposal.schedule_impact?.child?.stop_traces?.find(row =>
        evidence_refs.includes(row.stop_id) && row.failure_codes.includes(code));
      const deadline = trace?.time_window_constraint?.latest_departure;
      if (deadline) {
        return `<li><strong>${escapeHtml(stopNameForId(trace.stop_id, parent))} misses the requested departure deadline.</strong>
          <p>Required latest departure ${escapeHtml(deadline)}. Modeled road arrival ${escapeHtml(scheduleClockLabel(trace.road_arrival_minute))}.
          After a ${escapeHtml(formatMetric(trace.visit_minutes))}-minute visit, modeled departure is ${escapeHtml(scheduleClockLabel(trace.departure_minute))}, ${escapeHtml(formatMetric(trace.latest_departure_overrun_minutes))} minutes late.</p>${codeLabel}</li>`;
      }
    }
    if (code === "weather_infeasible" && evidence_refs?.some(id => stopNameForId(id, parent) !== id)) {
      const names = evidence_refs.map(id => stopNameForId(id, parent)).filter((name, i) => name !== evidence_refs[i]);
      if (proposal.edit_review) return `<li>${escapeHtml(previewCaution(proposal))}</li>`;
      return `<li><strong>${escapeHtml(names.join(", "))}</strong> fails the weather limit in this itinerary. Replace or move the affected visit, then preview again. ${codeLabel}</li>`;
    }
    return `<li>${escapeHtml(message || humanLabel(code))} ${codeLabel}</li>`;
  }).join("");
  return `<article class="evidence-card"><h3>${proposal.edit_review ? "Existing weather alert" : "Why the preview is ineligible"}</h3>
    <span class="status-pill warning">${escapeHtml(certificate.evaluation_status)}</span>
    ${findings ? `<ul>${findings}</ul>` : `<p>${escapeHtml(humanLabel(proposal.reason || "Unavailable"))}</p>`}
    ${reference ? `<dl class="repair-impact"><dt>Preview reference</dt><dd><code class="preview-reference">${escapeHtml(reference)}</code></dd></dl>` : ""}
    <p>${proposal.edit_review ? escapeHtml(proposal.repair.result) + " Your saved trip stays the same until you confirm." : "The accepted itinerary remains active."}</p></article>`;
}

function visitChecksHtml(plan) {
  const visits = plan?.stops?.features?.map(f => f.properties) || [];
  const includesPin = visits.some(stop => stop.stop_id?.startsWith("waypoint_"));
  if (!visits.length) return "";
  const legs = [...(plan.validated_legs?.features || [])].sort((a,b) => a.properties.leg_index - b.properties.leg_index);
  const stays = plan.route_path ? stayDays(plan) : new Map();
  const entries = [...visits, ...Array.from(stays, ([day, anchor]) => ({day, anchor}))];
  if (plan.coverage?.complete === true && plan.route_path) {
    for (const [day, minutes] of dayDriving(plan)) {
      if (!(minutes > 0) || visits.some(visit => visit.day === day)) continue;
      const drive = legs.filter(leg => leg.properties.day === day);
      if (!drive.length || drive.some(leg => leg.properties.content_hash !== plan.content_hash)) continue;
      entries.push({day, minutes, transfer: drive.at(-1).properties.destination_id});
    }
  }
  const rows = entries.sort((a,b) => a.day - b.day).map(stop => {
    if (stop.transfer) return `<tr role="row"><th scope="row">Day ${stop.day} · Transfer day</th>
      <td>${escapeHtml(durationLabel(stop.minutes))} driving</td><td>No visits</td>
      <td>${escapeHtml(readableRouteAnchor(stop.transfer, plan))}</td></tr>`;
    if (stop.anchor) return `<tr role="row"><th scope="row">Day ${stop.day} · Rest day</th>
      <td>No driving</td><td>No visits</td>
      <td>${escapeHtml(readableRouteAnchor(stop.anchor.properties.node_id, plan))}</td></tr>`;
    const weather = stop.inspector_metadata?.weather_feasible;
    const risk = stop.inspector_metadata?.weather_risk;
    const status = weather === false ? "Conflict" : weather === true ? "Passed"
      : Number.isFinite(risk) ? `Saved score ${risk}` : "Not checked";
    const end = legs.findLast(f => f.properties.day === stop.day)?.properties.destination_id;
    return `<tr role="row"><th scope="row">Day ${stop.day} · ${escapeHtml(stop.name)}</th>
      <td>${Number.isFinite(stop.visit_duration_minutes) ? `${stop.visit_duration_minutes} min` : "Unspecified"}</td>
      <td>${status}</td>
      <td>${escapeHtml(readableRouteAnchor(end, plan))}</td></tr>`;
  }).join("");
  return `<article class="evidence-card"><h3>Visit times, weather and overnight stops</h3>
    <p>Day ends show the planned hotel or final destination. ${includesPin ? "New map visits have no saved weather check. " : ""}This planner does not change hotel bookings. ${escapeHtml(drivingAccessNote(legs))}</p>
    <div class="visit-schedule-scroll"><table class="comparison-table visit-checks" role="table" aria-label="Visits, weather and overnight stops">
      <thead role="rowgroup"><tr role="row"><th scope="col">Visit</th><th scope="col">Time</th><th scope="col">Weather</th><th scope="col">Day ends at</th></tr></thead>
      <tbody role="rowgroup">${rows}</tbody></table></div></article>`;
}

function renderEvidence() {
  if (["PREVIEW_RUNNING", "PREVIEW_FAILED"].includes(state.previewRuntime?.status)) {
    const running = state.previewRuntime.status === "PREVIEW_RUNNING";
    const title = running ? "Evaluating your repair" : "Preview could not be completed";
    const detail = running ? "The checks will appear here when the evaluation finishes."
      : state.previewRuntime.message || "Open Trip to review your draft and try Preview again.";
    const diagnostic = running ? null : state.previewRuntime.diagnostic;
    const stages = {
      authentication: "Sign-in", request_validation: "Checking the request", browser_build: "Checking the site version",
      workspace_storage: "Saving the workspace", workspace_check: "Checking the draft", queue: "Waiting for the repair engine",
      compute: "Running the repair", official_sources: "Checking official sources", routing: "Checking roads",
      optimizer: "Finding a feasible itinerary", geography: "Verifying the route", evaluation: "Checking itinerary limits",
      publish: "Saving the preview", browser_response: "Checking the preview response", network: "Receiving the preview",
    };
    const details = diagnostic ? `<dl class="repair-impact">
      <dt>Step</dt><dd>${escapeHtml(stages[diagnostic.stage] || "Preview")}</dd>
      <dt>Error code</dt><dd><code>${escapeHtml(diagnostic.code)}</code></dd>
      ${diagnostic.id ? `<dt>Preview reference</dt><dd><code class="preview-reference">${escapeHtml(diagnostic.id)}</code></dd>` : ""}
      </dl>` : "";
    $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Draft evidence</span><h2>${title}</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      <article class="evidence-card" role="status"><p>${escapeHtml(detail)}</p>${details}</article></div>`;
    $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
    return;
  }
  const proposal = state.session.proposal;
  const ineligible = proposal?.state === "ineligible";
  const exactPreview = ineligible ? ineligiblePreviewEvidence() : null;
  const datedSchedule = !state.workspaceSyncPending && (!ineligible || exactPreview)
    && proposal?.runtime_execution?.official_visit_schedule ? officialVisitScheduleHtml(proposal) : "";
  if (datedSchedule) {
    const repairDetails = datedRepairDetailsHtml(proposal, acceptedPlan(state.workspace.geography), true);
    $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Evaluated preview</span><h2>Repair details and visit times</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      ${exactPreview ? ineligiblePreviewResultHtml(proposal, exactPreview) : ""}
      ${repairDetails}${datedSchedule}
      ${evaluatedEditEvidenceHtml(proposal)}</div>`;
    $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
    return;
  }
  if (ineligible) {
    $("#workspace-content").innerHTML = `<div class="route-view"${exactPreview
      ? ` data-evidence-scope="preview" data-evidence-plan-id="${escapeHtml(proposal.child_plan_id)}" data-plan-content-hash="${escapeHtml(proposal.child_plan_content_hash)}" data-evaluation-id="${escapeHtml(proposal.certificate_id)}"` : ""}>
      <header class="route-heading"><div><span class="eyebrow">Draft evidence</span><h2>${exactPreview && proposal.edit_review ? "Changes and remaining alert" : exactPreview ? "Ineligible preview evidence" : "Evidence unavailable"}</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      ${exactPreview ? ineligiblePreviewResultHtml(proposal, exactPreview)
        + (proposal.edit_review ? visitChecksHtml(proposal.geography_plan) : "") + evaluatedEditEvidenceHtml(proposal)
        : '<article class="evidence-card"><p>The evidence could not be matched to the current draft and accepted itinerary.</p></article>'}</div>`;
    $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
    return;
  }
  const context = evidencePresentationContext();
  const resolution = resolveCompareSelection(context?.workspace || state.workspace, context?.session || state.session);
  const proposalMatches = context?.scope === "preview";
  const selectedAlternative = resolution.state === "selected" && resolution.evidenceExact
    ? resolution.option
    : null;
  if (!selectedAlternative) {
    const current = !context && !state.session.selected_alternative_id && state.workspace.accepted_plan_pointer
      ? originalTripAssessment() : null;
    if (current) {
      const { plan, assessment } = current;
      const weather = assessment.weather;
      const result = assessment.certificate.evaluation_status;
      const stops = (plan.stops?.features || []).map(({properties: p}) => {
        const data = p.inspector_metadata;
        const score = Number.isFinite(data?.weather_risk) ? String(data.weather_risk) : "Unknown";
        const check = data?.weather_feasible === false ? "Conflict" : data?.weather_feasible === true ? "Passed" : "Unknown";
        return `<tr><th scope="row">Day ${p.day} · ${escapeHtml(p.name)}</th><td>${score}</td><td>${check}</td></tr>`;
      }).join("");
      $("#workspace-content").innerHTML = `<div class="route-view" data-evidence-scope="original" data-evidence-plan-id="${escapeHtml(plan.plan_id)}">
        <header class="route-heading"><div><span class="eyebrow">Current trip</span><h2>Weather and route checks</h2>
          <p>Saved scenario data. Values are exposure scores, not probabilities or current forecasts.</p></div>
          <button type="button" class="secondary" id="evidence-back">Back to trip</button></header>
        <article class="evidence-card"><h3>Independent evaluation · ${escapeHtml(result)}</h3>
          <p>${escapeHtml(state.workspace.issue?.summary || "")}</p>
          <p>${durationLabel(planRouteMinutes(plan))} driving · ${weather.known_stop_count}/${weather.stop_count} stops with weather data · Mean exposure ${weather.mean == null ? "unavailable" : weather.mean.toFixed(4)}</p>
          <button type="button" id="evidence-options" class="primary">Compare alternatives</button>
        </article>
        ${visitChecksHtml(plan)}
        <table class="comparison-table weather-stops"><thead><tr><th>Visit</th><th>Exposure</th><th>Weather check</th></tr></thead><tbody>${stops}</tbody></table>
      </div>`;
      $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
      $("#evidence-options").addEventListener("click", () => navigate("/app/compare"));
      return;
    }
    const code = state.session.selected_alternative_id
      ? resolution.code
      : "evidence_option_not_selected";
    $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Structured evidence</span><h2>Evidence unavailable</h2><p>Evidence is shown only for the exact option selected in Compare. No first-option fallback was used.</p></div><button class="secondary" id="evidence-back">Back to Compare</button></header>
      <article class="evidence-card"><h3>Choose a route to review</h3><p>Open Compare, select an option and choose View evidence.</p><details><summary>Technical details</summary><code>${escapeHtml(code)}</code></details></article>
    </div>`;
    $("#evidence-back").addEventListener("click", () => navigate("/app/compare"));
    return;
  }
  const selectedEvidence = resolution.evidence;
  const selectedPlan = resolution.plan;
  const lineage = selectedEvidence ? {
    parent_plan_id: selectedEvidence.parent_plan_id,
    child_plan_id: selectedEvidence.plan_id,
    child_content_hash: selectedEvidence.plan_content_hash,
    diff_id: selectedEvidence.diff_id,
    certificate_id: selectedEvidence.certificate_id,
  } : {};
  const methods = selectedEvidence?.methods || {};
  const certificate = selectedEvidence?.certificate;
  const rawAssessment = proposalMatches ? state.session.proposal?.repair?.plan_assessment
    : state.workspace.plan_assessments?.[selectedPlan.plan_id];
  const assessment = rawAssessment && certificate && selectedEvidence.diff
    ? boundPlanAssessment(rawAssessment, selectedPlan, certificate, selectedEvidence.diff,
      proposalMatches ? state.session.proposal : null) : null;
  const assessmentMetrics = assessment ? (() => {
    const weather = assessment.weather, retained = assessment.preservation, cost = assessment.edit_cost;
    const exposure = value => Number(value.toFixed(4)).toString();
    const edits = selectedEvidence.diff;
    const durationRows = (edits.duration_changes || []).map(row => {
      const before = row.from_minutes ?? row.accounting_from_minutes;
      const previous = before == null ? "Unrecorded" : `${formatMetric(before)} min`;
      return `<dt>${escapeHtml(stopNameForId(row.stop_id, selectedPlan))} · visit</dt>
        <dd>${escapeHtml(previous)} → ${escapeHtml(formatMetric(row.to_minutes))} min</dd>`;
    }).join("");
    const change = weather.comparable
      ? `${weather.mean_change > 0 ? "+" : ""}${exposure(weather.mean_change)} vs parent mean ${exposure(weather.reference_mean)}`
      : "Unavailable; coverage or reference evidence is not comparable";
    return `<dl><dt>Weather exposure</dt><dd>${weather.mean === null ? "Unavailable" : escapeHtml(exposure(weather.mean))} · ${weather.known_stop_count}/${weather.stop_count} stops · ${weather.state}</dd>
      <dt>Exposure mean change</dt><dd>${escapeHtml(change)}</dd>
      <dt>Stop preservation</dt><dd>${retained.preserved_stop_count}/${retained.reference_stop_count} parent stops${retained.rate === null ? "" : ` · ${Math.round(retained.rate * 100)}%`}</dd>
      <dt>Unchanged days</dt><dd>${retained.unchanged_day_count}/${retained.reference_day_count} parent days</dd>
      ${durationRows}
      <dt>Hotel changes</dt><dd>${edits.lodging_changes?.length ?? "Unavailable"}</dd>
      <dt>Weighted edit cost</dt><dd>${escapeHtml(formatMetric(cost.weighted))} points · ${cost.change_count} recorded changes</dd></dl>
      <p>Exposure is the arithmetic mean of per-stop saved scores; it is not duration-weighted. This saved model index is not a probability or current forecast. Incomplete weather coverage has no mean; missing data is not zero. Stop retention allows attribute edits. Cost points are not money.</p>
      <details><summary>Assessment source and change costs</summary><p>Saved plan context; ${assessment.parent_plan_id === assessment.plan_id ? "this plan is its own baseline" : "comparison uses its saved parent at evaluation, including after acceptance"}.</p>
      ${cost.components.length ? `<ul>${cost.components.map(row => `<li>${escapeHtml(row.kind.replaceAll("_", " "))}: ${row.count} changes · ${escapeHtml(formatMetric(row.cost))} points</li>`).join("")}</ul>` : "<p>No recorded changes.</p>"}</details>`;
  })() : "";
  const certVisible = Boolean(certificate);
  const checks = certVisible ? {
    artifact_grounding: certificate.artifact_grounding_status,
    modeled_feasibility: certificate.hard_feasibility_status,
    independent_evaluation: certificate.evaluation_status,
    route_publication_ready: certificate.route_validation?.publication_ready === true ? "Passed" : "Unavailable",
  } : {};
  const routeDescription = selectedPlan ? routeSummaryForPlan(selectedPlan) : "Unavailable";
  const sourceHashCount = Object.keys(selectedEvidence?.source_hashes || {}).length;
  $("#workspace-content").innerHTML = `<div class="route-view" data-evidence-scope="${context?.scope || "selected_option"}" data-evidence-plan-id="${escapeHtml(selectedPlan.plan_id)}" data-plan-content-hash="${escapeHtml(selectedPlan.content_hash)}" data-evaluation-id="${escapeHtml(certificate?.certificate_id || "")}">
    <header class="route-heading"><div><span class="eyebrow">Structured evidence</span><h2>Evidence and lineage</h2><p>Check the saved route, weather coverage and evaluation for this itinerary.</p></div><button class="secondary" id="evidence-back">Back to trip</button></header>
    ${visitChecksHtml(selectedPlan)}
    <div class="evidence-grid">
      <article class="evidence-card"><h3>1 · Eligibility and certificate</h3>
        <p><strong>${escapeHtml(selectedAlternative?.method_label || "Registered repair")}</strong></p>
        <span class="status-pill ${certificate?.evaluation_status === "PASSED" ? "success" : "warning"}">${certVisible ? escapeHtml(certificate.evaluation_status) : "Certificate unavailable"}</span>
        <p>${certVisible ? `This plan is ${escapeHtml(certificate.comparison_eligibility)} with ${escapeHtml(certificate.route_validation?.road_validated_leg_count ?? "Unavailable")}/${escapeHtml(certificate.route_validation?.required_leg_count ?? "Unavailable")} road-validated legs.` : "No exact certificate is available for this selected plan and content hash."}</p>
      </article>
      <article class="evidence-card"><h3>2 · Policy and modeled-feasibility checks</h3><dl>${objectDl(checks)}</dl></article>
      <article class="evidence-card"><h3>3 · Route and source evidence</h3>
        <p>${escapeHtml(routeDescription)}</p>
        <p>${sourceHashCount || "No"} selected-plan source hashes are available.</p>
        ${proposalMatches ? '<p class="truth-note">This is evaluated preview evidence, not an accepted change. Explicit acceptance persists the child and its lineage.</p>' : context?.scope === "accepted" ? '<p class="truth-note">This is the persisted accepted itinerary, with its exact inspected certificate and parent-child diff. It is not a new preview.</p>' : '<button class="download-link" id="evidence-download" type="button">Download selected-plan evidence</button>'}
      </article>
      <article class="evidence-card"><h3>4 · Requested and executed methods</h3>
        <details open><summary>Requested methods</summary><p>${escapeHtml((methods.requested || []).join(", ") || "Unavailable")}</p></details>
        <details><summary>Executed methods</summary><p>${escapeHtml((methods.executed || []).join(", ") || "Unavailable")}</p></details>
      </article>
      <article class="evidence-card"><h3>5 · Technical lineage</h3><dl>${objectDl(lineage)}</dl></article>
      <article class="evidence-card"><h3>6 · Exact selected-plan metrics</h3>${assessmentMetrics || `<p>${rawAssessment ? "Assessment identity or accounting does not match this selected plan." : "No assessment is supplied; existing certificate metrics follow."}</p>`}
        ${assessment ? `<details><summary>Evaluator certificate metrics</summary><dl>${objectDl(certificate?.metrics || {})}</dl></details>` : `<dl>${objectDl(certificate?.metrics || {})}</dl>`}<p>Values belong to this exact selected plan; comparisons retain the saved parent reference.</p></article>
    </div>
  </div>`;
  $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
  const runId = state.session.run_id;
  $("#evidence-download")?.addEventListener("click", event => downloadEvidenceBundle(runId, selectedAlternative.plan_id, event.currentTarget));
}

function renderRepairHistory() {
  const proposal = state.session.proposal;
  const hasDraft = state.session.draft.length > 0;
  const canUndo = !proposal && !hasDraft && acceptedChangeCanBeUndone();
  const action = proposal ? "Review on map" : hasDraft ? "See changes on trip"
    : canUndo ? "Undo last accepted change" : "Open Copilot";
  const nextStep = hasDraft ? "Run Preview to check the route, schedule and saved weather."
    : canUndo ? "Your changes are saved. We’ll ask before restoring the previous trip."
      : "Ask about a day, adjust a visit or compare a weather alternative.";
  $("#workspace-content").innerHTML = `<div class="route-view">
    <header class="route-heading"><div><span class="eyebrow">Your changes</span><h2>Drafts and history</h2>
      <p>${state.session.draft.length ? "Preview the changes together. Your current trip stays in place until you confirm." : "Your draft is empty. Select a stop on the map or ask Copilot to change your trip."}</p></div>
      <button class="secondary" id="repairs-back">Back to trip</button></header>
    <div class="evidence-grid">
      <article class="evidence-card"><h3>${proposal ? "Latest check" : "Next step"}</h3>
        <p>${escapeHtml(proposal?.message || nextStep)}</p>
        ${currentUnsafeStopFixes().length ? `<button type="button" class="primary" data-unsafe-stop-fix>${escapeHtml(unsafeStopFixLabel(currentUnsafeStopFixes()))}</button>` : ""}
        <button type="button" class="secondary" id="repairs-action">${action}</button>
      </article>
      <article class="evidence-card"><h3>Draft changes</h3>${state.session.draft.length ? `<ol class="draft-list">${state.session.draft.map(op => `<li><strong>${escapeHtml(operationDisplayName(op.type))}</strong> · ${escapeHtml(draftTargetLabel(op))}</li>`).join("")}</ol>` : "<p>No changes staged.</p>"}
        <details><summary>Saved trip reference</summary><p>Revision ${state.session.revision} · <code>${escapeHtml(state.session.accepted_plan_id)}</code></p></details>
      </article>
    </div>
  </div>`;
  $("#repairs-action").addEventListener("click", () => {
    if (proposal || state.session.draft.length) navigate("/app/itinerary");
    else if (canUndo) void undoLastAcceptedChange();
    else $("#open-copilot").click();
  });
  $("#repairs-back").addEventListener("click", () => navigate("/app/itinerary"));
}

function optionsHtml(values, selected = null, { protectedValues = [], labels = {} } = {}) {
  return values.map((value) => {
    const isProtected = protectedValues.includes(value);
    const label = labels[value] || humanLabel(value);
    return `<option value="${escapeHtml(value)}" ${value === selected ? "selected" : ""} ${isProtected ? "disabled" : ""}>${escapeHtml(label)}${isProtected ? " · permission required" : ""}</option>`;
  }).join("");
}

function durationModeSemantics(mode) {
  const capability = typedEditCapability("set_stop_duration");
  if (!capability
      || !Array.isArray(capability.supported_evaluated_modes)
      || !Array.isArray(capability.draft_only_modes)
      || !TYPED_EDIT_VOCABULARIES.duration_modes.includes(mode)) return null;
  if (capability.supported_evaluated_modes.includes(mode)) {
    return { feedback_tier: "evaluated", blocking_code: null };
  }
  if (capability.draft_only_modes.includes(mode)) {
    return {
      feedback_tier: "draft_only",
      blocking_code: capability.unsupported_mode_blocking_code,
    };
  }
  return null;
}

function durationModeOptionsHtml(selected = "exact") {
  const labels = Object.fromEntries(TYPED_EDIT_VOCABULARIES.duration_modes.map((mode) => {
    const semantics = durationModeSemantics(mode);
    const suffix = semantics?.feedback_tier === "evaluated" ? "evaluated preview" : "draft only";
    return [mode, `${humanLabel(mode)} · ${suffix}`];
  }));
  return optionsHtml(TYPED_EDIT_VOCABULARIES.duration_modes, selected, { labels });
}

function durationCapabilityNote(mode) {
  const semantics = durationModeSemantics(mode);
  if (!semantics) {
    return '<p class="typed-capability-note is-blocked" data-duration-capability-note>Duration capability unavailable. Restart the local product.</p>';
  }
  if (semantics.feedback_tier === "evaluated") {
    return `<p class="typed-capability-note is-evaluated" data-duration-capability-note>Use 15–480 minutes in 15-minute steps. Preview checks the resulting schedule.</p>`;
  }
  return `<p class="typed-capability-note is-draft-only" data-duration-capability-note>This duration mode remains draft only; full evaluation is unavailable (${escapeHtml(humanLabel(semantics.blocking_code))}).</p>`;
}

function roleSemantics(role) {
  const capability = typedEditCapability("set_stop_role");
  if (!capability || !TYPED_EDIT_VOCABULARIES.stop_roles.includes(role)) return null;
  if (capability.supported_evaluated_roles.includes(role)) {
    return { feedback_tier: "evaluated", blocking_code: null };
  }
  if (capability.draft_only_roles.includes(role)) {
    return { feedback_tier: "draft_only", blocking_code: capability.unsupported_role_blocking_code };
  }
  return null;
}

function roleOptionsHtml(selected = null) {
  const placeholder = '<option value="" disabled selected>Unavailable — choose a trip role</option>';
  const labels = Object.fromEntries(TYPED_EDIT_VOCABULARIES.stop_roles.map((role) => [
    role,
    `${humanLabel(role)} · ${roleSemantics(role)?.feedback_tier === "evaluated" ? "evaluated preview" : "draft only"}`,
  ]));
  return `${selected === null ? placeholder : ""}${optionsHtml(
    TYPED_EDIT_VOCABULARIES.stop_roles, selected, { labels },
  )}`;
}

function roleCapabilityNote(role) {
  const semantics = roleSemantics(role);
  if (role === "") {
    return '<p class="typed-capability-note" data-role-capability-note>Leave this blank to change only the day or visit time.</p>';
  }
  if (!semantics) {
    return '<p class="typed-capability-note is-blocked" data-role-capability-note>Role capability unavailable. Restart the local product.</p>';
  }
  if (semantics.feedback_tier === "evaluated") {
    if (ENDPOINT_STOP_ROLES.includes(role)) {
      return '<p class="typed-capability-note is-evaluated" data-role-capability-note>This global trip endpoint requires an evaluated route preview. Origin is first on the first trip day; destination is last on the last trip day. Clear the previous endpoint role in the same draft before replacing it.</p>';
    }
    return '<p class="typed-capability-note is-evaluated" data-role-capability-note>This trip-specific user-declared use is evaluated-preview capable. Place identity and categories stay unchanged; semantic fit and recommendation remain Unavailable.</p>';
  }
  return `<p class="typed-capability-note is-draft-only" data-role-capability-note>This structural role remains draft only; evaluated repair is unavailable (${escapeHtml(humanLabel(semantics.blocking_code))}).</p>`;
}

// The typed day form stages the evaluated cross-day move when the server keeps
// set_stop_day draft-only, so the visible "Move to day" control is never a dead end.
function dayEditType() {
  return typedEditCapability("set_stop_day")?.enabled !== true && operationEnabled("move_day")
    ? "move_day"
    : "set_stop_day";
}

function typedCapabilityNote(type) {
  const capability = typedEditCapability(type);
  if (!capability) return '<p class="typed-capability-note is-blocked">Capability contract unavailable. Restart the local product.</p>';
  if (!capability.enabled) {
    return `<p class="typed-capability-note is-blocked">Unavailable: ${escapeHtml(humanLabel(capability.blocking_code))}.</p>`;
  }
  if (capability.feedback_tier === "evaluated"
      && capability.preview_executable === true
      && capability.evaluated_repair === true) {
    return '<p class="typed-capability-note is-evaluated">Evaluated-preview capable after server validation.</p>';
  }
  return `<p class="typed-capability-note is-draft-only">Draft only; full evaluation is not supported for this edit${capability.blocking_code ? ` (${escapeHtml(humanLabel(capability.blocking_code))})` : ""}.</p>`;
}

function typedDurationFields(prefix, mode = "exact", current = null) {
  const enabled = {
    preferred: ["exact", "preferred"].includes(mode),
    minimum: ["minimum", "range"].includes(mode),
    maximum: ["maximum", "range"].includes(mode),
  };
  const row = (field, label) => `<label data-duration-field="${field}" ${enabled[field] ? "" : "hidden"}>${label}
    <input name="${prefix}-${field}" type="number" min="15" max="480" step="15" ${enabled[field] ? "required" : "disabled"}
      ${mode === "exact" && field === "preferred" && Number.isInteger(current) ? `value="${current}"` : ""}>
  </label>`;
  return `${row("preferred", mode === "exact" ? "Exact visit minutes" : "Preferred visit minutes")}
    ${row("minimum", "Minimum visit minutes")}${row("maximum", "Maximum visit minutes")}`;
}

function typedImpactSummaryHtml() {
  if (state.typedImpact.status === "idle" && !state.session.draft.length) {
    return '<section class="typed-impact"><p>The active draft is empty.</p></section>';
  }
  if (state.typedImpact.status === "loading") return '<section class="typed-impact" role="status"><strong>Checking draft impact…</strong></section>';
  const response = state.typedImpact.response;
  if (!response) {
    return `<section class="typed-impact is-blocked" role="status"><strong>Draft impact unavailable</strong><p>${escapeHtml(state.typedImpact.error || "The server-owned impact preview has not loaded.")}</p><button type="button" class="secondary" data-retry-draft-impact>Retry draft impact check</button></section>`;
  }
  const summary = response.summary;
  const rows = response.operations.map((row) => `<li><strong>${escapeHtml(operationDisplayName(row.type))}</strong>
    <span>${row.feedback_tier === "evaluated" ? "Evaluated-preview capable" : "Draft only; not evaluated"} · ${escapeHtml(row.changed_attributes.map(humanLabel).join(", ") || "No changed attributes reported")}</span></li>`).join("");
  const blockers = summary.blocking_codes.length
    ? `<p class="typed-impact-blocker"><strong>Preview blocked:</strong> ${escapeHtml(summary.blocking_codes.map(humanLabel).join(", "))}. Undo or revise the conflicting draft before evaluation.</p>`
    : "";
  return `<section class="typed-impact" aria-labelledby="typed-impact-title">
    <h3 id="typed-impact-title">Draft impact</h3>
    <p><strong>${summary.operation_count}</strong> operation${summary.operation_count === 1 ? "" : "s"} · ${summary.evaluated_executable_count} evaluated-preview capable · ${summary.draft_only_count} draft only.</p>
    ${rows ? `<ul>${rows}</ul>` : "<p>The active draft is empty.</p>"}
    ${blockers}
    <p class="truth-note">Not certified. The accepted parent remains unchanged.</p>
  </section>`;
}

function stopTypedEditorHtml(stop, properties) {
  const contract = typedEditContract();
  if (!contract) return '<p class="typed-editor-recovery">Typed editing is unavailable because the capability contract is invalid. Restart the local product.</p>';
  const vocab = contract.vocabularies;
  const currentDay = Number(properties?.day || stop.day || state.session.selected_day || 1);
  const windowRule = properties?.time_window_constraint;
  const timedVenue = properties?.place_categories?.includes("place_of_worship");
  const stagedTime = state.session.draft?.some(op => op.target === stop.id && op.type === "set_stop_duration");
  const currentOrder = Number.isInteger(properties?.sequence_index)
    ? Math.max(0, properties.sequence_index - 1)
    : 0;
  // Count the accepted plan's stops: the order form edits the accepted day, and
  // the workspace timeline still describes the original trip after an accept.
  const acceptedStops = acceptedPlan(activeGeography())?.stops?.features;
  const currentDayStopCount = Array.isArray(acceptedStops)
    ? acceptedStops.filter((feature) => Number(feature.properties?.day) === currentDay).length
    : state.workspace.timeline.find((day) => day.day === currentDay)?.stops?.length || 0;
  const commitmentCapability = typedEditCapability("set_stop_commitment");
  const attributeCapability = typedEditCapability("set_attribute_constraint");
  return `<div class="typed-editor" data-editor-kind="stop">
    <header class="typed-editor-heading"><div><span class="eyebrow">Day ${currentDay}${Number.isFinite(properties?.visit_duration_minutes) ? ` · ${properties.visit_duration_minutes} min planned` : ""}</span><h3>${escapeHtml(stop.name)}</h3></div>
      ${state.session.draft?.length ? '<span class="status-pill warning">Draft, not accepted</span>' : ""}</header>
    <p>Make a change, then preview the route. Your trip stays the same until you confirm.</p>
    <details class="edit-info"><summary>How drafts work</summary>
      <p>Each save appends exactly one server-validated operation. Draft-only edits cannot be previewed.</p>
      <p class="truth-note" data-combination-policy>Preview repair evaluates the complete supported draft as one proposed itinerary. Conflicting or draft-only changes block preview. Protected rules still apply.</p>
    </details>
    <details ${timedVenue || stagedTime ? "" : "open"}><summary>Role, day, and order</summary>
      <form class="typed-operation-form" data-typed-operation="set_stop_role">
        <label>Itinerary role<select name="role" data-role-select required>${roleOptionsHtml(properties?.itinerary_role ?? null)}</select></label>
        <div class="field-help">Choose how you’ll use this stop. Changing the start or end of the trip requires a new route check.
          <details><summary>What changes with a role?</summary><p>A visit role is a trip-specific user-declared use. It does not change the PlaceEntity identity or categories, route or schedule.</p></details></div>
        ${roleCapabilityNote(properties?.itinerary_role ?? "")}<button type="submit">Save role draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="${dayEditType()}" data-current-day="${currentDay}">
        <label>Move to day<select name="day">${(state.acceptedTimeline || state.workspace.timeline).map((day) => `<option value="${day.day}" ${day.day === currentDay ? "selected" : ""}>Day ${day.day}</option>`).join("")}</select></label>
        <p class="field-help">This visit moves to the end of the chosen day. Preview checks the new drive and the rest of your trip.</p>
        ${typedCapabilityNote("set_stop_day")}<button type="submit">Save day draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_stop_order">
        <input name="day" type="hidden" value="${currentDay}">
        <div class="typed-inline-fields"><span class="typed-readonly-value"><small>Accepted day</small><strong>Day ${currentDay}</strong></span>
          <label>Position in Day ${currentDay}<select name="sequence_position">${Array.from(
    { length: currentDayStopCount },
    (_, index) => `<option value="${index + 1}" ${index === currentOrder ? "selected" : ""}>${index + 1}${index === 0 ? " · first" : ""}</option>`,
  ).join("")}</select><small>Positions are shown starting at 1. This reorders only within the accepted day.</small></label></div>
        ${typedCapabilityNote("set_stop_order")}<button type="submit" ${currentDayStopCount > 1 ? "" : 'disabled title="This accepted day has only one stop, so no different order exists"'}>Save order draft</button>
      </form>
    </details>
    <details ${timedVenue ? "open" : ""}><summary>Duration and time window</summary>
      ${timedVenue ? '<p class="field-help">These are your travel plans. Confirm visitor access and service times with the venue.</p>' : ""}
      <form class="typed-operation-form" data-typed-operation="set_stop_duration">
        <label>Duration rule<select name="duration_mode" data-duration-mode>${durationModeOptionsHtml("exact")}</select></label>
        <div data-duration-fields>${typedDurationFields("duration", "exact", properties?.visit_duration_minutes)}</div>
        ${durationCapabilityNote("exact")}<button type="submit">Use this duration</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_stop_time_window">
        <div class="typed-inline-fields"><label>${timedVenue ? "Earliest visit start" : "Earliest service admission"}<input name="earliest_arrival" type="time" value="${escapeHtml(windowRule?.earliest_arrival || "")}" aria-describedby="time-window-help"></label>
          <label>Latest departure after visit<input name="latest_departure" type="time" value="${escapeHtml(windowRule?.latest_departure || "")}" aria-describedby="time-window-help"></label></div>
        <div class="field-help" id="time-window-help">Set a start time, a departure deadline or both. Use local time on the same day.
          <details><summary>How timing works</summary><p>Raw road arrival may be earlier. Your visit waits until the start time and must end by the departure deadline. This is separate from place opening hours and is not a latest-start rule. Cross-midnight windows are not supported.</p></details></div>
        ${typedCapabilityNote("set_stop_time_window")}<button type="submit">Save time-window draft</button>
      </form>
    </details>
    <details><summary>Commitment and attribute constraints</summary>
      <form class="typed-operation-form" data-typed-operation="set_stop_commitment">
        <label>Commitment strength<select name="strength">${optionsHtml(vocab.commitment_strengths, "prefer_keep", { protectedValues: commitmentCapability.protected_strengths })}</select></label>
        <label>Scope lifetime<select name="scope_lifetime">${optionsHtml(vocab.scope_lifetimes, "current_repair_session")}</select></label>
        <p class="field-help">Must keep and Booked require a later explicit permission flow and cannot be selected here.</p>
        ${typedCapabilityNote("set_stop_commitment")}<button type="submit">Save commitment draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_attribute_constraint">
        <label>Attribute<select name="attribute" data-attribute-kind>${optionsHtml(vocab.attributes, "existence")}</select></label>
        <div data-attribute-value></div>
        <label>Strength<select name="strength">${optionsHtml(vocab.commitment_strengths, "prefer_keep", { protectedValues: attributeCapability.protected_strengths })}</select></label>
        <label>Scope lifetime<select name="scope_lifetime">${optionsHtml(vocab.scope_lifetimes, "current_repair_session")}</select></label>
        ${typedCapabilityNote("set_attribute_constraint")}<button type="submit">Save attribute constraint</button>
      </form>
    </details>
    ${typedImpactSummaryHtml()}
  </div>`;
}

function routeTypedEditorHtml(routeProperties, routePlan) {
  const contract = typedEditContract();
  if (!contract) return '<p class="typed-editor-recovery">Typed route editing is unavailable because the capability contract is invalid. Restart the local product.</p>';
  const names = routeNamePair(routeProperties, routePlan);
  const issueCapability = typedEditCapability("report_route_issue");
  const preferenceCapability = typedEditCapability("change_route_preference");
  return `<div class="typed-editor" data-editor-kind="route">
    <header class="typed-editor-heading"><div><span class="eyebrow">Router-owned segment</span><h3>${escapeHtml(names.origin)} → ${escapeHtml(names.destination)}</h3></div><span class="status-pill success">Road evidence</span></header>
    <p>The route geometry is not freehand-editable. A report is a typed draft instruction and does not itself claim a closure or a feasible reroute.</p>
    <form class="typed-operation-form" data-typed-operation="report_route_issue">
      <label>Issue type<select name="issue_type">${optionsHtml(contract.vocabularies.route_issue_types, "suspected_closure")}</select></label>
      <label>Optional note<textarea name="note" maxlength="500" rows="3" placeholder="Describe what you observed; do not paste credentials or private data."></textarea></label>
      ${typedCapabilityNote("report_route_issue")}<button type="submit" ${issueCapability.enabled ? "" : "disabled"}>Add route issue draft</button>
    </form>
    <section class="disabled-capability" aria-label="Unavailable route preference editing">
      <h4>Route preference</h4><p>${escapeHtml(humanLabel(preferenceCapability.blocking_code))}. No simulated scenic, toll, highway, or mode change is applied.</p>
      <button type="button" disabled data-icon="route-preference">Change route preference</button>
    </section>
    ${typedImpactSummaryHtml()}
  </div>`;
}

function typedEditSurfaceHtml() {
  const geography = activeGeography();
  if (state.mapInteraction.selectionKind === "route_leg") {
    const routePlan = acceptedPlan(geography);
    const routeFeature = selectedAcceptedRouteFeature(geography);
    return routeFeature ? routeTypedEditorHtml(routeFeature.properties, routePlan)
      : '<p class="typed-editor-recovery">Select a road-validated route leg from the accepted plan. Repair-preview route legs cannot be edited in place.</p>';
  }
  const stop = findSelectedStop();
  const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
  const feature = selectedAcceptedStopFeature(geography);
  if (stop && feature && parentTargets.has(stop.id)) {
    return stopTypedEditorHtml(stop, feature.properties || {});
  }
  return '<p class="typed-editor-recovery">Select an accepted-plan stop or a road-validated route leg. Repair-preview markers cannot be edited in place.</p>';
}

function renderAttributeValueEditor(form) {
  const container = form.querySelector("[data-attribute-value]");
  const attribute = form.elements.attribute.value;
  const dayOptions = (state.acceptedTimeline || state.workspace.timeline).map(
    (day) => `<option value="${day.day}">Day ${day.day}</option>`,
  ).join("");
  if (attribute === "existence") {
    container.innerHTML = '<label class="typed-checkbox"><input name="attribute_existence" type="checkbox" checked> Keep this stop in the itinerary</label>';
  } else if (attribute === "day") {
    container.innerHTML = `<label>Required day<select name="attribute_day">${dayOptions}</select></label>`;
  } else if (attribute === "duration") {
    container.innerHTML = `<label>Duration rule<select name="attribute_duration_mode" data-duration-mode>${optionsHtml(TYPED_EDIT_VOCABULARIES.duration_modes, "exact")}</select></label>
      <div data-duration-fields>${typedDurationFields("attribute-duration", "exact")}</div>`;
  } else if (attribute === "sequence_order") {
    container.innerHTML = `<div class="typed-inline-fields"><label>Day<select name="attribute_order_day">${dayOptions}</select></label>
      <label>Position in day<input name="attribute_sequence_index" type="number" min="0" max="63" value="0" required></label></div>`;
  } else if (attribute === "role") {
    container.innerHTML = `<label>Required role<select name="attribute_role">${optionsHtml(TYPED_EDIT_VOCABULARIES.stop_roles, "attraction")}</select></label>`;
  } else {
    container.innerHTML = '<p class="typed-editor-recovery">Unsupported attribute. No draft can be added.</p>';
  }
  bindDurationModeSelects(form);
}

function bindDurationModeSelects(root) {
  root.querySelectorAll("[data-duration-mode]").forEach((select) => {
    if (select.dataset.bound === "true") return;
    select.dataset.bound = "true";
    select.addEventListener("change", () => {
      const fields = select.parentElement.nextElementSibling;
      const prefix = select.name === "attribute_duration_mode" ? "attribute-duration" : "duration";
      fields.innerHTML = typedDurationFields(prefix, select.value);
      if (select.name === "duration_mode") {
        const note = select.form?.querySelector("[data-duration-capability-note]");
        if (note) note.outerHTML = durationCapabilityNote(select.value);
      }
    });
  });
}

function bindRoleSelects(root) {
  root.querySelectorAll("[data-role-select]").forEach((select) => {
    if (select.dataset.bound === "true") return;
    select.dataset.bound = "true";
    select.addEventListener("change", () => {
      const note = select.form?.querySelector("[data-role-capability-note]");
      if (note) note.outerHTML = roleCapabilityNote(select.value);
    });
  });
}

function durationPayload(form, modeName, prefix) {
  const mode = form.elements[modeName]?.value;
  if (!TYPED_EDIT_VOCABULARIES.duration_modes.includes(mode)) return null;
  const numberOrNull = (name) => {
    const input = form.elements[name];
    if (!input || input.disabled || input.value === "") return null;
    const value = Number(input.value);
    return Number.isInteger(value) && value >= 15 && value <= 480 ? value : Number.NaN;
  };
  const preferred = numberOrNull(`${prefix}-preferred`);
  const minimum = numberOrNull(`${prefix}-minimum`);
  const maximum = numberOrNull(`${prefix}-maximum`);
  if ([preferred, minimum, maximum].some(Number.isNaN)) return null;
  if (["exact", "preferred"].includes(mode) && preferred === null) return null;
  if (mode === "minimum" && minimum === null) return null;
  if (mode === "maximum" && maximum === null) return null;
  if (mode === "range" && (minimum === null || maximum === null || minimum > maximum)) return null;
  if (mode === "exact") {
    return {
      mode,
      preferred_minutes: preferred,
      minimum_minutes: preferred,
      maximum_minutes: preferred,
    };
  }
  return {
    mode,
    preferred_minutes: preferred,
    minimum_minutes: minimum,
    maximum_minutes: maximum,
  };
}

function typedOperationParameters(form, type) {
  if (type === "set_stop_role") {
    const role = form.elements.role.value;
    return TYPED_EDIT_VOCABULARIES.stop_roles.includes(role) ? { role } : null;
  }
  if (type === "set_stop_day" || type === "move_day") return { day: Number(form.elements.day.value) };
  if (type === "set_stop_order") return {
    day: Number(form.elements.day.value),
    sequence_index: Number(form.elements.sequence_position.value) - 1,
  };
  if (type === "set_stop_duration") {
    const duration = durationPayload(form, "duration_mode", "duration");
    return duration ? { duration } : null;
  }
  if (type === "set_stop_time_window") {
    const earliest = form.elements.earliest_arrival.value || null;
    const latest = form.elements.latest_departure.value || null;
    return canonicalTimeWindowParameters({ earliest_arrival: earliest, latest_departure: latest });
  }
  if (type === "set_stop_commitment") return {
    strength: form.elements.strength.value,
    scope_lifetime: form.elements.scope_lifetime.value,
  };
  if (type === "set_attribute_constraint") {
    const attribute = form.elements.attribute.value;
    let value = null;
    if (attribute === "existence") value = form.elements.attribute_existence.checked;
    if (attribute === "day") value = Number(form.elements.attribute_day.value);
    if (attribute === "duration") value = durationPayload(form, "attribute_duration_mode", "attribute-duration");
    if (attribute === "sequence_order") value = {
      day: Number(form.elements.attribute_order_day.value),
      sequence_index: Number(form.elements.attribute_sequence_index.value),
    };
    if (attribute === "role") value = form.elements.attribute_role.value;
    if (value === null) return null;
    return {
      attribute,
      strength: form.elements.strength.value,
      value,
      scope_lifetime: form.elements.scope_lifetime.value,
    };
  }
  if (type === "report_route_issue") {
    const routeLegId = state.mapInteraction.selectedRouteLeg?.route_leg_id;
    if (!routeLegId) return null;
    return {
      route_leg_id: routeLegId,
      issue_type: form.elements.issue_type.value,
      note: form.elements.note.value.trim() || null,
    };
  }
  return null;
}

async function submitTypedOperation(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const type = form.dataset.typedOperation;
  const capability = type === "move_day" ? { enabled: operationEnabled("move_day") } : typedEditCapability(type);
  if (!capability?.enabled) {
    toast(`This edit is unavailable: ${humanLabel(capability?.blocking_code)}.`, true);
    return;
  }
  const geography = activeGeography();
  if (type === "report_route_issue" && !selectedAcceptedRouteFeature(geography)) {
    toast("Select a route leg from the accepted plan. No draft was added.", true);
    return;
  }
  if (type !== "report_route_issue" && !selectedAcceptedStopFeature(geography)) {
    toast("Select a stop from the accepted plan. No draft was added.", true);
    return;
  }
  const parameters = typedOperationParameters(form, type);
  if (!parameters) {
    toast("Review the typed values. No draft was added.", true);
    return;
  }
  if ((type === "set_stop_day" || type === "move_day") && parameters.day === Number(form.dataset.currentDay)) {
    toast("Choose a different day. No draft was added.", true);
    return;
  }
  const target = type === "report_route_issue"
    ? state.mapInteraction.selectedRouteLeg?.route_leg_id
    : state.session.selected_stop_id;
  await addDraft(type, parameters, target, "map");
}

function bindTypedEditSurface() {
  const surface = $("#typed-edit-surface");
  if (!surface) return;
  surface.querySelector("[data-retry-draft-impact]")?.addEventListener("click", async () => {
    if (state.typedImpact.status === "loading") return;
    const pending = loadDraftImpactPreview({ render: false });
    const request = state.typedImpact.request;
    renderAll();
    refreshMapEditDialog();
    await pending;
    if (!draftImpactRequestIsCurrent(request)) return;
    renderAll();
    if ($("#map-edit-dialog").open) refreshMapEditDialog();
  });
  surface.querySelectorAll(".typed-operation-form").forEach((form) => {
    form.addEventListener("submit", submitTypedOperation);
    const type = form.dataset.typedOperation;
    const submit = form.querySelector('button[type="submit"]');
    if (!submit) return;
    const intrinsicDisabled = submit.disabled
      || !(type === "move_day" ? operationEnabled("move_day") : typedEditCapability(type)?.enabled);
    const originalTitle = submit.title;
    const updateCombination = () => {
      const parameters = type === "set_stop_duration" ? { duration: { mode: form.elements.duration_mode?.value } } : {};
      const blocker = draftCombinationBlocker([...state.session.draft, { type, parameters }]);
      submit.disabled = intrinsicDisabled || Boolean(blocker);
      submit.title = blocker ? "This edit cannot be combined with the staged draft. Preview and accept, or undo, the current edit first."
        : originalTitle;
      if (blocker) form.dataset.combinationBlockingCode = blocker;
      else delete form.dataset.combinationBlockingCode;
    };
    form.addEventListener("change", updateCombination);
    updateCombination();
  });
  const attributeForm = surface.querySelector('[data-typed-operation="set_attribute_constraint"]');
  if (attributeForm) {
    renderAttributeValueEditor(attributeForm);
    attributeForm.elements.attribute.addEventListener("change", () => renderAttributeValueEditor(attributeForm));
  }
  bindDurationModeSelects(surface);
  bindRoleSelects(surface);
}

async function updateSelection(patch) {
  if (state.workspaceConflict || state.workspaceSyncPending) return false;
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

function operationEnabled(type) {
  return state.workspace.draft_capabilities?.operations?.[type]?.enabled === true;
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
    if (render) renderAll();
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
    if (render && !reviewingTrip) renderAll();
    return normalized;
  } catch (error) {
    if (!draftImpactRequestIsCurrent(request)) return null;
    state.typedImpact.status = "failed";
    state.typedImpact.response = null;
    state.typedImpact.error = error.message;
    if (render) renderAll();
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

function canRunEvaluatedPreview() {
  const response = state.typedImpact.response;
  return response?.session_revision === state.session?.revision
    && response?.summary?.can_run_evaluated_preview === true;
}

function selectContext(patch) {
  const sessionId = state.session?.session_id;
  const previous = pendingSelection || Promise.resolve();
  // Resolve defaults and the revision only after earlier selection writes finish.
  const request = previous.catch(() => false).then(() => state.session?.session_id === sessionId
    ? updateSelection({ ...patch }) : false);
  pendingSelection = request;
  updateAcceptanceControl();
  return request.finally(() => {
    if (pendingSelection === request) pendingSelection = null;
    updateAcceptanceControl();
    scheduleInterestRefresh();
  });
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

async function fetchInterestRegions(options = {}) {
  const refreshPlaces = options?.refreshPlaces === true;
  if (interestRefreshRunning) {
    // Newer settings replace the running request: cancel it quietly, then
    // load again with the latest settings when it ends.
    const view = state.interestRegions;
    view.enabled = true;
    view.queuedRefresh = {refreshPlaces: refreshPlaces || view.queuedRefresh?.refreshPlaces === true};
    view.generation += 1;
    view.controller?.abort();
    return false;
  }
  interestRefreshRunning = true;
  state.interestRegions.enabled = true;
  state.interestRegions.queuedRefresh = null;
  const originSession = state.session.session_id;
  const originRevision = state.session.revision;
  clearTimeout(interestRefreshTimer);
  try {
    const request = loadInterestRegions({refreshPlaces});
    const generation = state.interestRegions.generation;
    const loaded = await request;
    // A date or stop change cancels the old request before its new revision
    // arrives. Leave the reset layer idle so the new selection can load.
    if (!loaded && state.interestRegions.generation === generation && !state.interestRegions.queuedRefresh && state.interestRegions.enabled
        && ["idle", "loading"].includes(state.interestRegions.status)) {
      const changed = state.session.session_id !== originSession || state.session.revision !== originRevision;
      state.interestRegions.status = changed ? "idle" : "failed";
      state.interestRegions.error = changed ? null : "Choose an available day or retry the interest region.";
      if (state.route === "/app/map") renderMap();
    }
    return loaded;
  }
  finally {
    interestRefreshRunning = false;
    const queued = state.interestRegions.queuedRefresh;
    state.interestRegions.queuedRefresh = null;
    if (queued && state.interestRegions.enabled && state.route === "/app/map") void fetchInterestRegions(queued);
    else {
      // The queued load was cancelled (layer hidden or map left). Settle the
      // aborted request's "loading" state so the next map visit loads again.
      if (queued && state.interestRegions.status === "loading") state.interestRegions.status = "idle";
      scheduleInterestRefresh();
    }
  }
}

async function loadInterestRegions({refreshPlaces = false} = {}) {
  if (pendingSelection && !(await pendingSelection)) {
    toast("Selection could not be updated. Interest estimates were not requested.", true);
    return false;
  }
  const displayed = activeRenderPlan();
  const parent = acceptedPlan(activeGeography());
  if (!displayed || !parent) return false;
  const stops = displayed.stops?.features?.filter(feature => feature.properties.day === state.session.selected_day) || [];
  // The last visit can be skipped while the drive between hotels remains.
  // Nearby searches require a visit as their center, even on a valid route.
  const view = state.interestRegions;
  if (!view.enabled) return false;
  if (Array.isArray(displayed.stops?.features) && !stops.length) {
    resetInterestRegions();
    view.status = "empty_day";
    if (state.route === "/app/map") renderMap();
    return false;
  }
  const focusedStopId = stops.find(feature => feature.properties.stop_id === state.session.selected_stop_id)?.properties.stop_id
    || stops.find(feature => feature.properties.stop_id === state.interestRegions.focusStopId)?.properties.stop_id;
  const route = interestRouteForDay(displayed);
  if (!route) {
    toast("No road-validated route is available for this day. Choose another day to explore interest.", true);
    return false;
  }
  // Restore an explicit saved leg for the inspector. An automatic exploration
  // leg stays local to the lookup so the traveler's stop selection survives.
  if (route.route_leg_id === state.session.selected_segment_id && !state.mapInteraction.selectedRouteLeg) {
    state.mapInteraction.selectedRouteLeg = { ...route, plan_id: displayed.plan_id };
  }
  view.radiusKm ??= 5;
  view.focusStopId = focusedStopId || stops.find(feature => feature.properties.stop_id === route.destination_id)?.properties.stop_id
    || stops[0]?.properties.stop_id || null;
  view.controller?.abort();
  const controller = new AbortController();
  const generation = ++view.generation;
  const expected = {sessionId: state.session.session_id, revision: state.session.revision,
    planId: parent.plan_id, planHash: parent.content_hash, day: route.day,
    explorationPlanId: displayed.plan_id, explorationPlanHash: displayed.content_hash,
    routeLegId: route.route_leg_id, naturePreference: view.naturePreference,
    focusStopId: view.focusStopId, radiusKm: view.radiusKm, searchArea: view.searchArea,
    replacementTargetId: displayed.plan_id === state.session.accepted_plan_id ? state.poiDiscovery.replacementTargetId : null};
  view.controller = controller; view.status = "loading"; view.response = null; view.error = null;
  saveInterestPreferences();
  const query = new URLSearchParams({expected_revision: String(expected.revision), day: String(expected.day),
    route_leg_id: expected.routeLegId, nature_preference: String(expected.naturePreference),
    plan_id: expected.explorationPlanId,
    max_detour_minutes: String(state.poiDiscovery.maxDetourMinutes)});
  query.set("radius_km", String(expected.radiusKm));
  query.set("search_area", expected.searchArea);
  if (refreshPlaces) query.set("refresh_places", "true");
  if (expected.focusStopId) query.set("focus_stop_id", expected.focusStopId);
  if (expected.replacementTargetId) query.set("replacement_target_id", expected.replacementTargetId);
  renderMap();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const raw = await api(`/api/sessions/${expected.sessionId}/map/interest-regions?${query}`, {signal: controller.signal});
    if (generation !== view.generation || !view.enabled || state.session.revision !== expected.revision
        || state.session.session_id !== expected.sessionId || state.session.selected_day !== expected.day
        || activeRenderPlan()?.plan_id !== expected.explorationPlanId
        || activeRenderPlan()?.content_hash !== expected.explorationPlanHash
        || interestRouteForDay(displayed)?.route_leg_id !== expected.routeLegId) return false;
    view.response = normalizeInterestResponse(raw, expected);
    view.status = "ready";
    if (view.pendingAnswer) {
      const {answer, revision, stop} = view.pendingAnswer;
      view.pendingAnswer = null;
      const nearby = currentInterestResponse();
      if (nearby && state.route === "/app/map" && revision === expected.revision
          && stop === expected.focusStopId && nearby.plan_scope !== "evaluated_preview") {
        const match = namedNearbyPlace(answer, nearby.poi_predictions);
        if (match) {
          selectInterestPlace(match.place_id);
          return true;
        }
        toast("Showing nearby places. Choose a pin to see how it fits your day.");
      }
    }
    if (view.pendingPick) {
      const {offer, visit, session} = view.pendingPick;
      view.pendingPick = null;
      const response = currentInterestResponse();
      const point = response?.poi_predictions.find(p => p.place_id === offer.place_id && p.name === offer.name);
      if (point && session === expected.sessionId && state.route === "/app/map"
          && offer.plan_id === expected.explorationPlanId && offer.day === expected.day
          && offer.focus === expected.focusStopId && offer.search_area === expected.searchArea
          && offer.radius_km === expected.radiusKm && response.plan_scope !== "evaluated_preview") {
        if (visit) reviewInterestPlace(point, visit);
        else selectInterestPlace(point.place_id);
        return true;
      }
      toast("This place is no longer in the nearby results. Try another pick.", true);
    }
    // A saved stop and its must-go pin can occupy exactly the same pixel.
    // The stop owns the tap. Recover its detail only from the new, verified response.
    const selectedStopId = state.session.selected_stop_id;
    view.selectedId = view.response.plan_scope === "accepted" && state.mapInteraction.selectionKind === "stop"
      && state.mapInteraction.selectedStopPlanId === expected.explorationPlanId
      && selectedStopId && selectedStopId === expected.focusStopId
      && view.response.required_points.some(point => point.place_id === selectedStopId && point.conflict_status === "satisfied")
      ? selectedStopId : null;
    if (state.route === "/app/map") renderMap();
    return true;
  } catch (error) {
    if (generation !== view.generation || !view.enabled) return false;
    view.status = "failed";
    view.error = controller.signal.aborted ? "Interest request cancelled or timed out. The accepted itinerary is unchanged." : error.message;
    view.response = null;
    if (state.route === "/app/map") renderMap();
    return false;
  } finally {
    clearTimeout(timeout);
    if (view.controller === controller) view.controller = null;
  }
}

function interestRouteForDay(plan) {
  const { selected_day, selected_segment_id, selected_stop_id } = state.session;
  const legs = (plan?.validated_legs?.features || []).map(feature => feature.properties)
    .filter(leg => leg?.day === selected_day && leg.route_leg_id);
  return legs.find(leg => leg.route_leg_id === selected_segment_id)
    || legs.find(leg => selected_stop_id && [leg.origin_id, leg.destination_id].includes(selected_stop_id))
    || legs[0];
}

function prepareReplacementDiscovery() {
  const stop = findSelectedStop();
  const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
  if (!stop || !selectedAcceptedStopFeature(activeGeography()) || !parentTargets.has(stop.id)) {
    toast("Select an accepted-parent stop before starting replacement discovery.", true);
    return;
  }
  resetPoiDiscovery({ keepReplacementTarget: false });
  state.poiDiscovery.replacementTargetId = stop.id;
  toast(`Replacement target set to ${stop.name}. Now select an exact route leg touching this stop, then choose Find route-aware candidates.`);
  renderMap();
  requestAnimationFrame(() => $("[data-geo-route-leg]")?.focus());
}

async function fetchPoiCandidates(options = {}) {
  const preserveCandidateId = typeof options === "object"
    && !(options instanceof Event) ? options.preserveCandidateId || null : null;
  const quiet = typeof options === "object" && !(options instanceof Event) && options.quiet === true;
  const routeLeg = state.mapInteraction.selectedRouteLeg;
  const routeLegId = routeLeg?.route_leg_id;
  const day = Number(routeLeg?.day ?? state.session.selected_day);
  if (state.mapInteraction.mode !== "edit" || !routeLegId || !Number.isInteger(day) || day < 1) {
    toast("Switch to Edit mode and select one exact road-validated route leg first.", true);
    return false;
  }
  const generation = ++state.poiDiscovery.generation;
  const expected = {
    sessionId: state.session.session_id,
    revision: state.session.revision,
    day,
    routeLegId,
    replacementTargetId: state.poiDiscovery.replacementTargetId,
  };
  const parentPlanId = state.session.accepted_plan_id;
  const selectionRequest = pendingSelection;
  const ownsContext = () => generation === state.poiDiscovery.generation
    && (!pendingSelection || pendingSelection === selectionRequest)
    && state.session?.session_id === expected.sessionId
    && state.session.accepted_plan_id === parentPlanId
    && state.mapInteraction.mode === "edit"
    && state.mapInteraction.selectedRouteLeg?.route_leg_id === expected.routeLegId
    && Number(state.mapInteraction.selectedRouteLeg?.day ?? state.session.selected_day) === expected.day
    && state.session.selected_day === expected.day
    && state.session.selected_segment_id === expected.routeLegId
    && state.poiDiscovery.replacementTargetId === expected.replacementTargetId;
  if (selectionRequest && !(await selectionRequest)) {
    if (generation === state.poiDiscovery.generation && state.session?.session_id === expected.sessionId) {
      toast("Selection could not be updated. Candidate discovery was not requested.", true);
    }
    return false;
  }
  if (!ownsContext()) return false;
  expected.revision = state.session.revision;
  state.poiDiscovery.status = "loading";
  state.poiDiscovery.response = null;
  state.poiDiscovery.selectedCandidateId = null;
  state.poiDiscovery.error = null;
  renderMap();
  const query = new URLSearchParams({
    expected_revision: String(expected.revision),
    day: String(day),
    route_leg_id: routeLegId,
    max_detour_minutes: String(Math.max(0, Math.min(240, state.poiDiscovery.maxDetourMinutes))),
    limit: String(Math.max(1, Math.min(10, state.poiDiscovery.limit))),
  });
  if (state.poiDiscovery.replacementTargetId) {
    query.set("replacement_target_id", state.poiDiscovery.replacementTargetId);
  }
  if (state.poiDiscovery.role) query.set("role", state.poiDiscovery.role);
  try {
    const payload = await api(`/api/sessions/${state.session.session_id}/map/poi-candidates?${query.toString()}`);
    if (!ownsContext() || state.session.revision !== expected.revision) return false;
    const normalized = normalizePoiCandidateResponse(payload, expected);
    state.poiDiscovery.response = normalized;
    state.poiDiscovery.status = "ready";
    state.poiDiscovery.selectedCandidateId = normalized.candidates.some(
      (candidate) => candidate.candidate_id === preserveCandidateId,
    ) ? preserveCandidateId : null;
    state.poiDiscovery.showLayer = true;
    renderMap();
    if (!quiet) toast(`${normalized.candidates.length} route-context candidate${normalized.candidates.length === 1 ? "" : "s"} loaded. Inspect before creating any draft.`);
    return true;
  } catch (error) {
    if (!ownsContext() || state.session.revision !== expected.revision) return false;
    state.poiDiscovery.status = "failed";
    state.poiDiscovery.response = null;
    state.poiDiscovery.selectedCandidateId = null;
    state.poiDiscovery.error = error.message;
    renderMap();
    toast(error.message, true);
    return false;
  }
}

function refreshPoiCandidateFilters(event) {
  event.preventDefault();
  state.poiDiscovery.role = $("#poi-role-filter")?.value || "";
  state.poiDiscovery.maxDetourMinutes = Math.max(
    0, Math.min(240, Number($("#poi-detour-filter")?.value) || 60),
  );
  state.poiDiscovery.limit = Math.max(
    1, Math.min(10, Number($("#poi-limit-filter")?.value) || 5),
  );
  void fetchPoiCandidates();
}

async function selectPoiCandidate(candidateId) {
  const candidate = (state.poiDiscovery.response?.candidates || []).find(
    (row) => row.candidate_id === candidateId,
  );
  if (!candidate) {
    toast("That candidate is not part of the current exact route context.", true);
    return false;
  }
  const selected = await selectContext({ selected_candidate_id: candidate.candidate_id });
  if (!selected) return false;
  return fetchPoiCandidates({ preserveCandidateId: candidate.candidate_id, quiet: true });
}

async function useSelectedCandidateReplacement() {
  const candidate = selectedPoiCandidate();
  const context = state.poiDiscovery.response?.context;
  const mapping = candidate?.registered_replacement;
  const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
  if (!candidate || !context || mapping?.draft_type !== "replace_nearby"
      || mapping.candidate_id !== candidate.candidate_id
      || mapping.candidate_id !== candidate.place?.place_id
      || mapping.target_stop_id !== context.replacement_target_id
      || !parentTargets.has(mapping.target_stop_id)
      || !operationEnabled("replace_nearby")) {
    toast("This candidate has no exact server-registered replacement mapping for the selected parent stop.", true);
    return false;
  }
  const selected = await selectContext({
    selected_day: context.day,
    selected_stop_id: mapping.target_stop_id,
    selected_segment_id: context.route_leg_id,
    selected_candidate_id: candidate.candidate_id,
  });
  if (!selected) return false;
  const added = await addDraft(
    "replace_nearby",
    { candidate_id: mapping.candidate_id },
    mapping.target_stop_id,
    "map",
  );
  return added;
}

async function closePoiDiscovery() {
  resetPoiDiscovery({ keepReplacementTarget: false });
  if (state.session.selected_candidate_id) {
    await selectContext({ selected_candidate_id: null });
  } else {
    renderMap();
  }
  requestAnimationFrame(() => $("#find-route-candidates")?.focus());
}

function setMapInteractionMode(mode) {
  if (!["select", "edit"].includes(mode)) return;
  state.mapInteraction.mode = mode;
  if (mode !== "edit") state.mapInteraction.pendingVisit = null;
  if (mode === "edit") {
    if (!$("#copilot-dock").hidden && window.matchMedia("(max-width: 820px)").matches) copilot.close();
    const textRoute = $(".textual-map-alternative");
    if (textRoute) textRoute.open = false;
  }
  if (mode === "select" && state.mapInteraction.selectionKind === "moving_waypoint") {
    state.mapInteraction.selectionKind = "custom_waypoint";
  }
  if (mode === "select" && state.mapInteraction.selectionKind === "exploratory") {
    cancelExploratoryPin(false);
  }
  if (state.route !== "/app/map" && state.route !== "/app/itinerary") {
    navigate("/app/map");
    return;
  }
  renderAll();
  requestAnimationFrame(() => $(state.mapInteraction.mode === "edit" ? "#map-edit-button" : "#map-select-button")?.focus());
}

function selectMapStop(selection) {
  const stopId = selection?.selected_stop_id || selection?.stop_id;
  if (!stopId && !Number.isInteger(selection?.selected_day)) return Promise.resolve(false);
  resetPoiDiscovery({ keepReplacementTarget: false });
  state.mapInteraction.selectionKind = stopId ? "stop" : null;
  state.mapInteraction.focusDay = selection.focusDay === true;
  if (stopId) state.destinationCollapsed = state.mapInteraction.focusDay;
  state.mapInteraction.selectedStopPlanId = selection.plan_id || null;
  state.mapInteraction.selectedRouteLeg = null;
  state.mapInteraction.selectedWaypointId = null;
  state.mapInteraction.exploratoryPin = null;
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  // Automatic camera focus follows every card preview. Only a later,
  // deliberate tap on its highlighted stop is a selection signal.
  const op = state.session.draft?.[0];
  const focus = op?.parameters?.timed_id || op?.parameters?.indoor_id;
  const picked = selection.mapTap && stopId && stopId === focus && state.session.proposal?.state === "eligible"
    && selection.plan_id === state.session.proposal.child_plan_id;
  return selectContext({
    ...(picked ? { choice_operation_id: op.operation_id } : {}),
    selected_day: selection.selected_day ?? selection.day ?? state.session.selected_day,
    selected_stop_id: stopId || null,
    selected_segment_id: null,
  });
}

function selectRouteLeg(selection) {
  if (!selection?.route_leg_id) return Promise.resolve(false);
  const textRoute = $(".textual-map-alternative");
  if (textRoute && !["MAP_RENDER_FAILED", "MAP_IDENTITY_FAILED"].includes(state.previewRuntime?.status)) textRoute.open = false;
  resetPoiDiscovery({ keepReplacementTarget: true });
  state.mapInteraction.selectionKind = "route_leg";
  state.mapInteraction.selectedStopPlanId = null;
  state.mapInteraction.selectedRouteLeg = { ...selection };
  state.mapInteraction.selectedWaypointId = null;
  state.mapInteraction.exploratoryPin = null;
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  return selectContext({
    selected_day: selection.day ?? state.session.selected_day,
    selected_stop_id: null,
    selected_segment_id: selection.route_leg_id,
  });
}

function selectCustomWaypoint(waypointId, moving = false) {
  const waypoint = confirmedMapDraftState().waypoints.find(
    (candidate) => candidate.waypoint_id === waypointId,
  );
  if (!waypoint) return false;
  const textRoute = $(".textual-map-alternative");
  if (textRoute) textRoute.open = false;
  state.mapInteraction.selectionKind = moving ? "moving_waypoint" : "custom_waypoint";
  state.mapInteraction.selectedStopPlanId = null;
  state.mapInteraction.selectedRouteLeg = null;
  state.mapInteraction.selectedWaypointId = waypointId;
  state.mapInteraction.exploratoryPin = null;
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  renderMap();
  requestAnimationFrame(() => {
    $("#relocate-custom-waypoint")?.focus({preventScroll: moving});
    if (moving) $("#geographic-map")?.scrollIntoView({block: "nearest"});
  });
  return true;
}

function beginCustomWaypointRelocation(waypointId) {
  if (!mapEditCapability("relocate_custom_waypoint")) {
    toast("Custom waypoint relocation is unavailable for this workspace.", true);
    return false;
  }
  if (state.mapInteraction.mode !== "edit") {
    toast("Switch to Edit mode before relocating a custom waypoint.", true);
    return false;
  }
  const cancel = state.mapInteraction.selectionKind === "moving_waypoint"
    && state.mapInteraction.selectedWaypointId === waypointId;
  return selectCustomWaypoint(waypointId, !cancel);
}

function beginCustomWaypointDragPreview(raw) {
  if (state.mapInteraction.mode !== "edit"
      || !mapEditCapability("relocate_custom_waypoint")) return;
  const waypoint = confirmedMapDraftState().waypoints.find(
    (candidate) => candidate.waypoint_id === raw?.waypoint_id,
  );
  if (!waypoint || !Number.isFinite(Number(raw.longitude))
      || !Number.isFinite(Number(raw.latitude))) return;
  state.mapInteraction.selectionKind = "exploratory";
  state.mapInteraction.selectedWaypointId = waypoint.waypoint_id;
  state.mapInteraction.exploratoryPin = {
    longitude: Number(raw.longitude),
    latitude: Number(raw.latitude),
    intent: waypoint.kind === "route_waypoint" ? "route_waypoint" : "possible_stop",
    targetWaypointId: waypoint.waypoint_id,
    retainedName: waypoint.name,
    retainedRole: waypoint.role,
    day: waypoint.day,
    insertion: waypoint.insertion,
    validation_status: "raw_coordinate_only",
  };
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  void requestExploratorySnapPreview();
}

function reviewInterestPlace(point, visit = null) {
  const base = mapPlanBase();
  if (visit?.locked_night && (!base || visit.locked_night >= (base.total_days || base.map_days || Infinity))) {
    return toast("Review the current draft before keeping this overnight.", true);
  }
  state.interestRegions.selectedId = point.place_id;
  state.mapInteraction.mode = "edit";
  syncMapModeButtons();
  createExploratoryPin({
    latitude: point.display_coordinate.latitude, longitude: point.display_coordinate.longitude,
    minutes: visit?.minutes || 60, flexible: Boolean(visit && base), lockedNight: visit?.locked_night,
    note: "From nearby places · Check the entrance and opening hours before visiting.",
  }, point.name);
}

async function reviewVisit(offer) {
  const point = state.mapConfig?.coast_visits?.[offer.place_id] ?? offer.pin;
  if ((!point && !offer.manual_name) || offer.plan_id !== state.session.accepted_plan_id) {
    return toast("That suggestion is out of date. Request it again on the current trip.", true);
  }
  const blocker = draftCombinationBlocker([...state.session.draft, {type: "add_custom_waypoint", replaceId: offer.replace_id}]);
  if (blocker) return toast(apiErrorMessage(blocker, 409), true);
  if (state.session.selected_day !== offer.day || state.session.selected_segment_id) {
    if (!await selectMapStop({plan_id: offer.plan_id, selected_day: offer.day})) return;
  }
  if (state.session.accepted_plan_id !== offer.plan_id || state.session.selected_day !== offer.day) return;
  if (state.interestRegions.enabled) state.interestRegions.enabled = false;
  state.mapInteraction.pendingVisit = offer.manual_name ? {...offer, revision: state.session.revision} : null;
  if (offer.manual_name) {
    state.mapInteraction.exploratoryPin = null;
    state.mapInteraction.selectionKind = null;
  }
  setMapInteractionMode("edit");
  if (point) createExploratoryPin({...point, ...offer}, point.name);
  $("#workspace-content").scrollTop = 0;
}

function pendingVisit() {
  const visit = state.mapInteraction.pendingVisit;
  return visit && visit.plan_id === state.session.accepted_plan_id && visit.day === state.session.selected_day
    && visit.revision === state.session.revision ? visit : null;
}

function createExploratoryPin(raw, placeName = null) {
  if (state.mapInteraction.mode !== "edit") {
    toast("Switch to Edit mode before placing an exploratory point.", true);
    return;
  }
  const longitude = Number(raw?.longitude);
  const latitude = Number(raw?.latitude);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) {
    toast("The map did not return a valid raw coordinate.", true);
    return;
  }
  if (state.mapInteraction.selectionKind === "moving_waypoint" && !placeName) {
    beginCustomWaypointDragPreview({ longitude, latitude, waypoint_id: state.mapInteraction.selectedWaypointId });
    return;
  }
  const visit = pendingVisit();
  if (visit && !placeName) {
    placeName = visit.manual_name;
    raw = {...raw, minutes: visit.minutes, replace_id: visit.replace_id};
  }
  if (!visit || placeName !== visit.manual_name) state.mapInteraction.pendingVisit = null;
  state.mapInteraction.selectionKind = "exploratory";
  state.mapInteraction.selectedStopPlanId = null;
  state.mapInteraction.selectedRouteLeg = null;
  state.mapInteraction.selectedWaypointId = null;
  state.mapInteraction.exploratoryPin = {
    longitude,
    latitude,
    placeName: typeof placeName === "string" ? placeName.trim().slice(0, 120) : "",
    flexible: raw.flexible === true,
    lockedNight: raw.lockedNight || null,
    replaceId: raw.replace_id || null,
    note: raw.note || "",
    fields: raw.minutes ? { "waypoint-duration-preferred": String(raw.minutes) } : null,
    intent: "possible_stop",
    validation_status: "raw_coordinate_only",
  };
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  if (!$("#copilot-dock").hidden && window.matchMedia("(max-width: 820px)").matches) copilot.close();
  void requestExploratorySnapPreview();
  requestAnimationFrame(() => {
    const heading = $("#repair-panel .exploratory #map-context-title");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    if (window.matchMedia("(max-width: 820px)").matches) {
      $("#repair-panel")?.scrollIntoView({ block: "start" });
    }
  });
}

function cancelExploratoryPin(render = true) {
  state.mapInteraction.pendingVisit = null;
  const targetWaypointId = state.mapInteraction.exploratoryPin?.targetWaypointId || null;
  state.mapInteraction.exploratoryPin = null;
  state.mapInteraction.snapPreview = null;
  state.mapInteraction.snapState = "idle";
  state.mapInteraction.selectionKind = targetWaypointId ? "custom_waypoint" : null;
  state.mapInteraction.selectedWaypointId = targetWaypointId;
  state.mapInteraction.selectedStopPlanId = null;
  if (render) {
    renderMap();
    requestAnimationFrame(() => {
      const target = targetWaypointId
        ? $("#relocate-custom-waypoint")
        : $("#map-edit-button");
      target?.focus();
    });
  }
}

function snapOperationIntent(intent, pin = state.mapInteraction.exploratoryPin) {
  if (pin?.targetWaypointId) return "relocate_custom_waypoint";
  if (intent === "possible_stop") return "add_custom_waypoint";
  if (intent === "route_waypoint") return "add_route_waypoint";
  return "explore_only";
}

async function requestExploratorySnapPreview(pinChanged = true) {
  const pin = state.mapInteraction.exploratoryPin;
  if (!pin || state.mapInteraction.mode !== "edit" || state.mapInteraction.snapState === "checking") return;
  const intent = snapOperationIntent(pin.intent);
  const { session_id: sessionId, revision } = state.session;
  const stillSelected = () => state.mapInteraction.exploratoryPin === pin && state.session.session_id === sessionId;
  const isCurrent = () => stillSelected() && state.session.revision === revision;
  const renderIfOnMap = () => {
    if (["/app/map", "/app/itinerary"].includes(state.route)) refreshPinEditor();
  };
  state.mapInteraction.snapState = "checking";
  if (pinChanged) renderMap();
  else renderIfOnMap();
  try {
    const preview = await api(`/api/sessions/${sessionId}/map/snap-preview`, {
      method: "POST",
      body: {
        expected_revision: revision,
        longitude: pin.longitude,
        latitude: pin.latitude,
        operation_intent: intent,
        selected_day: pin.targetWaypointId ? pin.day : state.session.selected_day,
        selected_route_segment_id: intent === "explore_only" ? null : pin.targetWaypointId
          ? pin.insertion?.route_leg_id || null
          : pin.replaceId ? `swap_visit__${pin.replaceId}` : state.session.selected_segment_id,
        travel_mode: "driving",
        ...(pin.targetWaypointId ? { target_waypoint_id: pin.targetWaypointId } : {}),
      },
    });
    if (!isCurrent()) return;
    if (preview?.schema_version !== "map-snap-preview-v1" || preview.persisted !== false) {
      throw new Error("The road-access service returned an incompatible preview.");
    }
    state.mapInteraction.snapPreview = preview;
    state.mapInteraction.snapState = "checked";
    renderIfOnMap();
    if (["/app/map", "/app/itinerary"].includes(state.route) && window.matchMedia("(max-width: 820px)").matches) requestAnimationFrame(() => {
      if (isCurrent()) $("#repair-panel")?.scrollIntoView({block: "start"});
    });
  } catch (error) {
    if (!isCurrent()) return;
    state.mapInteraction.snapPreview = null;
    state.mapInteraction.snapState = "failed";
    renderIfOnMap();
    toast(error.message, true);
  } finally {
    if (stillSelected() && state.mapInteraction.snapState === "checking") {
      state.mapInteraction.snapState = "idle";
      renderIfOnMap();
    }
  }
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

function mapPlanBase() {
  const capability = state.workspace?.draft_capabilities?.operations?.replan_trip;
  if (!capability?.preview_executable) return null;
  const draft = state.session.draft;
  if (!draft.length) return {
    start_city: null, coastal: false, required_place_ids: [], excluded_place_ids: [],
    avoid_regions: [], verify_official: false, max_daily_drive_minutes: capability.accepted_profile?.max_daily_drive_minutes ?? 720,
    locked_nights: capability.accepted_profile?.locked_nights || [],
  };
  const p = draft[0].parameters;
  return draft.length === 1 && draft[0].type === "replan_trip" && !p.end_city && !p.start_date && !p.additional_yosemite_days
    && (p.map_visits?.length || 0) < 4 ? p : null;
}

function plannedVisits(proposal) {
  const bundle = proposal?.runtime_execution?.planning_bundle;
  return (bundle?.plan?.selected_stops || []).filter(s => (bundle.parameters.map_visits || []).some(v =>
    sameJson(s.road_access?.raw_point, [v.latitude_e6 / 1e6, v.longitude_e6 / 1e6])
  ));
}

function mapVisitEditorHtml() {
  const draft = state.session.draft[0];
  const visits = draft?.parameters?.map_visits;
  if (!visits) return "";
  const edit = state.visitEdit?.operation === draft.operation_id ? state.visitEdit : null;
  const running = state.previewRuntime.status === "PREVIEW_RUNNING";
  const drive = edit?.drive ?? draft.parameters.max_daily_drive_minutes;
  const length = edit?.length ?? draft.parameters.map_days ?? draft.parameters.total_days;
  const limits = [...new Set([180, 240, 300, 360, 420, 480, 720, drive, draft.parameters.max_daily_drive_minutes])].sort((a,b) => a-b);
  return `<form id="revise-map-plan" class="map-plan-choice">
    <strong>Adjust this trip</strong>
    ${state.previewRuntime.status === "PREVIEW_FAILED"
      ? `<p role="alert">${escapeHtml(state.previewRuntime.message)} You can change the time or retry the preview.</p>` : ""}
    ${visits.map((v, i) => `<label>${escapeHtml(v.name)} · minutes
      <input type="number" name="visit-${i}" min="15" max="480" step="1" required ${running ? "disabled" : ""} value="${escapeHtml(edit?.minutes[i] ?? v.minutes)}"></label>`).join("")}
    ${length ? `<label>Trip length
      <select name="trip-days" ${running ? "disabled" : ""}>
        ${Array.from({length: 21}, (_, i) => `<option value="${i+1}" ${length === i+1 ? "selected" : ""}>${i+1} ${i ? "days" : "day"}</option>`).join("")}
      </select></label>` : ""}
    <label>Daily driving limit
      <select name="drive-limit" ${running ? "disabled" : ""}>
        ${limits.map(n => `<option value="${n}" ${n === drive ? "selected" : ""}>${n === 720 ? "Use trip limits" : durationLabel(n) + " or less"}</option>`).join("")}
      </select>
    </label>
    ${overnightOptions(edit?.nights ?? draft.parameters.locked_nights ?? [], running)}
    <small role="status" hidden>Preview your changes before saving.</small>
    <button type="submit" hidden>Update preview</button>
    <button type="reset" hidden>Reset changes</button>
    ${running ? '<small role="status">Finding a route…</small>' : ""}
  </form>`;
}

function bindMapVisitEditor() {
  const form = $("#revise-map-plan");
  const draft = state.session.draft[0];
  const inputs = [...form.querySelectorAll('input[type="number"]')];
  const savedNights = draft.parameters.locked_nights || [];
  const limit = form.elements.namedItem("drive-limit");
  const days = form.elements.namedItem("trip-days");
  const initialDays = draft.parameters.map_days ?? draft.parameters.total_days;
  const sync = () => {
    const minutes = inputs.map(input => input.value);
    const nights = [...form.querySelectorAll('[name="keep-night"]:checked')].map(input => Number(input.value));
    const drive = Number(limit.value);
    const length = days ? Number(days.value) : undefined;
    if (days) days.setCustomValidity(nights.some(n => n >= length)
      ? "This trip ends before a hotel night you want to keep. Choose more days or uncheck that night." : "");
    const dirty = length !== initialDays || drive !== draft.parameters.max_daily_drive_minutes || !sameJson(nights, savedNights)
      || minutes.some((value, i) => Number(value) !== draft.parameters.map_visits[i].minutes);
    state.visitEdit = dirty ? {operation: draft.operation_id, minutes, nights, drive, length} : null;
    for (const control of form.querySelectorAll('button, small[role="status"]')) {
      control.hidden = !dirty || inputs[0].disabled;
    }
    updateAcceptanceControl();
  };
  form.addEventListener("input", sync);
  form.addEventListener("reset", event => {
    event.preventDefault();
    inputs.forEach((input, i) => { input.value = draft.parameters.map_visits[i].minutes; });
    limit.value = String(draft.parameters.max_daily_drive_minutes);
    if (days) days.value = String(initialDays);
    for (const box of form.querySelectorAll('[name="keep-night"]')) box.checked = savedNights.includes(Number(box.value));
    sync();
    inputs[0].focus();
  });
  form.addEventListener("submit", reviseMapMinutes);
  sync();
}

function reviseMapMinutes(event) {
  event.preventDefault();
  const draft = state.session.draft[0];
  const fields = new FormData(event.currentTarget);
  const visits = draft.parameters.map_visits.map((v, i) => ({ ...v, minutes: Number(fields.get(`visit-${i}`)) }));
  const nights = fields.getAll("keep-night").map(Number);
  const drive = Number(fields.get("drive-limit"));
  const parameters = { ...draft.parameters, map_visits: visits, locked_nights: nights, max_daily_drive_minutes: drive };
  if (fields.has("trip-days")) parameters[parameters.map_days ? "map_days" : "total_days"] = Number(fields.get("trip-days"));
  if (drive !== draft.parameters.max_daily_drive_minutes && parameters.total_days) {
    const updates = new Set(parameters.profile_updates);
    if (drive === 720) updates.delete("max_daily_drive_minutes");
    else updates.add("max_daily_drive_minutes");
    parameters.profile_updates = [...updates];
  }
  if (!sameJson(parameters, draft.parameters)) void previewMapPlan(parameters, draft.operation_id);
}

async function planMapVisit(submit) {
  const base = mapPlanBase();
  const { exploratoryPin: pin, snapPreview: preview } = state.mapInteraction;
  if (!base || !pin || pin.replaceId || !roadCheckedPreviewCanConfirm(preview) || preview.confirmation_required
      || !Number.isFinite(preview.snap_distance_m) || preview.snap_distance_m > 50
      || preview.operation_intent !== "add_custom_waypoint") return toast("Check road access again before planning.", true);
  if (!$("#confirm-map-waypoint-form").reportValidity()) return;
  const duration = durationFromConfirmationForm();
  const name = $("#waypoint-name").value.trim();
  if (!name || duration?.mode !== "exact") return toast("Give the place a name and select Exact for its visit length.", true);
  const visit = { name, role: $("#waypoint-role").value, minutes: duration.preferred_minutes,
    latitude_e6: Math.round(pin.latitude * 1e6), longitude_e6: Math.round(pin.longitude * 1e6) };
  const visits = base.map_visits || [];
  if (visits.some(v => v.latitude_e6 === visit.latitude_e6 && v.longitude_e6 === visit.longitude_e6)) {
    return toast("This place is already in the draft. You can change the visit length there.");
  }
  submit.disabled = true;
  submit.textContent = "Finding a day…";
  try {
    const nights = new FormData($("#confirm-map-waypoint-form")).getAll("keep-night").map(Number);
    await previewMapPlan({ ...base, map_visits: [...visits, visit], locked_nights: nights }, state.session.draft[0]?.operation_id);
  } finally {
    if (submit.isConnected) {
      submit.disabled = false;
      submit.textContent = "Preview full trip";
    }
  }
}

async function previewMapPlan(parameters, reviseTripId, focus) {
  if (state.planningVisit || state.previewRuntime.status === "PREVIEW_RUNNING" || state.workspaceSyncPending
      || state.session.draft[0]?.operation_id !== reviseTripId) return false;
  const sessionId = state.session.session_id;
  const revision = state.navigationRevision;
  state.planningVisit = { label: focus?.label };
  updateAcceptanceControl();
  try {
    toast(focus?.label ? `Checking ${focus.label}…`
      : reviseTripId ? "Updating your draft and checking the route. Your saved trip is unchanged."
      : parameters.departure_date ? "Rechecking the route and overnight stops for your dates."
      : "Finding a day for your visit. Your saved trip is unchanged.");
    if (!await addDraft("replan_trip", parameters, "trip", "map", { reviseTripId })) return false;
    if (sessionId !== state.session.session_id || revision !== state.navigationRevision
        || !sameJson(state.session.draft[0]?.parameters, parameters)) return false;
    setMapInteractionMode("select");
    if (state.route !== "/app/itinerary") navigate("/app/itinerary", true);
    const navigation = state.navigationRevision;
    const done = await previewDraft();
    if (!done || sessionId !== state.session.session_id || navigation !== state.navigationRevision
        || !sameJson(state.session.draft[0]?.parameters, parameters)) return false;
    const proposal = state.session.proposal;
    if (focus && proposal?.state === "eligible" && activeRenderPlan()?.plan_id === proposal.child_plan_id
        && (state.session.selected_stop_id !== focus.place_id || state.session.selected_day !== focus.day)
        && proposal.runtime_execution?.planning_bundle?.plan?.day_assignments?.[focus.place_id] === focus.day) {
      await selectMapStop({plan_id: proposal.child_plan_id, selected_day: focus.day,
        selected_stop_id: focus.place_id, focusDay: true});
    }
    if (state.session.proposal?.state === "eligible" && window.matchMedia("(max-width: 820px)").matches) {
      document.querySelector("#workspace-content .map-preview-summary")?.scrollIntoView({block: "start"});
    }
    return true;
  } finally {
    const nextRoute = state.planningVisit?.nextRoute;
    state.planningVisit = null;
    updateAcceptanceControl();
    if (nextRoute && sessionId === state.session?.session_id
        && state.session.proposal?.state === "eligible"
        && sameJson(state.session.draft[0]?.parameters, parameters)) navigate(nextRoute);
  }
}

async function confirmMapWaypoint(event) {
  event.preventDefault();
  const autoPreview = event.submitter?.dataset?.previewDay === "true";
  const navigation = state.navigationRevision;
  const preview = state.mapInteraction.snapPreview;
  const pin = state.mapInteraction.exploratoryPin;
  if (!pin || !roadCheckedPreviewCanConfirm(preview)
      || !mapEditCapability(preview.operation_intent)) {
    toast("A current route-checked server preview is required.", true);
    return;
  }
  if (event.submitter?.disabled) return;
  const warningAcknowledged = preview.confirmation_required
    ? $("#snap-warning-ack")?.checked === true : false;
  if (preview.confirmation_required && !warningAcknowledged) {
    toast("Review and acknowledge the snap warning before confirming.", true);
    return;
  }
  const relocation = preview.operation_intent === "relocate_custom_waypoint";
  const body = {
    expected_revision: state.session.revision,
    warning_acknowledged: warningAcknowledged,
  };
  if (!relocation) {
    const name = $("#waypoint-name")?.value.trim() || "";
    const routeWaypoint = preview.operation_intent === "add_route_waypoint";
    const duration = routeWaypoint ? null : durationFromConfirmationForm();
    if (!routeWaypoint && name === "Channel Islands · Ventura Harbor ferry"
        && (duration?.mode !== "exact" || duration.preferred_minutes !== 480)) {
      toast("Use exactly 480 minutes for the ferry excursion. For a visit to the harbor only, change the stop name.", true);
      return;
    }
    if (!name || name.length > 120 || (!routeWaypoint && duration === null)) {
      toast("Enter a valid name and duration between 15 and 480 minutes.", true);
      return;
    }
    Object.assign(body, {
      name,
      role: routeWaypoint ? "route_waypoint" : $("#waypoint-role")?.value,
      duration,
    });
  }
  try {
    const blocker = !relocation && draftCombinationBlocker([...state.session.draft, {type: preview.operation_intent, replaceId: pin?.replaceId}]);
    if (blocker) {
      return toast(apiErrorMessage(blocker, 409), true);
    }
    if (event.submitter) event.submitter.disabled = true;
    const payload = await api(`/api/sessions/${state.session.session_id}/map/snap-previews/${encodeURIComponent(preview.snap_preview_id)}/confirm`, {
      method: "POST",
      body,
    });
    installDraftMutationSession(payload.session);
    syncPreviewRuntimeFromSession();
    state.mapInteraction.selectionKind = "custom_waypoint";
    state.mapInteraction.selectedWaypointId = payload.operation?.target || pin.targetWaypointId || null;
    state.mapInteraction.exploratoryPin = null;
    state.mapInteraction.snapPreview = null;
    state.mapInteraction.snapState = "idle";
    // A map-stop draft can be previewed now, so the draft bar needs a fresh impact check.
    const impactPending = loadDraftImpactPreview({ render: false });
    const impactRequest = state.typedImpact.request;
    if (!autoPreview) toast(`${relocation ? "Point moved in your draft." : pin.replaceId ? "Replacement ready for review." : "Point added to your draft."}${payload.evaluated_repair === true
      ? " Preview to check the full trip." : ""}`);
    renderAll();
    requestAnimationFrame(() => {
      const move = $("#relocate-custom-waypoint");
      move?.focus();
      if (move?.closest?.("#repair-panel") && window.matchMedia("(max-width: 820px)").matches) {
        $("#repair-panel").scrollIntoView({block: "start"});
      }
    });
    await impactPending;
    if (!draftImpactRequestIsCurrent(impactRequest)) return;
    if (autoPreview && navigation === state.navigationRevision && canRunEvaluatedPreview()
        && state.mapInteraction.selectedWaypointId === payload.operation?.target
        && state.mapInteraction.selectionKind === "custom_waypoint") {
      setMapInteractionMode("select");
      await previewDraft();
    } else {
      renderAll();
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    if (event.submitter) event.submitter.disabled = false;
  }
}

function refreshMapEditDialog() {
  $("#typed-edit-surface").innerHTML = typedEditSurfaceHtml();
  bindTypedEditSurface();
  const select = $("#destination-day");
  select.innerHTML = (state.acceptedTimeline || state.workspace.timeline).map((day) => `<option value="${day.day}">Day ${day.day}</option>`).join("");
  select.value = String(state.session.selected_day || 1);
  select.disabled = !operationEnabled("move_day") && !operationEnabled("add_candidate");
  const selected = findSelectedStop();
  const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
  const selectedParent = selected
    && selectedAcceptedStopFeature(activeGeography())
    && parentTargets.has(selected.id);
  const allCandidates = state.workspace.draft_capabilities?.candidate_choices || [];
  const compatibleCandidates = selectedParent
    ? allCandidates.filter((candidate) => candidate.replaces_stop_id === selected.id)
    : [];
  const candidates = compatibleCandidates.length ? compatibleCandidates : allCandidates;
  const candidateSelect = $("#registered-candidate");
  const selectedCandidateAvailable = candidates.some(
    (candidate) => (candidate.candidate_id || candidate.stop_id || candidate.id) === state.session.selected_candidate_id,
  );
  const requireAcceptedChildChoice = Boolean(state.workspace.accepted_plan_pointer?.decision_id)
    && !selectedCandidateAvailable;
  candidateSelect.innerHTML = (requireAcceptedChildChoice
    ? `<option value="">Choose a registered candidate</option>` : "") + candidates.map((candidate) => {
    const id = candidate.candidate_id || candidate.stop_id || candidate.id;
    return `<option value="${escapeHtml(id)}">${escapeHtml(candidate.label || candidate.name || id)}</option>`;
  }).join("");
  if (selectedCandidateAvailable) {
    candidateSelect.value = state.session.selected_candidate_id;
  } else if (requireAcceptedChildChoice) {
    candidateSelect.value = "";
  }
  candidateSelect.disabled = candidates.length === 0;
  $("#draft-keep").disabled = !selectedParent || !operationEnabled("keep_stop");
  $("#draft-move").disabled = !selectedParent || !operationEnabled("move_day");
  $("#draft-lock").disabled = !selectedParent || !operationEnabled("lock_stop");
  $("#draft-remove").disabled = !selectedParent || !operationEnabled("remove_stop");
  $("#draft-flexible").disabled = !selectedParent || !operationEnabled("mark_flexible");
  $("#draft-feedback").disabled = !operationEnabled("route_feedback");
  $("#draft-replace").disabled = !selectedParent || !candidateSelect.value
    || compatibleCandidates.length === 0 || !operationEnabled("replace_nearby");
  refreshCandidateAdditionAvailability();
  for (const [id, type] of Object.entries({ "draft-keep":"keep_stop", "draft-move":"move_day",
    "draft-lock":"lock_stop", "draft-flexible":"mark_flexible", "draft-feedback":"route_feedback",
    "draft-replace":"replace_nearby", "draft-add":"add_candidate", "draft-remove":"remove_stop" })) {
    if (draftCombinationBlocker([...state.session.draft, { type }])) {
      $(`#${id}`).disabled = true;
      $(`#${id}`).title = "This action cannot be combined with the staged direct edit. Preview and accept, or undo, that edit first.";
    }
  }
  renderEditReview();
  if (selectedParent) {
    $("#edit-target").textContent = `Editing accepted-plan stop: ${selected.name}. Changes remain drafts until Preview repair finishes.`;
  } else if (state.session.selected_stop_id) {
    $("#edit-target").textContent = "The selected marker belongs to a repair preview and cannot be edited in place. Select an original accepted-plan stop, or add a registered candidate.";
  } else {
    $("#edit-target").textContent = "Select an accepted-plan stop. Only actions with an implemented optimizer mapping and the required route evidence are enabled.";
  }
}

function renderEditReview() {
  const draft = state.session.draft;
  const checking = state.typedImpact.status === "loading";
  const pending = state.undoPending || state.previewRuntime.status === "PREVIEW_RUNNING";
  const blocked = state.session.draft.length === 0 || hasRouteCheckedOnlyDraft() || checking || !canRunEvaluatedPreview();
  $("#draft-undo").disabled = pending || !draft.length;
  $("#draft-preview").disabled = pending || blocked;
  $("#draft-preview").title = draft.length && !checking && blocked ? "Review the changes that need attention." : "";
  const duration = draft.length === 1 && draft[0].type === "set_stop_duration" && draft[0].parameters?.duration;
  const change = duration?.mode === "exact" ? duration.preferred_minutes + " min visit"
    : draft.length === 1 ? operationDisplayName(draft[0].type) : draft.length + " changes";
  $("#edit-status").textContent = !draft.length ? "" : checking ? "Checking changes…"
    : blocked ? change + " · Check draft details" : change + " · Ready to preview";
}

function refreshCandidateAdditionAvailability() {
  const candidate = $("#registered-candidate")?.value;
  const day = Number($("#destination-day")?.value);
  const additionCapability = state.workspace.draft_capabilities?.operations?.add_candidate;
  const selectedAddition = additionCapability?.candidate_day_readiness?.find((row) => (
    row.candidate_id === candidate
      && row.day === day
      && row.parent_plan_id === state.session.accepted_plan_id
      && row.parent_plan_content_hash === state.workspace.accepted_plan_pointer?.accepted_plan_content_hash
  ));
  const control = $("#draft-add");
  const combinationBlocked = Boolean(draftCombinationBlocker([
    ...state.session.draft, { type: "add_candidate", target: candidate, parameters: { day } },
  ]));
  control.disabled = selectedAddition?.preview_executable !== true || combinationBlocked;
  control.title = combinationBlocked
    ? "This action cannot be combined with the staged direct edit. Preview and accept, or undo, that edit first."
    : selectedAddition?.preview_executable === true
      ? ""
      : "This candidate/day pair does not have complete route evidence for an evaluated preview.";
}

async function openMapEdit(section = "general") {
  if (pendingSelection && !(await pendingSelection)) return toast("Selection could not be updated. The editor was not opened.", true);
  refreshMapEditDialog();
  const surface = $("#typed-edit-surface");
  const visit = surface.querySelector('[data-typed-operation="set_stop_duration"]')?.closest("details");
  const move = surface.querySelector('[data-current-day]')?.closest("details");
  if (visit && move && section !== "day") move.before(visit);
  if (visit && move && (section === "time" || section === "day")) {
    visit.open = section === "time";
    move.open = section === "day";
    const target = visit.open ? visit : move;
    if (!visit.open) move.prepend(move.querySelector("summary"), move.querySelector("[data-current-day]"));
    $("#map-edit-dialog").showModal();
    target.querySelector(visit.open ? '[name="duration-preferred"]' : '[name="day"]')?.focus();
    return;
  }
  $("#map-edit-dialog").showModal();
  $("#map-edit-dialog .dialog-card").scrollTop = 0;
}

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

// The quiet workspace check in flight (see refreshStaleWorkspace), or null.
let workspaceCheck = null;

// Clicking into the window fires focus just before the click lands, and focus starts a
// quiet workspace check. An action sent during that check waits for it instead of being
// refused; a check that finds a change still blocks the action through the usual gates.
// Returns the running check, or null so callers add no await when nothing is running.
function quietWorkspaceCheck() {
  return workspaceCheck && state.workspaceConflict?.automatic === true && !state.workspaceSyncPending
    ? workspaceCheck : null;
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

async function addDraft(type, parameters, explicitTarget, source = "map", outcome = null) {
  if (pendingSelection && !(await pendingSelection)) {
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
    if (pendingSelection && !(await pendingSelection)) return toast("Selection could not be updated. No undo was sent.", true);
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
  if (pendingSelection && !(await pendingSelection)) {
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
    const payload = await api(`/api/sessions/${state.session.session_id}/preview`, {
      method: "POST", body: { expected_revision: state.session.revision,
        ...(expected.replaySession ? {} : { include_edit_review: true }) },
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
    if (newPreview) void loadDraftImpactPreview();
    const shownInChat = scopedToCopilot && $("#copilot-dock")?.hidden === false;
    if (!shownInChat && state.route !== "/app/map" && normalized.proposal.state !== "eligible" && !normalized.proposal.edit_review) {
      toast(normalized.proposal.message, true);
    }
    renderAll();
    copilot.previewStateChanged();
    const params = normalized.session.draft[0]?.parameters;
    if (normalized.proposal.state === "eligible" && (params?.indoor_id || params?.timed_id)) void copilot.refreshChoices();
    if (state.route === "/app/map" && normalized.proposal.state === "ineligible" && !normalized.proposal.edit_review) {
      $(".draft-blocker")?.scrollIntoView({block: "nearest"});
    }
    return true;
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

function setupDockResize() {
  const dock = $("#copilot-dock");
  const handle = $("#dock-resizer");
  const setWidth = (width) => {
    const bounded = Math.max(320, Math.min(560, width));
    $("#app-shell").style.setProperty("--copilot-width", `${bounded}px`);
    handle.setAttribute("aria-valuenow", String(Math.round(bounded)));
  };
  const resize = (clientX) => setWidth(innerWidth - clientX);
  handle.addEventListener("pointerdown", (event) => {
    handle.setPointerCapture(event.pointerId);
    const move = (next) => resize(next.clientX);
    handle.addEventListener("pointermove", move);
    // A cancelled drag or lost capture must also stop resizing, not only a normal release.
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.removeEventListener(name, stop);
    };
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(name, stop);
  });
  handle.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const current = dock.getBoundingClientRect().width;
      setWidth(current + (event.key === "ArrowLeft" ? 20 : -20));
    }
  });
}

function updateActiveNav() {
  const count = state.session.draft.length;
  for (const badge of $$("[data-change-count]")) {
    badge.hidden = !count;
    badge.textContent = count || "";
  }
  const checks = $("#metric-strip").dataset.checks;
  const status = $("[data-trip-status]");
  status.textContent = {review: "Review trip", notes: "Trip notes", checked: "Trip checked"}[checks] || "Trip checks";
  for (const button of $$('[data-route="/app/evidence"]')) {
    button.dataset.checks = checks;
    button.setAttribute("aria-label", checks === "unknown" ? "Trip checks" : `Trip checks · ${status.textContent}`);
  }
  $$("[data-route]").forEach((button) => {
    const active = normalizeRoute(button.dataset.route) === state.route;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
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

function metricCell(cell, unit) {
  if (cell.state === "unavailable" || cell.value === null || cell.value === undefined) return "Unavailable";
  return `${escapeHtml(formatMetric(cell.value))}${unit ? ` ${escapeHtml(unit)}` : ""}`;
}

function objectDl(value) {
  return Object.entries(value || {}).map(([key, item]) => `<dt>${escapeHtml(key.replaceAll("_", " "))}</dt><dd>${escapeHtml(Array.isArray(item) ? item.join(", ") : item ?? "Unavailable")}</dd>`).join("");
}

function formatMetric(value) {
  if (value === null || value === undefined) return "Unavailable";
  return typeof value === "number" ? Number(value.toFixed(2)).toString() : String(value);
}

function toast(message, error = false, announceOnly = false) {
  const item = document.createElement("div");
  item.className = `toast${error ? " error" : ""}`;
  if (announceOnly) item.classList.add("sr-only");
  item.textContent = message;
  const region = $("#toast-region");
  // A newer status supersedes old progress, while errors retain their own lifetime.
  region.querySelectorAll(".toast:not(.error)").forEach((previous) => previous.remove());
  region.append(item);
  setTimeout(() => item.remove(), 5000);
}

ensureHostedLogin().then(boot).catch(renderStartupFailure);
