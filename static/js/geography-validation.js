import { state } from "./client-state.js?v=1b203e5c532b477f";
import { sameJson } from "./data-integrity.js?v=1b203e5c532b477f";
import {
  acceptedStopRoles, draftEndpointRoles, draftStopOrderByDay, endpointRoleEdit,
} from "./day-order.js?v=1b203e5c532b477f";
import { ENDPOINT_STOP_ROLES, exactKeys, exactStringArray, isMapDraft } from "./draft-rules.js?v=1b203e5c532b477f";
import { stayDays } from "./trip-summary.js?v=1b203e5c532b477f";

function validCoordinate(value) {
  return Array.isArray(value) && value.length === 2
    && Number.isFinite(value[0]) && value[0] >= -180 && value[0] <= 180
    && Number.isFinite(value[1]) && value[1] >= -90 && value[1] <= 90;
}

function sameCoordinate(left, right) {
  return validCoordinate(left) && validCoordinate(right)
    && Math.abs(left[0] - right[0]) <= 1e-6
    && Math.abs(left[1] - right[1]) <= 1e-6;
}

function lineDistanceMeters(coordinates) {
  let total = 0;
  const radians = (value) => value * Math.PI / 180;
  for (let index = 1; index < coordinates.length; index += 1) {
    const left = coordinates[index - 1];
    const right = coordinates[index];
    if (!validCoordinate(left) || !validCoordinate(right)) return null;
    const latitudeDelta = radians(right[1] - left[1]);
    const longitudeDelta = radians(right[0] - left[0]);
    const leftLatitude = radians(left[1]);
    const rightLatitude = radians(right[1]);
    const haversine = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(leftLatitude) * Math.cos(rightLatitude) * Math.sin(longitudeDelta / 2) ** 2;
    total += 6371008.8 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  }
  return total;
}

function routeChainMatchesEvidence(value, routeValidation, runtimeRoute = false, evaluatedDay = false) {
  const path = [...value.route_path.features].sort(
    (left, right) => left.properties?.occurrence_index - right.properties?.occurrence_index,
  );
  const legs = [...value.validated_legs.features].sort(
    (left, right) => left.properties?.leg_index - right.properties?.leg_index,
  );
  if (path.length !== routeValidation.required_leg_count + 1
      || legs.length !== routeValidation.required_leg_count
      || value.gaps.features.length !== 0) return false;
  const pathPropertyKeys = [
    "plan_id", "content_hash", "role", "occurrence_index", "node_id", "selected_stop",
    "selected_sequence_index", "route_anchor", "arrival_day", "departure_day", "coordinate_source",
  ];
  const legPropertyKeys = [
    "plan_id", "content_hash", "role", "leg_index", "requirement_id", "day", "from_day",
    "to_day", "cross_day", "travel_mode", "evidence_scope", "origin_id", "destination_id",
    "validation_status", "route_leg_id", "road_validated", "fallback_used", "geometry_source",
    "distance_m", "duration_s",
  ];
  for (const [index, feature] of path.entries()) {
    if (!exactKeys(feature, ["type", "id", "geometry", "properties"])
        || feature.type !== "Feature"
        || !exactKeys(feature.properties, pathPropertyKeys)
        || feature.properties.occurrence_index !== index
        || typeof feature.properties.node_id !== "string" || !feature.properties.node_id
        || feature.id !== `${value.plan_id}:route-path-node:${index}`
        || !exactKeys(feature.geometry, ["type", "coordinates"])
        || feature.geometry.type !== "Point" || !validCoordinate(feature.geometry.coordinates)) return false;
  }
  for (const [index, feature] of legs.entries()) {
    const properties = feature.properties;
    const geometry = feature.geometry;
    const origin = path[index];
    const destination = path[index + 1];
    if (!exactKeys(feature, ["type", "id", "geometry", "properties"])
        || feature.type !== "Feature"
        || !exactKeys(properties, legPropertyKeys)
        || properties.leg_index !== index + 1
        || feature.id !== `${value.plan_id}:leg:${index + 1}`
        || properties.requirement_id !== `${value.plan_id}:required-leg:${index + 1}`
        || properties.origin_id !== origin.properties.node_id
        || properties.destination_id !== destination.properties.node_id
        || properties.route_leg_id !== `leg_${properties.origin_id}_${properties.destination_id}`
        || properties.travel_mode !== "driving"
        || typeof properties.evidence_scope !== "string" || !properties.evidence_scope
        || properties.validation_status !== "road_validated"
        || properties.road_validated !== true || properties.fallback_used !== false
        || !["cached_osrm_route_geometry", ...(runtimeRoute ? ["runtime_osrm_geojson", "runtime_ors_geojson"] : []),
          ...(evaluatedDay && routeValidation.matrix_id.startsWith("route_matrix_edit_")
            ? ["runtime_osrm_geojson", "runtime_ors_geojson"] : [])].includes(properties.geometry_source)
        || typeof properties.cross_day !== "boolean"
        || !Number.isInteger(properties.day) || !Number.isInteger(properties.from_day)
        || !Number.isInteger(properties.to_day)
        || !Number.isFinite(properties.distance_m) || properties.distance_m <= 0
        || !Number.isFinite(properties.duration_s) || properties.duration_s <= 0
        || !exactKeys(geometry, ["type", "coordinates"])
        || geometry.type !== "LineString" || !Array.isArray(geometry.coordinates)
        || geometry.coordinates.length < 2
        || !sameCoordinate(geometry.coordinates[0], origin.geometry.coordinates)
        || !sameCoordinate(geometry.coordinates.at(-1), destination.geometry.coordinates)) return false;
    const geometryDistance = lineDistanceMeters(geometry.coordinates);
    if (geometryDistance === null
        || Math.abs(geometryDistance - properties.distance_m) / properties.distance_m > 0.08) return false;
  }
  return true;
}

