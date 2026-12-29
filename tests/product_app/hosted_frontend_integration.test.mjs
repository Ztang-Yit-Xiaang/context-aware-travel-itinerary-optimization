import { browserModule, browserCode, declarations } from "./client-source.mjs";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {createDeploymentClient} from "../../src/itinerary_system/product_app/static/js/deployment-client.js";
import {createForecast} from "../../src/itinerary_system/product_app/static/js/trip-forecast.js";
import {connectStory, tripStory} from "../../src/itinerary_system/product_app/static/js/trip-story.js";
import {dayDriving, durationLabel, stayDays} from "../../src/itinerary_system/product_app/static/js/trip-summary.js";

const source = browserCode("acceptance", "client-api", "controls", "day-actions", "edit-controls", "edit-labels", "itinerary", "plan-view", "session-startup", "trip-checks");
const html = readFileSync(new URL("../../src/itinerary_system/product_app/static/index.html", import.meta.url), "utf8");
const config = {api_origin: "https://api.example.test", supabase_url: "https://project.supabase.co",
  supabase_publishable_key: "sb_publishable_test", static_frontend: true};
const accessToken = [{alg: "HS256"}, {role: "authenticated", sub: "owner", iss: `${config.supabase_url}/auth/v1`, exp: 1900000000}, "signature"]
  .map(value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")).join(".");

function extract(name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  const tail = source.slice(start);
  const next = tail.slice(1).search(/\n(?:async )?function \w+\(/);
  return next < 0 ? tail : tail.slice(0, next + 1);
}

function load(name, context) {
  if (name === "renderEvidence") context = {connectStory, tripStory, readableRouteAnchor: String, ...context};
  const checks = name === "renderEvidence" ? extract("visitChecksHtml") : "";
  return new Function(...Object.keys(context), `${extract("drivingAccessNote")}\n${checks}\n${extract(name)}\nreturn ${name};`)(...Object.values(context));
}

test("Trip checks show a verified airport transfer after its only visit moves", () => {
  const render = load("visitChecksHtml", {escapeHtml: String, readableRouteAnchor: id => id, dayDriving, durationLabel, stayDays});
  const plan = {plan_id: "p", content_hash: "hash", route_path: {features: []},
    stops: {features: [{properties: {day: 1, stop_id: "a", name: "Bridge"}}]},
    coverage: {complete: true, gap_count: 0, required_leg_count: 1, road_validated_leg_count: 1},
    validated_legs: {features: [{properties: {plan_id: "p", content_hash: "hash", day: 2,
      origin_id: "hotel", destination_id: "SFO", leg_index: 1, road_validated: true, fallback_used: false,
      duration_s: 1620}}]}, gaps: {features: []}};
  assert.match(render(plan), /Day 2 · Transfer day[\s\S]*27 min driving[\s\S]*No visits[\s\S]*SFO/);
  for (const changes of [{fallback_used: true}, {road_validated: false}, {content_hash: "another"}, {duration_s: null}]) {
    const other = structuredClone(plan);
    Object.assign(other.validated_legs.features[0].properties, changes);
    assert.doesNotMatch(render(other), /Transfer day|Rest day/);
  }
});

test("The checked map slot identifies a skipped neighbor before the combined preview", () => {
  const state = {session: {selected_day: 5, draft: [{type: "remove_stop", target: "bixby"}]}};
  const describe = load("insertionSlotLabel", {state, acceptedPlan: () => ({}), findRouteLeg: () => null,
    stopNameForId: () => "Bixby", routeNamePair: () => ({origin: "Hotel", destination: "Bixby"})});
  const preview = {affected_route_legs: [{origin_id: "hotel"}, {destination_id: "bixby"}]};
  assert.match(describe(preview), /Day 5.*check the new connection without Bixby/);
  state.session.draft = [];
  assert.equal(describe(preview), "between Hotel and Bixby");
});

test("Sign out is initially hidden, hosted-only, and returns to the itinerary after clearing auth", async () => {
  assert.match(html, /<button[^>]*id="hosted-sign-out"[^>]*hidden[^>]*>Sign out<\/button>/);
  assert.match(browserModule("client-api"), /import \{[^}]*productFetch as fetch[^}]*\} from "\.\/deployment-client\.js"/);
  assert.match(browserModule("controls"), /import \{[^}]*signOutHosted[^}]*\} from "\.\/deployment-client\.js"/);
  const start = source.indexOf("function bindEvents()");
  const end = source.indexOf('  $$("[data-route]")', start);
  assert.ok(start >= 0 && end > start);
  const binding = `${source.slice(start, end)}\n};return bindEvents;`;
  for (const deployment of [undefined, null, config]) {
    const events = [];
    const button = {hidden: true, addEventListener(event, callback) { assert.equal(event, "click"); this.click = callback; }};
    const location = new URL("https://owner.github.io/repo/?view=evidence");
    const client = createDeploymentClient({config: deployment, location});
    const bind = new Function("window", "$", "signOutHosted", "location", "history", "appRouteUrl", binding)(
      {PRODUCT_DEPLOYMENT: deployment}, selector => { assert.equal(selector, "#hosted-sign-out"); return button; },
      () => events.push("clear hosted auth"), {reload: () => events.push("reload")},
      {replaceState: (_, title, url) => {
        assert.deepEqual(events, ["clear hosted auth"]);
        location.href = new URL(url, location).href;
      }},
      client.appRouteUrl);
    bind();
    assert.equal(button.hidden, deployment == null);
    if (deployment) {
      await button.click();
      assert.deepEqual(events, ["clear hosted auth", "reload"]);
      assert.equal(location.href, "https://owner.github.io/repo/");
    }
    else { assert.equal(button.click, undefined); assert.deepEqual(events, []); }
  }
});

