import {
  createGeographicMapController,
  synchronizeMapCameras,
} from "./map-controller-v2.js?v=171b02e35eaa9d95";

import { tripDifference } from "./trip-summary.js?v=171b02e35eaa9d95";
import { timeLabel, tripChanges } from "./trip-story.js?v=171b02e35eaa9d95";

let activeCompare = null;
let compareGeneration = 0;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function displayMetric(value, suffix = "") {
  if (value === null || value === undefined) return "Unavailable";
  const formatted = typeof value === "number"
    ? Number(value.toFixed(2)).toString()
    : String(value);
  return `${formatted}${suffix}`;
}

function exactBaseline(workspace, session) {
  const matches = (workspace?.geography?.plans || []).filter((plan) => plan.plan_id === session?.accepted_plan_id);
  if (matches.length !== 1) return null;
  const pointer = workspace?.accepted_plan_pointer;
  if (pointer && (pointer.accepted_plan_id !== session?.accepted_plan_id
      || pointer.accepted_plan_content_hash !== matches[0].content_hash)) return null;
  return matches[0];
}

function routeMinutes(plan) {
  if (plan?.coverage?.complete !== true || plan.coverage.gap_count !== 0) return null;
  const legs = plan.validated_legs?.features;
  if (!Array.isArray(legs) || !legs.length || plan.gaps?.features?.length || legs.length !== plan.coverage.required_leg_count
      || legs.length !== plan.coverage.road_validated_leg_count
      || legs.some((leg) => leg.properties?.plan_id !== plan.plan_id
        || leg.properties?.road_validated !== true || leg.properties?.fallback_used !== false
        || typeof leg.properties.duration_s !== "number"
        || !Number.isFinite(leg.properties.duration_s) || leg.properties.duration_s < 0)) return null;
  return legs.reduce((sum, leg) => sum + leg.properties.duration_s / 60, 0);
}

/** Resolve only the explicitly selected, exact alternative. Never choose a fallback option. */
export function resolveCompareSelection(workspace, session) {
  const selectedId = session?.selected_alternative_id;
  if (!selectedId) {
    return Object.freeze({ state: "unavailable", code: "compare_option_not_selected" });
  }
  const matchingOptions = (workspace?.alternatives || []).filter(
    (option) => option.plan_id === selectedId,
  );
  if (matchingOptions.length !== 1) {
    return Object.freeze({ state: "unavailable", code: "compare_option_not_found" });
  }
  const option = matchingOptions[0];
  const matchingPlans = (workspace?.geography?.plans || []).filter(
    (plan) => plan.plan_id === selectedId,
  );
  if (matchingPlans.length !== 1) {
    return Object.freeze({ state: "unavailable", code: "compare_option_geography_unavailable", option });
  }
  const plan = matchingPlans[0];
  if (!option.plan_content_hash || plan.content_hash !== option.plan_content_hash) {
    return Object.freeze({ state: "unavailable", code: "compare_option_hash_mismatch", option });
  }
  const evidence = workspace?.alternative_evidence?.[selectedId] || null;
  const evidenceExact = Boolean(
    evidence
    && evidence.plan_id === selectedId
    && evidence.plan_content_hash === option.plan_content_hash
    && evidence.certificate?.plan_id === selectedId
    && evidence.certificate?.plan_content_hash === option.plan_content_hash,
  );
  return Object.freeze({
    state: "selected",
    code: evidenceExact ? "compare_option_ready" : "compare_option_evidence_unavailable",
    option,
    plan,
    evidence: evidenceExact ? evidence : null,
    evidenceExact,
  });
}

function optionCard(option, selectedId, plan, difference) {
  const selected = option.plan_id === selectedId;
  const eligible = option.status === "eligible" || option.display_status === "Eligible";
  const rankingEligible = option.ranking_eligible === true;
  const status = option.display_status || option.status || "Unavailable";
  const label = option.method_label || "Route option";
  const swap = difference?.added.length === 1 && difference.removed.length === 1
    && difference.added[0].day === difference.removed[0].day && difference.added[0].name;
  const title = eligible && swap ? swap : label;
  const total = difference ? null : routeMinutes(plan);
  const description = !eligible ? "Review what prevents this route from working."
    : !difference ? (total !== null ? timeLabel(total) + " driving" : "Drive time unavailable")
    : driveChange(difference.minutes);
  const exposure = difference?.weather ? `Exposure ${difference.weather.mean.toFixed(4)}` : "Exposure unavailable";
  return `<article class="alternative-card ${option.role === "recommended" && rankingEligible ? "recommended" : ""} ${eligible ? "" : "ineligible"}" data-option-card="${escapeHtml(option.plan_id)}">
    <span class="status-pill ${eligible ? "success" : "warning"}">${eligible ? "Can preview" : "Needs review"}</span>
    <h3>${escapeHtml(title)}</h3>
    <p>${escapeHtml(description)}</p>
    <details><summary>Route details</summary>
    <p>${escapeHtml(label)} · ${escapeHtml(status)}${eligible && difference ? ` · ${escapeHtml(exposure)}` : ""}</p>
    ${!eligible && option.failure_reason ? `<p>${escapeHtml(option.failure_reason)}</p>` : ""}
    </details>
    <button type="button" data-compare-option="${escapeHtml(option.plan_id)}" aria-pressed="${selected}" aria-label="${selected ? "Selected" : "Compare"} ${escapeHtml(title)}">${selected ? "Selected" : "Compare"}</button>
  </article>`;
}

