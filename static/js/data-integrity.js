import { state } from "./client-state.js?v=3a9ea292a12fca72";
import { exactKeys } from "./draft-rules.js?v=3a9ea292a12fca72";

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    // A dense line of number pairs has no object keys to sort. Serialize all
    // vertices at once, keeping the same JSON number and array ordering rules.
    if (Array.isArray(value[0])) {
      let line = true;
      for (const point of value) {
        if (!Array.isArray(point) || point.length !== 2
            || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
          line = false;
          break;
        }
      }
      if (line) return JSON.stringify(value);
    }
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  ).join(",")}}`;
}

function sameJson(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function draftHashRecords(draft) {
  return draft.map((operation) => ({
    operation_id: operation.operation_id,
    type: operation.type,
    target: operation.target,
    parameters: operation.parameters,
    source: operation.source,
    evidence_refs: operation.evidence_refs,
  }));
}

async function computedDraftContentHash(draft) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function") return null;
  const bytes = new TextEncoder().encode(canonicalJson({ operations: draftHashRecords(draft) }));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

const STABLE_FLOAT_FIELDS = new Set([
  "from_minutes", "to_minutes", "accounting_from_minutes", "accounting_to_minutes",
  "delta_minutes", "cost", "weighted_edit_cost", "configured_default_visit_minutes",
  "configured_day_start_minute", "duration_minutes", "incoming_travel_minutes",
  "base_change_cost", "road_arrival_minute", "opening_start_minute", "opening_end_minute",
  "opening_wait_minutes", "required_window_wait_minutes", "service_start_minute",
  "visit_minutes", "visit_duration_minutes", "departure_minute", "latest_departure_overrun_minutes",
  "distance_m", "duration_s", "preservation_rate", "weather_risk_delta", "weather_risk", "source_confidence",
  "base_change_weight", "strength_multiplier", "delta_scale", "default_visit_minutes",
]);
const STABLE_FLOAT_OBJECTS = new Set(["metrics", "constraint_strength_weights", "change_type_weights", "schedule_metrics"]);

function pythonStableJson(value, parentKey = null, assessmentSection = null) {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const assessmentFloat = (assessmentSection === "weather"
      && ["mean", "total", "reference_mean", "mean_change"].includes(parentKey))
      || (assessmentSection === "preservation" && parentKey === "rate")
      || (assessmentSection === "edit_cost" && parentKey === "weighted");
    if (assessmentFloat || STABLE_FLOAT_OBJECTS.has(parentKey) || STABLE_FLOAT_FIELDS.has(parentKey)) {
      return Number.isInteger(value) ? `${value}.0` : String(value);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => pythonStableJson(item, parentKey, assessmentSection));
    return items.includes(null) ? null : `[${items.join(",")}]`;
  }
  if (!value || typeof value !== "object") return null;
  const fields = [];
  for (const key of Object.keys(value).sort()) {
    // Guide-reference durations are integer metadata, unlike itinerary-stop durations.
    const scopeKey = parentKey === "destination_places" && key === "visit_duration_minutes"
      ? null : STABLE_FLOAT_OBJECTS.has(parentKey) ? parentKey : key;
    const section = value.schema_version === "plan-assessment-v1" ? key : assessmentSection;
    const serialized = pythonStableJson(value[key], scopeKey, section);
    if (serialized === null) return null;
    fields.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return `{${fields.join(",")}}`;
}

async function computedStableContentHash(value) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function") return null;
  const serialized = pythonStableJson(value);
  if (serialized === null) return null;
  const bytes = new TextEncoder().encode(serialized);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function computedRoleProposalIntegrityDigest(value) {
  if (!globalThis.crypto?.subtle || typeof TextEncoder !== "function"
      || typeof state.token !== "string" || !state.token) return null;
  const payload = { ...value };
  delete payload.role_proposal_integrity;
  const serialized = payload.execution_mode === "atomic_combined_independent_evaluation"
    ? canonicalJson(payload) : pythonStableJson(payload);
  if (serialized === null) return null;
  const encoder = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(state.token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await globalThis.crypto.subtle.sign(
    "HMAC", key, encoder.encode(serialized),
  );
  return [...new Uint8Array(digest)]
    .map((item) => item.toString(16).padStart(2, "0"))
    .join("");
}

async function normalizeRoleProposalIntegrity(value, proposal) {
  if (!exactKeys(value, ["schema_version", "algorithm", "digest"])
      || value.schema_version !== "evaluated-role-proposal-integrity-v1"
      || value.algorithm !== "hmac-sha256-session-token-v1"
      || typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) return null;
  const digest = await computedRoleProposalIntegrityDigest(proposal);
  return digest !== null && digest === value.digest ? value : null;
}

export {
  canonicalJson, sameJson, draftHashRecords, computedDraftContentHash, computedStableContentHash,
  normalizeRoleProposalIntegrity,
};
