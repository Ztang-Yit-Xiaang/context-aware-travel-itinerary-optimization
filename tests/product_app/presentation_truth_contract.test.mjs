import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dayDirectionsUrls, dayDriving, durationLabel, stayDays, tripDifference, weatherReplacement } from "../../src/itinerary_system/product_app/static/js/trip-summary.js";
import { recordedJson } from "./recorded-runtime-fixture.mjs";

const source = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/app.js", import.meta.url), "utf8");
const captured = recordedJson("results/e2e/r01_provider_isolation_20260907_v2/accepted_reload/reload_response.json");
const original = captured.workspace.geography.plans.find((plan) => plan.role === "original");
assert.ok(original);
test("Maps links use only road endpoints in travel order from the exact saved trip", () => {
  const plan = structuredClone(original);
  const pointer = {accepted_plan_id: plan.plan_id, accepted_plan_content_hash: plan.content_hash};
  const legs = plan.validated_legs.features.filter(f => f.properties.day === 4);
  assert.equal(legs.length, 3);
  plan.validated_legs.features.reverse();
  const links = dayDirectionsUrls(plan, 4, pointer);
  assert.equal(links.length, 1);
  const url = new URL(links[0]);
  const coords = ([lon, lat]) => `${lat},${lon}`;
  assert.equal(url.origin + url.pathname, "https://www.google.com/maps/dir/");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    api: "1", travelmode: "driving", origin: coords(legs[0].geometry.coordinates[0]),
    waypoints: legs.slice(0, -1).map(leg => coords(leg.geometry.coordinates.at(-1))).join("|"),
    destination: coords(legs.at(-1).geometry.coordinates.at(-1)),
  });
  assert.equal(dayDirectionsUrls(plan, 4, {...pointer, accepted_plan_content_hash: "another"}), null);
  assert.equal(dayDirectionsUrls(plan, 4, {...pointer, accepted_plan_id: "another"}), null);
  assert.equal(dayDirectionsUrls(plan, 8, pointer), null);
  for (const corrupt of [
    p => { p.coverage.complete = false; },
    p => { p.marine_routes = {features: [{}]}; },
    p => { p.gaps = {features: [{}]}; },
    (_, first) => { first.properties.fallback_used = true; },
    (_, first) => { first.properties.road_validated = false; },
    (_, first) => { first.properties.content_hash = "other"; },
    (_, first) => { first.properties.destination_id = "missing"; },
    (_, first) => { first.geometry.coordinates[0] = [190, 95]; },
    p => { p.validated_legs.features.pop(); },
  ]) {
    const changed = structuredClone(original);
    corrupt(changed, changed.validated_legs.features.find(f => f.properties.day === 4));
    assert.equal(dayDirectionsUrls(changed, 4, pointer), null);
  }
  for (const key of ["offshore_stops", "marine_routes"]) {
    const island = structuredClone(original);
    island[key] = {features: [{properties: {day: 6}}]};
    assert.equal(dayDirectionsUrls(island, 6, pointer), null);
    assert.deepEqual(dayDirectionsUrls(island, 4, pointer), links);
  }
});

test("a long driving day keeps every stop in order even on mobile", () => {
  const plan = structuredClone(original);
  const pointer = {accepted_plan_id: plan.plan_id, accepted_plan_content_hash: plan.content_hash};
  const legs = plan.validated_legs.features;
  legs.forEach((leg, i) => {
    Object.assign(leg.properties, {day: 1, leg_index: i, origin_id: "s" + i, destination_id: "s" + (i+1)});
    leg.geometry.coordinates = [[-121, 34 + i/100], [-121, 34 + (i+1)/100]];
  });
  const links = dayDirectionsUrls(plan, 1, pointer);
  assert.ok(links.length > 1);
  const points = ["34,-121"];
  for (const url of links) {
    const params = new URL(url).searchParams;
    assert.equal(params.get("origin"), points.at(-1));
    const via = params.get("waypoints")?.split("|") || [];
    assert.ok(via.length <= 3);
    points.push(...via, params.get("destination"));
  }
  assert.deepEqual(points, Array.from({length: legs.length + 1}, (_, i) => `${34 + i/100},-121`));
  legs[4].properties.origin_id = "broken";
  assert.equal(dayDirectionsUrls(plan, 1, pointer), null);
  legs[4].properties.origin_id = "s4";
  legs.at(-1).properties.fallback_used = true;
  assert.equal(dayDirectionsUrls(plan, 1, pointer), null);
});

