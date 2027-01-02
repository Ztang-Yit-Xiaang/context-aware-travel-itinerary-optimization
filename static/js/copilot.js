import { appendRouteCards } from "./route-options.js?v=13b6229ccfe60cc3";
import { showTripOptionComparison } from "./trip-option-comparison.js?v=13b6229ccfe60cc3";

const TYPED_EDIT_INTENT_TYPES = new Set(["set_stop_duration", "set_stop_order", "set_stop_time_window", "set_stop_role"]);

export function copilotDisclosure(provider, browser, brief = false) {
  const local = browser?.PRODUCT_DEPLOYMENT == null
    && ["localhost", "127.0.0.1", "[::1]"].includes(browser?.location?.hostname);
  const storage = local ? "Chats saved here" : "Chats saved on the trip server";
  const destination = provider === "openai"
    ? "For AI replies, visible trip context, your message, and a bounded recent conversation window are sent to OpenAI. Simple questions can be answered from the trip itself and may appear in later chat context."
    : local ? "Demo chat requests stay on this computer." : "Demo chat goes to the trip server. No external language model is used.";
  if (brief) return provider === "openai"
    ? "OpenAI may receive your message, recent chat, trip and relevant preferences."
    : destination;
  return destination + " " + storage + " expire after 30 days without a new turn."
    + (provider === "openai" ? " Previews and picks help rank routes. We check how well past choices and driving times predict picks. Saving counts most. Undo removes that choice. Review or clear Travel preferences. Relevant saved preferences may also be sent. Public place searches can use web search and the US Census address service." : "");
}

export function copilotCapacityBlock(error) {
  if (error?.status !== 422) return null;
  if (error.code === "conversation_turn_limit_reached") {
    return "This conversation has reached its message limit. This message was blocked before any new provider attempt. Your trip and draft are unchanged. Open Conversation settings to delete this conversation before sending a new message.";
  }
  if (error.code === "conversation_size_limit_reached") {
    return "This conversation has reached its storage limit. This message was blocked before any new provider attempt. Your trip and draft are unchanged. Open Conversation settings to delete this conversation before sending a new message.";
  }
  return null;
}

// What the recovery panel says and offers for a message that did not finish, from the
// server's read-only status. Retry is never decided from an error string: a step the server
// finished is reused, and a step with no saved result is sent again only after "confirm".
export function copilotRetryPlan(status, zh = false) {
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  const reused = steps.filter(step => step.state === "completed" && step.reusable).length;
  const repeated = steps.filter(step => step.state === "completed" && !step.reusable).length;
  const unknown = steps.filter(step => step.state === "unknown").length;
  const failed = steps.filter(step => step.state === "failed").length;
  if (status?.state === "completed") {
    return { action: "show_result", completedBy: status.completed_by || null,
      summary: zh ? "这条请求已经有回复了，没有再发送任何请求。" : "This request already has a reply. Nothing was sent again." };
  }
  if (status?.state === "executing") {
    return { action: "wait", summary: zh ? "这条请求还在处理中。稍后再查看，不要重复发送。" : "This request is still running. Check again in a moment; nothing was sent again." };
  }
  if (!status?.can_retry) {
    return { action: "none", summary: zh ? "暂时无法确认这条请求的状态。" : "The status of this request could not be confirmed." };
  }
  const parts = [];
  if (!steps.length) {
    parts.push(status.state === "unknown"
      ? (zh ? "这条请求可能已经发出，但没有保存下任何步骤的结果。" : "This request may already have been sent, and no result was saved for it.")
      : (zh ? "这条请求没有发出任何模型请求。" : "No model request was sent for this message."));
  }
  if (reused) parts.push(zh ? `已完成 ${reused} 步，结果已保存，会直接使用，不再发送。` : `${reused} step${reused === 1 ? "" : "s"} finished and will be reused, not sent again.`);
  if (unknown) parts.push(zh ? `有 ${unknown} 步已经发出，但没有收到可保存的结果，对方可能已经处理。` : `${unknown} step${unknown === 1 ? " was" : "s were"} sent without a saved result and may already have been processed.`);
  if (failed) parts.push(zh ? `有 ${failed} 步被服务方拒绝。` : `${failed} step${failed === 1 ? " was" : "s were"} refused by the provider.`);
  if (repeated) parts.push(zh ? `有 ${repeated} 步的结果无法保存，再次尝试时需要重新发送。` : `${repeated} finished step${repeated === 1 ? "" : "s"} could not be saved and would be sent again.`);
  const unfinished = unknown + failed + repeated;
  return {
    action: "confirm",
    generation: Number.isInteger(status.generation) ? status.generation : 0,
    summary: parts.join(zh ? "" : " "),
    confirmLabel: steps.length
      ? (zh ? "再次尝试未完成步骤" : (unfinished === 1 ? "Retry unfinished step" : "Retry unfinished steps"))
      : (zh ? "重新发送" : "Send again"),
    viewLabel: zh ? "查看上次结果" : "View last result",
  };
}

const EDIT_INTENT_TYPES = new Set([
  ...TYPED_EDIT_INTENT_TYPES,
  "replan_trip",
  "keep_stop",
  "lock_stop",
  "mark_flexible",
  "move_day",
  "route_feedback",
  "replace_nearby",
  "add_candidate",
  "remove_stop",
]);

const PARENT_TARGET_INTENT_TYPES = new Set([
  ...TYPED_EDIT_INTENT_TYPES,
  "keep_stop",
  "lock_stop",
  "mark_flexible",
  "move_day",
  "remove_stop",
]);

export function copilotDraftability(intent, workspace) {
  const capabilities = workspace?.draft_capabilities;
  const typed = TYPED_EDIT_INTENT_TYPES.has(intent?.type);
  const operation = (typed ? workspace?.typed_edit_capabilities : capabilities)?.operations?.[intent?.type];
  if (typed && (operation?.preview_executable !== true || !typedEditParameters(intent)
      || intent.type === "set_stop_duration" && !operation.supported_evaluated_modes?.includes(intent.parameters.duration.mode)
      || intent.type === "set_stop_role" && !operation.supported_evaluated_roles?.includes(intent.parameters.role))) {
    return { allowed: false, reason: "This typed stop edit has invalid parameters or is not enabled for evaluated preview." };
  }
  if (intent?.type === "add_candidate" && Array.isArray(operation?.candidate_day_readiness)) {
    const readiness = operation.candidate_day_readiness.find(row => row.candidate_id === intent.candidate_id
      && row.day === intent.destination_day && row.parent_plan_id === workspace.accepted_plan_pointer?.accepted_plan_id
      && row.parent_plan_content_hash === workspace.accepted_plan_pointer?.accepted_plan_content_hash);
    if (!readiness?.preview_executable) {
      const missing = readiness?.blocking_findings?.[0];
      return { allowed: false, reason: missing
        ? `Addition is blocked for Day ${intent.destination_day}: ${missing.origin_id} → ${missing.destination_id} needs road evidence. ${missing.corrective_action}`
        : "Addition has no verified route evidence for this candidate, day, and accepted itinerary. No evaluated repair can run yet." };
    }
  }
  if (!EDIT_INTENT_TYPES.has(intent?.type) || operation?.enabled !== true) {
    return {
      allowed: false,
      reason: "This suggestion is advisory because this draft operation is not enabled for the current itinerary.",
    };
  }

  const parentTargets = new Set(capabilities.parent_targets || []);
  if (PARENT_TARGET_INTENT_TYPES.has(intent.type) && !parentTargets.has(intent.target_stop_id)) {
    return {
      allowed: false,
      reason: "This suggestion targets a repair-preview or discovery-only stop. Choose an accepted-plan stop, or use Compare to preview the registered repair.",
    };
  }

  const candidates = capabilities.candidate_choices || [];
  if (intent.type === "replace_nearby") {
    const compatible = candidates.some((candidate) => (
      candidate.candidate_id === intent.candidate_id
      && candidate.replaces_stop_id === intent.target_stop_id
      && parentTargets.has(intent.target_stop_id)
    ));
    if (!compatible) {
      return {
        allowed: false,
        reason: "This registered candidate cannot replace the referenced accepted-plan stop.",
      };
    }
  }
  if (intent.type === "add_candidate" && !candidates.some(
    (candidate) => candidate.candidate_id === intent.candidate_id,
  )) {
    return {
      allowed: false,
      reason: "This candidate is not registered for the current itinerary.",
    };
  }
  return { allowed: true, reason: null };
}

export function copilotTurnIsCurrent(turn, session) {
  return Number.isInteger(turn?.context_revision) && turn.context_revision === session?.revision;
}

export function copilotOperationForIntent(intent, selectedStopId = null, selectedDay = null) {
  if (intent?.type === "replan_trip") return { type: "replan_trip", target: "trip", parameters: intent.parameters };
  const target = intent?.target_stop_id || selectedStopId;
  if (intent?.type === "remove_stop") {
    return intent.target_stop_id ? {type: intent.type, target: intent.target_stop_id, parameters: {}} : null;
  }
  if (TYPED_EDIT_INTENT_TYPES.has(intent?.type)) {
    const parameters = typedEditParameters(intent);
    return target && parameters ? { type: intent.type, target, parameters } : null;
  }
  if (intent?.type === "route_feedback") {
    return {
      type: intent.type,
      target: "selected_route",
      parameters: { preference: intent.preference || "reduce_contextual_risk" },
    };
  }
  if (intent?.type === "move_day") {
    return { type: intent.type, target, parameters: { day: intent.destination_day } };
  }
  if (intent?.type === "replace_nearby") {
    return { type: intent.type, target, parameters: { candidate_id: intent.candidate_id } };
  }
  if (intent?.type === "add_candidate") {
    return {
      type: intent.type,
      target: intent.candidate_id,
      parameters: { day: intent.destination_day || selectedDay },
    };
  }
  if (["keep_stop", "lock_stop", "mark_flexible", "remove_stop"].includes(intent?.type)) {
    return { type: intent.type, target, parameters: {} };
  }
  return null;
}

function typedEditParameters(intent) {
  const parameters = intent?.parameters;
  const fields = (value, expected) => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
  if (intent.type === "set_stop_duration") {
    const duration = parameters?.duration;
    if (!fields(parameters, ["duration"]) || !fields(duration, ["mode", "preferred_minutes", "minimum_minutes", "maximum_minutes"])
    ) return null;
    const {mode, preferred_minutes: preferred, minimum_minutes: minimum, maximum_minutes: maximum} = duration;
    const minutes = value => Number.isInteger(value) && value >= 15 && value <= 480;
    const valid = mode === "exact" ? minutes(preferred) && minimum === preferred && maximum === preferred
      : mode === "preferred" ? minutes(preferred) && minimum === null && maximum === null
        : mode === "minimum" ? preferred === null && minutes(minimum) && maximum === null
          : mode === "maximum" ? preferred === null && minimum === null && minutes(maximum)
            : mode === "range" && preferred === null && minutes(minimum) && minutes(maximum) && minimum <= maximum;
    if (!valid) return null;
  } else if (intent.type === "set_stop_order") {
    if (!fields(parameters, ["day", "sequence_index"]) || !Number.isInteger(parameters.day)
        || parameters.day < 1 || parameters.day > 21 || !Number.isInteger(parameters.sequence_index)
        || parameters.sequence_index < 0 || parameters.sequence_index > 63) return null;
  } else if (intent.type === "set_stop_time_window") {
    const time = value => value === null || typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
    if (!fields(parameters, ["earliest_arrival", "latest_departure"]) || !time(parameters.earliest_arrival)
        || !time(parameters.latest_departure) || parameters.earliest_arrival === null && parameters.latest_departure === null
        || parameters.earliest_arrival !== null && parameters.latest_departure !== null && parameters.earliest_arrival > parameters.latest_departure) return null;
  } else if (!fields(parameters, ["role"]) || !["attraction", "activity", "meal", "rest_stop", "scenic_stop", "origin", "destination"].includes(parameters.role)) return null;
  return JSON.parse(JSON.stringify(parameters));
}

function canonicalParameters(parameters) {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return null;
  const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, sorted(item)])) : value;
  return JSON.stringify(sorted(parameters));
}

// A traveler can switch between checked alternatives while the matching
// preview is open. Never overwrite an unrelated draft or a new saved route.
export function indoorPreviewTarget(offer, session) {
  if (!session || session.accepted_plan_id !== offer.parent_id) return null;
  const draft = session.draft || [];
  if (!draft.length) return offer.plan_id === session.accepted_plan_id ? {} : null;
  const proposal = session.proposal;
  if (draft.length !== 1 || draft[0].type !== "replan_trip" || proposal?.state !== "eligible") return null;
  const current = canonicalParameters(draft[0].parameters);
  const selected = offer.alternatives.find(item => canonicalParameters(item.parameters) === current);
  if (!selected && proposal.child_plan_id !== offer.plan_id) return null;
  return { revise: draft[0].operation_id, selected };
}

export function sameCopilotDraftOperation(left, right) {
  return Boolean(
    left
    && right
    && left.type === right.type
    && left.target === right.target
    && canonicalParameters(left.parameters) !== null
    && canonicalParameters(left.parameters) === canonicalParameters(right.parameters),
  );
}

export function copilotOneClickEligibility(intent, workspace, session) {
  const actionability = copilotDraftability(intent, workspace);
  if (!actionability.allowed) return { ...actionability, alreadyStaged: false };
  const operation = copilotOperationForIntent(
    intent,
    session?.selected_stop_id,
    session?.selected_day,
  );
  if (!operation?.target) {
    return {
      allowed: false,
      alreadyStaged: false,
      reason: "Select the referenced stop or day before previewing this suggestion.",
    };
  }
  const draft = Array.isArray(session?.draft) ? session.draft : [];
  const alreadyStaged = draft.some((candidate) => sameCopilotDraftOperation(candidate, operation));
  if (draft.length === 0 || (draft.length === 1 && alreadyStaged)) {
    return { allowed: true, alreadyStaged, reason: null };
  }
  return {
    allowed: false,
    alreadyStaged,
    reason: "Review the existing draft first. Previewing this suggestion must not silently include unrelated or conflicting changes.",
  };
}

export function copilotCombinedEligibility(intents, workspace, session) {
  const blocked = reason => ({ allowed: false, alreadyStaged: false, reason });
  if (!Array.isArray(intents) || intents.length < 2 || intents.length > 4) return blocked("A combined suggestion must contain two to four complete edits.");
  for (const intent of intents) {
    const actionability = copilotDraftability(intent, workspace);
    if (!actionability.allowed) return blocked(actionability.reason);
  }
  const combinations = workspace?.draft_capabilities?.executable_combinations;
  const combination = Array.isArray(combinations) && combinations.some(row =>
    Array.isArray(row?.operations) && Number.isInteger(row.cardinality) && row.cardinality <= 32
    && intents.length <= row.cardinality && intents.every(intent => row.operations.includes(intent.type)));
  if (!combination) return blocked("This complete combination is not enabled for evaluated preview. No part will be staged.");
  const operations = intents.map(intent => copilotOperationForIntent(intent));
  if (operations.some(operation => !operation?.target)) return blocked("Every edit needs an explicit validated target.");
  const draft = Array.isArray(session?.draft) ? session.draft : [];
  const alreadyStaged = draft.length === operations.length && draft.every((operation, index) => sameCopilotDraftOperation(operation, operations[index]));
  return draft.length === 0 || alreadyStaged ? { allowed: true, alreadyStaged, reason: null }
    : blocked("Review the existing draft first. A combined suggestion must not silently include unrelated or partial changes.");
}

// "Undo that" acts on what the page shows now (the staged draft, then the last
// accepted change), so the page handles it and never sends it to the model.
// Only a message that is nothing but an undo request matches.
const UNDO_REQUEST = new RegExp(
  String.raw`^\s*(?:please\s+)?(?:undo|revert|reverse|take\s+back|roll\s*back|cancel)`
  + String.raw`(?:\s+(?:that|it|this|(?:the|my)\s+(?:last|latest|previous)(?:\s+(?:change|edit|one|step))?`
  + String.raw`|(?:the|my)\s+(?:change|edit|move)|(?:last|latest)\s+(?:change|edit|step)))?`
  + String.raw`(?:\s+please)?\s*[.!]*\s*$`
  + String.raw`|^\s*(?:请)?(?:撤销|撤回|撤消|复原|還原|还原|取消)(?:一下)?(?:刚才|剛才|上一步|那个|那個|最后一个|最後一個)`
  + String.raw`(?:的)?(?:修改|改动|改動|更改|操作)?\s*[。！!]*\s*$`
  + String.raw`|^\s*(?:请)?(?:撤销|撤回|撤消)(?:一下)?\s*[。！!]*\s*$`,
  "i",
);

export function isUndoRequest(message) {
  return UNDO_REQUEST.test(String(message || ""));
}

