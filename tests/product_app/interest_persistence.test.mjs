import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const app = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/app.js", import.meta.url), "utf8");
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const reset = section("function resetInterestRegions(", "async function fetchInterestRegions(");
test("skipping the last visit clears nearby picks without querying a removed stop", async () => {
  const state = {route: "/app/map", session: {selected_day: 2}, interestRegions: {
    enabled: true, generation: 1, radiusKm: 5, response: {old: true}, focusStopId: "stanford", selectedId: "poi",
  }};
  const displayed = {stops: {features: [{properties: {day: 1, stop_id: "bridge"}}]}};
  const body = section("async function loadInterestRegions(", "function interestRouteForDay(");
  let renders = 0;
  const load = new Function("state", "activeRenderPlan", "acceptedPlan", "activeGeography", "renderMap",
    "let pendingSelection=null;" + reset + body + ";return loadInterestRegions;")(
      state, () => displayed, () => ({}), () => ({}), () => renders++);
  assert.equal(await load(), false);
  assert.equal(state.interestRegions.status, "empty_day");
  assert.equal(state.interestRegions.focusStopId, null);
  assert.equal(state.interestRegions.selectedId, null);
  assert.equal(state.interestRegions.response, null);
  assert.equal(state.interestRegions.enabled, true);
  assert.equal(renders, 1);
});

test("changing a day invalidates estimates while retaining enabled interest and radius", () => {
  let aborted = 0, saved = 0;
  const state = {interestRegions: {enabled: true, radiusKm: 2, searchArea: "visitor_area", controller: {abort() {aborted++;}}, generation: 1, response: {old: true}}};
  const resetLayer = new Function("state", "saveInterestPreferences", reset + ";return resetInterestRegions;")(state, () => saved++);
  resetLayer();
  assert.equal(state.interestRegions.enabled, true);
  assert.equal(state.interestRegions.status, "idle");
  assert.equal(state.interestRegions.response, null);
  assert.equal(state.interestRegions.radiusKm, 2);
  assert.equal(aborted, 1);
  resetLayer({hide: true});
  assert.equal(state.interestRegions.enabled, false);
  assert.equal(saved, 1);
});
test("day selection completes before the enabled layer refreshes automatically", async () => {
  const body = section("function selectContext(", "function resetPoiDiscovery(");
  let pendingSelection = null, finish, refreshes = 0;
  const state = {session: {session_id: "saved"}};
  const select = new Function("state", "updateSelection", "scheduleInterestRefresh", "let pendingSelection=null; function updateAcceptanceControl() {}" + body + ";return selectContext;")(
    state, () => new Promise(resolve => {finish = resolve;}), () => refreshes++);
  const waiting = select({selected_day: 2});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(refreshes, 0);
  finish(true);
  assert.equal(await waiting, true);
  assert.equal(refreshes, 1);
});
test("a day change during an old request schedules the new context instead of leaving an error", async () => {
  const body = section("async function fetchInterestRegions(", "async function loadInterestRegions(");
  const state = {session: {session_id: "saved", revision: 1}, interestRegions: {enabled: true, status: "loading"}};
  let finish, refreshes = 0;
  const explore = new Function("state", "loadInterestRegions", "scheduleInterestRefresh", "renderMap",
    "let interestRefreshRunning=false, interestRefreshTimer=null;" + body + ";return fetchInterestRegions;")(
      state, () => new Promise(resolve => {finish = resolve;}), () => {if (state.interestRegions.status === "idle") refreshes++;}, () => {});
  const request = explore();
  state.session.revision++;
  state.interestRegions.status = "idle";
  finish(false);
  assert.equal(await request, false);
  assert.equal(state.interestRegions.status, "idle");
  assert.equal(state.interestRegions.error, null);
  assert.equal(refreshes, 1);
});
test("a setting changed during a running request replaces it with the latest settings", async () => {
  const body = section("async function fetchInterestRegions(", "async function loadInterestRegions(");
  let aborted = 0;
  const state = {route: "/app/map", session: {session_id: "saved", revision: 1},
    interestRegions: {enabled: true, status: "idle", radiusKm: 5, generation: 0, controller: {abort() {aborted++;}}}};
  const loads = [], finishers = [], scheduled = [];
  const explore = new Function("state", "loadInterestRegions", "scheduleInterestRefresh", "renderMap",
    "let interestRefreshRunning=false, interestRefreshTimer=null;" + body + ";return fetchInterestRegions;")(
      state, (options) => {
        const generation = ++state.interestRegions.generation;
        loads.push({radiusKm: state.interestRegions.radiusKm, refreshPlaces: options.refreshPlaces});
        state.interestRegions.status = "loading";
        return new Promise(resolve => finishers.push(() => {
          if (generation !== state.interestRegions.generation) return resolve(false);
          state.interestRegions.status = "ready";
          resolve(true);
        }));
      }, () => scheduled.push(loads.length), () => {});
  const first = explore();
  state.interestRegions.radiusKm = 2;
  assert.equal(await explore({refreshPlaces: true}), false);
  assert.equal(aborted, 1);
  finishers[0]();
  assert.equal(await first, false);
  assert.equal(state.interestRegions.error, undefined);
  assert.deepEqual(loads, [{radiusKm: 5, refreshPlaces: false}, {radiusKm: 2, refreshPlaces: true}]);
  finishers[1]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(state.interestRegions.status, "ready");
  assert.equal(state.interestRegions.queuedRefresh, null);
  assert.deepEqual(scheduled, [2], "the idle refresh runs only after the queued request");
});

function queuedHarness() {
  const body = section("async function fetchInterestRegions(", "async function loadInterestRegions(");
  const state = {route: "/app/map", session: {session_id: "saved", revision: 1},
    interestRegions: {enabled: true, status: "idle", radiusKm: 5, generation: 0, controller: {abort() {}}}};
  const loads = [], finishers = [];
  const explore = new Function("state", "loadInterestRegions", "scheduleInterestRefresh", "renderMap",
    "let interestRefreshRunning=false, interestRefreshTimer=null;" + body + ";return fetchInterestRegions;")(
      state, () => {
        const generation = ++state.interestRegions.generation;
        loads.push(state.interestRegions.radiusKm);
        state.interestRegions.status = "loading";
        return new Promise(resolve => finishers.push(() => resolve(generation === state.interestRegions.generation)));
      }, () => {}, () => {});
  return {state, loads, finishers, explore};
}

test("leaving the map while a changed setting is queued does not leave the layer loading forever", async () => {
  const h = queuedHarness();
  const first = h.explore();
  h.state.interestRegions.radiusKm = 2;
  await h.explore();
  h.state.route = "/app/compare";
  h.finishers[0]();
  await first;
  assert.deepEqual(h.loads, [5], "no request runs off the map");
  assert.equal(h.state.interestRegions.status, "idle", "the next map visit can load again");
});

test("re-enabling the layer while the hidden request settles is not dropped", async () => {
  const h = queuedHarness();
  const first = h.explore();
  h.state.interestRegions.enabled = false; // the layer was hidden mid-request
  await h.explore();
  h.finishers[0]();
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(h.state.interestRegions.enabled, true);
  assert.deepEqual(h.loads, [5, 5], "the re-enabled layer loads again");
});

test("an old lookup aborted before the date save returns leaves the new day ready to load", async () => {
  const h = queuedHarness();
  const first = h.explore();
  h.state.interestRegions.generation++;
  h.state.interestRegions.status = "idle";
  h.finishers[0]();
  assert.equal(await first, false);
  assert.equal(h.state.interestRegions.status, "idle");
  assert.ok(!h.state.interestRegions.error);
});
