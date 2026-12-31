import { clientSourcesAt } from "./client-source.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { recordedJson } from "./recorded-runtime-fixture.mjs";
import { invalidateMapReadiness } from "../../src/itinerary_system/product_app/static/js/map-controller-v2.js";
import { loadTripHealth } from "../../src/itinerary_system/product_app/static/js/deployment-client.js";
import { checkedDayBudget } from "../../src/itinerary_system/product_app/static/js/trip-forecast.js";
import { restoreInterestPreferences } from "../../src/itinerary_system/product_app/static/js/workspace-storage.js";

const { browserCode, declarations, previewValidators } = clientSourcesAt(process.argv[2]);
const mapSource = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/map-controller-v2.js", import.meta.url), "utf8");

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `${startMarker} must be extractable`);
  return source.slice(start, end);
}

function loadFunction(source, name, dependencies) {
  return new Function(...Object.keys(dependencies), `${source}\nreturn ${name};`)(...Object.values(dependencies));
}

test("a hotel keeps its sourced label through preview and save, never borrowing another plan's label", () => {
  const id = "portola_hotel_monterey";
  const name = "Portola Hotel & Spa at Monterey Bay";
  const state = {
    workspace: {trip_place_labels: {[id]: name}, accepted_plan_pointer: {accepted_plan_id: "saved", accepted_plan_content_hash: "first"}},
    session: {proposal: {state: "eligible", child_plan_id: "preview", child_plan_content_hash: "second",
      runtime_execution: {planning_bundle: {place_sources: [{entity_id: id, name: "Preview hotel"}]}}}},
  };
  const label = loadFunction(declarations("plan-view", "readableRouteAnchor", "tripProfileForPlan"),
    "readableRouteAnchor", {state});
  assert.equal(label(id, {plan_id: "preview", content_hash: "second"}), "Preview hotel");
  assert.equal(label(id, {plan_id: "saved", content_hash: "first"}), name);
  assert.equal(label(id, {plan_id: "preview", content_hash: "stale"}), "Portola Hotel Monterey");
  assert.equal(label(id, {plan_id: "saved", content_hash: "stale"}), "Portola Hotel Monterey");
});

test("Compare keeps sourced stay names only for a verified option of the current trip", () => {
  const id = "portola_hotel_monterey";
  const full = "Portola Hotel & Spa at Monterey Bay";
  const parent = {accepted_plan_id: "saved", accepted_plan_content_hash: "first"};
  const proof = {parent_plan_id: "saved", parent_plan_content_hash: "first"};
  const state = {
    session: {accepted_plan_id: "saved"},
    workspace: {accepted_plan_pointer: parent, trip_place_labels: {[id]: full}},
  };
  const option = {plan_id: "choice", content_hash: "second", role: "alternative"};
  let assessment = proof;
  const label = loadFunction(declarations("plan-view", "readableRouteAnchor"), "readableRouteAnchor", {
    state,
    planPresentationEvidence: plan => ({
      assessment: plan.plan_id === option.plan_id && plan.content_hash === option.content_hash ? assessment : null,
    }),
  });
  for (const role of ["alternative", "registered_repair"]) {
    assert.equal(label(id, {...option, role}), full);
  }
  const fallback = "Portola Hotel Monterey";
  assert.equal(label(id, {...option, content_hash: "other"}), fallback);
  assert.equal(label(id, {...option, role: "original"}), fallback);
  for (const invalid of [null, {...proof, parent_plan_id: "other"}, {...proof, parent_plan_content_hash: "stale"}]) {
    assessment = invalid;
    assert.equal(label(id, option), fallback);
  }
  assessment = proof;
  state.session.accepted_plan_id = "other";
  assert.equal(label(id, option), fallback);
});

test("only a direct edit of this trip keeps its title, date and sourced hotel names", () => {
  const id = "portola_hotel_monterey", name = "Portola Hotel & Spa at Monterey Bay";
  const profile = {end_city:"Los Angeles", departure_date:"2027-02-01"};
  const workspace = {trip_place_labels:{[id]:name},
    accepted_plan_pointer:{accepted_plan_id:"saved", accepted_plan_content_hash:"first"},
    draft_capabilities:{operations:{replan_trip:{accepted_profile:profile}}}};
  const proposal = {state:"eligible", parent_plan_id:"saved", parent_plan_content_hash:"first",
    child_plan_id:"preview", child_plan_content_hash:"second"};
  const state = {workspace, session:{proposal, accepted_plan_id:"saved", draft:[{type:"set_stop_duration"}]}};
  const plan = {plan_id:"preview", content_hash:"second"};
  const section = declarations("plan-view", "readableRouteAnchor", "tripProfileForPlan");
  const label = loadFunction(section, "readableRouteAnchor", {state});
  assert.equal(label(id, plan), name);
  const tripProfile = loadFunction(section, "tripProfileForPlan", {state});
  assert.equal(tripProfile(plan), profile);
  for (const change of [{parent_plan_content_hash:"other"}, {parent_plan_id:"other"}, {state:"ineligible"},
    {child_plan_content_hash:"other"}, {child_plan_id:"other"}]) {
    state.session.proposal = {...proposal, ...change};
    assert.equal(label(id, plan), "Portola Hotel Monterey");
    assert.equal(tripProfile(plan), null);
  }
  const parameters = {end_city:"San Francisco"};
  state.session.proposal = {...proposal, runtime_execution:{planning_bundle:{parameters}}};
  assert.equal(label(id, plan), "Portola Hotel Monterey");
  assert.equal(tripProfile(plan), parameters);
});

test("mobile preview summary uses the current evaluated diff and never a stale or ineligible child", () => {
  const summarize = loadFunction(declarations("map-inspector", "mapPreviewSummaryHtml"), "mapPreviewSummaryHtml", {
    diffChangedDays: () => [5],
    checkedDayBudget,
    escapeHtml: value => String(value).replaceAll("<", "&lt;"),
    stopNameForId: (id, plan) => plan.names[id],
  });
  const parent = { plan_id: "parent", names: { old: "Old <stop>" } };
  const child = { plan_id: "child", content_hash: "child-hash", names: { next: "New stop" } };
  const proposal = { state: "eligible", child_plan_id: "child", child_plan_content_hash: "child-hash", plan_diff: {
    parent_plan_id: "parent", child_plan_id: "child",
    deleted_stops: [{ stop_id: "old", day: 5 }], added_stops: [{ stop_id: "next", day: 5 }],
  } };
  const summary = summarize(proposal, child, parent);
  assert.match(summary, /Evaluated preview · not accepted/);
  assert.match(summary, /Day 5/);
  assert.match(summary, /Old &lt;stop> → New stop/);
  assert.match(summary, /data-plan-id="child" data-plan-content-hash="child-hash"/);
  const duration = {day:5, stop_id:"next", from_minutes:60, to_minutes:90};
  const assessment = {plan_id:"child", plan_content_hash:"child-hash", certificate:{eligible:true},
    day_budget:{base:{day_time_limit:420}, checked_days:[{day:4, active:400}, {day:5, active:413}]}};
  const timed = {...proposal, plan_diff:{...proposal.plan_diff, duration_changes:[duration]},
    repair:{plan_assessment:assessment}};
  assert.match(summarize(timed, child, parent), /Visit 60 → 90 min · 7 min left/);
  assessment.plan_content_hash = "stale";
  assert.doesNotMatch(summarize(timed, child, parent), /min left/);
  duration.from_minutes = null;
  assert.match(summarize(timed, child, parent), /Visit duration changed/);
  for (const invalid of [
    { ...proposal, state: "ineligible" },
    { ...proposal, child_plan_id: "stale" },
    { ...proposal, child_plan_content_hash: "stale" },
    { ...proposal, plan_diff: { ...proposal.plan_diff, parent_plan_id: "stale" } },
  ]) assert.equal(summarize(invalid, child, parent), "");
});

