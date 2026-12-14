import assert from "node:assert/strict";
import test from "node:test";
import { copilotDraftability, copilotTurnIsCurrent, withMapVisits } from "../../src/itinerary_system/product_app/static/js/copilot.js";

test("changing only the number of days does not apply an unrequested pace to a map plan", () => {
  const base = { map_visits: [{name: "My pin", minutes: 60}], max_daily_drive_minutes: 460,
    start_city: null, verify_official: false, coastal: false };
  const suggestion = { total_days: 8, pace: "balanced", profile_updates: [], interests: [],
    max_daily_drive_minutes: 720, start_city: null, coastal: false, verify_official: false };
  const result = withMapVisits(base, suggestion);
  assert.equal(result.map_days, 8);
  assert.equal(result.max_daily_drive_minutes, 460);
  assert.deepEqual(result.map_visits, base.map_visits);
  for (const key of ["pace", "interests", "profile_updates", "total_days"]) assert.ok(!(key in result));
  const explicit = withMapVisits(result, {...suggestion, profile_updates: ["pace"]});
  assert.equal(explicit.pace, "balanced");
  assert.equal(explicit.total_days, 8);
  assert.ok(!("map_days" in explicit));
  const existing = withMapVisits({...explicit, pace: "active"}, {...suggestion, total_days: 9});
  assert.equal(existing.pace, "active");
  assert.equal(existing.total_days, 9);
});

test("trip suggestions keep map input, explicit preferences and named requirements without mutating either source", () => {
  const visit = { name: "Museum", minutes: 60, role: "attraction", latitude_e6: 37761700, longitude_e6: -122426900 };
  const base = { map_visits: [visit], max_daily_drive_minutes: 240, required_place_ids: ["hearst_castle"],
    excluded_place_ids: ["bixby_creek_bridge_viewpoint"], verify_official: true, avoid_regions: ["big_sur"],
    start_city: "San Francisco", coastal: false };
  const suggestion = { total_days: 8, pace: "active", profile_updates: ["pace"], interests: [],
    max_daily_drive_minutes: 720, start_city: null, coastal: false, verify_official: false,
    required_place_ids: ["yosemite_national_park"], excluded_place_ids: [], avoid_regions: [] };
  const previous = structuredClone([base, suggestion]);
  const updated = withMapVisits(base, suggestion);
  assert.deepEqual([base, suggestion], previous);
  assert.deepEqual(updated.map_visits, [visit]);
  assert.equal(updated.total_days, 8);
  assert.equal(updated.max_daily_drive_minutes, 240);
  assert.deepEqual(updated.required_place_ids, ["hearst_castle", "yosemite_national_park"]);
  assert.deepEqual(updated.excluded_place_ids, base.excluded_place_ids);
  assert.deepEqual(updated.avoid_regions, base.avoid_regions);
  assert.equal(updated.start_city, base.start_city);
  assert.equal(updated.verify_official, true);
  assert.equal(withMapVisits(updated, { ...suggestion, total_days: 9 }).max_daily_drive_minutes, 240);
  for (const conflict of [{ map_visits: [visit] }, { start_city: "Los Angeles" }, { start_date: "2027-08-01" },
    { additional_yosemite_days: 3 }, { excluded_place_ids: ["hearst_castle"] }]) {
    assert.equal(withMapVisits(base, { ...suggestion, ...conflict }), null);
  }
});

test("old, future, and missing chat revisions cannot stage as current suggestions", () => {
  assert.equal(copilotTurnIsCurrent({ context_revision: 3 }, { revision: 3 }), true);
  assert.equal(copilotTurnIsCurrent({ context_revision: 2 }, { revision: 3 }), false);
  assert.equal(copilotTurnIsCurrent({ context_revision: 4 }, { revision: 3 }), false);
  assert.equal(copilotTurnIsCurrent({}, { revision: 3 }), false);
});
test("addition needs exact candidate, day, parent ID/hash and directed road readiness", () => {
  const readiness = { candidate_id: "candidate", day: 5, parent_plan_id: "accepted", parent_plan_content_hash: "hash",
    preview_executable: false, blocking_findings: [{ origin_id: "stop", destination_id: "candidate", corrective_action: "Load road evidence." }] };
  const workspace = { accepted_plan_pointer: { accepted_plan_id: "accepted", accepted_plan_content_hash: "hash" },
    draft_capabilities: { operations: { add_candidate: { enabled: true, candidate_day_readiness: [readiness] } },
      candidate_choices: [{ candidate_id: "candidate" }] } };
  const intent = { type: "add_candidate", candidate_id: "candidate", destination_day: 5 };
  assert.equal(copilotDraftability(intent, workspace).allowed, false);
  assert.match(copilotDraftability(intent, workspace).reason, /stop → candidate/);
  readiness.preview_executable = true;
  assert.equal(copilotDraftability(intent, workspace).allowed, true);
  assert.equal(copilotDraftability({ ...intent, destination_day: 4 }, workspace).allowed, false);
  workspace.accepted_plan_pointer.accepted_plan_content_hash = "new-hash";
  assert.equal(copilotDraftability(intent, workspace).allowed, false);
});

test("a follow-up respects the selected overnight and cannot replace it with a model-supplied lock", () => {
  const base = {map_visits: [{name: "Beach", minutes: 90}], locked_nights: [2], max_daily_drive_minutes: 300};
  const suggestion = {total_days: 8, pace: "balanced", max_daily_drive_minutes: 720};
  const revised = withMapVisits(base, suggestion);
  assert.deepEqual(revised.locked_nights, [2]);
  assert.equal(revised.max_daily_drive_minutes, 300);
  assert.equal(withMapVisits(base, {...suggestion, total_days: 2}), null);
  assert.equal(withMapVisits(base, {...suggestion, locked_nights: []}), null);
});
