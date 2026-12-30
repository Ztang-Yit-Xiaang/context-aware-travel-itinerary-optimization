import assert from "node:assert/strict";
import {test} from "node:test";
import {tripStory, tripChanges, savedTripChanges} from "../../src/itinerary_system/product_app/static/js/trip-story.js";

function route(id, hotel = "inn") {
  const identity = {plan_id: id, content_hash: id + "-hash"};
  const stops = [1, 2].map(day => ({properties: {
    ...identity, day, stop_id: "stop-" + day, name: day === 1 ? "Forest" : "Cliff & <Bay>",
    visit_duration_minutes: 45, inspector_metadata: {weather_feasible: day !== 2},
  }}));
  const roads = [1, 2].map(day => ({
    properties: {...identity, day, leg_index: day - 1, destination_id: day === 1 ? hotel : "end",
      road_validated: true, fallback_used: false, duration_s: 5400},
    geometry: {type: "LineString", coordinates: [[-123 + day, 39 - day], [-122 + day, 38 - day]]},
  }));
  return {...identity, stops: {features: stops}, validated_legs: {features: roads},
    coverage: {complete: true, gap_count: 0, required_leg_count: 2, road_validated_leg_count: 2}};
}

test("a visit hours reminder follows its own plan and day alongside weather", () => {
  const plan = route("A");
  const proof = {
    plan_id: "A", plan_content_hash: "A-hash",
    warnings: [{code: "opening_window_evidence_missing", evidence_refs: ["stop-2"]}],
  };
  const review = (certificate) => tripStory(plan, String, 1, "Preview", certificate);
  const [day1, day2] = review(proof).split('data-story-day="2"');
  assert.doesNotMatch(day1, /opening hours/i);
  assert.match(day2, /Weather alert for this stop/);
  assert.match(day2, /Check opening hours before you go/);
  const compare = tripChanges(route("B"), plan, String, false, proof);
  assert.match(compare, /Check opening hours for Cliff &amp; &lt;Bay&gt;/);
  assert.doesNotMatch(compare, /<Bay>|stop-2|evidence_missing/);
  for (const wrong of [
    null, {...proof, plan_id: "B"}, {...proof, plan_content_hash: "old"},
    {...proof, warnings: [{code: "another_warning", evidence_refs: ["stop-1"]}]},
    {...proof, warnings: [{code: "opening_window_evidence_missing", evidence_refs: ["other-place"]}]},
  ]) {
    assert.doesNotMatch(review(wrong), /opening hours/i);
  }
  const garden = structuredClone(plan.stops.features[1]);
  Object.assign(garden.properties, {stop_id:"garden", name:"Garden"});
  plan.stops.features.push(garden);
  assert.match(review(proof), /Check opening hours for Cliff &amp; &lt;Bay&gt;/);
  assert.doesNotMatch(review(proof), /hours for Garden|hours for all/);
});

