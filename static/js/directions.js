import { state } from "./client-state.js?v=a2936f0fb14132d1";
import { escapeHtml } from "./dom.js?v=a2936f0fb14132d1";
import { draftCombinationBlocker } from "./draft-rules.js?v=a2936f0fb14132d1";
import {
  planPresentationEvidence, planRouteMinutes, readableRouteAnchor, routeGapFeatures, routeLegMinutes,
  routeNamePair, routeSummaryForPlan, stopNameForId, validatedRouteFeatures,
} from "./plan-view.js?v=a2936f0fb14132d1";
import { dayDirectionsUrls, dayDriving, durationLabel, hasSeaCrossing, stayDays } from "./trip-summary.js?v=a2936f0fb14132d1";

function textualRouteEvidence(plan, daySummary) {
  const routes = [...validatedRouteFeatures(plan)]
    .sort((left, right) => Number(left.properties?.leg_index) - Number(right.properties?.leg_index));
  const gaps = routeGapFeatures(plan);
  const day = Number(state.session.selected_day);
  const firstLeg = routes.find(feature => feature.properties?.day === day)?.properties;
  const continuity = firstLeg && firstLeg.plan_id === plan.plan_id
    && firstLeg.road_validated === true && firstLeg.fallback_used === false
    ? `Day ${day} starts with a verified drive from ${readableRouteAnchor(firstLeg.origin_id)} to ${readableRouteAnchor(firstLeg.destination_id)}.`
    : `No verified first drive is available for Day ${day}.`;
  const validatedCount = routes.filter((feature) => (
    feature.properties?.road_validated === true && feature.properties?.fallback_used === false
  )).length;
  const { eligibility, permissions, certificate } = planPresentationEvidence(plan);
  const bookingImpact = permissions
    ? `${permissions.booked_change_count ?? "Unavailable"} booked changes and ${permissions.locked_change_count ?? "Unavailable"} locked changes recorded.`
    : "No plan-specific booking-change metric is available.";
  const requiredCount = Number(plan?.coverage?.required_leg_count) || routes.length + gaps.length;
  const gapSummary = gaps.length
    ? `${gaps.length} required connection${gaps.length === 1 ? " is" : "s are"} an explicit unvalidated route gap.`
    : "No required route gaps are hidden.";
  const review = state.session.proposal?.edit_review;
  const scope = review && review.child_plan_id === plan.plan_id && review.child_plan_content_hash === plan.content_hash
    && review.certificate_content_hash === certificate?.content_hash
    ? `These changes leave the existing weather alert on Day ${review.alerts.map(a => a.day).join(", ")}. Whole trip`
    : "Eligibility";
  return `${daySummary} ${continuity} ${scope}: ${eligibility}; ${validatedCount}/${requiredCount} required route legs are road validated with no fallback. ${gapSummary} Booking impact: ${bookingImpact}`;
}

