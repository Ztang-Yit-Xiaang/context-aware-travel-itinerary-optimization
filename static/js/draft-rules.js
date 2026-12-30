import { state } from "./client-state.js?v=0f0482c4adab87ea";

const TYPED_EDIT_OPERATIONS = [
  "set_stop_role",
  "set_stop_day",
  "set_stop_order",
  "set_stop_duration",
  "set_stop_time_window",
  "set_stop_commitment",
  "set_attribute_constraint",
  "change_route_preference",
  "report_route_issue",
];

const MAP_DRAFT_OPERATION_TYPES = new Set([
  "add_custom_waypoint",
  "add_route_waypoint",
  "relocate_custom_waypoint",
]);

const TYPED_EDIT_VOCABULARIES = {
  stop_roles: ["attraction", "activity", "meal", "lodging", "transport_hub", "rest_stop", "scenic_stop", "route_waypoint", "origin", "destination"],
  duration_modes: ["exact", "preferred", "minimum", "maximum", "range"],
  commitment_strengths: ["optional", "prefer_keep", "strong_preference", "must_keep", "booked", "excluded"],
  scope_lifetimes: ["current_draft_only", "current_repair_session", "remainder_of_trip"],
  attributes: ["existence", "day", "duration", "sequence_order", "role"],
  route_issue_types: ["suspected_closure", "access_problem", "route_quality"],
};

function exactKeys(value, expected) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("|") === [...expected].sort().join("|");
}

function exactStringArray(value, expected) {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((item, index) => item === expected[index]);
}

function normalizeTypedEditCapabilities(value) {
  if (!exactKeys(value, ["schema_version", "vocabularies", "operations"])
      || value.schema_version !== "product-typed-edit-capabilities-v1"
      || !exactKeys(value.vocabularies, Object.keys(TYPED_EDIT_VOCABULARIES))) return null;
  if (!Object.entries(TYPED_EDIT_VOCABULARIES).every(
    ([name, expected]) => exactStringArray(value.vocabularies[name], expected),
  )) return null;
  if (!exactKeys(value.operations, TYPED_EDIT_OPERATIONS)) return null;
  for (const [name, capability] of Object.entries(value.operations)) {
    const combinable = state.workspace?.draft_capabilities?.executable_combinations
      ?.find((combination) => combination.operations.includes(name))?.operations || [name];
    const protectedOperation = ["set_stop_commitment", "set_attribute_constraint"].includes(name);
    const orderOperation = name === "set_stop_order";
    const roleOperation = name === "set_stop_role";
    const durationOperation = name === "set_stop_duration";
    const timeWindowOperation = name === "set_stop_time_window";
    const expectedKeys = [
      "enabled", "feedback_tier", "preview_executable", "evaluated_repair", "blocking_code",
      ...(protectedOperation ? ["protected_strengths", "protected_strengths_blocking_code"] : []),
      ...(orderOperation ? ["supported_scope", "sequence_index_base"] : []),
      ...(roleOperation ? [
        "supported_evaluated_roles", "draft_only_roles", "unsupported_role_blocking_code",
        "typed_plan_field", "typed_source_field", "typed_source_value",
        "combinable_operation_types",
      ] : []),
      ...(durationOperation ? [
        "supported_evaluated_modes", "draft_only_modes", "unsupported_mode_blocking_code",
        "scalar_plan_field", "typed_plan_field",
      ] : []),
      ...(timeWindowOperation ? [
        "typed_plan_field", "constraint_schema_version", "early_arrival_policy",
        "latest_departure_semantics", "combinable_operation_types",
      ] : []),
    ];
    if (!exactKeys(capability, expectedKeys)
        || typeof capability.enabled !== "boolean"
        || !["evaluated", "draft_only", "conditional"].includes(capability.feedback_tier)
        || typeof capability.preview_executable !== "boolean"
        || typeof capability.evaluated_repair !== "boolean"
        || !(capability.blocking_code === null || typeof capability.blocking_code === "string")) return null;
    const expectedBlockingCode = name === "change_route_preference"
      ? "route_preference_not_supported"
      : "full_evaluation_not_supported";
    const optimizerMappingUnsupported = name === "set_stop_day"
      && capability.blocking_code === "unsupported_optimizer_mapping";
    const acceptedReadOnly = capability.blocking_code === "accepted_plan_requires_new_repair_baseline";
    const expectedSemantics = acceptedReadOnly
      ? [false, capability.feedback_tier, false, false, "accepted_plan_requires_new_repair_baseline"]
      : optimizerMappingUnsupported
      ? [false, "draft_only", false, false, "unsupported_optimizer_mapping"]
      : ["set_stop_day", "set_stop_order", "set_stop_time_window"].includes(name)
      ? [true, "evaluated", true, true, null]
      : (durationOperation || roleOperation)
        ? [true, "conditional", true, true, null]
        : [name !== "change_route_preference", "draft_only", false, false, expectedBlockingCode];
    if ([
      capability.enabled,
      capability.feedback_tier,
      capability.preview_executable,
      capability.evaluated_repair,
      capability.blocking_code,
    ].some((item, index) => item !== expectedSemantics[index])) return null;
    if (protectedOperation
        && (!exactStringArray(capability.protected_strengths, ["must_keep", "booked"])
          || capability.protected_strengths_blocking_code !== "commitment_permission_required")) return null;
    if (orderOperation
        && (capability.supported_scope !== "same_day"
          || capability.sequence_index_base !== 0)) return null;
    const historicalReadOnlyRoles = acceptedReadOnly
      && exactStringArray(capability.supported_evaluated_roles, EVALUATED_STOP_ROLES)
      && exactStringArray(capability.draft_only_roles, ["lodging", "transport_hub", "route_waypoint", "origin", "destination"]);
    if (roleOperation
        && ((!historicalReadOnlyRoles && (!exactStringArray(capability.supported_evaluated_roles, [...EVALUATED_STOP_ROLES, ...ENDPOINT_STOP_ROLES])
          || !exactStringArray(capability.draft_only_roles, ["lodging", "transport_hub", "route_waypoint"])))
          || capability.unsupported_role_blocking_code !== "stop_role_evaluation_not_supported"
          || capability.typed_plan_field !== "itinerary_role"
          || capability.typed_source_field !== "itinerary_role_source"
          || capability.typed_source_value !== "user_declared_itinerary_role"
          || !exactStringArray(capability.combinable_operation_types, combinable))) return null;
    const historicalReadOnlyDuration = acceptedReadOnly
      && exactStringArray(capability.supported_evaluated_modes, ["exact"])
      && exactStringArray(capability.draft_only_modes, ["preferred", "minimum", "maximum", "range"]);
    if (durationOperation
        && ((!historicalReadOnlyDuration && (!exactStringArray(capability.supported_evaluated_modes, TYPED_EDIT_VOCABULARIES.duration_modes)
          || !exactStringArray(capability.draft_only_modes, [])))
          || capability.unsupported_mode_blocking_code !== "duration_mode_evaluation_not_supported"
          || capability.scalar_plan_field !== "visit_duration_minutes"
          || capability.typed_plan_field !== "duration_constraint")) return null;
    if (timeWindowOperation
        && (capability.typed_plan_field !== "time_window_constraint"
          || capability.constraint_schema_version !== "stop-time-window-constraint-v1"
          || capability.early_arrival_policy !== "wait_until_earliest_arrival"
          || capability.latest_departure_semantics !== "departure_after_visit"
          || !exactStringArray(capability.combinable_operation_types, combinable))) return null;
  }
  return value;
}

