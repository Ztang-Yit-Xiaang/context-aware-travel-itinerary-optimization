import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { createClientState, state, normalizeRoute } from "../../src/itinerary_system/product_app/static/js/client-state.js";
import { quietWorkspaceCheck } from "../../src/itinerary_system/product_app/static/js/client-api.js";
import { bindPlaceSearch, manualPinName } from "../../src/itinerary_system/product_app/static/js/map-place-search.js";
import { activeRenderPlan } from "../../src/itinerary_system/product_app/static/js/plan-view.js";
import { previewCanBeAccepted } from "../../src/itinerary_system/product_app/static/js/acceptance.js";
import {
  previewRequestIsCurrent, syncPreviewRuntimeFromSession,
} from "../../src/itinerary_system/product_app/static/js/preview-validation.js";

// Exercise actual ES module links: no concatenated source or global state shim here.
afterEach(() => Object.assign(state, createClientState()));

test("only a submitted empty search can name a map click in the current day", () => {
  state.session = {session_id: "a", revision: 5, accepted_plan_id: "trip", selected_day: 5};
  const input = {addEventListener() {}};
  const field = {querySelector: () => input, addEventListener() {}};
  const editor = {querySelector: () => field};
  bindPlaceSearch(editor, null);
  const search = state.mapInteraction.placeSearch;
  search.text = "  Trail meetup  ";
  assert.equal(manualPinName(null), null);
  search.places = [{name: "Nearby trail"}];
  assert.equal(manualPinName(null), null);
  search.places = [];
  assert.equal(manualPinName(null), "Trail meetup");
  for (const [key, next] of Object.entries({session_id: "b", revision: 6, accepted_plan_id: "other", selected_day: 1})) {
    const before = state.session[key];
    state.session[key] = next;
    assert.ok(!manualPinName(null));
    state.session[key] = before;
  }

  const chat = {manual_name: "Santa Cruz", minutes: 75, replace_id: "bixby"};
  // The editor rebinds after receiving a chat suggestion.
  bindPlaceSearch(editor, chat);
  assert.equal(manualPinName(chat), "Santa Cruz");
  const handoff = state.mapInteraction.placeSearch;
  handoff.text = "Trail meetup";
  assert.ok(!manualPinName(chat));
  handoff.places = [];
  assert.equal(manualPinName(chat), "Trail meetup");
  assert.equal(chat.manual_name, "Santa Cruz");
});

test("one route, session and preview generation are shared across browser modules", () => {
  const original = { plan_id: "a", role: "original" }, saved = { plan_id: "b" };
  state.workspace = { geography: {plans: [original, saved]} };
  state.session = {
    session_id: "workspace", trip_id: "coast", run_id: "local", revision: 3,
    conversation_id: "thread", accepted_plan_id: saved.plan_id,
    draft: [{operation_id: "op1"}], permission_decisions: [],
  };
  assert.equal(activeRenderPlan(), saved);
  state.tripPreviewPlanId = original.plan_id;
  assert.equal(activeRenderPlan(), original);
  assert.equal(state.session.accepted_plan_id, saved.plan_id);
  assert.equal(normalizeRoute("/app/map"), "/app/map");
  assert.equal(normalizeRoute("/app/unknown"), "/app/itinerary");

  const request = structuredClone(state.session);
  const {epoch} = state.previewRuntime;
  assert.equal(previewRequestIsCurrent(epoch, request), true);
  state.session.draft[0].operation_id = "op2";
  assert.equal(previewRequestIsCurrent(epoch, request), false);
  state.session = structuredClone(request);
  state.session.revision++;
  assert.equal(previewRequestIsCurrent(epoch, request), false);
  state.session = structuredClone(request);
  state.session.proposal = {schema_version: "draft-preview-v1", state: "ineligible"};
  syncPreviewRuntimeFromSession();
  assert.equal(previewRequestIsCurrent(epoch, request), false);
  assert.equal(state.previewRuntime.status, "PREVIEW_INELIGIBLE");
  assert.equal(previewCanBeAccepted(), false);
  assert.equal(activeRenderPlan(), original);
});

test("recovery and in-flight work belong to this state only", () => {
  const fresh = createClientState();
  state.workspaceConflict = {automatic: true};
  state.workspaceCheck = Promise.resolve();
  state.pendingSelection = Promise.resolve(true);
  state.mapInteraction.mode = "edit";
  state.mutationRecovery.blocked = true;
  state.interestRegions.enabled = true;
  assert.equal(quietWorkspaceCheck(), state.workspaceCheck);
  state.workspaceSyncPending = true;
  assert.equal(quietWorkspaceCheck(), null);
  assert.equal(fresh.mapInteraction.mode, "select");
  assert.equal(fresh.pendingSelection, null);
  assert.equal(fresh.workspaceCheck, null);
  assert.equal(fresh.mutationRecovery.blocked, false);
  assert.equal(fresh.interestRegions.enabled, false);
});
