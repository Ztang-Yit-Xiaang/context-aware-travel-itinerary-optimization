import { previewCanBeAccepted, previewClaimText, updateAcceptanceControl } from "./acceptance.js?v=3a9ea292a12fca72";
import { state } from "./client-state.js?v=3a9ea292a12fca72";
import { dayJourneyHtml, textRoutePanelHtml, textualRouteEvidence } from "./directions.js?v=3a9ea292a12fca72";
import { resetInterestRegions, saveInterestPreferences } from "./discovery-state.js?v=3a9ea292a12fca72";
import { $, $$, escapeHtml, toast } from "./dom.js?v=3a9ea292a12fca72";
import { mapInspectorHtml, mapPreviewSummaryHtml } from "./map-inspector.js?v=3a9ea292a12fca72";
import { yosemiteGuideHtml } from "./map-summary.js?v=3a9ea292a12fca72";
import { disposeGeographicMap, renderGeographicMap } from "./map.js?v=3a9ea292a12fca72";
import {
  candidateExplorerHtml, currentInterestResponse, interestExplorerHtml, interestLayerVisible,
  interestMapSummaryHtml, interestPlaceListHtml,
} from "./place-cards.js?v=3a9ea292a12fca72";
import {
  acceptedPlan, activeAlternativeId, activeGeography, activeProposalPlan, activeRenderPlan,
  confirmedMapDraftState, copilotPreviewState, currentUnsafeStopFixes, durationInputRows,
  hasRouteCheckedOnlyDraft, humanLabel, mapEditCapability, readableRouteAnchor, routeGapFeatures,
  routeNamePair, routeSummaryForPlan, skipWeatherMessage, stopNameForId, unsafeStopFixLabel,
  validatedRouteFeatures,
} from "./plan-view.js?v=3a9ea292a12fca72";
import { localEditMatchesTrip } from "./preview-validation.js?v=3a9ea292a12fca72";
import { stayDays } from "./trip-summary.js?v=3a9ea292a12fca72";

export function createMapPanel({
  copilot, navigate, previewDraft, undoDraft, openMapEdit, submitAcceptance, beginCustomWaypointDragPreview,
  beginCustomWaypointRelocation, cancelExploratoryPin, confirmMapWaypoint, createExploratoryPin,
  pendingVisit, requestExploratorySnapPreview, reviewInterestPlace, reviewVisit, selectCustomWaypoint,
  selectMapStop, selectRouteLeg, setMapInteractionMode, closePoiDiscovery, fetchInterestRegions,
  fetchPoiCandidates, prepareReplacementDiscovery, refreshPoiCandidateFilters, scheduleInterestRefresh,
  selectInterestPlace, selectPoiCandidate, useSelectedCandidateReplacement, planMapVisit, editVisitTime,
  previewSkipVisit,
}) {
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
      ${state.route === "/app/map" ? (state.mapInteraction.mode === "edit"
        ? '<button type="button" id="context-select-mode">Finish editing</button>'
        : '<button type="button" id="context-edit-mode">Edit on map</button>') : ""}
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
    $("#context-select-mode")?.addEventListener("click", () => setMapInteractionMode("select"));
    $("#context-edit-mode")?.addEventListener("click", () => setMapInteractionMode("edit"));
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
        if (editing && selected && !state.pendingSelection && state.mapInteraction.mode === "edit"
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

  return { renderMap, refreshPinEditor };
}