function isMapDraft(draft) {
  return draft.some(row => MAP_DRAFT_OPERATION_TYPES.has(row.type))
    && draft.every(row => MAP_DRAFT_OPERATION_TYPES.has(row.type) || row.type === "replace_nearby"
      || (row.type === "remove_stop" && state.workspace?.draft_capabilities?.operations?.remove_stop?.preview_executable === true));
}

function draftCombinationBlocker(draft) {
  // A confirmed swap already includes the removal. Match the server's narrow
  // refinement rule without clearing the staged skip on cancel or road failure.
  if (draft.length === 2 && draft[0].source === "copilot" && draft[0].type === "remove_stop"
      && draft[1].type === "add_custom_waypoint" && draft[1].replaceId
      && draft[1].replaceId === draft[0].target) return null;
  if (draft.some(row => row.type === "remove_stop" && draft.some(pin =>
    pin.replaceId === row.target || pin.parameters?.insertion?.route_leg_id === "swap_visit__" + row.target))) {
    return "draft_conflicts_with_removal";
  }
  if (draft.length > 1 && draft.some(row => row.type === "replan_trip")) return "trip_planning_requires_separate_draft";
  if (draft.some(row => MAP_DRAFT_OPERATION_TYPES.has(row.type)) && !isMapDraft(draft)) return "map_stop_requires_separate_draft";
  const directTypes = new Set([
    "set_stop_day", "move_day", "set_stop_order", "set_stop_role", "set_stop_duration", "set_stop_time_window",
  ]);
  const present = new Set(draft.map(operation => operation.type).filter(type => directTypes.has(type)));
  const modes = new Set(draft.filter(operation => operation.type === "set_stop_duration")
    .map(operation => operation.parameters?.duration?.mode).filter(Boolean));
  const mixed = present.size > 0 && (present.size !== 1 || draft.some(operation => !present.has(operation.type)));
  const combination = state.workspace?.draft_capabilities?.executable_combinations?.some(
    (row) => draft.length <= row.cardinality && draft.every((operation) => row.operations.includes(operation.type)),
  );
  const supportedModes = state.workspace?.typed_edit_capabilities?.operations?.set_stop_duration?.supported_evaluated_modes || ["exact"];
  return (mixed && !combination) || [...modes].some(mode => !supportedModes.includes(mode))
    ? "draft_evaluated_operation_combination_unsupported" : null;
}

