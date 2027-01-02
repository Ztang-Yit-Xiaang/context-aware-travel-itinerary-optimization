import { browserCode, declarations } from "./client-source.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const source = browserCode("discovery-state");

test("a road-access result for a changed map point cannot replace the current view", async () => {
  const pin = { intent: "explore_only", longitude: -121.89, latitude: 37.34 };
  const state = {
    route: "/app/map",
    session: { session_id: "session", revision: 1, selected_day: 2, selected_segment_id: "unrelated-leg" },
    mapInteraction: { mode: "edit", exploratoryPin: pin, snapState: "idle", snapPreview: null },
  };
  let resolve, request, renders = 0;
  const result = { schema_version: "map-snap-preview-v1", persisted: false, validation_state: "snap_only" };
  const sourceSection = declarations("edit-labels", "snapOperationIntent") + declarations("map-pins", "requestExploratorySnapPreview");
  const check = new Function("state", "api", "renderMap", "toast",
    `${sourceSection}\nreturn requestExploratorySnapPreview;`)(state, (_url, options) => {
      request = options.body;
      return new Promise(done => { resolve = done; });
    }, () => { renders++; }, () => {});

  const obsolete = check();
  assert.equal(request.selected_route_segment_id, null);
  state.mapInteraction.exploratoryPin = { ...pin, intent: "possible_stop" };
  state.mapInteraction.snapState = "idle";
  resolve(result);
  await obsolete;
  assert.equal(state.mapInteraction.snapPreview, null);
  assert.equal(state.mapInteraction.snapState, "idle");

  state.mapInteraction.exploratoryPin = pin;
  const current = check();
  state.route = "/app/evidence";
  resolve(result);
  await current;
  assert.equal(state.mapInteraction.snapPreview, result);
  assert.equal(renders, 2, "The background road check cannot redraw over Evidence");
});

