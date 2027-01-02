import { holdPreviewLayout } from "./acceptance.js?v=d2846dd442663407";
import { createChangesPanel } from "./changes-panel.js?v=d2846dd442663407";
import { api, streamCopilotMessage } from "./client-api.js?v=d2846dd442663407";
import {
  PENDING_MESSAGE_KEY, PENDING_MUTATION_KEY, SKIP_HISTORY, normalizeRoute, state, workspaceStorage,
} from "./client-state.js?v=d2846dd442663407";
import { createComparePanel } from "./compare-panel.js?v=d2846dd442663407";
import { disposeCompareWorkspace } from "./compare.js?v=d2846dd442663407";
import { createControls } from "./controls.js?v=d2846dd442663407";
import { createCopilotController } from "./copilot.js?v=d2846dd442663407";
import { createDayActions } from "./day-actions.js?v=d2846dd442663407";
import { appRouteUrl, currentAppPath, ensureHostedLogin } from "./deployment-client.js?v=d2846dd442663407";
import { resetInterestRegions } from "./discovery-state.js?v=d2846dd442663407";
import { $, $$, escapeHtml, savePendingMutationInput, syncMapModeButtons, toast } from "./dom.js?v=d2846dd442663407";
import { createDraftPreview } from "./draft-preview.js?v=d2846dd442663407";
import { createEditControls } from "./edit-controls.js?v=d2846dd442663407";
import { createItinerary } from "./itinerary.js?v=d2846dd442663407";
import { createMapPanel } from "./map-panel.js?v=d2846dd442663407";
import { createMapPins } from "./map-pins.js?v=d2846dd442663407";
import { createMapVisits } from "./map-visits.js?v=d2846dd442663407";
import { disposeGeographicMap } from "./map.js?v=d2846dd442663407";
import { createMutationRecovery } from "./mutation-recovery.js?v=d2846dd442663407";
import { createNearbySearch } from "./nearby-search.js?v=d2846dd442663407";
import {
  activeProposalPlan, activeRenderPlan, copilotPreviewState, findSelectedStop, recommendedAlternativeId,
} from "./plan-view.js?v=d2846dd442663407";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=d2846dd442663407";
import { createRecoveryPanel } from "./recovery-panel.js?v=d2846dd442663407";
import { createSaveTrip } from "./save-trip.js?v=d2846dd442663407";
import { createSelection } from "./selection.js?v=d2846dd442663407";
import { createSessionStartup } from "./session-startup.js?v=d2846dd442663407";
import { createSidePanel } from "./side-panel.js?v=d2846dd442663407";
import { createTripChecks } from "./trip-checks.js?v=d2846dd442663407";
import { createForecast } from "./trip-forecast.js?v=d2846dd442663407";
import { createWorkspaceSync } from "./workspace-sync.js?v=d2846dd442663407";

// Compose controllers once. Callbacks to later controllers are only invoked
// after boot, so ES module imports stay acyclic and preserve one state instance.
state.clientBuildId = document.querySelector('meta[name="product-build-id"]')?.content || "";
state.route = normalizeRoute(currentAppPath());

const forecast = createForecast({
  $, $$, api, escapeHtml, state, getPlan: activeRenderPlan, preview: (...args) => previewMapPlan(...args),
});

