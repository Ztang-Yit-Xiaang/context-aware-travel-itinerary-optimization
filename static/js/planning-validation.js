import { computedStableContentHash, sameJson } from "./data-integrity.js?v=13b6229ccfe60cc3";
import { exactStringArray } from "./draft-rules.js?v=13b6229ccfe60cc3";
import { normalizeDirectCertificateRecord } from "./schedule-validation.js?v=13b6229ccfe60cc3";
import { stayDays } from "./trip-summary.js?v=13b6229ccfe60cc3";

function planningCanonicalText(value) {
  // All coordinates need the exact big-endian IEEE 754 bytes. Reuse one
  // scratch buffer per synchronous traversal, including signed zero.
  const bits = new DataView(new ArrayBuffer(8));
  function encode(item) {
    if (item === null || typeof item === "boolean" || typeof item === "string") return JSON.stringify(item);
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return null;
      bits.setFloat64(0, item, false);
      return "#" + bits.getUint32(0, false).toString(16).padStart(8, "0")
        + bits.getUint32(4, false).toString(16).padStart(8, "0");
    }
    if (Array.isArray(item)) {
      const parts = item.map(encode);
      return parts.includes(null) ? null : `[${parts.join(",")}]`;
    }
    if (!item || typeof item !== "object") return null;
    const parts = Object.keys(item).sort().map(key => {
      const part = encode(item[key]);
      return part === null ? null : `${JSON.stringify(key)}:${part}`;
    });
    return parts.includes(null) ? null : `{${parts.join(",")}}`;
  }
  return encode(value);
}