function harness(action, { stop = "shared", segment = null, proposal = "eligible", waypoint = false, failure = false } = {}) {
  const parent = { plan_id: "parent", content_hash: "parent-hash",
    stops: { features: [{ properties: { stop_id: "shared", name: "Accepted stop", day: 2, plan_id: "parent" } }] },
    validated_legs: { features: [{ properties: { route_leg_id: "shared-leg", plan_id: "parent", day: 2, origin_id: "a", destination_id: "b" } }] } };
  const preview = { state: "eligible", child_plan_id: "child", child_plan_content_hash: "child-hash",
    geography_plan: { plan_id: "child", content_hash: "child-hash" } };
  if (proposal === "ineligible") preview.state = "ineligible";
  if (proposal === "unbound") preview.geography_plan.plan_id = "foreign";
  if (proposal === "empty") { preview.child_plan_id = ""; preview.geography_plan.plan_id = ""; }
  const operation = { type: "keep_stop", target: "shared", parameters: {} };
  const draftWaypoint = { type: "add_custom_waypoint", target: "waypoint" };
  const state = { undoPending: false, session: { session_id: "session", trip_id: "trip", run_id: "run", revision: 1,
    accepted_plan_id: "parent", selected_stop_id: stop,
    selected_segment_id: segment, selected_day: 3, draft: waypoint ? [draftWaypoint, operation] : [operation],
    proposal: proposal === "none" ? null : preview }, workspace: { geography: { plans: [parent] } },
    typedImpact: { request: null, status: "idle", response: null, error: null },
    mapInteraction: { selectionKind: waypoint ? "custom_waypoint" : segment ? "route_leg" : "stop",
      selectedStopPlanId: segment || waypoint ? null : "child", selectedWaypointId: waypoint ? "waypoint" : null,
      selectedRouteLeg: segment ? { route_leg_id: segment, plan_id: "child", day: 3 } : null } };
  const before = structuredClone(state), next = structuredClone(state.session);
  next.revision = 2;
  next.proposal = null;
  next.draft = action === "undoDraft" ? (waypoint ? [draftWaypoint] : []) : [...next.draft, operation];
  next.selected_stop_id = stop === "shared" ? stop : null;
  next.selected_segment_id = segment === "shared-leg" ? segment : null;
  next.selected_day = next.selected_stop_id ? 2 : 3;
  const errors = [], impact = [], failures = [], renders = [], refreshes = [];
  const dependencies = { state, pendingSelection: null, copilot: { update() {} },
    submitDraftMutation: async () => { if (failure) throw new Error("synthetic mutation rejection"); return { session: next }; },
    syncPreviewRuntimeFromSession() {}, resetPoiDiscovery() {}, draftCombinationBlocker: () => null,
    // This fixture isolates selection reconciliation, not impact validation.
    // Model the real asynchronous request ownership so completion is exercised.
    loadDraftImpactPreview: async () => {
      state.typedImpact.request = Object.fromEntries(
        ["session_id", "trip_id", "run_id", "revision", "accepted_plan_id"].map(key => [key, state.session[key]]),
      );
      state.typedImpact.status = "loading";
      state.typedImpact.response = null;
      impact.push(structuredClone(state.mapInteraction));
      await Promise.resolve();
      state.typedImpact.status = "ready";
      state.typedImpact.response = { session_revision: state.session.revision };
      return state.typedImpact.response;
    },
    toast: (message, error = false) => { errors.push(message); if (error) failures.push(message); },
    renderAll: () => renders.push(state.session.revision), refreshMapEditDialog: () => refreshes.push(state.session.revision),
    selectedDraftWaypoint: () => state.session.draft.find(row => row.target === state.mapInteraction.selectedWaypointId),
    validatedRouteFeatures: plan => plan?.validated_legs?.features || [],
    activeGeography: () => state.workspace.geography, activeRenderPlan: () => parent,
    $: () => ({ open: true }) };
  const helper = source.includes("function installDraftMutationSession(")
    ? declarations("discovery-state", "installDraftMutationSession") : "";
  const code = declarations("plan-view", "acceptedPlan", "selectedAcceptedStopFeature", "insertionSlotLabel")
    + declarations("plan-view", "selectedAcceptedRouteFeature")
    + declarations("plan-view", "findRouteLeg")
    + declarations("plan-view", "findSelectedStop") + helper
    + declarations("discovery-state", "resetInterestRegions")
    + declarations("workspace-sync", "draftImpactRequestIsCurrent")
    + declarations("draft-preview", "addDraft")
    + declarations("draft-preview", "undoDraft", "undoDraftOperations");
  const functions = new Function(...Object.keys(dependencies), `${code}\nreturn {addDraft, undoDraft, installDraftMutationSession, selectedAcceptedStopFeature, selectedAcceptedRouteFeature, findSelectedStop};`)(...Object.values(dependencies));
  return { state, before, next, parent, errors, impact, renders, functions, dependencies,
    run: async () => {
      const renderedBefore = renders.length, refreshedBefore = refreshes.length;
      const result = await (action === "addDraft" ? functions.addDraft("keep_stop", {}, "shared") : functions.undoDraft());
      if (!failure) {
        assert.deepEqual(failures, [], "A caught continuation exception must not masquerade as successful withdrawal");
        if (action === "addDraft") assert.equal(result, true);
        assert.equal(renders.length - renderedBefore, 2, "Render both committed and impact-complete states");
        assert.equal(refreshes.length - refreshedBefore, 2, "Refresh both phases of the open editor");
      }
      return result;
    } };
}

test("saving after a failed Explore request lets the newly saved route load its own places", () => {
  const {state, functions, next} = harness("undoDraft");
  state.interestRegions = { enabled: true, status: "failed", error: "obsolete", generation: 3 };
  functions.installDraftMutationSession({...next, accepted_plan_id: "child", proposal: null});
  assert.equal(state.interestRegions.enabled, true);
  assert.equal(state.interestRegions.status, "idle");
  assert.equal(state.interestRegions.error, null);
  assert.equal(state.interestRegions.generation, 4);
});

