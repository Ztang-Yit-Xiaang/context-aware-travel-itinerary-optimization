// Retry asks the server what it saved and sends nothing by itself. A new attempt needs the
// confirm button, fires once per confirmation, and continues the same operation.
import assert from "node:assert/strict";
import { copilotRetryPlan, createCopilotController } from "../../src/itinerary_system/product_app/static/js/copilot.js";

const step = (state, reusable = false) => ({ name: "step", attempts: 1, state, reusable });

// The plan is derived from the server's status alone.
{
  const plan = copilotRetryPlan({ state: "unknown", can_retry: true, generation: 3,
    steps: [step("completed", true), step("unknown")] });
  assert.equal(plan.action, "confirm");
  assert.equal(plan.generation, 3);
  assert.equal(plan.confirmLabel, "Retry unfinished step");
  assert.equal(plan.viewLabel, "View last result");
  assert.match(plan.summary, /1 step finished and will be reused, not sent again/);
  assert.match(plan.summary, /1 step was sent without a saved result/);

  const zh = copilotRetryPlan({ state: "unknown", can_retry: true, generation: 0,
    steps: [step("completed", true), step("unknown")] }, true);
  assert.equal(zh.confirmLabel, "再次尝试未完成步骤");
  assert.equal(zh.viewLabel, "查看上次结果");

  assert.equal(copilotRetryPlan({ state: "completed", completed_by: "client_message_b", can_retry: false, steps: [] }).action, "show_result");
  assert.equal(copilotRetryPlan({ state: "executing", can_retry: false, steps: [step("executing")] }).action, "wait");
  assert.equal(copilotRetryPlan({ state: "failed", can_retry: false, steps: [] }).action, "none");
  assert.equal(copilotRetryPlan(null).action, "none");
  const unsent = copilotRetryPlan({ state: "failed", can_retry: true, generation: 0, steps: [] });
  assert.equal(unsent.confirmLabel, "Send again");
  assert.match(unsent.summary, /No model request was sent/);
  // With no step record, an unknown outcome is never described as "nothing was sent".
  const unrecorded = copilotRetryPlan({ state: "unknown", can_retry: true, generation: 0, steps: [] });
  assert.match(unrecorded.summary, /may already have been sent/);
  assert.doesNotMatch(unrecorded.summary, /No model request was sent/);
}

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
function descendants(element) { return [element, ...element.children.flatMap(descendants)]; }

const elements = new Map();
const element = (selector) => {
  if (!elements.has(selector)) elements.set(selector, new Element());
  return elements.get(selector);
};
globalThis.document = { querySelector: element, querySelectorAll: () => [], createElement: () => new Element() };
globalThis.window = { addEventListener() {}, confirm: () => true };

const MESSAGE = "Lock Golden Gate Bridge";
const session = { session_id: "synthetic", conversation_id: "conversation_fixture", trip_id: "synthetic-trip",
  run_id: "synthetic-run", revision: 0, accepted_plan_id: "parent", draft: [] };
const state = { workspace: { interaction: { enabled: true, provider: "openai" } }, session };
const turns = [];
const apiCalls = [];
const sent = [];
let status = null;
let reply = "timeout";

const controller = createCopilotController({
  getState: () => state,
  api: async (path, options) => {
    apiCalls.push({ path, method: options?.method || "GET" });
    if (path.endsWith("/status")) {
      if (!status) throw Object.assign(new Error("copilot_message_unknown"), { code: "copilot_message_unknown", status: 404 });
      return status;
    }
    return { session, conversation: { schema_version: "product-conversation-v1", conversation_id: "conversation_fixture",
      session_id: "synthetic", trip_id: "synthetic-trip", run_id: "synthetic-run", revision: turns.length, turns: [...turns] } };
  },
  streamMessage: async (_path, { body }) => {
    sent.push(body);
    if (reply === "timeout") {
      turns.push({ turn_id: `turn_${sent.length}`, client_message_id: body.client_message_id, state: "failed",
        user_message: body.message, assistant_message: "OpenAI Copilot did not respond before the local timeout.",
        error_code: "openai_timeout", context_revision: 0, interpretation: null });
      throw Object.assign(new Error("openai_timeout"), { code: "openai_timeout", status: 504 });
    }
    throw Object.assign(new Error("copilot_operation_completed"), { code: "copilot_operation_completed", status: 409 });
  },
  toast() {}, renderAll() {},
});
controller.bind();

const rendered = () => descendants(element("#conversation"));
const buttonNamed = (label) => rendered().findLast(node => node.textContent === label && node.listeners.click);
const statusReads = () => apiCalls.filter(call => call.path.endsWith("/status")).length;

element("#copilot-input").value = MESSAGE;
await element("#copilot-form").listeners.submit({ preventDefault() {} });
assert.equal(sent.length, 1);
const first = sent[0].client_message_id;
assert.equal(sent[0].retry_of, undefined);

// Retry reads the status of the same message with a GET and opens no stream.
status = { client_message_id: first, state: "unknown", can_retry: true, generation: 0, completed_by: null,
  steps: [step("completed", true), step("unknown")] };
await buttonNamed("Retry").listeners.click();
assert.equal(statusReads(), 1);
assert.ok(apiCalls.at(-1).path.endsWith(`/copilot/messages/${first}/status`) && apiCalls.at(-1).method === "GET");
assert.equal(sent.length, 1, "Retry must not send the message again");
assert.ok(rendered().some(node => /will be reused, not sent again/.test(node.textContent)));
assert.ok(buttonNamed("View last result") && buttonNamed("Retry unfinished step"));

// Viewing the last result reads the conversation again and still sends nothing.
await buttonNamed("View last result").listeners.click();
assert.equal(sent.length, 1);
assert.equal(buttonNamed("Retry unfinished step"), undefined, "the redrawn conversation offers no stale confirmation");

// One confirmation is one new attempt of the same operation, even when clicked twice.
await buttonNamed("Retry").listeners.click();
assert.equal(statusReads(), 2);
assert.equal(sent.length, 1);
const confirm = buttonNamed("Retry unfinished step");
confirm.listeners.click();
confirm.listeners.click();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(sent.length, 2, "A double click must create one attempt");
assert.notEqual(sent[1].client_message_id, first);
assert.equal(sent[1].retry_of, first);
assert.equal(sent[1].retry_generation, 0);
assert.equal(sent[1].message, MESSAGE);
assert.equal(confirm.disabled, true);

// A request that another retry already finished is reported as finished, not sent again.
status = { client_message_id: first, state: "completed", can_retry: false, generation: 1,
  completed_by: "client_message_other", steps: [step("completed", true), step("completed", true)] };
const before = sent.length;
await buttonNamed("Retry").listeners.click();
assert.equal(sent.length, before);
assert.match(element("#copilot-lifecycle").textContent, /already has a reply/);
assert.equal(buttonNamed("Retry unfinished step"), undefined);

console.log("copilot retry contract passed");
