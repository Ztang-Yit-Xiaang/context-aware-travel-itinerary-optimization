import { api } from "./client-api.js?v=d62bc03b20ed6b95";
import { state } from "./client-state.js?v=d62bc03b20ed6b95";
import { resetInterestRegions, resetPoiDiscovery, saveInterestPreferences } from "./discovery-state.js?v=d62bc03b20ed6b95";
import { $, toast } from "./dom.js?v=d62bc03b20ed6b95";
import { normalizeInterestResponse } from "./interest-regions.js?v=d62bc03b20ed6b95";
import { normalizePoiCandidateResponse } from "./map.js?v=d62bc03b20ed6b95";
import { currentInterestResponse, interestRouteForDay, namedNearbyPlace } from "./place-cards.js?v=d62bc03b20ed6b95";
import {
  acceptedPlan, activeGeography, activeRenderPlan, findSelectedStop, operationEnabled,
  selectedAcceptedStopFeature, selectedPoiCandidate,
} from "./plan-view.js?v=d62bc03b20ed6b95";

export function createNearbySearch({ selectContext, addDraft, reviewInterestPlace, renderMap }) {
  let interestRefreshTimer = null;

  function scheduleInterestRefresh() {
    clearTimeout(interestRefreshTimer);
    if (!state.interestRegions.enabled || state.interestRegions.status !== "idle"
        || state.interestRefreshRunning || state.pendingSelection || state.route !== "/app/map"
        || state.previewRuntime?.status === "PREVIEW_RUNNING") return;
    interestRefreshTimer = setTimeout(() => { void fetchInterestRegions(); }, 0);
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

  async function fetchInterestRegions(options = {}) {
    const refreshPlaces = options?.refreshPlaces === true;
    if (state.interestRefreshRunning) {
      // Newer settings replace the running request: cancel it quietly, then
      // load again with the latest settings when it ends.
      const view = state.interestRegions;
      view.enabled = true;
      view.queuedRefresh = {refreshPlaces: refreshPlaces || view.queuedRefresh?.refreshPlaces === true};
      view.generation += 1;
      view.controller?.abort();
      return false;
    }
    state.interestRefreshRunning = true;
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
      state.interestRefreshRunning = false;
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
    if (state.pendingSelection && !(await state.pendingSelection)) {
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
    const selectionRequest = state.pendingSelection;
    const ownsContext = () => generation === state.poiDiscovery.generation
      && (!state.pendingSelection || state.pendingSelection === selectionRequest)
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

  return {
    scheduleInterestRefresh, selectInterestPlace, fetchInterestRegions, prepareReplacementDiscovery,
    fetchPoiCandidates, refreshPoiCandidateFilters, selectPoiCandidate, useSelectedCandidateReplacement,
    closePoiDiscovery,
  };
}