const copilot = createCopilotController({
  getState: () => state,
  api,
  streamMessage: streamCopilotMessage,
  selectContext: patch => patch.selected_day != null && !patch.selected_segment_id && !patch.selected_candidate_id
    ? selectMapStop({ ...patch, plan_id: activeProposalPlan()?.plan_id || state.session.accepted_plan_id, focusDay: true })
    : selectContext(patch),
  addDraft: (...args) => addCopilotDraft(...args),
  previewWithMapVisits: (...args) => previewMapPlan(...args),
  reviseBrief: text => {
    $("#brief-history").checked = !text.startsWith(SKIP_HISTORY);
    if (!$("#brief-history").checked) text = text.slice(SKIP_HISTORY.length);
    const selected = /^Departure: (\d{4}-\d{2}-\d{2})\n/.exec(text);
    $("#brief-date").value = selected?.[1] || "";
    $("#brief-text").value = text.slice(selected?.[0].length || 0);
    openTripBrief();
  },
  undoLastChange: (...args) => undoLastChangeFromChat(...args),
  settleSelection: () => state.pendingSelection || Promise.resolve(true),
  previewDraft: (...args) => previewDraft(...args),
  getPreviewState: copilotPreviewState,
  getSelectedStop: findSelectedStop,
  navigate,
  toast,
  renderAll,
  syncPreviewRuntime: syncPreviewRuntimeFromSession,
  holdPreviewLayout,
  onComposerChange: savePendingMutationInput,
  onIdle: (...args) => flushQueuedWorkspaceRefresh(...args),
  messageMemory: {
    read: () => JSON.parse(workspaceStorage.getItem(PENDING_MESSAGE_KEY) || "null"),
    write: record => record ? workspaceStorage.setItem(PENDING_MESSAGE_KEY, JSON.stringify(record))
      : workspaceStorage.removeItem(PENDING_MESSAGE_KEY),
  },
  onPreferenceChange() {
    if (state.session && state.workspace) void forecast.preferencesChanged();
    if (!state.interestRegions.enabled) return;
    if (state.route === "/app/map" && state.interestRefreshRunning) {
      void fetchInterestRegions();
      return;
    }
    resetInterestRegions();
    scheduleInterestRefresh();
  },
  reviewVisit: (...args) => reviewVisit(...args),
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
    if (state.session && !$("#app-shell").hidden) renderAll({ statusOnly: true });
  },
});

const {
  flushQueuedWorkspaceRefresh, bindWorkspaceSynchronization, refreshStaleWorkspace,
  draftImpactRequestIsCurrent, loadDraftImpactPreview,
} = createWorkspaceSync({ copilot, renderAll });
const { restoreMutationControls, renderMutationRecovery, recoverPendingMutation } = createRecoveryPanel({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, refreshStaleWorkspace,
});
const { selectContext } = createSelection({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, refreshStaleWorkspace,
  scheduleInterestRefresh: (...args) => scheduleInterestRefresh(...args),
});
const { addDraft, addCopilotDraft, undoDraft, undoDraftOperations, previewDraft } = createDraftPreview({
  copilot, mutationRecovery, renderAll, draftImpactRequestIsCurrent,
  loadDraftImpactPreview, refreshStaleWorkspace,
  refreshMapEditDialog: (...args) => refreshMapEditDialog(...args),
});
const { refreshMapEditDialog, refreshCandidateAdditionAvailability, openMapEdit } = createEditControls({
  renderAll, draftImpactRequestIsCurrent, loadDraftImpactPreview, addDraft,
});
const { submitAcceptance, undoLastAcceptedChange, undoLastChangeFromChat } = createSaveTrip({
  copilot, forecast, renderAll, refreshStaleWorkspace, undoDraft, undoDraftOperations,
});
const pins = createMapPins({
  copilot, navigate, renderAll, draftImpactRequestIsCurrent, loadDraftImpactPreview,
  selectContext, previewDraft, refreshPinEditor: (...args) => refreshPinEditor(...args),
  renderMap: (...args) => renderMap(...args),
});
const {
  setMapInteractionMode, selectMapStop, selectCustomWaypoint, reviewInterestPlace,
  reviewVisit, cancelExploratoryPin,
} = pins;
const nearby = createNearbySearch({
  selectContext, addDraft, reviewInterestPlace,
  renderMap: (...args) => renderMap(...args),
});
const { scheduleInterestRefresh, fetchInterestRegions } = nearby;
const { mapVisitEditorHtml, bindMapVisitEditor, planMapVisit, previewMapPlan } = createMapVisits({
  navigate, addDraft, previewDraft, selectMapStop, setMapInteractionMode, renderAll,
});
const { renderTrip } = createItinerary({ navigate, selectMapStop });
const {
  applyUnsafeStopFixes, registeredWeatherChoice, previewWeatherChoice, weatherChoiceHtml, previewSkipVisit,
  editVisitTime, dayActionsHtml, bindDayActions,
} = createDayActions({
  addDraft, previewDraft, openMapEdit, selectMapStop, setMapInteractionMode,
});
const { renderMap, refreshPinEditor } = createMapPanel({
  copilot, navigate, previewDraft, undoDraft, openMapEdit, submitAcceptance,
  ...pins, ...nearby, planMapVisit, editVisitTime, previewSkipVisit,
});
const { renderRepair } = createChangesPanel({
  navigate, selectContext, submitAcceptance, undoLastAcceptedChange,
  bindMapVisitEditor, mapVisitEditorHtml, bindDayActions, dayActionsHtml,
  previewWeatherChoice, registeredWeatherChoice, weatherChoiceHtml,
});
const {
  originalTripAssessment, evaluatedProposalCompareContext, evidencePresentationContext, renderCompare,
} = createComparePanel({ navigate, selectContext });
const { ineligiblePreviewEvidence, renderEvidence, renderRepairHistory } = createTripChecks({
  navigate, undoLastAcceptedChange, evidencePresentationContext, originalTripAssessment, registeredWeatherChoice,
});
const { renderContextPanel, renderMetrics } = createSidePanel({
  navigate, previewDraft, undoDraft, renderRepair, evidencePresentationContext, originalTripAssessment,
  ineligiblePreviewEvidence,
});
const { openTripBrief, bindEvents, updateActiveNav, focusWeatherChoice } = createControls({
  copilot, forecast, navigate, renderAll, bindWorkspaceSynchronization, selectContext,
  addDraft, previewDraft, undoDraft, refreshCandidateAdditionAvailability,
  cancelExploratoryPin, selectCustomWaypoint, setMapInteractionMode, fetchInterestRegions,
  applyUnsafeStopFixes, renderMap,
});
const { boot, renderStartupFailure } = createSessionStartup({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, recoverPendingMutation,
  selectContext, bindEvents, openTripBrief,
});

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
  const returningToOption = normalized === "/app/itinerary" && state.tripPreviewPlanId
    && ["/app/compare", "/app/repairs"].includes(state.route);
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
  // On phones the selected alternative sits below the entire day list.
  if (returningToOption && $("#return-to-accepted") && window.matchMedia("(max-width: 820px)").matches) {
    focusWeatherChoice();
  } else {
    $("#main-workspace").focus({ preventScroll: true });
  }
}