const state = { workspace: captured.workspace, session: { selected_day: 5, proposal: null, accepted_plan_id: original.plan_id } };
const start = source.indexOf("function routeSummaryForPlan(");
const end = source.indexOf("function activeDisplayedPlan(", start);
assert.ok(start >= 0 && end > start);
const functions = new Function("state", "formatMetric", "escapeHtml", "routeNamePair", "durationLabel", "stayDays", `${source.slice(start, end)}\nreturn { routeSummaryForPlan, textualRouteEvidence, textRoutePanelHtml, planPresentationEvidence, planRouteMinutes };`)(
  state, (value) => String(value), (value) => String(value), (leg) => ({ origin: leg.origin_id, destination: leg.destination_id }), durationLabel, stayDays,
);

test("a zero-drive stay needs both checked sides of the same overnight", () => {
  const plan = structuredClone(original);
  // Insert a free day before day 5, keeping the two actual roads.
  for (const {properties: p} of [...plan.stops.features, ...plan.validated_legs.features]) {
    if (p.day >= 5) p.day++;
  }
  for (const {properties: p} of plan.route_path.features) {
    if (p.arrival_day >= 5) p.arrival_day++;
    if (p.departure_day >= 5) p.departure_day++;
  }
  const anchor = stayDays(plan).get(5);
  assert.ok(anchor?.properties.node_id);
  assert.equal(dayDriving(plan).get(5), 0);
  assert.match(functions.textRoutePanelHtml(plan, plan), /Rest day at .*0 min.*No driving today/s);
  assert.equal(dayDirectionsUrls(plan, 5, {accepted_plan_id: plan.plan_id, accepted_plan_content_hash: plan.content_hash}), null);
  for (const tamper of [
    p => p.coverage.complete = false,
    p => p.validated_legs.features.find(leg => leg.properties.day === 6).properties.origin_id = "other_hotel",
    p => p.validated_legs.features.find(leg => leg.properties.day === 6).properties.fallback_used = true,
    p => p.stops.features[0].properties.day = 5,
    p => p.route_path.features.find(f => f.properties.arrival_day === 4 && f.properties.departure_day === 6).properties.content_hash = "stale",
  ]) {
    const invalid = structuredClone(plan);
    tamper(invalid);
    assert.equal(dayDriving(invalid).has(5), false);
  }
});

test("the original route never borrows registered-child eligibility", () => {
  const text = functions.textualRouteEvidence(original, functions.routeSummaryForPlan(original));
  assert.match(text, /Bixby Creek Bridge/);
  assert.doesNotMatch(text, /Eligibility: Eligible repair/i);
  assert.match(text, /Eligibility: Not evaluated/i);
});

test("the route description uses the selected day's own verified leg", () => {
  const copy = structuredClone(original);
  const leg = copy.validated_legs.features.find(row => row.properties.day === 5);
  assert.match(functions.textualRouteEvidence(copy, ""), /Day 5 starts with a verified drive/);
  leg.properties.fallback_used = true;
  assert.match(functions.textualRouteEvidence(copy, ""), /No verified first drive is available for Day 5/);
  assert.match(functions.textRoutePanelHtml(copy, original), /unverified/);
});

test("the original text panel identifies its exact unevaluated plan", () => {
  const html = functions.textRoutePanelHtml(original, original);
  assert.match(html, /Bixby Creek Bridge/);
  assert.doesNotMatch(html, /Proposed route/);
  assert.doesNotMatch(html, /<dt>Eligibility<\/dt><dd>Eligible repair<\/dd>/i);
  assert.match(html, new RegExp(`data-plan-id="${original.plan_id}"`));
  assert.match(html, new RegExp(`data-plan-content-hash="${original.content_hash}"`));
});

test("an unrelated ineligible candidate cannot label the parent evaluated", () => {
  state.session.proposal = { child_plan_id: "plan_unrelated", state: "ineligible", eligibility: "ineligible" };
  const text = functions.textualRouteEvidence(original, functions.routeSummaryForPlan(original));
  assert.match(text, /Eligibility: Not evaluated/i);
});

