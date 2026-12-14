import assert from "node:assert/strict";
import {test} from "node:test";
import {createWorkspaceStorage, restoreInterestPreferences} from "../../src/itinerary_system/product_app/static/js/workspace-storage.js";

const memory = () => {
  const data = new Map();
  return {getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key)};
};
const storage = (persistent, tab = memory()) => createWorkspaceStorage({persistent, tab, sessionKey: "session", scopedKeys: ["pending", "input"]});
test("accounts sharing one browser cannot read or erase each other's workspace", () => {
  const persistent = memory(), tab = memory();
  let account = "alice";
  const saved = createWorkspaceStorage({persistent, tab, sessionKey: "session", scopedKeys: ["pending"], accountScope: () => account});
  saved.setItem("session", JSON.stringify({session_id: "alice-session"}));
  saved.setItem("pending", "alice-edit");
  account = null;
  assert.equal(saved.getItem("session"), null);
  assert.throws(() => saved.setItem("session", "anonymous"), /Sign in/);
  account = "bob";
  assert.equal(saved.getItem("session"), null);
  assert.equal(saved.getItem("pending"), null);
  saved.setItem("session", JSON.stringify({session_id: "bob-session"}));
  saved.setItem("pending", "bob-edit");
  account = "alice";
  assert.equal(JSON.parse(saved.getItem("session")).session_id, "alice-session");
  assert.equal(saved.getItem("pending"), "alice-edit");
  saved.removeItem("session");
  account = "bob";
  assert.equal(JSON.parse(saved.getItem("session")).session_id, "bob-session");
  assert.equal(saved.getItem("pending"), "bob-edit");
});
test("legacy workspace and journal survive closing all tabs and reopening", () => {
  const persistent = memory(), tab = memory();
  tab.setItem("session", JSON.stringify({session_id: "first", mutation_token: "token"}));
  tab.setItem("pending", "protected-action");
  const old = storage(persistent, tab);
  assert.ok(old.getItem("session"));
  assert.equal(old.getItem("pending"), "protected-action");
  old.setItem("input", "Unsent 海岸線");
  const reopened = storage(persistent);
  assert.equal(JSON.parse(reopened.getItem("session")).session_id, "first");
  assert.equal(reopened.getItem("pending"), "protected-action");
  assert.equal(reopened.getItem("input"), "Unsent 海岸線");
});
test("another workspace cannot inherit or remove the first workspace's unfinished action", () => {
  const persistent = memory(), tab = memory();
  const first = storage(persistent, tab);
  first.setItem("session", JSON.stringify({session_id: "first"}));
  first.setItem("pending", "first-action");
  const second = storage(persistent);
  second.setItem("session", JSON.stringify({session_id: "second"}));
  assert.equal(second.getItem("pending"), null);
  assert.equal(first.getItem("pending"), "first-action");
  first.removeItem("session");
  assert.equal(JSON.parse(persistent.getItem("session")).session_id, "second");
});
test("interest settings survive reopening, including explicit hide", () => {
  const persistent = memory();
  const first = storage(persistent);
  const preferences = {enabled: false, radiusKm: 2, naturePreference: 1, massLevel: .95, searchArea: "itinerary_pin"};
  first.setItem("interest:trip", JSON.stringify(preferences));
  assert.deepEqual(restoreInterestPreferences(storage(persistent), "interest:trip"), preferences);
  assert.equal(restoreInterestPreferences(storage(persistent), "interest:another").enabled, true);
  first.setItem("interest:trip", JSON.stringify({...preferences, radiusKm: 3}));
  assert.equal(restoreInterestPreferences(storage(persistent), "interest:trip").radiusKm, 3);
  first.setItem("interest:trip", JSON.stringify({...preferences, radiusKm: 999}));
  assert.equal(restoreInterestPreferences(storage(persistent), "interest:trip").radiusKm, 5);
});
test("editing fails closed when neither browser store can save a journal", () => {
  const broken = {getItem() {throw new Error("denied");}, setItem() {throw new Error("denied");}};
  assert.throws(() => storage(broken, broken).setItem("pending", "action"), /storage is unavailable/);
});


test("a freshly reopened tab pins its own journal owner before another workspace opens", () => {
  const persistent = memory();
  storage(persistent).setItem("session", JSON.stringify({session_id: "first"}));
  const reopened = storage(persistent);
  assert.equal(JSON.parse(reopened.getItem("session")).session_id,"first");
  storage(persistent).setItem("session", JSON.stringify({session_id: "second"}));
  reopened.setItem("pending","first-action");
  assert.equal(persistent.getItem("pending:first"),"first-action");
  assert.equal(persistent.getItem("pending:second"),null);
});

test("a blocked storage area does not stop removal from the other one", () => {
  const blocked = {getItem: () => null, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); }};
  const tab = memory();
  const saved = storage(blocked, tab);
  saved.setItem("pending", "edit");
  assert.doesNotThrow(() => saved.removeItem("pending"));
  assert.equal(saved.getItem("pending"), null);
  const persistent = memory();
  const other = storage(persistent, blocked);
  other.setItem("pending", "edit");
  assert.doesNotThrow(() => other.removeItem("pending"));
  assert.equal(other.getItem("pending"), null);
});

test("reading an older tab never rewrites the latest session or its draft", () => {
  const shared = memory(), a = storage(shared), b = storage(shared);
  a.setItem("session", JSON.stringify({session_id:"A"}));
  a.setItem("pending", "A draft");
  b.setItem("session", JSON.stringify({session_id:"B"}));
  b.setItem("pending", "B draft");
  assert.equal(JSON.parse(a.getItem("session")).session_id, "A");
  assert.equal(a.getItem("pending"), "A draft");
  const next = storage(shared);
  assert.equal(JSON.parse(next.getItem("session")).session_id, "B");
  assert.equal(next.getItem("pending"), "B draft");
});

test("switching workspaces in the same tab keeps journal and unsent text separate", () => {
  const shared = memory(), tab = memory(), store = storage(shared, tab);
  tab.setItem("session", JSON.stringify({session_id:"A"}));
  tab.setItem("pending","old edit");
  store.setItem("input","old note");
  store.setItem("session", JSON.stringify({session_id:"B"}));
  assert.equal(store.getItem("pending"),null);
  assert.equal(store.getItem("input"),null);
  assert.equal(shared.getItem("pending:A"),"old edit");
  assert.equal(shared.getItem("input:A"),"old note");
  assert.equal(shared.getItem("pending:B"),null);
});
