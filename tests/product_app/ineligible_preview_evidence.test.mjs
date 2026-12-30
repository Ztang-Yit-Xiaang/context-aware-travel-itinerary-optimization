import { browserCode, declarations } from "./client-source.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {connectStory, openingHoursNote, tripStory} from "../../src/itinerary_system/product_app/static/js/trip-story.js";

const source = browserCode("data-integrity", "dom", "draft-rules", "edit-labels", "plan-view", "side-panel", "trip-checks", "trip-evidence", "acceptance");
const mapOperations = declarations("draft-rules", "MAP_DRAFT_OPERATION_TYPES");
const functions = mapOperations + "\n" + [
  "escapeHtml", "unavailable", "exactStringArray", "canonicalJson", "sameJson",
  "draftHashRecords", "proposalCertificate", "acceptedPlan", "stopNameForId",
  "operationDisplayName", "humanLabel", "formatMetric", "timeWindowLabel", "scheduleClockLabel",
  "ineligiblePreviewEvidence", "ineligiblePreviewResultHtml", "evaluatedEditEvidenceHtml", "previewCaution",
  "visitChecksHtml", "readableRouteAnchor", "renderEvidence", "hasUncheckedVisits", "renderEvidenceContextPanel",
].map(name => {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  const end = source.indexOf("\n}", start);
  assert.ok(end > start, name);
  return source.slice(start, end + 2);
}).join("\n");

test("Changes follows a verified option shown on the trip without granting save or undo", () => {
  const current = {plan_id: "parent", content_hash: "parent-hash"};
  const option = {plan_id: "coast"};
  const state = {
    session: {accepted_plan_id: "parent", draft: [], proposal: null, selected_alternative_id: "coast"},
    workspace: {geography: {plans: [current, option]},
      accepted_plan_pointer: {accepted_plan_id: "parent", accepted_plan_content_hash: "parent-hash"}},
    tripPreviewPlanId: "coast",
  };
  const calls = [], content = {};
  const button = {addEventListener(_event, callback) { this.click = callback; }};
  const nodes = {"#workspace-content":content, "#repairs-action":button, "#repairs-back":{addEventListener(){}}};
  let verified = true;
  const deps = {
    state, $: key => nodes[key], escapeHtml: String, readableRouteAnchor: String,
    currentUnsafeStopFixes: () => [], navigate: route => calls.push(route),
    acceptedChangeCanBeUndone: () => false, savedTripChanges: () => "", connectStory,
    registeredWeatherChoice(parent) {
      assert.equal(parent, current);
      return verified ? {alternative:option} : null;
    },
    tripStory: (plan, read, day, scope) => scope+" "+plan?.plan_id,
    tripChanges: (from, to) => from.plan_id+" to "+to.plan_id,
  };
  const render = new Function(...Object.keys(deps),
    declarations("trip-checks", "renderRepairHistory")+";return renderRepairHistory;")(...Object.values(deps));
  render();
  assert.match(content.innerHTML, /Viewing an option/);
  assert.match(content.innerHTML, /parent to coast/);
  assert.match(content.innerHTML, /Option coast/);
  assert.doesNotMatch(content.innerHTML, /Undo last accepted change|Saved to your trip/);
  button.click();
  assert.deepEqual(calls, ["/app/itinerary"]);
  assert.deepEqual(state.session.draft, []);
  verified = false;
  render();
  assert.doesNotMatch(content.innerHTML, /coast/);
  verified = true;
  state.session.selected_alternative_id = null;
  render();
  assert.doesNotMatch(content.innerHTML, /coast/);
  assert.match(content.innerHTML, /Current trip parent/);
});

