import { state } from "./client-state.js?v=396387d2b13cf11c";
import { productFetch as fetch } from "./deployment-client.js?v=396387d2b13cf11c";
import { $, $$ } from "./dom.js?v=396387d2b13cf11c";
import { restoreMapLines } from "./map.js?v=396387d2b13cf11c";

function announceWorkspaceChange(payload) {
  const session = payload?.session;
  if (!session || typeof session.session_id !== "string" || !Number.isSafeInteger(session.revision)) return;
  try {
    state.workspaceChannel?.postMessage({ schema_version: "product-workspace-invalidation-v1",
      session_id: session.session_id, revision: session.revision, conversation_id: session.conversation_id ?? null });
  } catch { state.workspaceChannel = null; }
}

const API_ERROR_COPY = {
  owner_sign_in_required: "Please sign in again to open your private workspace.",
  hosted_auth_unavailable: "Sign-in is temporarily unavailable. Your workspace has been kept. Please try again.",
  hosted_state_unavailable: "Your workspace is temporarily unavailable. Saved changes are protected; please try again after the service restarts.",
  invalid_copilot_stream: "The reply could not be read. Check the saved conversation before trying again.",
  copilot_stream_incomplete: "The connection closed before the reply finished. Check its saved status before sending it again.",
  copilot_outcome_unknown: "The provider outcome is unknown. This message will not be sent again automatically; checking it only reconciles saved status.",
  copilot_operation_completed: "This request already has a reply. Nothing was sent again.",
  copilot_retry_target_unknown: "The message to retry is no longer in this conversation. Send it as a new message.",
  copilot_step_record_unavailable: "Copilot could not record this request, so it was not sent. Nothing was changed. Try again in a moment.",
  copilot_result_context_stale: "The itinerary changed while the reply was running. The reply is retained in history but cannot stage changes for this newer itinerary.",
  conversation_turn_limit_reached: "This conversation is full. Start a new conversation before sending another message. No provider call was made.",
  conversation_size_limit_reached: "This conversation has reached its storage limit. Start a new conversation. No provider call was made.",
  draft_pipeline_execution_timed_out: "The repair timed out before evaluation. Your accepted itinerary and staged draft are unchanged.",
  preview_capacity_reached: "The local repair engine is busy. Your draft is unchanged. Wait for a running preview to finish, then try again.",
  preview_execution_timeout: "The repair did not finish in time. No result was applied; your accepted itinerary and staged draft are unchanged.",
  preview_client_disconnected: "The preview connection closed before its result could be applied. Your accepted itinerary is unchanged.",
  official_source_unavailable: "The official road or park bulletin could not be retrieved. The preview is paused, and your saved itinerary is still active. Try again later.",
  trip_planning_evidence_expired: "The road or park checks expired before evaluation. Run Preview again to refresh the checks for this draft.",
  trip_planning_official_access_unresolved: "The official source did not confirm access for this route. Check the park's current access notice before previewing again.",
  trip_planning_avoidance_route_unavailable: "A verified road connection avoiding the requested corridor is unavailable. Review the route and try again. Your draft is still saved.",
  trip_planning_road_connection_unavailable: "The routing service could not verify a driving connection. Your draft is still saved.",
  trip_planning_constraints_infeasible: "No route satisfies the trip constraints together. Review the trip length, required stops and daily driving limit before trying again.",
  trip_planning_required_place_unavailable: "A requested stop is unavailable under the current road or weather checks. Undo this draft and try another stop.",
  trip_planning_driving_limit_exceeded: "The validated driving route exceeds your daily driving limit. Increase the limit or change the stops.",
  trip_planning_dated_profile_requires_clarification: "This trip was planned with rest days, and the dated swap cannot check them. Your saved trip is unchanged. Ask for a new whole-trip plan with your travel dates instead.",
  trip_planning_extension_profile_requires_clarification: "This trip was planned with a pace, interests or rest days that the extra Yosemite days cannot keep. Your saved trip is unchanged. Ask for a new whole-trip plan with the longer stay instead.",
  trip_indoor_budget_exceeded: "The latest drive and visit times exceed your limit. Keep your trip or ask for a shorter stop.",
  trip_planning_solver_timeout: "The optimizer ran out of time before finding a feasible itinerary. Try a simpler draft or preview again.",
  trip_planning_solver_quality: "The search stopped before it could rule out a much shorter route. We kept your saved trip. Retry or set a daily driving limit.",
  trip_planning_stay_day_conflict: "This change would use your hotel rest day. Keep the extra night or move the visit to a different day.",
  trip_planning_stay_hotel_conflict: "A hotel rest day needs the same hotel the night before and after. Unlock one of those nights or move the rest day.",
  trip_planning_overnight_unavailable: "That overnight is outside this trip or unavailable. Review the trip length and the nights you want to keep.",
  trip_map_visit_access_unverified: "Choose a point within 50 m of a drivable road. Your saved trip is unchanged.",
  trip_map_visit_already_present: "This pin is already on your trip. Edit the existing visit instead.",
  trip_revision_mismatch: "The trip or its requirements changed. Review the current draft before trying again.",
  trip_map_visit_mismatch: "The route could not be matched to your pin. Please run the preview again.",
  routing_timeout: "The road service took too long to verify the routes. Try again.",
  routing_rate_limited: "The road service is receiving too many requests. Wait a little, then run Preview again.",
  routing_minute_budget_exceeded: "The road service has reached its short-term request limit. Wait a minute, then run Preview again.",
  routing_daily_budget_exceeded: "The road service has reached its daily request limit. Try Preview again after the quota resets.",
  routing_forbidden_or_quota_exceeded: "The road service rejected access or reached its quota. Try again after its access or quota is restored.",
  preview_network_error: "The connection closed before the browser received the preview result. Reconnect and retry Preview.",
  preview_response_unreadable: "The browser could not read the preview response. Retry Preview.",
  preview_draft_scope_changed: "The draft no longer contains only these exact staged suggestions. No preview was sent; review the current draft in Repairs.",
  request_validation_failed: "The browser and local service use different API versions. Stop the service, restart it, then refresh this page.",
  draft_candidate_target_mismatch: "That candidate cannot replace the selected stop. Choose a compatible candidate.",
  draft_duplicate_operation: "That change is already in the draft.",
  stale_session_revision: "The workspace changed in another action. Refresh the page and try again.",
  invalid_draft_target: "Select an editable stop from the accepted plan, not a repair-preview marker.",
  stop_removal_protected: "This stop is a protected commitment, lodging, a trip endpoint, or the only remaining stop.",
  stop_removal_requires_separate_draft: "Preview or undo the current draft before skipping a stop.",
  routing_unavailable: "Road checks are temporarily unavailable. Try again later.",
  routing_http_error: "The routing service could not check this point. Try again or choose a nearby road.",
  routing_response_invalid: "The road check returned incomplete directions. Try again or choose a nearby road.",
  routing_transport_failure: "Could not reach the routing service. Try the road check again.",
  route_endpoint_mismatch: "The route misses the selected access point. Choose another point on a nearby road.",
  invalid_confirmed_map_operation: "This change could not be saved. Check the location again or choose a nearby road.",
  snap_preview_not_found: "That road-check preview expired. Check road access again.",
  stale_snap_preview: "The draft changed after this road check. Check road access again.",
  snap_preview_expired: "That road-check preview expired. Check road access again.",
  snap_preview_already_consumed: "That road-check preview was already confirmed.",
  snap_warning_acknowledgement_required: "Review and acknowledge the long snap before confirming this waypoint.",
  waypoint_insertion_context_mismatch: "This waypoint's route insertion context changed. Restore its selected route and try again.",
  commitment_permission_required: "This protected commitment needs an explicit permission flow that is not enabled yet. No draft was added.",
  trip_planning_requires_separate_draft: "Finish or undo your current draft before planning a new trip. Your changes are still here.",
  map_stop_requires_separate_draft: "Map visits work with skipped stops and weather replacements. Save or undo the other changes first.",
  draft_conflicts_with_removal: "This stop is already marked to skip. Undo the skip before replacing it.",
  island_excursion_fixed_duration: "Allow 480 minutes for the island excursion. For a shorter visit, replace it with a harbor stop.",
  island_excursion_duplicate: "This trip already includes the ferry excursion. Keep only one crossing in the draft.",
  draft_no_effect: "The trip already matches this edit, so nothing was added.",
  draft_conflicting_day_moves: "This stop already has a conflicting day change in the draft. Undo or revise that change first.",
  draft_conflicting_day_order: "The selected order conflicts with this stop's drafted day. Use the same day or revise the day change first.",
  draft_contains_non_executable_operation: "This draft contains route- or schedule-impact edits that are not enabled for full evaluation. Undo or revise those edits before running evaluated repair.",
  draft_pipeline_diff_invalid: "This draft could not be compared with your accepted trip, so no preview was made. Undo the last change and try again; your accepted trip is unchanged.",
  invalid_route_issue: "Choose a supported route issue and keep the note within 500 characters.",
  invalid_draft_impact_preview: "The local service returned an invalid draft-impact contract. Restart the product before editing.",
  invalid_evaluated_preview: "The evaluated repair response did not match this exact draft, parent, route evidence, or certificate. Nothing was shown as evaluated.",
  unsupported_optimizer_mapping: "This action does not yet have an implemented optimizer mapping. No evaluated repair was run.",
  draft_optimizer_mapping_unsupported: "This draft contains an action without an implemented optimizer mapping. Remove or revise that action before previewing.",
  draft_evaluated_operation_combination_unsupported: "These edits cannot be previewed together. Exact durations, time windows, roles and reorders combine with keep, lock, move, remove, replacement and addition edits; remove any other edit, or any non-exact duration, before previewing.",
  draft_order_index_invalid: "Choose a valid position within the stop's accepted day.",
  duration_mode_evaluation_not_supported: "Preferred, minimum, maximum, and range duration rules remain draft only. Choose Exact to run an evaluated preview.",
  invalid_stop_duration: "Enter an exact whole-minute duration from 15 through 480. No draft was added.",
  invalid_stop_time_window: "Provide at least one zero-padded local-time bound, with earliest service admission no later than latest departure. Cross-midnight windows are not supported.",
  stop_role_evaluation_not_supported: "Structural itinerary roles remain draft only and cannot run an evaluated preview in this slice.",
  invalid_stop_role: "Choose a supported trip-specific itinerary role. No draft was added.",
  copilot_draft_changed: "The draft has changed. Review the current edits before trying again.",
  acceptance_confirmation_required: "Confirm the durable decision before continuing.",
  acceptance_proposal_required: "Run and review an eligible evaluated preview before accepting.",
  acceptance_proposal_invalid: "The evaluated proposal no longer matches the immutable artifacts. Run Preview again.",
  acceptance_pointer_conflict: "Another decision changed the accepted plan. Reload before deciding again.",
  acceptance_idempotency_conflict: "This decision key was already used for a different request.",
  interest_preview_unavailable: "This preview has changed. Preview your changes again to explore nearby places.",
  accepted_plan_requires_new_repair_baseline: "This accepted plan is durable. Start a new repair baseline before adding more edits.",
};

