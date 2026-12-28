import { state } from "./client-state.js?v=237cc9ccb6703b9c";
import { resolveCompareSelection } from "./compare.js?v=237cc9ccb6703b9c";
import { savedDriveLink, skipVisitButton } from "./directions.js?v=237cc9ccb6703b9c";
import { $, $$, escapeHtml } from "./dom.js?v=237cc9ccb6703b9c";
import {
  acceptedPlan, activeRenderPlan, canRunEvaluatedPreview, currentUnsafeStopFixes, planPresentationEvidence,
  planRouteMinutes, readableRouteAnchor, recommendedAlternativeId,
} from "./plan-view.js?v=237cc9ccb6703b9c";
import { dayDriving, durationLabel, stayDays, tripDifference, weatherReplacement } from "./trip-summary.js?v=237cc9ccb6703b9c";

export function createDayActions({
  addDraft, previewDraft, openMapEdit, selectMapStop, setMapInteractionMode,
}) {
  let unsafeStopFixActive = false;

  // The traveler's edit stays in the draft; the replacement joins it and the
  // whole draft is previewed once, so both changes are checked together.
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
    if (state.pendingSelection || !current || current.alternative.content_hash !== choice.alternative.content_hash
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
        if (!selected || state.pendingSelection || navigation !== state.navigationRevision
            || sessionId !== state.session.session_id || state.session.selected_day !== day
            || acceptedPlan(state.workspace.geography)?.content_hash !== parent.content_hash
            || registeredWeatherChoice(parent)?.alternative.content_hash !== current.alternative.content_hash) return;
      }
      if (!await addDraft("replace_nearby", { candidate_id }, replaces_stop_id)) return;
      const [op] = state.session.draft;
      if (sessionId !== state.session.session_id || parent.plan_id !== state.session.accepted_plan_id
          || state.session.draft.length !== 1 || op.type !== "replace_nearby"
          || op.target !== replaces_stop_id || op.parameters?.candidate_id !== candidate_id
          || state.pendingSelection || !canRunEvaluatedPreview()) return;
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

  async function previewSkipVisit(event) {
    const target = event.currentTarget.dataset.skipVisit;
    if (state.pendingSelection || state.workspaceSyncPending || state.undoPending) return;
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
    const current = () => revision === state.navigationRevision && !state.pendingSelection && !state.workspaceSyncPending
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

  return {
    applyUnsafeStopFixes, registeredWeatherChoice, previewWeatherChoice, weatherChoiceHtml,
    previewSkipVisit, editVisitTime, dayActionsHtml, bindDayActions,
  };
}
