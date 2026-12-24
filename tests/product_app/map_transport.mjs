import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {restoreMapLines} from "../../src/itinerary_system/product_app/static/js/map.js";
import {dayDirectionsUrls} from "../../src/itinerary_system/product_app/static/js/trip-summary.js";

const records = JSON.parse(readFileSync(0, "utf8"));
if (process.argv[2] === "trip") {
  const [response, original] = records;
  const cells = p => p.runtime_execution.planning_bundle.route_matrix.cells;
  const malformed = structuredClone(response);
  cells(malformed.proposal)[0].geometry.line_index = -1;
  assert.throws(() => restoreMapLines(malformed), /route could not be read/);
  restoreMapLines(response);
  assert.deepEqual(response, original);
  const legs = response.proposal.geography_plan.validated_legs.features;
  const fromMap = legs[0].geometry.coordinates.map(([lon, lat]) => [lat, lon]);
  assert.deepEqual(fromMap, cells(response.proposal)[0].geometry);
  assert.notDeepEqual(fromMap, cells(response.proposal)[2].geometry);
  cells(response.proposal)[0].geometry[1][0] = 1;
  assert.deepEqual(cells(response.session.proposal), cells(original.proposal));
  assert.deepEqual(legs, original.proposal.geography_plan.validated_legs.features);
  process.exit(0);
}
const [created, preview, restored, exact] = records;
for (const response of [created, preview, restored]) restoreMapLines(response);
assert.deepEqual(preview.proposal, restored.session.proposal);
assert.deepEqual(preview.proposal, preview.session.proposal);
assert.deepEqual(created.workspace.geography, restored.workspace.geography);
const plans = data => [...data.workspace.geography.plans, data.session.proposal.geography_plan];
let directions = 0, verified = 0;
for (const [i, plan] of plans(restored).entries()) {
  const original = plans(exact)[i];
  const pointer = {accepted_plan_id: plan.plan_id, accepted_plan_content_hash: plan.content_hash};
  for (let day = 1; day <= 7; day++) {
    const urls = dayDirectionsUrls(plan, day, pointer);
    assert.deepEqual(urls, dayDirectionsUrls(original, day, pointer));
    if (urls?.length) directions++;
  }
  for (const [j, leg] of plan.validated_legs.features.entries()) {
    const raw = original.validated_legs.features[j];
    const points = leg.geometry.coordinates;
    assert.deepEqual(points[0], raw.geometry.coordinates[0]);
    assert.deepEqual(points.at(-1), raw.geometry.coordinates.at(-1));
    assert.ok(points.length >= 2);
    assert.deepEqual(points, raw.geometry.coordinates);
    verified += points.length;
  }
}
assert.ok(directions >= 21 && verified > 150000);
assert.deepEqual(restored, exact);
const line = preview.proposal.geography_plan.validated_legs.features[0].geometry;
line.coordinates[0][0] = 999;
assert.notEqual(preview.session.proposal.geography_plan.validated_legs.features[0].geometry.coordinates[0][0], 999);

function unpack(entry, index = 0) {
  const leg = {geometry: {type: "LineString", line_index: index}};
  restoreMapLines({map_lines_v1: [entry], geography: {plans: [{validated_legs: {features: [leg]}}]}});
  return leg.geometry.coordinates;
}
const precise = [[0.123456789, 0.000000123], [0, 1]];
assert.deepEqual(unpack({coordinates: precise}), precise);
for (const lonlat6 of ["??", "???", "????_", "????!", "______A???", "~~~~~~????", "????\x7f"]) {
  assert.throws(() => unpack({lonlat6}), /route could not be read/);
}
for (const deltas of [[], [1,2,3], [0,0,1,0.1], [0,0,0,91000000], [0,0,1,"2"]]) {
  assert.throws(() => unpack({deltas}), /route could not be read/);
}
for (const index of [-1, "0", 1, 0.5]) {
  assert.throws(() => unpack({coordinates: precise}, index), /route could not be read/);
}