for (const stop of ["shared", "child-only"]) {
  test(`confirmed waypoint withdrawal and later Undo preserve the corrected ${stop} hint`, async () => {
    const h = harness("undoDraft", { stop });
    const confirmed = { ...structuredClone(h.next), draft: [...h.before.session.draft, { type: "add_route_waypoint", target: "waypoint" }] };
    h.next.revision = confirmed.revision + 1;
    h.next.draft = structuredClone(h.before.session.draft);
    h.state.mapInteraction.snapPreview = { snap_preview_id: "snap", operation_intent: "add_route_waypoint", confirmation_required: false };
    h.state.mapInteraction.exploratoryPin = { longitude: -121, latitude: 36 };
    const dependencies = { ...h.dependencies,
      installDraftMutationSession: h.functions.installDraftMutationSession,
      roadCheckedPreviewCanConfirm: () => true, mapEditCapability: () => ({ enabled: true }),
      api: async () => ({ session: confirmed, operation: { target: "waypoint" } }),
      requestAnimationFrame: callback => callback(),
      $: () => ({ value: "Route waypoint", open: false, focus() {} }) };
    const confirm = new Function(...Object.keys(dependencies), `${declarations("workspace-sync", "draftImpactRequestIsCurrent")}${declarations("map-pins", "confirmMapWaypoint")}\nreturn confirmMapWaypoint;`)(...Object.values(dependencies));
    let prevented = 0;
    const impactBefore = h.impact.length, rendersBefore = h.renders.length;
    await confirm({ preventDefault() { prevented++; } });
    assert.equal(prevented, 1);
    // The draft bar must learn at once whether the new map stop can be previewed.
    assert.equal(h.impact.length - impactBefore, 1, "Confirming a map stop reloads the draft impact");
    assert.equal(h.state.typedImpact.status, "ready");
    assert.equal(h.renders.length - rendersBefore, 2, "Render the confirmed stop, then the fresh impact");
    assert.equal(h.state.session, confirmed);
    assert.equal(h.state.mapInteraction.selectionKind, "custom_waypoint");
    assert.equal(h.state.mapInteraction.selectedWaypointId, "waypoint");
    assert.equal(h.state.mapInteraction.selectedStopPlanId, stop === "shared" ? "parent" : null);
    await h.run();
    assert.equal(h.state.session, h.next);
    assert.equal(h.state.mapInteraction.selectedWaypointId, null);
    assert.equal(h.state.mapInteraction.selectedStopPlanId, stop === "shared" ? "parent" : null);
    assert.equal(h.functions.selectedAcceptedStopFeature(h.state.workspace.geography), stop === "shared" ? h.parent.stops.features[0] : null);
  });
}

for (const action of ["undoDraft", "addDraft"]) {
  test(`${action}: a valid accepted stop regains its accepted-plan editor context`, async () => {
    const h = harness(action);
    await h.run();
    assert.equal(h.state.session, h.next);
    assert.equal(h.state.mapInteraction.selectedStopPlanId, "parent");
    assert.equal(h.impact[0].selectedStopPlanId, "parent", "Correct the hint before the asynchronous impact load");
    assert.equal(h.functions.selectedAcceptedStopFeature(h.state.workspace.geography), h.parent.stops.features[0]);
    assert.deepEqual(h.functions.findSelectedStop(), { id: "shared", name: "Accepted stop", day: 2, plan_id: "parent" });
  });
  test(`${action}: orphan preview stop hints are cleared`, async () => {
    const h = harness(action, { stop: "child-only" }); await h.run();
    assert.equal(h.state.mapInteraction.selectedStopPlanId, null);
    assert.equal(h.state.mapInteraction.selectionKind, null);
    assert.equal(h.functions.selectedAcceptedStopFeature(h.state.workspace.geography), null);
  });
  for (const segment of ["shared-leg", "child-only-leg"]) {
    test(`${action}: ${segment} selection is reconciled to accepted route evidence`, async () => {
      const h = harness(action, { stop: null, segment }); await h.run();
      assert.deepEqual(h.state.mapInteraction.selectedRouteLeg,
        segment === "shared-leg" ? h.parent.validated_legs.features[0].properties : null);
      assert.equal(h.state.mapInteraction.selectionKind, segment === "shared-leg" ? "route_leg" : null);
      assert.equal(h.functions.selectedAcceptedRouteFeature(h.state.workspace.geography),
        segment === "shared-leg" ? h.parent.validated_legs.features[0] : null);
    });
  }
  for (const proposal of ["none", "ineligible", "unbound", "empty"]) {
    test(`${action}: ${proposal} does not globally override explicit inspection`, async () => {
      const h = harness(action, { proposal }); await h.run();
      assert.deepEqual(h.state.mapInteraction, h.before.mapInteraction);
    });
  }
  test(`${action}: a selected remaining draft waypoint is preserved`, async () => {
    const h = harness(action, { waypoint: true }); await h.run();
    assert.deepEqual(h.state.mapInteraction, h.before.mapInteraction);
  });
  test(`${action}: rejected mutation cannot alter the selected plan hint`, async () => {
    const h = harness(action, { failure: true }); await h.run();
    assert.deepEqual(h.state, h.before);
    assert.deepEqual(h.errors, ["synthetic mutation rejection"]);
  });
}


