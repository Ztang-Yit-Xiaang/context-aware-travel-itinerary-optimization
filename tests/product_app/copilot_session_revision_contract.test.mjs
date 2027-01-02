// Actual controller with controlled asynchronous replies; no provider or server.
// The 24 -> 25 sequence reproduces the retained website Undo/restore race.
import assert from "node:assert/strict";
import test from "node:test";
import { createCopilotController, indoorPreviewTarget } from "../../src/itinerary_system/product_app/static/js/copilot.js";

class Element {
  constructor() {
    this.children = []; this.listeners = {}; this.dataset = {}; this.style = {};
    this.attributes = {}; this.value = ""; this.textContent = ""; this.hidden = true;
    this.scrollHeight = 100; this.scrollTop = 0; this.clientHeight = 100;
    this.classList = { add() {}, remove() {} };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  addEventListener(name, action) { this.listeners[name] = action; }
  focus() {} close() {} showModal() {}
}
const descendants = element => [element, ...element.children.flatMap(descendants)];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const session = (revision = 24) => ({ session_id: "synthetic-session", conversation_id: "conversation_fixture",
  trip_id: "synthetic-trip", run_id: "synthetic-run", revision, accepted_plan_id: "parent",
  draft: revision === 24 ? [{ type: "set_stop_time_window", target: "stearns", parameters: { earliest_arrival: "10:00" } }] : [],
  proposal: null, selected_day: 6, selected_stop_id: "stearns" });
const conversation = text => ({ schema_version: "product-conversation-v1", conversation_id: "conversation_fixture",
  session_id: "synthetic-session", trip_id: "synthetic-trip", run_id: "synthetic-run", revision: 1,
  turns: [{ client_message_id: text, user_message: text,
  assistant_message: text, state: "completed", context_revision: 24, interpretation: { state: "explanation_ready", intents: [] } }] });

function harness(api, streamMessage, map = {}) {
  const elements = new Map();
  const element = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  globalThis.document = { querySelector: element, querySelectorAll: () => [], createElement: () => new Element() };
  globalThis.window = { addEventListener() {}, confirm: () => true };
  const state = { session: session(), workspace: { interaction: { enabled: true, provider: "deterministic" } } };
  const messages = [];
  const controller = createCopilotController({ getState: () => state, ...map,
    api: (...args) => api(state, ...args), streamMessage, toast: text => messages.push(text), renderAll: map.renderAll ?? (() => {}) });
  return { state, controller, element, messages,
    text: () => descendants(element("#conversation")).map(node => node.textContent).join(" ") };
}

test("the initial chat snapshot does not restart nearby and dated requests, later changes do", async () => {
  let changes = 0, version = "first";
  const h = harness(() => ({ session: session(), conversation: conversation("current"), preferences: {version} }),
    undefined, { onPreferenceChange() { changes++; } });
  assert.ok(await h.controller.restore({startup: true}));
  assert.ok(await h.controller.restore());
  assert.equal(changes, 0);
  version = "second";
  assert.ok(await h.controller.restore());
  assert.equal(changes, 1);
  assert.ok(await h.controller.restore());
  assert.equal(changes, 1);
});

test("startup with a newer revision still refreshes preference-dependent data", async () => {
  let changes = 0;
  const h = harness(() => ({ session: session(25), conversation: conversation("current"), preferences: {version:"new"} }),
    undefined, { onPreferenceChange() { changes++; } });
  assert.ok(await h.controller.restore({startup: true}));
  assert.equal(changes, 1);
});

test("late conversation snapshot cannot resurrect a draft already undone at a newer revision", async () => {
  const reply = deferred();
  const h = harness(() => reply.promise);
  const restoring = h.controller.restore({ announce: false });
  const afterUndo = session(25); h.state.session = afterUndo;
  reply.resolve({ session: session(24), conversation: conversation("stale snapshot") });
  assert.equal(await restoring, false);
  assert.deepEqual(h.state.session, afterUndo);
  assert.doesNotMatch(h.text(), /stale snapshot/);
});

test("older restore completion cannot replace a newer transcript at the same session revision", async () => {
  const first = deferred(), second = deferred(); let count = 0;
  const h = harness(() => (++count === 1 ? first : second).promise);
  const a = h.controller.restore({ announce: false }), b = h.controller.restore({ announce: false });
  second.resolve({ session: session(), conversation: conversation("new transcript") });
  assert.equal(await b, true);
  first.resolve({ session: session(), conversation: conversation("old transcript") });
  assert.equal(await a, false);
  assert.match(h.text(), /new transcript/); assert.doesNotMatch(h.text(), /old transcript/);
});

for (const [label, incoming] of [
  ["missing", null], ["foreign", { ...session(), session_id: "different-session" }],
  ["missing revision", { ...session(), revision: undefined }], ["string revision", { ...session(), revision: "26" }],
  ["negative revision", { ...session(), revision: -1 }], ["fractional revision", { ...session(), revision: 25.5 }],
]) {
  test(`invalid ${label} response leaves canonical session untouched`, async () => {
    const h = harness(async () => ({ session: incoming, conversation: conversation("invalid response") }));
    const before = structuredClone(h.state.session);
    assert.equal(await h.controller.restore({ announce: false }), false);
    assert.deepEqual(h.state.session, before);
    assert.doesNotMatch(h.text(), /invalid response/);
  });
}

for (const revision of [24, 25]) {
  test(`valid current or newer revision ${revision} is adopted`, async () => {
    const incoming = session(revision);
    const h = harness(async () => ({ session: incoming, conversation: conversation("valid response") }));
    assert.equal(await h.controller.restore({ announce: false }), true);
    assert.deepEqual(h.state.session, incoming); assert.match(h.text(), /valid response/);
  });
}

for (const action of ["send", "undo", "other action", "typing during selection", "selection failed"]) {
  test(`only the submitted composer text is consumed and persisted before sign-out · ${action}`, async () => {
    const selection = deferred();
    const sent = [];
    const text = action === "undo" ? "撤销" : "  Can we change Day 3?  ";
    // The input event already saved this text. Signing out closes account storage before pagehide.
    let draft = text, undos = 0;
    const h = harness(async state => ({ session: state.session, conversation: conversation("response") }),
      async (_path, { body }) => {
        sent.push(body.message);
        return { session: session(), turn: { client_message_id: body.client_message_id,
          user_message: body.message, assistant_message: "Done", state: "completed" } };
      }, {
        getSelectedStop: () => null,
        getPreviewState: () => ({ status: "idle" }),
        settleSelection: () => selection.promise,
        undoLastChange: async () => { undos++; return "Undone"; },
        onComposerChange: () => { draft = h.element("#copilot-input").value; },
      });
    h.state.registry = { label: "checked route" };
    h.controller.bind();
    const input = h.element("#copilot-input");
    input.value = text;
    const pending = action === "other action" ? h.controller.startMessage("Plan my trip")
      : h.element("#copilot-form").listeners.submit({ preventDefault() {} });
    if (action === "typing during selection") draft = input.value = "Keep this next question";
    selection.resolve(action !== "selection failed");
    await pending;
    assert.deepEqual(sent, action === "undo" || action === "selection failed" ? []
      : [action === "other action" ? "Plan my trip" : text.trim()]);
    assert.equal(undos, Number(action === "undo"));
    const expected = action === "typing during selection" ? "Keep this next question"
      : action === "other action" || action === "selection failed" ? text : "";
    assert.equal(input.value, expected, "visible text");
    assert.equal(draft, expected, "text restored at next login");
  });
}

test("late completed chat response does not roll back a newer visible draft mutation", async () => {
  const reply = deferred(); let envelope, calls = 0;
  const h = harness(async state => ({ session: state.session, conversation: conversation("completed response") }),
    async (_path, options) => { calls++; envelope = options.body; return reply.promise; });
  h.controller.bind(); h.element("#copilot-input").value = "Review this trip";
  const pending = h.element("#copilot-form").listeners.submit({ preventDefault() {} });
  h.state.session = session(25);
  reply.resolve({ session: session(24), turn: { client_message_id: envelope.client_message_id,
    user_message: envelope.message, assistant_message: "Review only", state: "completed",
    interpretation: { state: "explanation_ready", intents: [] } } });
  await pending;
  assert.deepEqual(h.state.session, session(25)); assert.equal(calls, 1);
});

for (const selector of ["#delete-current-conversation", "#delete-all-conversations"]) {
  test(`late ${selector} acknowledgement cannot restore an older trip draft`, async () => {
    const reply = deferred(); let deletes = 0;
    const h = harness(async (state, _path, options) => {
      if (options?.method === "DELETE") { deletes++; return reply.promise; }
      return { session: state.session, conversation: { ...conversation(""), revision: 0, turns: [] } };
    });
    h.controller.bind();
    const pending = h.element(selector).listeners.click();
    h.state.session = session(25);
    reply.resolve({ session: session(24), deleted_count: 1 });
    await pending;
    assert.deepEqual(h.state.session, session(25)); assert.equal(deletes, 1);
  });
}

for (const [name, stops, days, expected] of [
  ["the recommended stop owns its day even when the answer lists the nights first",
    ["stearns", "bridge"], [1, 2, 3], { selected_day: 3, selected_stop_id: "stearns" }],
  ["removed stops are ignored and the current trip supplies a missing day",
    ["removed", "stearns"], [], { selected_day: 3, selected_stop_id: "stearns" }],
  ["a day-only answer clears the previous day's stop",
    [], [6, 2], { selected_day: 2, selected_stop_id: null }],
  ["no navigation with only stale targets", ["removed"], [6], null],
]) {
  test("Show on map: " + name, async () => {
    const reply = conversation("Trip advice");
    reply.turns[0].interpretation = { state: "answered", intents: [], highlights: { stop_ids: stops, day_ids: days } };
    const selections = [], routes = [];
    const h = harness(state => ({ session: structuredClone(state.session), conversation: reply }), undefined, {
      selectContext: async patch => { selections.push(patch); Object.assign(h.state.session, patch); return true; },
      navigate: route => routes.push(route),
    });
    h.state.workspace.timeline = [{ day: 6, stops: [{ id: "stearns" }, { id: "removed" }] }];
    h.state.acceptedTimeline = [
      { day: 1, stops: [{ id: "bridge" }] }, { day: 2, stops: [{ id: "castle" }] },
      { day: 3, stops: [{ id: "stearns" }] },
    ];
    Object.assign(h.state.session, { selected_day: 1, selected_stop_id: "bridge", draft: [] });
    assert.equal(await h.controller.restore({ announce: false }), true);
    const button = descendants(h.element("#conversation")).find(node => node.textContent === "Show on map");
    assert.ok(button && !button.disabled);
    await button.listeners.click();
    assert.deepEqual(selections, expected ? [expected] : []);
    assert.deepEqual(routes, expected ? ["/app/map"] : []);
  });
}

test("Show on map opens the stop without a background Explore that can race Compare", async () => {
  for (const [route, action, saved, enabled] of [
    ["/app/itinerary", "Show on map", true, false],
    ["/app/itinerary", "Show on map", false, true],
    ["/app/map", "Show on map", true, true],
    ["/app/itinerary", "Explore nearby", true, true],
  ]) {
    const reply = conversation("Keep Stearns Wharf.");
    reply.turns[0].interpretation = {state:"answered", intents:[], highlights:{stop_ids:["stearns"],day_ids:[6]}};
    const actions = [];
    const h = harness(state => ({session:structuredClone(state.session), conversation:reply}), undefined, {
      selectContext: async patch => {
        if (saved) Object.assign(h.state.session, patch);
        return saved;
      },
      navigate: url => actions.push([url,h.state.interestRegions.enabled]),
      exploreAnswer: () => actions.push("nearby"),
    });
    Object.assign(h.state, {route, interestRegions:{enabled:true, radiusKm:12},
      acceptedTimeline:[{day:6, stops:[{id:"stearns"}]}]});
    h.state.workspace.timeline = h.state.acceptedTimeline;
    Object.assign(h.state.session, {selected_day:1, selected_stop_id:"bridge", draft:[]});
    assert.ok(await h.controller.restore({announce:false}));
    const button = descendants(h.element("#conversation")).find(node => node.textContent === action);
    assert.ok(button && !button.disabled);
    await button.listeners.click();
    assert.deepEqual(actions, saved ? [["/app/map",enabled], ...(action === "Explore nearby" ? ["nearby"] : [])] : []);
    assert.deepEqual(h.state.interestRegions, {enabled,radiusKm:12});
  }
});

test("Show on map follows the visible preview when the saved stop is on a different day", async () => {
  const reply = conversation("Forecast in the preview");
  reply.turns[0].interpretation = { state: "answered", intents: [], highlights: { stop_ids: ["observatory"], day_ids: [3] } };
  const selections = [];
  const h = harness(state => ({ session: structuredClone(state.session), conversation: reply }), undefined, {
    selectContext: async patch => { selections.push(patch); return true; },
    navigate: () => {},
  });
  h.state.acceptedTimeline = [{day: 7, stops: [{id: "observatory"}]}];
  h.state.previewTimeline = [{day: 3, stops: [{id: "observatory"}]}];
  assert.equal(await h.controller.restore({ announce: false }), true);
  const button = descendants(h.element("#conversation")).find(node => node.textContent === "Show on map");
  await button.listeners.click();
  assert.deepEqual(selections, [{selected_day: 3, selected_stop_id: "observatory"}]);
});

test("Indoor cards switch only a matching preview and never replace unrelated edits", () => {
  const saved = session(25);
  const science = {parameters:{indoor_id:"science", visit_days:{sf:1,science:2}}};
  const menu = {parent_id:"parent", plan_id:"parent", alternatives:[science]};
  const draft = [{type:"replan_trip", operation_id:"op", parameters:{visit_days:{science:2,sf:1}, indoor_id:"science"}}];
  const choice = {...saved, draft, proposal:{state:"eligible", child_plan_id:"new"}};
  assert.deepEqual(indoorPreviewTarget(menu, saved), {});
  assert.equal(indoorPreviewTarget(menu, session()), null);
  assert.deepEqual(indoorPreviewTarget(menu, choice), {revise:"op", selected:science});
  assert.equal(indoorPreviewTarget(menu, {...choice, accepted_plan_id:"other"}), null);
  assert.equal(indoorPreviewTarget(menu, {...choice, draft:[...draft,...draft]}), null);
  assert.equal(indoorPreviewTarget(menu, {...choice, proposal:{state:"ineligible"}}), null);
  const unrelated = {...choice, draft:[{...draft[0], parameters:{indoor_id:"art"}}]};
  assert.equal(indoorPreviewTarget(menu, unrelated), null);
  const fromPreview = {...menu, plan_id:"new"};
  assert.equal(indoorPreviewTarget(fromPreview, saved), null);
  assert.equal(indoorPreviewTarget(fromPreview, unrelated).revise, "op");
});

test("a family choice in rain stays tentative and separate from everyday trips", async () => {
  const h = harness(() => ({ session: session(), conversation: conversation("current"), preferences: {
    scope: "account", route_evidence: [
      { setting: {weather: "rain", family: true}, count: 1, confidence: "early", tradeoff: "stays" },
      { setting: {}, count: 2, confidence: "repeated", tradeoff: "visits" },
      { setting: {rushed: true}, count: 3, confidence: "mixed", tradeoff: null },
      { setting: {weather: "sun"}, count: 2, confidence: "mixed", tradeoff: null, overnight: {kept: 15, switched: 90} },
    ],
  } }));
  assert.ok(await h.controller.restore({announce: false}));
  const text = h.element("#tastes-summary").textContent;
  assert.match(text, /For rainy family trips, you saved one route with fewer hotel changes\. It’s too soon/);
  assert.match(text, /For everyday trips, your last 2 saves favored more stops/);
  assert.match(text, /For trips on a tight schedule, I’m still unsure/);
  assert.match(text, /On sunny trips, you’ve kept a hotel for 15 extra min.*switched to save 90 min/);
  assert.doesNotMatch(text, /sunny trips, I’m still unsure/);
});

test("a route card reuses only a current preview's preference read and invalidates older reads", async () => {
  const old = deferred();
  const chat = { ...conversation("current"), updated_at: "stamp" };
  let calls = 0;
  const reply = n => ({ session: h.state.session, conversation: chat,
    preferences: { scope: "account", route_choices: { saved: n, previewed: 0 } } });
  const h = harness(() => ++calls === 2 ? old.promise : reply(1));
  assert.ok(await h.controller.restore({ announce: false }));
  const s = h.state.session;
  s.draft = [{ operation_id: "card", type: "replan_trip", parameters: { route_objective: "drive" } }];
  s.proposal = { state: "eligible", child_plan_id: "child" };
  const receipt = { session_id: s.session_id, revision: s.revision, plan_id: "child",
    conversation_id: chat.conversation_id, conversation_revision: chat.revision,
    conversation_updated_at: chat.updated_at, preferences: reply(2).preferences };
  const pending = h.controller.refreshChoices();
  await h.controller.refreshChoices(receipt);
  const summary = () => h.element("#tastes-summary").textContent;
  assert.equal(calls, 2);
  assert.match(summary(), /2 saved/);
  old.resolve(reply(3));
  await pending;
  assert.match(summary(), /2 saved/);
  for (const changed of [{ session_id: "other" }, { revision: 10 }, { plan_id: "old" },
    { conversation_id: "previous" }, { conversation_revision: 2 }, { conversation_updated_at: "older" },
    { preferences: null }]) {
    const before = calls;
    await h.controller.refreshChoices({ ...receipt, ...changed });
    assert.equal(calls, before + 1);
    assert.match(summary(), /1 saved/);
  }
  assert.match(h.text(), /current/);
});

test("an older choice read cannot mask a save or overwrite the session and chat", async () => {
  const reads = [deferred(), deferred(), deferred()];
  const reply = (kind, label) => ({ session: session(), conversation: conversation(label),
    preferences: { version: "choice", scope: "account", trip_choices: {
      counts: { [kind]: 1 }, themes: ["science"] } } });
  let calls = 0;
  const h = harness(() => calls++ === 0 ? reply("chat", "current") : reads[calls - 2].promise);
  assert.equal(await h.controller.restore({ announce: false }), true);
  const slow = h.controller.refreshChoices();
  assert.equal(h.element("#tastes-summary").textContent, "", "Previous counts must not flash during undo");
  assert.match(h.element("#tastes-scope").textContent, /Loading/);
  const fast = h.controller.refreshChoices();
  reads[0].resolve(reply("preview", "old"));
  await slow;
  assert.equal(h.element("#tastes-summary").textContent, "", "Superseded reads must not end the loading state");
  reads[1].resolve(reply("save", "different"));
  await fast;
  const summary = () => h.element("#tastes-summary").textContent;
  assert.match(summary(), /1 saved/);
  assert.doesNotMatch(summary(), /previewed/);
  assert.match(h.text(), /current/);
  assert.doesNotMatch(h.text(), /different/);
  const foreign = h.controller.refreshChoices();
  const cross = reply("map", "bad");
  cross.session.session_id = cross.conversation.session_id = "someone-else";
  reads[2].resolve(cross);
  await foreign;
  assert.match(summary(), /1 saved/);
  assert.match(h.element("#tastes-scope").textContent, /last available/);
  assert.deepEqual(h.state.session, session());
});

test("past matches show only in preferences and disappear when the account history clears", async () => {
  let preferences = {scope: "account", trip_choices: {counts: {chat: 7}, themes: []},
    choice_matches: {matches: 3, trials: 5}};
  const h = harness(() => ({session: session(), conversation: conversation("current"), preferences}));
  assert.equal(await h.controller.restore({ announce: false }), true);
  const summary = () => h.element("#tastes-summary").textContent;
  assert.match(summary(), /3 out of 5 times\. Ties are left out/);
  assert.doesNotMatch(h.text(), /3 out of 5/);
  preferences = {scope: "account", trip_choices: {}};
  await h.controller.refreshChoices();
  assert.doesNotMatch(summary(), /3 out of 5/);
});

test("conditional choices do not display as general tastes", async () => {
  const h = harness(() => ({session: session(), conversation: conversation("current"), preferences: {
    scope: "account", trip_choices: {counts: {save: 3}, themes: [], weather: {
      rain: {counts: {save: 2}, indoors: true, themes: ["art"]},
      sun: {counts: {save: 1}, themes: ["coast"]}
    }}
  }}));
  assert.equal(await h.controller.restore({ announce: false }), true);
  const text = h.element("#tastes-summary").textContent;
  assert.match(text, /Rainy days · indoor stops, art galleries \(2 choices\)/);
  assert.match(text, /Sunny days · coastal stops \(1 choice\)/);
  assert.doesNotMatch(text, /You might enjoy/);
});

test("time, shelter and the topic of a venue have distinct explanations", async () => {
  const h = harness(() => ({session: session(), conversation: conversation("current"), preferences: {
    scope: "account", trip_choices: {counts: {chat: 2}, themes: [], limited: {time: 1}, weather: {
      rain: {counts: {chat: 1}, indoors: true, themes: [], limited: {setting: 1}}
    }}
  }}));
  assert.equal(await h.controller.restore({announce: false}), true);
  const summary = h.element("#tastes-summary").textContent;
  assert.match(summary, /timing don’t count toward your interests/);
  assert.match(summary, /Rainy days · indoor stops/);
  assert.doesNotMatch(summary, /You might enjoy/);
  const r = await compareRoutes([route("Art", 40, {choice_basis:"topic"}), route("Zoo", 25, {choice_basis:"indoor"})]);
  r.find("Compare 2 options").click();
  assert.match(r.comparison(), /Similar to your earlier picks.*picked indoor stops in similar weather/);
});

test("a shortest-drive choice need not imply a taste for its venue", async () => {
  const h = harness(() => ({session: session(), conversation: conversation("current"), preferences: {
    scope: "account", trip_choices: {counts: {chat: 1}, less_driving: true, themes: []}
  }}));
  assert.equal(await h.controller.restore({ announce: false }), true);
  const text = h.element("#tastes-summary").textContent;
  assert.match(text, /chosen a shorter drive/);
  assert.doesNotMatch(text, /cultural stops|You might enjoy/);
});

test("a neutral follow-up keeps the last in-menu pick and all preview controls", async () => {
  const thread = conversation("options");
  const menu = { parent_id: "parent", plan_id: "parent", original: "Bridge", alternatives:
    ["science", "art"].map(name => ({ name, theme: name, drive: 40, active: 100, days: ["Stay"],
      parameters: { indoor_id: name, visit_days: {[name]: 1}, visit_minutes: {[name]: 60} } })) };
  const step = (id, text, event) => ({ ...conversation(text).turns[0], turn_id: id,
    preference_event: event, interpretation: {state: "answered", intents: []} });
  thread.turns = [
    step("offer", "Here are options", {indoor: menu}),
    step("first", "Option two", {comparison_ref: "offer", choice_index: 1}),
    step("next", "Option one", {comparison_ref: "offer", choice_index: 0}),
    step("last", "Park and walk.", {comparison_ref: "offer"})
  ];
  const h = harness(() => ({session:session(25), conversation:thread}));
  assert.equal(await h.controller.restore({ announce: false }), true);
  assert.match(h.text(), /Park and walk\..*Option 1 · Your pick/);
  assert.doesNotMatch(h.text(), /Option 2 · Your pick/);
  assert.equal((h.text().match(/Preview trip/g) || []).length, 2);
});

function route(name, drive, values = {}, limits = {}) {
  return { name, drive, active: drive + 60, theme: "museum", chance: 0, issues: [],
    days: [name + " → Bay Hotel", "Wharf → Airport"], ...values,
    parameters: { indoor_id: name, visit_days: {[name]: 1}, visit_minutes: {[name]: 60},
      departure_date: "2026-12-22", day_time_limit: 240, overnight_ids: ["bay"], ...limits } };
}

async function compareRoutes(alternatives, { text = "Compare", preview, picked, whole = false } = {}) {
  const current = session(25);
  if (preview != null) {
    current.draft = [{ type: "replan_trip", operation_id: "replace-this", parameters: alternatives[preview].parameters }];
    current.proposal = {state: "eligible", child_plan_id: "child"};
  }
  const offer = { parent_id: "parent", plan_id: "parent", original: "Bridge", drive: 65, alternatives };
  const thread = conversation(text);
  const turn = { ...thread.turns[0], turn_id: "offer", preference_event: whole ? {routes: offer} : {indoor: offer},
    interpretation: {state: "answered", intents: []} };
  thread.turns = [turn];
  if (picked != null) thread.turns.push({...turn, turn_id: "pick",
    preference_event: {comparison_ref: "offer", choice_index: picked}});
  const calls = [];
  const h = harness((_state, url) => {
    calls.push(url);
    return {session: current, conversation: thread};
  }, () => assert.fail("A comparison cannot send chat"), {
    previewWithMapVisits: async (...args) => calls.push(args), getPreviewState: () => null
  });
  const container = h.element("#conversation");
  const find = label => descendants(container).find(n => n.attributes["aria-label"] === label || n.textContent === label);
  const modal = () => descendants(container).find(n => n.open);
  container.querySelector = selector => selector === ".trip-options[open]" ? modal() : null;
  document.createElement = () => {
    const el = new Element();
    Object.defineProperty(el, "isConnected", {get: () => descendants(container).includes(el)});
    el.click = () => { if (!el.disabled) return el.listeners.click(); };
    el.showModal = () => { el.open = true; };
    el.close = () => { el.open = false; el.listeners.close?.(); };
    el.remove = () => {
      const parent = descendants(container).find(n => n.children.includes(el));
      if (parent) parent.children = parent.children.filter(n => n !== el);
    };
    return el;
  };
  assert.equal(await h.controller.restore({announce:false}), true);
  assert.equal(calls.length, 1);
  calls.length = 0;
  return {...h, find, calls, modal, comparison: () => descendants(modal()).map(n => n.textContent).join(" ")};
}

test("a comparison reply leaves a checked map in place unless the trip revision changed", async () => {
  for (const revision of [24, 25]) {
    const thread = conversation("I'll take route 2");
    const turn = thread.turns[0];
    turn.interpretation.state = "answered";
    turn.preference_event = {comparison_ref: "offer", choice_index: 1};
    let renders = 0;
    const h = harness(() => ({session: session(revision), conversation: thread}),
      async (_url, {body}) => {
        turn.client_message_id = body.client_message_id;
        return {session: session(), turn};
      }, {renderAll: () => { renders++; }});
    await h.controller.startMessage(turn.user_message);
    assert.match(h.text(), /take route 2/);
    assert.equal(h.state.session.revision, revision);
    assert.equal(renders, revision === 24 ? 0 : 1);
  }
});

test("an unavailable route comparison keeps a verified preview mounted only when still current", async () => {
  for (const [revision, keepPreview] of [[24, true], [24, false], [25, false], [null, true]]) {
    const thread = conversation("Compare routes with Point Lobos.");
    const turn = thread.turns[0];
    turn.interpretation.state = "answered";
    turn.assistant_message = "I couldn’t check the roads or access just now.";
    turn.preference_event = null;
    const preview = {state: "eligible", child_plan_id: "trip-preview"};
    let renders = 0;
    const h = harness(() => {
      if (revision === null) throw new Error("transcript unavailable");
      return {session: {...session(revision), proposal: keepPreview ? preview : null}, conversation: thread};
    }, async (_url, {body}) => {
      turn.client_message_id = body.client_message_id;
      return {session: {...session(), proposal: preview}, turn};
    }, {renderAll: () => { renders++; }});
    h.state.session.proposal = preview;
    await h.controller.startMessage(turn.user_message);
    assert.match(h.text(), /check the roads or access/);
    assert.equal(h.state.session.proposal, keepPreview ? preview : null);
    assert.equal(renders, revision === 24 && keepPreview ? 0 : 1);
  }
});

test("a numbered route answer survives a map redraw but retires when the trip changes", async () => {
  const cards = ["Park", "Wharf"].map((name, i) => ({
    added: [name], added_ids: [name], changed_nights: i ? ["1 · A → B"] : [],
    days: [name, "Airport"], drive: 75 - i * 15, parameters: {timed_id: name, visit_days: {[name]: 1}},
  }));
  const h = await compareRoutes(cards, {whole: true, picked: 1});
  const container = h.element("#conversation");
  container.querySelector = selector => selector === ".indoor-choices" ? container : null;
  assert.match(h.text(), /Route 2 · Your pick · Least driving/);
  assert.match(h.text(), /10 min more than your current trip/);
  assert.match(h.text(), /5 min less than your current trip/);
  const label = "Preview trip · Route 2 · Wharf";
  const button = h.find(label);
  assert.ok(button);
  h.controller.previewStateChanged();
  assert.equal(h.find(label), button);
  h.state.session = {...session(26), accepted_plan_id:"other"};
  h.controller.previewStateChanged();
  assert.equal(h.find(label), undefined);
  await button.click();
  assert.deepEqual(h.calls, []);
});

test("comparing both routes and closing never requests a turn, changes a trip or counts a pick", async () => {
  const h = await compareRoutes([route("Randall", 36), route("Academy", 45, {chance:null})], {text:"看一下"});
  const sessionBefore = structuredClone(h.state.session);
  for (let i = 0; i < 2; i++) {
    h.find("对比 2 个方案").click();
    assert.match(h.comparison(), /方案 1.*Randall.*方案 2.*Academy/);
    assert.match(h.comparison(), /剩余时间 2小时24分 2小时15分/);
    assert.match(h.comparison(), /0% 暂无预报/);
    assert.match(h.comparison(), /少开约 9分钟/);
    assert.match(h.comparison(), /每晚住宿地点不变/);
    assert.equal(h.comparison().split("Wharf → Airport").length, 2);
    h.find("关闭对比").click();
    assert.equal(h.modal(), undefined);
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.state.session, sessionBefore);
});

test("time left uses the checked daily total even when displayed driving minutes round down", async () => {
  const h = await compareRoutes([route("Art", 25, {active:86}), route("Science", 45)]);
  h.find("Compare 2 options").click();
  assert.match(h.comparison(), /Driving 25 min 45 min/);
  assert.match(h.comparison(), /Day total 1h 26m 1h 45m/);
  assert.match(h.comparison(), /Time left 2h 34m 2h 15m/);
  assert.match(h.comparison(), /round up to whole minutes/);
});

test("the three-way comparison preserves ranking, picked and preview states, and uses one guarded switch", async () => {
  const rows = [route("Art", 40), route("Zoo", 25, {choice_fit:true}), route("Sea", 45, {matched_interests:["otters"]})];
  const h = await compareRoutes(rows, {preview:0, picked:2});
  h.find("Compare 3 options").click();
  const modal = h.modal();
  assert.match(h.comparison(), /Option 1 Art.*Option 2 Zoo Based on your choices.*Option 3 · Your pick Sea Your interests · otters/);
  assert.match(h.comparison(), /Option 2 means about 20 min less driving than Option 3/);
  assert.equal(h.find("In preview · Option 1 · Art").disabled, true);
  h.controller.previewStateChanged();
  assert.equal(h.modal(), modal, "map redraw must not dismiss a comparison");
  h.find("Preview · Option 2 · Zoo").click();
  assert.deepEqual(h.calls, [[rows[1].parameters, "replace-this", {place_id:"Zoo", day:1, label:"Day 1 · Zoo"}]]);
  assert.equal(h.modal(), undefined);
});

test("drive-only limits, unbound hotels and moved visits do not imply free time or unchanged nights", async () => {
  const limits = {day_time_limit:null, day_drive_limit:120, overnight_ids:[]};
  const h = await compareRoutes([route("Gallery", 35, {moved_to:2, moved_active:245, chance:40}, limits),
    route("Science", 35, {days:["Science → Hill Hotel", "Wharf → Airport"]}, limits)]);
  h.find("Compare 2 options").click();
  assert.match(h.comparison(), /2h driving limit/);
  assert.match(h.comparison(), /Move to Day 2 · 4h 5m that day/);
  assert.match(h.comparison(), /Day 2 · 40%/);
  assert.match(h.comparison(), /Bay Hotel.*Hill Hotel/);
  assert.doesNotMatch(h.comparison(), /Time left|Overnight stops unchanged|less driving/);
});

test("a stale comparison cannot overwrite other work or bypass undo, recovery or sync", async () => {
  for (const field of ["undoPending", "workspaceConflict", "workspaceSyncPending", "mutationRecovery"]) {
    const h = await compareRoutes([route("One", 20), route("Two", 23)]);
    h.find("Compare 2 options").click();
    h.state[field] = field === "mutationRecovery" ? {blocked:true} : true;
    h.find("Preview · Option 1 · One").click();
    assert.deepEqual(h.calls, []);
  }
  const h = await compareRoutes([route("One", 20), route("Two", 23)]);
  h.find("Compare 2 options").click();
  const stale = h.find("Preview · Option 2 · Two");
  h.state.session = {...session(26), accepted_plan_id:"other"};
  h.controller.previewStateChanged();
  assert.equal(h.modal(), undefined);
  assert.match(h.text(), /trip changed/i);
  stale.click();
  assert.deepEqual(h.calls, []);
  const solo = await compareRoutes([route("One", 20)]);
  assert.equal(solo.find("Compare 1 options"), undefined);
  assert.ok(solo.find("Preview trip · One"));
});
