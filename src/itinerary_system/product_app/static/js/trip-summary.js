// Presentation facts shared by the itinerary and comparison, derived only from
// the identified plans. Missing road or weather evidence stays unknown.
export function durationLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return "Unavailable";
  const total = Math.round(minutes);
  return total < 60 ? `${total} min` : `${Math.floor(total / 60)} h${total % 60 ? ` ${total % 60} min` : ""}`;
}

// A stay is an overnight anchor between two checked drives, with no
// intervening legs or visits. Missing road evidence alone never means zero.
export function stayDays(plan) {
  const stays = new Map();
  if (!plan?.plan_id || !plan.content_hash || plan.coverage?.complete !== true
      || plan.coverage.gap_count !== 0 || plan.gaps?.features?.length
      || plan.validated_legs?.features?.length !== plan.coverage.required_leg_count
      || plan.coverage.road_validated_leg_count !== plan.coverage.required_leg_count) return stays;
  const legs = new Map((plan.validated_legs?.features || []).map(({properties: p}) => [p.leg_index, p]));
  const active = new Set([...legs.values(), ...(plan.stops?.features || []).map(f => f.properties)].map(p => p.day));
  const matches = p => p?.plan_id === plan.plan_id && p.content_hash === plan.content_hash;
  for (const anchor of plan.route_path?.features || []) {
    const p = anchor.properties;
    if (!matches(p) || !p.route_anchor || !p.node_id || !Number.isInteger(p.arrival_day)
        || !Number.isInteger(p.departure_day) || p.arrival_day < 1 || p.departure_day > 21
        || p.departure_day <= p.arrival_day + 1) continue;
    // Path nodes are zero-based, while legs start at 1.
    const before = legs.get(p.occurrence_index);
    const after = legs.get(p.occurrence_index + 1);
    if (![before, after].every(leg => matches(leg) && leg.road_validated === true && leg.fallback_used === false)
        || before.day !== p.arrival_day || after.day !== p.departure_day
        || before.destination_id !== p.node_id || after.origin_id !== p.node_id) continue;
    for (let day = p.arrival_day + 1; day < p.departure_day; day++) {
      if (!active.has(day) && !hasSeaCrossing(plan, day)) stays.set(day, anchor);
    }
  }
  return stays;
}

export function dayDriving(plan) {
  const totals = new Map();
  for (const day of stayDays(plan).keys()) totals.set(day, 0);
  for (const leg of plan?.validated_legs?.features || []) {
    const p = leg.properties;
    if (!Number.isInteger(p?.day)) continue;
    if (p.plan_id !== plan.plan_id || p.road_validated !== true || p.fallback_used !== false
        || !Number.isFinite(p.duration_s) || p.duration_s < 0) {
      totals.set(p.day, null);
    } else if (totals.get(p.day) !== null) {
      totals.set(p.day, (totals.get(p.day) || 0) + p.duration_s / 60);
    }
  }
  for (const gap of plan?.gaps?.features || []) totals.set(gap.properties?.day, null);
  return totals;
}

export function hasSeaCrossing(plan, day) {
  return [plan?.marine_routes, plan?.offshore_stops].some(collection => collection != null
    && (!Array.isArray(collection.features) || collection.features.some(feature => {
      const crossing = feature?.properties?.day;
      return !Number.isInteger(crossing) || crossing < 1 || crossing === day;
    })));
}