test("the pin editor offers draft confirmation only for a road-checked position", () => {
  const pin = {intent: "possible_stop", longitude: -122.4, latitude: 37.75};
  const state = {mapInteraction: {mode: "edit", selectionKind: "exploratory", exploratoryPin: pin}};
  const render = new Function("state", "escapeHtml", "humanLabel", "insertionSlotLabel", "mapEditCapability",
    declarations("plan-view", "durationInputRows", "roadCheckedPreviewCanConfirm")
    + declarations("edit-labels", "snapOperationIntent")
    + declarations("map-inspector", "mapInspectorHtml") + declarations("map-summary", "overnightOptions") + "\nreturn mapInspectorHtml;")(
      state, String, String, () => "between A and B", () => true);
  assert.doesNotMatch(render(), /Add to draft/);
  const preview = state.mapInteraction.snapPreview = {
    schema_version: "map-snap-preview-v1", persisted: false, validation_state: "route_checked",
    snap_preview_id: "preview", draft_append_allowed: true, snap_distance_m: 7, confirmation_required: true,
    selected_access_point: {road_validated: true, source: "runtime_osrm"},
    affected_route_legs: [{road_validated: true, validation_status: "road_validated", fallback_used: false,
      provider: "runtime_osrm", query_hash: "a".repeat(64)}],
  };
  assert.doesNotMatch(render(), /Add to draft/, "missing snapped coordinates cannot be confirmed");
  preview.snapped_coordinate = {longitude: -122.401, latitude: 37.75};
  const html = render();
  assert.match(html, /Road access checked · 7 m from pin/);
  assert.match(html, /id="waypoint-name"/);
  assert.match(html, /data-visit-minutes="30"/);
  assert.match(html, /id="snap-warning-ack" type="checkbox" required/);
  assert.ok(html.indexOf('id="snap-warning-ack"') < html.indexOf('id="waypoint-name"'),
    "the required road confirmation must appear before the long, scrollable visit fields");
  assert.match(html, /form="confirm-map-waypoint-form">Add to draft/);
  assert.doesNotMatch(html, /name="pin-scope"/, "a road warning cannot be bypassed by replanning");
  preview.selected_access_point.source = "openrouteservice";
  assert.doesNotMatch(render(), /Add to draft/, "a mixed-provider response is invalid");
  const leg = preview.affected_route_legs[0];
  leg.provider = "openrouteservice";
  assert.match(render(), /Add to draft/, "hosted road checks must work as well as local checks");
  leg.fallback_used = true;
  assert.doesNotMatch(render(), /Add to draft/);
  leg.fallback_used = false;
  leg.provider = preview.selected_access_point.source = "unverified";
  assert.doesNotMatch(render(), /Add to draft/);
  leg.provider = preview.selected_access_point.source = "openrouteservice";
  pin.intent = "route_waypoint";
  assert.doesNotMatch(render(), /waypoint-duration-preferred/);
  pin.targetWaypointId = "original";
  assert.match(render(), /Move in draft/);
  assert.doesNotMatch(render(), /id="waypoint-name"/);
  preview.validation_state = "snap_only";
  assert.doesNotMatch(render(), /Move in draft/);
});

