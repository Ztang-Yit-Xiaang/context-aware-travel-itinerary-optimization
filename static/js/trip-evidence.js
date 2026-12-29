import { escapeHtml, formatMetric, safeExternalLink, unavailable } from "./dom.js?v=526eb371648d587b";
import { MAP_DRAFT_OPERATION_TYPES } from "./draft-rules.js?v=526eb371648d587b";
import { formatDurationConstraint, operationDisplayName } from "./edit-labels.js?v=526eb371648d587b";
import { acceptedPlan, activeGeography, humanLabel, planRouteMinutes, stopNameForId } from "./plan-view.js?v=526eb371648d587b";

function timeWindowLabel(value) {
  if (!value) return "Unavailable";
  const parts = [];
  if (value.earliest_arrival) parts.push(`earliest service admission ${value.earliest_arrival}`);
  if (value.latest_departure) parts.push(`latest departure after visit ${value.latest_departure}`);
  return parts.join(" · ") || "Unavailable";
}

function scheduleClockLabel(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "Unavailable";
  const wholeSeconds = Math.round(value * 60);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}${seconds ? `:${String(seconds).padStart(2, "0")}` : ""}`;
}

function evaluatedEditEvidenceHtml(proposal) {
  if (proposal?.schema_version !== "draft-preview-v1"
      || !["eligible", "ineligible"].includes(proposal.state)) return "";
  const operations = proposal.compiled_request?.operations || [];
  const operationRows = operations.map((operation) => {
    const pin = MAP_DRAFT_OPERATION_TYPES.has(operation.type) ? operation.parameters : null;
    const target = pin?.name || stopNameForId(operation.target, acceptedPlan(activeGeography()));
    const removed = pin?.insertion?.route_leg_id?.startsWith("swap_visit__")
      ? stopNameForId(pin.insertion.route_leg_id.slice("swap_visit__".length), acceptedPlan(activeGeography())) : "";
    const request = pin
      ? `Day ${pin.day} · ${pin.duration ? formatDurationConstraint(pin.duration) : "Drive through"}${removed ? ` · replaces ${removed}` : ""}`
      : ["set_stop_day", "move_day"].includes(operation.type)
      ? `Move to Day ${operation.parameters.day}`
      : operation.type === "set_stop_order"
      ? `Day ${operation.parameters.day} · position ${operation.parameters.sequence_index + 1}`
      : operation.type === "set_stop_duration"
        ? formatDurationConstraint(operation.parameters.duration)
        : operation.type === "set_stop_time_window"
          ? timeWindowLabel(operation.parameters)
          : operation.type === "set_stop_role"
            ? `${humanLabel(operation.parameters.role)} · trip-specific user-declared use`
            : operationDisplayName(operation.type);
    return `<li><strong>${escapeHtml(operationDisplayName(operation.type))}</strong><span>${escapeHtml(target)} · ${escapeHtml(request)}</span></li>`;
  }).join("");
  const route = proposal.route_validation || {};
  const repair = proposal.repair;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const roleEvidence = diff?.schema_version === "plan-diff-v4";
  const schedule = proposal.schedule_impact || proposal.role_impact;
  const scheduleAccounting = roleEvidence ? schedule?.child_schedule : schedule?.child;
  const timeWindowEvidence = diff?.schema_version === "plan-diff-v3";
  const datedSchedule = proposal.runtime_execution?.official_visit_schedule;
  const scheduleStatus = datedSchedule
    ? `${humanLabel(datedSchedule.status)} · see the arrival and opening-hours check in Evidence`
    : schedule
    ? `${humanLabel(scheduleAccounting.status)} · evaluator-owned modeled accounting`
    : proposal.evidence?.hard_feasibility_status === "PASSED"
      ? "Hard feasibility passed; stop-by-stop schedule accounting is Unavailable in this response."
      : "Unavailable";
  const durationChanges = diff?.duration_changes || [];
  const dayRows = (diff?.day_moves || []).map(change => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>Day ${escapeHtml(change.from_day)} → Day ${escapeHtml(change.to_day)} · ${escapeHtml(formatMetric(change.cost))} edit points</span></li>`).join("");
  const durationRows = durationChanges.map((change) => {
    const explicitFrom = change.from_minutes == null
      ? "Explicit parent duration Unavailable"
      : `${formatMetric(change.from_minutes)} min explicit parent duration`;
    const accountingFrom = change.accounting_from_minutes == null
      ? "accounting baseline Unavailable"
      : `${formatMetric(change.accounting_from_minutes)} min accounting baseline (${humanLabel(change.accounting_from_source)})`;
    return `<li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong><span>${escapeHtml(explicitFrom)} · ${escapeHtml(accountingFrom)} · requested ${escapeHtml(formatDurationConstraint(change.to_constraint))} → ${escapeHtml(formatMetric(change.to_minutes))} min solver-selected visit · ${escapeHtml(formatMetric(change.delta_minutes))} min modeled change</span></li>`;
  }).join("");
  const timeWindowChanges = diff?.time_window_changes || [];
  const timeWindowRows = timeWindowChanges.map((change) => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>${escapeHtml(timeWindowLabel(change.from_constraint))} → ${escapeHtml(timeWindowLabel(change.to_constraint))} · trip-specific user constraint</span></li>`).join("");
  const roleChanges = diff?.role_changes || [];
  const roleRows = roleChanges.map((change) => `
    <li><strong>${escapeHtml(stopNameForId(change.stop_id, acceptedPlan(activeGeography())))}</strong>
      <span>${escapeHtml(unavailable(change.from_role, humanLabel))} → ${escapeHtml(humanLabel(change.to_role))} · ${escapeHtml(humanLabel(change.to_source))}</span></li>`).join("");
  const targetStopIds = new Set(schedule?.target_stop_ids || []);
  const traceRows = timeWindowEvidence ? (schedule?.child?.stop_traces || [])
    .filter((trace) => targetStopIds.has(trace.stop_id))
    .map((trace) => {
      const visitSource = trace.visit_duration_source === "configured_evaluator_default"
        ? "configured evaluator fallback; not source-observed"
        : humanLabel(trace.visit_duration_source);
      const arrivalEvidence = trace.incoming_origin_id === null
        ? "Starts at this stop"
        : `Incoming road leg from ${escapeHtml(trace.incoming_origin_id)} · ${escapeHtml(formatMetric(trace.incoming_travel_minutes))} min · route query <code>${escapeHtml(trace.incoming_route_query_hash)}</code>`;
      return `<li><strong>${escapeHtml(stopNameForId(trace.stop_id, acceptedPlan(activeGeography())))}</strong><span>
        ${arrivalEvidence} · raw road arrival ${escapeHtml(scheduleClockLabel(trace.road_arrival_minute))} · opening-hours evidence ${escapeHtml(humanLabel(trace.opening_window_source))} · opening-hours wait ${escapeHtml(formatMetric(trace.opening_wait_minutes))} min · required-window wait ${escapeHtml(formatMetric(trace.required_window_wait_minutes))} min · service starts ${escapeHtml(scheduleClockLabel(trace.service_start_minute))} · visit ${escapeHtml(formatMetric(trace.visit_minutes))} min (${escapeHtml(visitSource)}) · departs ${escapeHtml(scheduleClockLabel(trace.departure_minute))} · latest-departure status ${escapeHtml(humanLabel(trace.latest_departure_status))} · overrun ${escapeHtml(formatMetric(trace.latest_departure_overrun_minutes))} min</span></li>`;
    }).join("") : "";
  const modeledSchedule = schedule ? schedule.affected_days.map((day) => {
    const metrics = scheduleAccounting.metrics;
    return `<li><strong>Day ${escapeHtml(day)}</strong><span>Road travel ${escapeHtml(formatMetric(metrics[`day_${day}_travel_minutes`]))} min · visit ${escapeHtml(formatMetric(metrics[`day_${day}_visit_minutes`]))} min · modeled wait ${escapeHtml(formatMetric(metrics[`day_${day}_waiting_minutes`]))} min${metrics[`day_${day}_break_minutes`] ? ` · driving breaks ${escapeHtml(formatMetric(metrics[`day_${day}_break_minutes`]))} min` : ""} · modeled total ${escapeHtml(formatMetric(metrics[`day_${day}_total_minutes`]))} min · limit ${escapeHtml(formatMetric(metrics[`day_${day}_limit_minutes`]))} min · slack ${escapeHtml(formatMetric(metrics[`day_${day}_slack_minutes`]))} min · overrun ${escapeHtml(formatMetric(metrics[`day_${day}_overrun_minutes`]))} min</span></li>`;
  }).join("") : "";
  const scheduleDisclosure = schedule ? `<p><strong>Modeled components:</strong> ${timeWindowEvidence ? "road travel, visit duration, opening wait when window evidence exists, required-window wait, required latest departure, and day limit" : "road travel, visit duration, opening wait when window evidence exists, and day limit"}.</p>
    <p><strong>Unavailable components:</strong> parking/drop-off, walking transfer, queue wait, and service buffer.</p>
    ${timeWindowEvidence ? `<p><strong>Window semantics:</strong> Each day starts at the configured ${escapeHtml(scheduleClockLabel(schedule.configured_day_start_minute))} accounting anchor. Raw road arrival is reconstructed from the exact validated incoming route leg and prior departure; it may be earlier than the trip-specific bound. Service waits until earliest arrival. Latest departure is checked after the visit. These constraints are separate from place opening hours.</p>` : ""}
    <p><strong>Opening-window evidence:</strong> ${scheduleAccounting.missing_opening_window_stop_ids.length ? `${escapeHtml(scheduleAccounting.missing_opening_window_stop_ids.length)} stops unavailable; modeled accounting is incomplete evidence.` : "Available for all modeled stops."}</p>
    ${roleEvidence ? '<p><strong>Role semantics:</strong> This is a trip-specific user-declared use. Place identity and categories are unchanged; semantic fit and recommendation are Unavailable. Supported visit roles have no route or schedule effect.</p>' : ""}` : "";
  const outcome = proposal.state === "eligible"
    ? '<span class="status-pill success">Evaluated eligible</span>'
    : proposal.edit_review ? '<span class="status-pill warning">Trip check failed · existing weather alert</span>'
    : `<span class="status-pill warning">Evaluated ineligible</span><p>Blocking reason: ${escapeHtml(humanLabel(proposal.reason || "Unavailable"))}</p>`;
  return `<details class="evaluated-edit-evidence">
    <summary>Evaluated edit evidence (advanced)</summary>
    <p>The parent plan is unchanged. These checks describe the proposed route.</p>
    <div class="evaluated-edit-evidence-grid">
      <section><h4>Requested draft</h4><ol>${operationRows || "<li>Unavailable</li>"}</ol><p>Draft hash <code>${escapeHtml(proposal.draft_content_hash)}</code></p></section>
      <section><h4>Child and diff</h4><dl>
        <dt>Parent</dt><dd>${escapeHtml(proposal.parent_plan_id)}</dd>
        <dt>In-memory child</dt><dd>${escapeHtml(unavailable(proposal.child_plan_id))}</dd>
        <dt>Diff</dt><dd>${escapeHtml(unavailable(proposal.diff_id))}</dd>
        <dt>Affected days</dt><dd>${escapeHtml(unavailable(repair?.changed?.affected_day_count))}</dd>
        <dt>Road changes</dt><dd>${escapeHtml(unavailable(repair?.changed?.road_change_count))}</dd>
        <dt>Weighted edit cost</dt><dd>${escapeHtml(formatMetric(repair?.tradeoffs?.weighted_edit_cost))}</dd>
      </dl></section>
      <section><h4>Schedule and route</h4><dl>
        <dt>Schedule detail</dt><dd>${escapeHtml(scheduleStatus)}</dd>
        <dt>Road-validated legs</dt><dd>${route.road_validated_leg_count == null || route.required_leg_count == null ? "Unavailable" : `${escapeHtml(route.road_validated_leg_count)}/${escapeHtml(route.required_leg_count)}`}</dd>
        <dt>Fallback legs</dt><dd>${escapeHtml(unavailable(route.fallback_leg_count))}</dd>
        <dt>Route matrix</dt><dd>${escapeHtml(unavailable(proposal.route_validation_identity?.matrix_id))}</dd>
      </dl>${scheduleDisclosure}${modeledSchedule ? `<ol>${modeledSchedule}</ol>` : ""}</section>
      ${dayRows ? `<section><h4>Evaluated day changes</h4><ol>${dayRows}</ol><p>The proposed day assignments and route legs were independently evaluated. This preview has not been accepted.</p></section>` : ""}
      ${durationRows ? `<section><h4>Typed duration diff</h4><ol>${durationRows}</ol><p>Duration changes are ${escapeHtml(diff.schema_version)} evidence; they are not time shifts or road changes.</p></section>` : ""}
      ${timeWindowRows ? `<section><h4>Typed time-window diff</h4><ol>${timeWindowRows}</ol><p>Time-window changes are ${escapeHtml(diff.schema_version)} trip constraints. They are not place opening hours, latest-start bounds, or time shifts.</p></section>` : ""}
      ${roleRows ? `<section><h4>Typed itinerary-role diff</h4><ol>${roleRows}</ol><p>Role changes are ${escapeHtml(diff.schema_version)} trip-use evidence. They do not change PlaceEntity identity or place categories. Visit roles preserve road geometry; origin and destination change the global trip endpoints and require a complete route evaluation.</p></section>` : ""}
      ${traceRows ? `<section><h4>Required-window schedule trace</h4><ol>${traceRows}</ol></section>` : ""}
      ${proposal.execution_mode === "trip_replan_independent_evaluation" ? tripPlanningEvidenceHtml(proposal) : ""}
      <section><h4>Independent certificate</h4>${outcome}<dl>
        <dt>Certificate</dt><dd>${escapeHtml(unavailable(proposal.certificate_id))}</dd>
        <dt>Evaluation</dt><dd>${escapeHtml(unavailable(proposal.evaluation_status))}</dd>
        <dt>Artifact grounding</dt><dd>${escapeHtml(unavailable(proposal.evidence?.artifact_grounding_status))}</dd>
      </dl></section>
    </div>
    <p class="truth-note">${proposal.edit_review ? escapeHtml(proposal.message) : proposal.state === "ineligible"
      ? "This independently evaluated session preview is ineligible for acceptance."
      : "This is a route-validated, independently evaluated session preview. Accepting it requires explicit confirmation and a fresh server-side revalidation against the immutable parent, diff, route evidence, and certificate."}</p>
  </details>`;
}

function tripPlanningEvidenceHtml(proposal) {
  const value = proposal.runtime_execution;
  const solver = value?.solver || {};
  const sources = (value?.official_sources || []).map(row => `<li><a href="${escapeHtml(row.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(row.source_id)}</a><p>Retrieved ${escapeHtml(row.retrieved_at)} · ${escapeHtml(row.park_access || row.status)}</p><p>${escapeHtml(row.excerpt)}</p></li>`).join("");
  const notices = (value?.notices || []).map(text => `<li>${escapeHtml(text)}</li>`).join("");
  return `<section><h4>Trip planning result</h4><p>${solver.status === "OPTIMAL" ? "Optimal within this finite candidate model" : "Feasible plan; optimality not proven"} · ${escapeHtml(solver.objective)}.</p><p>${escapeHtml(solver.scope)}. Gap: ${escapeHtml(solver.optimality_gap == null ? "Unavailable" : solver.optimality_gap)}.</p><h4>Official travel sources</h4><ul>${sources}</ul><ul>${notices}</ul></section>`;
}

