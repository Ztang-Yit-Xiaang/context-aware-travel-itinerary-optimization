// Regression for the 2026-12-03 frontend review item "candidate replies overwrite
// current discovery": a reply must be dropped once the filters, the drawer or the
// selected route leg changed after its request was sent.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";

const app = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/app.js", import.meta.url), "utf8");
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const fetchBody = section("async function fetchPoiCandidates(", "function refreshPoiCandidateFilters(");
const resetBody = section("function resetPoiDiscovery(", "function resetInterestRegions(");

function harness() {
  const legA = {route_leg_id: "leg_A", day: 1};
  const state = {
    session: {session_id: "s1", revision: 2, accepted_plan_id: "plan", selected_day: 1, selected_segment_id: "leg_A"},
    mapInteraction: {mode: "edit", selectedRouteLeg: legA},
    poiDiscovery: {generation: 0, status: "idle", response: null, selectedCandidateId: null, showLayer: true,
      error: null, replacementTargetId: null, maxDetourMinutes: 15, limit: 5, role: ""},
  };
  const requests = [];
  const api = (url) => new Promise((resolve) => requests.push({url, resolve}));
  const normalize = (payload) => payload;
  const {fetchPoiCandidates, resetPoiDiscovery} = new Function(
    "state", "api", "normalizePoiCandidateResponse", "toast", "renderMap", "resetInterestRegions",
    "let pendingSelection = null;" + fetchBody + resetBody + ";return {fetchPoiCandidates, resetPoiDiscovery};",
  )(state, api, normalize, () => {}, () => {}, () => {});
  return {state, requests, fetchPoiCandidates, resetPoiDiscovery};
}

const reply = (tag) => ({tag, candidates: [{candidate_id: `${tag}_1`}]});

test("an older filter reply that arrives last does not replace the newer one", async () => {
  const {state, requests, fetchPoiCandidates} = harness();
  const older = fetchPoiCandidates({quiet: true});
  await Promise.resolve();
  state.poiDiscovery.maxDetourMinutes = 120;
  const newer = fetchPoiCandidates({quiet: true});
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /max_detour_minutes=15/);
  assert.match(requests[1].url, /max_detour_minutes=120/);
  requests[1].resolve(reply("detour120"));
  assert.equal(await newer, true);
  requests[0].resolve(reply("detour15"));
  assert.equal(await older, false);
  assert.equal(state.poiDiscovery.response.tag, "detour120");
  assert.equal(state.poiDiscovery.status, "ready");
});

test("a reply for a closed drawer and a changed route leg is dropped", async () => {
  const {state, requests, fetchPoiCandidates, resetPoiDiscovery} = harness();
  const pending = fetchPoiCandidates({quiet: true});
  await Promise.resolve();
  resetPoiDiscovery({keepReplacementTarget: false});
  state.mapInteraction.selectedRouteLeg = {route_leg_id: "leg_B", day: 1};
  state.session.selected_segment_id = "leg_B";
  state.session.revision = 3;
  requests[0].resolve(reply("legA"));
  assert.equal(await pending, false);
  assert.equal(state.poiDiscovery.status, "idle");
  assert.equal(state.poiDiscovery.response, null);
});
