import { previewRouteSummary } from "./acceptance.js?v=1a4cf5e8f9c6da55";
import { state } from "./client-state.js?v=1a4cf5e8f9c6da55";
import { appRouteUrl } from "./deployment-client.js?v=1a4cf5e8f9c6da55";
import { skipVisitButton } from "./directions.js?v=1a4cf5e8f9c6da55";
import { escapeHtml, formatMetric, safeExternalLink, unavailable } from "./dom.js?v=1a4cf5e8f9c6da55";
import { MAP_DRAFT_OPERATION_TYPES, typedEditCapability } from "./draft-rules.js?v=1a4cf5e8f9c6da55";
import {
  draftStateHtml, formatDurationConstraint, operationDisplayName, routeDistanceLabel, routeDraftOperations,
  routeDurationLabel, snapOperationIntent, sourceFreshnessHtml, stopDraftOperations,
} from "./edit-labels.js?v=1a4cf5e8f9c6da55";
import {
  destinationInformationHtml, mapPlanBase, mapVisitImpact, overnightOptions, personalDays, plannedVisits,
} from "./map-summary.js?v=1a4cf5e8f9c6da55";
import {
  acceptedPlan, durationInputRows, findRouteLeg, findSelectedStop, humanLabel, insertionSlotLabel,
  mapEditCapability, roadCheckedPreviewCanConfirm, routeNamePair, selectedAcceptedRouteFeature,
  selectedDraftWaypoint, stopNameForId,
} from "./plan-view.js?v=1a4cf5e8f9c6da55";
import { interestLayerVisible } from "./place-cards.js?v=1a4cf5e8f9c6da55";
import { diffChangedDays } from "./route-validation.js?v=1a4cf5e8f9c6da55";
import { datedRepairDetailsHtml, timeWindowLabel } from "./trip-evidence.js?v=1a4cf5e8f9c6da55";
import { checkedDayBudget } from "./trip-forecast.js?v=1a4cf5e8f9c6da55";
import { dayDriving, durationLabel } from "./trip-summary.js?v=1a4cf5e8f9c6da55";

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
    if (interaction.mode !== "edit" && interestLayerVisible()) return "";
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
      : preview?.code === "map_snap_too_far" && pin.placeName && !isRelocation
        ? "No road close enough. Click an entrance on the map to keep this visit, or cancel to search again."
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
      ${preview.confirmation_required ? `<label class="snap-warning-ack"><input id="snap-warning-ack" type="checkbox" required> Use the road ${escapeHtml(Math.round(Number(preview.snap_distance_m)))} m from my pin.</label>` : ""}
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
    </form>` : "";
    return `<section class="map-context-card exploratory" aria-labelledby="map-context-title">
      <h3 id="map-context-title">${isRelocation ? "Move a stop" : replaced ? "Replace a stop" : routeOnly ? "Add a waypoint" : pin.intent === "explore_only" ? "Explore a point" : "Add a stop"}</h3>
      ${pin.placeName && !isRelocation && !confirmable ? `<strong>${escapeHtml(pin.placeName)}</strong>` : ""}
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

export { mapInspectorHtml, mapPreviewSummaryHtml };