test("missing plan and mismatched certificate have no invented evaluation", () => {
  assert.equal(functions.planPresentationEvidence(null).eligibility, "Not evaluated");
  const registered = captured.workspace.geography.plans.find((plan) => plan.role === "registered_repair");
  assert.equal(functions.planPresentationEvidence(registered).eligibility, "eligible");
  assert.equal(functions.planPresentationEvidence({ ...registered, content_hash: "other" }).eligibility, "Not evaluated");
});

test("route duration uses the actual seconds and refuses incomplete coverage", () => {
  const expected = original.validated_legs.features.reduce((sum, leg) => sum + leg.properties.duration_s / 60, 0);
  assert.equal(functions.planRouteMinutes(original), expected);
  assert.equal(functions.planRouteMinutes({ ...original, coverage: { complete: false } }), null);
  const invalid = structuredClone(original);
  delete invalid.validated_legs.features[0].properties.duration_s;
  assert.equal(functions.planRouteMinutes(invalid), null);
});

test("metric strip references the displayed parent rather than an unrelated candidate", () => {
  const strip = { dataset: {}, innerHTML: "" };
  const metricStart = source.indexOf("function renderMetrics()");
  const metricEnd = source.indexOf("function evaluatedProposalCompareContext()", metricStart);
  const render = new Function("state", "$", "activeRenderPlan", "planPresentationEvidence", "planRouteMinutes", "formatMetric", "escapeHtml", `${source.slice(metricStart, metricEnd)}\nreturn renderMetrics;`)(
    state, () => strip, () => original, functions.planPresentationEvidence, functions.planRouteMinutes, String, String,
  );
  render();
  assert.equal(strip.dataset.planId, original.plan_id);
  assert.equal(strip.dataset.planContentHash, original.content_hash);
  assert.equal(strip.dataset.evaluationId, "");
  assert.doesNotMatch(strip.innerHTML, /88%/);
  assert.match(strip.innerHTML, /Not evaluated for this plan/);
});

// Controlled assessment inputs exercise the new view contract without changing
// historical evaluator metrics or depending on a native evaluator/provider.
function assessedOriginal() {
  const registered = captured.workspace.geography.plans.find(plan => plan.role === "registered_repair");
  const certificate = structuredClone(captured.workspace.alternative_evidence[registered.plan_id].certificate);
  Object.assign(certificate, {plan_id: original.plan_id, plan_content_hash: original.content_hash,
    certificate_id: "cert_controlled_original", content_hash: "1111111111111111",
    comparison_eligibility: "ineligible", evaluation_status: "FAILED",
    failures: [{code: "source_run_not_found", message: "Original planner provenance is absent from the saved package."},
      {code: "weather_infeasible", message: "Saved weather exceeds the modeled limit."}],
    failure_count: 2, warnings: [], warning_count: 0});
  const assessment = {schema_version: "plan-assessment-v1", plan_id: original.plan_id,
    plan_content_hash: original.content_hash, parent_plan_id: original.plan_id,
    parent_plan_content_hash: original.content_hash,
    context_snapshot_id: certificate.route_validation.context_snapshot_id,
    reference_context_snapshot_id: certificate.route_validation.context_snapshot_id,
    certificate_id: certificate.certificate_id, certificate_content_hash: certificate.content_hash,
    diff_id: "diff_controlled_self", diff_content_hash: "2222222222222222",
    source_scope: "saved_plan_context", certificate,
    weather: {state: "complete", mean: 0.2825, total: 2.26, known_stop_count: 8, stop_count: 8,
      missing_stop_ids: [], reference_mean: 0.2825, mean_change: 0, comparable: true},
    preservation: {preserved_stop_count: 8, reference_stop_count: 8, rate: 1,
      unchanged_day_count: 7, reference_day_count: 7},
    edit_cost: {weighted: 0, change_count: 0, components: []}, content_hash: "3333333333333333"};
  const input = {workspace: {...structuredClone(captured.workspace), plan_assessments: {[original.plan_id]: assessment}},
    session: {selected_day: 5, proposal: null, accepted_plan_id: original.plan_id}, route: "/app/itinerary"};
  const facts = new Function("state", "formatMetric", "escapeHtml", "routeNamePair",
    `${source.slice(start, end)}; return planPresentationEvidence;`)(input, String, String, () => ({}));
  const strip = {dataset: {}, innerHTML: ""};
  const metricCode = source.slice(source.indexOf("function renderMetrics()"), source.indexOf("function evaluatedProposalCompareContext()"));
  const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  const render = new Function("state", "$", "activeRenderPlan", "planPresentationEvidence", "planRouteMinutes", "formatMetric", "escapeHtml",
    `${metricCode}; return renderMetrics;`)(input, () => strip, () => original, facts, functions.planRouteMinutes, String, escape);
  return {assessment, input, facts: () => facts(original), render: () => {render(); return strip.innerHTML;}, strip};
}

