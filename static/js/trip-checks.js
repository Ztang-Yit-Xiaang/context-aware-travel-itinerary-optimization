import { acceptedChangeCanBeUndone, drivingAccessNote, previewCaution } from "./acceptance.js?v=c91c912af36d6e83";
import { isBuildMismatch, renderBuildRecovery } from "./client-api.js?v=c91c912af36d6e83";
import { state } from "./client-state.js?v=c91c912af36d6e83";
import { resolveCompareSelection } from "./compare.js?v=c91c912af36d6e83";
import { draftHashRecords, sameJson } from "./data-integrity.js?v=c91c912af36d6e83";
import { productFetch as fetch } from "./deployment-client.js?v=c91c912af36d6e83";
import { $, escapeHtml, formatMetric, objectDl, toast } from "./dom.js?v=c91c912af36d6e83";
import { exactStringArray } from "./draft-rules.js?v=c91c912af36d6e83";
import { draftTargetLabel, operationDisplayName } from "./edit-labels.js?v=c91c912af36d6e83";
import {
  acceptedPlan, activeProposalPlan, boundPlanAssessment, currentUnsafeStopFixes, humanLabel, planRouteMinutes,
  proposalCertificate, readableRouteAnchor, routeSummaryForPlan, stopNameForId, unsafeStopFixLabel,
} from "./plan-view.js?v=c91c912af36d6e83";
import {
  datedRepairDetailsHtml, evaluatedEditEvidenceHtml, officialVisitScheduleHtml, scheduleClockLabel,
} from "./trip-evidence.js?v=c91c912af36d6e83";
import { dayDriving, durationLabel, stayDays } from "./trip-summary.js?v=c91c912af36d6e83";
import { connectStory, savedTripChanges, tripChanges, tripStory } from "./trip-story.js?v=c91c912af36d6e83";