const LIFECYCLE_COPY = {
  sending: "Working on your request",
  interpreting: "Reading your trip",
  cancelling: "Stopping",
  cancelled: "Stopped",
  blocked: "Message blocked",
  preview_running: "Preview running",
  preview_rendering: "Rendering preview",
  preview_map_unavailable: "Map unavailable",
  preview_rendered: "Preview ready",
  preview_ineligible: "Preview not eligible",
  clarification_required: "Clarification required",
  permission_required: "Permission required",
  proposal_ready: "Proposal ready",
  answered: "Answered",
  awaiting_confirmation: "Awaiting confirmation",
  unsupported: "Not available yet",
  refused: "Refused",
  failed: "Failed",
};

// A trip-wide chat suggestion can refine a map draft after a separate user click.
// Coordinates come only from the current draft. The model cannot supply a pin.
export function withMapVisits(base, suggestion) {
  if (!base?.map_visits?.length || !suggestion || suggestion.map_visits || suggestion.locked_nights || suggestion.start_date || suggestion.end_city
      || base.locked_nights?.some(night => night >= suggestion.total_days)
      || suggestion.additional_yosemite_days || base.start_date || base.additional_yosemite_days
      || (base.start_city && suggestion.start_city && base.start_city !== suggestion.start_city)) return null;
  const union = key => [...new Set([...(base[key] || []), ...(suggestion[key] || [])])];
  const required = union("required_place_ids"), excluded = union("excluded_place_ids");
  if (required.length > 8 || excluded.length > 8 || required.some(id => excluded.includes(id))) return null;
  const result = { ...base, ...suggestion, required_place_ids: required, excluded_place_ids: excluded,
    start_city: suggestion.start_city || base.start_city, avoid_regions: union("avoid_regions"),
    verify_official: base.verify_official || suggestion.verify_official,
    coastal: base.coastal || suggestion.coastal };
  // A duration-only follow-up must not introduce the default pace's drive and rest limits.
  // Any accepted profile is still applied by resolve_trip_profile on the server.
  if (!base.total_days && suggestion.total_days && suggestion.pace === "balanced"
      && !suggestion.profile_updates?.length && !suggestion.interests?.length) {
    result.map_days = suggestion.total_days;
    delete result.total_days;
    delete result.profile_updates;
    delete result.pace;
    delete result.interests;
    if (suggestion.max_daily_drive_minutes === 720) result.max_daily_drive_minutes = base.max_daily_drive_minutes;
  } else if (result.total_days) {
    delete result.map_days;
    const updated = new Set(suggestion.profile_updates || []);
    if (!suggestion.total_days && suggestion.max_daily_drive_minutes !== 720) updated.add("max_daily_drive_minutes");
    result.profile_updates = union("profile_updates");
    for (const field of ["pace", "interests", "max_daily_drive_minutes"]) {
      if (!updated.has(field) && base[field] !== undefined) result[field] = base[field];
    }
    for (const field of ["max_daily_drive_minutes", "coastal"]) {
      if ((field === "coastal" ? result.coastal : result[field] !== 720) && !result.profile_updates.includes(field)) {
        result.profile_updates.push(field);
      }
    }
  } else if (suggestion.max_daily_drive_minutes === 720) result.max_daily_drive_minutes = base.max_daily_drive_minutes;
  return result;
}