test("Changes offers the existing confirmation flow for a saved edit only when no preview is pending", () => {
  const selection = declarations("trip-checks", "renderRepairHistory");
  const calls = [];
  const state = {session: {draft: [], proposal: null}};
  const content = {};
  const action = {addEventListener(_event, callback) { this.click = callback; }};
  const nodes = {"#workspace-content":content, "#repairs-action":action, "#repairs-back":{addEventListener(){}},
    "#open-copilot":{click:() => calls.push("open")}};
  let saved = false;
  const render = new Function("state", "$", "escapeHtml", "currentUnsafeStopFixes", "navigate",
    "acceptedChangeCanBeUndone", "undoLastAcceptedChange", "connectStory", "tripStory", "readableRouteAnchor", selection + "\nreturn renderRepairHistory;")(
    state, key => nodes[key], String, () => [], route => calls.push(route), () => saved, () => calls.push("confirm"), connectStory, tripStory, String);
  render();
  assert.doesNotMatch(content.innerHTML, /Undo last accepted change/);
  action.click();
  saved = true;
  render();
  assert.match(content.innerHTML, /Undo last accepted change/);
  assert.deepEqual(calls, ["open"]);
  action.click();
  state.session.proposal = {message:"Check this change"};
  render();
  assert.doesNotMatch(content.innerHTML, /Undo last accepted change/);
  action.click();
  assert.deepEqual(calls, ["open", "confirm", "/app/itinerary"]);
});

function setup() {
  const stop = "stearns_wharf";
  const failure = "stop_time_window_latest_departure_exceeded";
  const constraint = { earliest_arrival: null, latest_departure: "00:01" };
  const operation = { operation_id: "deadline", type: "set_stop_time_window",
    target: stop, parameters: constraint, source: "copilot", evidence_refs: [] };
  const child = { plan_id: "child", content_hash: "child-hash", role: "draft_preview" };
  const parent = { plan_id: "parent", content_hash: "parent-hash", stops: {
    features: [{ properties: { stop_id: stop, name: "Stearns Wharf" } }],
  } };
  const proposal = {
    schema_version: "draft-preview-v1", state: "ineligible", reason: "independent_evaluation_failed",
    session_revision: 4, acceptance_eligible: false, evaluation_status: "FAILED",
    draft_operation_ids: ["deadline"], compiled_request: { operations: [structuredClone(operation)] },
    parent_plan_id: parent.plan_id, parent_plan_content_hash: parent.content_hash,
    child_plan_id: child.plan_id, child_plan_content_hash: child.content_hash, geography_plan: child,
    diff_id: "diff", plan_diff: { schema_version: "plan-diff-v3", diff_id: "diff",
      parent_plan_id: parent.plan_id, child_plan_id: child.plan_id,
      time_window_changes: [{ stop_id: stop, from_constraint: null, to_constraint: constraint }] },
    certificate_id: "cert", certificate_content_hash: "cert-hash",
    certificate_schedule_evidence: { certificate_record: { certificate_id: "cert", content_hash: "cert-hash",
      plan_id: child.plan_id, plan_content_hash: child.content_hash, evaluation_status: "FAILED",
      comparison_eligibility: "ineligible",
      failures: [{ code: failure, message: "Departure exceeds the required deadline.", evidence_refs: [stop] }],
    } },
    schedule_impact: { affected_days: [6], configured_day_start_minute: 540, target_stop_ids: [stop], child: {
      plan_id: child.plan_id, plan_content_hash: child.content_hash, status: "failed",
      metrics: {}, missing_opening_window_stop_ids: [stop], stop_traces: [{
        stop_id: stop, time_window_constraint: constraint, failure_codes: [failure],
        incoming_origin_id: "portola_hotel_monterey", incoming_travel_minutes: 291.89,
        incoming_route_query_hash: "query", road_arrival_minute: 831.89, service_start_minute: 831.89,
        visit_minutes: 45, visit_duration_source: "visit_duration_minutes", departure_minute: 876.89,
        latest_departure_status: "violated", latest_departure_overrun_minutes: 875.89,
      }],
    } },
  };
  const state = {
    session: { revision: 4, accepted_plan_id: parent.plan_id, draft: [operation], proposal,
      selected_alternative_id: "unrelated-registered-option" },
    workspace: { geography: { plans: [parent] } },
  };
  const content = { innerHTML: "" }, panel = { innerHTML: "" };
  const navigations = [];
  const back = { addEventListener(_event, callback) { this.click = callback; } };
  const fallback = () => assert.fail("Ineligible Evidence must never resolve a different option");
  const render = new Function("state", "$", "navigate", "activeGeography", "officialVisitScheduleHtml",
    "evidencePresentationContext", "resolveCompareSelection", "connectStory", "tripStory",
    `${functions}\nreturn () => { renderEvidence(); renderEvidenceContextPanel(); };`)(
    state, selector => ({ "#workspace-content": content, "#repair-panel": panel, "#evidence-back": back })[selector],
    route => navigations.push(route), () => state.workspace.geography, () => "", fallback, fallback, connectStory, tripStory,
  );
  return { state, proposal, content, panel, render, back, navigations };
}

