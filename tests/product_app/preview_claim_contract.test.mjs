// Regression for the 2026-12-03 frontend review item "preview copy says the change
// is shown on the map before rendering is confirmed".
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";

const app = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/app.js", import.meta.url), "utf8");
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const claimText = new Function("state", section("function previewClaimText(", "function updateAcceptanceControl(") + ";return previewClaimText;");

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
    section("function previewClaimText(", "function updateAcceptanceControl(") + ";return previewClaimText();");
  const notice = render(state, () => ({assessment: {weather: {known_stop_count: 8, stop_count: 9}}}));
  assert.match(notice, /Saved weather covers 8 of 9 stops/);
  assert.doesNotMatch(notice, /every check/);
  assert.match(section("async function submitAcceptance(", "function renderRepair("), /previewCaution\(state.session.proposal\)/);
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
  assert.match(section("function updateAcceptanceControl(", "async function submitAcceptance("), /\[data-panel-preview-claim\]/);
});

test("the claim is refreshed by the same control update the map status runs", () => {
  const update = section("function updateAcceptanceControl(", "async function submitAcceptance(");
  assert.match(update, /\[data-preview-claim\]/);
  assert.match(update, /previewClaimText\(\)/);
  assert.match(app, /<span data-preview-claim>\$\{escapeHtml\(previewClaimText\(\)\)\}<\/span>/);
  assert.doesNotMatch(app, /proposalEligible \? \(inlineAcceptReady \? "The change passed every check and is shown on the map/);
});
