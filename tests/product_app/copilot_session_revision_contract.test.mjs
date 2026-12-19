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
    api: (...args) => api(state, ...args), streamMessage, toast: text => messages.push(text), renderAll() {} });
  return { state, controller, element, messages,
    text: () => descendants(element("#conversation")).map(node => node.textContent).join(" ") };
}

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

test("an older choice read cannot mask a save or overwrite the session and chat", async () => {
  const reads = [deferred(), deferred(), deferred()];
  const reply = (kind, label) => ({ session: session(), conversation: conversation(label),
    preferences: { version: "choice", scope: "account", trip_choices: {
      counts: { [kind]: 1 }, themes: ["science"] } } });
  let calls = 0;
  const h = harness(() => calls++ === 0 ? reply("chat", "current") : reads[calls - 2].promise);
  assert.equal(await h.controller.restore({ announce: false }), true);
  const slow = h.controller.refreshChoices();
  const fast = h.controller.refreshChoices();
  reads[0].resolve(reply("preview", "old"));
  await slow;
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
  assert.deepEqual(h.state.session, session());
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