test("historical edit-disabled accepted-plan capabilities cannot enable a mutation", () => {
  const accepted = recordedJson("results/e2e/runtime_optimizer_repair_deterministic_20260905_v2/accepted_reload/accept_response.json");
  const capabilities = accepted.workspace.typed_edit_capabilities;
  const contractSource = previewValidators();
  const normalize = loadFunction(contractSource, "normalizeTypedEditCapabilities", { state: {} });
  assert.equal(normalize(capabilities), capabilities);
  for (const [name, capability] of Object.entries(capabilities.operations)) {
    assert.equal(capability.blocking_code, "accepted_plan_requires_new_repair_baseline");
    for (const flag of ["enabled", "preview_executable", "evaluated_repair"]) {
      assert.equal(capability[flag], false, `${name}.${flag} remains disabled`);
      const forged = structuredClone(capabilities);
      forged.operations[name][flag] = true;
      assert.equal(normalize(forged), null, `reject contradictory ${name}.${flag}`);
    }
  }
});

test("an accepted real child remains displayable without permitting unknown plan roles", () => {
  const directory = process.env.RUNTIME_PREVIEW_EVIDENCE_DIR;
  const capturedPayload = (name) => {
    const capture = directory
      ? JSON.parse(readFileSync(`${directory}/${name}`, "utf8"))
      : recordedJson(`results/e2e/combined_paid_website_20261007_v1/live_copilot_chat/${name}`);
    return JSON.parse(capture.response_body_utf8);
  };
  const preview = capturedPayload("product_preview_http_io.json").proposal.geography_plan;
  const geography = capturedPayload("product_reload_http_io.json").workspace.geography;
  const accepted = structuredClone(preview);
  accepted.role = "accepted";
  accepted.label = "Accepted plan";
  for (const name of ["stops", "route_path", "validated_legs", "gaps"]) {
    for (const feature of accepted[name].features) feature.properties.role = "accepted";
  }
  const source = sourceSection(mapSource, "const EXPECTED_GEOGRAPHY_SCHEMA", "function localAssetUrl");
  const { validatePlan, selectVisiblePlans } = loadFunction(
    `${source}\nconst validators = { validatePlan, selectVisiblePlans };`, "validators", {},
  );
  assert.equal(validatePlan(accepted), accepted);
  const selected = selectVisiblePlans({
    ...geography,
    plans: [...geography.plans.filter((plan) => plan.plan_id !== accepted.plan_id), accepted],
  }, accepted.plan_id);
  assert.equal(selected.active, accepted);
  assert.equal(selected.original.role, "original");
  assert.notEqual(selected.original.plan_id, accepted.plan_id);
  assert.throws(() => validatePlan({ ...accepted, role: "unknown_accepted_role" }), /geography_plan_invalid/);
});

test("a stale geometry digest cannot publish over a newer map render", async () => {
  const pending = new Map();
  const fallbacks = [];
  const controllerSource = sourceSection(mapSource, "export function createGeographicMapController(", "/** Link two pane-owned controllers").replace("export function", "function");
  const empty = () => ({ type: "FeatureCollection", features: [] });
  const container = { dataset: {}, isConnected: true };
  const create = loadFunction(controllerSource, "createGeographicMapController", {
    invalidateMapReadiness,
    selectVisiblePlans: (_geography, planId) => ({ original: { plan_id: "parent" }, plans: [{ plan_id: planId }] }),
    collectFeatureCollection: empty,
    deriveRouteAnchors: empty,
    resolveGapMarkers: () => ({ descriptions: [] }),
    exploratoryPinFeature: () => null,
    draftRouteFeatureCollection: empty,
    poiCandidateFeatureCollections: empty,
    validateDraftWaypoint: () => {},
    textFallbackFor: (plans) => ({ planId: plans[0].plan_id }),
    diagnosticsFor: (_plans, _gaps, planId) => new Promise((resolve) => pending.set(planId, resolve)),
    loadMapRuntime: async () => { container.isConnected = false; return {}; },
  });
  // Unmount after digest publication to avoid a visual runtime; the real
  // generation guard and asynchronous publication order are exercised.
  const controller = create({ container, mapConfig: {}, onTextFallback: (value) => fallbacks.push(value.planId) });
  const older = controller.render({ geography: {}, activePlanId: "older" });
  const newer = controller.render({ geography: {}, activePlanId: "newer" });
  assert.deepEqual([...pending.keys()], ["older", "newer"]);
  pending.get("newer")({ activePlanId: "newer", activeGeometryHash: "newer-hash" });
  await newer;
  // Keep connectivity from masking the generation guard being tested.
  container.isConnected = true;
  pending.get("older")({ activePlanId: "older", activeGeometryHash: "older-hash" });
  await older;
  assert.equal(controller.diagnostics().activePlanId, "newer");
  assert.deepEqual(fallbacks, ["newer"], "old render must not publish textual state either");
});

