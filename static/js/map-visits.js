import { updateAcceptanceControl } from "./acceptance.js?v=b5d8b9a5f746183e";
import { state } from "./client-state.js?v=b5d8b9a5f746183e";
import { sameJson } from "./data-integrity.js?v=b5d8b9a5f746183e";
import { $, escapeHtml, toast } from "./dom.js?v=b5d8b9a5f746183e";
import { durationFromConfirmationForm } from "./edit-labels.js?v=b5d8b9a5f746183e";
import { mapPlanBase, overnightOptions } from "./map-summary.js?v=b5d8b9a5f746183e";
import { activeRenderPlan, roadCheckedPreviewCanConfirm } from "./plan-view.js?v=b5d8b9a5f746183e";
import { routeTransition } from "./route-options.js?v=b5d8b9a5f746183e";
import { durationLabel } from "./trip-summary.js?v=b5d8b9a5f746183e";

export function createMapVisits({
  navigate, addDraft, previewDraft, selectMapStop, setMapInteractionMode, renderAll,
}) {
  function mapVisitEditorHtml() {
    const draft = state.session.draft[0];
    const visits = draft?.parameters?.map_visits;
    if (!visits) return "";
    const edit = state.visitEdit?.operation === draft.operation_id ? state.visitEdit : null;
    const running = state.previewRuntime.status === "PREVIEW_RUNNING";
    const drive = edit?.drive ?? draft.parameters.max_daily_drive_minutes;
    const length = edit?.length ?? draft.parameters.map_days ?? draft.parameters.total_days;
    const limits = [...new Set([180, 240, 300, 360, 420, 480, 720, drive, draft.parameters.max_daily_drive_minutes])].sort((a,b) => a-b);
    return `<form id="revise-map-plan" class="map-plan-choice">
    <strong>Adjust this trip</strong>
    ${state.previewRuntime.status === "PREVIEW_FAILED"
        ? `<p role="alert">${escapeHtml(state.previewRuntime.message)} You can change the time or retry the preview.</p>` : ""}
    ${visits.map((v, i) => `<label>${escapeHtml(v.name)} · minutes
      <input type="number" name="visit-${i}" min="15" max="480" step="1" required ${running ? "disabled" : ""} value="${escapeHtml(edit?.minutes[i] ?? v.minutes)}"></label>`).join("")}
    ${length ? `<label>Trip length
      <select name="trip-days" ${running ? "disabled" : ""}>
        ${Array.from({length: 21}, (_, i) => `<option value="${i+1}" ${length === i+1 ? "selected" : ""}>${i+1} ${i ? "days" : "day"}</option>`).join("")}
      </select></label>` : ""}
    <label>Daily driving limit
      <select name="drive-limit" ${running ? "disabled" : ""}>
        ${limits.map(n => `<option value="${n}" ${n === drive ? "selected" : ""}>${n === 720 ? "Use trip limits" : durationLabel(n) + " or less"}</option>`).join("")}
      </select>
    </label>
    ${overnightOptions(edit?.nights ?? draft.parameters.locked_nights ?? [], running)}
    <small role="status" hidden>Preview your changes before saving.</small>
    <button type="submit" hidden>Update preview</button>
    <button type="reset" hidden>Reset changes</button>
    ${running ? '<small role="status">Finding a route…</small>' : ""}
  </form>`;
  }

  function bindMapVisitEditor() {
    const form = $("#revise-map-plan");
    const draft = state.session.draft[0];
    const inputs = [...form.querySelectorAll('input[type="number"]')];
    const savedNights = draft.parameters.locked_nights || [];
    const limit = form.elements.namedItem("drive-limit");
    const days = form.elements.namedItem("trip-days");
    const initialDays = draft.parameters.map_days ?? draft.parameters.total_days;
    const sync = () => {
      const minutes = inputs.map(input => input.value);
      const nights = [...form.querySelectorAll('[name="keep-night"]:checked')].map(input => Number(input.value));
      const drive = Number(limit.value);
      const length = days ? Number(days.value) : undefined;
      if (days) days.setCustomValidity(nights.some(n => n >= length)
        ? "This trip ends before a hotel night you want to keep. Choose more days or uncheck that night." : "");
      const dirty = length !== initialDays || drive !== draft.parameters.max_daily_drive_minutes || !sameJson(nights, savedNights)
        || minutes.some((value, i) => Number(value) !== draft.parameters.map_visits[i].minutes);
      state.visitEdit = dirty ? {operation: draft.operation_id, minutes, nights, drive, length} : null;
      for (const control of form.querySelectorAll('button, small[role="status"]')) {
        control.hidden = !dirty || inputs[0].disabled;
      }
      updateAcceptanceControl();
    };
    form.addEventListener("input", sync);
    form.addEventListener("reset", event => {
      event.preventDefault();
      inputs.forEach((input, i) => { input.value = draft.parameters.map_visits[i].minutes; });
      limit.value = String(draft.parameters.max_daily_drive_minutes);
      if (days) days.value = String(initialDays);
      for (const box of form.querySelectorAll('[name="keep-night"]')) box.checked = savedNights.includes(Number(box.value));
      sync();
      inputs[0].focus();
    });
    form.addEventListener("submit", reviseMapMinutes);
    sync();
  }

  function reviseMapMinutes(event) {
    event.preventDefault();
    const draft = state.session.draft[0];
    const fields = new FormData(event.currentTarget);
    const visits = draft.parameters.map_visits.map((v, i) => ({ ...v, minutes: Number(fields.get(`visit-${i}`)) }));
    const nights = fields.getAll("keep-night").map(Number);
    const drive = Number(fields.get("drive-limit"));
    const parameters = { ...draft.parameters, map_visits: visits, locked_nights: nights, max_daily_drive_minutes: drive };
    if (fields.has("trip-days")) parameters[parameters.map_days ? "map_days" : "total_days"] = Number(fields.get("trip-days"));
    if (drive !== draft.parameters.max_daily_drive_minutes && parameters.total_days) {
      const updates = new Set(parameters.profile_updates);
      if (drive === 720) updates.delete("max_daily_drive_minutes");
      else updates.add("max_daily_drive_minutes");
      parameters.profile_updates = [...updates];
    }
    if (!sameJson(parameters, draft.parameters)) void previewMapPlan(parameters, draft.operation_id);
  }

  async function planMapVisit(submit) {
    const base = mapPlanBase();
    const { exploratoryPin: pin, snapPreview: preview } = state.mapInteraction;
    if (!base || !pin || pin.replaceId || !roadCheckedPreviewCanConfirm(preview) || preview.confirmation_required
        || !Number.isFinite(preview.snap_distance_m) || preview.snap_distance_m > 50
        || preview.operation_intent !== "add_custom_waypoint") return toast("Check road access again before planning.", true);
    if (!$("#confirm-map-waypoint-form").reportValidity()) return;
    const duration = durationFromConfirmationForm();
    const name = $("#waypoint-name").value.trim();
    if (!name || duration?.mode !== "exact") return toast("Give the place a name and select Exact for its visit length.", true);
    const visit = { name, role: $("#waypoint-role").value, minutes: duration.preferred_minutes,
      latitude_e6: Math.round(pin.latitude * 1e6), longitude_e6: Math.round(pin.longitude * 1e6) };
    const visits = base.map_visits || [];
    if (visits.some(v => v.latitude_e6 === visit.latitude_e6 && v.longitude_e6 === visit.longitude_e6)) {
      return toast("This place is already in the draft. You can change the visit length there.");
    }
    submit.disabled = true;
    submit.textContent = "Finding a day…";
    try {
      const nights = new FormData($("#confirm-map-waypoint-form")).getAll("keep-night").map(Number);
      await previewMapPlan({ ...base, map_visits: [...visits, visit], locked_nights: nights }, state.session.draft[0]?.operation_id);
    } finally {
      if (submit.isConnected) {
        submit.disabled = false;
        submit.textContent = "Preview full trip";
      }
    }
  }

  async function previewMapPlan(parameters, reviseTripId, focus) {
    if (state.planningVisit || state.previewRuntime.status === "PREVIEW_RUNNING" || state.workspaceSyncPending
        || state.session.draft[0]?.operation_id !== reviseTripId) return false;
    const sessionId = state.session.session_id;
    const revision = state.navigationRevision;
    state.planningVisit = { label: focus?.label };
    const switching = focus?.switching && reviseTripId && ["/app/itinerary", "/app/map"].includes(state.route)
      ? routeTransition(sessionId, focus.switching) : null;
    if (switching) state.planningVisit.switching = switching;
    updateAcceptanceControl();
    try {
      toast(focus?.label ? `Checking ${focus.label}…`
        : reviseTripId ? "Updating your draft and checking the route. Your saved trip is unchanged."
        : parameters.departure_date ? "Rechecking the route and overnight stops for your dates."
        : "Finding a day for your visit. Your saved trip is unchanged.");
      if (!await addDraft("replan_trip", parameters, "trip", "map", { reviseTripId })) return false;
      if (sessionId !== state.session.session_id || revision !== state.navigationRevision
          || !sameJson(state.session.draft[0]?.parameters, parameters)) return false;
      setMapInteractionMode("select");
      if (state.route !== "/app/itinerary") navigate("/app/itinerary", true);
      const navigation = state.navigationRevision;
      const done = await previewDraft();
      if (!done || sessionId !== state.session.session_id || navigation !== state.navigationRevision
          || !sameJson(state.session.draft[0]?.parameters, parameters)) return false;
      const proposal = state.session.proposal;
      if (focus && proposal?.state === "eligible" && activeRenderPlan()?.plan_id === proposal.child_plan_id
          && (state.session.selected_stop_id !== focus.place_id || state.session.selected_day !== focus.day)
          && proposal.runtime_execution?.planning_bundle?.plan?.day_assignments?.[focus.place_id] === focus.day) {
        await selectMapStop({plan_id: proposal.child_plan_id, selected_day: focus.day,
          selected_stop_id: focus.place_id, focusDay: true});
      }
      if (state.session.proposal?.state === "eligible" && window.matchMedia("(max-width: 820px)").matches) {
        document.querySelector("#workspace-content .map-preview-summary")?.scrollIntoView({block: "start"});
      }
      return true;
    } finally {
      const nextRoute = state.planningVisit?.nextRoute;
      state.planningVisit = null;
      if (switching?.release()) renderAll();
      updateAcceptanceControl();
      if (nextRoute && sessionId === state.session?.session_id
          && state.session.proposal?.state === "eligible"
          && sameJson(state.session.draft[0]?.parameters, parameters)) navigate(nextRoute);
    }
  }

  return { mapVisitEditorHtml, bindMapVisitEditor, planMapVisit, previewMapPlan };
}