test("day controls only open a visit on the same saved plan after the selection is confirmed", async () => {
  const plan = {plan_id:"active",content_hash:"v1", stops:{features:[
    {properties:{day:3,stop_id:"visit",name:"Museum",visit_duration_minutes:60}},
    {properties:{day:3,stop_id:"fixed",name:"Hotel"}},
    {properties:{day:1,stop_id:"old",name:"Old stop"}},
  ]}};
  const state = {session:{selected_day:3, accepted_plan_id:"active", draft:[]}, navigationRevision:4,
    mapInteraction:{selectionKind:"stop", selectedStopPlanId:"previous"},
    workspace:{draft_capabilities:{parent_targets:["visit","old"]}}};
  const display = load("dayActionsHtml",{state,escapeHtml:String,dayDriving:()=>new Map(),durationLabel:String,
    skipVisitButton:()=>"",savedDriveLink:()=>""});
  assert.deepEqual([...display(plan,3).matchAll(/data-day-edit-time="([^"]+)"/g)].map(m=>m[1]),["visit"]);
  let current = plan, selections = 0, opened = [];
  const edit = load("editVisitTime",{state, activeRenderPlan:()=>current, pendingSelection:null,
    selectMapStop:async patch=>{selections++; state.session.selected_stop_id = patch.selected_stop_id; return true},
    openMapEdit:section=>opened.push(section)});
  for (const id of ["fixed","old","unknown"]) await edit(plan,id);
  assert.equal(selections,0);
  const superseded = edit(plan,"visit");
  current = {...plan,content_hash:"v2"};
  await superseded;
  assert.deepEqual(opened,[]);
  current = plan;
  await edit(plan,"visit");
  assert.deepEqual(opened,["time"]);
  assert.equal(selections,2);
  state.mapInteraction.selectedStopPlanId = "active";
  await edit(plan,"visit");
  assert.equal(selections,2, "reopening the confirmed stop avoids another selection request");
  assert.deepEqual(opened,["time","time"]);
  state.workspaceConflict = true;
  await edit(plan,"visit");
  assert.deepEqual(opened,["time","time"]);
  state.workspaceConflict = false;
  state.session.draft = [{type:"set_stop_day"}];
  await edit(plan,"visit");
  assert.deepEqual(opened,["time","time"]);
  assert.equal(selections,2);
});

test("an empty editor after saving has no false outage, but a failed draft check stays visible", () => {
  const state = {session:{draft:[]},typedImpact:{status:"idle",response:null}};
  const impact = load("typedImpactSummaryHtml",{state,escapeHtml:String});
  assert.match(impact(),/active draft is empty/);
  assert.doesNotMatch(impact(),/unavailable|Retry/);
  state.typedImpact.status = "failed";
  assert.match(impact(),/Draft impact unavailable.*Retry/s);
});

test("the edit dialog exposes route preview outside more options and still gates it on current checks", () => {
  const dialog = html.split('id="map-edit-dialog"')[1].split("</dialog>")[0];
  assert.ok(dialog.lastIndexOf("</details>") < dialog.indexOf('id="draft-preview"'));
  const controls = {"#draft-preview":{}, "#draft-undo":{}, "#edit-status":{}};
  const session = {revision:2, draft:[{type:"set_stop_duration", parameters:{duration:{mode:"exact", preferred_minutes:90}}}]};
  const response = {session_revision:1, summary:{can_run_evaluated_preview:true}};
  const state = {session, typedImpact:{status:"ready", response}, previewRuntime:{status:"PARENT_RENDERED"}};
  const render = load("renderEditReview", {state, $:s=>controls[s],
    hasRouteCheckedOnlyDraft:()=>false, canRunEvaluatedPreview:load("canRunEvaluatedPreview",{state})});
  render();
  assert.equal(controls["#draft-preview"].disabled, true);
  response.session_revision = 2;
  render();
  assert.equal(controls["#draft-preview"].disabled, false);
  assert.match(controls["#edit-status"].textContent, /90 min visit.*Ready to preview/);
  state.undoPending = true;
  render();
  assert.equal(controls["#draft-preview"].disabled, true);
  assert.equal(controls["#draft-undo"].disabled, true);
  state.undoPending = false;
  session.draft = [];
  render();
  assert.equal(controls["#draft-preview"].disabled, true);
  assert.equal(controls["#edit-status"].textContent, "");
});

test("a confirmed waypoint needs a complete, current impact check before route preview", () => {
  const controls = {"#draft-preview":{}, "#draft-undo":{}, "#edit-status":{}};
  const session = {revision:4, draft:[{type:"add_custom_waypoint"}]};
  const response = {session_revision:4, summary:{can_run_evaluated_preview:false}};
  const state = {session, typedImpact:{status:"ready", response}, previewRuntime:{status:"PARENT_RENDERED"}};
  const canRunEvaluatedPreview = load("canRunEvaluatedPreview", {state});
  const hasRouteCheckedOnlyDraft = load("hasRouteCheckedOnlyDraft", {state, canRunEvaluatedPreview,
    MAP_DRAFT_OPERATION_TYPES:new Set(["add_custom_waypoint"])});
  const render = load("renderEditReview", {state, $:s=>controls[s], hasRouteCheckedOnlyDraft,
    canRunEvaluatedPreview, operationDisplayName:load("operationDisplayName", {})});
  render();
  assert.equal(hasRouteCheckedOnlyDraft(), true);
  assert.equal(controls["#draft-preview"].disabled, true);
  assert.doesNotMatch(controls["#edit-status"].textContent, /Ready to preview/);
  state.typedImpact.status = "loading";
  response.summary.can_run_evaluated_preview = true;
  render();
  assert.equal(controls["#draft-preview"].disabled, true);
  state.typedImpact.status = "ready";
  render();
  assert.equal(controls["#draft-preview"].disabled, false);
  session.revision++;
  render();
  assert.equal(controls["#draft-preview"].disabled, true);
});

test("Trip checks attributes an evening wait only to the day of the visit", () => {
  const js = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/trip-forecast.js", import.meta.url), "utf8");
  const timeCheck = new Function(js.slice(js.indexOf("function timeCheck"), js.indexOf("export function createForecast"))
    + ";return timeCheck;")();
  const base = {visit_days: {church:1, science:2}, web_visits:[{worship:{day:1, evening:true}}],
    day_time_limit:360, overnight_ids:["zephyr"]};
  const timing = {active:256, drive:180};
  const next = timeCheck({base:{...base, indoor_id:"science"}, timing});
  assert.match(next, /Day 2 .*256 of 360 min.*104 min left/);
  assert.doesNotMatch(next, /evening|18:00/i);
  assert.match(timeCheck({base:{...base, timed_id:"church", day_time_limit:null},
    timing:{active:577,drive:54}}), /Day 1 .*577 min.*evening waits/);
});

test("a direct edit uses its own checked days in review, itinerary and Trip checks", async (t) => {
  const plan = {plan_id:"child", content_hash:"hash"};
  const budget = {base:{day_time_limit:420, overnight_ids:["a","b","c"]}, checked_days:[
    {day:2, drive:80, active:170, evening:false, extra:5}, {day:3, drive:292, active:413, evening:false},
  ]};
  const assessment = {plan_id:"child", plan_content_hash:"hash", certificate:{eligible:true}, day_budget:budget};
  const proposal = {state:"eligible", child_plan_id:"child", child_plan_content_hash:"hash",
    parent_plan_id:"parent", parent_plan_content_hash:"old", repair:{plan_assessment:assessment}};
  const session = {session_id:"s", proposal, accepted_plan_id:"parent", selected_day:3, draft:[]};
  const workspace = {accepted_plan_pointer:{accepted_plan_id:"parent", accepted_plan_content_hash:"old"},
    draft_capabilities:{operations:{replan_trip:{accepted_profile:{end_city:"Los Angeles"}}}}};
  const state = {session, workspace, previewRuntime:{status:"READY"}, route:"/app/itinerary"};
  const summary = {}, time = {};
  const evidence = {dataset:{evidencePlanId:"child"}, querySelector:()=>summary, querySelectorAll:()=>[]};
  const rail = {dataset:{},clientHeight:460,scrollHeight:800,scrollTop:0,getBoundingClientRect:()=>({top:70,bottom:530})};
  const card = {dataset:{day:"3"}, querySelector:s=>s===".day-budget" ? time : null,
    closest:()=>rail,getBoundingClientRect:()=>({top:520,bottom:650})};
  const element = {close(){}, classList:{toggle(){}}};
  const forecast = createForecast({state, getPlan:()=>plan, escapeHtml:String,
    api:async()=>({plan_id:"child", departure_date:null, status:"undated", edited:true}),
    $:s=>s.startsWith(".route-view") ? evidence : element, $$:s=>s===".day-card" ? [card] : []});
  t.after(() => {
    state.workspaceSyncPending = true;
    return forecast.update();
  });
  await forecast.update();
  const checked = /Day 2 .*170 of 420 min.*5 min.*outside.*Day 3 .*413 of 420 min.*7 min left.*overnight stops fixed/s;
  assert.match(forecast.timingForPreview(), checked);
  assert.match(summary.innerHTML, checked);
  assert.match(time.textContent, /^7 min left/);
  assert.equal(rail.scrollTop,128);
  rail.scrollTop=0;
  await forecast.update(true);
  assert.equal(rail.scrollTop,0,"A weather refresh should not move a list the traveler has scrolled");
  proposal.child_plan_content_hash = "stale";
  assert.equal(forecast.timingForPreview(), "");
  proposal.child_plan_content_hash = "hash";
  session.accepted_plan_id = "child";
  session.proposal = null;
  workspace.plan_assessments = {child:assessment};
  summary.innerHTML = "";
  await forecast.update();
  assert.equal(forecast.timingForPreview(), "");
  assert.match(summary.innerHTML, checked);
});

test("save and Trip checks show only the matching day budget before a forecast resolves", async () => {
  const plan = {plan_id:"trip", content_hash:"new"};
  const base = {timed_id:"museum", visit_days:{museum:3}, overnight_ids:["a","b","c"],
    end_city:"Los Angeles", day_time_limit:420};
  const assessment = {plan_id:"trip", plan_content_hash:"new", certificate:{eligible:true},
    day_budget:{base, timing:{drive:296, active:386}}};
  const proposal = {state:"eligible", child_plan_id:"trip", child_plan_content_hash:"new",
    runtime_execution:{planning_bundle:{parameters:base}}, repair:{plan_assessment:assessment}};
  const session = {session_id:"s", accepted_plan_id:"old", proposal, draft:[]};
  const workspace = {draft_capabilities:{operations:{replan_trip:{accepted_profile:base}}}};
  const state = {session, workspace, previewRuntime:{status:"READY"}};
  const box = {};
  const evidence = {dataset:{evidencePlanId:"trip"}, querySelector:()=>box, querySelectorAll:()=>[]};
  const element = {close(){}, classList:{toggle(){}}};
  const requests = [];
  const api = async (_url, {signal}) => new Promise((_resolve, reject) => {
    requests.push(signal);
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  const forecast = createForecast({state, api, getPlan:()=>plan, escapeHtml:String,
    $:s=>s.startsWith(".route-view") ? evidence : element, $$:()=>[]});
  const expected = /Day 3 · 296 min driving · 386 of 420 min.*34 min left.*overnight stops fixed/;
  assert.match(forecast.timingForPreview(), expected);
  assessment.plan_content_hash = "other";
  assert.equal(forecast.timingForPreview(), "");
  assessment.plan_content_hash = "new";
  assessment.certificate.eligible = false;
  assert.equal(forecast.timingForPreview(), "");
  assessment.certificate.eligible = true;
  const pending = forecast.update();
  assert.match(box.innerHTML, expected);
  await forecast.preferencesChanged();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].aborted, false);
  session.accepted_plan_id = "trip";
  session.proposal = null;
  workspace.plan_assessments = {trip:assessment};
  box.innerHTML = "";
  await forecast.update();
  assert.equal(forecast.timingForPreview(), "");
  assert.match(box.innerHTML, expected);
  base.departure_date = "2027-01-02";
  const dated = forecast.update();
  assert.equal(requests.length, 2);
  const reranked = forecast.preferencesChanged();
  assert.equal(requests.length, 3);
  assert.equal(requests[1].aborted, true);
  session.accepted_plan_id = "old";
  await forecast.update();
  await Promise.all([pending, dated, reranked]);
  assert.equal(forecast.timingForPreview(), "");
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} evidence download fetches the exact selected ZIP and cleans up the blob URL`, async () => {
    const calls = [], notices = [], urls = [], revoked = [], timers = [], downloads = [];
    const state = {clientBuildId: "build-id", token: "workspace-token", session: {draft: ["protected"]}};
    const client = createDeploymentClient({config: hosted ? config : null, location: new URL("https://owner.github.io/repo/"),
      now: () => 1800000000000,
      storage: {getItem: () => JSON.stringify({access_token: accessToken, refresh_token: "refresh"})},
      fetch: async (input, options) => { calls.push({input, options}); return new Response("zip-bytes", {headers: {"Content-Type": "application/zip"}}); }});
    const anchor = {click() { downloads.push({href: this.href, filename: this.download}); }, remove() { this.removed = true; }};
    const download = load("downloadEvidenceBundle", {state, fetch: client.productFetch,
      URL: {createObjectURL(blob) { urls.push(blob); return "blob:download"; }, revokeObjectURL: value => revoked.push(value)},
      document: {createElement(tag) { assert.equal(tag, "a"); return anchor; }, body: {append: node => assert.equal(node, anchor)}},
      setTimeout: (callback, delay) => timers.push({callback, delay}),
      toast: (...args) => notices.push(args), isBuildMismatch: () => false, renderBuildRecovery() { assert.fail(); }});
    const button = {disabled: false};
    const promise = download("run one", "plan&two", button);
    assert.equal(button.disabled, true);
    await download("run one", "plan&two", button);
    await promise;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, `${hosted ? config.api_origin : ""}/api/runs/run%20one/evidence-bundle?plan_id=plan%26two`);
    const headers = new Headers(calls[0].options.headers);
    assert.equal(headers.get("x-product-build-id"), "build-id");
    assert.equal(headers.get("x-session-token"), "workspace-token");
    assert.equal(headers.get("authorization"), hosted ? `Bearer ${accessToken}` : null);
    assert.equal(await urls[0].text(), "zip-bytes");
    assert.deepEqual(downloads, [{href: "blob:download", filename: "run_one-plan_two-evidence.zip"}]);
    assert.equal(anchor.removed, true);
    assert.equal(button.disabled, false);
    assert.deepEqual(notices, []);
    assert.equal(timers.length, 1);
    timers[0].callback();
    assert.deepEqual(revoked, ["blob:download"]);
    assert.deepEqual(state.session.draft, ["protected"]);
  });
}

test("failed evidence downloads never produce a file or retry and retain workspace state", async () => {
  for (const failure of [401, 403, 409, 500, "network", "body"]) {
    let requests = 0, recovery = null;
    const notices = [];
    const state = {clientBuildId: "build", token: "workspace", session: {draft: ["protected"]}};
    const download = load("downloadEvidenceBundle", {state, fetch: async () => {
      requests++;
      if (failure === "network") throw new Error("private diagnostic");
      if (failure === "body") return {ok: true, blob() { throw new Error("read failed"); }};
      return new Response(JSON.stringify({detail: "product_client_build_mismatch"}), {status: failure, headers: {"content-type": "application/json"}});
    }, URL: {createObjectURL() { assert.fail("Do not download an error"); }}, document: {},
    toast: (...args) => notices.push(args), isBuildMismatch: code => failure === 409 && code === "product_client_build_mismatch",
    renderBuildRecovery: code => { recovery = code; }});
    const button = {disabled: false};
    await download("run", "plan", button);
    assert.equal(requests, 1);
    assert.equal(button.disabled, false);
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0][0], /private diagnostic|read failed/);
    assert.equal(recovery, failure === 409 ? "product_client_build_mismatch" : null);
    assert.deepEqual(state, {clientBuildId: "build", token: "workspace", session: {draft: ["protected"]}});
  }
});

test("Evidence binds the displayed selected artifact to a button; previews and accepted evidence keep their existing flow", async () => {
  for (const scope of ["selected_option", "preview", "accepted", "unavailable"]) {
    const listeners = new Map(), calls = [];
    const content = {innerHTML: ""};
    const button = {addEventListener: (event, callback) => listeners.set(event, callback)};
    const state = {session: {run_id: "displayed-run", selected_alternative_id: "selected"}, workspace: {}};
    const render = load("renderEvidence", {state, evidencePresentationContext: () => scope === "selected_option" ? null : {scope},
      resolveCompareSelection: () => ({state: scope === "unavailable" ? "unavailable" : "selected", evidenceExact: true,
        option: {plan_id: "displayed-plan"}, plan: {plan_id: "displayed-plan", content_hash: "hash"}, evidence: {}}),
      routeSummaryForPlan: () => "Route evidence", objectDl: () => "", escapeHtml: String, navigate() {},
      $: selector => selector === "#workspace-content" ? content : selector === "#evidence-download"
        ? content.innerHTML.includes('id="evidence-download"') ? button : null : {addEventListener() {}},
      downloadEvidenceBundle: (...args) => calls.push(args)});
    render();
    assert.doesNotMatch(content.innerHTML, /href=["']\/api\//);
    if (scope === "selected_option") {
      assert.match(content.innerHTML, /<button[^>]*id="evidence-download"[^>]*type="button"/);
      state.session.run_id = "new-run";
      await listeners.get("click")({currentTarget: button});
      assert.deepEqual(calls, [["displayed-run", "displayed-plan", button]]);
    } else assert.equal(listeners.size, 0);
  }
});

test("Evidence success styling requires an actual passed status, not certificate existence", () => {
  for (const status of ["PASSED", "PASSED_WITH_WARNINGS", "FAILED", null]) {
    const content = {innerHTML: ""};
    const certificate = status ? {evaluation_status: status, comparison_eligibility: status === "FAILED" ? "ineligible" : "eligible",
      failure_count: status === "FAILED" ? 2 : 0, warning_count: status === "PASSED_WITH_WARNINGS" ? 1 : 0} : null;
    const render = load("renderEvidence", {
      state: {session: {}, workspace: {}}, evidencePresentationContext: () => ({scope: "accepted"}),
      resolveCompareSelection: () => ({state: "selected", evidenceExact: true, option: {plan_id: "accepted"},
        plan: {plan_id: "accepted", content_hash: "exact"}, evidence: {certificate}}),
      routeSummaryForPlan: () => "Saved route", objectDl: () => "", escapeHtml: String, navigate() {},
      $: selector => selector === "#workspace-content" ? content : selector === "#evidence-download" ? null : {addEventListener() {}},
    });
    render();
    const expectedClass = status === "PASSED" ? "success" : "warning";
    assert.match(content.innerHTML, new RegExp(`status-pill ${expectedClass}">${status || "Certificate unavailable"}`));
    if (status !== "PASSED") assert.doesNotMatch(content.innerHTML, /status-pill success/);
  }
});