function datedRepairDetailsHtml(proposal, parent, showDays = false) {
  const execution = proposal?.runtime_execution;
  const bundle = execution?.planning_bundle;
  const diff = execution?.plan_diff;
  const schedule = execution?.official_visit_schedule;
  const child = proposal?.geography_plan;
  if (!schedule || !bundle?.official_visit_access || !parent || !child
      || !["eligible", "ineligible"].includes(proposal.state)
      || parent.plan_id !== proposal.parent_plan_id || parent.content_hash !== proposal.parent_plan_content_hash
      || child.plan_id !== proposal.child_plan_id || child.content_hash !== proposal.child_plan_content_hash
      || bundle.plan?.plan_id !== child.plan_id || bundle.plan.content_hash !== child.content_hash
      || diff?.parent_plan_id !== parent.plan_id || diff?.child_plan_id !== child.plan_id
      || schedule.plan_id !== child.plan_id || schedule.plan_content_hash !== child.content_hash) return "";

  const route = proposal.route_validation;
  const changes = bundle.days.flatMap(({ day }) => {
    const removed = diff.deleted_stops.filter(stop => stop.day === day).map(stop => stopNameForId(stop.stop_id, parent));
    const added = diff.added_stops.filter(stop => stop.day === day).map(stop => stopNameForId(stop.stop_id, child));
    return removed.length || added.length
      ? [`<li><strong>Day ${day}</strong> · ${escapeHtml(removed.length && added.length
        ? `${removed.join(", ")} → ${added.join(", ")}`
        : removed.length ? `Removed ${removed.join(", ")}` : `Added ${added.join(", ")}`)}</li>`] : [];
  });
  for (const stop of bundle.plan.selected_stops.filter(stop =>
    ["golden_gate_bridge", "kings_canyon_national_park"].includes(stop.poi_id) && stop.access_note)) {
    const trace = schedule.stop_traces.find(row => row.stop_id === stop.poi_id);
    if (!trace) continue;
    changes.push(`<li><strong>Day ${trace.day} · ${escapeHtml(stop.attraction_name)}</strong><br>${escapeHtml(stop.access_note)}
      ${safeExternalLink(bundle.official_visit_access[stop.poi_id]?.access_source_url, "Official access details")}
      ${trace.failure_codes.length ? `<br>${escapeHtml(trace.failure_codes.map(humanLabel).join(" · "))}` : ""}</li>`);
  }
  const before = planRouteMinutes(parent);
  const after = planRouteMinutes(child);
  const driving = before === null || after === null ? "Driving comparison unavailable"
    : `${formatMetric(before)} → ${formatMetric(after)} min${before === after ? "" : ` · ${formatMetric(Math.abs(after - before))} min ${after < before ? "less" : "more"}`}`;
  const rerouted = new Set(diff.road_changes.map(row => row.day)).size;
  const lodging = Object.values(bundle.plan.lodging_assignments || {}).length;
  const retained = execution.evaluation_certificate?.metrics?.preserved_stop_count;
  const parentStops = parent.stops?.features?.length;
  const accessNotes = new Map(bundle.plan.selected_stops.map(stop => [stop.poi_id, stop.access_note]));
  const days = showDays ? `<details><summary>See all ${bundle.days.length} days</summary><ol class="repair-day-list">
    ${bundle.days.map(({ day, stop_ids }) => {
      const original = parent.stops.features.filter(feature => feature.properties.day === day)
        .sort((a, b) => a.properties.stop_order - b.properties.stop_order)
        .map(feature => feature.properties.name).join(" → ");
      const proposed = stop_ids.map(id => stopNameForId(id, child)).join(" → ");
      const hotelId = bundle.plan.lodging_assignments?.[day];
      const hotel = bundle.place_sources?.find(place => place.entity_id === hotelId)?.name;
      const firstStop = stop_ids[0];
      return `<li><strong>Day ${day} · ${escapeHtml(bundle.official_visit_access[firstStop]?.date)}</strong>
        <p>${original === proposed ? escapeHtml(proposed) : `<strong>Current</strong> ${escapeHtml(original || "No visits")}<br><strong>Preview</strong> ${escapeHtml(proposed)}`}</p>
        ${stop_ids.filter(id => accessNotes.get(id)).map(id => `<p>${escapeHtml(accessNotes.get(id))}</p>`).join("")}
        ${hotelId ? `<p>Lodging assignment: ${escapeHtml(hotel || humanLabel(hotelId))}</p>` : ""}</li>`;
    }).join("")}</ol></details>` : "";
  return `<article class="dated-repair-details" data-repair-plan-id="${escapeHtml(child.plan_id)}">
    <h3>What the repair changes</h3>
    <p class="repair-decision-status">${proposal.state === "eligible" ? "Evaluated preview · awaiting your decision" : "Evaluated preview · acceptance blocked"}</p>
    <ul class="repair-change-summary">${changes.join("")}</ul>
    <dl class="repair-impact">
      <dt>Estimated driving</dt><dd>${escapeHtml(driving)}</dd>
      <dt>Original stops retained</dt><dd>${escapeHtml(Number.isInteger(retained) && parentStops ? `${retained} of ${parentStops}` : "Unavailable")}</dd>
      <dt>Day and lodging changes</dt><dd>${diff.day_moves.length} stops moved between days · ${diff.lodging_changes.length} of ${lodging} lodging assignments changed</dd>
      <dt>Road routing</dt><dd>${rerouted} of ${bundle.days.length} days rerouted · ${escapeHtml(route?.road_validated_leg_count ?? "?")}/${escapeHtml(route?.required_leg_count ?? "?")} legs verified</dd>
    </dl>
    ${bundle.enforced_avoid_big_sur === true ? `<p>Preview routes avoid the Big Sur corridor. ${safeExternalLink(bundle.official_sources.find(source => source.source_id === "highway_1")?.url, "Caltrans road conditions")}</p>` : ""}
    ${days}
    ${showDays ? `<details><summary>Route and booking notes</summary><ul>${bundle.notices.map(note => `<li>${escapeHtml(note)}</li>`).join("")}</ul></details>` : ""}
  </article>`;
}