// Moving a whole hotel outing can change the dates without adding a single
// road. Accept only directed legs already drawn for this exact trip matrix.
// The structural check below still verifies every day's anchors and order.
function reusesCheckedTripRoads(parent, child, route) {
  const digest = route.source_content_sha256.slice(0, 16);
  if (route.matrix_id !== `route_matrix_${digest}` || route.source_bundle_id !== `route_bundle_${digest}`
      || parent.gaps.features.length || !Array.isArray(child.validated_legs?.features)) return false;
  const saved = new Map(parent.validated_legs.features.map(leg => [leg.properties.route_leg_id, leg]));
  return child.validated_legs.features.every(feature => {
    const p = feature?.properties;
    const leg = saved.get(p?.route_leg_id);
    return leg && leg.properties.plan_id === parent.plan_id && leg.properties.content_hash === parent.content_hash
      && p.from_day === p.day && p.to_day === p.day && p.cross_day === false
      && ["origin_id", "destination_id", "travel_mode", "road_validated", "fallback_used", "validation_status",
        "duration_s", "distance_m", "geometry_source"].every(key => p[key] === leg.properties[key])
      && sameJson(feature.geometry, leg.geometry);
  });
}

function durationRouteEvidenceUnchanged(childPlan) {
  const parentPlan = state.workspace?.geography?.plans?.find(
    (plan) => plan.plan_id === state.session?.accepted_plan_id,
  );
  if (!parentPlan) return false;
  const pathProjection = (plan) => [...plan.route_path.features]
    .sort((left, right) => left.properties.occurrence_index - right.properties.occurrence_index)
    .map((feature) => ({
      geometry: feature.geometry,
      occurrence_index: feature.properties.occurrence_index,
      node_id: feature.properties.node_id,
      selected_stop: feature.properties.selected_stop,
      selected_sequence_index: feature.properties.selected_sequence_index,
      route_anchor: feature.properties.route_anchor,
      arrival_day: feature.properties.arrival_day,
      departure_day: feature.properties.departure_day,
      coordinate_source: feature.properties.coordinate_source,
    }));
  const legProjection = (plan) => [...plan.validated_legs.features]
    .sort((left, right) => left.properties.leg_index - right.properties.leg_index)
    .map((feature) => ({
      geometry: feature.geometry,
      leg_index: feature.properties.leg_index,
      day: feature.properties.day,
      from_day: feature.properties.from_day,
      to_day: feature.properties.to_day,
      cross_day: feature.properties.cross_day,
      travel_mode: feature.properties.travel_mode,
      origin_id: feature.properties.origin_id,
      destination_id: feature.properties.destination_id,
      validation_status: feature.properties.validation_status,
      route_leg_id: feature.properties.route_leg_id,
      road_validated: feature.properties.road_validated,
      fallback_used: feature.properties.fallback_used,
      geometry_source: feature.properties.geometry_source,
      distance_m: feature.properties.distance_m,
      duration_s: feature.properties.duration_s,
    }));
  return sameJson(pathProjection(childPlan), pathProjection(parentPlan))
    && sameJson(legProjection(childPlan), legProjection(parentPlan))
    && childPlan.gaps.features.length === 0
    && parentPlan.gaps.features.length === 0;
}