test("Trip checks offers the same compare action before and after saving an edit with an alert", () => {
  const panel = {}, routes = [];
  const back = { addEventListener(event, handler) { assert.equal(event, "click"); this.click = handler; } };
  const state = { session: {}, workspace: { accepted_plan_pointer: {} } };
  const certificate = {
    evaluation_status: "FAILED", failures: [{ code: "weather_infeasible", evidence_refs: ["cliff"] }],
    route_validation: { publication_ready: true, road_validated_leg_count: 14, required_leg_count: 14 },
  };
  const plan = { stops: { features: [{ properties: { stop_id: "cliff", day: 5, name: "Cliff & Bay" } }] } };
  let saved = false;
  const render = new Function("state", "$", "navigate", "originalTripAssessment", "evidencePresentationContext",
    "resolveCompareSelection", `${functions}\nreturn renderEvidenceContextPanel;`)(
    state, selector => ({ "#repair-panel": panel, "#context-back-compare": back })[selector],
    path => routes.push(path), () => ({}), () => saved ? { scope: "accepted" } : null,
    () => saved ? { state: "selected", evidenceExact: true, evidence: { certificate }, plan } : {},
  );
  render();
  assert.match(panel.innerHTML, /Current trip.*simulated weather.*Compare alternatives/s);
  back.click();
  saved = true;
  delete back.click;
  render();
  assert.match(panel.innerHTML, /Saved trip.*Weather alert remains.*Day 5 · Cliff &amp; Bay.*14 of 14.*Compare alternatives/s);
  assert.doesNotMatch(panel.innerHTML, /Trip checked/);
  back.click();
  assert.deepEqual(routes, ["/app/compare", "/app/compare"]);

  // Passing a route check does not establish weather coverage for a new visit.
  certificate.evaluation_status = "PASSED";
  certificate.failures = [];
  render();
  assert.match(panel.innerHTML, /Check the weather for some stops/);
  assert.doesNotMatch(panel.innerHTML, /Trip checked/);
  plan.stops.features[0].properties.inspector_metadata = {weather_feasible: true};
  render();
  assert.match(panel.innerHTML, /Trip checked/);
});

test("an inherited alert names the affected visit and keeps the full evaluation available on request", () => {
  const { state, proposal } = setup();
  const parent = state.workspace.geography.plans[0];
  parent.stops.features.push({properties: {stop_id: "cliff", name: "Cliff & Bay"}});
  proposal.geography_plan.stops = structuredClone(parent.stops);
  proposal.edit_review = {alerts: [{day: 5, stop_id: "cliff"}]};
  proposal.repair = {result: "Set the visit to 120 min."};
  const certificate = proposal.certificate_schedule_evidence.certificate_record;
  certificate.failures = [{code: "weather_infeasible", evidence_refs: ["cliff"]}];
  const render = new Function("state", "openingHoursNote", `${functions}\nreturn ineligiblePreviewResultHtml;`)(state, openingHoursNote);
  const html = render(proposal, {parent, certificate});
  const overview = html.split("<details>")[0];
  assert.match(overview, /Weather alert remains on Day 5 · Cliff &amp; Bay/);
  assert.match(overview, /Your saved trip stays the same until you confirm/);
  assert.doesNotMatch(overview, /FAILED|120 min|weather_infeasible|All checks passed/);
  assert.match(html, /<details><summary>Full trip result<\/summary>[\s\S]*FAILED[\s\S]*120 min[\s\S]*<\/details>/);
});

