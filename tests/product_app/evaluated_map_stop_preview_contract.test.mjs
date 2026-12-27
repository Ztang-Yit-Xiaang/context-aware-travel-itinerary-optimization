import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const contractPath = process.env.ACTUAL_MAP_STOP_PREVIEW_CONTRACT_PATH;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = fs.readFileSync(
  path.join(root, "src", "itinerary_system", "product_app", "static", "js", "app.js"),
  "utf8",
);
const code = source.slice(source.indexOf("const TYPED_EDIT_OPERATIONS"), source.indexOf("function safeExternalLink"));

function load() {
  const actual = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  const state = { workspace: actual.workspace, session: actual.before_session };
  const functions = new Function(
    "state",
    `${code}\nreturn { normalizeEvaluatedPreviewResponse, normalizeDraftImpactPreview };`,
  )(state);
  const session = actual.before_session;
  const expected = {
    session_id: session.session_id,
    trip_id: session.trip_id,
    run_id: session.run_id,
    revision: session.revision,
    accepted_plan_id: session.accepted_plan_id,
    parent_plan_content_hash: actual.impact.parent_plan_content_hash,
    draft: session.draft,
    permission_decisions: session.permission_decisions,
    conversation_id: session.conversation_id,
  };
  return { actual, functions, expected };
}

test("a real map-stop preview passes the page check", { skip: !contractPath }, async () => {
  const { actual, functions, expected } = load();
  assert.ok(functions.normalizeDraftImpactPreview(structuredClone(actual.impact)));
  const normalized = await functions.normalizeEvaluatedPreviewResponse(structuredClone(actual.preview), expected);
  assert.ok(normalized);
  assert.equal(normalized.proposal.execution_mode, "typed_direct_edit_independent_evaluation");
});

test("a map-stop preview that adds a different stop is refused", { skip: !contractPath }, async () => {
  const { actual, functions, expected } = load();
  for (const forge of [
    value => { value.proposal.plan_diff.added_stops = []; value.session.proposal.plan_diff.added_stops = []; },
    value => {
      const state = value.proposal.state === "eligible" ? "ineligible" : "eligible";
      value.proposal.state = state;
      value.session.proposal.state = state;
    },
  ]) {
    const forged = structuredClone(actual.preview);
    forge(forged);
    assert.equal(await functions.normalizeEvaluatedPreviewResponse(forged, structuredClone(expected)), null);
  }
});

test("a combined pin and skip cannot drop the wrong original stop", {skip: !contractPath}, async () => {
  const {actual, functions, expected} = load();
  if (!expected.draft.some(row => row.type === "remove_stop")) return;
  const forged = structuredClone(actual.preview);
  for (const proposal of [forged.proposal, forged.session.proposal]) {
    proposal.plan_diff.deleted_stops[0].stop_id = "unrelated_visit";
  }
  assert.equal(await functions.normalizeEvaluatedPreviewResponse(forged, expected), null);
});