function normalizePreviewGeography(value, proposal, routeValidation, draft) {
  const parent = state.workspace?.geography?.plans?.find(plan => plan.plan_id === state.session?.accepted_plan_id);
  if (!parent || parent.plan_id !== proposal.parent_plan_id
      || parent.content_hash !== proposal.parent_plan_content_hash) return null;
  const moved = draft.some(operation => ["set_stop_day", "move_day"].includes(operation.type));
  const removing = draft.some(operation => operation.type === "remove_stop");
  const endpoints = draftEndpointRoles(draft);
  if (!endpoints) return null;
  const structural = proposal.execution_mode !== "trip_replan_independent_evaluation"
    && (moved || removing || endpointRoleEdit(draft) || endpoints.size > 0);
  const assessment = state.workspace?.plan_assessments?.[state.session?.accepted_plan_id];
  const acceptedRoute = assessment?.plan_id === proposal.parent_plan_id
    && assessment.plan_content_hash === proposal.parent_plan_content_hash
    && assessment.certificate?.plan_id === proposal.parent_plan_id
    && assessment.certificate.plan_content_hash === proposal.parent_plan_content_hash
    && assessment.context_snapshot_id === assessment.certificate.route_validation?.context_snapshot_id
    ? assessment.certificate.route_validation : null;
  const inheritedEditRoute = acceptedRoute && ["matrix_id", "context_snapshot_id", "source_bundle_id", "source_content_sha256"]
    .every(key => acceptedRoute[key] === routeValidation[key]);
  // A map stop's two new legs come from the runtime router, recorded in the edit matrix.
  const mapStopRoute = isMapDraft(draft);
  const unchangedCombinedRoute = proposal.execution_mode === "atomic_combined_independent_evaluation"
    && !endpointRoleEdit(draft)
    && draft.every(operation => ["set_stop_duration", "set_stop_time_window", "set_stop_role"].includes(operation.type));
  if (unchangedCombinedRoute && (!inheritedEditRoute || !durationRouteEvidenceUnchanged(value))) return null;
  const savedExcursion = value?.marine_routes?.features?.length > 0
    && value.marine_routes.features.every(row => row.properties?.road_validated === false
      && row.properties?.plan_id === proposal.child_plan_id && row.properties?.travel_mode === "passenger_ferry"
      && row.properties?.schedule_verified === false && row.properties?.reservation_verified === false
      && row.properties?.geometry_source === "schematic_port_to_island"
      && value.stops?.features?.some(stop => stop.properties.stop_id === row.properties.source_stop_id));
  const marineKeys = savedExcursion || proposal.execution_mode === "trip_replan_independent_evaluation"
    && proposal.runtime_execution?.planning_bundle?.plan?.sequence?.includes("channel_islands")
    ? ["marine_routes", "offshore_stops"] : [];
  if (!exactKeys(value, [
    "plan_id", "content_hash", "role", "label", "status", "coverage",
    "route_path", "stops", "validated_legs", "gaps", ...marineKeys,
  ])
      || value.plan_id !== proposal.child_plan_id
      || value.content_hash !== proposal.child_plan_content_hash
      || value.role !== "draft_preview"
      || value.label !== "Evaluated draft preview"
      || value.status !== "ready"
      || !exactKeys(value.coverage, [
        "schema_version", "status", "route_path_node_count", "required_leg_count",
        "road_validated_leg_count", "gap_count", "itinerary_sequence_accounted", "complete",
      ])
      || value.coverage.status !== "complete"
      || value.coverage.complete !== true
      || value.coverage.itinerary_sequence_accounted !== true
      || value.coverage.required_leg_count !== routeValidation.required_leg_count
      || value.coverage.road_validated_leg_count !== routeValidation.road_validated_leg_count
      || value.coverage.gap_count !== 0
      || (structural && routeValidation.context_snapshot_id !== acceptedRoute?.context_snapshot_id)
      // A runtime trip matrix must match the parent's certificate source.
      // Schedule-only edits also have to preserve day and path metadata.
      || !routeChainMatchesEvidence(value, routeValidation,
        proposal.execution_mode === "trip_replan_independent_evaluation"
          || (inheritedEditRoute && /^context_trip_[0-9a-f]{16}$/.test(routeValidation.context_snapshot_id)
            && !mapStopRoute && (structural
              ? (moved || removing) && reusesCheckedTripRoads(parent, value, routeValidation)
              : durationRouteEvidenceUnchanged(value))),
        structural || inheritedEditRoute || mapStopRoute)) return null;
  for (const name of ["route_path", "stops", "validated_legs", "gaps"]) {
    const collection = value[name];
    if (!exactKeys(collection, ["type", "features"])
        || collection.type !== "FeatureCollection" || !Array.isArray(collection.features)) return null;
    for (const feature of collection.features) {
      if (!feature || typeof feature !== "object" || Array.isArray(feature)
          || !feature.properties || feature.properties.plan_id !== value.plan_id
          || feature.properties.content_hash !== value.content_hash
          || feature.properties.role !== "draft_preview") return null;
    }
  }
  const acceptedByDay = draftStopOrderByDay(draft);
  if (!acceptedByDay) return null;
  const reorderedDays = structural ? new Set(acceptedByDay.keys())
    : new Set(draft.filter(operation => operation.type === "set_stop_order").map(operation => operation.parameters.day));
  for (const day of reorderedDays) {
    const expectedOrder = acceptedByDay.get(day);
    // The day phase appends a moved stop to its new day unless an order row places it.
    const actualOrder = value.stops.features
      .filter((feature) => feature.properties.day === day)
      .sort((left, right) => left.properties.sequence_index - right.properties.sequence_index)
      .map((feature) => feature.properties.stop_id);
    if (!exactStringArray(actualOrder, expectedOrder)) return null;
  }
  if (structural) {
    const stops = [...value.stops.features].sort((a, b) => a.properties.sequence_index - b.properties.sequence_index);
    const expectedStops = [...acceptedByDay].flatMap(([day, ids]) => ids.map((id, index) => ({id, day, order: index + 1})));
    if (stops.length !== expectedStops.length || stops.some((feature, index) => {
      const expected = expectedStops[index];
      return feature.properties.stop_id !== expected.id || feature.properties.day !== expected.day
        || feature.properties.stop_order !== expected.order || feature.properties.sequence_index !== index + 1;
    })) return null;
    const parentEndpoints = new Map([...acceptedStopRoles()].filter(([, role]) => ENDPOINT_STOP_ROLES.includes(role))
      .map(([id, role]) => [role, id]));
    const firstDay = [...acceptedByDay.keys()][0], lastDay = [...acceptedByDay.keys()].at(-1);
    const path = [...value.route_path.features].sort((a, b) => a.properties.occurrence_index - b.properties.occurrence_index);
    if ((endpoints.has("origin") && path[0]?.properties.node_id !== endpoints.get("origin"))
        || (endpoints.has("destination") && path.at(-1)?.properties.node_id !== endpoints.get("destination"))) return null;
    for (const [day, ids] of acceptedByDay) {
      const byDay = plan => [...plan.validated_legs.features].filter(row => row.properties.day === day)
        .sort((a, b) => a.properties.leg_index - b.properties.leg_index);
      const before = byDay(parent), after = byDay(value);
      // A stay has two verified neighboring legs at one hotel, never a self-road.
      // The draft can gain or lose a stay, but it cannot invent either endpoint.
      const hotel = !before.length && stayDays(parent).get(day)?.properties.node_id;
      if (!before.length && !hotel) return null;
      let origin = hotel || before[0].properties.origin_id;
      let destination = hotel || before.at(-1).properties.destination_id;
      if (!after.length) {
        if (ids.length || !origin || origin !== destination
            || stayDays(value).get(day)?.properties.node_id !== origin) return null;
        continue;
      }
      if (day === firstDay) origin = endpoints.get("origin")
        || (parentEndpoints.has("origin") ? after[0].properties.origin_id : origin);
      if (day === lastDay) destination = endpoints.get("destination")
        || (parentEndpoints.has("destination") ? after.at(-1).properties.destination_id : destination);
      // Cleared endpoints use certificate-bound roads; declared fallback anchors are not public.
      const nodes = [origin, ...ids, destination].filter((id, index, rows) => index === 0 || id !== rows[index - 1]);
      if (after.length !== nodes.length - 1 || after.some((leg, index) =>
        leg.properties.origin_id !== nodes[index] || leg.properties.destination_id !== nodes[index + 1])) return null;
    }
    if (value.validated_legs.features.some(leg => !acceptedByDay.has(leg.properties.day))) return null;
  }
  return value;
}

export { sameCoordinate, durationRouteEvidenceUnchanged, normalizePreviewGeography };