function lifecycleHarness(parent = false) {
  const plan = { plan_id: parent ? "parent" : "child", content_hash: parent ? "parent-hash" : "child-hash", stops: { features: [{ properties: { stop_id: "pfeiffer" } }] } };
  const state = {
    session: { proposal: parent ? null : { state: "eligible", acceptance_eligible: true, child_plan_id: "child" } },
    previewRuntime: { status: parent ? "PARENT_RENDERED" : "PREVIEW_DATA_READY", epoch: 1, requestId: "request" },
    acknowledgedPreviewPlanId: null,
  };
  const textRoute = { open: false };
  const recovery = { hidden: true };
  const stage = { dataset: {}, querySelector(selector) {
    return selector === "#preview-map-recovery" ? recovery : textRoute;
  } };
  const element = { dataset: {}, classList: { add() {}, remove() {} }, closest: () => stage };
  const acceptControl = { disabled: true };
  const inlineAccept = { disabled: true, title: "" };
  const previewClaim = { textContent: "" };
  const panelClaim = { textContent: "" };
  const observed = { notifications: [], contexts: 0, toasts: [] };
  const source = declarations("map-panel", "updateGeographicMapStatus")
    + browserCode("acceptance")
    + declarations("plan-view", "copilotPreviewState");
  const frames = [];
  const functions = loadFunction(source + "\nconst exports = { updateGeographicMapStatus, previewCanBeAccepted, holdPreviewLayout, copilotPreviewState, setSelectionPending(value) { state.pendingSelection = value; updateAcceptanceControl(); } };", "exports", {
    state,
    requestAnimationFrame: callback => frames.push(callback),
    $: selector => selector === "#accept-repair" ? acceptControl : selector === "#inline-accept" ? inlineAccept
      : selector === "[data-preview-claim]" ? previewClaim : selector === "[data-panel-preview-claim]" ? panelClaim : element,
    activeRenderPlan: () => plan,
    activeProposalPlan: () => state.session.proposal?.state === "eligible" ? plan : null,
    copilot: { previewStateChanged() { observed.notifications.push(functions.copilotPreviewState()); } },
    toast(message) { observed.toasts.push(message); },
    renderContextPanel() { observed.contexts += 1; },
  });
  const ready = () => functions.updateGeographicMapStatus({ state: "ready", activePlanId: plan.plan_id, activePlanContentHash: plan.content_hash, activeGeometryHash: "a".repeat(64), activeMarkerIds: ["pfeiffer"], visiblePlanCount: 2, gapCount: 0 });
  return { ...functions, state, stage, ready, element, observed, acceptControl, inlineAccept, previewClaim, panelClaim, textRoute, recovery, frame: () => frames.shift()() };
}

test("a child without a map acknowledgement can be reviewed and retried", () => {
  const h = lifecycleHarness();
  h.updateGeographicMapStatus({ state: "failed", code: "map_acknowledgement_timeout" });
  assert.equal(h.stage.dataset.previewState, "MAP_RENDER_FAILED");
  assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
  assert.equal(h.textRoute.open, true);
  assert.equal(h.recovery.hidden, false);
  assert.equal(h.acceptControl.disabled, true);
  assert.equal(h.inlineAccept.disabled, true);
  assert.match(h.previewClaim.textContent, /map could not show it/);
  assert.match(h.panelClaim.textContent, /map could not show it/, "the Trip changes panel must not claim the map shows it");
  h.updateGeographicMapStatus({ state: "loading", code: "map_render_revalidation_pending" });
  assert.equal(h.textRoute.open, true);
  assert.equal(h.acceptControl.disabled, true);
  assert.match(h.previewClaim.textContent, /Drawing it on the map/);
  h.ready();
  assert.equal(h.stage.dataset.previewState, "PREVIEW_RENDERED");
  assert.equal(h.recovery.hidden, true);
  assert.equal(h.acceptControl.disabled, false);
  assert.equal(h.inlineAccept.disabled, false, "the draft-bar Accept follows the panel Accept");
  assert.match(h.previewClaim.textContent, /shown on the map\. Save to update your trip\./);
  assert.match(h.panelClaim.textContent, /shown on the map\. Save to update your trip\./);
});

test("the mobile save button names the pending decision and cannot be clicked twice", () => {
  const h = lifecycleHarness();
  h.ready();
  h.state.decisionProgress = "Saving trip…";
  h.setSelectionPending(null);
  assert.equal(h.inlineAccept.disabled, true);
  assert.equal(h.inlineAccept.textContent, "Saving trip…");
  h.state.decisionProgress = "";
  h.setSelectionPending(null);
  assert.equal(h.inlineAccept.disabled, false);
  assert.equal(h.inlineAccept.textContent, "Review & save…");
});

test("an earlier map cannot advance a solver request that is still in flight", () => {
  const h = lifecycleHarness();
  h.state.previewRuntime.status = "PREVIEW_RUNNING";
  h.ready();
  assert.equal(h.stage.dataset.previewState, "PREVIEW_RUNNING");
  assert.equal(h.state.acknowledgedPreviewPlanId, null);
  assert.equal(h.acceptControl.disabled, true);
});

test("map-status notifications: update readiness without replacing decision controls", () => {
  const h = lifecycleHarness(true);
  h.ready();
  for (const code of ["map_camera_revalidation_pending", "map_resize_revalidation_pending"]) {
    const contexts = h.observed.contexts;
    h.updateGeographicMapStatus({ state: "loading", code });
    h.updateGeographicMapStatus({ state: "loading", code });
    assert.equal(h.observed.contexts, contexts);
    assert.equal(h.acceptControl.disabled, true);
    assert.equal(h.element.dataset.mapStatusCode, code);
    assert.equal(h.element.hidden, false);
    assert.match(h.element.textContent, /Loading/);
    assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
    assert.equal(h.stage.dataset.renderedGeometryHash, undefined);
    assert.equal(h.stage.dataset.renderedMarkerIds, undefined);
    h.ready();
    h.ready();
    assert.equal(h.observed.contexts, contexts);
    assert.equal(h.element.hidden, true);
    assert.equal(h.stage.dataset.renderedMapPlanId, "parent");
    assert.equal(h.stage.dataset.renderedGeometryHash, "a".repeat(64));
    assert.deepEqual(JSON.parse(h.stage.dataset.renderedMarkerIds), ["pfeiffer"]);
    assert.equal(h.stage.dataset.previewState, "PARENT_RENDERED");
    assert.equal(h.observed.notifications.length, 0, "An unchanged parent has no card transition to announce");
    assert.equal(h.state.acknowledgedPreviewPlanId, null);
    assert.equal(h.previewCanBeAccepted(), false);
  }
  assert.equal(h.observed.toasts.length, 0);
  const child = lifecycleHarness();
  const originalControl = child.acceptControl;
  child.ready();
  assert.equal(originalControl.disabled, false);
  child.updateGeographicMapStatus({ state: "loading", code: "map_camera_revalidation_pending" });
  assert.equal(originalControl.disabled, true);
  child.ready();
  assert.equal(originalControl.disabled, false);
  assert.equal(child.acceptControl, originalControl);
  assert.equal(child.observed.contexts, 0);
  child.setSelectionPending(Promise.resolve(true));
  assert.equal(originalControl.disabled, true, "A map ACK cannot enable acceptance before selection and impact reads settle");
  child.setSelectionPending(null);
  assert.equal(originalControl.disabled, false);
});