function selectedMetricsTable(baseline, resolution, assessments = {}) {
  const option = resolution.state === "selected" ? resolution.option : null;
  // The application supplies accounting-validated assessments. Keep this table
  // bound to the same maps and certificate even when selection changes.
  const exactAssessment = (plan, certificate = null) => {
    const value = assessments[plan?.plan_id];
    return value?.plan_id === plan?.plan_id && value?.plan_content_hash === plan?.content_hash
      && value.certificate?.plan_id === plan?.plan_id
      && value.certificate?.plan_content_hash === plan?.content_hash
      && value.certificate?.certificate_id === value.certificate_id
      && value.certificate?.content_hash === value.certificate_content_hash
      && (!certificate || certificate.certificate_id === value.certificate_id
        && certificate.content_hash === value.certificate_content_hash) ? value : null;
  };
  const current = exactAssessment(baseline);
  const selected = resolution.evidenceExact ? exactAssessment(resolution.plan, resolution.evidence?.certificate) : null;
  const sameParent = selected && selected.parent_plan_id === baseline?.plan_id
    && selected.parent_plan_content_hash === baseline?.content_hash;
  const exposure = value => Number.isFinite(value) ? Number(value.toFixed(4)).toString() : "Unavailable";
  const selectedCost = selected
    ? sameParent ? displayMetric(selected.edit_cost.weighted, " points") : "Different comparison parent"
    : displayMetric(option?.weighted_edit_cost);
  const baselineRouteState = routeMinutes(baseline) !== null ? "Validated" : "Unavailable";
  const rows = [
    ["Independent eligibility", "required", current?.certificate.evaluation_status || "Current accepted baseline",
      selected?.certificate.evaluation_status || option?.display_status || option?.status || "Unavailable"],
    ["Strict route time", "lower", displayMetric(routeMinutes(baseline), " minutes"), displayMetric(routeMinutes(resolution.plan), " minutes")],
    ["Weather exposure · saved model index", "lower", exposure(current?.weather.mean), exposure(selected?.weather.mean)],
    ["Weather mean change", "lower", "0 (reference)", selected
      ? sameParent && selected.weather.comparable ? exposure(selected.weather.mean_change) : "Not comparable" : "Unavailable"],
    ["Stop preservation", "higher", current ? `${current.weather.stop_count}/${current.weather.stop_count} (reference)` : "Unavailable",
      selected ? sameParent ? `${selected.preservation.preserved_stop_count}/${selected.preservation.reference_stop_count}` : "Different comparison parent" : "Unavailable"],
    ["Ownership-weighted edit cost", "lower", "0 (reference)", selectedCost],
    ["Road-validated route", "required", baselineRouteState, option ? (option.route_validated ? "Validated" : "Unavailable") : "Unavailable"],
    ["Primary tradeoff", "review", "Keep the current trip", option ? `${displayMetric(option.route_total_minutes, " route minutes")} with ${displayMetric(option.weighted_edit_cost, " edit cost")}` : "Unavailable"],
  ];
  return `<table class="comparison-table"><thead><tr><th>Metric</th><th>Direction</th><th>Accepted baseline</th><th>Selected option</th></tr></thead><tbody>${rows.map((row) => `<tr>
    <th scope="row">${escapeHtml(row[0])}</th><td>${escapeHtml(row[1])}</td>${row.slice(2).map((value) => `<td class="${value === "Unavailable" ? "unavailable" : ""}">${escapeHtml(value)}</td>`).join("")}
  </tr>`).join("")}</tbody></table><p class="truth-note">Weather values use saved context, not a probability or current forecast. Missing coverage stays unavailable. Stop preservation counts retained stops, not unchanged order or duration. Edit costs are weighted change points, not money. Changes are comparable only when the selected option was evaluated against this accepted baseline.</p>`;
}

