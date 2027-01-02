import { api, isBuildMismatch, renderBuildRecovery } from "./client-api.js?v=13b6229ccfe60cc3";
import { PENDING_MUTATION_KEY, SESSION_STORAGE_KEY, state, workspaceStorage } from "./client-state.js?v=13b6229ccfe60cc3";
import { accountName, loadTripHealth, signOutHosted } from "./deployment-client.js?v=13b6229ccfe60cc3";
import { interestPreferencesKey } from "./discovery-state.js?v=13b6229ccfe60cc3";
import { $, escapeHtml, restorePendingMutationInput, toast } from "./dom.js?v=13b6229ccfe60cc3";
import { activeProposalPlan, findSelectedStop, recommendedAlternativeId } from "./plan-view.js?v=13b6229ccfe60cc3";
import { syncPreviewRuntimeFromSession } from "./preview-validation.js?v=13b6229ccfe60cc3";
import { restoreInterestPreferences } from "./workspace-storage.js?v=13b6229ccfe60cc3";

export function createSessionStartup({
  copilot, mutationRecovery, renderAll, loadDraftImpactPreview, recoverPendingMutation, selectContext,
  bindEvents, openTripBrief,
}) {
  async function boot() {
    try {
      // From here, health, sign-in and session recovery own the loading screen.
      $(".startup-retry")?.remove();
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
      else await copilot.restore({startup: true});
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

  return { boot, renderStartupFailure };
}