function normalizeDraftImpactPreview(value) {
  const topKeys = [
    "schema_version", "session_id", "session_revision", "parent_plan_id", "parent_plan_content_hash",
    "certification_status", "is_certified", "operations", "summary",
  ];
  if (!exactKeys(value, topKeys)
      || value.schema_version !== "product-draft-impact-preview-v1"
      || value.session_id !== state.session?.session_id
      || value.session_revision !== state.session?.revision
      || value.parent_plan_id !== state.session?.accepted_plan_id
      || typeof value.parent_plan_content_hash !== "string"
      || !/^[0-9a-f]{16}$/.test(value.parent_plan_content_hash)
      || value.certification_status !== "not_certified"
      || value.is_certified !== false
      || !Array.isArray(value.operations)
      || !exactKeys(value.summary, [
        "operation_count", "evaluated_executable_count", "draft_only_count",
        "can_run_evaluated_preview", "blocking_codes",
      ])) return null;
  const draft = state.session?.draft;
  const capabilities = normalizeTypedEditCapabilities(state.workspace?.typed_edit_capabilities);
  if (!Array.isArray(draft) || !capabilities
      || !Number.isInteger(value.summary.operation_count)
      || value.summary.operation_count !== value.operations.length
      || value.operations.length !== draft.length
      || !Number.isInteger(value.summary.evaluated_executable_count)
      || !Number.isInteger(value.summary.draft_only_count)
      || typeof value.summary.can_run_evaluated_preview !== "boolean"
      || !Array.isArray(value.summary.blocking_codes)
      || !value.summary.blocking_codes.every((code) => typeof code === "string")) return null;
  const changedAttributes = {
    set_stop_role: ["itinerary_role"],
    set_stop_day: ["day"],
    move_day: ["day"],
    set_stop_order: ["day", "sequence_order"],
    set_stop_duration: ["duration"],
    set_stop_time_window: ["time_window"],
    set_stop_commitment: ["commitment"],
    report_route_issue: ["user_route_report"],
    change_route_preference: ["route_preference"],
  };
  for (const [index, row] of value.operations.entries()) {
    const draftOperation = draft[index];
    if (!exactKeys(row, [
      "operation_id", "type", "target", "feedback_tier", "preview_executable",
      "evaluated_repair", "changed_attributes", "blocking_codes",
    ])
        || typeof row.operation_id !== "string"
        || typeof row.type !== "string"
        || typeof row.target !== "string"
        || row.operation_id !== draftOperation?.operation_id
        || row.type !== draftOperation?.type
        || row.target !== draftOperation?.target
        || !["evaluated", "draft_only"].includes(row.feedback_tier)
        || typeof row.preview_executable !== "boolean"
        || typeof row.evaluated_repair !== "boolean"
        || !Array.isArray(row.changed_attributes)
        || !row.changed_attributes.every((attribute) => typeof attribute === "string")
        || !Array.isArray(row.blocking_codes)
        || !row.blocking_codes.every((code) => typeof code === "string")) return null;
    const typedCapability = capabilities.operations[row.type];
    const legacyCapability = state.workspace?.draft_capabilities?.operations?.[row.type];
    const mapCapability = state.workspace?.map_edit_capabilities?.operations?.[row.type];
    const durationMode = draftOperation?.parameters?.duration?.mode;
    const requestedRole = draftOperation?.parameters?.role;
    const additionReadiness = row.type === "add_candidate"
      ? legacyCapability?.candidate_day_readiness?.find(item => item.candidate_id === row.target
        && item.day === draftOperation?.parameters?.day
        && item.parent_plan_id === value.parent_plan_id
        && item.parent_plan_content_hash === value.parent_plan_content_hash) : null;
    const additionSemantics = additionReadiness ? {
      feedback_tier: additionReadiness.preview_executable ? "evaluated" : "draft_only",
      preview_executable: additionReadiness.preview_executable,
      evaluated_repair: additionReadiness.preview_executable,
      blocking_codes: additionReadiness.preview_executable ? [] : [additionReadiness.status],
    } : null;
    const typedRoleSemantics = row.type === "set_stop_role" && typedCapability
      ? typedCapability.supported_evaluated_roles.includes(requestedRole)
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : typedCapability.draft_only_roles.includes(requestedRole)
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: [typedCapability.unsupported_role_blocking_code],
          }
          : null
      : null;
    const typedDurationSemantics = row.type === "set_stop_duration" && typedCapability
      ? typedCapability.supported_evaluated_modes.includes(durationMode)
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : typedCapability.draft_only_modes.includes(durationMode)
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: [typedCapability.unsupported_mode_blocking_code],
          }
          : null
      : null;
    const expected = additionSemantics || typedDurationSemantics || typedRoleSemantics || (typedCapability
      && !["set_stop_duration", "set_stop_role"].includes(row.type)
      ? {
        feedback_tier: typedCapability.feedback_tier,
        preview_executable: typedCapability.preview_executable,
        evaluated_repair: typedCapability.evaluated_repair,
        blocking_codes: typedCapability.blocking_code ? [typedCapability.blocking_code] : [],
      }
      : legacyCapability?.enabled === true && legacyCapability.preview_executable === true
        ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
        : legacyCapability?.enabled === false && legacyCapability.status === "unsupported_optimizer_mapping"
          ? { feedback_tier: "draft_only", preview_executable: false, evaluated_repair: false,
            blocking_codes: [legacyCapability.status] }
        : mapCapability?.enabled === true && mapCapability.preview_executable === true
          ? isMapDraft(state.session?.draft || [])
            ? { feedback_tier: "evaluated", preview_executable: true, evaluated_repair: true, blocking_codes: [] }
            : { feedback_tier: "draft_only", preview_executable: false, evaluated_repair: false,
              blocking_codes: ["map_stop_requires_separate_draft"] }
        : mapCapability?.enabled === true && mapCapability.preview_executable === false
          ? {
            feedback_tier: "draft_only",
            preview_executable: false,
            evaluated_repair: false,
            blocking_codes: ["full_evaluation_not_supported"],
          }
          : null);
    const expectedChangedAttributes = row.type === "set_attribute_constraint"
      ? [String(draftOperation.parameters?.attribute || "")]
      : changedAttributes[row.type] || [];
    if (!expected
        || row.feedback_tier !== expected.feedback_tier
        || row.preview_executable !== expected.preview_executable
        || row.evaluated_repair !== expected.evaluated_repair
        || !exactStringArray(row.blocking_codes, expected.blocking_codes)
        || !exactStringArray(row.changed_attributes, expectedChangedAttributes)) return null;
  }
  const evaluatedCount = value.operations.filter((row) => row.preview_executable).length;
  const draftOnlyCount = value.operations.length - evaluatedCount;
  const blockingCodes = [...new Set(value.operations.flatMap((row) => row.blocking_codes))];
  const combinationBlocker = draftCombinationBlocker(draft);
  if (combinationBlocker) blockingCodes.push(combinationBlocker);
  if (value.summary.evaluated_executable_count !== evaluatedCount
      || value.summary.draft_only_count !== draftOnlyCount
      || value.summary.can_run_evaluated_preview !== (
        value.operations.length > 0
          && evaluatedCount === value.operations.length
          && blockingCodes.length === 0
      )
      || !exactStringArray(value.summary.blocking_codes, blockingCodes)) return null;
  return value;
}

const EVALUATED_STOP_ROLES = ["attraction", "activity", "meal", "rest_stop", "scenic_stop"];
const ENDPOINT_STOP_ROLES = ["origin", "destination"];
const ROLE_SEMANTIC_SCOPE = {
  itinerary_role_semantics: "trip_specific_user_declared_use",
  place_identity_unchanged: true,
  place_categories_unchanged: true,
  route_schedule_effect: "none_for_supported_visit_roles",
  semantic_fit_claim: "unavailable",
  recommendation_claim: "unavailable",
};

function typedEditContract() {
  return normalizeTypedEditCapabilities(state.workspace?.typed_edit_capabilities);
}

function typedEditCapability(type) {
  return typedEditContract()?.operations?.[type] || null;
}

export {
  MAP_DRAFT_OPERATION_TYPES, TYPED_EDIT_VOCABULARIES, exactKeys, exactStringArray, isMapDraft,
  draftCombinationBlocker, normalizeDraftImpactPreview, EVALUATED_STOP_ROLES, ENDPOINT_STOP_ROLES,
  ROLE_SEMANTIC_SCOPE, typedEditContract, typedEditCapability,
};