test("Evidence renders exact assessment meaning and withholds crossed or missing preview assessments", () => {
  const binder = new Function(`${extract("boundPlanAssessment")};return boundPlanAssessment;`)();
  const plan = {plan_id: "selected", content_hash: "1111111111111111"};
  const certificate = {plan_id: plan.plan_id, plan_content_hash: plan.content_hash,
    certificate_id: "certificate", content_hash: "2222222222222222", evaluation_status: "PASSED_WITH_WARNINGS",
    comparison_eligibility: "eligible", failure_count: 0, failures: [], warning_count: 1,
    warnings: [{code: "opening_window_evidence_missing", message: "Opening hours unavailable."}],
    route_validation: {context_snapshot_id: "saved-context"}, metrics: {legacy_metric: 7}};
  const diff = {diff_id: "diff", child_plan_id: plan.plan_id, parent_plan_id: "parent", weighted_edit_cost: 6};
  const assessment = {schema_version: "plan-assessment-v1", plan_id: plan.plan_id, plan_content_hash: plan.content_hash,
    parent_plan_id: "parent", parent_plan_content_hash: "3333333333333333", context_snapshot_id: "saved-context",
    reference_context_snapshot_id: "saved-context", certificate_id: certificate.certificate_id,
    certificate_content_hash: certificate.content_hash, diff_id: diff.diff_id, diff_content_hash: "4444444444444444",
    source_scope: "saved_plan_context", certificate, content_hash: "5555555555555555",
    weather: {state: "complete", mean: 0.1975, total: 1.58, known_stop_count: 8, stop_count: 8,
      missing_stop_ids: [], reference_mean: 0.2825, mean_change: -0.085, comparable: true,
      reference_known_stop_count: 8, reference_stop_count: 8},
    preservation: {preserved_stop_count: 7, reference_stop_count: 8, rate: 0.875, unchanged_day_count: 6, reference_day_count: 7},
    edit_cost: {weighted: 6, change_count: 3, components: [{kind: "road_changes", count: 3, cost: 6}]}};
  for (const scope of ["accepted", "preview"]) {
    const raw = structuredClone(assessment), content = {innerHTML: ""};
    const proposal = {child_plan_id: plan.plan_id, child_plan_content_hash: plan.content_hash,
      parent_plan_id: raw.parent_plan_id, parent_plan_content_hash: raw.parent_plan_content_hash,
      certificate_id: raw.certificate_id, certificate_content_hash: raw.certificate_content_hash,
      diff_id: raw.diff_id, diff_content_hash: raw.diff_content_hash, repair: {plan_assessment: raw}};
    const state = {workspace: {plan_assessments: {[plan.plan_id]: structuredClone(assessment)}}, session: {proposal}};
    const render = load("renderEvidence", {state, evidencePresentationContext: () => ({scope}),
      resolveCompareSelection: () => ({state: "selected", evidenceExact: true, option: {plan_id: plan.plan_id},
        plan, evidence: {certificate, diff}}), boundPlanAssessment: binder, formatMetric: String,
      routeSummaryForPlan: () => "Saved route", objectDl: () => "legacy metric values", escapeHtml: String, navigate() {},
      $: selector => selector === "#workspace-content" ? content : selector === "#evidence-download" ? null : {addEventListener() {}},
    });
    const selectedRaw = scope === "preview" ? raw : state.workspace.plan_assessments[plan.plan_id];
    render();
    assert.match(content.innerHTML, /Weather exposure<\/dt><dd>0\.1975 · 8\/8 stops/);
    assert.match(content.innerHTML, /-0\.085 vs parent mean 0\.2825/);
    assert.match(content.innerHTML, /7\/8 parent stops · 88%/);
    assert.match(content.innerHTML, /6 points · 3 recorded changes/);
    assert.match(content.innerHTML, /not a probability or current forecast/);
    assert.match(content.innerHTML, /road changes: 3 changes · 6 points/);
    assert.match(content.innerHTML, /status-pill warning">PASSED_WITH_WARNINGS/);
    assert.match(content.innerHTML, /Evaluator certificate metrics/);
    selectedRaw.reference_context_snapshot_id = "different-saved-context";
    render();
    assert.match(content.innerHTML, /Assessment identity or accounting does not match/);
    assert.doesNotMatch(content.innerHTML, /Exposure mean change<\/dt>|-0\.085/,
      "consistent arithmetic cannot expose a change across saved contexts");
    selectedRaw.reference_context_snapshot_id = selectedRaw.context_snapshot_id;
    Object.assign(selectedRaw.weather, {state: "partial", mean: null, total: null, known_stop_count: 7,
      missing_stop_ids: ["unknown"], comparable: false, mean_change: null});
    render();
    assert.match(content.innerHTML, /Weather exposure<\/dt><dd>Unavailable · 7\/8 stops · partial/);
    assert.match(content.innerHTML, /7\/8 parent stops · 88%/);
    selectedRaw.certificate_content_hash = "9999999999999999";
    render();
    assert.match(content.innerHTML, /Assessment identity or accounting does not match/);
    assert.doesNotMatch(content.innerHTML, /Weather exposure<\/dt>/);
    if (scope === "preview") {
      delete proposal.repair.plan_assessment;
      render();
      assert.match(content.innerHTML, /No assessment is supplied/);
      assert.doesNotMatch(content.innerHTML, /Weather exposure<\/dt>/);
    }
  }
});

test("startup failure preserves the accessible sign-in form already mounted by an auth denial", () => {
  const screen = {querySelector: selector => { assert.equal(selector, ".hosted-login"); return {}; },
    set innerHTML(_) { assert.fail("The auth form must remain usable"); }};
  const recover = load("renderStartupFailure", {$: () => screen});
  recover(Object.assign(new Error("Please sign in again"), {status: 401}));
});

const messageSource = declarations("client-api", "API_ERROR_COPY", "apiErrorMessage");
const apiErrorMessage = new Function(`${messageSource};return apiErrorMessage;`)();
function stream(fetch, recover = () => {}) {
  return new Function("state", "fetch", "apiErrorMessage", "isBuildMismatch", "renderBuildRecovery",
    `${extract("copilotStreamError")}\n${extract("copilotStreamFrame")}\n${extract("streamCopilotMessage")}\nreturn streamCopilotMessage;`)(
    {clientBuildId: "build", token: "workspace"}, fetch, apiErrorMessage,
    code => code === "product_server_build_changed", recover);
}

test("streamed replies retain event order across chunks and issue only one request", async () => {
  let requests = 0;
  const frames = [
    {type: "message.accepted", sequence: 1}, {type: "assistant.status", sequence: 2},
    {type: "turn.completed", sequence: 3, payload: {reply: "Saved response"}},
  ].map(event => ({schema_version: "copilot-stream-v1", client_message_id: "message-one", request_id: "request-one", ...event}));
  const text = frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
  const events = [];
  const send = stream(async (_path, options) => {
    requests++;
    assert.equal(options.headers["X-Product-Build-Id"], "build");
    assert.equal(options.headers["X-Session-Token"], "workspace");
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({start(controller) {
      controller.enqueue(bytes.slice(0, 23)); controller.enqueue(bytes.slice(23)); controller.close();
    }}), {headers: {"Content-Type": "text/event-stream"}});
  });
  assert.deepEqual(await send("/api/chat", {body: {client_message_id: "message-one"}, onEvent: event => events.push(event)}), {reply: "Saved response"});
  assert.deepEqual(events, frames);
  assert.equal(requests, 1);
});