export function createCopilotController({
  getState,
  api,
  streamMessage,
  selectContext,
  addDraft,
  previewWithMapVisits = null,
  reviseBrief = null,
  undoLastChange = null,
  settleSelection = null,
  previewDraft,
  getPreviewState,
  getSelectedStop,
  navigate,
  toast,
  renderAll,
  syncPreviewRuntime,
  holdPreviewLayout,
  onComposerChange = () => {},
  onIdle = () => {},
  onPreferenceChange = () => {},
  messageMemory = null,
  showNearbyPick,
  exploreAnswer,
  reviewVisit,
}) {
  let requestActive = false;
  let dockOpener = null;
  const dockBackgroundInert = new Map();
  let settingsOpener = null;
  let lastInterpretation = null;
  let lastConversation = null;
  let preferenceVersion = null;
  let choiceRead = 0;
  let pendingChoices = null;
  let ephemeralTurn = null;
  const localNotes = [];
  let renderedTurnCount = 0;
  let activeRequest = null;
  let requestEpoch = 0;
  let restoreEpoch = 0;
  let conversationEpoch = 0;
  let conversationSessionId = null;
  let conversationId = null;
  let pendingConversationReset = null;
  let previewActionActive = false;
  let pendingAutoPreview = null;
  let lastMutationBlocked = Boolean(getState().mutationRecovery?.blocked);
  let lastRenderedRevision = getState().session?.revision;
  let stagedLifecycle = null;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  function interaction() {
    return getState().workspace?.interaction || {};
  }

  function providerName() {
    return interaction().provider === "openai" ? "OpenAI Copilot" : "Deterministic demo";
  }

  function available() {
    return interaction().enabled === true;
  }

  function adoptSession(incoming, projection = null) {
    const state = getState();
    const current = state.session;
    if (!incoming || incoming.session_id !== current?.session_id
        || incoming.trip_id !== current?.trip_id || incoming.run_id !== current?.run_id
        || !Number.isSafeInteger(incoming.revision) || incoming.revision < 0
        || !Number.isSafeInteger(current?.revision)) {
      throw new Error("The conversation response did not match the current session.");
    }
    // Chat reads and replies can finish after a newer draft/selection mutation.
    if (incoming.revision < current.revision) return false;
    const acceptedChanged = incoming.accepted_plan_id !== current.accepted_plan_id;
    if (acceptedChanged) {
      const workspace = projection?.workspace;
      const pointer = workspace?.accepted_plan_pointer;
      const plan = workspace?.geography?.plans?.find(row => row.plan_id === incoming.accepted_plan_id);
      if (workspace?.schema_version !== "product-dashboard-data-v1"
          || pointer?.accepted_plan_id !== incoming.accepted_plan_id
          || !pointer.accepted_plan_content_hash || plan?.content_hash !== pointer.accepted_plan_content_hash) {
        throw new Error("The saved trip needs its matching map before the conversation can be refreshed.");
      }
      state.workspace = workspace;
      state.registry = projection.registry;
    }
    state.session = incoming;
    if (acceptedChanged) {
      syncPreviewRuntime?.();
      renderAll();
    }
    return true;
  }

  function resetConversation() {
    const waiting = Boolean(activeRequest);
    conversationEpoch += 1;
    requestEpoch += 1;
    restoreEpoch += 1;
    activeRequest?.controller.abort(); // Stop this browser's wait, not provider processing.
    activeRequest = null;
    pendingConversationReset = null;
    previewActionActive = false;
    ephemeralTurn = null;
    lastConversation = null;
    pendingChoices = null;
    lastInterpretation = null;
    conversationSessionId = getState().session?.session_id ?? null;
    conversationId = getState().session?.conversation_id ?? null;
    setSubmitting(false);
    renderConversation(null);
    setLifecycle("idle", waiting
      ? "Local wait stopped. Provider processing or usage may already have occurred."
      : "Previous local conversation cleared");
  }

  function conversationOrigin() {
    const session = getState().session;
    const nextId = session?.conversation_id ?? null;
    if (conversationSessionId !== null && (conversationSessionId !== session?.session_id
        || conversationId !== null && conversationId !== nextId)) resetConversation();
    conversationSessionId = session?.session_id ?? null;
    conversationId = nextId;
    return { sessionId: conversationSessionId, epoch: conversationEpoch,
      tripId: session?.trip_id, runId: session?.run_id, acceptedPlanId: session?.accepted_plan_id };
  }

  function originIsCurrent(origin) {
    const current = conversationOrigin();
    return ["sessionId", "epoch", "tripId", "runId", "acceptedPlanId"].every(field => current[field] === origin[field]);
  }

  function requestIsCurrent(epoch) {
    conversationOrigin();
    return activeRequest?.epoch === epoch && requestEpoch === epoch
      && originIsCurrent(activeRequest.origin);
  }

  function validConversation(payload) {
    const incoming = payload?.session, conversation = payload?.conversation;
    return conversation?.schema_version === "product-conversation-v1"
      && typeof conversation.conversation_id === "string" && conversation.conversation_id.length > 0
      && conversation.conversation_id === incoming?.conversation_id
      && ["session_id", "trip_id", "run_id"].every(field => typeof conversation[field] === "string"
        && conversation[field].length > 0 && conversation[field] === incoming?.[field])
      && Number.isSafeInteger(conversation.revision) && conversation.revision >= 0
      && Array.isArray(conversation.turns);
  }

  function setLifecycle(state, detail = "") {
    stagedLifecycle = null;
    const region = $("#copilot-lifecycle");
    if (!region) return;
    const label = LIFECYCLE_COPY[state] || state;
    region.textContent = detail && !["unsupported", "clarification_required"].includes(state) ? `${label}: ${detail}` : label;
    region.dataset.state = state;
    delete region.dataset.previewState;
  }

  function setSubmitting(active) {
    requestActive = active;
    updateChatControls();
    const submit = $("#copilot-submit");
    if (submit) {
      submit.disabled = previewActionActive || !available() || Boolean(pendingConversationReset) || (!active && Boolean((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending)));
      submit.dataset.mode = active ? "stop" : "send";
      submit.setAttribute("aria-label", active ? "Stop waiting for Copilot" : "Send message");
    }
    const input = $("#copilot-input");
    if (input) input.setAttribute("aria-busy", String(active || previewActionActive || Boolean(pendingConversationReset) || Boolean((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending))));
    if (!active && !previewActionActive && !pendingConversationReset) onIdle();
    $$(".quick-prompts button").forEach((control) => { control.disabled = active || previewActionActive || !available() || Boolean(pendingConversationReset) || Boolean((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending)); });
  }

  function appendCheckedOptions(copy, offer, zh, chosen) {
    const say = (en, cn) => zh ? cn : en;
    const duration = n => n < 60 ? say(n + " min", n + " 分钟")
      : Math.floor(n / 60) + say(" h", " 小时") + (n % 60 ? " " + n % 60 + say(" min", " 分钟") : "");
    const target = indoorPreviewTarget(offer, getState().session);
    const group = document.createElement("section");
    group.className = "indoor-choices";
    const line = (parent, tag, text) => {
      const node = document.createElement(tag);
      node.textContent = text;
      parent.append(node);
      return node;
    };
    if (!target) {
      line(group, "small", say("The trip changed. Ask again to compare the current route.", "行程已更新，请按新路线重新询问。"));
      copy.append(group);
      return;
    }
    const dayLabel = d => say("Day " + d, "第 " + d + " 天");
    function previewButton(item, key, name) {
      const p = item.parameters;
      const day = p.visit_days[key];
      const selected = target.selected === item;
      const action = button("preview", selected ? say("In preview", "正在预览")
        : say("Preview trip", "预览行程"), async () => {
        const now = indoorPreviewTarget(offer, getState().session);
        if (!now || now.revise !== target.revise || now.selected === item || requestActive || previewActionActive
            || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending
            || getState().undoPending || pendingConversationReset || !group.isConnected) return;
        previewActionActive = true;
        action.disabled = true;
        setSubmitting(false);
        close();
        try {
          await previewWithMapVisits(p, now.revise, {
            place_id: key, day, label: dayLabel(day) + " · " + name,
            ...(item.added ? { switching: say(
              "Checking roads and stays for " + item.added.join(" + ") + ". Your previous preview is still on screen.",
              "正在核对" + item.added.join("和") + "的路线和住宿。暂时保留上一次的预览。",
            ) } : {}),
          });
        } finally {
          previewActionActive = false;
          setSubmitting(false);
          renderConversation(lastConversation);
        }
      }, selected || !previewWithMapVisits);
      action.className = "secondary";
      return action;
    }
    if (offer.alternatives[0]?.added) {
      appendRouteCards(group, offer, target.selected, chosen, zh, line, duration, previewButton);
      copy.append(group);
      return;
    }
    const checked = offer.checked_at ? "Open-Meteo · " + new Date(offer.checked_at).toLocaleString(zh ? "zh-CN" : "en-US",
      {month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZone:"America/Los_Angeles"}) + " PT. " : "";
    const rows = [];
    if (offer.alternatives.length > 1) {
      const count = offer.alternatives.length;
      const compare = line(group, "button", say("Compare " + count + " options", "对比 " + count + " 个方案"));
      compare.type = "button";
      compare.className = "primary";
      compare.setAttribute("data-icon", "compare");
      compare.setAttribute("aria-haspopup", "dialog");
      compare.addEventListener("click", () => showTripOptionComparison(group, rows, zh, checked));
    }
    for (const item of offer.alternatives) {
      const p = item.parameters;
      const key = p.timed_id || p.indoor_id;
      const day = p.visit_days[key];
      const selected = target.selected === item;
      const card = document.createElement("div");
      card.className = "indoor-option";
      const number = offer.alternatives.indexOf(item) + 1;
      const picked = chosen === number - 1;
      if (picked) card.classList.add("picked");
      const themes = { culture: "文化", coast: "海岸", historical: "历史", museum: "博物馆", art: "艺术", science: "科学", animation: "动画", history: "历史", maritime: "海洋", nature: "自然" };
      const source = key.startsWith("web_") && p.web_visits?.find(v => v.name === item.name);
      const publicStops = item.theme === "worship"
        ? p.web_visits.filter(v => v.worship).sort((a, b) => a.worship.day - b.worship.day) : [];
      const multiple = publicStops.length > 1;
      const venueType = place => {
        const kind = place.categories?.[1];
        const types = {
          catholic: ["Catholic church", "天主教堂"], presbyterian: ["Presbyterian church", "长老会教堂"],
          lutheran: ["Lutheran church", "路德会教堂"], episcopal: ["Episcopal church", "圣公会教堂"],
          congregational: ["Congregational church", "公理会教堂"], baptist: ["Baptist church", "浸信会教堂"],
          orthodox: ["Orthodox church", "东正教堂"], church: ["Church", "教堂"], protestant: ["Protestant church", "新教教堂"],
          mosque: ["Mosque", "清真寺"], synagogue: ["Synagogue", "犹太会堂"], buddhist: ["Buddhist temple", "佛寺"],
          hindu: ["Hindu temple", "印度教寺庙"], gurdwara: ["Gurdwara", "锡克教谒师所"],
        };
        return Object.hasOwn(types, kind) ? say(...types[kind]) : say("Place of worship", "宗教场所");
      };
      const tag = item.moved_to ? say("Move a stop", "调整日期")
        : item.theme === "keep" ? say("Keep every stop", "保留所有景点")
        : multiple ? say("Daily visits", "每天一站")
        : publicStops.length ? venueType(publicStops[0])
        : source ? say("Found online", "联网找到") : say(item.theme, themes[item.theme] || "附近景点");
      const match = item.matched_interests?.length ? say("Your interests · ", "兴趣 · ") + item.matched_interests.join(zh ? "、" : ", ")
        : item.choice_basis === "topic" ? say("Similar to your earlier picks", "和你之前选过的主题相近")
        : item.choice_basis === "indoor" ? say("You’ve picked indoor stops in similar weather", "类似天气下你选过室内活动")
        : item.choice_basis === "outdoor" ? say("You’ve picked outdoor stops in similar weather", "类似天气下你选过户外活动")
        : item.choice_fit ? say("Based on your choices", "根据之前的选择推荐")
        : item.fit ? say("Taste match", "符合偏好") : "";
      line(card, "small", say("Option " + number, "方案 " + number)
        + (picked ? say(" · Your pick", " · 已选") : "")
        + (multiple ? " · " + say(publicStops.length + " days", publicStops.length + " 天") : " · " + dayLabel(day))
        + " · " + tag + (match ? " · " + match : ""));
      if (!multiple) line(card, "strong", item.name);
      if (item.moved_to) {
        line(card, "p", say("Move to day " + item.moved_to + " · new day total ",
          "挪到第 " + item.moved_to + " 天 · 那天共 ") + duration(item.moved_active));
      } else if (offer.flexible && item.theme !== "keep") {
        line(card, "p", say("Instead of ", "替换 ") + offer.original);
      }
      for (const place of publicStops.length ? publicStops : source ? [source] : []) {
        if (multiple) line(card, "strong", dayLabel(place.worship.day) + " · " + place.name);
        const info = line(card, "p", (multiple ? venueType(place) + " · " : "")
          + (place.worship?.evening ? "18:00–20:30 · " : "") + place.address + " · ");
        const url = new URL(place.source);
        if (url.protocol === "https:" && !url.username && !url.password) {
          const link = line(info, "a", say("Source", "来源") + " ↗ " + url.hostname.replace(/^www\./, ""));
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
      }
      if (multiple) line(card, "small", dayLabel(day) + say(" timing", "用时"));
      const spent = duration(item.active);
      const available = p.day_time_limit;
      if (available) {
        line(card, "p", spent + " / " + duration(available) + " · "
          + (available === item.active ? say("no spare time", "没有余量")
            : duration(available - item.active) + say(" left", "余量")));
      }
      if (item.previous_minutes) {
        const change = item.theme === "keep" ? duration(item.previous_minutes) + " → " : say("Short visit · ", "短访 · ");
        line(card, "p", change + duration(item.changed_minutes));
      }
      const visits = Object.keys(p.visit_days).filter(k => p.visit_days[k] === day);
      const visiting = visits.reduce((sum, k) => sum + p.visit_minutes[k], 0);
      line(card, "p", [duration(item.drive) + say(" driving", "车程"),
        duration(visiting) + (visits.length === 1 ? say(" visit", "参观")
          : say(" across " + visits.length + " stops", "参观（" + visits.length + " 站）")),
        !available && spent + say(" total", "全天用时")].filter(Boolean).join(" · "));
      const weatherDay = item.moved_to ? say("Day " + item.moved_to, "第 " + item.moved_to + " 天") + " · " : "";
      line(card, "p", weatherDay + (item.chance == null ? say("Forecast unavailable", "暂无预报")
        : item.chance + say("% precipitation", "% 降水概率") + (item.issues.length ? say(" · Rain possible", " · 注意降雨") : "")));
      const details = document.createElement("details");
      line(details, "summary", say("All days & stays", "查看每日行程与住宿"));
      item.days.forEach((dayText, i) => line(details, "p", say("Day " + (i + 1), "第 " + (i + 1) + " 天") + " · " + dayText));
      card.append(details);
      const action = previewButton(item, key, item.name);
      action.setAttribute("aria-label", action.textContent + " · " + item.name
        + (multiple ? " · " + say("Option ", "方案 ") + number : "")
        + (item.moved_to ? say(" · Day ", " · 第 ") + item.moved_to + say("", " 天") : ""));
      card.append(action);
      group.append(card);
      rows.push({ item, day, visiting, match, picked, selected, action });
    }
    if (offer.scope) line(group, "small", say("Want a different set? Ask for “other ideas” to keep the same limits.",
      "还想看看别的地方？说“换一批”就能沿用现在的条件。"));
    line(group, "small", checked + say("Totals include driving, visits and breaks, rounded up to minutes. Check hours, tickets and parking. Preview rechecks the route and replaces only the current preview.",
      "全天用时含车程、参观和休息，不足一分钟按一分钟计。请另核实开放时间、门票及停车。预览会重新验路，只替换当前预览。"));
    copy.append(group);
  }

  // Source links come from the search provider's result set, never from free-form chat text.
  function appendResearch(copy, research, zh, visit) {
    const details = document.createElement("div");
    details.className = "travel-research";
    const title = document.createElement("strong");
    title.textContent = research.name;
    details.append(title);
    if (research.advice) {
      const note = document.createElement("span");
      note.textContent = research.advice;
      details.append(note);
    }
    const facts = [];
    if (visit) facts.push(zh ? `第 ${visit.day} 天 · 草案停留 ${visit.minutes} 分鐘`
      : `Day ${visit.day} · Proposed visit ${visit.minutes} min`);
    else if (research.minutes) facts.push(zh ? `約 ${research.minutes} 分鐘（僅含資料列明的提前報到時間）`
      : `Allow ${research.minutes} min including any listed check-in`);
    if (research.address) facts.push(research.address);
    if (research.pin) facts.push(zh ? "根據街道地址定位，請核對入口和路線。" : "Approximate street location. Check the entrance and route.");
    if (facts.length) {
      const summary = document.createElement("span");
      summary.textContent = facts.join(" · ");
      details.append(summary);
    }
    const refs = document.createElement("div");
    refs.textContent = (zh ? "網路資料 · " : "Web sources · ") + research.checked + " UTC";
    for (const [index, source] of research.sources.entries()) {
      let url;
      try { url = new URL(source); } catch { continue; }
      if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.includes(".")) continue;
      const link = document.createElement("a");
      link.href = url.href;
      const host = url.hostname.replace(/^www\./, "");
      link.textContent = `[${index + 1}] ${host}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      refs.append(link);
    }
    details.append(refs);
    copy.append(details);
  }

  function appendMessageText(paragraph, text) {
    const links = [...text.matchAll(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s<>()]{1,2048})\)/g)]
      .map(match => {
        try {
          const url = new URL(match[2]);
          return url.protocol === "https:" && !url.username && !url.password && !url.port
            && OFFICIAL_LINK_HOSTS.has(url.hostname) ? { match, url } : null;
        } catch { return null; }
      }).filter(Boolean);
    if (!links.length) { paragraph.textContent = text; return; }
    let cursor = 0;
    for (const { match, url } of links) {
      paragraph.append(text.slice(cursor, match.index));
      const link = document.createElement("a");
      link.href = url.href;
      link.textContent = match[1];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      paragraph.append(link);
      cursor = match.index + match[0].length;
    }
    paragraph.append(text.slice(cursor));
  }

  // Message links open only on the official sources the app cites itself (official_travel.py,
  // official_visit_hours.py, trip_replanner.py). A link to any other host, such as one written
  // by the language model, stays plain text.
  const OFFICIAL_LINK_HOSTS = new Set([
    "griffithobservatory.lacity.gov",
    "hearstcastle.org",
    "osep.stanford.edu",
    "roads.dot.ca.gov",
    "santabarbaraca.gov",
    "www.goldengate.org",
    "www.islandpackers.com",
    "www.lawa.org",
    "www.nps.gov",
    "www.parks.ca.gov",
  ]);

  function appendMessage(
    role,
    text,
    label,
    turn = null,
    { interactive = false, pending = false } = {},
  ) {
    const article = document.createElement("article");
    article.className = `message message-${role}`;
    if (pending) article.classList.add("message-pending");
    if (turn?.client_message_id) article.dataset.clientMessageId = turn.client_message_id;
    if (turn?.state) article.dataset.deliveryState = turn.state;
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = role === "user" ? "Y" : "C";
    const copy = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = label;
    const paragraph = document.createElement("p");
    appendMessageText(paragraph, text);
    copy.append(strong, paragraph);
    if (interactive && turn?.interpretation?.state === "proposal_ready") {
      if (!turn.interpretation.intents?.some(intent => intent.parameters?.end_city)) {
        const summary = buildProposalSummary(turn);
        if (summary.dataset.combined && !turn.preference_event) {
          const split = text.lastIndexOf("\n\n");
          const answer = document.createElement("p");
          if (split > 0) {
            answer.className = "copilot-change-answer";
            appendMessageText(answer, text.slice(0, split));
            paragraph.replaceChildren();
            appendMessageText(paragraph, text.slice(split + 2));
          }
          const details = document.createElement("details");
          details.className = "copilot-change-reply";
          const label = document.createElement("summary");
          label.textContent = /[\u3400-\u9fff]/.test(turn.user_message || "") ? "查看完整回覆" : "Full reply";
          details.append(label, paragraph);
          copy.replaceChildren(strong, details);
          if (split > 0) copy.append(answer);
        }
        copy.append(summary);
      }
      copy.append(buildProposalActions(turn));
    }
    if (interactive && reviseBrief && turn?.user_message?.startsWith("Plan my California trip\n")
        && !getState().session?.draft?.length && ["clarification_required", "proposal_ready"].includes(turn.interpretation?.state)) {
      copy.append(button("edit", "Edit trip request", () => reviseBrief(turn.user_message.split("\n").slice(1).join("\n"))));
    }
    if (role === "assistant" && turn?.interpretation?.state === "answered") {
      article.classList.add("message-answer");
      const answerActions = turn.preference_event?.listings?.length || turn.preference_event?.indoor || turn.preference_event?.routes || turn.preference_event?.comparison_ref || turn.preference_event?.visit || (turn.preference_event?.offer && showNearbyPick)
        ? null : buildAnswerActions(turn.interpretation, text);
      const event = turn.preference_event;
      for (const listing of event?.listings || []) appendResearch(copy, listing, /[\u3400-\u9fff]/.test(turn.user_message));
      if (event?.research) appendResearch(copy, event.research, /[\u3400-\u9fff]/.test(turn.user_message), event.visit);
      if (event?.reaction) {
        const notice = document.createElement("small");
        notice.textContent = /[\u3400-\u9fff]/.test(turn.user_message)
          ? (event.reaction.value > 0 ? "已根據回覆提高相似推薦的排序。" : "已根據回覆降低相似推薦的排序。")
          : (event.reaction.value > 0 ? "Your reply favors similar picks." : "Your reply gives similar picks less weight.");
        copy.append(notice);
      }
      if (event && !event.listings?.length && !event.reset && lastConversation?.turns?.at(-1)?.turn_id === turn.turn_id) {
        const zh = /[\u3400-\u9fff]/.test(turn.user_message);
        const actions = document.createElement("div");
        actions.className = "copilot-answer-actions preference-actions";
        const send = text => () => {
          if (lastConversation?.turns?.at(-1)?.turn_id === turn.turn_id) void startMessage(text);
        };
        const source = event.comparison_ref
          ? lastConversation.turns.find(row => row.turn_id === event.comparison_ref)?.preference_event : event;
        const options = source?.routes || source?.indoor;
        if (options) {
          const pick = event.comparison_ref && lastConversation.turns.findLast(row =>
            row.preference_event?.comparison_ref === event.comparison_ref && Number.isInteger(row.preference_event.choice_index));
          appendCheckedOptions(copy, options, zh, pick?.preference_event?.choice_index);
        } else if (event.visit?.nearby && showNearbyPick) {
          actions.append(button("map", zh ? "在地圖確認停留" : "Review visit on map",
            () => showNearbyPick(event.visit.nearby, event.visit), event.visit.plan_id !== getState().session?.accepted_plan_id));
        } else if (event.visit) {
          const mapLabel = event.visit.manual_name ? (zh ? "在地圖選擇位置" : "Choose location on map")
            : (zh ? "在地圖檢查路線" : "Review route on map");
          actions.append(button("map", mapLabel, () => reviewVisit(event.visit),
            event.visit.plan_id !== getState().session?.accepted_plan_id));
        } else if (event.research) {
          const day = getState().session?.selected_day;
          if (day && event.research.state === "CA") {
            actions.append(button("map", zh ? `在第 ${day} 天試排` : `Try on Day ${day}`,
              send(zh ? `把剛查到的這個景點加入第 ${day} 天。` : `Add the place you just found to Day ${day}.`),
              event.research.plan_id !== getState().session?.accepted_plan_id));
          }
        } else if (event.offer) {
          if (showNearbyPick) {
            actions.append(button("preview", zh ? "試排進行程" : "Try in my trip",
              () => showNearbyPick(event.offer, {minutes: 60}), event.offer.plan_id !== getState().session?.accepted_plan_id));
            actions.append(button("map", zh ? "地圖定位" : "Find on map", () => showNearbyPick(event.offer)));
          }
          actions.append(
            button("done", zh ? "喜歡" : "Like", send((zh ? "我喜歡這個推薦。" : "I like this recommendation.") + " · " + event.offer.name)),
            button("blocked", zh ? "不喜歡" : "Dislike", send((zh ? "我不喜歡這個推薦。" : "I don't like this recommendation.") + " · " + event.offer.name)),
          );
        } else {
          actions.append(
            event.reward_for
              ? button("map", zh ? "再推薦一個" : "Another pick", send(zh ? "再推薦一個。" : "Another one."))
              : button("map", zh ? "推薦附近景點" : "Get a nearby pick", send(zh ? "根據我的偏好推薦一個附近景點。" : "Recommend a nearby place for me.")),
            button("retry", zh ? "清除偏好" : "Reset preferences", send(zh ? "清除旅行偏好" : "Reset travel preferences.")),
          );
        }
        if (!event.indoor) copy.append(actions);
      }
      // A traveler may come back to a suggestion after asking a follow-up.
      // Only the most recent turn can record feedback or stage a visit.
      if (event?.offer && showNearbyPick && lastConversation?.turns?.at(-1)?.turn_id !== turn.turn_id) {
        copy.append(button("map", /[\u3400-\u9fff]/.test(turn.user_message) ? "地圖定位" : "Find on map",
          () => showNearbyPick(event.offer), event.offer.plan_id !== getState().session?.accepted_plan_id));
      }
      if (answerActions) copy.append(answerActions);
    }
    if (interactive && ["failed", "cancelled"].includes(turn?.state)) {
      copy.append(buildRecoveryActions(turn));
    }
    if (interactive && turn?.state === "blocked") {
      const actions = document.createElement("div");
      actions.className = "copilot-recovery-actions";
      actions.setAttribute("aria-label", "Conversation capacity actions");
      actions.append(
        button("settings", "Conversation settings", () => openSettings($("#transcript-settings-button"))),
        button("edit", "Edit message", () => editMessage(turn.user_message)),
      );
      copy.append(actions);
    }
    article.append(avatar, copy);
    $("#conversation").append(article);
  }

  function updateChatControls() {
    const weather = $('.quick-prompts button[data-icon="risk"]');
    if (weather) {
      const own = getState().session?.proposal?.runtime_execution?.planning_bundle?.parameters?.end_city
        || getState().workspace?.draft_capabilities?.operations?.replan_trip?.accepted_profile?.end_city;
      const routes = $("#ask-routes");
      if (routes) routes.hidden = !own;
      const worship = $("#ask-worship");
      if (worship) worship.hidden = !own || interaction().provider !== "openai";
      weather.textContent = own ? "Rainy-day options" : "Review risk repair";
      weather.dataset.prompt = own ? "If it rains, find indoor alternatives that fit my interests. Keep my hotels and stay within my driving budget."
        : "Review the safer weather repair";
    }
    const control = $("#new-chat");
    if (!control) return;
    const busy = requestActive || previewActionActive || Boolean(pendingConversationReset);
    control.disabled = busy || !lastConversation?.turns?.length;
    $("#forget-tastes").disabled = busy;
  }

  function renderPreferences(profile) {
    const details = $("#saved-tastes");
    if (!details) return;
    updateChatControls();
    const names = { nature: "nature", culture: "museums and culture", coast: "the coast",
      hiking: "trails", short_drives: "short drives" };
    const parts = [];
    const chatCount = profile?.chat_reaction_count || 0;
    const count = (profile?.feedback_count || 0) - chatCount;
    if (chatCount) parts.push(`${chatCount} reaction${chatCount === 1 ? "" : "s"} learned from your replies. Each counts half as much as a rating.`);
    for (const [values, positive, negative] of [[profile?.topics, "You like", "You avoid"],
      [profile?.chat_topics, "Your stories suggest you may enjoy", "Your stories suggest you may skip"],
      [profile?.inferred_topics, "Your feedback suggests you may like", "Your feedback suggests you may dislike"]]) {
      for (const sign of [1, -1]) {
        const selected = Object.keys(names).filter(key => values?.[key] === sign).map(key => names[key]);
        if (selected.length) parts.push(`${sign === 1 ? positive : negative} ${selected.join(", ")}.`);
      }
    }
    for (const sign of [1, -1]) {
      const labels = Object.keys(profile?.interests || {}).filter(key => profile.interests[key] === sign);
      if (labels.length) parts.push(`${sign === 1 ? "You like" : "You avoid"} ${labels.join(", ")}.`);
    }
    if (chatCount) {
      const recent = (profile.recent_ratings || []).filter(item => item.via_chat).reverse();
      const distinct = recent.filter((item, i) => recent.findIndex(other => other.place === item.place) === i);
      for (const item of distinct.slice(0, 2)) {
        parts.push(`Your reply suggests you might ${item.reward === 1 ? "enjoy" : "skip"} ${item.place}.`);
      }
    }
    if (count && !parts.length) {
      const recent = profile.recent_ratings?.at(-1);
      if (recent) parts.push(`You ${recent.reward === 1 ? "liked" : "disliked"} ${recent.place}.`);
    }
    const routes = profile?.route_choices;
    if (routes?.saved || routes?.previewed || routes?.picked) {
      parts.push("Route comparisons · " + routes.saved + " saved, " + routes.previewed
        + " in preview" + (routes.picked ? ", " + routes.picked + " picked in chat" : "")
        + ". I use these to balance driving, overnight changes and extra stops. Undo removes the choice.");
    }
    for (const hint of profile?.route_evidence || []) {
      const setting = hint.setting;
      const weather = setting.weather === "rain" ? "rainy" : setting.weather === "sun" ? "sunny" : "";
      const where = weather || setting.family || setting.rushed
        ? [weather, setting.family ? "family trips" : "trips", setting.rushed && "on a tight schedule"]
          .filter(Boolean).join(" ")
        : "everyday trips";
      const gain = { drive: "less driving", stays: "fewer hotel changes", visits: "more stops",
        matches: "more stops tied to your interests" }[hint.tradeoff];
      if (hint.overnight) {
        const { kept, switched } = hint.overnight;
        parts.push(`On ${where}, you’ve kept a hotel for ${kept} extra min of driving and switched to save ${switched} min. I’ll weigh the detour each time.`);
      } else if (hint.confidence === "mixed" || !gain) {
        parts.push(`For ${where}, I’m still unsure which tradeoff matters most.`);
      } else if (hint.confidence === "early") {
        parts.push(`For ${where}, you saved one route with ${gain}. It’s too soon to call that a pattern.`);
      } else {
        const wording = hint.confidence === "consistent" ? "across different routes" : "in similar comparisons";
        parts.push(`For ${where}, your last ${hint.count} saves favored ${gain} ${wording}.`);
      }
    }
    const choices = profile?.trip_choices;
    if (choices?.counts) {
      const labels = { preview: "previewed", map: "picked on the map", chat: "picked in chat", save: "saved" };
      const counts = Object.entries(labels).filter(([key]) => choices.counts[key])
        .map(([key, label]) => choices.counts[key] + " " + label);
      parts.push("Route choices · " + counts.join(" · ") + ".");
      if (choices.less_driving) parts.push("You’ve chosen a shorter drive before.");
      const themes = { art: "art galleries", science: "science exhibits", nature: "nature stops", history: "historic sites",
        animation: "animation exhibits", culture: "cultural stops", maritime: "maritime exhibits",
        hiking: "hikes", museum: "museums", coast: "coastal stops" };
      const hints = choices.themes.map(key => themes[key]).filter(Boolean);
      if (hints.length) parts.push("You might enjoy " + hints.join(" or ") + ".");
      const limits = [choices, ...Object.values(choices.weather || {})].map(s => s.limited || {});
      if (limits.some(l => l.time)) parts.push("Picks that could come down to timing don’t count toward your interests.");
      if (limits.some(l => l.forecast)) parts.push("Picks with unclear weather tradeoffs don’t count toward your interests.");
      for (const [key, label] of [["rain", "Rainy days"], ["sun", "Sunny days"]]) {
        const scope = choices.weather?.[key];
        if (!scope) continue;
        const types = scope.themes.map(t => themes[t]).filter(Boolean);
        if (scope.indoors) types.unshift("indoor stops");
        if (scope.outdoors) types.unshift("outdoor stops");
        if (scope.less_driving) types.push("shorter drives");
        const n = Object.values(scope.counts).reduce((a, b) => a + b, 0);
        parts.push(label + " · " + (types.length ? types.join(", ") : "no clear pattern yet")
          + " (" + n + (n === 1 ? " choice)." : " choices)."));
        if (scope.limited?.setting) parts.push("An indoor or outdoor choice alone doesn’t tell us which topics you enjoy.");
      }
      const check = profile.choice_matches;
      if (check) {
        parts.push(`When earlier choices pointed to one route, you picked it ${check.matches} out of ${check.trials} times. Ties are left out.`);
      }
      parts.push("Each comparison counts once. Saving carries the most weight. Undo removes that choice.");
    }
    const hasMemory = parts.length > 0 || count > 0;
    $("#forget-tastes").hidden = !hasMemory;
    $("#tastes-title").textContent = "Travel preferences" + (count
      ? ` · ${count} rating${count > 1 ? "s" : ""}` : hasMemory ? " · Saved" : "");
    $("#tastes-summary").textContent = !profile ? "" : parts.join(" ") || "Compare routes or tell me what you enjoy. Ratings are optional.";
    $("#tastes-scope").textContent = !profile ? "Loading preferences…" : profile.scope === "account"
      ? "Saved to your account across chats and sign-ins. New chats start without previous messages."
      : "Kept across new chats in this session only. New chats start without previous messages.";
  }

  function renderEmptyConversation() {
    const provider = providerName();
    const message = provider === "OpenAI Copilot"
      ? "What are you thinking about for this trip? Try “Would a castle tour leave time for sunset on Day 6?” We can compare ideas before you decide. Your itinerary changes only after you accept."
      : "Ask about your California trip or try “Move Griffith Observatory to day 6”. Your itinerary changes only after you accept.";
    if (provider === "OpenAI Copilot" && (getState().session?.proposal?.runtime_execution?.planning_bundle?.parameters?.end_city
        || getState().workspace?.draft_capabilities?.operations?.replan_trip?.accepted_profile?.end_city)) {
      appendMessage("assistant", "What would you like to change? Try “Find indoor stops if it rains. Keep my hotels and stay under 5 hours that day.”", provider);
      return;
    }
    appendMessage("assistant", message, provider);
  }

  function renderConversation(conversation, initialSnapshot = false) {
    const container = $("#conversation");
    const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    const previousScrollTop = container.scrollTop;
    const previousChanges = container.lastElementChild?.querySelector?.(".copilot-change-answer, .copilot-proposal-list[data-combined]");
    const readingChanges = previousChanges
      && Math.abs(previousChanges.getBoundingClientRect().top - container.getBoundingClientRect().top) < 16;
    container.replaceChildren();
    lastConversation = conversation;
    lastInterpretation = null;
    const turns = conversation?.turns || [];
    const version = conversation?.preferences
      ? JSON.stringify([conversation.preferences.version, conversation.preferences.trip_choices, conversation.preferences.route_choices, conversation.preferences.route_evidence])
      : turns.findLast(turn => turn.preference_event)?.turn_id ?? null;
    renderPreferences(pendingChoices === conversation ? null : conversation?.preferences);
    if (version !== preferenceVersion) {
      preferenceVersion = version;
      // The map and forecast already requested this account's preferences
      // during startup. Only a subsequent change invalidates those requests.
      if (!initialSnapshot) onPreferenceChange();
    }
    let interactiveIndex = -1;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn.preference_event?.indoor || turn.preference_event?.routes || turn.preference_event?.comparison_ref) break;
      if (turn.state === "failed" || turn.interpretation?.state === "proposal_ready"
          || (turn.interpretation?.state === "clarification_required" && turn.user_message?.startsWith("Plan my California trip\n"))) {
        interactiveIndex = index;
        break;
      }
    }
    // Page-handled turns (chat "undo") stay after the turns that preceded them.
    const conversationId = conversation?.conversation_id ?? null;
    const notes = localNotes.filter(note => note.conversationId === conversationId);
    // The last call also takes notes made before turns that are no longer listed.
    const appendNotes = (afterTurns) => notes.filter(note => (afterTurns === turns.length
      ? note.afterTurns >= afterTurns : note.afterTurns === afterTurns)).forEach((note) => {
      appendMessage("user", note.user_message, "You", null);
      appendMessage("assistant", note.assistant_message, "This page", null, { pending: note.pending });
    });
    appendNotes(0);
    turns.forEach((turn, index) => {
      if (index > 0) appendNotes(index);
      appendMessage("user", turn.user_message, "You", turn);
      appendMessage(
        "assistant",
        turn.assistant_message,
        turn.provider === "openai" ? "OpenAI Copilot" : "Deterministic demo",
        turn,
        { interactive: index === interactiveIndex },
      );
      if (turn.interpretation) lastInterpretation = turn.interpretation;
    });
    if (turns.length) appendNotes(turns.length);
    if (ephemeralTurn) {
      appendMessage("user", ephemeralTurn.user_message, "You", ephemeralTurn, { pending: true });
      appendMessage(
        "assistant",
        ephemeralTurn.assistant_message,
        providerName(),
        ephemeralTurn,
        { interactive: true, pending: true },
      );
    }
    if (!turns.length && !ephemeralTurn && !notes.length) renderEmptyConversation();
    // A new turn, or a dock that was hidden, always shows the newest message.
    const turnCount = turns.length + (ephemeralTurn ? 1 : 0) + notes.length;
    const grew = turnCount > renderedTurnCount;
    renderedTurnCount = turnCount;
    container.scrollTop = wasNearBottom || grew || !container.clientHeight ? container.scrollHeight : previousScrollTop;
    if (!ephemeralTurn && (grew || wasNearBottom || readingChanges)) revealOptions(container);
    lastRenderedRevision = getState().session?.revision;
  }

  function revealOptions(container) {
    const message = container.lastElementChild;
    const changes = message?.querySelector?.(".copilot-proposal-list[data-combined]");
    if (changes) {
      // Keep an accompanying factual answer directly above the changes
      // when route checks append more controls below them.
      const first = message.querySelector(".copilot-change-answer") || changes;
      container.scrollTop += first.getBoundingClientRect().top - container.getBoundingClientRect().top - 4;
      return;
    }
    if (!message?.querySelector?.(".indoor-choices")) return;
    // On a follow-up show the answer first. Only a fresh pick warrants
    // jumping directly to its card.
    const pickedNow = Number.isInteger(lastConversation?.turns?.at(-1)?.preference_event?.choice_index);
    const target = (pickedNow && message.querySelector(".indoor-option.picked")) || message;
    container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top;
  }

  function button(icon, label, action, disabled = false) {
    const control = document.createElement("button");
    control.type = "button";
    control.setAttribute("data-icon", icon);
    control.textContent = label;
    control.disabled = disabled || Boolean(getState().mutationRecovery?.blocked);
    control.addEventListener("click", action);
    return control;
  }

  // The message in flight is kept outside the page. After a reload or a server restart the
  // conversation may hold no trace of it; it is then shown again with Retry, which reads the
  // server's status before anything is sent.
  function rememberInFlight(record) {
    try { messageMemory?.write(record); } catch { /* Recovery after a reload is unavailable. */ }
  }

  function recallInFlight(conversation) {
    if (ephemeralTurn || requestActive) return;
    let saved = null;
    try { saved = messageMemory?.read() ?? null; } catch { return; }
    if (!saved) return;
    if (typeof saved.client_message_id !== "string" || typeof saved.user_message !== "string"
        || !saved.user_message || saved.user_message.length > 20_000
        || saved.session_id !== conversation.session_id
        || (saved.conversation_id && saved.conversation_id !== conversation.conversation_id)
        || (conversation.turns || []).some(turn => turn.client_message_id === saved.client_message_id)) {
      return rememberInFlight(null);
    }
    ephemeralTurn = {
      client_message_id: saved.client_message_id,
      user_message: saved.user_message,
      assistant_message: /[\u3400-\u9fff]/.test(saved.user_message)
        ? "这条消息在确认结果之前中断了。点“重试”会先查询已发送的内容，未经你确认不会重新发送。"
        : "This message was interrupted before its result was confirmed. Retry first checks what was sent. Nothing is sent again without your confirmation.",
      state: "cancelled",
    };
  }

  function buildRecoveryActions(turn) {
    const origin = conversationOrigin();
    const zh = /[\u3400-\u9fff]/.test(turn.user_message || "");
    const guarded = action => () => originIsCurrent(origin) ? action()
      : toast("This request belongs to a previous conversation. Send a new message for the current conversation.", true);
    const recovery = document.createElement("div");
    recovery.className = "copilot-recovery";
    const actions = document.createElement("div");
    actions.className = "copilot-recovery-actions";
    actions.setAttribute("aria-label", "Message recovery actions");
    const detail = document.createElement("p");
    detail.className = "copilot-recovery-detail";
    detail.setAttribute("role", "status");
    detail.hidden = true;
    const choices = document.createElement("div");
    choices.className = "copilot-recovery-choices";
    choices.hidden = true;
    const retry = button("retry", zh ? "重试" : "Retry", guarded(() => reviewRetry(turn, { origin, zh, retry, detail, choices })));
    actions.append(retry, button("edit", zh ? "编辑消息" : "Edit message", guarded(() => editMessage(turn.user_message))));
    recovery.append(actions, detail, choices);
    return recovery;
  }

  // Retry first asks the server what it knows about the message. That read sends nothing to
  // the model. Only the confirm button below starts a new attempt, and only of the steps the
  // server has no saved result for.
  async function reviewRetry(turn, { origin, zh, retry, detail, choices }) {
    if (requestActive || retry.disabled) return;
    retry.disabled = true;
    const show = text => { detail.textContent = text; detail.hidden = false; };
    let status;
    try {
      status = await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}/copilot/messages/${encodeURIComponent(turn.client_message_id)}/status`);
    } catch (error) {
      if (!originIsCurrent(origin)) return;
      retry.disabled = false;
      if (error.status === 404) {
        // A server from before this route existed. It never sends a known message identity
        // twice, so the same identity is safe to send.
        return startMessage(turn.user_message, { clientMessageId: turn.client_message_id });
      }
      return show(zh ? "暂时查不到这条请求的状态，没有重新发送。请稍后再试。" : "The status of this request could not be read. Nothing was sent again; try again in a moment.");
    }
    if (!originIsCurrent(origin)) return;
    if (status?.state === "not_received" || status?.received === false) {
      // The conversation holds no record of this message: it never arrived, or its request
      // was rolled back. The same identity is sent. The server reads every finished step from
      // its record and refuses to send a step whose result is unknown.
      retry.disabled = false;
      return startMessage(turn.user_message, { clientMessageId: turn.client_message_id });
    }
    const plan = copilotRetryPlan(status, zh);
    show(plan.summary);
    choices.replaceChildren();
    if (plan.action === "show_result") {
      if (ephemeralTurn?.client_message_id === turn.client_message_id) {
        ephemeralTurn = null;
        rememberInFlight(null);
      }
      await restoreConversation({ announce: false });
      const reply = plan.completedBy && [...document.querySelectorAll("#conversation article")]
        .findLast(article => article.dataset.clientMessageId === plan.completedBy);
      reply?.scrollIntoView({ block: "nearest" });
      // The conversation was drawn again, so the note goes to the live status line.
      setLifecycle("idle", plan.summary);
      return;
    }
    retry.disabled = false;
    if (plan.action !== "confirm") return;
    const view = button("history", plan.viewLabel, async () => {
      // Reads the saved conversation again. No request is sent to the model.
      if (originIsCurrent(origin)) await restoreConversation({ announce: true });
    });
    const confirm = button("retry", plan.confirmLabel, () => {
      if (!originIsCurrent(origin) || requestActive || confirm.disabled) return;
      // One confirmation is one attempt: the button cannot fire twice, and the server
      // honours the count it reported only once.
      confirm.disabled = true;
      retry.disabled = true;
      startMessage(turn.user_message, { retryOf: turn.client_message_id, retryGeneration: plan.generation });
    });
    choices.append(view, confirm);
    choices.hidden = false;
  }

  function stopName(stopId) {
    const workspace = getState().workspace;
    const timelineStop = workspace.timeline
      .flatMap((day) => day.stops)
      .find((stop) => stop.id === stopId);
    if (timelineStop?.name) return timelineStop.name;
    const geographyStop = (workspace.geography?.plans || [])
      .flatMap((plan) => plan?.stops?.features || [])
      .find((feature) => feature?.properties?.stop_id === stopId);
    return geographyStop?.properties?.name || stopId || "the selected stop";
  }

  function candidateName(candidateId) {
    const candidate = (getState().workspace.draft_capabilities?.candidate_choices || [])
      .find((row) => row.candidate_id === candidateId);
    return candidate?.label || candidate?.name || (candidateId ? stopName(candidateId) : "the selected candidate");
  }

  function intentDescription(intent) {
    if (intent.type === "remove_stop") {
      return `Skip ${stopName(intent.target_stop_id)} and check the road between the remaining stops.`;
    }
    if (intent.type === "replace_nearby") {
      return `Replace ${stopName(intent.target_stop_id)} with ${candidateName(intent.candidate_id)}.`;
    }
    if (intent.type === "add_candidate") {
      return `Add ${candidateName(intent.candidate_id)} to Day ${intent.destination_day || getState().session.selected_day}.`;
    }
    if (intent.type === "move_day") {
      return `Move ${stopName(intent.target_stop_id)} to Day ${intent.destination_day}.`;
    }
    if (intent.type === "keep_stop") return `Keep ${stopName(intent.target_stop_id)} in the itinerary.`;
    if (intent.type === "lock_stop") return `Preserve ${stopName(intent.target_stop_id)} as a locked commitment.`;
    if (intent.type === "mark_flexible") return `Mark ${stopName(intent.target_stop_id)} as flexible.`;
    if (intent.type === "set_stop_duration") {
      const duration = typedEditParameters(intent)?.duration;
      const name = stopName(intent.target_stop_id);
      if (!duration) return `Review the visit-duration request for ${name}.`;
      if (duration.mode === "exact") return `Set ${name} to exactly ${duration.preferred_minutes} minutes.`;
      if (duration.mode === "preferred") return `Prefer ${duration.preferred_minutes} minutes at ${name}; the evaluated plan may select a different duration.`;
      if (duration.mode === "minimum") return `Spend at least ${duration.minimum_minutes} minutes at ${name}.`;
      if (duration.mode === "maximum") return `Spend at most ${duration.maximum_minutes} minutes at ${name}.`;
      return `Spend between ${duration.minimum_minutes} and ${duration.maximum_minutes} minutes at ${name}.`;
    }
    if (intent.type === "set_stop_order") {
      return `Place ${stopName(intent.target_stop_id)} at position ${intent.parameters.sequence_index + 1} on Day ${intent.parameters.day}.`;
    }
    if (intent.type === "set_stop_role") {
      if (intent.parameters.role === "origin") return `Use ${stopName(intent.target_stop_id)} as the trip origin on the first day.`;
      if (intent.parameters.role === "destination") return `Use ${stopName(intent.target_stop_id)} as the trip destination on the last day.`;
      return `Use ${stopName(intent.target_stop_id)} as a ${intent.parameters.role.replaceAll("_", " ")}.`;
    }
    if (intent.type === "set_stop_time_window") {
      const { earliest_arrival: arrival, latest_departure: departure } = intent.parameters;
      const bounds = [arrival && `arrive no earlier than ${arrival}`, departure && `depart no later than ${departure}`].filter(Boolean);
      return `At ${stopName(intent.target_stop_id)}, ${bounds.join(" and ")}.`;
    }
    if (intent.type === "replan_trip") {
      const p = intent.parameters;
      if (p?.start_date) return `Check the fixed seven-day route from ${p.start_date}. Preview compares arrival and visit times with official access hours.`;
      if (Number.isInteger(p?.total_days)) {
        const updates = p.profile_updates || [];
        const pace = updates.includes("pace") ? p.pace : "keep accepted pace (balanced for the first plan)";
        const driving = updates.includes("max_daily_drive_minutes") ? `${p.max_daily_drive_minutes} minutes, subject to the pace limit` : "keep the existing preference and apply the pace limit";
        const placeNames = {
          hearst_castle: "Hearst Castle", channel_islands: "Channel Islands",
          redwood_national_park: "Redwood National Park", kings_canyon_national_park: "Kings Canyon National Park",
          yosemite_national_park: "Yosemite National Park", sequoia_national_park: "Sequoia National Park",
          bixby_creek_bridge_viewpoint: "Bixby Creek Bridge Viewpoint", point_lobos_state_natural_reserve: "Point Lobos State Natural Reserve",
          pfeiffer_big_sur_state_park: "Pfeiffer Big Sur State Park", golden_gate_bridge: "Golden Gate Bridge",
          stanford_university_main_quad: "Stanford University Main Quad", stearns_wharf: "Stearns Wharf",
          griffith_observatory: "Griffith Observatory", hollywood_walk_of_fame: "Hollywood Walk of Fame",
          tcl_chinese_theatre: "TCL Chinese Theatre", santa_barbara_county_courthouse: "Santa Barbara County Courthouse",
        };
        if (p.end_city) {
          const labels = getState().workspace.trip_place_labels;
          const label = id => placeNames[id] || labels?.[id] || ({
            uc_berkeley: "UC Berkeley", elephant_seal: "Elephant Seal Vista Point", santa_barbara: "Santa Barbara downtown",
          })[id] || "Unlisted stop";
          const stays = p.stay_days || [];
          const stops = [
            ...p.required_place_ids.map(id => [p.visit_days[id], label(id), p.visit_minutes[id] && p.visit_minutes[id] + " min"]),
            ...stays.map(day => [day, "Stay at the hotel", "No driving"]),
          ].sort(([a], [b]) => (a || Infinity) - (b || Infinity))
            .map(([day, place, time]) => [day ? "Day " + day : "Flexible", place, time].filter(Boolean).join(" · "));
          const filled = new Set([...Object.values(p.visit_days), ...stays]).size;
          return [p.start_city + " → " + p.end_city, p.total_days + (p.total_days === 1 ? " day" : " days"),
            p.departure_date && "Leaving " + p.departure_date,
            ...stops,
            p.excluded_place_ids.length && "Skip " + p.excluded_place_ids.map(label).join(", "),
            p.avoid_regions.length && "Avoid Big Sur", p.interests.length && "Interests · " + p.interests.join(", "),
            filled < p.total_days && "I’ll check what fits on open days."].filter(Boolean).join("\n");
        }
        const required = p.required_place_ids.map(id => placeNames[id] || candidateName(id)).join(", ") || "preserve existing visits";
        const excluded = p.excluded_place_ids.map(id => placeNames[id] || candidateName(id)).join(", ") || "no new exclusions";
        return `Plan ${p.total_days} days · Pace: ${pace} · Driving preference: ${driving} · Interests: ${p.interests.join(", ") || "keep accepted interests"}. Required: ${required}; Excluded: ${excluded}. ${p.coastal ? "Prefer coastal stops. " : ""}Preview will check road evidence and the full itinerary; nothing has been applied.`;
      }
      return "Replan the trip with these start, required-place, avoidance and coastal constraints. Preview checks official sources and road evidence before evaluation.";
    }
    if (intent.type === "route_feedback") return "Evaluate the current route using the requested travel preference.";
    return "Review this advisory suggestion.";
  }

  function buildProposalSummary(turn) {
    const { interpretation } = turn;
    const { session, workspace } = getState();
    const zh = /[\u3400-\u9fff]/.test(turn.user_message || "");
    const edits = interpretation.intents || [];
    // Old replies can still be visible after saving a different plan. Only
    // compare times from the matching parent, never from a preview or fallback.
    const combined = edits.length > 1 && edits.every(intent =>
      ["replace_nearby", "remove_stop", "move_day", "set_stop_duration"].includes(intent.type))
      && (copilotTurnIsCurrent(turn, session)
        || copilotCombinedEligibility(edits, workspace, session).alreadyStaged);
    const hash = workspace.accepted_plan_pointer?.accepted_plan_content_hash;
    const parent = combined && hash && workspace.geography?.plans?.find(plan =>
      plan.plan_id === session.accepted_plan_id && plan.content_hash === hash);
    const group = document.createElement("section");
    if (combined) group.dataset.combined = "true";
    group.className = "copilot-proposal-list";
    group.setAttribute("aria-label", "Typed Copilot suggestions");
    edits.forEach((intent, index) => {
      if (!EDIT_INTENT_TYPES.has(intent.type)) return;
      const card = document.createElement("article");
      card.className = "copilot-proposal-card";
      card.dataset.copilotIntentIndex = String(index);
      card.dataset.copilotIntentType = intent.type;
      const eyebrow = document.createElement("span");
      eyebrow.className = "copilot-card-eyebrow";
      eyebrow.textContent = "Proposed change";
      const description = document.createElement("p");
      description.textContent = intentDescription(intent);
      if (combined) {
        const target = intent.target_stop_id;
        const name = stopName(target);
        const day = acceptedDayForStop(target);
        const label = day ? (zh ? `第 ${day} 天` : `Day ${day}`) : (zh ? "建議修改" : "Proposed change");
        eyebrow.textContent = label + " · " + (index + 1) + " / " + edits.length;
        if (intent.type === "replace_nearby") description.textContent = name + " → " + candidateName(intent.candidate_id);
        if (intent.type === "remove_stop") description.textContent = (zh ? "跳過 " : "Skip ") + name;
        if (intent.type === "move_day") description.textContent = zh
          ? name + " → 第 " + intent.destination_day + " 天" : name + " → Day " + intent.destination_day;
        if (intent.type === "set_stop_duration") {
          const before = parent?.stops?.features?.find(f => f.properties?.stop_id === target)?.properties?.visit_duration_minutes;
          const after = typedEditParameters(intent)?.duration;
          if (Number.isInteger(before) && before > 0 && after?.mode === "exact") {
            const units = zh ? " 分鐘" : " min";
            description.textContent = name + "\n" + before + units + " → " + after.preferred_minutes + units;
          }
        }
        card.append(eyebrow, description);
        group.append(card);
        return;
      }
      const status = document.createElement("small");
      status.textContent = getState().session?.draft?.length && intentAlreadyDrafted(intent)
        ? "In your draft" : "Suggested change";
      card.append(eyebrow, description, status);
      group.append(card);
    });
    if (combined && getPreviewState()?.status !== "PREVIEW_INELIGIBLE") {
      const note = document.createElement("small");
      note.textContent = edits.every(intentAlreadyDrafted)
        ? (zh ? "已加入同一份草稿，確認後才會儲存。" : "Together in your draft. Save only after you review.")
        : (zh ? "一起預覽，尚未儲存。" : "Preview these together before saving.");
      group.append(note);
    }
    return group;
  }

  function intentAlreadyDrafted(intent) {
    const state = getState();
    const operation = copilotOperationForIntent(
      intent,
      state.session.selected_stop_id,
      state.session.selected_day,
    );
    return Boolean(operation) && state.session.draft.some(
      (candidate) => sameCopilotDraftOperation(candidate, operation),
    );
  }

  // The displayed route can still be for the previous request while the
  // traveler is revising it. Compare the values as well as the stop IDs.
  function awaitingOwnPreview(interpretation) {
    return interpretation?.state === "proposal_ready" && interpretation.intents?.some(intent =>
      EDIT_INTENT_TYPES.has(intent.type) && (intent.type === "replan_trip" || getState().session?.draft?.length)
      && !intentAlreadyDrafted(intent));
  }

  function buildAnswerActions(interpretation, answer) {
    const highlights = interpretation.highlights || {};
    const hasTarget = ["day_ids", "stop_ids"].some(field => Array.isArray(highlights[field]) && highlights[field].length);
    if (!hasTarget) return null;
    const actions = document.createElement("div");
    actions.className = "copilot-answer-actions";
    actions.append(button("map", "Show on map", () => showOnMap(highlights), previewActionActive));
    if (exploreAnswer && highlights.stop_ids?.length === 1 && (highlights.day_ids?.length || 0) <= 1) {
      actions.append(button("map", /[\u3400-\u9fff]/.test(answer) ? "探索附近" : "Explore nearby",
        () => showOnMap(highlights, answer), previewActionActive));
    }
    return actions;
  }

  // A fresh, fully executable proposal runs straight through stage -> optimizer ->
  // independent evaluation, so a request in chat ends with the evaluated route on
  // the map. Anything not one-click eligible keeps its manual buttons and reason.
  function autoPreviewTarget(turn, session = getState().session) {
    const interpretation = turn?.interpretation;
    if (interpretation?.state !== "proposal_ready" || !copilotTurnIsCurrent(turn, session)) return null;
    const edits = (interpretation.intents || []).filter(intent => EDIT_INTENT_TYPES.has(intent.type));
    // A new trip always gets a human review of the parsed stops first.
    if (!edits.length || edits.some(edit => edit.parameters?.end_city)) return null;
    if (edits.length > 1) {
      const intents = interpretation.intents;
      const combined = copilotCombinedEligibility(intents, getState().workspace, session);
      return combined.allowed ? intents : null;
    }
    const [intent] = edits;
    if (!copilotDraftability(intent, getState().workspace).allowed) return null;
    return copilotOneClickEligibility(intent, getState().workspace, session).allowed ? intent : null;
  }

  async function autoPreview(turn) {
    if (previewActionActive || requestActive || !autoPreviewEnabled()) return;
    const origin = conversationOrigin();
    let target = autoPreviewTarget(turn);
    const session = getState().session;
    let replaceIds = null;
    if (!target && session?.draft?.length && session.draft.every(row => row.source === "copilot" && row.operation_id)) {
      target = autoPreviewTarget(turn, { ...session, draft: [] });
      if (!target) return;
      // Auto-revision replaces the whole draft. Account for every existing
      // change, including different edits to the same stop, before using it.
      const updates = (Array.isArray(target) ? target : [target]).map(intent =>
        copilotOperationForIntent(intent, session.selected_stop_id, session.selected_day));
      if (!session.draft.every(row => updates.some(update =>
        update?.type === row.type && update.target === row.target))) return;
      replaceIds = session.draft.map(row => row.operation_id);
    }
    if (!target) return;
    await previewIntentFromCopilot(target, null, replaceIds);
    if (!originIsCurrent(origin)) return;
    const preview = getPreviewState();
    if (preview?.status === "PREVIEW_RENDERED" || preview?.status === "PREVIEW_DATA_READY") {
      const route = getState().route;
      if (route !== "/app/map" && route !== "/app/itinerary") navigate("/app/map");
      if (window.matchMedia("(max-width: 820px)").matches) close();
    }
  }

  function autoPreviewEnabled() {
    try { return localStorage.getItem("copilot.autoPreview") !== "off"; } catch { return true; }
  }

  function buildProposalActions(turn) {
    const interpretation = turn.interpretation;
    const origin = conversationOrigin();
    const current = () => originIsCurrent(origin) && copilotTurnIsCurrent(turn, getState().session);
    const staleReason = "This suggestion belongs to an older workspace state. Ask again for the current route or open Changes to review unsaved edits.";
    const guarded = (action) => (event) => current() ? action(event) : toast(staleReason, true);
    const actions = document.createElement("div");
    actions.className = "copilot-proposal-actions";
    actions.setAttribute("aria-label", "Copilot proposal actions");
    const waiting = awaitingOwnPreview(interpretation);
    // Keep read-only evidence available while the new draft or its route is being checked.
    const evidence = button("evidence", "Review evidence", openEvidence);
    evidence.dataset.copilotAction = "evidence";
    if (waiting && previewActionActive) {
      actions.append(evidence);
      return actions;
    }
    const highlights = interpretation.highlights || {};
    const hasHighlights = ["day_ids", "stop_ids", "segment_ids", "candidate_ids"]
      .some((field) => Array.isArray(highlights[field]) && highlights[field].length > 0);
    if (hasHighlights) actions.append(button("map", "Show on map", guarded(() => showOnMap(highlights)), previewActionActive || !current()));

    const editIntents = (interpretation.intents || [])
      .map((intent, index) => ({
        intent,
        index,
        actionability: copilotDraftability(intent, getState().workspace),
      }))
      .filter(({ intent }) => EDIT_INTENT_TYPES.has(intent.type));
    // Reopening a checked route should never run the solver or stage the change again.
    const reviewableRoute = () => {
      const {session, workspace, undoPending, workspaceSyncPending, workspaceConflict, mutationRecovery} = getState();
      const proposal = session.proposal;
      if (!editIntents.length || undoPending || workspaceSyncPending || workspaceConflict || mutationRecovery?.blocked
          || !proposal) return null;
      const preview = getPreviewState();
      if (!(proposal.state === "eligible" && proposal.acceptance_eligible)
          && !(preview?.editReview && preview.editReview.content_hash === proposal.edit_review?.content_hash)) return null;
      if (preview?.status !== "PREVIEW_RENDERED" || !preview.planId || !preview.contentHash
          || preview.mapPlanId !== preview.planId || preview.planId !== proposal.child_plan_id
          || preview.contentHash !== proposal.child_plan_content_hash) return null;
      const match = editIntents.length > 1
        ? copilotCombinedEligibility(interpretation.intents, workspace, session)
        : copilotOneClickEligibility(editIntents[0].intent, workspace, session);
      return match.allowed && match.alreadyStaged ? preview : null;
    };
    const ready = reviewableRoute();
    // A weather fix can extend a skip request. In that case the original
    // suggestion is already included, so do not offer to stage it again.
    if (!ready && editIntents.length && editIntents.every(({ intent }) =>
      ["remove_stop", "keep_stop"].includes(intent.type) && intentAlreadyDrafted(intent))) {
      const result = buildPreviewResult();
      if (result && ["PREVIEW_RUNNING", "PREVIEW_DATA_READY", "PREVIEW_RENDERED", "PREVIEW_INELIGIBLE"]
          .includes(getPreviewState()?.status)) {
        actions.replaceChildren(result);
        return actions;
      }
    }
    // A manual Add can make this exact suggestion one part of a larger
    // draft. Acknowledge it without authorizing a partial preview or replay.
    const total = getState().session.draft.length;
    if (!ready && editIntents.length && total > editIntents.length && editIntents.every(({intent, actionability}) =>
      intent.target_stop_id && actionability.allowed && intentAlreadyDrafted(intent))) {
      const note = document.createElement("p");
      note.className = "copilot-proposal-note";
      note.textContent = `Included in your ${total} changes. Review them together before saving.`;
      const changes = button("compare", "Review all changes", () => {
        if (!originIsCurrent(origin)) return toast(staleReason, true);
        close();
        navigate("/app/repairs");
      });
      actions.append(note, changes, evidence);
      return actions;
    }
    if (ready) {
      const review = button("map", "Review route on map", () => {
        const latest = originIsCurrent(origin) && reviewableRoute();
        if (!latest || latest.planId !== ready.planId || latest.contentHash !== ready.contentHash) {
          return toast("The route changed. Review the latest itinerary.", true);
        }
        close();
        if (getState().route !== "/app/map") navigate("/app/map");
      }, previewActionActive);
      review.classList.add("copilot-primary-action");
      actions.replaceChildren(review);
    } else if (editIntents.length > 1) {
      const intents = interpretation.intents;
      const eligibility = copilotCombinedEligibility(intents, getState().workspace, getState().session);
      const status = getPreviewState()?.status;
      if (eligibility.alreadyStaged && ["PREVIEW_RUNNING", "PREVIEW_DATA_READY"].includes(status)) {
        actions.replaceChildren(buildPreviewResult(), evidence);
        return actions;
      }
      if (eligibility.alreadyStaged && status === "PREVIEW_INELIGIBLE"
          && editIntents.every(({intent}) => intent.type === "set_stop_duration")) {
        const zh = /[\u3400-\u9fff]/.test(turn.user_message);
        const revise = button("edit", zh ? "修改停留時間" : "Edit visit times", () => {
          if (!originIsCurrent(origin)
              || !copilotCombinedEligibility(intents, getState().workspace, getState().session).alreadyStaged) {
            return toast(staleReason, true);
          }
          const input = $("#copilot-input");
          if (input.value) return input.focus();
          editMessage(turn.user_message);
        }, previewActionActive);
        revise.classList.add("copilot-primary-action");
        actions.replaceChildren(buildPreviewResult(), revise, evidence);
        return actions;
      }
      const canUse = current() || eligibility.alreadyStaged;
      const preview = button("preview", "Preview combined repair", () => {
        if (!originIsCurrent(origin) || (!current() && !copilotCombinedEligibility(intents, getState().workspace, getState().session).alreadyStaged)) return toast(staleReason, true);
        return previewIntentFromCopilot(intents);
      }, previewActionActive || !canUse || !eligibility.allowed);
      preview.classList.add("copilot-primary-action");
      const add = button(eligibility.alreadyStaged ? "done" : "add",
        eligibility.alreadyStaged ? "All changes added to draft" : "Add all to draft",
        guarded(() => addIntentToDraft(intents)), previewActionActive || !current() || !eligibility.allowed || eligibility.alreadyStaged);
      actions.append(preview, add);
      const note = document.createElement("p");
      note.className = "copilot-proposal-note";
      note.textContent = !canUse ? staleReason : eligibility.reason || (eligibility.alreadyStaged
        ? "All requested changes are staged. Preview evaluates this exact combined draft."
        : "Preview all changes together on the map. Your saved trip stays the same until you confirm.");
      actions.append(note);
    } else editIntents.forEach(({ intent, index, actionability }) => {
      const row = document.createElement("div");
      row.className = "copilot-proposal-action-row";
      row.dataset.copilotIntentIndex = String(index);
      row.dataset.copilotIntentType = intent.type;
      const actionTarget = intentDescription(intent);
      const actionContext = intent.type === "replan_trip" ? "trip plan" : actionTarget;
      const actionLabel = document.createElement("strong");
      actionLabel.className = "copilot-action-target";
      const ownTrip = intent.type === "replan_trip" && intent.parameters?.end_city;
      actionLabel.textContent = actionTarget;
      if (ownTrip) actionLabel.style.whiteSpace = "pre-line";
      row.append(actionLabel);
      const draft = getState().session.draft[0];
      if (current() && previewWithMapVisits && actionability.allowed && editIntents.length === 1
          && !ownTrip && intent.type === "replan_trip" && draft?.type === "replan_trip" && draft.parameters.map_visits) {
        const combined = withMapVisits(draft.parameters, intent.parameters);
        const places = draft.parameters.map_visits.map(v => v.name).join(", ");
        if (combined?.map_days && intent.parameters.total_days) {
          actionLabel.textContent = `Try ${combined.map_days} days with your current pace and driving limits`;
        }
        const note = document.createElement("p");
        const nights = combined?.locked_nights;
        const keep = nights?.length ? `Keep your hotel on ${nights.map(d => "night " + d).join(", ")}. ` : "";
        note.textContent = combined ? `Keep your map visits to ${places}. ${keep}This replaces the draft preview only.`
          : "This request conflicts with your map draft. Your places are unchanged.";
        row.append(note);
        if (combined) row.append(button("preview", "Preview with my places", guarded(async event => {
          event.currentTarget.disabled = true;
          close();
          await previewWithMapVisits(combined, draft.operation_id);
        }), previewActionActive));
        actions.append(row);
        return;
      }
      const previewEligibility = copilotOneClickEligibility(intent, getState().workspace, getState().session);
      // Staging increments the revision. Preview consumes that exact server-owned
      // draft; it does not replay a stale suggestion or authorize another Add.
      if (actionability.allowed && (current() || (previewEligibility.allowed && previewEligibility.alreadyStaged))) {
        const preview = button(
          "preview", ownTrip ? "Preview my trip" : "Preview this repair",
          (event) => {
            if (!originIsCurrent(origin)) return toast(staleReason, true);
            const latest = copilotOneClickEligibility(intent, getState().workspace, getState().session);
            if (!current() && !(latest.allowed && latest.alreadyStaged)) return toast(staleReason, true);
            return previewIntentFromCopilot(intent, event.currentTarget);
          },
          previewActionActive || !previewEligibility.allowed,
        );
        preview.classList.add("copilot-primary-action");
        if (ownTrip) preview.setAttribute("aria-label", "Preview my trip");
        else preview.setAttribute("aria-label", `Preview this repair: ${actionContext}`);
        row.append(preview);
        const alreadyAdded = intentAlreadyDrafted(intent);
        const add = button(
          alreadyAdded ? "done" : "add", alreadyAdded ? "Added to draft" : "Add to draft",
          guarded(() => addIntentToDraft(intent)),
          previewActionActive || alreadyAdded || !current(),
        );
        add.setAttribute("aria-label", `${alreadyAdded ? "Added to draft" : "Add to draft"}: ${actionContext}`);
        row.append(add);
        if (!previewEligibility.allowed) {
          const note = document.createElement("p");
          note.className = "copilot-proposal-note";
          note.textContent = !alreadyAdded && intent.target_stop_id && total
              && getState().session.draft.every(op => op.target !== intent.target_stop_id)
            ? "Your other changes are still in the draft. Add this one to preview them together."
            : previewEligibility.reason;
          row.append(note);
        } else if (alreadyAdded) {
          const note = document.createElement("p");
          note.className = "copilot-proposal-note";
          note.textContent = "This exact suggestion is staged. Preview checks the roads and timing before you decide.";
          row.append(note);
        }
      } else {
        const unavailable = button("blocked", "Cannot add to draft", () => {}, true);
        unavailable.setAttribute("aria-label", `Cannot add to draft: ${actionContext}`);
        row.append(unavailable);
        const note = document.createElement("p");
        note.className = "copilot-proposal-note";
        note.textContent = current() ? actionability.reason : staleReason;
        row.append(note);
      }
      actions.append(row);
    });

    actions.append(button("compare", "Compare", () => navigate("/app/compare"), previewActionActive), evidence);
    const previewCard = waiting ? null : buildPreviewResult();
    if (previewCard) actions.append(previewCard);
    return actions;
  }

  function validSet(field) {
    const state = getState();
    if (field === "stop_ids") return new Set((state.previewTimeline || state.acceptedTimeline || state.workspace.timeline).flatMap((day) => day.stops.map((stop) => stop.id)));
    if (field === "day_ids") return new Set((state.previewTimeline || state.acceptedTimeline || state.workspace.timeline).map((day) => day.day));
    if (field === "segment_ids") {
      return new Set(state.session.selected_segment_id ? [state.session.selected_segment_id] : []);
    }
    if (field === "candidate_ids") return new Set((state.workspace.draft_capabilities?.candidate_choices || []).map((candidate) => candidate.candidate_id));
    return new Set();
  }

  function firstValidated(highlights, field) {
    const allowed = validSet(field);
    return (highlights[field] || []).find((value) => allowed.has(value)) ?? null;
  }

  function acceptedDayForStop(stopId) {
    if (stopId === null) return null;
    const state = getState();
    return (state.acceptedTimeline || state.workspace.timeline).find(
      (day) => day.stops.some((stop) => stop.id === stopId),
    )?.day ?? null;
  }

  async function showOnMap(highlights, answer = null) {
    const patch = {};
    const stop = firstValidated(highlights, "stop_ids");
    // Answers can mention other days for lodging. Pair the stop with its
    // current itinerary day, even when those lists have different orders.
    const preview = getState().previewTimeline;
    const day = preview
      ? preview.find(row => row.stops.some(item => item.id === stop))?.day ?? firstValidated(highlights, "day_ids")
      : acceptedDayForStop(stop) ?? firstValidated(highlights, "day_ids");
    const segment = firstValidated(highlights, "segment_ids");
    const candidate = firstValidated(highlights, "candidate_ids");
    if (day !== null) {
      patch.selected_day = day;
      patch.selected_stop_id = stop;
    }
    if (segment !== null) patch.selected_segment_id = segment;
    if (candidate !== null) patch.selected_candidate_id = candidate;
    if (!Object.keys(patch).length) return toast("This proposal has no validated map target.", true);
    const session = getState().session;
    if (answer && (!stop || acceptedDayForStop(stop) !== day)) return toast("Choose a stop on your current trip.", true);
    const previewId = session.proposal?.child_plan_id;
    if (await selectContext(patch)) {
      const state = getState();
      const current = state.session;
      if (current?.proposal?.child_plan_id !== previewId) return;
      if (current?.session_id !== session?.session_id || current?.accepted_plan_id !== session?.accepted_plan_id) return;
      // Opening a specific stop is distinct from asking for nearby suggestions.
      // Keep the pin clear and avoid a background lookup on a soon-stale revision.
      // Leave an open Explore layer and the stored settings alone.
      if (!answer && stop && current.selected_stop_id === stop && current.selected_day === day
          && state.route !== "/app/map" && state.interestRegions?.enabled) {
        state.interestRegions.enabled = false;
      }
      navigate("/app/map");
      close();
      if (answer && current.selected_stop_id === stop && current.selected_day === day) exploreAnswer(answer);
    }
  }

  function buildPreviewResult() {
    const preview = getPreviewState();
    if (!preview || preview.status === "PARENT_RENDERED") return null;
    const card = document.createElement("section");
    card.className = "copilot-preview-result";
    card.dataset.previewState = preview.status;
    if (preview.planId) card.dataset.previewPlanId = preview.planId;
    if (preview.mapPlanId) card.dataset.renderedMapPlanId = preview.mapPlanId;
    const title = document.createElement("strong");
    const description = document.createElement("p");
    if (preview.status === "PREVIEW_RUNNING") {
      title.textContent = "Checking your route";
      description.textContent = "You can keep exploring the map. Your saved trip stays the same.";
    } else if (preview.status === "PREVIEW_DATA_READY") {
      title.textContent = "Route calculated";
      description.textContent = "You can review the itinerary while the new route appears on the map.";
    } else if (preview.status === "PREVIEW_RENDERED" && preview.planId === preview.mapPlanId) {
      title.textContent = preview.editReview ? "Changes ready · weather alert remains" : "Preview ready";
      description.textContent = preview.editReview ? preview.message : "Review the new route on the map. Your saved trip stays the same until you accept.";
    } else if (preview.status === "PREVIEW_INELIGIBLE") {
      title.textContent = preview.fixLabel ? "Check the weather change" : "This route needs another change";
      description.textContent = preview.message || "This route didn’t pass the trip checks. Your saved trip is unchanged.";
    } else if (["PREVIEW_BLOCKED", "PREVIEW_NOT_EVALUATED"].includes(preview.status)) {
      title.textContent = "We couldn’t check this route";
      description.textContent = preview.message || "Try changing the stops or visit times. Your saved trip is unchanged.";
    } else if (preview.planId && ["MAP_IDENTITY_FAILED", "MAP_RENDER_FAILED"].includes(preview.status)) {
      title.textContent = "Evaluation complete · Map unavailable";
      description.textContent = preview.message;
      card.append(title, description, button("map", "Review itinerary", () => {
        navigate("/app/itinerary");
        close();
      }));
      return card;
    } else {
      title.textContent = "Preview could not be verified";
      description.textContent = preview.message || "The accepted itinerary remains authoritative. Review the visible error before retrying.";
      card.classList.add("is-error");
    }
    card.append(title, description);
    if (preview.status === "PREVIEW_INELIGIBLE" && preview.fixLabel) {
      // app.js owns the click: it stages the replacement and re-runs the preview.
      const fix = document.createElement("button");
      fix.type = "button";
      fix.className = "primary";
      fix.dataset.unsafeStopFix = "";
      fix.textContent = preview.fixLabel;
      fix.disabled = requestActive || previewActionActive;
      card.append(fix);
    }
    return card;
  }

  function syncPreviewLifecycle() {
    if (getState().mutationRecovery?.blocked) {
      if (getState().mutationRecovery.status === "checking") return;
      setLifecycle("awaiting_confirmation", "The saved action has not been confirmed. Use Check saved action, Retry saved action or Cancel pending action before making another edit.");
      return;
    }
    const preview = getPreviewState();
    if (!preview) return;
    const latest = lastConversation?.turns?.at(-1)?.interpretation;
    if (awaitingOwnPreview(latest)
        && (preview.status !== "PARENT_RENDERED" || latest.intents.some(intent => intent.type === "replan_trip"))) {
      if (requestActive || previewActionActive) return;
      const current = copilotTurnIsCurrent(lastConversation.turns.at(-1), getState().session);
      if (!current && !getState().session?.draft?.length) {
        setLifecycle("idle", "This suggestion belongs to an earlier trip. Ask again for the current route.");
        return;
      }
      setLifecycle("proposal_ready", getState().session?.draft?.length
        ? "This trip proposal has not been previewed. Review your unsaved changes first."
        : "This trip proposal has not been previewed. Preview it to see the route and stays.");
      return;
    }
    const region = $("#copilot-lifecycle");
    if (region?.dataset.state === "awaiting_confirmation") {
      setLifecycle(getState().session?.draft?.length ? "proposal_ready" : "idle",
        "Saved action checked. Review the current draft before continuing.");
      if (region) region.dataset.previewState = preview.status;
    }
    if (preview.status === "PARENT_RENDERED") {
      // Draft mutations withdraw the evaluated preview even when the parent
      // map is already ready and emits no new map acknowledgement.
      const stagedChanged = stagedLifecycle && (!originIsCurrent(stagedLifecycle.origin)
        || !stagedLifecycle.intents.every(intentAlreadyDrafted));
      if ((!region?.dataset.previewState && !stagedChanged) || requestActive || previewActionActive) return;
      setLifecycle(getState().session?.draft?.length ? "proposal_ready" : "idle",
        getState().session?.draft?.length
          ? "Draft changed. Run Preview repair to update the itinerary and map."
          : "Showing the accepted itinerary. No evaluated preview is active.");
    } else if (preview.status === "PREVIEW_RUNNING") {
      setLifecycle("preview_running", "Checking roads, stops and travel times…");
    } else if (preview.status === "PREVIEW_DATA_READY") {
      setLifecycle("preview_rendering", "Route checked. Drawing it on the map…");
    } else if (preview.status === "PREVIEW_RENDERED" && preview.planId === preview.mapPlanId) {
      setLifecycle("preview_rendered", preview.editReview ? "Review changes · weather alert remains" : "Review the route before accepting");
    } else if (preview.status === "PREVIEW_INELIGIBLE") {
      // Keep the first issue in the compact header. The card holds all findings.
      const issue = preview.message?.split(/(?<=\.)\s+/, 1)[0];
      setLifecycle("preview_ineligible", preview.fixLabel ? "Review the weather conflict" : issue || "Your saved trip is unchanged");
    } else if (["PREVIEW_BLOCKED", "PREVIEW_NOT_EVALUATED"].includes(preview.status)) {
      setLifecycle("failed", preview.message || "No child was evaluated; the accepted itinerary remains active");
    } else if (preview.planId && ["MAP_IDENTITY_FAILED", "MAP_RENDER_FAILED"].includes(preview.status)) {
      setLifecycle("preview_map_unavailable", preview.message);
    } else if (["PREVIEW_FAILED", "MAP_IDENTITY_FAILED", "MAP_RENDER_FAILED"].includes(preview.status)) {
      setLifecycle("failed", preview.message || "The preview could not be verified; the accepted itinerary remains authoritative");
    }
    if (region) region.dataset.previewState = preview.status;
  }

  function previewStateChanged() {
    conversationOrigin();
    // Resizing the map changes its render status. Let the reader finish
    // comparing this same offer, but retire it on a new session revision.
    const transcript = $("#conversation");
    const comparing = transcript.querySelector?.(".trip-options[open]") || transcript.querySelector?.(".indoor-choices");
    if (getState().session?.revision !== lastRenderedRevision || !comparing) {
      renderConversation(lastConversation);
    }
    syncPreviewLifecycle();
  }

  async function addIntentToDraft(intent) {
    if (previewActionActive || requestActive) return;
    if ((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending)) return;
    const origin = conversationOrigin();
    const actionability = Array.isArray(intent)
      ? copilotCombinedEligibility(intent, getState().workspace, getState().session)
      : copilotDraftability(intent, getState().workspace);
    if (!actionability.allowed) {
      return toast(actionability.reason, true);
    }
    previewActionActive = true;
    setSubmitting(requestActive);
    $$(".copilot-proposal-actions button").forEach((buttonControl) => {
      buttonControl.disabled = true;
    });
    try {
      const added = await addDraft(intent);
      if (!originIsCurrent(origin)) return;
      if (added) {
        const stagedRevision = getState().session.revision;
        const restored = await restore({ announce: false });
        if (!originIsCurrent(origin)) return;
        const stillStaged = (Array.isArray(intent) ? intent : [intent]).every(intentAlreadyDrafted);
        if (restored && stillStaged && getState().session.revision === stagedRevision) {
          setLifecycle("proposal_ready", "Draft staged. The accepted itinerary and map are unchanged");
          stagedLifecycle = { origin, intents: structuredClone(Array.isArray(intent) ? intent : [intent]) };
        }
      } else {
        if (getState().mutationRecovery?.blocked) syncPreviewLifecycle();
        else if (getState().lastDraftErrorCode === "draft_no_effect") setLifecycle("answered", "The trip already matches this suggestion, so there was nothing to change");
        else setLifecycle("failed", "The suggestion was not staged");
      }
    } finally {
      if (origin.epoch === conversationEpoch) {
        previewActionActive = false;
        setSubmitting(requestActive);
        renderConversation(lastConversation);
        syncPreviewLifecycle();
      }
    }
  }

  async function previewIntentFromCopilot(intent, control, replaceIds = null) {
    if (previewActionActive || requestActive) return;
    if ((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending)) return;
    const origin = conversationOrigin();
    const navigationRevision = getState().navigationRevision;
    const eligibility = (session = getState().session) => Array.isArray(intent)
      ? copilotCombinedEligibility(intent, getState().workspace, session)
      : copilotOneClickEligibility(intent, getState().workspace, session);
    const initial = eligibility(replaceIds ? { ...getState().session, draft: [] } : getState().session);
    if (!initial.allowed) return toast(initial.reason, true);
    previewActionActive = true;
    setSubmitting(requestActive);
    $$(".copilot-proposal-actions button").forEach((buttonControl) => {
      if (buttonControl.dataset.copilotAction !== "evidence") buttonControl.disabled = true;
    });
    setLifecycle("preview_running", initial.alreadyStaged
      ? "Checking the route again…"
      : "Preparing a copy of your trip…");
    let releaseLayout;
    try {
      if (replaceIds) renderConversation(lastConversation);
      if (!initial.alreadyStaged) {
        const added = await addDraft(intent, replaceIds);
        if (!originIsCurrent(origin)) return;
        if (!added) {
          if (getState().lastDraftErrorCode === "draft_no_effect") {
            setLifecycle("answered", "The trip already matches this suggestion, so there was nothing to change");
          } else {
            setLifecycle("failed", "The suggestion was not staged, so preview did not run");
          }
          return;
        }
      }
      if (!originIsCurrent(origin)) return;
      const current = eligibility();
      if (!current.allowed || !current.alreadyStaged) {
        setLifecycle("failed", "The staged operation no longer matches this suggestion");
        return;
      }
      const previewed = await previewDraft(Array.isArray(intent) ? { expectedCopilotOperations: intent.map(item => copilotOperationForIntent(item)) } : { expectedCopilotOperation: copilotOperationForIntent(
        intent, getState().session.selected_stop_id, getState().session.selected_day,
      ) });
      if (!originIsCurrent(origin)) return;
      if (!previewed) {
        setLifecycle("failed", getPreviewState()?.message || "The draft remains staged, but preview did not complete");
        return;
      }
      const completed = getState();
      const opensMap = () => intent?.parameters?.end_city || window.matchMedia?.("(max-width: 820px)")?.matches;
      if ((completed.session.proposal?.state === "eligible" || getPreviewState()?.editReview) && !$("#copilot-dock").hidden
          && completed.navigationRevision === navigationRevision && opensMap()) {
        releaseLayout = holdPreviewLayout?.();
      }
      const handoff = {
        epoch: completed.previewRuntime?.epoch,
        revision: completed.session.revision,
        childPlanId: completed.session.proposal?.child_plan_id,
        contentHash: completed.session.proposal?.child_plan_content_hash,
        draft: canonicalParameters({ draft: completed.session.draft }),
      };
      // A slow chat refresh must never leave the verified route waiting
      // indefinitely. This deadline covers only the read after preview.
      const restored = await restore({ announce: false, signal: AbortSignal.timeout(15000), preview: previewed });
      if (!originIsCurrent(origin)) return;
      syncPreviewLifecycle();
      if (restored && !$("#copilot-dock").hidden && getState().navigationRevision === navigationRevision && opensMap()) {
        const state = getState();
        const proposal = state.session.proposal;
        const preview = getPreviewState?.();
        if (proposal?.schema_version === "draft-preview-v1" && (proposal.state === "eligible" || preview?.editReview)
            && handoff.childPlanId && handoff.contentHash
            && Number.isSafeInteger(handoff.epoch) && state.previewRuntime?.epoch === handoff.epoch
            && state.session.revision === handoff.revision
            && canonicalParameters({ draft: state.session.draft }) === handoff.draft
            && proposal.child_plan_id === handoff.childPlanId
            && proposal.child_plan_content_hash === handoff.contentHash
            && preview?.planId === handoff.childPlanId && preview.contentHash === handoff.contentHash
            && (preview.status === "PREVIEW_DATA_READY"
              || preview.status === "PREVIEW_RENDERED" && preview.mapPlanId === handoff.childPlanId)
            && !(state.undoPending || state.mutationRecovery?.blocked || state.workspaceConflict || state.workspaceSyncPending)) {
          navigate("/app/map");
          close();
        }
      }
    } finally {
      releaseLayout?.();
      if (origin.epoch === conversationEpoch) {
        previewActionActive = false;
        setSubmitting(requestActive);
        renderConversation(lastConversation);
      }
    }
  }

  function editMessage(message) {
    const input = $("#copilot-input");
    input.value = message;
    resizeInput();
    // Assigning .value skips the input listener. Sign-out closes access
    // to this account's draft before the pagehide fallback runs.
    onComposerChange();
    if (message) input.focus();
  }

  function updateProviderPresentation() {
    const provider = providerName();
    $("#copilot-provider-label").textContent = provider;
    $("#copilot-title").textContent = provider;
    const disclosure = $("#copilot-disclosure");
    disclosure.hidden = false;
    disclosure.textContent = copilotDisclosure(interaction().provider, globalThis.window, true);
    const details = $("#transcript-storage");
    if (details) details.textContent = copilotDisclosure(interaction().provider, globalThis.window);
  }

  function renderContext() {
    const state = getState();
    const selected = getSelectedStop();
    const selectedCandidate = (state.workspace.draft_capabilities?.candidate_choices || [])
      .find((candidate) => (candidate.candidate_id || candidate.stop_id || candidate.id) === state.session.selected_candidate_id);
    const selectedAlternative = (state.workspace.alternatives || [])
      .find((alternative) => (alternative.plan_id || alternative.id) === state.session.selected_alternative_id);
    // Chips say what the Copilot will look at. The run and revision are
    // debugging details; keep them in the tooltip instead of the chip row.
    const values = [
      state.session.selected_day ? `Day ${state.session.selected_day}` : "No day selected",
      selected?.name || (state.session.selected_segment_id ? "Selected drive" : "No stop selected"),
      ...(state.session.draft?.length ? [`Draft · ${state.session.draft.length}`] : []),
      ...(state.session.selected_candidate_id ? [`Candidate: ${selectedCandidate?.label || selectedCandidate?.name || state.session.selected_candidate_id}`] : []),
      ...(state.session.selected_alternative_id ? [`Alternative: ${selectedAlternative?.method_label || selectedAlternative?.label || selectedAlternative?.name || "Selected repair"}`] : []),
    ];
    const contextPrompt = $("#ask-trip-context");
    if (contextPrompt) {
      const draft = state.session.draft?.length > 0 && providerName() === "OpenAI Copilot";
      contextPrompt.textContent = draft ? "Compare draft" : "About this day";
      contextPrompt.dataset.prompt = draft
        ? "Compare my draft with my saved trip. What changes for driving, visit time, hotels and weather risk? Separate preview results from anything still unchecked."
        : "What should I know about the stops on the selected day?";
    }
    const chips = $("#context-chips");
    chips.title = `Run: ${state.registry.label} · Revision ${state.session.revision}${state.session.selected_segment_id ? ` · Segment: ${state.session.selected_segment_id}` : ""}`;
    chips.replaceChildren(...values.map((value) => {
      const chip = document.createElement("span");
      chip.textContent = value;
      return chip;
    }));
  }

  function previewConversation(preview, session) {
    // Only reuse the transcript already displayed for this exact chat. An
    // intervening turn, a replay or a missing stamp needs a full restore.
    const unchanged = preview?.preferences && lastConversation && session?.proposal?.state === "eligible"
      && preview.session_id === session.session_id && preview.revision === session.revision
      && preview.plan_id === session.proposal?.child_plan_id
      && preview.conversation_id === session.conversation_id
      && Number.isSafeInteger(preview.conversation_revision)
      && preview.conversation_revision === lastConversation.revision
      && typeof preview.conversation_updated_at === "string"
      && preview.conversation_updated_at === lastConversation.updated_at
      && validConversation({ conversation: lastConversation, session });
    return unchanged ? { conversation: lastConversation, session, preferences: preview.preferences } : null;
  }

  async function restoreConversation({ announce = true, signal, startup = false, preview = null } = {}) {
    const origin = conversationOrigin();
    const initialRevision = getState().session?.revision;
    const epoch = ++restoreEpoch;
    updateProviderPresentation();
    let received = false;
    try {
      const payload = previewConversation(preview, getState().session)
        || await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}/conversation`, { signal });
      if (epoch !== restoreEpoch || !originIsCurrent(origin)) return { status: "superseded" };
      received = true;
      if (!validConversation(payload)) throw new Error("The conversation response did not match its session owner.");
      let projection = null;
      if (payload.session.accepted_plan_id !== getState().session.accepted_plan_id) {
        const beforeRead = { ...getState().session };
        projection = await api(`/api/sessions/${encodeURIComponent(origin.sessionId)}`, { signal });
        if (epoch !== restoreEpoch || !originIsCurrent(origin)
            || getState().session.revision !== beforeRead.revision
            || getState().session.conversation_id !== beforeRead.conversation_id) return { status: "superseded" };
        if (!["session_id", "trip_id", "run_id", "revision", "conversation_id", "accepted_plan_id"]
          .every(field => projection?.session?.[field] === payload.session[field])) {
          throw new Error("The saved trip changed during recovery. Refresh to read its current conversation and map.");
        }
      }
      if (!adoptSession(payload.session, projection)) return { status: "superseded" };
      conversationOrigin();
      recallInFlight(payload.conversation);
      const initialSnapshot = startup && !lastConversation && !projection && payload.session.revision === initialRevision;
      renderConversation({ ...payload.conversation, preferences: payload.preferences }, initialSnapshot);
      if (announce) setLifecycle("idle", "Conversation restored");
      return { status: "restored" };
    } catch (error) {
      if (epoch !== restoreEpoch || !originIsCurrent(origin)) return { status: "superseded" };
      if (!lastConversation) renderConversation(null);
      if (announce) setLifecycle("failed", "Conversation could not be restored");
      toast(signal?.aborted ? "Chat took too long to refresh. Check the current route before saving." : error.message, true);
      return { status: received || Number.isInteger(error.status) || error.name === "SyntaxError" ? "invalid" : "failed" };
    }
  }

  async function restore(options) {
    return (await restoreConversation(options)).status === "restored";
  }

  async function restoreAfterDeletion() {
    resetConversation();
    const pending = {};
    pendingConversationReset = pending;
    setSubmitting(false);
    try { await restore(); }
    finally {
      if (pendingConversationReset === pending) {
        pendingConversationReset = null;
        setSubmitting(false);
      }
    }
  }

  function resizeInput() {
    const input = $("#copilot-input");
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  function appendCanonicalTurnLocally(turn) {
    const turns = [...(lastConversation?.turns || [])]
      .filter((candidate) => candidate.client_message_id !== turn.client_message_id);
    renderConversation({ ...(lastConversation || {}), turns: [...turns, turn] });
  }

  function cancelActiveRequest() {
    if (!activeRequest) return;
    setLifecycle("cancelling", "Stopping local wait");
    activeRequest.controller.abort();
  }

  function handleStreamEvent(event, epoch) {
    if (!requestIsCurrent(epoch) || !ephemeralTurn) return;
    if (event.type === "message.accepted") {
      ephemeralTurn.assistant_message = "Reading the current itinerary…";
      ephemeralTurn.state = "sending";
      setLifecycle("sending", "Request accepted");
    } else if (event.type === "assistant.status") {
      ephemeralTurn.assistant_message = event.message;
      ephemeralTurn.state = event.state;
      setLifecycle(event.state, event.message);
    }
    renderConversation(lastConversation);
  }

  // Chat "undo that" runs on this page and is kept only in this tab.
  async function runLocalUndo(message) {
    const note = {
      conversationId: lastConversation?.conversation_id ?? null,
      afterTurns: (lastConversation?.turns || []).length,
      user_message: message,
      assistant_message: "Undoing your last change…",
      pending: true,
    };
    localNotes.push(note);
    previewActionActive = true;
    update();
    renderConversation(lastConversation);
    try {
      note.assistant_message = await undoLastChange();
    } catch (error) {
      note.assistant_message = `Nothing was undone (${error?.message || "error"}). Your accepted trip stays as it is.`;
    } finally {
      note.pending = false;
      previewActionActive = false;
      setLifecycle("answered", note.assistant_message);
      renderConversation(lastConversation);
      update();
    }
  }

  async function startMessage(rawMessage, {
    clientMessageId = null, retryOf = null, retryGeneration = null, fromComposer = false,
  } = {}) {
    const origin = conversationOrigin();
    if (previewActionActive || (getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending)) return toast("Wait for the draft action to finish. Your message has not been sent.", true);
    if (pendingConversationReset) return toast("Wait for this conversation to finish resetting. Your message has not been sent.", true);
    if (requestActive || !available()) return;
    const message = rawMessage.trim();
    if (!message) return;
    if (!clientMessageId && undoLastChange && isUndoRequest(message)) {
      if (fromComposer) editMessage("");
      return runLocalUndo(message);
    }
    // A map/day click may still be saving; its revision must land first, or the
    // message is sent at a stale revision and rejected.
    if (settleSelection) {
      if (!(await settleSelection())) return toast("The map selection could not be saved. Your message has not been sent.", true);
      if (requestActive || previewActionActive || !originIsCurrent(origin)) return;
    }
    const state = getState();
    const previewId = state.session.proposal?.child_plan_id;
    const envelope = {
      expected_revision: state.session.revision,
      ...(state.session.conversation_id ? { conversation_id: state.session.conversation_id } : {}),
      client_message_id: clientMessageId || `client_message_${crypto.randomUUID().replaceAll("-", "")}`,
      message,
      // A confirmed retry continues the earlier message's operation on the server.
      ...(retryOf ? { retry_of: retryOf, retry_generation: retryGeneration ?? 0 } : {}),
    };
    const epoch = requestEpoch + 1;
    requestEpoch = epoch;
    const controller = new AbortController();
    activeRequest = { controller, envelope, epoch, origin };
    // A retry is remembered as the message it retries: that message's status covers both.
    rememberInFlight({
      session_id: state.session.session_id,
      conversation_id: state.session.conversation_id ?? null,
      client_message_id: retryOf || envelope.client_message_id,
      user_message: message,
    });
    ephemeralTurn = {
      client_message_id: envelope.client_message_id,
      user_message: message,
      assistant_message: /[一-鿿]/.test(message)
        ? "正在读取行程和你的要求…"
        : "Reading your trip and your request…",
      state: "sending",
    };
    const input = $("#copilot-input");
    // Retries, trip briefs and map actions have their own message. A map
    // selection may also have settled after the traveler started typing again.
    if (fromComposer && input.value === rawMessage) editMessage("");
    setSubmitting(true);
    setLifecycle("sending");
    renderConversation(lastConversation);
    $("#conversation").scrollTop = $("#conversation").scrollHeight;
    let progress;
    try {
      progress = setTimeout(() => {
        if (!requestIsCurrent(epoch) || !["sending", "interpreting"].includes(ephemeralTurn?.state)) return;
        ephemeralTurn.assistant_message = /[一-鿿]/.test(message)
          ? "还在处理。比较不同方案时需要逐条核对路线和时间。你已保存的行程不会改变。"
          : "Still working on it. Comparing alternatives can take a little longer because each route needs a time and road check. Your saved trip stays in place.";
        renderConversation(lastConversation);
      }, 8000);
      const payload = await streamMessage(
        `/api/sessions/${state.session.session_id}/copilot/messages`,
        {
          body: envelope,
          signal: controller.signal,
          onEvent: (event) => handleStreamEvent(event, epoch),
        },
      );
      if (!requestIsCurrent(epoch)) return;
      if (
        payload?.turn?.client_message_id !== envelope.client_message_id
        || payload.turn.user_message !== message
      ) {
        const error = new Error("The Copilot response did not match this message.");
        error.code = "invalid_copilot_stream";
        throw error;
      }
      adoptSession(payload.session);
      if (!requestIsCurrent(epoch)) return;
      ephemeralTurn = null;
      rememberInFlight(null);
      const refreshed = await restoreConversation({ announce: false });
      if (!requestIsCurrent(epoch) || refreshed.status === "superseded") return;
      if (refreshed.status === "invalid") {
        setLifecycle("failed", "The completed response could not be bound to the current conversation");
        return;
      }
      if (refreshed.status === "failed") {
        appendCanonicalTurnLocally(payload.turn);
        toast("The response completed, but the transcript could not be refreshed. No retry was sent.", true);
      }
      const lifecycle = payload.turn.interpretation?.state || payload.turn.state;
      setLifecycle(lifecycle, lifecycle === "answered"
        ? ((payload.turn.preference_event?.indoor || payload.turn.preference_event?.routes) ? "Preview an option to see it on your trip"
          : payload.turn.preference_event?.research ? "Web sources attached · Trip unchanged" : "Your trip is unchanged")
        : payload.turn.assistant_message);
      // Read-only answers include route checks that couldn't produce cards.
      // Remounting an unchanged preview would move the camera and disable Save.
      const event = payload.turn.preference_event;
      const current = getState().session;
      if (lifecycle !== "answered" || refreshed.status !== "restored"
          || current.revision !== envelope.expected_revision || current.proposal?.child_plan_id !== previewId
          || (event && !event.routes && !event.comparison_ref)) renderAll();
      // Only a turn confirmed by a fresh transcript may start an evaluated preview.
      if (refreshed.status === "restored" && payload.turn.interpretation?.state === "proposal_ready") pendingAutoPreview = payload.turn;
    } catch (error) {
      if (!requestIsCurrent(epoch)) return;
      const capacityBlock = copilotCapacityBlock(error);
      if (capacityBlock) {
        ephemeralTurn.state = "blocked";
        ephemeralTurn.assistant_message = capacityBlock;
        rememberInFlight(null);
        setLifecycle("blocked", capacityBlock);
        renderConversation(lastConversation);
      } else if (error.code === "copilot_operation_completed") {
        // Another retry of this request already finished: show its reply instead.
        ephemeralTurn = null;
        rememberInFlight(null);
        await restoreConversation({ announce: false });
        if (!requestIsCurrent(epoch)) return;
        renderConversation(lastConversation);
        setLifecycle("idle", "This request already has a reply. Nothing was sent again.");
      } else if (error.name === "AbortError") {
        ephemeralTurn.state = "cancelled";
        ephemeralTurn.assistant_message = "Stopped waiting locally. No itinerary change was made. Provider processing or usage may already have occurred.";
        setLifecycle("cancelled", "You can retry this exact request without creating a new message identity");
        renderConversation(lastConversation);
      } else {
        const refreshed = await restoreConversation({ announce: false });
        if (!requestIsCurrent(epoch) || refreshed.status === "superseded") return;
        const restored = refreshed.status === "restored";
        const recoveredTurn = restored ? (lastConversation?.turns || []).find(
          (turn) => turn.client_message_id === envelope.client_message_id,
        ) : null;
        if (!recoveredTurn) {
          ephemeralTurn.state = "cancelled";
          ephemeralTurn.assistant_message = `The result was not confirmed (${error.message}). Retry will reconcile this same request identity without another provider attempt. Edit and send a new message only if you want a new request.`;
          renderConversation(lastConversation);
          setLifecycle("cancelled", error.message);
        } else {
          ephemeralTurn = null;
          rememberInFlight(null);
          renderConversation(lastConversation);
          const lifecycle = recoveredTurn.interpretation?.state || recoveredTurn.state;
          setLifecycle(lifecycle, recoveredTurn.assistant_message);
        }
      }
    } finally {
      clearTimeout(progress);
      if (activeRequest?.epoch === epoch) {
        if (ephemeralTurn?.client_message_id === envelope.client_message_id
            && !["blocked", "cancelled"].includes(ephemeralTurn.state)) {
          ephemeralTurn = null;
          renderConversation(lastConversation);
          setLifecycle("idle", "The trip changed. Review the current conversation before sending again.");
        }
        activeRequest = null;
        setSubmitting(false);
        resizeInput();
        input.focus();
        if (pendingAutoPreview) {
          const turn = pendingAutoPreview;
          pendingAutoPreview = null;
          queueMicrotask(() => { autoPreview(turn); });
        }
      }
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (requestActive) {
      cancelActiveRequest();
      return;
    }
    const input = $("#copilot-input");
    await startMessage(input.value, { fromComposer: true });
  }

  // Read updated preferences without applying an older session or touching
  // the proposal while an automatic map focus is still in flight.
  async function refreshChoices(preview = null) {
    const origin = conversationOrigin();
    const current = lastConversation;
    if (!current || !available() || !origin.sessionId || requestActive) return;
    const { revision, draft } = getState().session;
    const operation = draft?.[0]?.operation_id;
    const id = ++choiceRead;
    const matches = () => id === choiceRead && current === lastConversation && originIsCurrent(origin)
      && !requestActive && operation === getState().session.draft?.[0]?.operation_id;
    // Saving or undoing updates the itinerary before this read returns. Do
    // not present counts from the preceding version as the current choices.
    pendingChoices = current;
    renderPreferences(null);
    try {
      const payload = previewConversation(preview, getState().session)
        || await api("/api/sessions/" + encodeURIComponent(origin.sessionId) + "/conversation");
      if (!matches() || !validConversation(payload) || !payload.preferences
          || !Number.isSafeInteger(payload.session.revision) || payload.session.revision < revision
          || payload.session.session_id !== origin.sessionId || payload.session.accepted_plan_id !== origin.acceptedPlanId
          || payload.session.draft?.[0]?.operation_id !== operation
          || payload.conversation.conversation_id !== current.conversation_id) return;
      renderConversation({ ...current, preferences: payload.preferences });
    } catch {
      if (matches()) toast("Couldn't refresh travel preferences. Reopen your trip to check them.", true);
    } finally {
      if (id === choiceRead) {
        pendingChoices = null;
        if (current === lastConversation && originIsCurrent(origin)) {
          renderPreferences(current.preferences);
          $("#tastes-scope").textContent = "Showing the last available preferences. Reopen your trip to check for changes.";
        }
      }
    }
  }

  function open(opener) {
    if (!available()) return toast("The selected Copilot provider is unavailable.", true);
    dockOpener = opener;
    const dock = $("#copilot-dock");
    // Keep even a notice already on screen in the status area, clear of the reply box.
    if (dock.hidden) $("#copilot-lifecycle").parentElement.append($("#toast-region"));
    dock.hidden = false;
    updateDockSemantics();
    const conversation = $("#conversation");
    conversation.scrollTop = conversation.scrollHeight;
    revealOptions(conversation);
    if (window.matchMedia("(max-width: 820px)").matches) $("#close-copilot").focus({ preventScroll: true });
    else $("#copilot-input").focus();
  }

  function close() {
    const dock = $("#copilot-dock");
    if (!dock.hidden) $("#app-shell").parentElement.append($("#toast-region"));
    dock.hidden = true;
    updateDockSemantics();
    dockOpener?.focus({ preventScroll: true });
  }

  function openEvidence() {
    if (window.matchMedia?.("(max-width: 820px)")?.matches) close();
    navigate("/app/evidence");
  }

  function updateDockViewport() {
    const dock = $("#copilot-dock");
    const viewport = window.visualViewport;
    if (!viewport || dock.hidden || !window.matchMedia("(max-width: 820px)").matches) return;
    const bottom = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    dock.style.setProperty("--copilot-viewport-top", `${Math.max(0, viewport.offsetTop)}px`);
    dock.style.setProperty("--copilot-viewport-bottom", `${bottom}px`);
    dock.classList.toggle("has-keyboard", window.innerHeight - viewport.height > 120);
  }

  function updateDockSemantics() {
    const dock = $("#copilot-dock");
    const mobile = !dock.hidden && window.matchMedia("(max-width: 820px)").matches;
    dock.setAttribute("role", mobile ? "dialog" : "complementary");
    if (mobile) dock.setAttribute("aria-modal", "true");
    else dock.removeAttribute("aria-modal");
    if (mobile) {
      for (const sibling of dock.parentElement.children) {
        if (sibling === dock) continue;
        if (!dockBackgroundInert.has(sibling)) dockBackgroundInert.set(sibling, sibling.inert);
        sibling.inert = true;
      }
      if (!dock.contains(document.activeElement) && !document.querySelector("dialog[open]")) {
        $("#close-copilot").focus({ preventScroll: true });
      }
    } else {
      for (const [sibling, inert] of dockBackgroundInert) sibling.inert = inert;
      dockBackgroundInert.clear();
    }
    updateDockViewport();
  }

  function handleDockKeydown(event) {
    const dock = $("#copilot-dock");
    if (dock.hidden || document.querySelector("dialog[open]")) return;
    const mobile = window.matchMedia("(max-width: 820px)").matches;
    if (!mobile && !dock.contains(event.target)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab" || !mobile) return;
    const focusable = $$(
      "button:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
      dock,
    ).filter((control) => !control.hidden && control.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    const outsideDock = !dock.contains(document.activeElement);
    if (event.shiftKey && (outsideDock || document.activeElement === first)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (outsideDock || document.activeElement === last)) {
      event.preventDefault();
      first.focus();
    }
  }

  function openSettings(opener) {
    settingsOpener = opener;
    $("#transcript-settings-dialog").showModal();
    $(opener === $("#copilot-disclosure") ? "#close-transcript-settings" : "#delete-current-conversation").focus();
  }

  function closeSettings() {
    $("#transcript-settings-dialog").close();
    settingsOpener?.focus();
  }

  async function newChat() {
    if (requestActive || previewActionActive || pendingConversationReset || !lastConversation?.turns?.length) return;
    const origin = conversationOrigin();
    const pending = {};
    pendingConversationReset = pending;
    setSubmitting(false);
    try {
      if (settleSelection && !(await settleSelection())) throw new Error("Save your map selection first.");
      if (!originIsCurrent(origin)) return;
      const { session } = getState();
      const payload = await api(`/api/sessions/${session.session_id}/conversation/new`, {
        method: "POST",
        body: { expected_revision: session.revision, conversation_id: lastConversation.conversation_id },
      });
      if (!originIsCurrent(origin)) return;
      if (!validConversation(payload) || payload.session.session_id !== origin.sessionId
          || payload.conversation.turns.length) throw new Error("Refresh to check the current chat.");
      if (!adoptSession(payload.session)) return;
      resetConversation();
      renderConversation({ ...payload.conversation, preferences: payload.preferences });
      setLifecycle("idle", "New chat · Your travel preferences and trip are unchanged");
      $("#copilot-input").focus();
    } catch (error) {
      if (originIsCurrent(origin)) {
        toast(error.status === 409 ? "This chat changed elsewhere. Restoring the latest chat." : error.message, true);
        await restore();
      }
    } finally {
      if (pendingConversationReset === pending) {
        pendingConversationReset = null;
        setSubmitting(false);
      }
    }
  }

  async function deleteCurrent() {
    if (!window.confirm("Delete this conversation? This cannot be undone.")) return;
    const origin = conversationOrigin();
    const state = getState();
    try {
      const payload = await api(`/api/sessions/${state.session.session_id}/conversation`, {
        method: "DELETE",
        body: { expected_revision: state.session.revision },
      });
      if (!originIsCurrent(origin)) return;
      adoptSession(payload.session);
      closeSettings();
      await restoreAfterDeletion();
      if (getState().session?.session_id !== origin.sessionId) return;
      toast("This conversation was deleted. Your trip and draft were preserved.");
    } catch (error) { if (originIsCurrent(origin)) toast(error.message, true); }
  }

  async function deleteAll() {
    if (!window.confirm("Delete every Copilot conversation in this workspace? This cannot be undone.")) return;
    const origin = conversationOrigin();
    const state = getState();
    try {
      const payload = await api("/api/conversations", {
        method: "DELETE",
        headers: { "X-Session-Id": state.session.session_id },
        body: { expected_revision: state.session.revision, confirmation: "delete_all_conversations" },
      });
      if (!originIsCurrent(origin)) return;
      adoptSession(payload.session);
      closeSettings();
      await restoreAfterDeletion();
      if (getState().session?.session_id !== origin.sessionId) return;
      toast(`${payload.deleted_count} conversation${payload.deleted_count === 1 ? " was" : "s were"} deleted.`);
    } catch (error) { if (originIsCurrent(origin)) toast(error.message, true); }
  }

  function bind() {
    $("#open-copilot").addEventListener("click", (event) => open(event.currentTarget));
    $("#close-copilot").addEventListener("click", close);
    $("#copilot-open-evidence").addEventListener("click", openEvidence);
    window.addEventListener("keydown", handleDockKeydown, true);
    window.addEventListener("resize", updateDockSemantics);
    window.visualViewport?.addEventListener("resize", updateDockViewport);
    window.visualViewport?.addEventListener("scroll", updateDockViewport);
    $("#copilot-form").addEventListener("submit", submit);
    $("#copilot-input").addEventListener("input", resizeInput);
    $("#copilot-input").addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      // The submit button means Stop during a reply. Keep the next message intact.
      if (requestActive) {
        if (event.currentTarget.value.trim()) toast("Message not sent yet. Press Enter again when the reply finishes.");
        return;
      }
      $("#copilot-form").requestSubmit();
    });
    $$(".quick-prompts button").forEach((control) => control.addEventListener("click", () => {
      editMessage(control.dataset.prompt);
    }));
    $("#transcript-settings-button").addEventListener("click", (event) => openSettings(event.currentTarget));
    $("#copilot-disclosure").addEventListener("click", (event) => openSettings(event.currentTarget));
    $("#close-transcript-settings").addEventListener("click", closeSettings);
    $("#new-chat")?.addEventListener("click", newChat);
    $("#forget-tastes")?.addEventListener("click", () => {
      if (window.confirm("Clear saved preferences, route choices and ratings across chats? Your trip and messages will stay.")) {
        $("#saved-tastes").open = false;
        void startMessage("Reset travel preferences.");
      }
    });
    $("#delete-current-conversation").addEventListener("click", deleteCurrent);
    $("#delete-all-conversations").addEventListener("click", deleteAll);
    $("#transcript-settings-dialog").addEventListener("close", () => settingsOpener?.focus());
  }

  function update() {
    conversationOrigin();
    updateProviderPresentation();
    renderContext();
    setSubmitting(requestActive);
    $("#open-copilot").disabled = !available();
    $("#copilot-input").disabled = !available();
    $$(".quick-prompts button").forEach((control) => {
      control.disabled = requestActive || previewActionActive || !available() || Boolean(pendingConversationReset) || Boolean((getState().undoPending || getState().mutationRecovery?.blocked || getState().workspaceConflict || getState().workspaceSyncPending));
    });
    const mutationBlocked = Boolean(getState().mutationRecovery?.blocked);
    const mutationRecovered = lastMutationBlocked && !mutationBlocked;
    lastMutationBlocked = mutationBlocked;
    if (mutationBlocked) {
      $$(".copilot-proposal-actions button").forEach(control => { control.disabled = true; });
    } else if (mutationRecovered || getState().session?.revision !== lastRenderedRevision) {
      renderConversation(lastConversation);
    }
    if (getState().mutationRecovery?.blocked || getPreviewState()?.status === "PARENT_RENDERED") syncPreviewLifecycle();
  }

  return { available, bind, close, open, startMessage, previewStateChanged, restore, refreshChoices, update,
    isBusy: () => requestActive || previewActionActive || Boolean(pendingConversationReset) };
}
