import { state } from "./client-state.js?v=9d48424d141dbd50";
import { $, escapeHtml, toast } from "./dom.js?v=9d48424d141dbd50";
import {
  ENDPOINT_STOP_ROLES, TYPED_EDIT_VOCABULARIES, draftCombinationBlocker, typedEditCapability,
  typedEditContract,
} from "./draft-rules.js?v=9d48424d141dbd50";
import { operationDisplayName } from "./edit-labels.js?v=9d48424d141dbd50";
import {
  acceptedPlan, activeGeography, canRunEvaluatedPreview, findSelectedStop, hasRouteCheckedOnlyDraft,
  humanLabel, operationEnabled, routeNamePair, selectedAcceptedRouteFeature, selectedAcceptedStopFeature,
} from "./plan-view.js?v=9d48424d141dbd50";
import { canonicalTimeWindowParameters } from "./schedule-validation.js?v=9d48424d141dbd50";

export function createEditControls({
  renderAll, draftImpactRequestIsCurrent, loadDraftImpactPreview, addDraft,
}) {
  function optionsHtml(values, selected = null, { protectedValues = [], labels = {} } = {}) {
    return values.map((value) => {
      const isProtected = protectedValues.includes(value);
      const label = labels[value] || humanLabel(value);
      return `<option value="${escapeHtml(value)}" ${value === selected ? "selected" : ""} ${isProtected ? "disabled" : ""}>${escapeHtml(label)}${isProtected ? " · permission required" : ""}</option>`;
    }).join("");
  }

  function durationModeSemantics(mode) {
    const capability = typedEditCapability("set_stop_duration");
    if (!capability
        || !Array.isArray(capability.supported_evaluated_modes)
        || !Array.isArray(capability.draft_only_modes)
        || !TYPED_EDIT_VOCABULARIES.duration_modes.includes(mode)) return null;
    if (capability.supported_evaluated_modes.includes(mode)) {
      return { feedback_tier: "evaluated", blocking_code: null };
    }
    if (capability.draft_only_modes.includes(mode)) {
      return {
        feedback_tier: "draft_only",
        blocking_code: capability.unsupported_mode_blocking_code,
      };
    }
    return null;
  }

  function durationModeOptionsHtml(selected = "exact") {
    const labels = Object.fromEntries(TYPED_EDIT_VOCABULARIES.duration_modes.map((mode) => {
      const semantics = durationModeSemantics(mode);
      const suffix = semantics?.feedback_tier === "evaluated" ? "evaluated preview" : "draft only";
      return [mode, `${humanLabel(mode)} · ${suffix}`];
    }));
    return optionsHtml(TYPED_EDIT_VOCABULARIES.duration_modes, selected, { labels });
  }

  function durationCapabilityNote(mode) {
    const semantics = durationModeSemantics(mode);
    if (!semantics) {
      return '<p class="typed-capability-note is-blocked" data-duration-capability-note>Duration capability unavailable. Restart the local product.</p>';
    }
    if (semantics.feedback_tier === "evaluated") {
      return `<p class="typed-capability-note is-evaluated" data-duration-capability-note>Use 15–480 minutes in 15-minute steps. Preview checks the resulting schedule.</p>`;
    }
    return `<p class="typed-capability-note is-draft-only" data-duration-capability-note>This duration mode remains draft only; full evaluation is unavailable (${escapeHtml(humanLabel(semantics.blocking_code))}).</p>`;
  }

  function roleSemantics(role) {
    const capability = typedEditCapability("set_stop_role");
    if (!capability || !TYPED_EDIT_VOCABULARIES.stop_roles.includes(role)) return null;
    if (capability.supported_evaluated_roles.includes(role)) {
      return { feedback_tier: "evaluated", blocking_code: null };
    }
    if (capability.draft_only_roles.includes(role)) {
      return { feedback_tier: "draft_only", blocking_code: capability.unsupported_role_blocking_code };
    }
    return null;
  }

  function roleOptionsHtml(selected = null) {
    const placeholder = '<option value="" disabled selected>Unavailable — choose a trip role</option>';
    const labels = Object.fromEntries(TYPED_EDIT_VOCABULARIES.stop_roles.map((role) => [
      role,
      `${humanLabel(role)} · ${roleSemantics(role)?.feedback_tier === "evaluated" ? "evaluated preview" : "draft only"}`,
    ]));
    return `${selected === null ? placeholder : ""}${optionsHtml(
      TYPED_EDIT_VOCABULARIES.stop_roles, selected, { labels },
    )}`;
  }

  function roleCapabilityNote(role) {
    const semantics = roleSemantics(role);
    if (role === "") {
      return '<p class="typed-capability-note" data-role-capability-note>Leave this blank to change only the day or visit time.</p>';
    }
    if (!semantics) {
      return '<p class="typed-capability-note is-blocked" data-role-capability-note>Role capability unavailable. Restart the local product.</p>';
    }
    if (semantics.feedback_tier === "evaluated") {
      if (ENDPOINT_STOP_ROLES.includes(role)) {
        return '<p class="typed-capability-note is-evaluated" data-role-capability-note>This global trip endpoint requires an evaluated route preview. Origin is first on the first trip day; destination is last on the last trip day. Clear the previous endpoint role in the same draft before replacing it.</p>';
      }
      return '<p class="typed-capability-note is-evaluated" data-role-capability-note>This trip-specific user-declared use is evaluated-preview capable. Place identity and categories stay unchanged; semantic fit and recommendation remain Unavailable.</p>';
    }
    return `<p class="typed-capability-note is-draft-only" data-role-capability-note>This structural role remains draft only; evaluated repair is unavailable (${escapeHtml(humanLabel(semantics.blocking_code))}).</p>`;
  }

  // The typed day form stages the evaluated cross-day move when the server keeps
  // set_stop_day draft-only, so the visible "Move to day" control is never a dead end.
  function dayEditType() {
    return typedEditCapability("set_stop_day")?.enabled !== true && operationEnabled("move_day")
      ? "move_day"
      : "set_stop_day";
  }

  function typedCapabilityNote(type) {
    const capability = typedEditCapability(type);
    if (!capability) return '<p class="typed-capability-note is-blocked">Capability contract unavailable. Restart the local product.</p>';
    if (!capability.enabled) {
      return `<p class="typed-capability-note is-blocked">Unavailable: ${escapeHtml(humanLabel(capability.blocking_code))}.</p>`;
    }
    if (capability.feedback_tier === "evaluated"
        && capability.preview_executable === true
        && capability.evaluated_repair === true) {
      return '<p class="typed-capability-note is-evaluated">Evaluated-preview capable after server validation.</p>';
    }
    return `<p class="typed-capability-note is-draft-only">Draft only; full evaluation is not supported for this edit${capability.blocking_code ? ` (${escapeHtml(humanLabel(capability.blocking_code))})` : ""}.</p>`;
  }

  function typedDurationFields(prefix, mode = "exact", current = null) {
    const enabled = {
      preferred: ["exact", "preferred"].includes(mode),
      minimum: ["minimum", "range"].includes(mode),
      maximum: ["maximum", "range"].includes(mode),
    };
    const row = (field, label) => `<label data-duration-field="${field}" ${enabled[field] ? "" : "hidden"}>${label}
    <input name="${prefix}-${field}" type="number" min="15" max="480" step="15" ${enabled[field] ? "required" : "disabled"}
      ${mode === "exact" && field === "preferred" && Number.isInteger(current) ? `value="${current}"` : ""}>
  </label>`;
    return `${row("preferred", mode === "exact" ? "Exact visit minutes" : "Preferred visit minutes")}
    ${row("minimum", "Minimum visit minutes")}${row("maximum", "Maximum visit minutes")}`;
  }

  function typedImpactSummaryHtml() {
    if (state.typedImpact.status === "idle" && !state.session.draft.length) {
      return '<section class="typed-impact"><p>The active draft is empty.</p></section>';
    }
    if (state.typedImpact.status === "loading") return '<section class="typed-impact" role="status"><strong>Checking draft impact…</strong></section>';
    const response = state.typedImpact.response;
    if (!response) {
      return `<section class="typed-impact is-blocked" role="status"><strong>Draft impact unavailable</strong><p>${escapeHtml(state.typedImpact.error || "The server-owned impact preview has not loaded.")}</p><button type="button" class="secondary" data-retry-draft-impact>Retry draft impact check</button></section>`;
    }
    const summary = response.summary;
    const rows = response.operations.map((row) => `<li><strong>${escapeHtml(operationDisplayName(row.type))}</strong>
    <span>${row.feedback_tier === "evaluated" ? "Evaluated-preview capable" : "Draft only; not evaluated"} · ${escapeHtml(row.changed_attributes.map(humanLabel).join(", ") || "No changed attributes reported")}</span></li>`).join("");
    const blockers = summary.blocking_codes.length
      ? `<p class="typed-impact-blocker"><strong>Preview blocked:</strong> ${escapeHtml(summary.blocking_codes.map(humanLabel).join(", "))}. Undo or revise the conflicting draft before evaluation.</p>`
      : "";
    return `<section class="typed-impact" aria-labelledby="typed-impact-title">
    <h3 id="typed-impact-title">Draft impact</h3>
    <p><strong>${summary.operation_count}</strong> operation${summary.operation_count === 1 ? "" : "s"} · ${summary.evaluated_executable_count} evaluated-preview capable · ${summary.draft_only_count} draft only.</p>
    ${rows ? `<ul>${rows}</ul>` : "<p>The active draft is empty.</p>"}
    ${blockers}
    <p class="truth-note">Not certified. The accepted parent remains unchanged.</p>
  </section>`;
  }

  function stopTypedEditorHtml(stop, properties) {
    const contract = typedEditContract();
    if (!contract) return '<p class="typed-editor-recovery">Typed editing is unavailable because the capability contract is invalid. Restart the local product.</p>';
    const vocab = contract.vocabularies;
    const currentDay = Number(properties?.day || stop.day || state.session.selected_day || 1);
    const windowRule = properties?.time_window_constraint;
    const timedVenue = properties?.place_categories?.includes("place_of_worship");
    const stagedTime = state.session.draft?.some(op => op.target === stop.id && op.type === "set_stop_duration");
    const currentOrder = Number.isInteger(properties?.sequence_index)
      ? Math.max(0, properties.sequence_index - 1)
      : 0;
    // Count the accepted plan's stops: the order form edits the accepted day, and
    // the workspace timeline still describes the original trip after an accept.
    const acceptedStops = acceptedPlan(activeGeography())?.stops?.features;
    const currentDayStopCount = Array.isArray(acceptedStops)
      ? acceptedStops.filter((feature) => Number(feature.properties?.day) === currentDay).length
      : state.workspace.timeline.find((day) => day.day === currentDay)?.stops?.length || 0;
    const commitmentCapability = typedEditCapability("set_stop_commitment");
    const attributeCapability = typedEditCapability("set_attribute_constraint");
    return `<div class="typed-editor" data-editor-kind="stop">
    <header class="typed-editor-heading"><div><span class="eyebrow">Day ${currentDay}${Number.isFinite(properties?.visit_duration_minutes) ? ` · ${properties.visit_duration_minutes} min planned` : ""}</span><h3>${escapeHtml(stop.name)}</h3></div>
      ${state.session.draft?.length ? '<span class="status-pill warning">Draft, not accepted</span>' : ""}</header>
    <p>Make a change, then preview the route. Your trip stays the same until you confirm.</p>
    <details class="edit-info"><summary>How drafts work</summary>
      <p>Each save appends exactly one server-validated operation. Draft-only edits cannot be previewed.</p>
      <p class="truth-note" data-combination-policy>Preview repair evaluates the complete supported draft as one proposed itinerary. Conflicting or draft-only changes block preview. Protected rules still apply.</p>
    </details>
    <details ${timedVenue || stagedTime ? "" : "open"}><summary>Role, day, and order</summary>
      <form class="typed-operation-form" data-typed-operation="set_stop_role">
        <label>Itinerary role<select name="role" data-role-select required>${roleOptionsHtml(properties?.itinerary_role ?? null)}</select></label>
        <div class="field-help">Choose how you’ll use this stop. Changing the start or end of the trip requires a new route check.
          <details><summary>What changes with a role?</summary><p>A visit role is a trip-specific user-declared use. It does not change the PlaceEntity identity or categories, route or schedule.</p></details></div>
        ${roleCapabilityNote(properties?.itinerary_role ?? "")}<button type="submit">Save role draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="${dayEditType()}" data-current-day="${currentDay}">
        <label>Move to day<select name="day">${(state.acceptedTimeline || state.workspace.timeline).map((day) => `<option value="${day.day}" ${day.day === currentDay ? "selected" : ""}>Day ${day.day}</option>`).join("")}</select></label>
        <p class="field-help">This visit moves to the end of the chosen day. Preview checks the new drive and the rest of your trip.</p>
        ${typedCapabilityNote("set_stop_day")}<button type="submit">Save day draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_stop_order">
        <input name="day" type="hidden" value="${currentDay}">
        <div class="typed-inline-fields"><span class="typed-readonly-value"><small>Accepted day</small><strong>Day ${currentDay}</strong></span>
          <label>Position in Day ${currentDay}<select name="sequence_position">${Array.from(
      { length: currentDayStopCount },
      (_, index) => `<option value="${index + 1}" ${index === currentOrder ? "selected" : ""}>${index + 1}${index === 0 ? " · first" : ""}</option>`,
    ).join("")}</select><small>Positions are shown starting at 1. This reorders only within the accepted day.</small></label></div>
        ${typedCapabilityNote("set_stop_order")}<button type="submit" ${currentDayStopCount > 1 ? "" : 'disabled title="This accepted day has only one stop, so no different order exists"'}>Save order draft</button>
      </form>
    </details>
    <details ${timedVenue ? "open" : ""}><summary>Duration and time window</summary>
      ${timedVenue ? '<p class="field-help">These are your travel plans. Confirm visitor access and service times with the venue.</p>' : ""}
      <form class="typed-operation-form" data-typed-operation="set_stop_duration">
        <label>Duration rule<select name="duration_mode" data-duration-mode>${durationModeOptionsHtml("exact")}</select></label>
        <div data-duration-fields>${typedDurationFields("duration", "exact", properties?.visit_duration_minutes)}</div>
        ${durationCapabilityNote("exact")}<button type="submit">Use this duration</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_stop_time_window">
        <div class="typed-inline-fields"><label>${timedVenue ? "Earliest visit start" : "Earliest service admission"}<input name="earliest_arrival" type="time" value="${escapeHtml(windowRule?.earliest_arrival || "")}" aria-describedby="time-window-help"></label>
          <label>Latest departure after visit<input name="latest_departure" type="time" value="${escapeHtml(windowRule?.latest_departure || "")}" aria-describedby="time-window-help"></label></div>
        <div class="field-help" id="time-window-help">Set a start time, a departure deadline or both. Use local time on the same day.
          <details><summary>How timing works</summary><p>Raw road arrival may be earlier. Your visit waits until the start time and must end by the departure deadline. This is separate from place opening hours and is not a latest-start rule. Cross-midnight windows are not supported.</p></details></div>
        ${typedCapabilityNote("set_stop_time_window")}<button type="submit">Save time-window draft</button>
      </form>
    </details>
    <details><summary>Commitment and attribute constraints</summary>
      <form class="typed-operation-form" data-typed-operation="set_stop_commitment">
        <label>Commitment strength<select name="strength">${optionsHtml(vocab.commitment_strengths, "prefer_keep", { protectedValues: commitmentCapability.protected_strengths })}</select></label>
        <label>Scope lifetime<select name="scope_lifetime">${optionsHtml(vocab.scope_lifetimes, "current_repair_session")}</select></label>
        <p class="field-help">Must keep and Booked require a later explicit permission flow and cannot be selected here.</p>
        ${typedCapabilityNote("set_stop_commitment")}<button type="submit">Save commitment draft</button>
      </form>
      <form class="typed-operation-form" data-typed-operation="set_attribute_constraint">
        <label>Attribute<select name="attribute" data-attribute-kind>${optionsHtml(vocab.attributes, "existence")}</select></label>
        <div data-attribute-value></div>
        <label>Strength<select name="strength">${optionsHtml(vocab.commitment_strengths, "prefer_keep", { protectedValues: attributeCapability.protected_strengths })}</select></label>
        <label>Scope lifetime<select name="scope_lifetime">${optionsHtml(vocab.scope_lifetimes, "current_repair_session")}</select></label>
        ${typedCapabilityNote("set_attribute_constraint")}<button type="submit">Save attribute constraint</button>
      </form>
    </details>
    ${typedImpactSummaryHtml()}
  </div>`;
  }

  function routeTypedEditorHtml(routeProperties, routePlan) {
    const contract = typedEditContract();
    if (!contract) return '<p class="typed-editor-recovery">Typed route editing is unavailable because the capability contract is invalid. Restart the local product.</p>';
    const names = routeNamePair(routeProperties, routePlan);
    const issueCapability = typedEditCapability("report_route_issue");
    const preferenceCapability = typedEditCapability("change_route_preference");
    return `<div class="typed-editor" data-editor-kind="route">
    <header class="typed-editor-heading"><div><span class="eyebrow">Router-owned segment</span><h3>${escapeHtml(names.origin)} → ${escapeHtml(names.destination)}</h3></div><span class="status-pill success">Road evidence</span></header>
    <p>The route geometry is not freehand-editable. A report is a typed draft instruction and does not itself claim a closure or a feasible reroute.</p>
    <form class="typed-operation-form" data-typed-operation="report_route_issue">
      <label>Issue type<select name="issue_type">${optionsHtml(contract.vocabularies.route_issue_types, "suspected_closure")}</select></label>
      <label>Optional note<textarea name="note" maxlength="500" rows="3" placeholder="Describe what you observed; do not paste credentials or private data."></textarea></label>
      ${typedCapabilityNote("report_route_issue")}<button type="submit" ${issueCapability.enabled ? "" : "disabled"}>Add route issue draft</button>
    </form>
    <section class="disabled-capability" aria-label="Unavailable route preference editing">
      <h4>Route preference</h4><p>${escapeHtml(humanLabel(preferenceCapability.blocking_code))}. No simulated scenic, toll, highway, or mode change is applied.</p>
      <button type="button" disabled data-icon="route-preference">Change route preference</button>
    </section>
    ${typedImpactSummaryHtml()}
  </div>`;
  }

  function typedEditSurfaceHtml() {
    const geography = activeGeography();
    if (state.mapInteraction.selectionKind === "route_leg") {
      const routePlan = acceptedPlan(geography);
      const routeFeature = selectedAcceptedRouteFeature(geography);
      return routeFeature ? routeTypedEditorHtml(routeFeature.properties, routePlan)
        : '<p class="typed-editor-recovery">Select a road-validated route leg from the accepted plan. Repair-preview route legs cannot be edited in place.</p>';
    }
    const stop = findSelectedStop();
    const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
    const feature = selectedAcceptedStopFeature(geography);
    if (stop && feature && parentTargets.has(stop.id)) {
      return stopTypedEditorHtml(stop, feature.properties || {});
    }
    return '<p class="typed-editor-recovery">Select an accepted-plan stop or a road-validated route leg. Repair-preview markers cannot be edited in place.</p>';
  }

  function renderAttributeValueEditor(form) {
    const container = form.querySelector("[data-attribute-value]");
    const attribute = form.elements.attribute.value;
    const dayOptions = (state.acceptedTimeline || state.workspace.timeline).map(
      (day) => `<option value="${day.day}">Day ${day.day}</option>`,
    ).join("");
    if (attribute === "existence") {
      container.innerHTML = '<label class="typed-checkbox"><input name="attribute_existence" type="checkbox" checked> Keep this stop in the itinerary</label>';
    } else if (attribute === "day") {
      container.innerHTML = `<label>Required day<select name="attribute_day">${dayOptions}</select></label>`;
    } else if (attribute === "duration") {
      container.innerHTML = `<label>Duration rule<select name="attribute_duration_mode" data-duration-mode>${optionsHtml(TYPED_EDIT_VOCABULARIES.duration_modes, "exact")}</select></label>
      <div data-duration-fields>${typedDurationFields("attribute-duration", "exact")}</div>`;
    } else if (attribute === "sequence_order") {
      container.innerHTML = `<div class="typed-inline-fields"><label>Day<select name="attribute_order_day">${dayOptions}</select></label>
      <label>Position in day<input name="attribute_sequence_index" type="number" min="0" max="63" value="0" required></label></div>`;
    } else if (attribute === "role") {
      container.innerHTML = `<label>Required role<select name="attribute_role">${optionsHtml(TYPED_EDIT_VOCABULARIES.stop_roles, "attraction")}</select></label>`;
    } else {
      container.innerHTML = '<p class="typed-editor-recovery">Unsupported attribute. No draft can be added.</p>';
    }
    bindDurationModeSelects(form);
  }

  function bindDurationModeSelects(root) {
    root.querySelectorAll("[data-duration-mode]").forEach((select) => {
      if (select.dataset.bound === "true") return;
      select.dataset.bound = "true";
      select.addEventListener("change", () => {
        const fields = select.parentElement.nextElementSibling;
        const prefix = select.name === "attribute_duration_mode" ? "attribute-duration" : "duration";
        fields.innerHTML = typedDurationFields(prefix, select.value);
        if (select.name === "duration_mode") {
          const note = select.form?.querySelector("[data-duration-capability-note]");
          if (note) note.outerHTML = durationCapabilityNote(select.value);
        }
      });
    });
  }

  function bindRoleSelects(root) {
    root.querySelectorAll("[data-role-select]").forEach((select) => {
      if (select.dataset.bound === "true") return;
      select.dataset.bound = "true";
      select.addEventListener("change", () => {
        const note = select.form?.querySelector("[data-role-capability-note]");
        if (note) note.outerHTML = roleCapabilityNote(select.value);
      });
    });
  }

  function durationPayload(form, modeName, prefix) {
    const mode = form.elements[modeName]?.value;
    if (!TYPED_EDIT_VOCABULARIES.duration_modes.includes(mode)) return null;
    const numberOrNull = (name) => {
      const input = form.elements[name];
      if (!input || input.disabled || input.value === "") return null;
      const value = Number(input.value);
      return Number.isInteger(value) && value >= 15 && value <= 480 ? value : Number.NaN;
    };
    const preferred = numberOrNull(`${prefix}-preferred`);
    const minimum = numberOrNull(`${prefix}-minimum`);
    const maximum = numberOrNull(`${prefix}-maximum`);
    if ([preferred, minimum, maximum].some(Number.isNaN)) return null;
    if (["exact", "preferred"].includes(mode) && preferred === null) return null;
    if (mode === "minimum" && minimum === null) return null;
    if (mode === "maximum" && maximum === null) return null;
    if (mode === "range" && (minimum === null || maximum === null || minimum > maximum)) return null;
    if (mode === "exact") {
      return {
        mode,
        preferred_minutes: preferred,
        minimum_minutes: preferred,
        maximum_minutes: preferred,
      };
    }
    return {
      mode,
      preferred_minutes: preferred,
      minimum_minutes: minimum,
      maximum_minutes: maximum,
    };
  }

  function typedOperationParameters(form, type) {
    if (type === "set_stop_role") {
      const role = form.elements.role.value;
      return TYPED_EDIT_VOCABULARIES.stop_roles.includes(role) ? { role } : null;
    }
    if (type === "set_stop_day" || type === "move_day") return { day: Number(form.elements.day.value) };
    if (type === "set_stop_order") return {
      day: Number(form.elements.day.value),
      sequence_index: Number(form.elements.sequence_position.value) - 1,
    };
    if (type === "set_stop_duration") {
      const duration = durationPayload(form, "duration_mode", "duration");
      return duration ? { duration } : null;
    }
    if (type === "set_stop_time_window") {
      const earliest = form.elements.earliest_arrival.value || null;
      const latest = form.elements.latest_departure.value || null;
      return canonicalTimeWindowParameters({ earliest_arrival: earliest, latest_departure: latest });
    }
    if (type === "set_stop_commitment") return {
      strength: form.elements.strength.value,
      scope_lifetime: form.elements.scope_lifetime.value,
    };
    if (type === "set_attribute_constraint") {
      const attribute = form.elements.attribute.value;
      let value = null;
      if (attribute === "existence") value = form.elements.attribute_existence.checked;
      if (attribute === "day") value = Number(form.elements.attribute_day.value);
      if (attribute === "duration") value = durationPayload(form, "attribute_duration_mode", "attribute-duration");
      if (attribute === "sequence_order") value = {
        day: Number(form.elements.attribute_order_day.value),
        sequence_index: Number(form.elements.attribute_sequence_index.value),
      };
      if (attribute === "role") value = form.elements.attribute_role.value;
      if (value === null) return null;
      return {
        attribute,
        strength: form.elements.strength.value,
        value,
        scope_lifetime: form.elements.scope_lifetime.value,
      };
    }
    if (type === "report_route_issue") {
      const routeLegId = state.mapInteraction.selectedRouteLeg?.route_leg_id;
      if (!routeLegId) return null;
      return {
        route_leg_id: routeLegId,
        issue_type: form.elements.issue_type.value,
        note: form.elements.note.value.trim() || null,
      };
    }
    return null;
  }

  async function submitTypedOperation(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const type = form.dataset.typedOperation;
    const capability = type === "move_day" ? { enabled: operationEnabled("move_day") } : typedEditCapability(type);
    if (!capability?.enabled) {
      toast(`This edit is unavailable: ${humanLabel(capability?.blocking_code)}.`, true);
      return;
    }
    const geography = activeGeography();
    if (type === "report_route_issue" && !selectedAcceptedRouteFeature(geography)) {
      toast("Select a route leg from the accepted plan. No draft was added.", true);
      return;
    }
    if (type !== "report_route_issue" && !selectedAcceptedStopFeature(geography)) {
      toast("Select a stop from the accepted plan. No draft was added.", true);
      return;
    }
    const parameters = typedOperationParameters(form, type);
    if (!parameters) {
      toast("Review the typed values. No draft was added.", true);
      return;
    }
    if ((type === "set_stop_day" || type === "move_day") && parameters.day === Number(form.dataset.currentDay)) {
      toast("Choose a different day. No draft was added.", true);
      return;
    }
    const target = type === "report_route_issue"
      ? state.mapInteraction.selectedRouteLeg?.route_leg_id
      : state.session.selected_stop_id;
    await addDraft(type, parameters, target, "map");
  }

  function bindTypedEditSurface() {
    const surface = $("#typed-edit-surface");
    if (!surface) return;
    surface.querySelector("[data-retry-draft-impact]")?.addEventListener("click", async () => {
      if (state.typedImpact.status === "loading") return;
      const pending = loadDraftImpactPreview({ render: false });
      const request = state.typedImpact.request;
      renderAll();
      refreshMapEditDialog();
      await pending;
      if (!draftImpactRequestIsCurrent(request)) return;
      renderAll();
      if ($("#map-edit-dialog").open) refreshMapEditDialog();
    });
    surface.querySelectorAll(".typed-operation-form").forEach((form) => {
      form.addEventListener("submit", submitTypedOperation);
      const type = form.dataset.typedOperation;
      const submit = form.querySelector('button[type="submit"]');
      if (!submit) return;
      const intrinsicDisabled = submit.disabled
        || !(type === "move_day" ? operationEnabled("move_day") : typedEditCapability(type)?.enabled);
      const originalTitle = submit.title;
      const updateCombination = () => {
        const parameters = type === "set_stop_duration" ? { duration: { mode: form.elements.duration_mode?.value } } : {};
        const blocker = draftCombinationBlocker([...state.session.draft, { type, parameters }]);
        submit.disabled = intrinsicDisabled || Boolean(blocker);
        submit.title = blocker ? "This edit cannot be combined with the staged draft. Preview and accept, or undo, the current edit first."
          : originalTitle;
        if (blocker) form.dataset.combinationBlockingCode = blocker;
        else delete form.dataset.combinationBlockingCode;
      };
      form.addEventListener("change", updateCombination);
      updateCombination();
    });
    const attributeForm = surface.querySelector('[data-typed-operation="set_attribute_constraint"]');
    if (attributeForm) {
      renderAttributeValueEditor(attributeForm);
      attributeForm.elements.attribute.addEventListener("change", () => renderAttributeValueEditor(attributeForm));
    }
    bindDurationModeSelects(surface);
    bindRoleSelects(surface);
  }

  function refreshMapEditDialog() {
    $("#typed-edit-surface").innerHTML = typedEditSurfaceHtml();
    bindTypedEditSurface();
    const select = $("#destination-day");
    select.innerHTML = (state.acceptedTimeline || state.workspace.timeline).map((day) => `<option value="${day.day}">Day ${day.day}</option>`).join("");
    select.value = String(state.session.selected_day || 1);
    select.disabled = !operationEnabled("move_day") && !operationEnabled("add_candidate");
    const selected = findSelectedStop();
    const parentTargets = new Set(state.workspace.draft_capabilities?.parent_targets || []);
    const selectedParent = selected
      && selectedAcceptedStopFeature(activeGeography())
      && parentTargets.has(selected.id);
    const allCandidates = state.workspace.draft_capabilities?.candidate_choices || [];
    const compatibleCandidates = selectedParent
      ? allCandidates.filter((candidate) => candidate.replaces_stop_id === selected.id)
      : [];
    const candidates = compatibleCandidates.length ? compatibleCandidates : allCandidates;
    const candidateSelect = $("#registered-candidate");
    const selectedCandidateAvailable = candidates.some(
      (candidate) => (candidate.candidate_id || candidate.stop_id || candidate.id) === state.session.selected_candidate_id,
    );
    const requireAcceptedChildChoice = Boolean(state.workspace.accepted_plan_pointer?.decision_id)
      && !selectedCandidateAvailable;
    candidateSelect.innerHTML = (requireAcceptedChildChoice
      ? `<option value="">Choose a registered candidate</option>` : "") + candidates.map((candidate) => {
      const id = candidate.candidate_id || candidate.stop_id || candidate.id;
      return `<option value="${escapeHtml(id)}">${escapeHtml(candidate.label || candidate.name || id)}</option>`;
    }).join("");
    if (selectedCandidateAvailable) {
      candidateSelect.value = state.session.selected_candidate_id;
    } else if (requireAcceptedChildChoice) {
      candidateSelect.value = "";
    }
    candidateSelect.disabled = candidates.length === 0;
    $("#draft-keep").disabled = !selectedParent || !operationEnabled("keep_stop");
    $("#draft-move").disabled = !selectedParent || !operationEnabled("move_day");
    $("#draft-lock").disabled = !selectedParent || !operationEnabled("lock_stop");
    $("#draft-remove").disabled = !selectedParent || !operationEnabled("remove_stop");
    $("#draft-flexible").disabled = !selectedParent || !operationEnabled("mark_flexible");
    $("#draft-feedback").disabled = !operationEnabled("route_feedback");
    $("#draft-replace").disabled = !selectedParent || !candidateSelect.value
      || compatibleCandidates.length === 0 || !operationEnabled("replace_nearby");
    refreshCandidateAdditionAvailability();
    for (const [id, type] of Object.entries({ "draft-keep":"keep_stop", "draft-move":"move_day",
      "draft-lock":"lock_stop", "draft-flexible":"mark_flexible", "draft-feedback":"route_feedback",
      "draft-replace":"replace_nearby", "draft-add":"add_candidate", "draft-remove":"remove_stop" })) {
      if (draftCombinationBlocker([...state.session.draft, { type }])) {
        $(`#${id}`).disabled = true;
        $(`#${id}`).title = "This action cannot be combined with the staged direct edit. Preview and accept, or undo, that edit first.";
      }
    }
    renderEditReview();
    if (selectedParent) {
      $("#edit-target").textContent = `Editing accepted-plan stop: ${selected.name}. Changes remain drafts until Preview repair finishes.`;
    } else if (state.session.selected_stop_id) {
      $("#edit-target").textContent = "The selected marker belongs to a repair preview and cannot be edited in place. Select an original accepted-plan stop, or add a registered candidate.";
    } else {
      $("#edit-target").textContent = "Select an accepted-plan stop. Only actions with an implemented optimizer mapping and the required route evidence are enabled.";
    }
  }

  function renderEditReview() {
    const draft = state.session.draft;
    const checking = state.typedImpact.status === "loading";
    const pending = state.undoPending || state.previewRuntime.status === "PREVIEW_RUNNING";
    const blocked = state.session.draft.length === 0 || hasRouteCheckedOnlyDraft() || checking || !canRunEvaluatedPreview();
    $("#draft-undo").disabled = pending || !draft.length;
    $("#draft-preview").disabled = pending || blocked;
    $("#draft-preview").title = draft.length && !checking && blocked ? "Review the changes that need attention." : "";
    const duration = draft.length === 1 && draft[0].type === "set_stop_duration" && draft[0].parameters?.duration;
    const change = duration?.mode === "exact" ? duration.preferred_minutes + " min visit"
      : draft.length === 1 ? operationDisplayName(draft[0].type) : draft.length + " changes";
    $("#edit-status").textContent = !draft.length ? "" : checking ? "Checking changes…"
      : blocked ? change + " · Check draft details" : change + " · Ready to preview";
  }

  function refreshCandidateAdditionAvailability() {
    const candidate = $("#registered-candidate")?.value;
    const day = Number($("#destination-day")?.value);
    const additionCapability = state.workspace.draft_capabilities?.operations?.add_candidate;
    const selectedAddition = additionCapability?.candidate_day_readiness?.find((row) => (
      row.candidate_id === candidate
        && row.day === day
        && row.parent_plan_id === state.session.accepted_plan_id
        && row.parent_plan_content_hash === state.workspace.accepted_plan_pointer?.accepted_plan_content_hash
    ));
    const control = $("#draft-add");
    const combinationBlocked = Boolean(draftCombinationBlocker([
      ...state.session.draft, { type: "add_candidate", target: candidate, parameters: { day } },
    ]));
    control.disabled = selectedAddition?.preview_executable !== true || combinationBlocked;
    control.title = combinationBlocked
      ? "This action cannot be combined with the staged direct edit. Preview and accept, or undo, that edit first."
      : selectedAddition?.preview_executable === true
        ? ""
        : "This candidate/day pair does not have complete route evidence for an evaluated preview.";
  }

  async function openMapEdit(section = "general") {
    if (state.pendingSelection && !(await state.pendingSelection)) return toast("Selection could not be updated. The editor was not opened.", true);
    refreshMapEditDialog();
    const surface = $("#typed-edit-surface");
    const visit = surface.querySelector('[data-typed-operation="set_stop_duration"]')?.closest("details");
    const move = surface.querySelector('[data-current-day]')?.closest("details");
    if (visit && move && section !== "day") move.before(visit);
    if (visit && move && (section === "time" || section === "day")) {
      visit.open = section === "time";
      move.open = section === "day";
      const target = visit.open ? visit : move;
      if (!visit.open) move.prepend(move.querySelector("summary"), move.querySelector("[data-current-day]"));
      $("#map-edit-dialog").showModal();
      target.querySelector(visit.open ? '[name="duration-preferred"]' : '[name="day"]')?.focus();
      return;
    }
    $("#map-edit-dialog").showModal();
    $("#map-edit-dialog .dialog-card").scrollTop = 0;
  }

  return { refreshMapEditDialog, refreshCandidateAdditionAvailability, openMapEdit };
}