test("map-status notifications: identity failure and parent recovery each notify once", () => {
  const h = lifecycleHarness(true);
  h.ready();
  const invalid = { state: "ready", activePlanId: "older", activePlanContentHash: "older-hash",
    activeGeometryHash: "b".repeat(64), activeMarkerIds: ["pfeiffer"] };
  h.updateGeographicMapStatus(invalid);
  h.updateGeographicMapStatus(invalid);
  assert.equal(h.observed.notifications.length, 1);
  assert.equal(h.observed.notifications[0].status, "MAP_IDENTITY_FAILED");
  assert.match(h.observed.notifications[0].message, /map.*identity/i);
  assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
  assert.equal(h.previewCanBeAccepted(), false);
  h.ready();
  h.ready();
  assert.deepEqual(h.observed.notifications.map(preview => preview.status), ["MAP_IDENTITY_FAILED", "PARENT_RENDERED"]);
  assert.equal(h.observed.notifications[1].planId, null);
  assert.equal(h.observed.notifications[1].message, null);
  assert.equal(h.stage.dataset.renderedMapPlanId, "parent");
  assert.equal(h.element.hidden, true);
  assert.equal(h.previewCanBeAccepted(), false, "A recovered parent is not an eligible child preview");
  assert.equal(h.observed.contexts, 0);
  assert.equal(h.acceptControl.disabled, true);
  assert.equal(h.observed.toasts.length, 0);
});

test("map-status notifications: matched acknowledgement still announces a newly rendered child", () => {
  const h = lifecycleHarness();
  h.state.acknowledgedPreviewPlanId = "child";
  assert.equal(h.state.previewRuntime.status, "PREVIEW_DATA_READY");
  assert.equal(h.previewCanBeAccepted(), false);
  h.ready();
  assert.equal(h.observed.notifications.length, 1);
  const preview = h.observed.notifications[0];
  assert.equal(preview.status, "PREVIEW_RENDERED");
  assert.equal(preview.planId, "child");
  assert.equal(preview.mapPlanId, "child", "Notification observes the finalized acknowledgement");
  assert.equal(h.previewCanBeAccepted(), true);
  h.ready();
  assert.equal(h.observed.notifications.length, 1, "An identical ready callback does not rebuild the card");
  assert.equal(h.observed.toasts.length, 0, "The existing matched acknowledgement does not trigger the new-ack toast branch");
  assert.equal(h.observed.contexts, 0);
  assert.equal(h.acceptControl.disabled, false);
  assert.equal(h.stage.dataset.renderedMapPlanId, "child");
});

test("an early map acknowledgement does not enable a moving Save target", () => {
  const h = lifecycleHarness();
  const release = h.holdPreviewLayout();
  h.ready();
  assert.equal(h.previewCanBeAccepted(), false);
  assert.equal(h.inlineAccept.disabled, true);
  assert.equal(h.acceptControl.disabled, true);
  assert.doesNotMatch(h.previewClaim.textContent, /Save to update/);
  release();
  h.frame();
  assert.equal(h.previewCanBeAccepted(), false, "Let the resize callback run first");
  h.updateGeographicMapStatus({ state: "loading", code: "map_resize_revalidation_pending" });
  h.frame();
  assert.equal(h.previewCanBeAccepted(), false, "Closing the dock is not an acknowledgement");
  h.ready();
  assert.equal(h.previewCanBeAccepted(), true);
  assert.equal(h.inlineAccept.disabled, false);
});

test("the end of an older layout change cannot release a newer preview", () => {
  const h = lifecycleHarness();
  const first = h.holdPreviewLayout();
  first();
  h.state.previewRuntime = {...h.state.previewRuntime, epoch: 2};
  const second = h.holdPreviewLayout();
  h.ready();
  h.frame();
  h.frame();
  assert.equal(h.previewCanBeAccepted(), false);
  second();
  h.frame();
  h.frame();
  assert.equal(h.previewCanBeAccepted(), true, "A matching map that did not resize keeps its real acknowledgement");
});

test("map-status notifications: child loading failure and recovery notify only on transitions", () => {
  const h = lifecycleHarness();
  h.ready();
  assert.equal(h.previewCanBeAccepted(), true);
  for (const [state, code, expected] of [
    ["loading", "map_resize_revalidation_pending", "PREVIEW_DATA_READY"],
    ["failed", "map_tile_coverage_incomplete", "MAP_RENDER_FAILED"],
  ]) {
    const notifications = h.observed.notifications.length, contexts = h.observed.contexts;
    h.updateGeographicMapStatus({ state, code });
    assert.equal(h.observed.notifications.length, notifications + 1);
    assert.equal(h.observed.notifications.at(-1).status, expected);
    assert.equal(h.observed.notifications.at(-1).mapPlanId, null);
    assert.equal(h.previewCanBeAccepted(), false);
    assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
    assert.equal(h.stage.dataset.renderedGeometryHash, undefined);
    assert.equal(h.stage.dataset.renderedMarkerIds, undefined);
    h.updateGeographicMapStatus({ state, code });
    assert.equal(h.observed.notifications.length, notifications + 1, "Duplicate status keeps decision controls without another Copilot rebuild");
    assert.equal(h.observed.contexts, contexts);
    assert.equal(h.acceptControl.disabled, true);
    assert.equal(h.element.dataset.mapStatusCode, code);
  }
  assert.match(h.observed.notifications.at(-1).message, /map.*(?:rendered|verified)/i);
  h.ready();
  h.ready();
  assert.deepEqual(h.observed.notifications.map(preview => preview.status), [
    "PREVIEW_RENDERED", "PREVIEW_DATA_READY", "MAP_RENDER_FAILED", "PREVIEW_RENDERED",
  ]);
  assert.equal(h.observed.notifications.at(-1).mapPlanId, "child");
  assert.equal(h.previewCanBeAccepted(), true);
  assert.equal(h.stage.dataset.renderedMapPlanId, "child");
  assert.equal(h.stage.dataset.renderedGeometryHash, "a".repeat(64));
  assert.equal(h.observed.contexts, 0);
  assert.equal(h.acceptControl.disabled, false);
  assert.equal(h.observed.toasts.length, 2, "Only the initial acknowledgement and recovery announce preview readiness");
});

