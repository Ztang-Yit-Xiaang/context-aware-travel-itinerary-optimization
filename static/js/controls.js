import { SKIP_HISTORY, normalizeRoute, state } from "./client-state.js?v=0f0482c4adab87ea";
import { accountName, appRouteUrl, currentAppPath, signOutHosted } from "./deployment-client.js?v=0f0482c4adab87ea";
import { resetInterestRegions } from "./discovery-state.js?v=0f0482c4adab87ea";
import { $, $$, savePendingMutationInput, toast } from "./dom.js?v=0f0482c4adab87ea";

export function createControls({
  copilot, forecast, navigate, renderAll, bindWorkspaceSynchronization, selectContext, addDraft,
  previewDraft, undoDraft, refreshCandidateAdditionAvailability, cancelExploratoryPin, selectCustomWaypoint,
  setMapInteractionMode, fetchInterestRegions, applyUnsafeStopFixes, renderMap,
}) {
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

  function focusWeatherChoice() {
    const alert = $("#day-weather");
    if (alert) alert.open = true;
    const button = $("#preview-weather");
    button?.focus({ preventScroll: true });
    button?.closest(".weather-choice")?.scrollIntoView({ block: "start" });
    // Keep the action reachable even if the whole card won't fit in landscape.
    button?.scrollIntoView({ block: "nearest" });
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
    $("#jump-weather").addEventListener("click", focusWeatherChoice);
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

  return { openTripBrief, bindEvents, updateActiveNav, focusWeatherChoice };
}