function officialVisitScheduleHtml(proposal) {
  const value = proposal?.runtime_execution;
  const schedule = value?.official_visit_schedule;
  const bundle = value?.planning_bundle;
  if (!schedule || schedule.plan_id !== proposal.child_plan_id || !bundle?.official_visit_access) return "";
  const names = new Map(bundle.plan.selected_stops.map(stop => [stop.poi_id, stop.attraction_name || stop.name]));
  const statusLabels = {
    bridge_visit_parking_connection_required: "Visitor access missing",
    cedar_grove_winter_road_closure: "SR 180 winter closure",
    cedar_grove_reopening_unverified: "Reopening unconfirmed",
    griffith_observatory_closed_monday: "Closed Monday",
  };
  const rows = schedule.stop_traces.map(trace => {
    const access = bundle.official_visit_access[trace.stop_id];
    const status = trace.failure_codes.length
      ? trace.failure_codes.map(code => statusLabels[code] || humanLabel(code)).join(". ")
      : access.opens === null ? "Outdoor visit, hours not posted" : "Within modeled hours";
    const time = value => escapeHtml(scheduleClockLabel(Math.round(value)));
    return `<tr role="row"><td role="cell">Day ${trace.day}<br>${escapeHtml(access.date)}</td><th scope="row" role="rowheader">${escapeHtml(names.get(trace.stop_id) || humanLabel(trace.stop_id))}</th>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Road arrival</span>${time(trace.road_arrival_minute)}</td>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Visit time</span>${time(trace.service_start_minute)}–${time(trace.departure_minute)}</td>
      <td role="cell"><span class="visit-cell-label" aria-hidden="true">Access check</span>${escapeHtml(status)}</td></tr>`;
  }).join("");
  const sources = Object.entries(bundle.official_visit_access).map(([id, access]) => `<li><strong>${escapeHtml(names.get(id) || humanLabel(id))}</strong> · ${escapeHtml(access.scope)} ${access.blocking_code ? escapeHtml(access.blocking_message) : ""} ${safeExternalLink(access.source_url, "Official source")} ${access.access_source_url ? safeExternalLink(access.access_source_url, "Access details") : ""}</li>`).join("");
  return `<article id="official-visit-schedule" class="evidence-card"><h3>Arrival and opening-hours check</h3>
    <p>Departure date ${escapeHtml(bundle.parameters.start_date)} · Daily start 09:00 · California local time</p>
    <p>${proposal.state === "ineligible" ? "This Point Lobos draft is blocked. Times for blocked stops are estimates only." : "This schedule fits the modeled access windows."} Hours reviewed on ${escapeHtml(Object.values(bundle.official_visit_access)[0].verified_on)}. Transfer allowances are estimates.</p>
    <div class="visit-schedule-scroll" role="region" aria-label="Visit times and access checks" tabindex="0"><table class="comparison-table" role="table"><thead role="rowgroup"><tr role="row"><th scope="col">Day</th><th scope="col">Visit</th><th scope="col">Road arrival</th><th scope="col">Visit time</th><th scope="col">Access check</th></tr></thead><tbody role="rowgroup">${rows}</tbody></table></div>
    <details><summary>Official hours and access sources</summary><ul>${sources}</ul></details></article>`;
}

export {
  timeWindowLabel, scheduleClockLabel, evaluatedEditEvidenceHtml, datedRepairDetailsHtml,
  officialVisitScheduleHtml,
};
