import { state } from "./client-state.js?v=396387d2b13cf11c";
import { $, $$, escapeHtml } from "./dom.js?v=396387d2b13cf11c";
import {
  acceptedPlan, activeRenderPlan, planRouteMinutes, readableRouteAnchor, tripProfileForPlan,
} from "./plan-view.js?v=396387d2b13cf11c";
import { diffChangedDays } from "./route-validation.js?v=396387d2b13cf11c";
import { dayDriving, durationLabel, stayDays } from "./trip-summary.js?v=396387d2b13cf11c";

export function createItinerary({ navigate, selectMapStop }) {
  function timelineForPlan(plan) {
    const accepted = acceptedPlan(state.workspace.geography)
      || state.workspace.geography?.plans?.find((candidate) => candidate.role === "original");
    const proposal = state.session.proposal;
    const previewDays = (proposal?.state === "eligible" || proposal?.edit_review) && proposal.child_plan_id === plan?.plan_id
      && proposal.child_plan_content_hash === plan?.content_hash
      ? diffChangedDays(proposal.plan_diff || proposal.runtime_execution?.plan_diff) || [] : [];
    const templateByDay = new Map(
      (state.workspace.timeline || []).map((day) => [Number(day.day), day]),
    );
    const stopsByDay = new Map();
    (plan?.stops?.features || []).forEach((feature) => {
      const stop = feature.properties || {};
      const day = Number(stop.day);
      if (!Number.isInteger(day)) return;
      if (!stopsByDay.has(day)) stopsByDay.set(day, []);
      stopsByDay.get(day).push({
        id: stop.stop_id,
        name: stop.name || stop.stop_id,
        city: stop.city || null,
        visit: stop.visit_duration_minutes ?? null,
        missingWeather: !Number.isFinite(stop.inspector_metadata?.weather_risk),
        order: Number(stop.stop_order),
      });
    });
    const acceptedByDay = new Map();
    (accepted?.stops?.features || []).forEach((feature) => {
      const stop = feature.properties || {};
      const day = Number(stop.day);
      if (!acceptedByDay.has(day)) acceptedByDay.set(day, []);
      acceptedByDay.get(day).push(`${stop.stop_id}:${Number(stop.stop_order)}`);
    });
    const replan = proposal?.state === "eligible" && proposal.child_plan_id === plan?.plan_id
      && proposal.child_plan_content_hash === plan?.content_hash
      ? state.session.draft?.find(operation => operation.type === "replan_trip")?.parameters : null;
    const count = replan?.total_days ?? replan?.map_days ?? (Number(state.workspace.trip?.day_count) || templateByDay.size);
    const dayCount = Math.max(count, ...stopsByDay.keys(), ...(plan?.validated_legs?.features || [])
      .map(leg => leg.properties?.day).filter(Number.isInteger));
    return Array.from({ length: dayCount }, (_, index) => {
      const day = index + 1;
      const template = templateByDay.get(day) || {};
      const stops = (stopsByDay.get(day) || []).sort((left, right) => left.order - right.order);
      const activeIdentity = stops.map((stop) => `${stop.id}:${stop.order}`);
      const acceptedIdentity = (acceptedByDay.get(day) || []).sort();
      const changed = previewDays.includes(day)
        || [...activeIdentity].sort().join("|") !== acceptedIdentity.join("|");
      return {
        ...template,
        day,
        stops: stops.map((stop) => ({ ...stop, changed })),
        states: [
          ...(plan?.role === "original" && state.workspace.trip?.affected_days?.includes(day) ? ["affected"] : []),
          ...(changed ? ["changed"] : []),
        ],
      };
    });
  }
  function renderTrip() {
    const { trip } = state.workspace;
    const renderedPlan = activeRenderPlan();
    const timeline = timelineForPlan(renderedPlan);
    const routeNodes = [...(renderedPlan?.route_path?.features || [])]
      .sort((left, right) => Number(left.properties?.occurrence_index) - Number(right.properties?.occurrence_index));
    const accepted = acceptedPlan(state.workspace.geography);
    state.acceptedTimeline = accepted ? (accepted === renderedPlan ? timeline : timelineForPlan(accepted)) : state.workspace.timeline;
    state.previewTimeline = renderedPlan?.plan_id === state.session.proposal?.child_plan_id
      && renderedPlan?.role === "draft_preview" ? timeline : null;
    const endpoint = node => readableRouteAnchor(node?.properties?.node_id).replace(/ International Airport$/i, "");
    $("#trip-kind").textContent = renderedPlan?.plan_id !== accepted?.plan_id ? "Trip preview"
      : state.workspace.accepted_plan_pointer?.decision_id ? "Saved trip" : "Original trip";
    const tripName = state.registry.label?.split(" · ")[0]?.trim();
    const itinerary = tripProfileForPlan(renderedPlan);
    const ownTrip = itinerary?.end_city;
    const dated = Boolean(itinerary?.departure_date);
    $("#trip-title").textContent = ownTrip ? "My California trip" : tripName || trip.title;
    $("#trip-endpoints").textContent = routeNodes.length ? `${endpoint(routeNodes[0])} → ${endpoint(routeNodes.at(-1))}` : "";
    $("#run-label").textContent = state.registry.label;
    const selectedDay = timeline.find(day => day.day === state.session.selected_day);
    const dayLabel = $("#map-day-label");
    if (state.route === "/app/map" && timeline.length) {
      dayLabel.innerHTML = `<select aria-label="Map day" id="map-day-select">${selectedDay ? "" : '<option value="" selected disabled>Day</option>'}${timeline.map(({day}) => `<option value="${day}" ${day === selectedDay?.day ? "selected" : ""}>Day ${day}</option>`).join("")}</select>`;
      dayLabel.querySelector("select").addEventListener("change", event => {
        void selectMapStop({plan_id: renderedPlan?.plan_id, selected_day: Number(event.currentTarget.value)});
      });
    } else dayLabel.textContent = selectedDay ? `Day ${selectedDay.day}` : "Overview";
    const driving = dayDriving(renderedPlan);
    const stays = stayDays(renderedPlan);
    const total = planRouteMinutes(renderedPlan);
    const stopCount = renderedPlan?.stops?.features?.length ?? trip.stop_count;
    $("#trip-metrics").innerHTML = `
    <span>${timeline.length} day${timeline.length === 1 ? "" : "s"}</span>
    <span>${stopCount} stop${stopCount === 1 ? "" : "s"}</span>
    <span>${total === null ? "Drive time unknown" : durationLabel(total) + " driving"}</span>`;
    $("#day-list").innerHTML = timeline.map((day) => {
      const selected = day.day === state.session.selected_day;
      const affected = day.states.includes("affected");
      const weatherConflict = renderedPlan?.stops?.features?.some(({ properties }) =>
        properties?.day === day.day && properties.inspector_metadata?.weather_feasible === false);
      const changed = day.states.includes("changed") || (dated && renderedPlan !== accepted
        && itinerary.departure_date !== state.workspace.draft_capabilities?.operations?.replan_trip?.accepted_profile?.departure_date);
      const minutes = driving.get(day.day);
      const stay = stays.get(day.day)?.properties.node_id;
      const names = day.stops.map(stop => Number.isFinite(stop.visit) ? `${stop.name} (${stop.visit} min)` : stop.name).join(" · ") || (stay ? "Rest day" : minutes > 0 ? "Transfer day" : "No scheduled visits");
      const driveLabel = Number.isFinite(minutes) ? `${durationLabel(minutes)} driving` : "Drive time unavailable";
      const lastLeg = renderedPlan?.validated_legs?.features?.filter(f => f.properties?.day === day.day).at(-1);
      const night = day.day < timeline.length && (stay || lastLeg?.properties?.destination_id);
      return `<button type="button" class="day-card ${selected ? "is-selected" : ""} ${affected ? "is-affected" : ""}" data-day="${day.day}" data-stop="${escapeHtml(day.stops[0]?.id || "")}" title="${escapeHtml(names)}" aria-pressed="${selected}">
      <span class="day-number"><small>Day</small> ${day.day}</span>
      <span class="day-copy"><span class="day-forecast"></span><strong>${escapeHtml(names)}</strong><span>${escapeHtml(driveLabel)}${weatherConflict ? " · Weather" : affected ? " · Disruption" : !dated && day.stops.some(s => s.missingWeather) ? " · Weather incomplete" : changed ? " · Changed" : ""}</span>${night ? `<span>Stay · ${escapeHtml(readableRouteAnchor(night, renderedPlan))}</span>` : ""}<span class="day-budget"></span></span>
      <span class="day-state" aria-label="${changed ? "Changed from accepted itinerary" : affected ? "Original disruption day" : "Recorded day"}">${changed ? "↻" : affected ? "!" : "›"}</span>
    </button>`;
    }).join("");
    $$(".day-card").forEach((button) => button.addEventListener("click", async () => {
      const day = Number(button.dataset.day);
      const selection = { plan_id: renderedPlan?.plan_id, selected_day: day, selected_stop_id: button.dataset.stop || null };
      const revision = state.navigationRevision;
      const ok = await selectMapStop({ ...selection, focusDay: true });
      if (ok && state.navigationRevision === revision && state.route === "/app/itinerary"
          && window.matchMedia("(max-width: 820px)").matches) navigate("/app/map");
    }));
  }

  return { renderTrip };
}