// Validate the entire saved drive before exposing any part of it.
export function dayDirectionsUrls(plan, day, pointer) {
  if (!plan?.plan_id || !plan.content_hash || pointer?.accepted_plan_id !== plan.plan_id
      || pointer.accepted_plan_content_hash !== plan.content_hash || !Number.isInteger(day) || day < 1
      || hasSeaCrossing(plan, day) || plan.coverage?.complete !== true
      || plan.coverage.gap_count !== 0 || plan.gaps?.features?.length
      || plan.validated_legs?.features?.length !== plan.coverage.required_leg_count
      || plan.coverage.road_validated_leg_count !== plan.coverage.required_leg_count) return null;
  const legs = (plan.validated_legs?.features || []).filter(f => f.properties?.day === day)
    .sort((a, b) => a.properties.leg_index - b.properties.leg_index);
  if (!legs.length) return null;
  const points = [];
  for (const [i, {geometry, properties: p}] of legs.entries()) {
    const previous = legs[i - 1]?.properties;
    if (p.plan_id !== plan.plan_id || p.content_hash !== plan.content_hash
        || p.road_validated !== true || p.fallback_used !== false || p.travel_mode !== "driving"
        || !p.origin_id || !p.destination_id || !Number.isInteger(p.leg_index)
        || (previous && (previous.destination_id !== p.origin_id || p.leg_index !== previous.leg_index + 1))
        || geometry?.type !== "LineString" || !Array.isArray(geometry.coordinates) || geometry.coordinates.length < 2) return null;
    if (!i) points.push(geometry.coordinates[0]);
    points.push(geometry.coordinates.at(-1));
  }
  if (points.some(p => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])
      || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)) return null;
  // Mobile Maps accepts three waypoints. Share each boundary as both
  // the destination of one link and the origin of the next.
  const urls = [];
  for (let i = 0; i < legs.length; i += 4) {
    urls.push(dayDirectionsUrl(points.slice(i, i + 5)));
  }
  return urls;
}

function dayDirectionsUrl(points) {
  const coords = points.map(([lon, lat]) => `${lat},${lon}`);
  const params = new URLSearchParams({api: "1", origin: coords[0], destination: coords.at(-1), travelmode: "driving"});
  if (coords.length > 2) params.set("waypoints", coords.slice(1, -1).join("|"));
  return `https://www.google.com/maps/dir/?${params}`;
}

export function tripDifference(parent, option, assessment, routeMinutes) {
  if (!parent?.plan_id || !parent.content_hash || !option?.plan_id || !option.content_hash
      || assessment?.parent_plan_id !== parent.plan_id || assessment.parent_plan_content_hash !== parent.content_hash
      || assessment.plan_id !== option.plan_id || assessment.plan_content_hash !== option.content_hash) return null;
  const stops = plan => new Map((plan.stops?.features || []).map(({properties: p}) => [p.stop_id, p]));
  const before = stops(parent);
  const after = stops(option);
  const removed = [...before.values()].filter(p => !after.has(p.stop_id));
  const added = [...after.values()].filter(p => !before.has(p.stop_id));
  const from = routeMinutes(parent);
  const to = routeMinutes(option);
  const weather = assessment.weather;
  const comparable = weather?.comparable === true && Number.isFinite(weather.reference_mean)
    && Number.isFinite(weather.mean) && Number.isFinite(weather.mean_change);
  return {
    removed, added, from, to,
    minutes: Number.isFinite(from) && Number.isFinite(to) ? Math.round(to - from) : null,
    weather: comparable ? weather : null,
    kept: assessment.preservation,
  };
}

// A one-click preview is safe only for a unique registered swap on this exact
// accepted parent. It still goes through the ordinary draft and preview APIs.
export function weatherReplacement(workspace, session, parent, option, difference) {
  if (!parent?.plan_id || !option?.plan_id || !session || session.draft?.length || session.proposal || !difference
      || parent.plan_id !== session.accepted_plan_id
      || workspace.accepted_plan_pointer?.accepted_plan_id !== parent.plan_id
      || workspace.accepted_plan_pointer?.accepted_plan_content_hash !== parent.content_hash
      || difference.removed.length !== 1 || difference.added.length !== 1
      || workspace.draft_capabilities?.operations?.replace_nearby?.preview_executable !== true) return null;
  const [oldStop] = difference.removed, [newStop] = difference.added;
  if (oldStop.inspector_metadata?.weather_feasible !== false
      || oldStop.day !== newStop.day || !workspace.issue?.targets?.includes(oldStop.name)) return null;
  const matches = (workspace.draft_capabilities.candidate_choices || []).filter(c =>
    c.child_plan_id === option.plan_id && c.replaces_stop_id === oldStop.stop_id && c.candidate_id === newStop.stop_id);
  return matches.length === 1 ? matches[0] : null;
}