async function normalizeTripPlanningExecution(value, proposal, draft) {
  const bundle = value?.planning_bundle;
  if (value?.schema_version !== "trip-planning-execution-v1" || !bundle
      || bundle.schema_version !== "trip-planning-bundle-v1"
      || draft.length !== 1 || draft[0].type !== "replan_trip"
      || !sameJson(bundle.parameters, draft[0].parameters)
      || bundle.parent_plan_id !== proposal.parent_plan_id
      || bundle.parent_content_hash !== proposal.parent_plan_content_hash
      || bundle.plan?.plan_id !== proposal.child_plan_id
      || bundle.plan?.content_hash !== proposal.child_plan_content_hash
      || !["OPTIMAL", "FEASIBLE"].includes(bundle.solver?.status)
      || bundle.plan?.parent_plan_id !== proposal.parent_plan_id
      || value.plan_diff?.parent_plan_id !== proposal.parent_plan_id
      || value.plan_diff?.child_plan_id !== proposal.child_plan_id
      || await computedStableContentHash(value.plan_diff) !== proposal.diff_content_hash
      || !await normalizeDirectCertificateRecord(value.evaluation_certificate, proposal)
      || !Array.isArray(bundle.official_sources)) return null;
  const sources = new Map([
    ["big_sur_park", "https://www.parks.ca.gov/?page_id=570"],
    ["highway_1", "https://roads.dot.ca.gov/roadscell.php?roadnumber=1"],
    ["hearst_castle", "https://hearstcastle.org/plan/faqs/"],
  ]);
  if (bundle.parameters.end_city) {
    const p = bundle.parameters;
    const airports = {"San Francisco": "san_francisco_international_airport", "Los Angeles": "los_angeles_international_airport"};
    if (!sameJson(p, bundle.effective_parameters) || !Array.isArray(bundle.days)
        || bundle.days[0]?.start_anchor_id !== airports[p.start_city]
        || bundle.days.at(-1)?.end_anchor_id !== airports[p.end_city]
        || bundle.days.slice(0, -1).some((day, i) => day.end_anchor_id !== bundle.days[i + 1]?.start_anchor_id
          || day.end_anchor_id !== bundle.plan.lodging_assignments?.[String(i + 1)])
        || p.required_place_ids.some(key => !bundle.plan.sequence.includes(key))
        || p.excluded_place_ids.some(key => bundle.plan.sequence.includes(key))
        || Object.entries(p.visit_days).some(([key, day]) => !bundle.days[day - 1]?.stop_ids.includes(key)
          || bundle.plan.day_assignments[key] !== day)
        || Object.entries(p.visit_minutes).some(([key, minutes]) =>
          bundle.plan.selected_stops.find(s => s.poi_id === key)?.visit_duration_minutes !== minutes)) return null;
  }
  if (!sameJson(bundle.parameters.map_visits || [], bundle.effective_parameters?.map_visits || [])) return null;
  if (!sameJson(bundle.parameters.locked_nights || [], bundle.effective_parameters?.locked_nights || [])) return null;
  for (const visit of bundle.parameters.map_visits || []) {
    const pins = bundle.plan.selected_stops.filter(s =>
      sameJson(s.road_access?.raw_point, [visit.latitude_e6 / 1e6, visit.longitude_e6 / 1e6]) &&
      s.source_list === "traveler_map_visit");
    if (pins.length !== 1 || pins[0].attraction_name !== visit.name || pins[0].itinerary_role !== visit.role
        || pins[0].visit_duration_minutes !== visit.minutes || !bundle.required_stop_ids.includes(pins[0].poi_id)
        || !bundle.days.some(d => d.day === pins[0].day && d.stop_ids.includes(pins[0].poi_id))) return null;
  }
  if (bundle.parameters.start_date !== undefined) {
    sources.delete("big_sur_park");
    sources.delete("hearst_castle");
    sources.set("golden_gate_parking", "https://www.goldengate.org/bridge/visiting-the-bridge/directions-parking/");
    sources.set("grant_grove_roads", "https://www.nps.gov/seki/planyourvisit/road-conditions.htm");
    sources.set("point_lobos_hours", "https://www.parks.ca.gov/?page_id=571");
    if (bundle.official_sources.find(row => row.source_id === "grant_grove_roads")?.park_access !== "open") return null;
  }
  if (Object.hasOwn(bundle, "official_scope")) {
    // Only fully pinned briefs, catalog indoor options and whole-route comparisons can use this source set.
    const p = bundle.parameters;
    const days = new Set([...Object.values(p.visit_days || {}), ...(p.stay_days || [])]);
    const absent = [["pfeiffer_big_sur_state_park", "big_sur_park"], ["hearst_castle", "hearst_castle"]]
      .filter(([id]) => !p.required_place_ids.includes(id));
    const context = await computedStableContentHash({
      parent: bundle.parent_content_hash, parameters: p, official: bundle.official_sources,
    });
    if (bundle.official_scope !== "fixed-visits-v1" || !p.end_city || p.start_date !== undefined
        || !sameJson(value.official_sources, bundle.official_sources) || p.web_visits?.length
        || (p.timed_id && p.route_objective !== "drive")
        || (Object.hasOwn(p, "indoor_id") && (p.timed_id || !p.required_place_ids.includes(p.indoor_id)))
        || days.size !== p.total_days || !p.required_place_ids.length
        || p.required_place_ids.some(key => !Object.hasOwn(p.visit_days, key))
        || !exactStringArray([...bundle.plan.sequence].sort(), [...p.required_place_ids].sort())
        || bundle.plan.sequence.includes("bixby_creek_bridge_viewpoint")
        || !absent.length || absent.some(([id]) => !bundle.excluded_stop_ids?.includes(id))
        || !context || bundle.plan.context_snapshot_id !== "context_trip_" + context
        || bundle.route_matrix.context_snapshot_id !== bundle.plan.context_snapshot_id) return null;
    for (const [, source] of absent) sources.delete(source);
  }
  if (bundle.plan.sequence.includes("redwood_national_park")) {
    sources.set("redwood_lodging", "https://www.nps.gov/redw/planyourvisit/lodging.htm");
    sources.set("redwood_walk", "https://www.nps.gov/thingstodo/lbjgrove.htm");
    sources.set("redwood_conditions", "https://www.nps.gov/redw/planyourvisit/conditions.htm");
    const stops = bundle.plan.selected_stops.filter(s => (s.poi_id || s.stop_id) === "redwood_national_park");
    const conditions = bundle.official_sources.find(s => s.source_id === "redwood_conditions");
    if (stops.length !== 1 || stops[0].visit_duration_minutes !== 90
        || stops[0].latitude !== 41.304183 || stops[0].longitude !== -124.018552
        || !["open", "open_with_hazards"].includes(conditions?.park_access)) return null;
  }
  if (bundle.parameters.additional_yosemite_days !== undefined) {
    if (bundle.parameters.additional_yosemite_days !== 3 || bundle.days?.length !== 10) return null;
    const groups = [["yosemite_lower_fall","yosemite_cooks_meadow"],["yosemite_glacier_point","yosemite_sentinel_dome"],["yosemite_mariposa_grove","yosemite_wawona_history"]];
    const urls = YOSEMITE_SOURCE_URLS;
    Object.entries(urls).forEach(([id,url])=>sources.set(id,url));
    const original = bundle.plan.selected_stops.find(s=>s.poi_id==="yosemite_national_park");
    if (!original || bundle.official_sources.find(s=>s.source_id==="yosemite_conditions")?.park_access!=="open_with_hazards") return null;
    for (const [offset,ids] of groups.entries()) {
      const day=original.day+offset+1;
      const stops=bundle.plan.selected_stops.filter(s=>ids.includes(s.poi_id));
      if (stops.length!==2 || new Set(stops.map(s=>s.poi_id)).size!==2 || stops.some(s=>s.day!==day || !validYosemiteGuide(s.guide))) return null;
      const route=bundle.days.find(d=>d.day===day);
      if (!route || !sameJson([...route.stop_ids].sort(),[...ids].sort())) return null;
    }
  }
  const stayPins = bundle.effective_parameters?.stay_days ?? [];
  const requestedStays = bundle.parameters.stay_days ?? [];
  if (!Array.isArray(stayPins) || !Array.isArray(requestedStays) || requestedStays.some(d => !stayPins.includes(d))) return null;
  if (stayPins.length || bundle.parameters.map_days !== undefined || bundle.parameters.total_days !== undefined) {
    if (!Array.isArray(bundle.days) || !Array.isArray(bundle.plan.selected_stops)) return null;
    const stays = stayDays(proposal.geography_plan);
    if (stayPins.some((d,i) => !Number.isInteger(d) || d <= 1 || d >= bundle.days.length ||
        (i && d <= stayPins[i - 1]) || !stays.has(d))) return null;
    const nights = bundle.plan.lodging_assignments;
    if (bundle.days.some((day, index) => {
      if (day?.day !== index + 1 || !Array.isArray(day.stop_ids)) return true;
      const stops = bundle.plan.selected_stops.filter(stop => stop.day === day.day);
      if (!sameJson(day.stop_ids, stops.map(stop => stop.poi_id || stop.stop_id))) return true;
      const anchor = stays.get(day.day)?.properties.node_id;
      return stops.length ? !!anchor : !anchor || anchor !== day.start_anchor_id || anchor !== day.end_anchor_id
        || anchor !== nights?.[index] || anchor !== nights?.[index + 1];
    }) || bundle.days.flatMap(day => day.stop_ids).length !== bundle.plan.selected_stops.length) return null;
  }
  if (bundle.parameters.map_days !== undefined) {
    const count = bundle.parameters.map_days;
    const effective = bundle.effective_parameters;
    if (!bundle.parameters.map_visits?.length || !Number.isInteger(count) || count < 1 || count > 21
        || (effective?.map_days ?? effective?.total_days) !== count
        || bundle.days.length !== count) return null;
  }
  if (bundle.parameters.total_days !== undefined) {
    const count = bundle.parameters.total_days;
    const effective = bundle.effective_parameters || bundle.parameters;
    const limit = {relaxed: 2, balanced: 3, active: 4}[effective.pace];
    if (!Number.isInteger(count) || count < 1 || count > 21 || !limit
        || effective.total_days !== count
        || (bundle.parameters.profile_updates || []).some(key => !sameJson(effective[key], bundle.parameters[key]))
        || bundle.days.length !== count || bundle.days.some(day => day.stop_ids.length > limit)) return null;
  }
  const hasIsland = bundle.plan.sequence.includes("channel_islands");
  if (hasIsland) {
    sources.set("channel_islands_nps", "https://www.nps.gov/chis/planyourvisit/directions.htm");
    sources.set("channel_islands_operator", "https://www.islandpackers.com/santa-cruz-island/");
    const stop = bundle.plan.selected_stops.find(s => (s.poi_id || s.stop_id) === "channel_islands");
    const excursion = stop?.excursion;
    const routes = proposal.geography_plan?.marine_routes?.features;
    const islands = proposal.geography_plan?.offshore_stops?.features;
    if (!excursion || stop.visit_duration_minutes !== 480 || excursion.planning_minutes !== 480
        || excursion.travel_mode !== "passenger_ferry" || excursion.round_trip !== true
        || excursion.geometry_kind !== "schematic_not_navigation"
        || excursion.schedule_status !== "not_verified" || excursion.reservation_status !== "not_verified"
        || !sameJson(excursion.departure_coordinates, [stop.longitude, stop.latitude])
        || !sameJson(excursion.destination_coordinates, [-119.5562112, 34.0493266])
        || !sameJson(excursion.time_allowance, {check_in_minutes:45, boat_each_way_minutes:90, island_minutes:210, contingency_minutes:45})
        || routes?.length !== 1 || islands?.length !== 1
        || !sameJson(routes[0].geometry, {type:"LineString", coordinates:[excursion.departure_coordinates, excursion.destination_coordinates]})
        || !sameJson(islands[0].geometry, {type:"Point", coordinates:excursion.destination_coordinates})
        || [routes[0], islands[0]].some(f => f.properties?.plan_id !== bundle.plan.plan_id
          || f.properties?.content_hash !== bundle.plan.content_hash || f.properties?.day !== stop.day
          || f.properties?.source_stop_id !== "channel_islands" || f.properties?.road_validated !== false
          || f.properties?.geometry_source !== "schematic_port_to_island"
          || f.properties?.schedule_verified !== false || f.properties?.reservation_verified !== false
          || f.properties?.travel_mode !== "passenger_ferry" || f.properties?.round_trip !== true)) return null;
  } else if ((proposal.geography_plan?.marine_routes?.features || []).length
      || (proposal.geography_plan?.offshore_stops?.features || []).length) return null;
  if (bundle.official_sources.length !== sources.size
      || new Set(bundle.official_sources.map(row => row.source_id)).size !== sources.size
      || bundle.official_sources.some(row => sources.get(row.source_id) !== row.url
        || row.status !== "retrieved" || !Number.isFinite(Date.parse(row.retrieved_at))
        || typeof row.excerpt !== "string")) return null;
  const bundlePayload = { ...bundle };
  delete bundlePayload.content_hash;
  for (const [payload, expected] of [[bundlePayload, bundle.content_hash],
    [bundle.route_matrix?.cells, bundle.route_matrix?.source_content_sha256]]) {
    const serialized = planningCanonicalText(payload);
    if (serialized === null || typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return null;
    const bytes = new TextEncoder().encode(serialized);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const actual = [...new Uint8Array(digest)].map(item => item.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) return null;
  }
  const cells = new Map(bundle.route_matrix.cells.map(cell => [JSON.stringify([cell.origin_id, cell.destination_id]), cell]));
  for (const feature of proposal.geography_plan?.validated_legs?.features || []) {
    const props = feature.properties;
    const cell = cells.get(JSON.stringify([props.origin_id, props.destination_id]));
    if (!cell || props.distance_m !== cell.distance_m || props.duration_s !== cell.duration_s
        || props.geometry_source !== cell.geometry_source
        || !sameJson(feature.geometry.coordinates, cell.geometry.map(([lat, lon]) => [lon, lat]))) return null;
    if (cell.geometry_source === "runtime_ors_geojson" && (cell.provider !== "openrouteservice"
        || cell.road_validated !== true || cell.fallback_used !== false
        || !["ors_route_validated", "ors_waypoint_detour_validated"].includes(cell.routing_status))) return null;
  }
  if (bundle.parameters.required_place_ids.some(id => !bundle.plan.sequence.includes(id))
      || bundle.parameters.excluded_place_ids.some(id => bundle.plan.sequence.includes(id))) return null;
  if (bundle.parameters.start_date !== undefined) {
    const schedule = value.official_visit_schedule;
    const access = bundle.official_visit_access;
    if (!access || schedule?.schema_version !== "evaluated-time-window-schedule-accounting-v1"
        || schedule.plan_id !== proposal.child_plan_id || schedule.plan_content_hash !== proposal.child_plan_content_hash
        || schedule.route_matrix_id !== bundle.route_matrix.matrix_id
        || !exactStringArray(Object.keys(access).sort(), [...bundle.plan.sequence].sort())
        || !Array.isArray(schedule.stop_traces)
        || !exactStringArray(schedule.stop_traces.map(row => row.stop_id), bundle.plan.sequence)
        || schedule.stop_traces.some(row => row.day !== bundle.plan.day_assignments[row.stop_id]
          || row.opening_window_source !== access[row.stop_id].source_url
          || row.opening_start_minute !== access[row.stop_id].opens
          || row.opening_end_minute !== access[row.stop_id].closes
          || ![row.road_arrival_minute, row.service_start_minute, row.departure_minute].every(Number.isFinite)
          || !Array.isArray(row.failure_codes))
        || !sameJson(schedule.metrics, Object.fromEntries(Object.entries(value.evaluation_certificate.metrics)
          .filter(([key]) => Object.hasOwn(schedule.metrics || {}, key))))) return null;
    const {content_hash, ...accounting} = schedule;
    if (await computedStableContentHash(accounting) !== content_hash) return null;
  }
  return value;
}

const YOSEMITE_SOURCE_URLS = {"yosemite_lower_fall": "https://www.nps.gov/yose/planyourvisit/lowerfalltrail.htm", "yosemite_cooks_meadow": "https://www.nps.gov/yose/planyourvisit/cooksmeadowtrail.htm", "yosemite_glacier_point": "https://www.nps.gov/yose/planyourvisit/glacierpoint.htm", "yosemite_sentinel_dome": "https://www.nps.gov/places/000/sentinel-dome-and-taft-point-trailhead.htm", "yosemite_mariposa_grove": "https://www.nps.gov/yose/planyourvisit/mg.htm", "yosemite_wawona_history": "https://www.nps.gov/yose/learn/historyculture/historycenter.htm", "yosemite_conditions": "https://www.nps.gov/yose/planyourvisit/conditions.htm"};
function validYosemiteGuide(guide) {
  if (guide?.schema_version!=="yosemite-stop-guide-v1" || typeof guide.intro!=="string" || !guide.intro
      || !Array.isArray(guide.visitor_reviews) || !guide.photo?.alt || !guide.photo?.credit) return false;
  try {
    const image=new URL(guide.photo.url);
    if (image.origin!=="https://www.nps.gov" || !["/yose/","/common/uploads/"].some(p=>image.pathname.startsWith(p))) return false;
    return guide.visitor_reviews.every(r=>typeof r.summary==="string" && r.author && new URL(r.source_url).origin==="https://www.reddit.com");
  } catch {return false;}
}

export { normalizeTripPlanningExecution, validYosemiteGuide };
