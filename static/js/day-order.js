import { state } from "./client-state.js?v=21e3482319634a9b";
import { sameJson } from "./data-integrity.js?v=21e3482319634a9b";
import { ENDPOINT_STOP_ROLES, EVALUATED_STOP_ROLES, exactKeys } from "./draft-rules.js?v=21e3482319634a9b";

function acceptedStopOrderByDay() {
  const plan = state.workspace?.geography?.plans?.find(row => row.plan_id === state.session?.accepted_plan_id);
  if (!plan?.stops?.features) return null;
  const days = new Map();
  for (const row of acceptedScheduleDays()) {
    if (!Number.isInteger(row.day) || row.day <= 0 || row.day > 21 || days.has(row.day)) return null;
    days.set(row.day, []);
  }
  for (const feature of [...plan.stops.features].sort((a, b) => a.properties.sequence_index - b.properties.sequence_index)) {
    const {day, stop_id: id} = feature.properties;
    if (!Number.isInteger(day) || day <= 0 || day > 21 || typeof id !== "string"
        || [...days.values()].some(ids => ids.includes(id))) return null;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(id);
  }
  return new Map([...days].sort(([left], [right]) => left - right));
}

function acceptedScheduleDays() {
  // The registered example's timeline remains available for comparison.
  // The session's accepted plan determines every metric and editable day.
  const count = state.workspace?.trip?.day_count;
  if (Number.isInteger(count) && count >= 1 && count <= 21) {
    return Array.from({length: count}, (_, i) => ({day: i + 1}));
  }
  return state.workspace?.timeline || [];
}

function acceptedStopRoles() {
  const features = state.workspace?.geography?.plans?.find(plan => plan.plan_id === state.session?.accepted_plan_id)?.stops?.features;
  return Array.isArray(features) ? new Map(features.map(feature => [feature.properties.stop_id, feature.properties.itinerary_role])) : null;
}

function endpointRoleEdit(draft) {
  const roles = acceptedStopRoles();
  return draft.some(row => row.type === "set_stop_role"
    && (ENDPOINT_STOP_ROLES.includes(row.parameters?.role) || ENDPOINT_STOP_ROLES.includes(roles?.get(row.target))));
}

function draftEndpointRoles(draft) {
  const roles = acceptedStopRoles();
  if (!roles) return null;
  const seen = new Set();
  for (const row of draft.filter(operation => operation.type === "set_stop_role")) {
    if (!roles.has(row.target) || seen.has(row.target) || !exactKeys(row.parameters, ["role"])
        || ![...EVALUATED_STOP_ROLES, ...ENDPOINT_STOP_ROLES].includes(row.parameters.role)) return null;
    seen.add(row.target);
    roles.set(row.target, row.parameters.role);
  }
  const endpoints = new Map();
  for (const [id, role] of roles) {
    if (!ENDPOINT_STOP_ROLES.includes(role)) continue;
    if (endpoints.has(role)) return null;
    endpoints.set(role, id);
  }
  return endpoints;
}