function apiErrorMessage(detail, status) {
  return API_ERROR_COPY[detail] || detail || `Request failed (${status})`;
}

function isBuildMismatch(code) {
  return ["product_client_build_mismatch", "product_server_build_changed"].includes(code);
}

function renderBuildRecovery(code) {
  state.buildRecovery = code;
  state.previewRuntime.epoch += 1;
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#app-shell").hidden = true;
  const screen = $("#loading-screen");
  screen.hidden = false;
  screen.classList.add("recovery-screen");
  const restart = code === "product_server_build_changed";
  screen.innerHTML = `<section class="recovery-card" data-build-recovery="${code}">
    <p class="eyebrow">Workspace update</p><h1>${restart ? "Restart the local app, then reload" : "Reload to use the updated app"}</h1>
    <p>${restart ? "The source files changed after this server started. It cannot safely combine the old backend with new website files. Restart the launcher before continuing." : "This page belongs to a different app build. No new edit or chat request will be sent from this page."}</p>
    <p>Your stored session, drafts, accepted itinerary and conversation have not been cleared.</p>
    <button class="primary" id="reload-current-build" type="button">${restart ? "Reload after restarting" : "Reload updated app"}</button>
  </section>`;
  $("#reload-current-build").addEventListener("click", () => location.reload());
  $("#reload-current-build").focus();
}