test("map loading and failure revoke ready state and acceptance until a new acknowledgement", () => {
  const h = lifecycleHarness();
  const evaluationMessage = "The typed draft produced an immutable in-memory child that passed independent evaluation.";
  h.state.session.proposal.message = evaluationMessage;
  assert.equal(h.previewCanBeAccepted(), false);
  h.ready();
  assert.equal(h.previewCanBeAccepted(), true);
  h.updateGeographicMapStatus({ state: "loading", code: "map_resize_revalidation_pending" });
  assert.equal(h.state.previewRuntime.status, "PREVIEW_DATA_READY");
  assert.equal(h.state.acknowledgedPreviewPlanId, null);
  assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
  assert.equal(h.previewCanBeAccepted(), false);
  h.ready();
  assert.equal(h.previewCanBeAccepted(), true);
  h.updateGeographicMapStatus({ state: "failed", code: "map_tile_coverage_incomplete" });
  assert.equal(h.state.previewRuntime.status, "MAP_RENDER_FAILED");
  assert.equal(h.state.acknowledgedPreviewPlanId, null);
  assert.equal(h.previewCanBeAccepted(), false);
  assert.match(h.copilotPreviewState().message, /map.*(?:rendered|verified)/i);
  assert.match(h.copilotPreviewState().message, /disabled.*retry/i);
  assert.notEqual(h.copilotPreviewState().message, evaluationMessage,
    "A map failure must not reuse the evaluator's success message as its failure reason");
  h.ready();
  assert.equal(h.previewCanBeAccepted(), true);
  assert.equal(h.copilotPreviewState().message, evaluationMessage,
    "A fresh exact acknowledgement clears the map failure explanation");
  h.updateGeographicMapStatus({ state: "ready", activePlanId: "older", activePlanContentHash: "older-hash", activeGeometryHash: "b".repeat(64), activeMarkerIds: ["bixby"] });
  assert.equal(h.state.previewRuntime.status, "MAP_IDENTITY_FAILED");
  assert.equal(h.state.acknowledgedPreviewPlanId, null);
  assert.equal(h.previewCanBeAccepted(), false);
  assert.match(h.copilotPreviewState().message, /map.*identity/i);
  assert.match(h.copilotPreviewState().message, /disabled.*retry/i);
});

test("acceptance requires a rendered matching eligible child, including handler entry", async () => {
  const h = lifecycleHarness();
  for (const status of ["PREVIEW_DATA_READY", "PREVIEW_RUNNING", "PREVIEW_INELIGIBLE", "MAP_RENDER_FAILED", "MAP_IDENTITY_FAILED"]) {
    h.state.previewRuntime.status = status;
    h.state.acknowledgedPreviewPlanId = "child";
    assert.equal(h.previewCanBeAccepted(), false, status);
  }
  h.state.previewRuntime.status = "PREVIEW_RENDERED";
  h.state.acknowledgedPreviewPlanId = "older";
  assert.equal(h.previewCanBeAccepted(), false);
  let requests = 0;
  let confirmations = 0;
  const submit = loadFunction(declarations("save-trip", "submitAcceptance"), "submitAcceptance", {
    state: h.state,
    pendingSelection: null,
    previewCanBeAccepted: h.previewCanBeAccepted,
    toast() {},
    window: { confirm: () => { confirmations += 1; return true; } },
    api: async () => { requests += 1; throw new Error("unexpected acceptance request"); },
  });
  await submit("accept_repair");
  assert.equal(requests, 0);
  assert.equal(confirmations, 0);
  h.state.acknowledgedPreviewPlanId = "child";
  assert.equal(h.previewCanBeAccepted(), true);
  h.state.session.proposal.acceptance_eligible = false;
  assert.equal(h.previewCanBeAccepted(), false);
});

function acceptanceHarness(extra = {}) {
  const state = {
    mapInteraction: {selectionKind:"stop", selectedStopPlanId:"parent"},
    session: { session_id: "session", revision: 4, accepted_plan_id: "parent", proposal: {
      state: "eligible", acceptance_eligible: true, child_plan_id: "child", child_plan_content_hash: "child-hash",
    } },
    previewRuntime: { status: "PREVIEW_RENDERED" }, acknowledgedPreviewPlanId: "child",
  };
  const dialog = new EventTarget();
  Object.assign(dialog, { open: false, dataset: {}, returnValue: "", shows: 0 });
  dialog.showModal = () => { dialog.open = true; dialog.shows += 1; };
  dialog.close = (value) => {
    if (value !== undefined) dialog.returnValue = value;
    dialog.open = false;
    dialog.dispatchEvent(new Event("close"));
  };
  const message = { textContent: "" };
  const confirm = { textContent: "" };
  const progress = { textContent: "" };
  const requests = [];
  const toasts = [];
  let deliver;
  const submit = loadFunction(
    declarations("plan-view", "acceptedPlan")
    + declarations("discovery-state", "installDraftMutationSession")
    + declarations("save-trip", "submitAcceptance"), "submitAcceptance", {
    state, pendingSelection: null,
    $: selector => ({ "#acceptance-dialog": dialog, "#acceptance-message": message, "#acceptance-confirm": confirm, "#decision-status": progress })[selector],
    updateAcceptanceControl() {},
    previewCanBeAccepted: () => state.previewRuntime.status === "PREVIEW_RENDERED"
      && state.session.proposal?.acceptance_eligible === true
      && state.acknowledgedPreviewPlanId === state.session.proposal.child_plan_id,
    window: { confirm() { throw new Error("native_confirmation_unavailable"); } },
    toast: (...args) => toasts.push(args), crypto: { randomUUID: () => "test-request" },
    api: (url, request) => {
      requests.push({ url, request });
      return new Promise((resolve, reject) => { deliver = { resolve, reject }; });
    },
    normalizeAcceptanceAction: payload => payload,
    syncPreviewRuntimeFromSession() {}, renderAll() {},
    ...extra,
  });
  const start = (type = "accept_repair", options) => {
    const action = submit(type, options);
    action.catch(() => {}); // Preserve a clean assertion failure against the old native-dialog implementation.
    return action;
  };
  const completedSession = structuredClone(state.session);
  const succeed = (session = {}, workspace = {}) => deliver.resolve({ session: {
    ...completedSession, revision: 5, accepted_plan_id: "child", draft: [], proposal: null, ...session,
  }, workspace });
  return { state, dialog, message, confirm, progress, requests, toasts, start, succeed, fail: error => deliver.reject(error) };
}

