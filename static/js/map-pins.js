import { api, apiErrorMessage } from "./client-api.js?v=1a4cf5e8f9c6da55";
import { state } from "./client-state.js?v=1a4cf5e8f9c6da55";
import { installDraftMutationSession, resetPoiDiscovery } from "./discovery-state.js?v=1a4cf5e8f9c6da55";
import { $, syncMapModeButtons, toast } from "./dom.js?v=1a4cf5e8f9c6da55";
import { draftCombinationBlocker } from "./draft-rules.js?v=1a4cf5e8f9c6da55";
import { durationFromConfirmationForm, snapOperationIntent } from "./edit-labels.js?v=1a4cf5e8f9c6da55";
import { mapPlanBase } from "./map-summary.js?v=1a4cf5e8f9c6da55";
import { manualPinName } from "./map-place-search.js?v=1a4cf5e8f9c6da55";
import {
  canRunEvaluatedPreview, confirmedMapDraftState, mapEditCapability, roadCheckedPreviewCanConfirm,
} from "./plan-view.js?v=1a4cf5e8f9c6da55";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=1a4cf5e8f9c6da55";

export function createMapPins({
  copilot, navigate, renderAll, draftImpactRequestIsCurrent, loadDraftImpactPreview, selectContext,
  previewDraft, refreshPinEditor, renderMap,
}) {
  function setMapInteractionMode(mode) {
    if (!["select", "edit"].includes(mode)) return;
    state.mapInteraction.mode = mode;
    if (mode !== "edit") {
      state.mapInteraction.pendingVisit = null;
      state.mapInteraction.placeSearch?.request?.abort();
      state.mapInteraction.placeSearch = null;
    }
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
    else requestAnimationFrame(() => $("#place-query")?.focus());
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
    const previous = state.mapInteraction.exploratoryPin;
    if (!placeName && previous?.placeName && !previous.targetWaypointId
        && state.mapInteraction.snapPreview?.code === "map_snap_too_far") {
      placeName = previous.placeName;
      raw = {...raw, minutes: previous.fields?.["waypoint-duration-preferred"], replace_id: previous.replaceId};
    }
    const visit = pendingVisit();
    if (!placeName) {
      placeName = manualPinName(visit);
      if (visit) raw = {...raw, minutes: visit.minutes, replace_id: visit.replace_id};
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

  return {
    setMapInteractionMode, selectMapStop, selectRouteLeg, selectCustomWaypoint,
    beginCustomWaypointRelocation, beginCustomWaypointDragPreview, reviewInterestPlace, reviewVisit,
    pendingVisit, createExploratoryPin, cancelExploratoryPin, requestExploratorySnapPreview,
    confirmMapWaypoint,
  };
}