test("the alert day is shown first with the journey, actual roads and labels safely escaped", () => {
  const trip = route("A");
  const input = structuredClone(trip);
  const html = tripStory(trip, id => id === "inn" ? "<Inn>" : "Harbor", 1, "Saved trip");
  assert.match(html, /data-story-day="2" >[\s\S]*Cliff &amp; &lt;Bay&gt;/);
  assert.match(html, /data-story-day="1" hidden/);
  assert.match(html, /Stay at &lt;Inn&gt;/);
  assert.match(html, /No weather alerts for Day 1 in the saved check/);
  assert.doesNotMatch(html, /No weather alerts for Day 2/);
  assert.match(html, /Finish at Harbor/);
  assert.match(html, /1 hour 30 minutes driving · 45 minutes visiting/);
  assert.equal(html.match(/data-trace="/g).length, 2);
  assert.doesNotMatch(html, /<Bay>|<Inn>|A-hash|NaN|Infinity/);
  assert.deepEqual(trip, input);
});

test("never invent a drive or show someone else's itinerary when evidence is incomplete", () => {
  for (const corrupt of [
    p => {p.coverage.gap_count = 1;},
    p => {p.stops.features[0].properties.content_hash = "foreign";},
    p => {p.validated_legs.features[1].properties.content_hash = "foreign";},
    p => {p.validated_legs.features[1].properties.plan_id = "A";},
    p => {p.validated_legs.features[0].properties.duration_s = null;},
    p => {p.validated_legs.features[0].properties.fallback_used = true;},
    p => {p.validated_legs.features.pop();},
  ]) {
    const child = route("B");
    corrupt(child);
    assert.equal(tripStory(child, String, 1, "Preview"), "");
    assert.equal(tripChanges(route("A"), child, String), "");
  }
  const plan = route("A");
  plan.validated_legs.features[1].geometry.coordinates[0][0] = NaN;
  const partial = tripStory(plan, String, 1, "Preview");
  assert.doesNotMatch(partial, /<svg/);
  assert.match(partial, /Cliff/);
});

test("a new stop appears once, without repeating unchanged visits around it", () => {
  const before = route("A"), after = route("B");
  const extra = structuredClone(after.stops.features[0]);
  Object.assign(extra.properties, {stop_id: "garden", name: "Garden", visit_duration_minutes: 60});
  after.stops.features.splice(1, 0, extra);
  const change = tripChanges(before, after, String);
  assert.match(change, /Added[\s\S]*Garden \(1 hour\)/);
  assert.doesNotMatch(change, /Forest|<h4>Day 2/);
  assert.match(change, /Day 2 · Weather may affect Cliff/);
  assert.match(tripChanges(after, before, String), /Removed[\s\S]*Garden/);
  after.stops.features[0].properties.visit_duration_minutes = 30;
  assert.match(tripChanges(before, after, String), /Forest \(45 minutes\)[\s\S]*Forest \(30 minutes\), then Garden/);
});

test("changing visit length or order on the same day never implies changing days", () => {
  const before = route("A"), after = route("B");
  after.stops.features[0].properties.visit_duration_minutes = 120;
  for (const saved of [false, true]) {
    const html = tripChanges(before, after, String, saved);
    assert.match(html, /Forest \(45 minutes\)[\s\S]*Forest \(2 hours\)/);
    assert.doesNotMatch(html, /moves to Day/);
    assert.match(html, /data-change-day="1"/);
  }

  for (const [i, trip] of [before, after].entries()) {
    Object.assign(trip.stops.features[0].properties, {stop_order: i, visit_duration_minutes: 45});
    const extra = structuredClone(trip.stops.features[0]);
    Object.assign(extra.properties, {stop_id: "garden", name: "Garden", stop_order: 1 - i});
    trip.stops.features.push(extra);
  }
  const reordered = tripChanges(before, after, String);
  assert.match(reordered, /Forest \(45 minutes\), then Garden[\s\S]*Garden \(45 minutes\), then Forest/);
  assert.doesNotMatch(reordered, /moves to Day/);
});

test("a visit really moved to another day identifies the destination once", () => {
  const before = route("A"), after = route("B");
  after.stops.features[0].properties.day = 2;
  const html = tripChanges(before, after, String);
  assert.match(html, /Forest \(45 minutes\) · moves to Day 2/);
  assert.equal(html.match(/moves to Day/g).length, 1);
  assert.doesNotMatch(html, /moves to Day 1/);
});

test("only the exact parent supplies the earlier nights, including after a second save", () => {
  const before = route("B", "old_inn");
  before.stay_names = {old_inn: "Bay & Pine Inn", new_inn: "Never use on the saved route"};
  const current = route("C", "new_inn");
  const workspace = {
    accepted_plan_pointer: {accepted_plan_id: "C", accepted_plan_content_hash: "C-hash"},
    geography: {plans: [route("original"), current]},
    plan_assessments: {C: {
      plan_id: "C", plan_content_hash: "C-hash", parent_plan_id: "B", parent_plan_content_hash: "B-hash",
    }},
    comparison_parent: before,
  };
  const comparison = () => savedTripChanges(current, workspace, id => id === "new_inn" ? "Forest House" : "Old Inn");
  workspace.plan_assessments.C.certificate = {
    plan_id: "C", plan_content_hash: "C-hash",
    warnings: [{code:"opening_window_evidence_missing", evidence_refs:["stop-1"]}],
  };
  assert.match(comparison(), /Check opening hours for Forest\./);
  workspace.plan_assessments.C.certificate.plan_content_hash = "stale";
  assert.doesNotMatch(comparison(), /Check opening hours/);
  assert.match(comparison(), /Bay &amp; Pine Inn[\s\S]*Forest House/);
  for (const entry of [before, current]) {
    const hash = entry.content_hash;
    entry.content_hash = "other";
    assert.equal(comparison(), "");
    entry.content_hash = hash;
  }
  workspace.geography.plans.push(route("B","old_inn"));
  workspace.comparison_parent = {plan_id:"B", content_hash:"B-hash", stay_names:before.stay_names};
  assert.match(comparison(), /Bay &amp; Pine Inn/);
  workspace.comparison_parent.content_hash = "stale";
  assert.doesNotMatch(comparison(), /Bay &amp; Pine/);
  workspace.accepted_plan_pointer.accepted_plan_content_hash = "old";
  assert.equal(comparison(), "");
});

test("hotel aliases, weather coverage, length of a visit and saved changes stay distinct", () => {
  const before = route("A");
  const after = route("B");
  after.stops.features[1].properties.inspector_metadata = {};
  after.stops.features[1].properties.visit_duration_minutes = 90;
  after.validated_legs.features[1].properties.duration_s = 3000;
  const html = tripChanges(before, after, (id, plan) => plan === before ? "Garden Inn" : "Garden", true);
  assert.match(html, /Same overnight stays/);
  assert.doesNotMatch(html, /Day 1|Garden|No visits flagged/);
  assert.match(html, /Day 2/);
  assert.match(html, /40 minutes less driving/);
  assert.match(html, /45 minutes.*1 hour 30 minutes/s);
  assert.match(html, /Weather missing/);
  assert.match(html, /Before/);
  assert.match(html, /Saved/);
  assert.match(tripChanges(before, route("C", "newInn"), () => "Garden"), /Different location/);
  assert.match(tripChanges(before, route("D", "B&B"), String), /B&amp;B/);
});