async function api(path, { method = "GET", body, headers: extraHeaders = {}, signal, pendingMutation = false, onResponse } = {}) {
  const quietCheck = method !== "GET" && !path.endsWith("/draft/impact-preview") && !pendingMutation
    ? quietWorkspaceCheck() : null;
  if (quietCheck) await quietCheck;
  if (state.mutationRecovery?.blocked && method !== "GET" && !path.endsWith("/draft/impact-preview") && !pendingMutation) {
    throw Object.assign(new Error("Resolve the saved action before continuing. Your message has not been sent."), {code:"mutation_outcome_uncertain"});
  }
  if ((state.workspaceConflict || state.workspaceSyncPending) && method !== "GET" && !path.endsWith("/draft/impact-preview")
      && !(pendingMutation && state.mutationRecovery?.blocked)) {
    throw Object.assign(new Error("Refresh the current workspace before making another change."), {code:"workspace_refresh_required"});
  }
  if (state.buildRecovery) throw Object.assign(new Error(state.buildRecovery), {code:state.buildRecovery, status:409});
  const headers = { Accept: "application/json; profile=trip-map-v1", ...extraHeaders, "X-Product-Build-Id":state.clientBuildId || "" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (state.token) headers["X-Session-Token"] = state.token;
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  onResponse?.(response);
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : null;
  if (!response.ok) {
    if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
    const error = new Error(apiErrorMessage(payload?.detail, response.status));
    error.code = payload?.detail;
    error.status = response.status;
    throw error;
  }
  if (payload?.map_lines_v1 !== undefined) restoreMapLines(payload);
  if (method !== "GET" && !path.endsWith("/draft/impact-preview")) announceWorkspaceChange(payload);
  return payload;
}

function copilotStreamError(code, status = 500, retryable = false) {
  const error = new Error(apiErrorMessage(code, status));
  error.code = code;
  error.status = status;
  error.retryable = retryable;
  return error;
}

function copilotStreamFrame(block) {
  const data = block.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch {
    throw copilotStreamError("invalid_copilot_stream", 502, true);
  }
}

async function streamCopilotMessage(
  path,
  { body, signal, onEvent = () => {} },
) {
  if (state.workspaceConflict || state.workspaceSyncPending) throw copilotStreamError("workspace_refresh_required", 409, false);
  if (state.mutationRecovery?.blocked) throw copilotStreamError("mutation_outcome_uncertain", 409, false);
  if (state.buildRecovery) throw copilotStreamError(state.buildRecovery, 409, false);
  const headers = {
    Accept: "text/event-stream",
    "Content-Type": "application/json",
    "X-Product-Build-Id": state.clientBuildId || "",
  };
  if (state.token) headers["X-Session-Token"] = state.token;
  const response = await fetch(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const payload = contentType.includes("application/json") ? await response.json() : null;
    if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
    throw copilotStreamError(payload?.detail, response.status, response.status >= 500 && !isBuildMismatch(payload?.detail));
  }
  if (contentType.includes("application/json")) return response.json();
  if (!contentType.includes("text/event-stream")) {
    throw copilotStreamError("invalid_copilot_stream", 502, true);
  }

  let buffer = "";
  let completed = null;
  let terminal = false;
  let lastSequence = 0;
  const consume = (block) => {
    const event = copilotStreamFrame(block);
    if (!event) return;
    if (
      event.schema_version !== "copilot-stream-v1"
      || event.client_message_id !== body.client_message_id
      || !Number.isInteger(event.sequence)
      || event.sequence <= lastSequence
      || typeof event.request_id !== "string"
    ) {
      throw copilotStreamError("invalid_copilot_stream", 502, true);
    }
    lastSequence = event.sequence;
    onEvent(event);
    if (event.type === "turn.completed") {
      if (terminal || !event.payload) throw copilotStreamError("invalid_copilot_stream", 502, true);
      terminal = true;
      completed = event.payload;
    } else if (event.type === "turn.failed") {
      if (terminal) throw copilotStreamError("invalid_copilot_stream", 502, true);
      terminal = true;
      throw copilotStreamError(event.code, event.status, event.retryable === true);
    } else if (!["message.accepted", "assistant.status"].includes(event.type)) {
      throw copilotStreamError("invalid_copilot_stream", 502, true);
    }
  };

  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";
      frames.forEach(consume);
      if (done) break;
    }
  } else {
    buffer = await response.text();
  }
  if (buffer.trim()) consume(buffer);
  if (!terminal || !completed) throw copilotStreamError("copilot_stream_incomplete", 502, true);
  return completed;
}

// Clicking into the window fires focus just before the click lands, and focus starts a
// quiet workspace check. An action sent during that check waits for it instead of being
// refused; a check that finds a change still blocks the action through the usual gates.
// Returns the running check, or null so callers add no await when nothing is running.
function quietWorkspaceCheck() {
  return state.workspaceCheck && state.workspaceConflict?.automatic === true && !state.workspaceSyncPending
    ? state.workspaceCheck : null;
}

export {
  API_ERROR_COPY, apiErrorMessage, isBuildMismatch, renderBuildRecovery, api, streamCopilotMessage,
  quietWorkspaceCheck,
};