test("stream HTTP auth and restart errors stay visible without automatic replay", async () => {
  for (const [status, code, copy] of [[401, "owner_sign_in_required", /sign in again/],
    [503, "hosted_auth_unavailable", /temporarily unavailable/],
    [503, "hosted_state_unavailable", /^Your workspace is temporarily unavailable\. Saved changes are protected; please try again after the service restarts\.$/],
    [409, "product_server_build_changed", /product_server_build_changed/]]) {
    let requests = 0, recovered = null;
    const send = stream(async () => { requests++; return new Response(JSON.stringify({detail: code}), {status, headers: {"Content-Type": "application/json"}}); }, value => { recovered = value; });
    await assert.rejects(send("/api/chat", {body: {client_message_id: "message-one"}}), error => {
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.match(error.message, copy);
      if (status !== 503) assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(requests, 1);
    assert.equal(recovered, status === 409 ? code : null);
  }
});

test("an interrupted streamed reply asks to check saved status and does not resend", async () => {
  let requests = 0;
  const send = stream(async () => { requests++; return new Response("", {headers: {"Content-Type": "text/event-stream"}}); });
  await assert.rejects(send("/api/chat", {body: {client_message_id: "message-one"}}), error => {
    assert.equal(error.code, "copilot_stream_incomplete");
    assert.match(error.message, /Check its saved status/);
    return true;
  });
  assert.equal(requests, 1);
});

test("pin preview separates visits, driving, parking, lodging and incomplete weather", () => {
  const compare = load("mapVisitComparison", {
    state: {session: {draft: [{type:"add_custom_waypoint",parameters: {day:6}}]}, workspace:{geography:{}}},
    acceptedPlan: () => ({minutes: 53}), dayDriving: plan => new Map([[5, plan.minutes === 53 ? 60 : 48], [6, plan.minutes]]),
    durationLabel: minutes => minutes + " min", previewCaution: () => "Incomplete weather",
  });
  const leg = {properties: {day:6, origin_id:"stearns_wharf", destination_id:"waypoint_x", geometry_source:"runtime_ors_geojson"}};
  const proposal = {plan_diff: {added_stops:[{day:6,stop_id:"waypoint_x"}],deleted_stops:[{day:5,stop_id:"bridge"}],lodging_changes:[]},
    geography_plan: {minutes: 66, validated_legs:{features:[leg]},
      stops:{features:[{properties:{name:"Harbor",stop_id:"waypoint_x",visit_duration_minutes:90}}]}}};
  const summary = compare(proposal);
  assert.match(summary, /Day 5 driving 60 min → 48 min\nDay 6 driving/);
  assert.match(summary, /Harbor · 90 min visit.*Day 6 driving 53 min → 66 min.*Same overnight stays.*Garden Street.*Incomplete weather/s);
  leg.properties.geometry_source = "cached_osrm_route_geometry";
  assert.doesNotMatch(compare(proposal), /Garden Street/);
  leg.properties.geometry_source = "runtime_ors_geojson";
  leg.properties.day = 7;
  assert.doesNotMatch(compare(proposal), /Garden Street/);
});

test("visit times are independent of weather coverage, including inherited and missing scores", () => {
  const visitChecks = load("visitChecksHtml", {escapeHtml: String, readableRouteAnchor: () => "Hotel"});
  const plan = {stops: {features: [
    {properties: {day: 5, name: "Park", stop_id: "park", inspector_metadata: {weather_risk: 0.18}}},
    {properties: {day: 6, name: "Castle", stop_id: "waypoint_castle", visit_duration_minutes: 90}},
    {properties: {day: 7, name: "Pier", stop_id: "pier", visit_duration_minutes: 75,
      inspector_metadata: {weather_risk: 0, weather_feasible: true}}},
    {properties: {day: 7, name: "Bridge", stop_id: "bridge", inspector_metadata: {weather_feasible: false}}},
  ]}};
  const html = visitChecks(plan);
  assert.match(html, /Park<\/th>\s*<td>Unspecified<\/td>\s*<td>Saved score 0\.18<\/td>/);
  assert.match(html, /Castle<\/th>\s*<td>90 min<\/td>\s*<td>Not checked<\/td>/);
  assert.match(html, /Pier<\/th>\s*<td>75 min<\/td>\s*<td>Passed<\/td>/);
  assert.match(html, /Bridge<\/th>\s*<td>Unspecified<\/td>\s*<td>Conflict<\/td>/);
  const timeline = load("timelineForPlan", {state: {workspace: {trip: {day_count: 7}}, session: {}},
    acceptedPlan: () => plan});
  const days = timeline(plan);
  assert.equal(days[4].stops[0].missingWeather, false);
  assert.equal(days[5].stops[0].missingWeather, true);
  assert.equal(days[6].stops[0].visit, 75);
  assert.equal(days[6].stops[0].missingWeather, false);
});
