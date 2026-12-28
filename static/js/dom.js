import { PENDING_INPUT_KEY, state, workspaceStorage } from "./client-state.js?v=14bfede30606493b";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function savePendingMutationInput() {
  if (!state.session) return;
  try {
    workspaceStorage.setItem(PENDING_INPUT_KEY, JSON.stringify({
      session_id: state.session.session_id, text: $("#copilot-input")?.value || "",
    }));
  } catch {
    toast("This unsent message could not be saved for reload.", true);
  }
}

function restorePendingMutationInput() {
  try {
    const saved = JSON.parse(workspaceStorage.getItem(PENDING_INPUT_KEY) || "null");
    if (saved?.session_id === state.session.session_id && typeof saved.text === "string" && saved.text.length <= 20_000) {
      $("#copilot-input").value = saved.text;
    }
  } catch {
    toast("The unsent message could not be restored.", true);
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function unavailable(value, formatter = (item) => String(item)) {
  return value === null || value === undefined || value === "" ? "Unavailable" : formatter(value);
}

function safeExternalLink(value, label) {
  if (typeof value !== "string") return "Unavailable";
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)
        || parsed.username || parsed.password || !parsed.hostname) return "Unavailable";
    return `<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)} · ${escapeHtml(parsed.hostname)}</a>`;
  } catch {
    return "Unavailable";
  }
}

function candidateStateLabel(burden) {
  const labels = {
    unavailable: "Unavailable / insufficient evidence",
    nearby: "Nearby",
    route_near: "Route-near",
    likely_feasible: "Likely feasible",
    evaluated_feasible: "Evaluated feasible",
    recommended: "Recommended",
  };
  if (burden?.candidate_state === "recommended"
      && !(burden.recommended === true && burden.ranking_eligible === true)) {
    return labels.unavailable;
  }
  return labels[burden?.candidate_state] || labels.unavailable;
}

function syncMapModeButtons() {
  const editButton = $("#map-edit-button");
  const selectButton = $("#map-select-button");
  editButton.classList.toggle("is-active", state.mapInteraction.mode === "edit");
  editButton.setAttribute("aria-pressed", String(state.mapInteraction.mode === "edit"));
  editButton.querySelector("span").textContent = state.mapInteraction.mode === "edit" ? "Editing" : "Edit";
  selectButton.classList.toggle("is-active", state.mapInteraction.mode === "select");
  selectButton.setAttribute("aria-pressed", String(state.mapInteraction.mode === "select"));
}

function metricCell(cell, unit) {
  if (cell.state === "unavailable" || cell.value === null || cell.value === undefined) return "Unavailable";
  return `${escapeHtml(formatMetric(cell.value))}${unit ? ` ${escapeHtml(unit)}` : ""}`;
}

function objectDl(value) {
  return Object.entries(value || {}).map(([key, item]) => `<dt>${escapeHtml(key.replaceAll("_", " "))}</dt><dd>${escapeHtml(Array.isArray(item) ? item.join(", ") : item ?? "Unavailable")}</dd>`).join("");
}

function formatMetric(value) {
  if (value === null || value === undefined) return "Unavailable";
  return typeof value === "number" ? Number(value.toFixed(2)).toString() : String(value);
}

function toast(message, error = false, announceOnly = false) {
  const item = document.createElement("div");
  item.className = `toast${error ? " error" : ""}`;
  if (announceOnly) item.classList.add("sr-only");
  item.textContent = message;
  const region = $("#toast-region");
  // A newer status supersedes old progress, while errors retain their own lifetime.
  region.querySelectorAll(".toast:not(.error)").forEach((previous) => previous.remove());
  region.append(item);
  setTimeout(() => item.remove(), 5000);
}

export {
  $, $$, savePendingMutationInput, restorePendingMutationInput, escapeHtml, unavailable, safeExternalLink,
  candidateStateLabel, syncMapModeButtons, objectDl, formatMetric, toast,
};