function renderAll({ statusOnly = false, undated = null } = {}) {
  // Revising a checked option clears the server proposal until the next
  // road check. Keep the previous view read-only during this one transition.
  const switching = state.planningVisit?.switching;
  if (switching && switching.session === state.session?.session_id && !state.session.proposal
      && state.session.draft[0]?.type === "replan_trip" && state.previewRuntime.status !== "PREVIEW_FAILED"
      && !state.workspaceConflict && !state.mutationRecovery?.blocked) {
    switching.hold();
    return;
  }
  switching?.release();
  restoreMutationControls();
  renderTrip();
  // A save notice or draft impact does not change either comparison map.
  // Rebuilding here would cancel in-flight tiles and reset the traveler's view.
  if (!statusOnly || state.route !== "/app/compare" || !$("#workspace-content [data-compare-workspace]")) {
    renderWorkspace();
  }
  renderContextPanel();
  renderMetrics();
  copilot.update();
  updateActiveNav();
  $("#map-interest-button").hidden = !["/app/map", "/app/itinerary"].includes(state.route);
  syncMapModeButtons();
  const shell = $("#app-shell");
  if (state.route === "/app/repairs" && shell.dataset.view !== "repairs") $("#toggle-checks").setAttribute("aria-expanded", "false");
  shell.dataset.view = state.route.split("/").at(-1);
  const reviewing = Boolean(state.session.draft.length || state.session.proposal);
  shell.classList.toggle("has-draft", reviewing);
  void forecast.update(false, undated);
  $("#toggle-checks").hidden = !["/app/itinerary", "/app/map", "/app/repairs"].includes(state.route);
  const candidates = Boolean(state.poiDiscovery.response?.candidates?.length);
  const layers = $("#layers-button");
  layers.querySelector("span").textContent = candidates ? "Candidates" : "Legend";
  layers.setAttribute("aria-pressed", String(candidates ? state.poiDiscovery.showLayer : true));
  if (!layers.disabled) layers.title = candidates ? "Show or hide candidate places" : "Show or hide the map legend";
  renderMutationRecovery();
}

function renderWorkspace() {
  if (state.route === "/app/compare") { disposeGeographicMap(); return renderCompare(); }
  disposeCompareWorkspace();
  if (state.route === "/app/evidence") { disposeGeographicMap(); return renderEvidence(); }
  if (state.route === "/app/repairs") { disposeGeographicMap(); return renderRepairHistory(); }
  renderMap();
}

ensureHostedLogin().then(boot).catch(renderStartupFailure);
