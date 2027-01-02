import { api } from "./client-api.js";
import { state } from "./client-state.js";
import { escapeHtml } from "./dom.js";

// A chat handoff and a search in Edit both end at reviewVisit. Neither a name
// nor a map label carries permission to change the itinerary.
export function placeSearchHtml(pending) {
  return `<section class="map-context-card map-search" aria-label="Find a stop">
    <form id="place-search">
      <label for="place-query">Add or replace a visit</label>
      <div class="place-entry">
        <input type="text" id="place-query" placeholder="City, park or attraction" autocomplete="off"
          enterkeyhint="search" minlength="2" maxlength="120" required>
        <button type="submit" class="primary">Search</button>
      </div>
    </form>
    ${pending ? `<p><strong>${pending.minutes} min</strong>
      · ${pending.replace_id ? "Replace a visit" : "Add a visit"}</p>` : ""}
    <p id="place-status" role="status" aria-live="polite"></p>
    <div id="place-results"></div>
    <details>
      <summary>Quick picks</summary>
      <label class="sr-only" for="coast-visit">Choose a suggested stop</label>
      <select id="coast-visit">
        <option value="">Choose a place…</option>
        ${Object.entries(state.mapConfig?.coast_visits || {}).map(([id, place]) =>
          `<option value="${escapeHtml(id)}">${escapeHtml(place.name)}</option>`).join("")}
      </select>
    </details>
  </section>`;
}

function searchKey(pending) {
  const { session_id, revision, accepted_plan_id, selected_day } = state.session;
  return JSON.stringify([session_id, revision, accepted_plan_id, selected_day, pending]);
}

// A search term becomes a custom label only when the traveler submits it,
// finds no matches and chooses the location. Never apply a stale chat name.
export function manualPinName(pending) {
  const search = state.mapInteraction.placeSearch;
  if (!search || search.key !== searchKey(pending)) return pending?.manual_name;
  const name = search.text.trim();
  return search.places?.length === 0 || name === pending?.manual_name ? name : null;
}

// A submitted name with no results is a request to choose its location.
// A tap over a drawn road can place it too. Other searches still inspect roads.
export function canPinOnRoute(pending) {
  const { mode, placeSearch, exploratoryPin, selectionKind } = state.mapInteraction;
  return mode === "edit" && !exploratoryPin && selectionKind !== "moving_waypoint"
    && placeSearch?.places?.length === 0 && !!state.session && placeSearch.key === searchKey(pending);
}

export function bindPlaceSearch(editor, pending, reviewVisit) {
  const form = editor.querySelector("#place-search");
  if (!form) return;
  const input = form.querySelector("input");
  const status = editor.querySelector("#place-status");
  const { session_id, revision, accepted_plan_id: plan_id, selected_day: day } = state.session;
  const interaction = state.mapInteraction;
  const key = searchKey(pending);
  if (interaction.placeSearch?.key !== key) {
    interaction.placeSearch?.request?.abort();
    interaction.placeSearch = {key, text: pending?.manual_name || ""};
  }
  const search = interaction.placeSearch;
  const current = () => interaction.placeSearch === search && state.session?.session_id === session_id
    && state.session.revision === revision && state.session.selected_day === day
    && state.session.accepted_plan_id === plan_id && interaction.mode === "edit" && !interaction.exploratoryPin;
  const offer = { plan_id, day, minutes: pending?.minutes || 60, replace_id: pending?.replace_id };
  input.value = search.text;

  function accessPoint(place_id) {
    if (!current()) return;
    const visit = {plan_id, day, place_id, replace_id: pending?.replace_id};
    const point = state.mapConfig?.coast_visits?.[place_id];
    if (pending && !point?.place_categories?.includes("ferry")) visit.minutes = pending.minutes;
    void reviewVisit(visit);
  }

  function draw() {
    // The panel may have been rebuilt since the request started.
    const list = editor.querySelector("#place-results");
    if (!list || !current()) return;
    const places = search.places || [];
    editor.querySelector("#place-status").textContent = search.message || "Search California or choose an entrance on the map.";
    list.replaceChildren();
    if (search.places?.length === 0 && window.matchMedia("(max-width: 820px)").matches) {
      const locate = document.createElement("button");
      locate.type = "button";
      locate.id = "show-place-map";
      locate.textContent = "Show map to place this stop";
      locate.addEventListener("click", () => {
        if (current() && canPinOnRoute(pending)) {
          document.getElementById("geographic-map")?.scrollIntoView({block: "center"});
        }
      });
      list.append(locate);
    }
    for (const point of places) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "place-result";
      const label = document.createElement("strong");
      label.textContent = point.name;
      const detail = document.createElement("span");
      detail.textContent = [point.kind, point.near && "near " + point.near].filter(Boolean).join(" · ");
      button.append(label, detail);
      button.addEventListener("click", () => {
        if (!current()) return;
        if (point.place_id) accessPoint(point.place_id);
        else void reviewVisit({...offer, pin: {...point, note: point.source === "California State Parks"
          ? "Entry mapped by California State Parks. Check current access before visiting."
          : "Approximate map location. Check the entrance before saving."}});
      });
      list.append(button);
    }
    if (places.some(p => p.source === "California State Parks")) list.insertAdjacentHTML("beforeend",
      '<a href="https://www.parks.ca.gov/?page_id=29682" rel="noopener noreferrer" target="_blank">Park entries © California State Parks</a>');
    if (places.some(p => p.source === "U.S. Census Bureau")) list.insertAdjacentHTML("beforeend",
      '<a href="https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.2026.html" rel="noopener noreferrer" target="_blank">Community locations · U.S. Census Bureau</a>');
    if (places.some(p => p.source === "OpenStreetMap")) list.insertAdjacentHTML("beforeend",
      '<a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer" target="_blank">© OpenStreetMap contributors</a>');
  }

  input.addEventListener("input", () => {
    search.request?.abort();
    Object.assign(search, {text: input.value, request: null, message: "", places: null});
    draw();
  });
  async function submit() {
    const query = input.value.trim();
    if (!current() || search.request) return;
    if (query.length < 2) {
      status.textContent = "Enter at least two characters.";
      return;
    }
    const request = new AbortController();
    Object.assign(search, {request, message: "Looking on the map…", places: null});
    draw();
    try {
      const result = await api(`/api/sessions/${session_id}/map/places`, {
        method: "POST", body: {query}, signal: request.signal,
      });
      if (!current() || search.request !== request) return;
      if (result.session_revision !== revision || !Array.isArray(result.places)) throw new Error("place_search_changed");
      search.places = result.places;
      search.message = search.places.length ? "Choose a location to check the road."
        : "No match. Try a shorter name or tap the map to place your own stop with this name.";
    } catch {
      if (search.request === request) search.message = "Search unavailable. Try again or use the map.";
    } finally {
      if (search.request === request) {
        search.request = null;
        draw();
      }
    }
  }
  draw();
  form.addEventListener("submit", event => { event.preventDefault(); void submit(); });
  editor.querySelector("#coast-visit").addEventListener("change", event => {
    if (event.target.value) accessPoint(event.target.value);
  });
  if (pending && !search.request && !search.message && input.value.trim().length >= 2) void submit();
}
