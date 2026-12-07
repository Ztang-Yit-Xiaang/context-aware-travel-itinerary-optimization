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
  assert.match(claim("PREVIEW_RENDERED", "child"), /shown on the map\. Accept it/);
  assert.doesNotMatch(claim("PREVIEW_RENDERED", "child", {child_plan_id: "child", acceptance_eligible: false}), /Accept/);
});

test("a failed or unverified map render says so instead of claiming the change is shown", () => {
  for (const status of ["MAP_RENDER_FAILED", "MAP_IDENTITY_FAILED"]) {
    assert.match(claim(status, null), /map could not show it/);
  }
});

test("the claim is refreshed by the same control update the map status runs", () => {
  const update = section("function updateAcceptanceControl(", "async function submitAcceptance(");
  assert.match(update, /\[data-preview-claim\]/);
  assert.match(update, /previewClaimText\(\)/);
  assert.match(app, /<span data-preview-claim>\$\{escapeHtml\(previewClaimText\(\)\)\}<\/span>/);
  assert.doesNotMatch(app, /proposalEligible \? \(inlineAcceptReady \? "The change passed every check and is shown on the map/);
});