function savedDriveLink(plan, day) {
  if (state.workspaceSyncPending || state.workspaceConflict || state.session.draft.length
      || state.session.proposal || state.tripPreviewPlanId || plan?.plan_id !== state.session.accepted_plan_id
      || planRouteMinutes(plan) === null) return "";
  const urls = dayDirectionsUrls(plan, day, state.workspace.accepted_plan_pointer);
  if (!urls) return "";
  const parts = urls.map((url, i) => {
    const label = urls.length > 1 ? ` · Part ${i + 1} of ${urls.length}` : "";
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Day ${day} in Google Maps${label} <span aria-hidden="true">↗</span></a>`;
  });
  return `<div class="drive-link">
    ${urls.length > 1 ? "<small>Open each part in order to keep all stops on mobile.</small>" : ""}
    ${parts.join("<br>")}
    <small>Google recalculates the drive. Check the stops before leaving.</small>
  </div>`;
}

// The saved drive can still be read and edited if the basemap fails. Leave
// incomplete routes and previews in the full review with all their warnings.
function dayJourneyHtml(plan, routeLegs) {
  if (state.session.proposal || state.session.draft.length || state.tripPreviewPlanId
      || state.mapInteraction.mode !== "select" || plan?.plan_id !== state.session.accepted_plan_id
      || planRouteMinutes(plan) === null || hasSeaCrossing(plan, state.session.selected_day)) return "";
  const day = state.session.selected_day;
  const legs = routeLegs.map(leg => leg.properties)
    .filter(leg => leg.day === day).sort((a, b) => a.leg_index - b.leg_index);
  const stay = stayDays(plan).get(day)?.properties.node_id;
  if (stay) return `<section class="day-journey" aria-label="Rest day">
    <header><h2>Day ${escapeHtml(day)} · Rest day</h2><span>No driving</span></header>
    <ol><li><div>Stay at ${escapeHtml(readableRouteAnchor(stay, plan))}</div></li></ol>
  </section>`;
  if (!legs.length || legs.some((leg, i) => i && leg.origin_id !== legs[i - 1].destination_id)) return "";
  const stops = new Map(plan.stops.features.filter(row => row.properties.day === day)
    .map(({properties}) => [properties.stop_id, properties]));
  const editable = state.workspace.draft_capabilities?.parent_targets || [];
  const points = [legs[0].origin_id, ...legs.map(leg => leg.destination_id)];
  const rows = points.map((id, i) => {
    const stop = stops.get(id);
    const label = i === 0 ? "Start" : i === legs.length ? "Finish" : "Stop";
    const edit = stop && editable.includes(id)
      ? `<div class="visit-actions"><button type="button" data-edit-visit="${escapeHtml(id)}" data-icon="edit" aria-label="Edit visit to ${escapeHtml(stop.name || id)}">Edit visit</button>
        ${skipVisitButton(stop, plan)}</div>` : "";
    const drive = legs[i] ? `<span class="journey-drive">${durationLabel(legs[i].duration_s / 60)} drive</span>` : "";
    return `<li><div><div><small>${label}</small><strong>${escapeHtml(stopNameForId(id, plan))}</strong></div>${edit}</div>${drive}</li>`;
  }).join("");
  return `<section class="day-journey" aria-label="Daily drive">
    <header><h2>Day ${escapeHtml(day)}</h2><span>${durationLabel(dayDriving(plan).get(day))} driving</span></header>
    <ol>${rows}</ol>
    ${savedDriveLink(plan, day)}
  </section>`;
}

function textRoutePanelHtml(plan, originalPlan) {
  const selectedDay = Number(state.session.selected_day);
  const stay = stayDays(plan).get(selectedDay)?.properties.node_id;
  const stops = (plan?.stops?.features || [])
    .filter((feature) => Number(feature.properties?.day) === selectedDay)
    .sort((left, right) => Number(left.properties?.stop_order) - Number(right.properties?.stop_order));
  const legs = validatedRouteFeatures(plan)
    .filter((feature) => Number(feature.properties?.day) === selectedDay)
    .sort((left, right) => Number(left.properties?.leg_index) - Number(right.properties?.leg_index));
  const durations = legs.map(routeLegMinutes);
  const duration = stay ? "0 min" : planRouteMinutes(plan) !== null && durations.length && durations.every(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  ) ? durationLabel(durations.reduce((total, value) => total + value, 0)) : "Unavailable";
  const { eligibility, permissions } = planPresentationEvidence(plan);
  const bookingImpact = permissions
    ? `${permissions.booked_change_count ?? "Unavailable"} booked; ${permissions.locked_change_count ?? "Unavailable"} locked changes`
    : "Unavailable";
  const stopOrder = stay ? `Rest day at ${readableRouteAnchor(stay, plan)}` : stops.length
    ? stops.map((feature, index) => `${index + 1}. ${feature.properties?.name || feature.properties?.stop_id}`).join(" → ")
    : legs.length && plan?.stops?.features ? "No sightseeing stops" : "Unavailable";
  const travelLegs = legs.length ? `<ol>${legs.map((feature) => {
    const properties = feature.properties || {};
    const names = routeNamePair(properties, plan);
    const durationMinutes = routeLegMinutes(feature);
    const minutes = durationMinutes !== null
      ? durationLabel(durationMinutes) : "duration unavailable";
    const checked = properties.plan_id === plan.plan_id && properties.road_validated === true && properties.fallback_used === false;
    return `<li>${escapeHtml(names.origin)} → ${escapeHtml(names.destination)} · ${escapeHtml(minutes)} · ${checked ? "road validated" : "unverified"}</li>`;
  }).join("")}</ol>` : stay ? "<p>No driving today.</p>" : "<p>Travel legs are Unavailable for this day.</p>";
  const originalDay = routeSummaryForPlan(originalPlan).split(/(?=Day \d+:)/)
    .find((row) => row.startsWith(`Day ${selectedDay}:`)) || "Unavailable";
  const comparing = originalPlan && (originalPlan.plan_id !== plan?.plan_id || originalPlan.content_hash !== plan?.content_hash);
  const changedRoute = comparing ? `<dt>Original route</dt><dd>${escapeHtml(originalDay)}</dd>` : "";
  return `<section class="text-route-summary" data-plan-id="${escapeHtml(plan?.plan_id || "")}" data-plan-content-hash="${escapeHtml(plan?.content_hash || "")}" aria-label="Selected day route summary">
    <h3>Day ${escapeHtml(selectedDay)} route</h3>
    <dl><dt>Stop order</dt><dd>${escapeHtml(stopOrder)}</dd><dt>Travel duration</dt><dd>${escapeHtml(duration)}</dd>
      ${plan?.plan_id === originalPlan?.plan_id && state.workspace.trip?.affected_days?.includes(selectedDay)
        ? `<dt>Disruption</dt><dd>${escapeHtml(state.workspace.issue.summary)}</dd>` : ""}
      ${changedRoute}<dt>Booking impact</dt><dd>${escapeHtml(bookingImpact)}</dd><dt>Eligibility</dt><dd>${escapeHtml(eligibility)}</dd></dl>
    <h3>Travel legs</h3>${travelLegs}
  </section>`;
}

function skipVisitButton(stop, plan) {
  const capability = state.workspace.draft_capabilities?.operations?.remove_stop;
  if (!capability?.preview_executable || !capability.enabled || plan?.plan_id !== state.session.accepted_plan_id
      || !stop.stop_id || state.previewRuntime.status === "PREVIEW_RUNNING"
      || state.session.draft.some(row => row.target === stop.stop_id)
      || draftCombinationBlocker([...state.session.draft, {type: "remove_stop", target: stop.stop_id}])
      || !state.workspace.draft_capabilities.parent_targets.includes(stop.stop_id)
      || ["origin", "destination", "lodging"].includes(stop.itinerary_role)) return "";
  return `<button type="button" data-skip-visit="${escapeHtml(stop.stop_id)}" aria-label="Preview skipping ${escapeHtml(stop.name)}">Skip this stop</button>`;
}

export { textualRouteEvidence, savedDriveLink, dayJourneyHtml, textRoutePanelHtml, skipVisitButton };
