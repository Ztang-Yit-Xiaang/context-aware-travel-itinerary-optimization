// A message in flight when the page reloads or the server dies is shown again with Retry.
// The page keeps only its identity and words; what was sent is always read from the server.
import assert from "node:assert/strict";
import { createCopilotController } from "../../src/itinerary_system/product_app/static/js/copilot.js";

class Element {
  constructor() {
    this.children = []; this.listeners = {}; this.dataset = {}; this.style = {};
    this.attributes = {}; this.value = ""; this.textContent = ""; this.hidden = false; this.disabled = false;
    this.scrollHeight = 100; this.scrollTop = 0; this.clientHeight = 100;
    this.classList = { add() {}, remove() {} };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, action) { this.listeners[name] = action; }
  getBoundingClientRect() { return { top: 0 }; }
  focus() { document.activeElement = this; }
  scrollIntoView() {}
}
const descendants = element => [element, ...element.children.flatMap(descendants)];

const MESSAGE = "Lock Golden Gate Bridge";
const session = { session_id: "synthetic", conversation_id: "conversation_fixture", trip_id: "synthetic-trip",
  run_id: "synthetic-run", revision: 0, accepted_plan_id: "parent", draft: [] };
const turns = [];
const sent = [];
const statusReads = [];
let status = null;
let reply = "lost";
// The browser storage that outlives a page: one saved record.
let stored = null;
const messageMemory = { read: () => stored && JSON.parse(stored), write: record => { stored = record ? JSON.stringify(record) : null; } };

// Every call is one loaded page: a new document and a new controller over the same storage.
function loadPage() {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  globalThis.document = { querySelector: element, querySelectorAll: () => [], createElement: () => new Element() };
  globalThis.window = { addEventListener() {}, confirm: () => true };
  const controller = createCopilotController({
    getState: () => ({ workspace: { interaction: { enabled: true, provider: "openai" } }, session }),
    api: async path => {
      if (path.endsWith("/status")) {
        statusReads.push(path);
        return status;
      }
      return { session, conversation: { schema_version: "product-conversation-v1", conversation_id: "conversation_fixture",
        session_id: "synthetic", trip_id: "synthetic-trip", run_id: "synthetic-run", revision: turns.length, turns: [...turns] } };
    },
    streamMessage: async (_path, { body }) => {
      sent.push(body);
      if (reply === "lost") throw new TypeError("Failed to fetch");
      const turn = { turn_id: `turn_${sent.length}`, client_message_id: body.client_message_id, state: "completed",
        user_message: body.message, assistant_message: "Done.", error_code: null, context_revision: 0, interpretation: null };
      turns.push(turn);
      return { turn, session };
    },
    messageMemory,
    toast() {}, renderAll() {},
  });
  controller.bind();
  const rendered = () => descendants(element("#conversation"));
  return {
    controller, element, rendered,
    shows: text => rendered().some(node => node.textContent === text),
    buttonNamed: label => rendered().findLast(node => node.textContent === label && node.listeners.click),
  };
}

// The server dies while the message is out. The conversation holds no turn for it.
let page = loadPage();
page.element("#copilot-input").value = MESSAGE;
await page.element("#copilot-form").listeners.submit({ preventDefault() {} });
assert.equal(sent.length, 1);
const lost = sent[0].client_message_id;
assert.deepEqual(messageMemory.read(), { session_id: "synthetic", conversation_id: "conversation_fixture",
  client_message_id: lost, user_message: MESSAGE });

// After a reload the message is shown again with Retry, and nothing is sent.
page = loadPage();
assert.equal(await page.controller.restore(), true);
assert.ok(page.shows(MESSAGE), "the interrupted message is shown after the reload");
assert.ok(page.rendered().some(node => /interrupted before its result was confirmed/.test(node.textContent)));
assert.ok(page.buttonNamed("Retry"));
assert.equal(sent.length, 1);
assert.equal(statusReads.length, 0);