test("a reopened review starts at Day 1 and keeps weather outside the scrollable summary", async () => {
  const summary = {scrollTop: 180}, caution = {};
  const h = acceptanceHarness({
    $: selector => ({
      "#acceptance-dialog": h.dialog, "#acceptance-summary": summary, "#acceptance-caution": caution,
      "#acceptance-message": h.message, "#acceptance-confirm": h.confirm, "#decision-status": h.progress,
    })[selector],
    previewCaution: () => "Weather is incomplete.",
    forecast: {timingForPreview: () => "413 of 420 min. 7 min left."},
  });
  h.state.session.draft = [];
  h.state.session.proposal.repair = {result: "Day 1 · Golden Gate Bridge"};
  const review = h.start();
  assert.equal(summary.scrollTop, 0);
  assert.equal(summary.textContent, "Day 1 · Golden Gate Bridge");
  assert.equal(caution.textContent, "Weather is incomplete.");
  assert.equal(caution.hidden, false);
  h.dialog.close("cancel");
  await review;
  h.state.session.proposal.repair.plan_assessment = {day_budget: {base:{day_time_limit:420}}};
  const timed = h.start();
  assert.equal(summary.textContent, "Day 1 · Golden Gate Bridge\n413 of 420 min. 7 min left.");
  h.dialog.close("cancel");
  await timed;
  const reset = h.start("keep_original");
  assert.ok(summary.hidden && caution.hidden, "Do not carry review details into another decision");
  h.dialog.close("cancel");
  await reset;
  assert.equal(h.requests.length, 0);
});

test("decision waits for an in-page confirmation; Cancel and dismissal send nothing", async () => {
  const h = acceptanceHarness();
  for (const outcome of ["cancel", undefined]) {
    const action = h.start();
    assert.equal(h.dialog.open, true);
    assert.equal(h.requests.length, 0);
    assert.equal(h.message.textContent, "Save this route as your current itinerary?");
    assert.equal(h.confirm.textContent, "Save changes");
    h.dialog.close(outcome);
    await action;
    assert.equal(h.requests.length, 0);
    assert.equal(h.state.session.accepted_plan_id, "parent");
    assert.equal(h.dialog.dataset.submitting, undefined);
  }
});

test("explicit confirmation sends one revision-bound decision and updates the accepted state", async () => {
  const h = acceptanceHarness();
  const action = h.start();
  h.dialog.close("confirm");
  await Promise.resolve();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, "/api/sessions/session/accept");
  assert.equal(h.progress.textContent, "Saving trip…");
  assert.deepEqual(h.requests[0].request.body, {
    expected_revision: 4, confirmation: "accept_evaluated_repair", idempotency_key: "accept:test-request",
  });
  h.succeed();
  await action;
  assert.equal(h.progress.textContent, "");
  assert.equal(h.state.decisionProgress, "");
  assert.equal(h.state.session.accepted_plan_id, "child");
  assert.equal(h.dialog.dataset.submitting, undefined);
});

test("undo reopens the saved stop with its restored duration, never the abandoned version", async () => {
  const h = acceptanceHarness({copilot:{refreshChoices(){}}});
  h.state.session.selected_stop_id = "moxi";
  h.state.session.proposal = null;
  const action = h.start("rollback_to_eligible_plan", {targetDecisionId: "decision_" + "a".repeat(32)});
  h.dialog.close("confirm");
  await Promise.resolve();
  const plan = (id, minutes) => ({plan_id:id, stops:{features:[{properties:{stop_id:"moxi",visit_duration_minutes:minutes}}]}});
  const geography = {plans:[plan("parent",90), plan("restored",60)]};
  h.succeed({accepted_plan_id:"restored",selected_stop_id:"moxi"}, {geography});
  assert.equal(await action, true);
  const feature = loadFunction(declarations("plan-view", "acceptedPlan", "selectedAcceptedStopFeature"),
    "selectedAcceptedStopFeature", {state:h.state});
  assert.equal(h.state.mapInteraction.selectedStopPlanId, "restored");
  assert.equal(feature(geography).properties.visit_duration_minutes, 60);
  h.state.mapInteraction.selectedStopPlanId = "other-preview";
  assert.equal(feature(geography), null);
});

test("repeated actions cannot open duplicate dialogs or dispatch while a decision is pending", async () => {
  const h = acceptanceHarness();
  const action = h.start();
  await h.start();
  assert.equal(h.dialog.shows, 1);
  h.dialog.close("confirm");
  await Promise.resolve();
  await h.start();
  assert.equal(h.dialog.shows, 1);
  assert.equal(h.requests.length, 1);
  h.succeed();
  await action;
});

for (const decisionType of ["accept_repair", "keep_original"]) {
  for (const [name, change] of [
    ["newer selection revision", h => { h.state.session.revision = 8; h.state.session.selected_day = 7; }],
    ["different session", h => { h.state.session = { ...h.state.session, session_id: "other-session", revision: 0 }; }],
    ["different accepted parent", h => { h.state.session.accepted_plan_id = "newer-parent"; }],
    ["rebound conversation", h => { h.state.session.conversation_id = "new-conversation"; }],
  ]) test(`late ${decisionType} response preserves ${name}`, async () => {
    const h = acceptanceHarness();
    const action = h.start(decisionType);
    h.dialog.close("confirm");
    await Promise.resolve();
    assert.equal(h.requests.length, 1);
    change(h);
    const current = structuredClone(h.state.session);
    const workspace = { newerWorkspace: true };
    h.state.workspace = workspace;
    h.succeed();
    await action;
    assert.deepEqual(h.state.session, current, "A delayed decision response must not replace newer visible state");
    assert.equal(h.state.workspace, workspace);
    assert.equal(h.dialog.dataset.submitting, undefined);
    assert.match(h.toasts.at(-1)[0], /changed.*saved decision/i);
  });
}

for (const [name, change] of [
  ["session revision", h => { h.state.session.revision += 1; }],
  ["session identity", h => { h.state.session.session_id = "other"; }],
  ["accepted parent", h => { h.state.session.accepted_plan_id = "other"; }],
  ["preview identity", h => { h.state.session.proposal.child_plan_id = "other"; h.state.acknowledgedPreviewPlanId = "other"; }],
  ["preview content", h => { h.state.session.proposal.child_plan_content_hash = "other-hash"; }],
  ["map readiness", h => { h.state.previewRuntime.status = "MAP_RENDER_FAILED"; }],
]) test(`confirmation refuses a changed ${name} before dispatch`, async () => {
  const h = acceptanceHarness();
  const action = h.start();
  change(h);
  h.dialog.close("confirm");
  await action;
  assert.equal(h.requests.length, 0);
  assert.match(h.toasts.at(-1)[0], /changed.*confirm again/i);
  assert.equal(h.dialog.dataset.submitting, undefined);
});

