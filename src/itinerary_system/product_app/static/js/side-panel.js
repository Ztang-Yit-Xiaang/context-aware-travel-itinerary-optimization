import { syncInlineAccept } from "./acceptance.js";
import { state } from "./client-state.js";
import { resolveCompareSelection } from "./compare.js?v=20260813-w5-accept1";
import { $, escapeHtml, formatMetric } from "./dom.js";
import { operationDisplayName } from "./edit-labels.js";
import {
  activeProposalPlan, activeRenderPlan, canRunEvaluatedPreview, findSelectedStop, humanLabel, planPresentationEvidence,
  planRouteMinutes, stopNameForId,
} from "./plan-view.js";

export function createSidePanel({
  navigate, previewDraft, undoDraft, setMapInteractionMode, renderRepair, evaluatedProposalCompareContext,
  evidencePresentationContext, originalTripAssessment, ineligiblePreviewEvidence,
}) {
  function renderContextPanel() {
    syncInlineAccept();
    if (["/app/map", "/app/itinerary"].includes(state.route) && state.mapInteraction.mode === "edit" && $("#finish-map-edit")) return;
    if (state.route === "/app/map") return renderMapContextPanel();
    if (state.route === "/app/repairs") return renderDraftContextPanel();
    if (state.route === "/app/compare") return renderCompareContextPanel();
    if (state.route === "/app/evidence") return renderEvidenceContextPanel();
    return renderRepair();
  }

  function renderMapContextPanel() {
    if (state.session.draft[0]?.parameters?.map_visits) return renderRepair();
    const stop = findSelectedStop();
    const leg = state.mapInteraction.selectedRouteLeg;
    const selected = stop
      ? `<span class="status-pill success">Selected stop</span><h3>${escapeHtml(stop.name)}</h3><dl><dt>Day</dt><dd>${escapeHtml(stop.day ?? "Unavailable")}</dd><dt>Map mode</dt><dd>${escapeHtml(humanLabel(state.mapInteraction.mode))}</dd></dl>`
      : leg
        ? `<span class="status-pill success">Selected route</span><h3>${escapeHtml(stopNameForId(leg.origin_id))} → ${escapeHtml(stopNameForId(leg.destination_id))}</h3><dl><dt>Day</dt><dd>${escapeHtml(leg.day ?? "Unavailable")}</dd><dt>Evidence</dt><dd>Road validated</dd></dl>`
        : '<span class="status-pill">No map selection</span><p>Select a stop or road segment. The timeline and this panel will follow the same session selection.</p>';
    $("#repair-panel").innerHTML = `<span class="eyebrow">Map context</span><h2 id="repair-heading">Selection</h2>
    <article class="repair-card">${selected}</article>
    <div class="action-stack"><button id="context-select-mode" type="button">Select mode</button><button id="context-edit-mode" type="button">Edit selected item</button></div>`;
    $("#context-select-mode").addEventListener("click", () => setMapInteractionMode("select"));
    $("#context-edit-mode").addEventListener("click", () => setMapInteractionMode("edit"));
  }

  function renderDraftContextPanel() {
    const impact = state.typedImpact.response?.summary;
    const proposal = state.workspaceSyncPending || state.workspaceConflict ? null : state.session.proposal;
    const alertRemains = proposal?.edit_review && activeProposalPlan();
    const checked = proposal?.state === "eligible" || alertRemains;
    const status = !state.session.draft.length ? "No pending changes"
      : alertRemains ? "Preview ready · Weather alert remains"
      : checked ? "Preview ready" : impact?.can_run_evaluated_preview ? "Ready to preview" : "Review your edits";
    const tone = !state.session.draft.length ? "" : alertRemains || (!checked && !impact?.can_run_evaluated_preview) ? "warning" : "success";
    const operations = state.session.draft.map((operation) => `<li><strong>${operation.type === "replan_trip" ? "Plan a new route" : escapeHtml(operationDisplayName(operation.type))}</strong>${operation.type !== "replan_trip" ? `<span>${escapeHtml(stopNameForId(operation.target))}</span>` : ""}</li>`).join("");
    $("#repair-panel").innerHTML = `<span class="eyebrow">Your changes</span><h2 id="repair-heading">${state.session.draft.length ? "Before saving" : "Edit your trip"}</h2>
    <span class="status-pill ${tone}">${status}</span>
    <article class="repair-card"><h3>${operations ? "What you asked for" : "Start with a stop"}</h3>${operations ? `<ul class="selection-draft-list">${operations}</ul>` : "<p>Select a stop on the map and choose Edit to get started.</p>"}</article>
    <div class="action-stack" ${state.session.draft.length ? "" : "hidden"}><button id="context-undo" type="button" ${state.session.draft.length && !state.undoPending ? "" : "disabled"}>Undo latest</button><button id="context-preview" class="primary" type="button" ${canRunEvaluatedPreview() ? "" : "disabled"}>${checked ? "Preview again" : "Preview changes"}</button></div>`;
    $("#context-undo").addEventListener("click", undoDraft);
    $("#context-preview").addEventListener("click", previewDraft);
  }

  function renderCompareContextPanel() {
    const proposal = state.workspaceSyncPending ? null : state.session.proposal;
    if (proposal?.state === "ineligible" && proposal.runtime_execution?.official_visit_schedule) {
      $("#repair-panel").innerHTML = `<h2 id="repair-heading">Comparison blocked</h2><p>Review the access checks for this draft in Evidence.</p>`;
      return;
    }
    const context = evaluatedProposalCompareContext();
    const resolution = resolveCompareSelection(
      context?.workspace || state.workspace,
      context?.session || state.session,
    );
    const option = resolution.state === "selected" ? resolution.option : null;
    $("#repair-panel").innerHTML = `<span class="eyebrow">Selected alternative</span><h2 id="repair-heading">Tradeoff</h2>
    ${option ? `<span class="status-pill success">${escapeHtml(option.display_status || option.status || "Selected")}</span><article class="repair-card"><h3>${escapeHtml(option.method_label || "Selected repair")}</h3><dl><dt>Route time</dt><dd>${escapeHtml(option.route_total_minutes == null ? "Unavailable" : `${formatMetric(option.route_total_minutes)} minutes`)}</dd><dt>Edit cost</dt><dd>${escapeHtml(formatMetric(option.weighted_edit_cost))}</dd><dt>Road route</dt><dd>${option.route_validated ? "Validated" : "Unavailable"}</dd></dl><p>The maps, metrics, changes, and Evidence button refer to this same selected repair.</p></article>` : '<article class="repair-card"><h3>Choose a repair</h3><p>Select one available option in Compare.</p></article>'}
    <div class="action-stack"><button id="context-choose" class="primary" type="button" ${option ? "" : "disabled"} title="Selects this option for Trip preview; acceptance requires an eligible evaluated preview and confirmation">Choose option for Trip preview</button><button id="context-evidence" type="button" ${resolution.evidenceExact ? "" : "disabled"}>View advanced Evidence</button></div>`;
    $("#context-choose").addEventListener("click", () => {
      if (!option) return;
      state.tripPreviewPlanId = option.plan_id;
      navigate("/app/itinerary");
    });
    $("#context-evidence").addEventListener("click", () => navigate("/app/evidence"));
  }

  function renderEvidenceContextPanel() {
    if (["PREVIEW_RUNNING", "PREVIEW_FAILED"].includes(state.previewRuntime?.status)) {
      const running = state.previewRuntime.status === "PREVIEW_RUNNING";
      $("#repair-panel").innerHTML = `<span class="eyebrow">Trip review</span><h2 id="repair-heading">Can I use this route?</h2>
      <span class="status-pill warning">${running ? "Evaluation pending" : "Preview incomplete"}</span>`;
      return;
    }
    const proposal = state.session.proposal;
    const ineligible = proposal?.state === "ineligible";
    const exactPreview = ineligible ? ineligiblePreviewEvidence() : null;
    const dated = !state.workspaceSyncPending && (!ineligible || exactPreview)
      && proposal?.runtime_execution?.official_visit_schedule;
    if (dated) {
      const eligible = state.session.proposal.state === "eligible";
      const coverage = state.session.proposal.route_validation;
      $("#repair-panel").innerHTML = `<span class="eyebrow">Visit schedule</span><h2 id="repair-heading">Can you visit on time?</h2>
      <span class="status-pill ${eligible ? "success" : "warning"}">${eligible ? "Preview ready" : "Needs a change"}</span>
      <article class="repair-card"><p>${coverage?.publication_ready === true ? "Driving routes checked." : "Road checks incomplete."} ${eligible ? "Check visit times before you leave." : "See which visits need a change below."}</p></article>`;
      return;
    }
    if (ineligible) {
      $("#repair-panel").innerHTML = `<span class="eyebrow">Trip review</span><h2 id="repair-heading">Can I use this route?</h2>
      <span class="status-pill warning">${exactPreview && proposal.edit_review ? "Existing weather alert" : exactPreview ? "Evaluated ineligible" : "Evidence unavailable"}</span>`;
      return;
    }
    const context = evidencePresentationContext();
    const resolution = resolveCompareSelection(
      context?.workspace || state.workspace, context?.session || state.session,
    );
    const evaluated = proposal?.schema_version === "draft-preview-v1"
      && ["eligible", "ineligible"].includes(proposal.state);
    const exact = resolution.state === "selected" && resolution.evidenceExact;
    let tripSummary = "";
    if (exact && context?.scope === "accepted") {
      const check = resolution.evidence.certificate;
      const roads = check.route_validation;
      const reminders = (check.failures || []).filter(f => f.code === "weather_infeasible")
        .map(f => resolution.plan.stops.features.find(stop => stop.properties.stop_id === f.evidence_refs?.[0])?.properties)
        .filter(Boolean);
      const passed = check.evaluation_status === "PASSED";
      const notes = check.evaluation_status === "PASSED_WITH_WARNINGS";
      const status = passed ? "Trip checked" : reminders.length ? "Weather alert remains"
        : notes ? "Checked with notes" : "Trip needs review";
      tripSummary = `<span class="eyebrow">Saved trip</span><h2 id="repair-heading">Trip checks</h2>
      <span class="status-pill ${passed ? "success" : "warning"}">${status}</span>
      <article class="repair-card">
        ${reminders.map(stop => `<h3>Day ${stop.day} · ${escapeHtml(stop.name)}</h3>
          <p>This stop still conflicts with the saved weather check.</p>`).join("")}
        <p>${roads?.publication_ready === true ? `${roads.road_validated_leg_count} of ${roads.required_leg_count} route legs checked.` : "Road checks incomplete."}</p>
        <p>These checks cover your saved itinerary. Review any new change on the map before saving it.</p>
      </article>`;
    } else if (!exact && !context && !state.session.selected_alternative_id
      && state.workspace.accepted_plan_pointer && originalTripAssessment()) {
      tripSummary = `<span class="eyebrow">Current trip</span><h2 id="repair-heading">Planning around weather</h2>
      <p class="truth-note">Compare how the alternatives handle the simulated weather. Preview one on your map. Nothing changes until you save.</p>`;
    }
    if (tripSummary) {
      $("#repair-panel").innerHTML = `${tripSummary}
      <div class="action-stack"><button id="context-back-compare" class="primary" type="button">Compare alternatives</button></div>`;
      $("#context-back-compare").addEventListener("click", () => navigate("/app/compare"));
      return;
    }
    $("#repair-panel").innerHTML = `<span class="eyebrow">Trip review</span><h2 id="repair-heading">Can I use this route?</h2>
    <span class="status-pill ${evaluated || exact ? "success" : "warning"}">${evaluated ? "Preview ready" : exact ? "Reviewing this option" : "Selection required"}</span>
    <article class="repair-card"><h3>What we checked</h3><ul class="change-list"><li>${exact ? "Details match this option" : "Choose a route to review"}</li><li>Roads · ${(evaluated ? proposal.route_validation : exact && resolution.evidence.certificate?.route_validation)?.publication_ready === true ? "checked" : "checks incomplete"}</li></ul><p>View the route on your map and confirm before saving. Open the details for the complete checks.</p></article>
    <div class="action-stack"><button id="context-back-compare" type="button">Back to Compare</button></div>`;
    $("#context-back-compare").addEventListener("click", () => navigate("/app/compare"));
  }

  function renderMetrics() {
    const plan = activeRenderPlan();
    const facts = planPresentationEvidence(plan);
    const preservation = facts.repair?.tradeoffs?.preservation_rate ?? facts.metrics.preservation_rate;
    const risk = facts.repair?.tradeoffs?.weather_risk_delta ?? facts.metrics.weather_risk_delta;
    const routeMinutes = planRouteMinutes(plan);
    const scope = facts.certificateId ? "Exact displayed-plan evidence" : "Not evaluated for this plan";
    const assessment = facts.assessment;
    const certificate = facts.certificate;
    const readable = value => String(value).replaceAll("_", " ");
    const exposure = value => Number(value.toFixed(4)).toString();
    const disclosure = (title, paragraphs, items = []) => `<details class="metric-details"><summary>${escapeHtml(title)}</summary>${paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join("")}${items.length ? `<ul>${items.map(text => `<li>${escapeHtml(text)}</li>`).join("")}</ul>` : ""}</details>`;
    const missingNote = facts.assessmentUnavailable
      ? "Assessment identity or accounting does not match this plan; only existing exact evidence is shown."
      : facts.certificateId ? "This certificate does not supply this metric." : "No exact independent evaluation is available for this plan.";
    const evaluationStatus = certificate?.evaluation_status;
    const evaluationLabel = {PASSED: "Passed", PASSED_WITH_WARNINGS: "Passed with warnings", FAILED: "Failed"}[evaluationStatus];
    const evaluationNote = certificate
      ? `${certificate.failure_count ?? certificate.failures?.length ?? 0} failures · ${certificate.warning_count ?? certificate.warnings?.length ?? 0} warnings`
      : scope;
    const findings = [
      ...(certificate?.failures || []).map(finding => `Failure: ${readable(finding.code)}${finding.message ? ` — ${finding.message}` : ""}`),
      ...(certificate?.warnings || []).map(finding => `Warning: ${readable(finding.code)}${finding.message ? ` — ${finding.message}` : ""}`),
    ];
    const evaluationDetails = disclosure("Evaluation details", certificate ? [
      `Eligibility: ${certificate.comparison_eligibility || facts.eligibility}. Evaluation checks modeled feasibility and saved evidence; it is not a guarantee of current travel conditions.`,
      assessment ? "Source: saved plan context. Acceptance is a separate decision." : scope,
    ] : [missingNote], findings);
    const metrics = [
      ["Route time", routeMinutes === null ? "Unavailable" : Math.round(routeMinutes) >= 60
        ? `${Math.floor(Math.round(routeMinutes) / 60)} h ${String(Math.round(routeMinutes) % 60).padStart(2, "0")} min` : `${formatMetric(routeMinutes)} min`, routeMinutes === null ? "Complete road duration evidence is missing." : "Exact road-evidence duration"],
      ["Contextual risk delta", risk == null ? "Unavailable" : formatMetric(risk), risk == null ? missingNote : "Legacy contextual-risk change; not an exposure mean.", disclosure("Risk source", [risk == null ? missingNote : scope, "This legacy value is a change in the saved contextual-risk metric, not a probability or current forecast."])],
      ["Preservation", preservation == null ? "Unavailable" : `${Math.round(preservation * 100)}%`, preservation == null ? missingNote : "Stop retention; attribute changes may still occur."],
      ["Edit cost", facts.weightedEditCost == null ? "Unavailable" : `${formatMetric(facts.weightedEditCost)} points`, facts.weightedEditCost == null ? missingNote : "Weighted change points, not money."],
      ["Certificate", evaluationLabel || facts.eligibility, evaluationNote, evaluationDetails],
    ];
    if (assessment) {
      const weather = assessment.weather, retained = assessment.preservation, cost = assessment.edit_cost;
      const selfBaseline = assessment.parent_plan_id === assessment.plan_id;
      const reference = selfBaseline ? "This plan is its own comparison baseline." : "Compared with the saved parent at evaluation, including after acceptance.";
      const weatherChange = weather.comparable
        ? `Mean change: ${weather.mean_change > 0 ? "+" : ""}${exposure(weather.mean_change)} vs saved parent mean ${exposure(weather.reference_mean)}.`
        : "Mean change is unavailable because coverage or reference evidence is not comparable.";
      const datedTrip = plan?.plan_id === state.session?.accepted_plan_id
        ? state.workspace?.draft_capabilities?.operations?.replan_trip?.accepted_profile?.departure_date
        : state.session?.proposal?.runtime_execution?.planning_bundle?.parameters?.departure_date;
      metrics[1] = [datedTrip ? "Saved weather model" : "Weather exposure", weather.mean === null ? "Unavailable" : exposure(weather.mean),
        `${weather.known_stop_count}/${weather.stop_count} stops · ${weather.state} saved context`,
        disclosure("Weather source and change", [
          "Arithmetic mean of per-stop saved scores; not duration-weighted. Raw saved model index, not a probability or current forecast. Lower values mean less modeled exposure.",
          weather.state === "partial" ? "No mean is computed until every stop has a saved value; missing data is not zero." : weather.state === "unavailable" ? "No saved exposure values are available; no zero is inferred." : "Saved exposure values cover every stop.",
          weather.total === null ? "Known-stop total unavailable." : `Known-stop total: ${exposure(weather.total)}.`,
          weatherChange, reference,
        ], weather.missing_stop_ids.map(id => `Missing saved exposure: ${readable(id)}`))];
      metrics[2] = ["Stop preservation", retained.rate === null ? "Unavailable" : `${Math.round(retained.rate * 100)}%`,
        `${retained.preserved_stop_count}/${retained.reference_stop_count} parent stops retained`,
        disclosure("What is preserved", [reference,
          `${retained.unchanged_day_count}/${retained.reference_day_count} parent days unchanged. Stop retention does not mean order, duration, role, or other attributes are unchanged.`])];
      metrics[3] = ["Edit cost", `${formatMetric(cost.weighted)} points`, `${cost.change_count} recorded changes · not money`,
        disclosure("Change cost components", [reference, "Weighted plan-change points; these are not prices or travel minutes."],
          cost.components.map(row => `${readable(row.kind)}: ${row.count} changes · ${formatMetric(row.cost)} points`))];
    }
    const strip = $("#metric-strip");
    $("#toggle-checks").textContent = state.route === "/app/repairs" ? "Technical checks for the displayed route"
      : evaluationStatus === "FAILED" ? "Trip checks · Review issues" : "Route, weather and trip checks";
    // Compare and Evidence render their own selected-artifact summaries. Keep
    // the Trip summary from appearing as an unlabeled competing plan there.
    strip.hidden = state.route === "/app/compare" || state.route === "/app/evidence";
    strip.dataset.planId = plan?.plan_id || "";
    strip.dataset.checks = facts.assessmentUnavailable ? "unknown" : evaluationStatus === "FAILED" ? "review"
      : evaluationStatus === "PASSED_WITH_WARNINGS" || (assessment && assessment.weather.known_stop_count < assessment.weather.stop_count)
        ? "notes" : evaluationStatus === "PASSED" ? "checked" : "unknown";
    strip.dataset.planContentHash = plan?.content_hash || "";
    strip.dataset.evaluationId = facts.certificateId || "";
    strip.dataset.assessmentHash = assessment?.content_hash || "";
    strip.innerHTML = metrics.map(([label, value, note, details]) => `<div class="metric${["Unavailable", "Not evaluated"].includes(value) ? " is-empty" : ""}" data-plan-id="${escapeHtml(plan?.plan_id || "")}" data-plan-content-hash="${escapeHtml(plan?.content_hash || "")}"><span>${label}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(note)}</small>${details || ""}</div>`).join("");
  }

  return { renderContextPanel, renderMetrics };
}