function diffSummary(resolution) {
  if (resolution.state !== "selected") {
    return `<article class="evidence-card"><h3>Choose an option</h3><p>Select one available repair above to preview its route, metrics, and changes alongside the current trip.</p></article>`;
  }
  const diff = resolution.evidence?.diff;
  if (!diff) {
    return `<article class="evidence-card"><h3>Diff unavailable</h3><p>The exact option map is inspectable, but its diff/evidence identity could not be verified.</p><code>${escapeHtml(resolution.code)}</code></article>`;
  }
  return `<article class="evidence-card"><h3>What changes</h3>
    <p>${diff.added_stops?.length ?? 0} added · ${diff.deleted_stops?.length ?? 0} removed · ${diff.day_moves?.length ?? 0} day moves · ${diff.road_changes?.length ?? 0} route changes.</p>
    <p>Technical plan, diff, hash, method, and certificate identities are available in Advanced Evidence.</p>
  </article>`;
}

function textFallbackMarkup(payload) {
  const legs = payload?.route_legs || [];
  const gaps = payload?.gaps || [];
  return `<p>${escapeHtml(payload?.summary || "Text route evidence is unavailable.")}</p>
    ${legs.length ? `<ol>${legs.map((leg) => `<li>${escapeHtml(leg.text)}</li>`).join("")}</ol>` : ""}
    ${gaps.length ? `<ul>${gaps.map((gap) => `<li>${escapeHtml(gap.text)}</li>`).join("")}</ul>` : ""}`;
}

function setPaneFallback(pane, payload) {
  const output = pane.querySelector("[data-compare-text]");
  if (output) output.innerHTML = textFallbackMarkup(payload);
}

function setPaneStatus(pane, payload) {
  const status = pane.querySelector("[data-compare-map-status]");
  if (!status) return;
  status.textContent = payload.state === "failed"
    ? "Map unavailable. Use the text route evidence in this pane."
    : payload.state === "ready_with_gaps"
      ? "Some stretches are unverified. Review the route details below."
      : payload.state === "ready"
        ? "Map ready · Roads checked"
        : "Loading the route…";
  status.setAttribute("role", payload.state === "failed" ? "alert" : "status");
  status.dataset.mapState = payload.state;
  status.dataset.mapStatusCode = payload.code || "";
  status.dataset.tileCoverageRatio = String(payload.tileCoverageRatio ?? "");
  if (payload.state === "failed") {
    const details = pane.querySelector("details");
    if (details) details.open = true;
  }
  // Readiness is an observation, not a layout event. Resizing here invalidates
  // both ready maps, whose next ready event would resize them again forever.
}

function mapPane(kind, title, plan, unavailableCode = null) {
  return `<article class="evidence-card" data-compare-map-pane="${kind}">
    <h3>${escapeHtml(title)}</h3>
    <p data-compare-map-status role="status">${plan ? "Loading the route…" : "No route is available for this map."}</p>
    <div class="map-stage compare-map-stage" ${plan ? "" : "hidden"}>
      <div class="compare-map-canvas" data-compare-map-canvas></div>
    </div>
    <details><summary>Stops and roads${!plan ? "" : kind === "baseline"
      ? '<span class="status-pill">Current trip</span>' : '<span class="status-pill">Option</span>'}</summary><div data-compare-text><p>${plan ? "Loading stops…" : "Unavailable"}</p></div></details>
  </article>`;
}

function configureMobileToggle(root, baselinePane, optionPane, initialView) {
  const media = window.matchMedia("(max-width: 820px)");
  const buttons = [...root.querySelectorAll("[data-compare-mobile-view]")];
  let active = initialView;
  const update = () => {
    const mobile = media.matches;
    root.querySelector("[data-compare-mobile-toggle]").hidden = !mobile;
    baselinePane.hidden = mobile && active !== "baseline";
    baselinePane.setAttribute("aria-label", baselinePane.hidden ? "Current trip" : "Baseline map shown");
    optionPane.hidden = mobile && active !== "option";
    buttons.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.compareMobileView === active)));
  };
  buttons.forEach((button) => button.addEventListener("click", () => {
    active = button.dataset.compareMobileView;
    update();
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }));
  media.addEventListener("change", update);
  update();
  return () => media.removeEventListener("change", update);
}