// Retry reads the status of that message. A finished step is reused; the page asks first.
status = { client_message_id: lost, state: "unknown", can_retry: true, received: true, generation: 0, completed_by: null,
  steps: [{ name: "TravelTurn", attempts: 1, state: "completed", reusable: true }] };
await page.buttonNamed("Retry").listeners.click();
assert.equal(statusReads.length, 1);
assert.ok(statusReads[0].endsWith(`/copilot/messages/${lost}/status`));
assert.equal(sent.length, 1);

// The confirmed retry continues the same operation. When it completes, the record is dropped.
reply = "completed";
page.element("#copilot-input").value = "My next question";
page.buttonNamed("Retry unfinished steps").listeners.click();
await new Promise(resolve => setTimeout(resolve, 0));
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(sent.length, 2);
assert.equal(sent[1].retry_of, lost);
assert.notEqual(sent[1].client_message_id, lost);
assert.equal(page.element("#copilot-input").value, "My next question");
assert.equal(messageMemory.read(), null);
page = loadPage();
await page.controller.restore();
assert.equal(page.buttonNamed("Retry"), undefined, "a completed request offers no Retry after another reload");

// A retry that is itself interrupted is remembered as the message it retries.
turns.length = 0;
reply = "lost";
stored = JSON.stringify({ session_id: "synthetic", conversation_id: "conversation_fixture", client_message_id: lost, user_message: MESSAGE });
page = loadPage();
await page.controller.restore();
await page.buttonNamed("Retry").listeners.click();
page.buttonNamed("Retry unfinished steps").listeners.click();
await new Promise(resolve => setTimeout(resolve, 0));
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(sent.at(-1).retry_of, lost);
assert.equal(messageMemory.read().client_message_id, lost);

// The conversation's own record was rolled back (received: false). The same identity is sent:
// the server reads finished steps from its record and never sends an unknown one.
page = loadPage();
await page.controller.restore();
status = { ...status, state: "unknown", received: false,
  steps: [{ name: "TravelTurn", attempts: 1, state: "completed", reusable: true }] };
const before = sent.length;
reply = "completed";
await page.buttonNamed("Retry").listeners.click();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(sent.length, before + 1);
assert.equal(sent.at(-1).client_message_id, lost);
assert.equal(sent.at(-1).retry_of, undefined);
assert.equal(messageMemory.read(), null);

// A remembered message the conversation already holds is not shown twice.
stored = JSON.stringify({ session_id: "synthetic", conversation_id: "conversation_fixture", client_message_id: lost, user_message: MESSAGE });
page = loadPage();
await page.controller.restore();
assert.equal(page.rendered().filter(node => node.textContent === MESSAGE).length, 1);
assert.equal(messageMemory.read(), null);

// A record of another session or conversation, or a malformed one, is dropped and never shown.
turns.length = 0;
for (const record of [
  { session_id: "another", conversation_id: "conversation_fixture", client_message_id: lost, user_message: MESSAGE },
  { session_id: "synthetic", conversation_id: "conversation_other", client_message_id: lost, user_message: MESSAGE },
  { session_id: "synthetic", conversation_id: "conversation_fixture", client_message_id: lost, user_message: "" },
  { session_id: "synthetic", conversation_id: "conversation_fixture", client_message_id: 7, user_message: MESSAGE },
]) {
  stored = JSON.stringify(record);
  page = loadPage();
  await page.controller.restore();
  assert.equal(page.shows(MESSAGE), false);
  assert.equal(messageMemory.read(), null);
}

// Storage that cannot be read or written never stops the chat.
page = (() => {
  const broken = { read() { throw new Error("blocked"); }, write() { throw new Error("blocked"); } };
  messageMemory.read = broken.read; messageMemory.write = broken.write;
  return loadPage();
})();
assert.equal(await page.controller.restore(), true);
page.element("#copilot-input").value = MESSAGE;
await page.element("#copilot-form").listeners.submit({ preventDefault() {} });
assert.equal(sent.at(-1).message, MESSAGE);

console.log("copilot interrupted message contract passed");