export function createTripChecks({
  navigate, undoLastAcceptedChange, evidencePresentationContext, originalTripAssessment, registeredWeatherChoice,
}) {
  async function downloadEvidenceBundle(runId, planId, button) {
    if (button.disabled) return;
    button.disabled = true;
    let objectUrl;
    let download;
    try {
      const headers = {Accept: "application/zip", "X-Product-Build-Id": state.clientBuildId || ""};
      if (state.token) headers["X-Session-Token"] = state.token;
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/evidence-bundle?plan_id=${encodeURIComponent(planId)}`, {headers});
      if (!response.ok) {
        const payload = (response.headers.get("content-type") || "").includes("application/json") ? await response.json() : null;
        if (isBuildMismatch(payload?.detail)) renderBuildRecovery(payload.detail);
        throw new Error("evidence_download_failed");
      }
      objectUrl = URL.createObjectURL(await response.blob());
      download = document.createElement("a");
      download.href = objectUrl;
      download.download = `${runId}-${planId}-evidence.zip`.replace(/[^\w.-]/g, "_");
      document.body.append(download);
      download.click();
    } catch {
      toast("Evidence could not be downloaded. Please try again.", true);
    } finally {
      download?.remove();
      if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      button.disabled = false;
    }
  }

  function ineligiblePreviewEvidence() {
    const { proposal, draft, revision } = state.session;
    if (state.workspaceSyncPending || state.workspaceConflict
        || proposal?.schema_version !== "draft-preview-v1" || proposal.state !== "ineligible"
        || proposal.acceptance_eligible !== false || proposal.session_revision !== revision
        || !Array.isArray(draft) || !draft.length
        || !exactStringArray(proposal.draft_operation_ids, draft.map(op => op.operation_id))
        || !sameJson(proposal.compiled_request?.operations, draftHashRecords(draft))) return null;
    const parent = acceptedPlan(state.workspace.geography);
    const child = proposal.geography_plan;
    const certificate = proposalCertificate(proposal);
    const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
    const schedule = proposal.schedule_impact?.child || proposal.role_impact?.child_schedule
      || proposal.runtime_execution?.official_visit_schedule;
    if (!parent?.content_hash || parent.plan_id !== proposal.parent_plan_id
        || parent.content_hash !== proposal.parent_plan_content_hash
        || !child?.content_hash || child.plan_id !== proposal.child_plan_id
        || child.content_hash !== proposal.child_plan_content_hash || child.role !== "draft_preview"
        || !certificate || certificate.comparison_eligibility !== "ineligible"
        || certificate.evaluation_status !== proposal.evaluation_status
        || diff?.diff_id !== proposal.diff_id || diff?.parent_plan_id !== parent.plan_id
        || diff?.child_plan_id !== child.plan_id
        || (schedule && (schedule.plan_id !== child.plan_id
          || schedule.plan_content_hash !== child.content_hash))) return null;
    return { parent, certificate };
  }

  function ineligiblePreviewResultHtml(proposal, { parent, certificate }) {
    const diagnostic = state.previewRuntime?.diagnostic;
    const reference = diagnostic?.stage === "evaluation"
      && diagnostic.certificateId === proposal.certificate_id
      && diagnostic.revision === proposal.session_revision
      && /^[a-f0-9]{32}$/.test(diagnostic.id || "") ? diagnostic.id : null;
    const findings = certificate.failures.map(({ code, message, evidence_refs }) => {
      const codeLabel = `<details><summary>Check details</summary><code>${escapeHtml(code)}</code></details>`;
      if (code === "stop_time_window_latest_departure_exceeded") {
        const trace = proposal.schedule_impact?.child?.stop_traces?.find(row =>
          evidence_refs.includes(row.stop_id) && row.failure_codes.includes(code));
        const deadline = trace?.time_window_constraint?.latest_departure;
        if (deadline) {
          return `<li><strong>${escapeHtml(stopNameForId(trace.stop_id, parent))} misses the requested departure deadline.</strong>
          <p>Required latest departure ${escapeHtml(deadline)}. Modeled road arrival ${escapeHtml(scheduleClockLabel(trace.road_arrival_minute))}.
          After a ${escapeHtml(formatMetric(trace.visit_minutes))}-minute visit, modeled departure is ${escapeHtml(scheduleClockLabel(trace.departure_minute))}, ${escapeHtml(formatMetric(trace.latest_departure_overrun_minutes))} minutes late.</p>${codeLabel}</li>`;
        }
      }
      if (code === "weather_infeasible" && evidence_refs?.some(id => stopNameForId(id, parent) !== id)) {
        const names = evidence_refs.map(id => stopNameForId(id, parent)).filter((name, i) => name !== evidence_refs[i]);
        if (proposal.edit_review) return `<li>${escapeHtml(previewCaution(proposal))}</li>`;
        return `<li><strong>${escapeHtml(names.join(", "))}</strong> fails the weather limit in this itinerary. Replace or move the affected visit, then preview again. ${codeLabel}</li>`;
      }
      return `<li>${escapeHtml(message || humanLabel(code))} ${codeLabel}</li>`;
    }).join("");
    const result = `<span class="status-pill warning">${escapeHtml(certificate.evaluation_status)}</span>`;
    return `<article class="evidence-card"><h3>${proposal.edit_review ? "Existing weather alert" : "Why the preview is ineligible"}</h3>
    ${proposal.edit_review ? "" : result}
    ${findings ? `<ul>${findings}</ul>` : `<p>${escapeHtml(humanLabel(proposal.reason || "Unavailable"))}</p>`}
    ${reference ? `<details><summary>Preview reference</summary><code class="preview-reference">${escapeHtml(reference)}</code></details>` : ""}
    ${proposal.edit_review ? `<p>Review the changes on the map. Your saved trip stays the same until you confirm.</p>
    <details><summary>Full trip result</summary>${result}<p>${escapeHtml(proposal.repair.result)}</p></details>`
      : "<p>The accepted itinerary remains active.</p>"}</article>`;
  }

  function visitChecksHtml(plan) {
    const visits = plan?.stops?.features?.map(f => f.properties) || [];
    const includesPin = visits.some(stop => stop.stop_id?.startsWith("waypoint_"));
    if (!visits.length) return "";
    const legs = [...(plan.validated_legs?.features || [])].sort((a,b) => a.properties.leg_index - b.properties.leg_index);
    const stays = plan.route_path ? stayDays(plan) : new Map();
    const entries = [...visits, ...Array.from(stays, ([day, anchor]) => ({day, anchor}))];
    if (plan.coverage?.complete === true && plan.route_path) {
      for (const [day, minutes] of dayDriving(plan)) {
        if (!(minutes > 0) || visits.some(visit => visit.day === day)) continue;
        const drive = legs.filter(leg => leg.properties.day === day);
        if (!drive.length || drive.some(leg => leg.properties.content_hash !== plan.content_hash)) continue;
        entries.push({day, minutes, transfer: drive.at(-1).properties.destination_id});
      }
    }
    const rows = entries.sort((a,b) => a.day - b.day).map(stop => {
      if (stop.transfer) return `<tr role="row"><th scope="row">Day ${stop.day} · Transfer day</th>
      <td>${escapeHtml(durationLabel(stop.minutes))} driving</td><td>No visits</td>
      <td>${escapeHtml(readableRouteAnchor(stop.transfer, plan))}</td></tr>`;
      if (stop.anchor) return `<tr role="row"><th scope="row">Day ${stop.day} · Rest day</th>
      <td>No driving</td><td>No visits</td>
      <td>${escapeHtml(readableRouteAnchor(stop.anchor.properties.node_id, plan))}</td></tr>`;
      const weather = stop.inspector_metadata?.weather_feasible;
      const risk = stop.inspector_metadata?.weather_risk;
      const status = weather === false ? "Conflict" : weather === true ? "Passed"
        : Number.isFinite(risk) ? `Saved score ${risk}` : "Not checked";
      const end = legs.findLast(f => f.properties.day === stop.day)?.properties.destination_id;
      return `<tr role="row"><th scope="row">Day ${stop.day} · ${escapeHtml(stop.name)}</th>
      <td>${Number.isFinite(stop.visit_duration_minutes) ? `${stop.visit_duration_minutes} min` : "Unspecified"}</td>
      <td>${status}</td>
      <td>${escapeHtml(readableRouteAnchor(end, plan))}</td></tr>`;
    }).join("");
    return `<article class="evidence-card"><h3>Visit times, weather and overnight stops</h3>
    <p>Day ends show the planned hotel or final destination. ${includesPin ? "New map visits have no saved weather check. " : ""}This planner does not change hotel bookings. ${escapeHtml(drivingAccessNote(legs))}</p>
    <div class="visit-schedule-scroll"><table class="comparison-table visit-checks" role="table" aria-label="Visits, weather and overnight stops">
      <thead role="rowgroup"><tr role="row"><th scope="col">Visit</th><th scope="col">Time</th><th scope="col">Weather</th><th scope="col">Day ends at</th></tr></thead>
      <tbody role="rowgroup">${rows}</tbody></table></div></article>`;
  }

  function renderEvidence() {
    if (["PREVIEW_RUNNING", "PREVIEW_FAILED"].includes(state.previewRuntime?.status)) {
      const running = state.previewRuntime.status === "PREVIEW_RUNNING";
      const title = running ? "Evaluating your repair" : "Preview could not be completed";
      const detail = running ? "The checks will appear here when the evaluation finishes."
        : state.previewRuntime.message || "Open Trip to review your draft and try Preview again.";
      const diagnostic = running ? null : state.previewRuntime.diagnostic;
      const stages = {
        authentication: "Sign-in", request_validation: "Checking the request", browser_build: "Checking the site version",
        workspace_storage: "Saving the workspace", workspace_check: "Checking the draft", queue: "Waiting for the repair engine",
        compute: "Running the repair", official_sources: "Checking official sources", routing: "Checking roads",
        optimizer: "Finding a feasible itinerary", geography: "Verifying the route", evaluation: "Checking itinerary limits",
        publish: "Saving the preview", browser_response: "Checking the preview response", network: "Receiving the preview",
      };
      const details = diagnostic ? `<p>Step · ${escapeHtml(stages[diagnostic.stage] || "Preview")}</p>
      <details><summary>Technical details</summary><dl class="repair-impact">
      <dt>Error code</dt><dd><code>${escapeHtml(diagnostic.code)}</code></dd>
      ${diagnostic.id ? `<dt>Preview reference</dt><dd><code class="preview-reference">${escapeHtml(diagnostic.id)}</code></dd>` : ""}
      </dl></details>` : "";
      $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Trip preview</span><h2>${title}</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      <article class="evidence-card" role="status"><p>${escapeHtml(detail)}</p>${details}</article></div>`;
      $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
      return;
    }
    const proposal = state.session.proposal;
    const ineligible = proposal?.state === "ineligible";
    const exactPreview = ineligible ? ineligiblePreviewEvidence() : null;
    const datedSchedule = !state.workspaceSyncPending && (!ineligible || exactPreview)
      && proposal?.runtime_execution?.official_visit_schedule ? officialVisitScheduleHtml(proposal) : "";
    if (datedSchedule) {
      const repairDetails = datedRepairDetailsHtml(proposal, acceptedPlan(state.workspace.geography), true);
      $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Evaluated preview</span><h2>Repair details and visit times</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      ${exactPreview ? ineligiblePreviewResultHtml(proposal, exactPreview) : ""}
      ${tripStory(exactPreview ? proposal.geography_plan : activeProposalPlan(), readableRouteAnchor, state.session.selected_day, "Preview", exactPreview?.certificate || proposalCertificate(proposal))}
      ${repairDetails}${datedSchedule}
      <details class="check-details"><summary>Route calculations and sources</summary>
      ${evaluatedEditEvidenceHtml(proposal)}</details></div>`;
      connectStory($("#workspace-content"));
      $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
      return;
    }
    if (ineligible) {
      $("#workspace-content").innerHTML = `<div class="route-view"${exactPreview
        ? ` data-evidence-scope="preview" data-evidence-plan-id="${escapeHtml(proposal.child_plan_id)}" data-plan-content-hash="${escapeHtml(proposal.child_plan_content_hash)}" data-evaluation-id="${escapeHtml(proposal.certificate_id)}"` : ""}>
      <header class="route-heading"><div><span class="eyebrow">Trip preview</span><h2>${exactPreview && proposal.edit_review ? "Changes and remaining alert" : exactPreview ? "Ineligible preview evidence" : "Evidence unavailable"}</h2></div><button class="secondary" id="evidence-back">Back to trip</button></header>
      ${exactPreview ? ineligiblePreviewResultHtml(proposal, exactPreview)
          + tripStory(proposal.geography_plan, readableRouteAnchor, state.session.selected_day, "Preview", exactPreview.certificate)
          + '<details class="check-details"><summary>Visit times and technical checks</summary>'
          + (proposal.edit_review ? visitChecksHtml(proposal.geography_plan) : "") + evaluatedEditEvidenceHtml(proposal) + "</details>"
          : '<article class="evidence-card"><p>The evidence could not be matched to the current draft and accepted itinerary.</p></article>'}</div>`;
      connectStory($("#workspace-content"));
      $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
      return;
    }
    const context = evidencePresentationContext();
    const resolution = resolveCompareSelection(context?.workspace || state.workspace, context?.session || state.session);
    const proposalMatches = context?.scope === "preview";
    const selectedAlternative = resolution.state === "selected" && resolution.evidenceExact
      ? resolution.option
      : null;
    if (!selectedAlternative) {
      const current = !context && !state.session.selected_alternative_id && state.workspace.accepted_plan_pointer
        ? originalTripAssessment() : null;
      if (current) {
        const { plan, assessment } = current;
        const weather = assessment.weather;
        const result = assessment.certificate.evaluation_status;
        const stops = (plan.stops?.features || []).map(({properties: p}) => {
          const data = p.inspector_metadata;
          const score = Number.isFinite(data?.weather_risk) ? String(data.weather_risk) : "Unknown";
          const check = data?.weather_feasible === false ? "Conflict" : data?.weather_feasible === true ? "Passed" : "Unknown";
          return `<tr><th scope="row">Day ${p.day} · ${escapeHtml(p.name)}</th><td>${score}</td><td>${check}</td></tr>`;
        }).join("");
        const conflicts = (plan.stops?.features || []).map(f => f.properties).filter(p => p.inspector_metadata?.weather_feasible === false);
        $("#workspace-content").innerHTML = `<div class="route-view" data-evidence-scope="original" data-evidence-plan-id="${escapeHtml(plan.plan_id)}" data-plan-content-hash="${escapeHtml(plan.content_hash)}" data-evaluation-id="${escapeHtml(assessment.certificate.certificate_id)}">
          <header class="route-heading"><div><span class="eyebrow">Current trip</span><h2>Weather and route checks</h2>
          <p>Simulated weather · Check the forecast before you leave.</p></div>
          <button type="button" class="secondary" id="evidence-back">Back to trip</button></header>
          <div class="review-advice route-alert">
            <div>${conflicts.length ? conflicts.map(p => `<strong>Day ${p.day} · Weather may affect ${escapeHtml(p.name)}</strong>`).join("")
              : "<strong>Review the visits on your route</strong>"}
            </div>
            <button type="button" id="evidence-options" class="primary">Compare alternatives</button>
          </div>
          ${tripStory(plan, readableRouteAnchor, state.session.selected_day, "Current trip", assessment.certificate)}
          <details class="check-details"><summary>Visit times and technical checks</summary>
            <article class="evidence-card"><h3>Independent evaluation · ${escapeHtml(result)}</h3>
              <p>${escapeHtml(state.workspace.issue?.summary || "")}</p>
              <p>${durationLabel(planRouteMinutes(plan))} driving · ${weather.known_stop_count}/${weather.stop_count} stops with weather data · Mean exposure ${weather.mean == null ? "unavailable" : weather.mean.toFixed(4)}</p>
              <p>Saved scenario data. Values are exposure scores, not probabilities or current forecasts.</p>
            </article>
            ${visitChecksHtml(plan)}
            <table class="comparison-table weather-stops"><thead><tr><th>Visit</th><th>Exposure</th><th>Weather check</th></tr></thead><tbody>${stops}</tbody></table>
          </details>
        </div>`;
        connectStory($("#workspace-content"));
      $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
        $("#evidence-options").addEventListener("click", () => navigate("/app/compare"));
        return;
      }
      const code = state.session.selected_alternative_id
        ? resolution.code
        : "evidence_option_not_selected";
      $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Structured evidence</span><h2>Evidence unavailable</h2><p>Evidence is shown only for the exact option selected in Compare. No first-option fallback was used.</p></div><button class="secondary" id="evidence-back">Back to Compare</button></header>
      <article class="evidence-card"><h3>Choose a route to review</h3><p>Open Compare, select a route and review its trip checks.</p><details><summary>Technical details</summary><code>${escapeHtml(code)}</code></details></article>
    </div>`;
      $("#evidence-back").addEventListener("click", () => navigate("/app/compare"));
      return;
    }
    const selectedEvidence = resolution.evidence;
    const selectedPlan = resolution.plan;
    const lineage = selectedEvidence ? {
      parent_plan_id: selectedEvidence.parent_plan_id,
      child_plan_id: selectedEvidence.plan_id,
      child_content_hash: selectedEvidence.plan_content_hash,
      diff_id: selectedEvidence.diff_id,
      certificate_id: selectedEvidence.certificate_id,
    } : {};
    const methods = selectedEvidence?.methods || {};
    const certificate = selectedEvidence?.certificate;
    const rawAssessment = proposalMatches ? state.session.proposal?.repair?.plan_assessment
      : state.workspace.plan_assessments?.[selectedPlan.plan_id];
    const assessment = rawAssessment && certificate && selectedEvidence.diff
      ? boundPlanAssessment(rawAssessment, selectedPlan, certificate, selectedEvidence.diff,
        proposalMatches ? state.session.proposal : null) : null;
    const assessmentMetrics = assessment ? (() => {
      const weather = assessment.weather, retained = assessment.preservation, cost = assessment.edit_cost;
      const exposure = value => Number(value.toFixed(4)).toString();
      const edits = selectedEvidence.diff;
      const durationRows = (edits.duration_changes || []).map(row => {
        const before = row.from_minutes ?? row.accounting_from_minutes;
        const previous = before == null ? "Unrecorded" : `${formatMetric(before)} min`;
        return `<dt>${escapeHtml(stopNameForId(row.stop_id, selectedPlan))} · visit</dt>
        <dd>${escapeHtml(previous)} → ${escapeHtml(formatMetric(row.to_minutes))} min</dd>`;
      }).join("");
      const change = weather.comparable
        ? `${weather.mean_change > 0 ? "+" : ""}${exposure(weather.mean_change)} vs parent mean ${exposure(weather.reference_mean)}`
        : "Unavailable; coverage or reference evidence is not comparable";
      return `<dl><dt>Weather exposure</dt><dd>${weather.mean === null ? "Unavailable" : escapeHtml(exposure(weather.mean))} · ${weather.known_stop_count}/${weather.stop_count} stops · ${weather.state}</dd>
      <dt>Exposure mean change</dt><dd>${escapeHtml(change)}</dd>
      <dt>Stop preservation</dt><dd>${retained.preserved_stop_count}/${retained.reference_stop_count} parent stops${retained.rate === null ? "" : ` · ${Math.round(retained.rate * 100)}%`}</dd>
      <dt>Unchanged days</dt><dd>${retained.unchanged_day_count}/${retained.reference_day_count} parent days</dd>
      ${durationRows}
      <dt>Hotel changes</dt><dd>${edits.lodging_changes?.length ?? "Unavailable"}</dd>
      <dt>Weighted edit cost</dt><dd>${escapeHtml(formatMetric(cost.weighted))} points · ${cost.change_count} recorded changes</dd></dl>
      <p>Exposure is the arithmetic mean of per-stop saved scores; it is not duration-weighted. This saved model index is not a probability or current forecast. Incomplete weather coverage has no mean; missing data is not zero. Stop retention allows attribute edits. Cost points are not money.</p>
      <details><summary>Assessment source and change costs</summary><p>Saved plan context; ${assessment.parent_plan_id === assessment.plan_id ? "this plan is its own baseline" : "comparison uses its saved parent at evaluation, including after acceptance"}.</p>
      ${cost.components.length ? `<ul>${cost.components.map(row => `<li>${escapeHtml(row.kind.replaceAll("_", " "))}: ${row.count} changes · ${escapeHtml(formatMetric(row.cost))} points</li>`).join("")}</ul>` : "<p>No recorded changes.</p>"}</details>`;
    })() : "";
    const certVisible = Boolean(certificate);
    const checks = certVisible ? {
      artifact_grounding: certificate.artifact_grounding_status,
      modeled_feasibility: certificate.hard_feasibility_status,
      independent_evaluation: certificate.evaluation_status,
      route_publication_ready: certificate.route_validation?.publication_ready === true ? "Passed" : "Unavailable",
    } : {};
    const routeDescription = selectedPlan ? routeSummaryForPlan(selectedPlan) : "Unavailable";
    const sourceHashCount = Object.keys(selectedEvidence?.source_hashes || {}).length;
    $("#workspace-content").innerHTML = `<div class="route-view" data-evidence-scope="${context?.scope || "selected_option"}" data-evidence-plan-id="${escapeHtml(selectedPlan.plan_id)}" data-plan-content-hash="${escapeHtml(selectedPlan.content_hash)}" data-evaluation-id="${escapeHtml(certificate?.certificate_id || "")}">
    <header class="route-heading"><div><span class="eyebrow">${proposalMatches ? "Preview" : context?.scope === "accepted" ? "Saved trip" : "Trip option"}</span><h2>Your route, day by day</h2>
    <p>${proposalMatches ? "Review each day before you save." : context?.scope === "accepted" ? "This is the route you saved." : "You’re looking at an alternative. Your saved trip stays in place."} Weather reflects the saved check.</p></div>
    <button class="secondary" id="evidence-back">Back to trip</button></header>
    ${tripStory(selectedPlan, readableRouteAnchor, state.session.selected_day, proposalMatches ? "Preview" : context?.scope === "accepted" ? "Saved trip" : "Option", certificate)}
    ${!proposalMatches && context?.scope !== "accepted" ? '<button class="download-link" id="evidence-download" type="button">Download selected-plan evidence</button>' : ""}
    <details class="check-details"><summary>Visit times, source data and technical checks</summary>
    <h3>Evidence and lineage</h3>
    ${visitChecksHtml(selectedPlan)}
    <div class="evidence-grid">
      <article class="evidence-card"><h3>1 · Eligibility and certificate</h3>
        <p><strong>${escapeHtml(selectedAlternative?.method_label || "Registered repair")}</strong></p>
        <span class="status-pill ${certificate?.evaluation_status === "PASSED" ? "success" : "warning"}">${certVisible ? escapeHtml(certificate.evaluation_status) : "Certificate unavailable"}</span>
        <p>${certVisible ? `This plan is ${escapeHtml(certificate.comparison_eligibility)} with ${escapeHtml(certificate.route_validation?.road_validated_leg_count ?? "Unavailable")}/${escapeHtml(certificate.route_validation?.required_leg_count ?? "Unavailable")} road-validated legs.` : "No exact certificate is available for this selected plan and content hash."}</p>
      </article>
      <article class="evidence-card"><h3>2 · Policy and modeled-feasibility checks</h3><dl>${objectDl(checks)}</dl></article>
      <article class="evidence-card"><h3>3 · Route and source evidence</h3>
        <p>${escapeHtml(routeDescription)}</p>
        <p>${sourceHashCount || "No"} selected-plan source hashes are available.</p>
        ${proposalMatches ? '<p class="truth-note">This is evaluated preview evidence, not an accepted change. Explicit acceptance persists the child and its lineage.</p>' : context?.scope === "accepted" ? '<p class="truth-note">This is the persisted accepted itinerary, with its exact inspected certificate and parent-child diff. It is not a new preview.</p>' : ""}
      </article>
      <article class="evidence-card"><h3>4 · Requested and executed methods</h3>
        <details open><summary>Requested methods</summary><p>${escapeHtml((methods.requested || []).join(", ") || "Unavailable")}</p></details>
        <details><summary>Executed methods</summary><p>${escapeHtml((methods.executed || []).join(", ") || "Unavailable")}</p></details>
      </article>
      <article class="evidence-card"><h3>5 · Technical lineage</h3><dl>${objectDl(lineage)}</dl></article>
      <article class="evidence-card"><h3>6 · Exact selected-plan metrics</h3>${assessmentMetrics || `<p>${rawAssessment ? "Assessment identity or accounting does not match this selected plan." : "No assessment is supplied; existing certificate metrics follow."}</p>`}
        ${assessment ? `<details><summary>Evaluator certificate metrics</summary><dl>${objectDl(certificate?.metrics || {})}</dl></details>` : `<dl>${objectDl(certificate?.metrics || {})}</dl>`}<p>Values belong to this exact selected plan; comparisons retain the saved parent reference.</p></article>
    </div></details>
    </div>`;
    connectStory($("#workspace-content"));
    $("#evidence-back").addEventListener("click", () => navigate("/app/itinerary"));
    const runId = state.session.run_id;
    $("#evidence-download")?.addEventListener("click", event => downloadEvidenceBundle(runId, selectedAlternative.plan_id, event.currentTarget));
  }

  function renderRepairHistory() {
    const proposal = state.session.proposal;
    const hasDraft = state.session.draft.length > 0;
    const saved = state.workspace?.accepted_plan_pointer;
    const current = saved && !state.workspaceSyncPending && !state.workspaceConflict
      && saved.accepted_plan_id === state.session.accepted_plan_id
      ? state.workspace.geography?.plans?.find(p => p.plan_id === saved.accepted_plan_id
        && p.content_hash === saved.accepted_plan_content_hash) : null;
    const option = current && !proposal && !hasDraft && state.tripPreviewPlanId
      && state.session.selected_alternative_id === state.tripPreviewPlanId
      ? registeredWeatherChoice(current)?.alternative : null;
    const preview = option || (current && proposal?.parent_plan_id === current.plan_id
      && proposal.parent_plan_content_hash === current.content_hash ? activeProposalPlan() : null);
    const canUndo = !option && !proposal && !hasDraft && acceptedChangeCanBeUndone();
    const action = proposal || option ? "Review on map" : hasDraft ? "See changes on trip"
      : canUndo ? "Undo last accepted change" : "Open Copilot";
    const storyPlan = preview || current;
    const certificate = preview && proposal ? proposalCertificate(proposal)
      : state.workspace?.alternative_evidence?.[storyPlan?.plan_id]?.certificate;
    const comparison = preview ? tripChanges(current, preview, readableRouteAnchor, false, certificate)
      : !proposal && !hasDraft && current ? savedTripChanges(current, state.workspace, readableRouteAnchor) : "";
    const fixes = currentUnsafeStopFixes();
    const heading = preview ? "What would change" : proposal ? "Check your changes" : hasDraft ? "Changes to preview"
      : canUndo ? "Your saved changes" : "Make a change";
    const nextStep = option ? "Your trip is unchanged. Choose Preview replacement on the map to check this option before saving."
      : preview ? "Review the route on the map. Your current trip stays in place until you confirm."
      : proposal ? "Open the map to review what needs attention."
      : hasDraft ? "Preview the changes together to check the roads, schedule and weather."
      : canUndo ? "Your changes are saved. We’ll ask before restoring the previous trip."
      : "Choose a stop on the map or ask Copilot to adjust a visit.";
    $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><span class="eyebrow">Your changes</span><h2>${heading}</h2></div>
      <button class="secondary" id="repairs-back">Back to trip</button></header>
      <div class="review-advice changes-advice">
        <div><strong>${option ? "Viewing an option" : preview ? "Ready to review" : hasDraft ? "Not yet saved" : canUndo ? "Saved to your trip" : "No pending edits"}</strong>
          <p>${nextStep}</p></div>
        <div class="action-stack">
          ${fixes.length ? `<button type="button" class="primary" data-unsafe-stop-fix>${escapeHtml(unsafeStopFixLabel(fixes))}</button>` : ""}
          <button type="button" class="secondary" id="repairs-action">${action}</button>
        </div>
      </div>
      ${comparison}
      ${canUndo && current && !comparison ? "<p>We couldn’t verify the earlier route for a day-by-day comparison.</p>" : ""}
      ${hasDraft && !comparison ? `<article class="evidence-card"><h3>What you asked for</h3><ol class="draft-list">${state.session.draft.map(op => `<li>${op.type === "replan_trip" ? "Plan a new route" : `<strong>${escapeHtml(operationDisplayName(op.type))}</strong> · ${escapeHtml(draftTargetLabel(op))}`}</li>`).join("")}</ol></article>` : ""}
      ${tripStory(storyPlan, readableRouteAnchor, state.session.selected_day, option ? "Option" : preview ? "Preview" : canUndo ? "Saved trip" : "Current trip", certificate)}
      <details class="check-details"><summary>Saved trip reference</summary>
        ${proposal?.message ? `<p>${escapeHtml(proposal.message)}</p>` : ""}
        <p>Revision ${state.session.revision} · <code>${escapeHtml(state.session.accepted_plan_id)}</code></p>
      </details>
    </div>`;
    connectStory($("#workspace-content"));
    $("#repairs-action").addEventListener("click", () => {
      if (option || proposal || state.session.draft.length) navigate("/app/itinerary");
      else if (canUndo) void undoLastAcceptedChange();
      else $("#open-copilot").click();
    });
    $("#repairs-back").addEventListener("click", () => navigate("/app/itinerary"));
  }

  return { ineligiblePreviewEvidence, renderEvidence, renderRepairHistory };
}