function startCompareMaps(root, workspace, mapConfig, baseline, resolution) {
  const baselinePane = root.querySelector('[data-compare-map-pane="baseline"]');
  const optionPane = root.querySelector('[data-compare-map-pane="option"]');
  const disposeMobile = configureMobileToggle(
    root,
    baselinePane,
    optionPane,
    resolution.state === "selected" ? "option" : "baseline",
  );
  if (!baseline) {
    return { dispose: disposeMobile };
  }
  const readyPanes = new Set();
  let optionController = null;
  let stopCameraSync = null;
  let disposed = false;
  const recordReady = (paneId, payload) => {
    if (payload.state !== "ready" && payload.state !== "ready_with_gaps") return;
    readyPanes.add(paneId);
    if (readyPanes.size !== 2 || stopCameraSync || disposed || !optionController) return;
    requestAnimationFrame(() => {
      if (disposed || stopCameraSync || !optionController) return;
      stopCameraSync = synchronizeMapCameras(baselineController, optionController);
    });
  };
  const baselineController = createGeographicMapController({
    container: baselinePane.querySelector("[data-compare-map-canvas]"),
    mapConfig,
    paneId: "compare-baseline",
    onTextFallback: (payload) => setPaneFallback(baselinePane, payload),
    onStatus: (payload) => {
      setPaneStatus(baselinePane, payload);
      recordReady("baseline", payload);
    },
  });
  baselineController.render({
    geography: workspace.geography,
    activePlanId: baseline.plan_id,
  });
  if (resolution.state === "selected") {
    optionController = createGeographicMapController({
      container: optionPane.querySelector("[data-compare-map-canvas]"),
      mapConfig,
      paneId: "compare-option",
      onTextFallback: (payload) => setPaneFallback(optionPane, payload),
      onStatus: (payload) => {
        setPaneStatus(optionPane, payload);
        recordReady("option", payload);
      },
    });
    optionController.render({
      geography: workspace.geography,
      activePlanId: resolution.plan.plan_id,
    });
  }
  return {
    dispose() {
      disposed = true;
      disposeMobile();
      stopCameraSync?.();
      baselineController.dispose();
      optionController?.dispose();
    },
  };
}

export function disposeCompareWorkspace() {
  compareGeneration += 1;
  activeCompare?.dispose();
  activeCompare = null;
}

export function driveChange(minutes) {
  if (minutes === null) return "Drive time unavailable";
  if (minutes === 0) return "Same drive time";
  return `${timeLabel(Math.abs(minutes))} ${minutes > 0 ? "more" : "less"} driving`;
}

function comparisonDifference(baseline, resolution, assessments) {
  const option = resolution.plan;
  const assessment = assessments[option?.plan_id];
  return resolution.evidenceExact && assessment?.certificate_id === resolution.evidence.certificate.certificate_id
    && assessment?.certificate_content_hash === resolution.evidence.certificate.content_hash
    ? tripDifference(baseline, option, assessment, routeMinutes) : null;
}

function comparisonOverview(difference) {
  if (!difference) return '<p class="compare-notice">Choose a route with matching checks to see what changes.</p>';
  const { added, removed, weather, kept } = difference;
  const swap = added.length === 1 && removed.length === 1 && added[0].day === removed[0].day;
  const title = swap ? `Day ${added[0].day} · ${removed[0].name} → ${added[0].name}` : "What changes on this route";
  const weatherText = !weather ? "There isn’t enough matching weather data to compare the two routes."
    : weather.mean_change === 0 ? "The saved weather check is the same overall."
    : `The saved weather suggests ${weather.mean_change < 0 ? "less" : "more"} weather risk across your visits.`;
  return `<section class="compare-overview" aria-live="polite">
    <h3>${escapeHtml(title)}</h3>
    <p>${kept.preserved_stop_count} of ${kept.reference_stop_count} stops kept · ${kept.unchanged_day_count} of ${kept.reference_day_count} days unchanged</p>
    <p>${weatherText}</p>
  </section>`;
}