test("assessed original shows actual exposure and zero edits alongside both genuine failures", () => {
  const h = assessedOriginal(), html = h.render();
  assert.match(html, /Weather exposure<\/span><strong>0\.2825<\/strong>/);
  assert.match(html, /8\/8 stops · complete saved context/);
  assert.match(html, /100%<\/strong><small>8\/8 parent stops retained/);
  assert.match(html, /0 points<\/strong><small>0 recorded changes/);
  assert.match(html, /Certificate<\/span><strong>Failed<\/strong>/);
  assert.match(html, /2 failures · 0 warnings/);
  assert.match(html, /source run not found.*Original planner provenance/);
  assert.match(html, /weather infeasible.*modeled limit/);
  assert.match(html, /not a probability or current forecast/);
  assert.match(html, /own comparison baseline/);
  assert.match(html, /Stop retention does not mean order, duration, role/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.equal(h.strip.dataset.assessmentHash, h.assessment.content_hash);
});

test("genuine numeric zero and signed negative changes survive assessment rendering", () => {
  const h = assessedOriginal();
  Object.assign(h.assessment.weather, {mean: 0, total: 0, reference_mean: 0, mean_change: 0});
  assert.match(h.render(), /Weather exposure<\/span><strong>0<\/strong>/);
  assert.match(h.render(), /Mean change: 0 vs saved parent mean 0/);
  Object.assign(h.assessment.weather, {mean: 0.1975, total: 1.58, reference_mean: 0.2825, mean_change: -0.085});
  assert.match(h.render(), /Mean change: -0\.085 vs saved parent mean 0\.2825/);
  Object.assign(h.assessment.weather, {reference_mean: 0.1, mean_change: 0.0975});
  assert.match(h.render(), /Mean change: \+0\.0975/);
});

test("partial and absent saved weather stay unknown rather than becoming zero or a comparable change", () => {
  const h = assessedOriginal();
  Object.assign(h.assessment.weather, {state: "partial", mean: null, total: null, known_stop_count: 7,
    missing_stop_ids: ["unknown_stop"], comparable: false, mean_change: null});
  assert.match(h.render(), /7\/8 stops · partial saved context/);
  assert.equal(h.facts().assessment, h.assessment, "incomplete weather does not discard preservation, cost, or certificate evidence");
  assert.match(h.render(), /100%<\/strong><small>8\/8 parent stops retained/);
  assert.match(h.render(), /0 points/);
  assert.match(h.render(), /No mean is computed until every stop has a saved value; missing data is not zero/);
  assert.match(h.render(), /Weather exposure<\/span><strong>Unavailable<\/strong>/);
  assert.match(h.render(), /Missing saved exposure: unknown stop/);
  assert.doesNotMatch(h.render(), /Mean change: [+-]?\d/);
  Object.assign(h.assessment.weather, {state: "unavailable", mean: null, total: null, known_stop_count: 0,
    reference_mean: null, missing_stop_ids: Array.from({length: 8}, (_, index) => `missing_${index}`)});
  assert.match(h.render(), /Weather exposure<\/span><strong>Unavailable<\/strong>/);
  assert.match(h.render(), /0\/8 stops · unavailable saved context/);
  assert.match(h.render(), /no zero is inferred/);
  Object.assign(h.assessment.preservation, {preserved_stop_count: 0, reference_stop_count: 0, rate: null});
  assert.match(h.render(), /Stop preservation<\/span><strong>Unavailable<\/strong>/);
});

test("missing and crossed assessments retain legacy ownership with metric-specific missing reasons", () => {
  const h = assessedOriginal();
  h.assessment.plan_content_hash = "crossed";
  assert.equal(h.facts().assessment, null);
  assert.match(h.render(), /Assessment identity or accounting does not match this plan/);
  assert.doesNotMatch(h.render(), /0\.2825|100%/);
  delete h.input.workspace.plan_assessments[original.plan_id];
  assert.match(h.render(), /No exact independent evaluation is available for this plan/);
  assert.equal(h.strip.dataset.evaluationId, "");
  assert.equal(h.strip.dataset.assessmentHash, "");
});

test("assessment findings are text and native disclosures retain a 44px keyboard target", () => {
  const h = assessedOriginal();
  h.assessment.certificate.failures[0].message = '<img src="x" onerror="run()">';
  assert.match(h.render(), /&lt;img/);
  assert.doesNotMatch(h.render(), /<img/);
  const css = readFileSync(new URL("../../src/itinerary_system/product_app/static/css/app.css", import.meta.url), "utf8");
  assert.match(css, /\.metric-details > summary \{[^}]*min-height: 44px/);
  assert.match(css, /\.metric-details > summary:focus-visible/);
});

test("a day with missing or mismatched road evidence has no total, unlike a recorded zero", () => {
  const leg = (day, seconds) => ({properties: {day, duration_s: seconds, plan_id: "p", road_validated: true, fallback_used: false}});
  const legs = [leg(1, 1540), leg(1, 2060), leg(2, 0), leg(3, 480), leg(4, null), leg(4, 180), leg(5, 120)];
  legs.at(-1).properties.plan_id = "other";
  const totals = dayDriving({plan_id: "p", validated_legs: {features: legs}, gaps: {features: [{properties: {day: 3}}]}});
  assert.deepEqual([...totals.values()], [60, 0, null, null, null]);
  assert.deepEqual([60, 0, null, 95.7].map(durationLabel), ["1 h", "0 min", "Unavailable", "1 h 36 min"]);
});

test("trip comparison rejects a crossed plan or version and leaves missing metrics unknown", () => {
  const parent = {plan_id: "p", content_hash: "a", minutes: 123};
  const child = {plan_id: "q", content_hash: "b", minutes: 94};
  const assessment = {parent_plan_id: "p", parent_plan_content_hash: "a", plan_id: "q", plan_content_hash: "b",
    weather: {comparable: false, mean: 0}, preservation: {preserved_stop_count: 7, reference_stop_count: 8}};
  const difference = record => tripDifference(parent, child, record, p => p.minutes);
  assert.equal(difference(assessment).minutes, -29);
  assert.equal(difference(assessment).weather, null);
  child.minutes = null;
  assert.equal(difference(assessment).minutes, null);
  for (const key of ["parent_plan_id", "parent_plan_content_hash", "plan_id", "plan_content_hash"]) {
    assert.equal(difference({...assessment, [key]: "stale"}), null);
  }
});

test("only a unique registered weather swap on the unchanged current trip offers a preview", () => {
  const candidate = {child_plan_id: "q", replaces_stop_id: "old", candidate_id: "new"};
  const workspace = {
    accepted_plan_pointer: {accepted_plan_id: "p", accepted_plan_content_hash: "a"}, issue: {targets: ["Bridge"]},
    draft_capabilities: {operations: {replace_nearby: {preview_executable: true}}, candidate_choices: [candidate]},
  };
  const difference = {
    removed: [{day: 5, stop_id: "old", name: "Bridge", inspector_metadata: {weather_feasible: false}}],
    added: [{day: 5, stop_id: "new"}],
  };
  const choice = extra => weatherReplacement(workspace, {accepted_plan_id: "p", draft: [], ...extra},
    {plan_id: "p", content_hash: "a"}, {plan_id: "q"}, difference);
  assert.equal(choice(), candidate);
  assert.equal(choice({draft: [{}]}), null);
  assert.equal(choice({proposal: {}}), null);
  assert.equal(choice({accepted_plan_id: "other"}), null);
  workspace.accepted_plan_pointer.accepted_plan_id = "foreign";
  assert.equal(choice(), null);
  workspace.accepted_plan_pointer.accepted_plan_id = "p";
  workspace.draft_capabilities.candidate_choices.push(candidate);
  assert.equal(choice(), null);
  workspace.draft_capabilities.candidate_choices.pop();
  difference.added[0].day++;
  assert.equal(choice(), null);
  difference.added[0].day--;
  difference.removed[0].inspector_metadata.weather_feasible = null;
  assert.equal(choice(), null);
});