function draftStopOrderByDay(draft) {
  const days = acceptedStopOrderByDay();
  if (!days) return null;
  const moves = draft.filter(row => ["set_stop_day", "move_day"].includes(row.type));
  const targets = new Set();
  for (const operation of moves) {
    const source = [...days].find(([, ids]) => ids.includes(operation.target));
    if (!source || targets.has(operation.target) || !exactKeys(operation.parameters, ["day"])
        || !days.has(operation.parameters.day) || source[0] === operation.parameters.day) return null;
    targets.add(operation.target);
  }
  for (const [day, ids] of days) days.set(day, ids.filter(id => !targets.has(id)));
  for (const operation of moves) days.get(operation.parameters.day).push(operation.target);
  // Locate pins on the original roads before removing either neighbor.
  // Relocations keep the same insertion slot on the server.
  const pins = draft.filter(row => row.type === "add_custom_waypoint" || row.type === "add_route_waypoint");
  if (pins.length && draft.some(row => row.type === "remove_stop")) {
    const parent = state.workspace.geography.plans.find(row => row.plan_id === state.session.accepted_plan_id);
    const swaps = new Map();
    for (const row of pins) {
      const {day, insertion: slot, waypoint_id: pin} = row.parameters;
      const ids = days.get(day);
      if (!ids || !slot || pin !== row.target) return null;
      if (slot.route_leg_id?.startsWith("swap_visit__")) {
        const id = slot.route_leg_id.slice("swap_visit__".length);
        if (!ids.includes(id) || swaps.has(id)) return null;
        swaps.set(id, pin);
        continue;
      }
      if (!parent.validated_legs.features.some(({properties: leg}) => leg.day === day
          && leg.route_leg_id === slot.route_leg_id && leg.origin_id === slot.predecessor_id
          && leg.destination_id === slot.successor_id)) return null;
      const at = ids.indexOf(slot.successor_id);
      ids.splice(at < 0 ? ids.length : at, 0, pin);
    }
    for (const [day, ids] of days) days.set(day, ids.map(id => swaps.get(id) || id));
  }
  for (const operation of draft) {
    if (operation.type === "replace_nearby" || operation.type === "remove_stop") {
      const order = [...days.values()].find(ids => ids.includes(operation.target));
      if (!order) return null;
      const replacement = operation.type === "replace_nearby" ? [operation.parameters.candidate_id] : [];
      order.splice(order.indexOf(operation.target), 1, ...replacement);
    } else if (operation.type === "add_candidate") {
      const order = days.get(operation.parameters.day);
      if (!order || [...days.values()].some(ids => ids.includes(operation.target))) return null;
      order.push(operation.target);
    }
  }
  const endpoints = draftEndpointRoles(draft);
  if (!endpoints) return null;
  const endpointDays = {origin: [...days.keys()][0], destination: [...days.keys()].at(-1)};
  for (const [role, id] of endpoints) {
    const source = [...days.values()].find(ids => ids.includes(id));
    if (!source || moves.some(row => row.target === id && row.parameters.day !== endpointDays[role])) return null;
    source.splice(source.indexOf(id), 1);
    if (role === "origin") days.get(endpointDays[role]).unshift(id);
    else days.get(endpointDays[role]).push(id);
  }
  for (const operation of draft.filter(row => row.type === "set_stop_order")) {
    const order = days.get(operation.parameters.day);
    const index = order?.indexOf(operation.target) ?? -1;
    if (index < 0 || !Number.isInteger(operation.parameters.sequence_index)
        || operation.parameters.sequence_index < 0 || operation.parameters.sequence_index >= order.length) return null;
    order.splice(index, 1);
    order.splice(operation.parameters.sequence_index, 0, operation.target);
  }
  for (const [role, id] of endpoints) {
    const order = days.get(endpointDays[role]);
    if ((role === "origin" ? order[0] : order.at(-1)) !== id) return null;
  }
  return days;
}

function normalizeDayMoves(diff, days) {
  const parent = acceptedStopOrderByDay();
  if (!parent || !Array.isArray(diff?.day_moves)) return null;
  const before = new Map([...parent].flatMap(([day, ids]) => ids.map(id => [id, day])));
  const expected = [...days].flatMap(([day, ids]) => ids.filter(id => before.has(id) && before.get(id) !== day)
    .map(id => ({stop_id: id, from_day: before.get(id), to_day: day})));
  if (diff.day_moves.some(row => !exactKeys(row, ["stop_id", "from_day", "to_day", "owner_strength", "cost"]))
      || !sameJson(diff.day_moves.map(({stop_id, from_day, to_day}) => ({stop_id, from_day, to_day}))
        .sort((a, b) => a.stop_id.localeCompare(b.stop_id)), expected.sort((a, b) => a.stop_id.localeCompare(b.stop_id)))) return null;
  return diff;
}

export {
  acceptedStopOrderByDay, acceptedScheduleDays, acceptedStopRoles, endpointRoleEdit, draftEndpointRoles,
  draftStopOrderByDay, normalizeDayMoves,
};