/** Render Compare without mutating a decision or navigating away on option selection. */
export function renderCompareWorkspace({
  container,
  workspace,
  session,
  assessments = {},
  readName,
  repairDetails = "",
  mapConfig,
  onBack,
  onSelectAlternative,
  onChooseAlternative,
  onOpenEvidence,
}) {
  // Selection replaces the cards. Keep focus on the same route only when
  // the traveler is still on its button when the response arrives.
  const focusedOption = container.querySelector("[data-compare-option]:focus")?.dataset.compareOption;
  disposeCompareWorkspace();
  const baseline = exactBaseline(workspace, session);
  const resolution = resolveCompareSelection(workspace, session);
  const selectedId = resolution.state === "selected" ? resolution.option.plan_id : null;
  const baselineUnavailable = baseline ? null : "compare_baseline_identity_mismatch";
  const selectedDifference = comparisonDifference(baseline, resolution, assessments);
  const optionTitle = selectedDifference?.added.length === 1 && selectedDifference.added[0].name
    ? `Route via ${selectedDifference.added[0].name}` : "Selected route";
  const options = (workspace?.alternatives || []).map(option => {
    if (option.plan_id === selectedId) return optionCard(option, selectedId, resolution.plan, selectedDifference);
    const other = resolveCompareSelection(workspace, {selected_alternative_id: option.plan_id});
    return optionCard(option, selectedId, other.plan, comparisonDifference(baseline, other, assessments));
  });
  container.innerHTML = `<div class="route-view" data-compare-workspace>
    <header class="route-heading"><div><span class="eyebrow">Trip choices</span><h2>Compare routes</h2><p>Review one option against your current trip. Nothing changes until you confirm.</p></div><button class="secondary" id="compare-back" type="button">Back to trip</button></header>
    <div class="alternative-grid" aria-label="Repair options">
      ${options.join("")}
    </div>
    ${comparisonOverview(selectedDifference)}
    ${repairDetails}
    <div class="action-stack compare-actions">
      <button type="button" class="primary" id="compare-choose" ${resolution.state === "selected" ? "" : "disabled"} title="Choose option for Trip preview">View on my trip</button>
      <button type="button" id="compare-evidence" title="View advanced Evidence" ${resolution.evidenceExact ? "" : "disabled"}>${repairDetails ? "Review changes and visit times" : "Review trip checks"}</button>
    </div>
    <div class="action-stack" data-compare-mobile-toggle hidden aria-label="Compare map view">
      <button type="button" data-compare-mobile-view="baseline" aria-pressed="false">Current route</button>
      <button type="button" data-compare-mobile-view="option" aria-pressed="true">Other route</button>
    </div>
    <div class="evidence-grid" data-compare-map-grid>
      ${mapPane("baseline", "Current trip route", baseline, baselineUnavailable)}
      ${mapPane("option", optionTitle, resolution.state === "selected" ? resolution.plan : null, resolution.code)}
    </div>
    <details class="compare-explanation"><summary>How comparison works</summary>
      <h3>Current accepted trip</h3>
      <p>The current trip map shows your accepted route. When no option is selected, an eligible recommended repair is selected automatically. Accepting a repair still requires an eligible evaluated preview and confirmation.</p>
    </details>
    ${selectedDifference ? tripChanges(baseline, resolution.plan, readName, false, resolution.evidence?.certificate) : ""}
    <details class="check-details"><summary>Detailed comparison and scores</summary>
      ${diffSummary(resolution)}
      ${selectedMetricsTable(baseline, resolution, assessments)}
    </details>
    <div class="action-stack compare-actions">
      <button type="button" id="context-choose" class="primary" title="Choose option for Trip preview" ${resolution.state === "selected" ? "" : "disabled"}>View on my trip</button>
      <button type="button" id="context-evidence" ${resolution.evidenceExact ? "" : "disabled"}>Review trip checks</button>
    </div>
  </div>`;
  container.querySelector("#compare-back").addEventListener("click", onBack);
  container.querySelectorAll("[data-compare-option]").forEach((button) => {
    button.addEventListener("click", () => onSelectAlternative(button.dataset.compareOption));
    if (focusedOption && button.dataset.compareOption === focusedOption) button.focus({ preventScroll: true });
  });
  async function choose() {
    if (resolution.state !== "selected") return;
    if (session?.selected_alternative_id !== resolution.option.plan_id) {
      const selected = await onSelectAlternative(resolution.option.plan_id);
      if (selected === false) return;
    }
    onChooseAlternative(resolution.option.plan_id);
    onBack();
  }
  container.querySelector("#compare-choose").addEventListener("click", choose);
  container.querySelector("#context-choose")?.addEventListener("click", choose);
  function evidence() {
    if (resolution.evidenceExact) onOpenEvidence(resolution.option.plan_id);
  }
  container.querySelector("#compare-evidence").addEventListener("click", evidence);
  container.querySelector("#context-evidence")?.addEventListener("click", evidence);
  const root = rootOrContainer(container);
  const generation = compareGeneration;
  requestAnimationFrame(() => {
    if (generation !== compareGeneration || !root.isConnected) return;
    activeCompare = startCompareMaps(root, workspace, mapConfig, baseline, resolution);
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  });
  return resolution;
}

function rootOrContainer(container) {
  return container.querySelector("[data-compare-workspace]") || container;
}