test("a saved stop replacement carries the same driving and night comparison through confirmation", () => {
  const parent = {plan_id: "before", content_hash: "original", minutes: 85};
  const child = {plan_id: "after", content_hash: "changed", minutes: 126};
  const diff = {parent_plan_id: "before", child_plan_id: "after", diff_id: "swap", lodging_changes: []};
  const proposal = {parent_plan_id: "before", parent_plan_content_hash: "original", child_plan_id: "after",
    child_plan_content_hash: "changed", diff_id: "swap", geography_plan: child, runtime_execution: {plan_diff: diff}};
  const summarize = new Function("state", "acceptedPlan", "planRouteMinutes", "dayDriving", "durationLabel",
    declarations("map-summary", "mapVisitImpact", "personalDays")
    + declarations("acceptance", "previewRouteSummary") + "\nreturn previewRouteSummary;")(
    {workspace: {}}, () => parent, p => p.minutes, () => new Map([[1, 85], [2, 5]]), n => n + " min");
  assert.equal(summarize(proposal), "41 min more driving than your saved trip. Same overnight stays.");
  // The route totals straddle a rounding boundary. Don't tell the traveler
  // two different displayed totals are identical.
  const compare = (before, after) => {
    parent.minutes = before;
    return summarize({...proposal, geography_plan: {...child, minutes: after}});
  };
  assert.match(compare(1951.65, 1951.4), /^About the same driving time\./);
  assert.match(compare(1951.4, 1951.65), /^About the same driving time\./);
  assert.match(compare(1951.6, 1950.4), /^About 1 min less driving/);
  assert.match(compare(85, 85), /^Same total driving time\./);
  for (const key of ["parent_plan_id", "parent_plan_content_hash", "child_plan_id", "child_plan_content_hash", "diff_id"]) {
    assert.equal(summarize({...proposal, [key]: "stale"}), "");
  }
  assert.equal(summarize({...proposal, geography_plan: {...child, minutes: null}}),
    "Driving time unavailable. Check overnight stays.");
  diff.lodging_changes.push({day: 1});
  assert.match(summarize(proposal), /1 overnight stay changes/);
  assert.match(declarations("save-trip", "submitAcceptance"), /previewRouteSummary\(state.session.proposal\)/);
});

test("map review and confirmation compare drive, omitted stops and nights to the saved trip", () => {
  const impact = new Function("planRouteMinutes", "stopNameForId", "durationLabel", "dayDriving",
    declarations("map-summary", "mapVisitImpact", "personalDays") + "\nreturn mapVisitImpact;")(
    plan => plan.minutes, (id, plan) => plan.names[id], minutes => String(minutes) + " min",
    () => new Map([[1, 60], [2, 200]]));
  const saved = {minutes: 200, names: {bridge: "Bridge"}};
  const proposal = {plan_diff: {deleted_stops: [{stop_id: "bridge"}], lodging_changes: [{day: 2}]},
    runtime_execution: {planning_bundle: {solver: {status: "FEASIBLE"}}}};
  const longer = impact(proposal, {minutes: 260}, saved);
  assert.equal(longer.moreDriving, true);
  assert.match(longer.longest, /Day 2 · 200 min/);
  assert.match(longer.driving, /60 min more driving than your saved trip/);
  assert.match(longer.removed, /Bridge/);
  assert.match(longer.lodging, /1 overnight stay/);
  assert.ok(longer.limited);
  const nested = {runtime_execution: {...proposal.runtime_execution, plan_diff: proposal.plan_diff}};
  assert.deepEqual(impact(nested, {minutes: 260}, saved), longer);
  const trip = {parameters: {locked_nights: [1]}, place_sources: [
    {entity_id: "old", name: "Original inn"}, {entity_id: "new", name: "New inn"},
  ]};
  const review = impact({runtime_execution: {planning_bundle: trip, plan_diff: {
    lodging_changes: [{day: 2, from_lodging_id: "old", to_lodging_id: "new"}],
  }}}, {minutes: 200}, saved);
  assert.deepEqual(review.changedNights, ["Night 2 · Original inn → New inn"]);
  assert.match(review.kept, /night 1/);
  const resized = impact({runtime_execution: {planning_bundle: {...trip,
    days: [{}, {end_anchor_id: "new"}, {end_anchor_id: "airport"}]}, plan_diff: {
    lodging_changes: [{day: 2, from_lodging_id: "old", to_lodging_id: "new"}, {day: 3, to_lodging_id: "old"}],
  }}}, {minutes: 260}, saved);
  assert.deepEqual(resized.changedNights, ["Night 2 added · New inn"]);
  assert.match(resized.lengthHint, /try 2 days/);
  proposal.runtime_execution.planning_bundle.solver.status = "OPTIMAL";
  const shorter = impact(proposal, {minutes: 150}, saved);
  assert.match(shorter.driving, /50 min less/);
  assert.equal(shorter.limited, "");
  assert.equal(impact(proposal, {minutes: null}, saved).driving, "Driving time unavailable.");
});