test("standalone Evidence shows the case 07 deadline and measured result above the technical trace", () => {
  const { state, content, panel, render, back, navigations } = setup();
  const before = structuredClone(state);
  render();
  assert.match(content.innerHTML, /data-evidence-scope="preview" data-evidence-plan-id="child" data-plan-content-hash="child-hash" data-evaluation-id="cert"/);
  assert.match(content.innerHTML, /Ineligible preview evidence/);
  const overview = content.innerHTML.split('<details class="evaluated-edit-evidence">')[0];
  assert.match(overview, /Stearns Wharf misses the requested departure deadline/);
  assert.match(overview, /Required latest departure 00:01\. Modeled road arrival 13:51:53/);
  assert.match(overview, /45-minute visit, modeled departure is 14:36:53, 875\.89 minutes late/);
  assert.match(content.innerHTML, /Required-window schedule trace/);
  assert.match(panel.innerHTML, /status-pill warning">Evaluated ineligible/);
  assert.doesNotMatch(content.innerHTML + panel.innerHTML, /unrelated-registered-option|id="(?:accept-repair|evidence-download|context-choose)"/);
  assert.deepEqual(state, before);
  back.click();
  assert.deepEqual(navigations, ["/app/itinerary"]);
});

test("Evidence opened during Preview shows progress, then the current result or the actual request error", () => {
  const { state, content, panel, render } = setup();
  state.previewRuntime = { status: "PREVIEW_RUNNING" };
  render();
  assert.match(content.innerHTML, /Evaluating your repair/);
  assert.match(panel.innerHTML, /Evaluation pending/);
  assert.doesNotMatch(content.innerHTML, /875\.89|data-evidence-plan-id/);
  state.previewRuntime = {
    status: "PREVIEW_FAILED", message: "Official checks could not finish.",
    diagnostic: { stage: "official_sources", code: "official_source_unavailable", id: "a".repeat(32) },
  };
  render();
  assert.match(content.innerHTML, /Preview could not be completed.*Official checks could not finish/s);
  assert.match(content.innerHTML, /Checking official sources.*official_source_unavailable.*a{32}/s);
  const overview = content.innerHTML.split("<details>")[0];
  assert.match(overview, /Checking official sources/);
  assert.doesNotMatch(overview, /official_source_unavailable|a{32}/);
  assert.match(panel.innerHTML, /Preview incomplete/);
  assert.doesNotMatch(content.innerHTML, /875\.89|data-evidence-plan-id/);
  state.previewRuntime = { status: "PREVIEW_INELIGIBLE" };
  render();
  assert.match(content.innerHTML, /875\.89 minutes late/);
  assert.match(content.innerHTML, /stop_time_window_latest_departure_exceeded/);
  assert.doesNotMatch(content.innerHTML, /Preview reference/);
});

test("Evidence links the Railway reference to the exact ineligible result", () => {
  const { state, proposal, content, render } = setup();
  state.previewRuntime = {
    status: "PREVIEW_INELIGIBLE",
    diagnostic: { stage: "evaluation", code: "independent_evaluation_failed", id: "b".repeat(32),
      certificateId: proposal.certificate_id, revision: state.session.revision },
  };
  render();
  assert.match(content.innerHTML, /Preview reference.*b{32}/s);
  assert.match(content.innerHTML, /stop_time_window_latest_departure_exceeded/);
  state.previewRuntime.diagnostic.certificateId = "foreign";
  render();
  assert.doesNotMatch(content.innerHTML, /Preview reference/);
  state.previewRuntime.diagnostic.certificateId = proposal.certificate_id;
  state.previewRuntime.diagnostic.revision -= 1;
  render();
  assert.doesNotMatch(content.innerHTML, /Preview reference/);
});

for (const [reason, change] of Object.entries({
  "workspace sync pending": ({ state }) => { state.workspaceSyncPending = true; },
  "workspace conflict": ({ state }) => { state.workspaceConflict = true; },
  "stale revision": ({ state }) => { state.session.revision += 1; },
  "different draft": ({ state }) => { state.session.draft[0].parameters.latest_departure = "00:02"; },
  "different parent": ({ state }) => { state.workspace.geography.plans[0].content_hash = "foreign"; },
  "different child": ({ proposal }) => { proposal.geography_plan.content_hash = "foreign"; },
  "different certificate": ({ proposal }) => { proposal.certificate_content_hash = "foreign"; },
  "different diff": ({ proposal }) => { proposal.plan_diff.child_plan_id = "foreign"; },
  "different schedule": ({ proposal }) => { proposal.schedule_impact.child.plan_content_hash = "foreign"; },
})) {
  test(`ineligible Evidence with ${reason} withholds the result and avoids fallback`, () => {
    const harness = setup();
    change(harness);
    harness.render();
    const html = harness.content.innerHTML + harness.panel.innerHTML;
    assert.match(html, /Evidence unavailable/);
    assert.doesNotMatch(html, /data-evidence-plan-id|Stearns Wharf|00:01|875\.89|unrelated-registered-option/);
  });
}