for (const outcome of ["ready", "different route", "revision", "newer preview", "missing acknowledgement", "failed", "timeout"]) {
  test(`a redraw during confirmation waits for the same checked route · ${outcome}`, async () => {
    let expire;
    const h = acceptanceHarness({ setTimeout: fn => { expire = fn; return 1; }, clearTimeout() {} });
    const action = h.start();
    h.state.previewRuntime.status = "PREVIEW_DATA_READY";
    h.state.acknowledgedPreviewPlanId = null;
    h.dialog.close("confirm");
    await Promise.resolve();
    assert.equal(h.requests.length, 0);
    assert.equal(typeof h.state.confirmRender, "function");
    h.state.confirmRender();
    await Promise.resolve();
    assert.equal(h.requests.length, 0);
    if (outcome === "timeout") expire();
    else {
      h.state.previewRuntime.status = outcome === "failed" ? "MAP_RENDER_FAILED" : "PREVIEW_RENDERED";
      if (outcome === "different route") h.state.session.proposal.child_plan_content_hash = "changed";
      if (outcome === "revision") h.state.session.revision += 1;
      if (outcome === "newer preview") h.state.previewRuntime.epoch = 2;
      if (outcome !== "missing acknowledgement") h.state.acknowledgedPreviewPlanId = "child";
      h.state.confirmRender();
    }
    await Promise.resolve();
    assert.equal(h.requests.length, outcome === "ready" ? 1 : 0);
    assert.equal(h.state.confirmRender, null);
    if (outcome === "ready") h.succeed();
    await action;
    assert.equal(h.state.session.accepted_plan_id, outcome === "ready" ? "child" : "parent");
  });
}

test("Keep original uses the same explicit confirmation boundary", async () => {
  const h = acceptanceHarness();
  const action = h.start("keep_original");
  assert.equal(h.message.textContent, "Restore the original itinerary as your saved trip?");
  assert.equal(h.confirm.textContent, "Keep original");
  assert.equal(h.requests.length, 0);
  h.dialog.close("confirm");
  await Promise.resolve();
  assert.equal(h.requests[0].url, "/api/sessions/session/keep-original");
  assert.equal(h.requests[0].request.body.confirmation, "keep_original_plan");
  assert.equal(h.progress.textContent, "Restoring…");
  h.fail(new Error("controlled_server_failure"));
  await action;
  assert.equal(h.progress.textContent, "");
  assert.equal(h.state.decisionProgress, "");
  assert.equal(h.state.session.accepted_plan_id, "parent");
  assert.equal(h.dialog.dataset.submitting, undefined);
  const retry = h.start("keep_original");
  assert.equal(h.dialog.returnValue, "cancel");
  h.dialog.close();
  await retry;
  assert.equal(h.requests.length, 1);
});

test("boot restores the selected child stop inspector before the first render", async () => {
  const state = { route: "/app/itinerary", interestRegions: {}, mapInteraction: { selectionKind: null, selectedStopPlanId: null } };
  const selected = { id: "pfeiffer", plan_id: "child", day: 5 };
  let firstRender = null;
  let startupError = null;
  let reloadRetired = false;
  const boot = loadFunction(declarations("session-startup", "boot"), "boot", {
    state, loadTripHealth,
    api: async (path) => path === "/api/health"
      ? { schema_version: "product-health-v2", product_id: "itinerary-repair-copilot", core_ready: true }
      : { schema_version: "product-map-configuration-v2" },
    restoreInterestPreferences: () => ({}), workspaceStorage: {}, interestPreferencesKey: () => "interest",
    restorePendingMutationInput() {},
    restoreInterestPreferences, workspaceStorage: { getItem: () => null },
    interestPreferencesKey: () => `itinerary-repair-copilot.interest.v1:${state.session.trip_id}`,
    refreshMapRuntime: async () => {},
    mutationRecovery: { restore: async () => null, pending: null },
    restoreOrCreateSession: async () => ({ workspace: {}, registry: {}, session: { trip_id: "trip", selected_stop_id: "pfeiffer", selected_day: 5 } }),
    syncPreviewRuntimeFromSession() {},
    loadDraftImpactPreview: async () => {},
    bindEvents() {},
    applyRuntimeAvailability() {},
    $: selector => selector === ".startup-retry" ? { remove() { reloadRetired = true; } } : {},
    findSelectedStop: () => state.session?.selected_stop_id === selected.id ? selected : null,
    requestAnimationFrame: (callback) => callback(),
    renderAll: () => { firstRender = structuredClone(state.mapInteraction); },
    copilot: { restore: async () => {} },
    renderStartupFailure: (error) => { startupError = error; },
  });
  await boot();
  assert.equal(startupError, null);
  assert.equal(reloadRetired, true);
  assert.deepEqual(firstRender, { selectionKind: "stop", selectedStopPlanId: "child" });
});

function renderStatusCallback(harness, displayed, options = {}) {
  const renderSource = declarations("map-panel", "renderMap", "bindPinEditor", "refreshPinEditor");
  const callback = renderSource.match(/onStatus: ([^\r\n]+),\r?\n  \}\);/);
  assert.ok(callback, "the actual workspace render must provide its status callback");
  const binding = sourceSection(renderSource, "  let mapAcknowledgementTimer", "  renderGeographicMap({");
  return loadFunction(`${binding}\nconst callback = ${callback[1]};`, "callback", {
    displayed, updateGeographicMapStatus: harness.updateGeographicMapStatus,
    container: { isConnected: true }, proposalEligible: true, setTimeout: () => 1, clearTimeout() {},
    ...options,
  });
}

test("a silent current map times out and only a later exact acknowledgement restores Accept", () => {
  const h = lifecycleHarness();
  let expire;
  const callback = renderStatusCallback(h, { plan_id: "child", content_hash: "child-hash" }, {
    setTimeout(fn) { expire = fn; return 1; },
  });
  callback({ state: "loading", code: "map_render_revalidation_pending" });
  assert.equal(h.stage.dataset.previewState, "PREVIEW_DATA_READY");
  assert.equal(h.acceptControl.disabled, true);
  expire();
  assert.equal(h.element.dataset.mapStatusCode, "map_acknowledgement_timeout");
  assert.equal(h.recovery.hidden, false);
  assert.equal(h.acceptControl.disabled, true);
  callback({ state: "ready", activePlanId: "child", activePlanContentHash: "child-hash",
    activeGeometryHash: "a".repeat(64), activeMarkerIds: ["pfeiffer"] });
  assert.equal(h.acceptControl.disabled, false);
});

test("old-parent callbacks cannot fail a pending child or withdraw its later acknowledgement", () => {
  for (const parent of [
    { plan_id: "parent", content_hash: "parent-hash" },
    { plan_id: "child", content_hash: "previous-child-hash" },
  ]) {
    const h = lifecycleHarness();
    const oldCallback = renderStatusCallback(h, parent);
    const oldReady = { state: "ready", activePlanId: parent.plan_id,
      activePlanContentHash: parent.content_hash, activeGeometryHash: "b".repeat(64), activeMarkerIds: ["old-stop"] };
    oldCallback(oldReady);
    assert.equal(h.state.previewRuntime.status, "PREVIEW_DATA_READY");
    assert.equal(h.state.acknowledgedPreviewPlanId, null);
    assert.equal(h.previewCanBeAccepted(), false);
    h.ready();
    assert.equal(h.previewCanBeAccepted(), true);
    for (const status of [oldReady, { state: "loading" }, { state: "failed" }]) {
      oldCallback(status);
      assert.equal(h.state.previewRuntime.status, "PREVIEW_RENDERED");
      assert.equal(h.state.acknowledgedPreviewPlanId, "child");
      assert.equal(h.stage.dataset.renderedMapPlanId, "child");
      assert.equal(h.previewCanBeAccepted(), true);
    }
  }
});