test("new pins start with the accepted hotel nights and driving limit, then use the current draft", () => {
  const profile = {locked_nights: [2], max_daily_drive_minutes: 360};
  const state = {session: {draft: []}, workspace: {draft_capabilities: {operations: {
    replan_trip: {preview_executable: true, accepted_profile: profile},
  }}}};
  const base = new Function("state", declarations("map-summary", "mapPlanBase") + "\nreturn mapPlanBase;")(state);
  assert.deepEqual(base().locked_nights, [2]);
  assert.equal(base().max_daily_drive_minutes, 360);
  state.session.draft = [{type: "replan_trip", parameters: {locked_nights: [1], max_daily_drive_minutes: 240}}];
  assert.deepEqual(base().locked_nights, [1]);
  assert.equal(base().max_daily_drive_minutes, 240);
  state.session.draft.push({type: "other"});
  assert.equal(base(), null);
});

test("one primary pin action keeps the day unless the traveler chooses the whole trip", () => {
  const pin = {intent: "possible_stop", longitude: -122.4, latitude: 37.75};
  const preview = {operation_intent: "add_custom_waypoint", snap_distance_m: 10, snap_preview_id: "p"};
  const state = {session: {selected_day: 3, draft: []}, mapInteraction: {
    mode: "edit", selectionKind: "exploratory", exploratoryPin: pin, snapPreview: preview
  }};
  const render = new Function("state", "escapeHtml", "humanLabel", "insertionSlotLabel",
    "mapEditCapability", "roadCheckedPreviewCanConfirm", "mapPlanBase", "durationInputRows",
    declarations("map-inspector", "mapInspectorHtml") + declarations("map-summary", "overnightOptions") + "\nreturn mapInspectorHtml;")(
    state, String, String, () => "between A and B", () => true, () => true, () => ({}), () => "");
  const initial = render();
  assert.equal((initial.match(/type="submit"/g) || []).length, 1);
  assert.match(initial, /name="pin-scope" value="day" checked/);
  pin.flexible = true;
  assert.match(render(), /name="pin-scope" value="trip" checked/);
  pin.replaceId = "original";
  assert.doesNotMatch(render(), /name="pin-scope"/);
  pin.replaceId = null;
  state.session.draft = [{type: "replan_trip"}];
  assert.doesNotMatch(render(), /name="pin-scope"/);
  assert.match(render(), /Find a day in your current draft/);
  preview.snap_distance_m = 51;
  assert.doesNotMatch(render(), /data-confirm-pin/);
});

test("a relocated draft shows the retained visit and offers undo before removal", () => {
  const waypoint = {waypoint_id:"custom", duration:{mode:"exact",preferred_minutes:30}, name:"Coffee", role:"meal"};
  const op = {type:"add_custom_waypoint",target:"custom"};
  const state = {session:{draft:[op]}, mapInteraction:{mode:"edit", selectionKind:"custom_waypoint"}};
  const render = new Function("state","selectedDraftWaypoint","mapEditCapability","MAP_DRAFT_OPERATION_TYPES",
    "humanLabel","escapeHtml","acceptedPlan","stopNameForId",
    declarations("map-inspector", "mapInspectorHtml") + declarations("map-summary", "overnightOptions") + "\nreturn mapInspectorHtml;")(
      state, () => waypoint, () => true, new Set(["add_custom_waypoint","relocate_custom_waypoint"]),
      String, String, () => null, () => "A");
  assert.match(render(), /Remove this draft waypoint/);
  state.undoPending = true;
  assert.match(render(), /disabled>Updating draft…/);
  assert.doesNotMatch(render(), /Remove this draft waypoint/);
  state.undoPending = false;
  state.mapInteraction.selectionKind = "moving_waypoint";
  assert.match(render(), /Cancel move/);
  assert.doesNotMatch(render(), /Remove this draft waypoint/);
  state.mapInteraction.selectionKind = "custom_waypoint";
  state.session.draft.push({type:"relocate_custom_waypoint",target:"custom"});
  assert.match(render(), /30 min/);
  assert.match(render(), /Undo move/);
  assert.doesNotMatch(render(), /Remove this draft waypoint/);
});
