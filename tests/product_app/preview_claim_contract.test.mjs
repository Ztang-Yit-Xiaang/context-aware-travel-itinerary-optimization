import { browserCode, declarations } from "./client-source.mjs";
import { openingHoursNote } from "../../src/itinerary_system/product_app/static/js/trip-story.js";
// Regression for the 2026-12-03 frontend review item "preview copy says the change
// is shown on the map before rendering is confirmed".
import assert from "node:assert/strict";
import {test} from "node:test";

const app = browserCode("map-panel", "map-summary", "changes-panel", "save-trip", "acceptance", "side-panel");
const claimText = new Function("state", browserCode("acceptance") + ";return previewClaimText;");

const eligible = {child_plan_id: "child", acceptance_eligible: true};
const claim = (status, acknowledged, proposal = eligible) => claimText({
  session: {proposal}, previewRuntime: {status}, acknowledgedPreviewPlanId: acknowledged,
})();

test("the draft bar claims the map shows the change only after the map drew that plan", () => {
  for (const [status, acknowledged] of [["PREVIEW_DATA_READY", null], ["PREVIEW_RENDERED", null], ["PREVIEW_RENDERED", "older"]]) {
    const text = claim(status, acknowledged);
    assert.doesNotMatch(text, /shown on the map/, `${status}/${acknowledged}`);
    assert.match(text, /Drawing it on the map/);
  }
  assert.match(claim("PREVIEW_RENDERED", "child"), /shown on the map\. Save to update your trip\./);
  assert.doesNotMatch(claim("PREVIEW_RENDERED", "child", {child_plan_id: "child", acceptance_eligible: false}), /Accept/);
});

test("a whole-trip map edit asks for review and never promises every check passed", () => {
  const withVisits = {...eligible, runtime_execution: {planning_bundle: {parameters: {map_visits: [{}]}}}};
  assert.match(claim("PREVIEW_RENDERED", "child", withVisits), /stops and overnight stays/);
  for (const status of ["PREVIEW_DATA_READY", "PREVIEW_RENDERED", "MAP_RENDER_FAILED", "PREVIEW_FAILED"]) {
    assert.doesNotMatch(claim(status, "child", withVisits), /every check|overnight stays unchanged/);
  }
});

test("a later edit keeps partial weather visible in the route preview and confirmation", () => {
  const warning = {...eligible, evaluation_status: "PASSED_WITH_WARNINGS"};
  assert.match(claim("PREVIEW_RENDERED", "child", warning), /Passed with warnings/);
  const proposal = {...warning, geography_plan: {plan_id: "child"}, repair: {plan_assessment: {}}};
  const state = {session: {proposal}, previewRuntime: {status: "PREVIEW_RENDERED"}, acknowledgedPreviewPlanId: "child"};
  const render = new Function("state", "planPresentationEvidence",
    browserCode("acceptance") + ";return previewClaimText();");
  const notice = render(state, () => ({assessment: {weather: {known_stop_count: 8, stop_count: 9}}}));
  assert.match(notice, /Saved weather covers 8 of 9 stops/);
  assert.doesNotMatch(notice, /every check/);
  assert.match(declarations("save-trip", "submitAcceptance"), /previewCaution\(state.session.proposal\)/);
});

test("confirmation names the unchecked hours and preserves independent cautions", () => {
  const stops = ["Gallery", "Pier"].map((name, i) => ({
    properties: {name, stop_id: "v" + i, plan_id: "child", content_hash: "revision"},
  }));
  const plan = {plan_id: "child", content_hash: "revision", stops: {features: stops}};
  const certificate = {
    plan_id: "child", plan_content_hash: "revision", certificate_id: "cert", content_hash: "hash",
    evaluation_status: "PASSED_WITH_WARNINGS",
    warnings: [{code: "opening_window_evidence_missing", evidence_refs: ["v0", "v1"]}],
  };
  const proposal = {
    ...eligible, evaluation_status: certificate.evaluation_status, child_plan_content_hash: "revision",
    certificate_id: "cert", certificate_content_hash: "hash", evaluation_certificate: certificate, geography_plan: plan,
  };
  const caution = new Function("planPresentationEvidence", "openingHoursNote",
    declarations("plan-view", "proposalCertificate", "stopNameForId") + browserCode("acceptance") + ";return previewCaution;")(
    () => ({assessment:{weather:{known_stop_count:1, stop_count:2}}}), openingHoursNote);
  assert.match(caution(proposal), /Check opening hours for both stops/);
  assert.doesNotMatch(caution(proposal), /Passed with warnings|v0|v1/);
  assert.doesNotMatch(caution({...proposal, certificate_content_hash:"stale"}), /opening hours/i);
  certificate.warnings[0].evidence_refs = ["v1", "unknown"];
  assert.match(caution(proposal), /Passed with warnings/);
  assert.doesNotMatch(caution(proposal), /opening hours|unknown/);
  certificate.warnings[0].evidence_refs = ["v1"];
  for (const [extra, other] of [
    [{repair:{plan_assessment:{}}}, /Saved weather covers 1 of 2 stops/],
    [{edit_review:{alerts:[{day:1, stop_id:"v0"}]}}, /Weather alert remains on Day 1 · Gallery/],
    [{runtime_execution:{planning_bundle:{parameters:{departure_date:"2027-01-20"}}}}, /Departure 2027-01-20/],
  ]) {
    const text = caution({...proposal, ...extra});
    assert.match(text, other);
    assert.match(text, /Check opening hours for Pier/);
  }
  certificate.warnings.push({code:"another_warning"});
  assert.match(caution(proposal), /Passed with warnings/);
  assert.match(caution(proposal), /Check opening hours for Pier/);
});

test("a failed or unverified map render says so instead of claiming the change is shown", () => {
  for (const status of ["MAP_RENDER_FAILED", "MAP_IDENTITY_FAILED"]) {
    assert.match(claim(status, null), /map could not show it/);
  }
});

test("a failed preview never says the change is being drawn", () => {
  const text = claimText({
    session: {proposal: eligible}, acknowledgedPreviewPlanId: null,
    previewRuntime: {status: "PREVIEW_FAILED", message: "The saved workspace needs to be checked before this preview can be used."},
  })();
  assert.doesNotMatch(text, /Drawing it on the map|shown on the map/);
  assert.match(text, /saved workspace needs to be checked/);
});

test("the Trip changes panel uses the same map claim instead of a fixed sentence", () => {
  assert.doesNotMatch(app, /The map shows it now\./);
  assert.match(app, /<p data-panel-preview-claim>\$\{escapeHtml\(previewClaimText\(\)\)\}<\/p>/);
  assert.match(declarations("acceptance", "updateAcceptanceControl"), /\[data-panel-preview-claim\]/);
});

test("the claim is refreshed by the same control update the map status runs", () => {
  const update = declarations("acceptance", "updateAcceptanceControl");
  assert.match(update, /\[data-preview-claim\]/);
  assert.match(update, /previewClaimText\(\)/);
  assert.match(app, /<span data-preview-claim>\$\{escapeHtml\(previewClaimText\(\)\)\}<\/span>/);
  assert.doesNotMatch(app, /proposalEligible \? \(inlineAcceptReady \? "The change passed every check and is shown on the map/);
});