test("current-render wrong identity, hash or marker payload still fails closed", () => {
  for (const invalid of [
    { activePlanId: "parent" }, { activePlanContentHash: "wrong-hash" }, { activeMarkerIds: ["old-stop"] },
  ]) {
    const h = lifecycleHarness();
    h.ready();
    renderStatusCallback(h, { plan_id: "child", content_hash: "child-hash" })({
      state: "ready", activePlanId: "child", activePlanContentHash: "child-hash",
      activeGeometryHash: "a".repeat(64), activeMarkerIds: ["pfeiffer"], ...invalid,
    });
    assert.equal(h.state.previewRuntime.status, "MAP_IDENTITY_FAILED");
    assert.equal(h.state.acknowledgedPreviewPlanId, null);
    assert.equal(h.stage.dataset.renderedMapPlanId, undefined);
    assert.equal(h.previewCanBeAccepted(), false);
  }
});

test("current-render loading and failure still withdraw acceptance until a fresh acknowledgement", () => {
  for (const [state, expected] of [["loading", "PREVIEW_DATA_READY"], ["failed", "MAP_RENDER_FAILED"]]) {
    const h = lifecycleHarness();
    h.ready();
    renderStatusCallback(h, { plan_id: "child", content_hash: "child-hash" })({ state });
    assert.equal(h.state.previewRuntime.status, expected);
    assert.equal(h.state.acknowledgedPreviewPlanId, null);
    assert.equal(h.previewCanBeAccepted(), false);
    h.ready();
    assert.equal(h.previewCanBeAccepted(), true);
  }
});


test("opening Trip checks while staging a timed card waits for the new preview", async () => {
  const state = {
    session: {session_id:"mine", draft:[], proposal:null}, navigationRevision:1,
    previewRuntime:{status:"IDLE"}, route:"/app/itinerary"
  };
  let stage;
  const gate = new Promise(resolve => { stage = resolve; });
  const old = {state:"eligible", acceptance_eligible:true, child_plan_id:"old"};
  state.session.proposal = old;
  state.acknowledgedPreviewPlanId = "old";
  state.previewRuntime.status = "PREVIEW_RENDERED";
  const deps = {
    state, toast(){}, updateAcceptanceControl(){}, pendingSelection:null,
    async addDraft(_, p) {
      await gate;
      state.session.draft = [{parameters:p}];
      return true;
    },
    setMapInteractionMode(){}, sameJson:(a,b) => JSON.stringify(a) === JSON.stringify(b),
    async previewDraft() { state.session.proposal = {state:"eligible",child_plan_id:"new"}; return true; },
    normalizeRoute:s=>s, currentAppPath:()=>"/app/evidence",
    $:()=>({focus(){}}), document:{scrollingElement:{}},
    renderAll(){}, window:{matchMedia:()=>({matches:false})}
  };
  const code = declarations("app", "navigate")
    + declarations("acceptance", "previewCanBeAccepted", "holdPreviewLayout")
    + declarations("map-visits", "previewMapPlan");
  const ui = loadFunction(code,"{navigate, previewCanBeAccepted, previewMapPlan}",deps);
  assert.equal(ui.previewCanBeAccepted(),true);
  const done = ui.previewMapPlan({timed_id:"bridge"});
  ui.navigate("/app/evidence");
  assert.equal(state.route,"/app/itinerary");
  assert.equal(ui.previewCanBeAccepted(),false);
  stage();
  assert.equal(await done,true);
  assert.equal(state.route,"/app/evidence");
  assert.equal(state.session.proposal.child_plan_id,"new");
  assert.equal(ui.previewCanBeAccepted(),false);
});

test("a checked option shows its name in flight and reuses server focus without a second write", async () => {
  const focus = {place_id:"museum", day:3, label:"Day 3 · City Museum"};
  const parameters = {indoor_id:"museum", visit_days:{museum:3}};
  const session = {session_id:"mine", draft:[], selected_day:3, selected_stop_id:"museum"};
  const state = {session, previewRuntime:{status:"IDLE"}, route:"/app/itinerary"};
  const selections = [], messages = [];
  const preview = loadFunction(declarations("map-visits", "previewMapPlan"), "previewMapPlan", {
    state, updateAcceptanceControl(){}, toast: text => messages.push(text),
    async addDraft(_, p) {
      assert.equal(state.planningVisit.label, focus.label);
      assert.deepEqual(p, parameters);
      session.draft = [{parameters:p}];
      return true;
    },
    sameJson:(a,b) => a === b, setMapInteractionMode(){},
    async previewDraft() {
      session.proposal = {state:"eligible", child_plan_id:"new",
        runtime_execution:{planning_bundle:{plan:{day_assignments:{museum:3}}}}};
      return true;
    },
    activeRenderPlan:()=>({plan_id:"new"}), selectMapStop: stop=>selections.push(stop),
    window:{matchMedia:()=>({matches:false})}
  });
  assert.equal(await preview(parameters, undefined, focus), true);
  assert.deepEqual(messages, ["Checking Day 3 · City Museum…"]);
  assert.equal(state.planningVisit, null);
  assert.deepEqual(selections, []);
  session.selected_day = 1;
  assert.equal(await preview(parameters, undefined, focus), true);
  assert.deepEqual(selections, [{plan_id:"new", selected_day:3, selected_stop_id:"museum", focusDay:true}]);
});

test("only an intentional tap on the current card's stop carries choice evidence", () => {
  const state = { session: { proposal: { state: "eligible", child_plan_id: "child" },
    draft: [{ operation_id: "selected", parameters: { indoor_id: "gallery" } }] }, mapInteraction: {} };
  const select = loadFunction(declarations("map-pins", "selectMapStop"),
    "selectMapStop", { state, resetPoiDiscovery() {}, selectContext: patch => patch });
  const point = { plan_id: "child", day: 2, stop_id: "gallery" };
  const tap = { ...point, mapTap: true };
  assert.equal(select(point).choice_operation_id, undefined);
  assert.equal(select(tap).choice_operation_id, "selected");
  assert.equal(select({ ...tap, plan_id: "old" }).choice_operation_id, undefined);
  assert.equal(select({ ...tap, stop_id: "hotel" }).choice_operation_id, undefined);
  state.session.proposal.state = "ineligible";
  assert.equal(select(tap).choice_operation_id, undefined);
});
