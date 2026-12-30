import { state } from "./client-state.js?v=b5d8b9a5f746183e";
import { candidateStateLabel, escapeHtml, safeExternalLink, unavailable } from "./dom.js?v=b5d8b9a5f746183e";
import { interestPlacesInRegion } from "./interest-regions.js?v=b5d8b9a5f746183e";
import {
  acceptedPlan, activeGeography, activeRenderPlan, humanLabel, operationEnabled, selectedPoiCandidate,
} from "./plan-view.js?v=b5d8b9a5f746183e";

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
  // Keep retry available if the layer fails while editing a stop.
  if (state.mapInteraction.mode === "edit" && !view.selectedId && view.status !== "failed") return "";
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

function interestRouteForDay(plan) {
  const { selected_day, selected_segment_id, selected_stop_id } = state.session;
  const legs = (plan?.validated_legs?.features || []).map(feature => feature.properties)
    .filter(leg => leg?.day === selected_day && leg.route_leg_id);
  return legs.find(leg => leg.route_leg_id === selected_segment_id)
    || legs.find(leg => selected_stop_id && [leg.origin_id, leg.destination_id].includes(selected_stop_id))
    || legs[0];
}

export {
  candidateExplorerHtml, currentInterestResponse, namedNearbyPlace, interestPlaceListHtml,
  interestLayerVisible, interestMapSummaryHtml, interestExplorerHtml, interestRouteForDay,
};
