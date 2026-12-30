import { acceptedChangeCanBeUndone, previewCanBeAccepted, previewClaimText } from "./acceptance.js?v=1b203e5c532b477f";
import { state } from "./client-state.js?v=1b203e5c532b477f";
import { $, escapeHtml, formatMetric } from "./dom.js?v=1b203e5c532b477f";
import { mapPreviewSummaryHtml } from "./map-inspector.js?v=1b203e5c532b477f";
import {
  acceptedPlan, activeRenderPlan, currentUnsafeStopFixes, humanLabel, planPresentationEvidence,
  unsafeStopFixLabel,
} from "./plan-view.js?v=1b203e5c532b477f";
import { localEditMatchesTrip } from "./preview-validation.js?v=1b203e5c532b477f";
import { datedRepairDetailsHtml, evaluatedEditEvidenceHtml } from "./trip-evidence.js?v=1b203e5c532b477f";

export function createChangesPanel({
  navigate, selectContext, submitAcceptance, undoLastAcceptedChange, bindMapVisitEditor,
  mapVisitEditorHtml, bindDayActions, dayActionsHtml, previewWeatherChoice, registeredWeatherChoice,
  weatherChoiceHtml,
}) {
  function renderRepair() {
    const issue = state.workspace.issue;
    const proposal = state.workspaceSyncPending ? null : state.session.proposal;
    const evaluated = proposal?.schema_version === "draft-preview-v1" && ["eligible", "ineligible"].includes(proposal.state);
    const eligible = evaluated && proposal.state === "eligible";
    const localEdit = evaluated && proposal.edit_review && localEditMatchesTrip(proposal);
    const reviewable = eligible || localEdit;
    const registered = proposal?.state === "eligible" && proposal?.provenance === "registered_fixture_artifacts";
    const unevaluated = proposal?.schema_version === "draft-preview-v1" && !evaluated && !registered;
    const acceptedBaseline = acceptedPlan(state.workspace.geography);
    const remaining = !proposal && state.workspace.remaining_weather_fixes ? currentUnsafeStopFixes() : [];
    const choice = !remaining.length && !proposal && !state.session.draft?.length && acceptedBaseline && state.workspace.draft_capabilities && registeredWeatherChoice(acceptedBaseline);
    if (choice) {
      const stop = choice.difference.removed[0];
      $("#jump-weather").innerHTML = `<span>Day ${escapeHtml(stop.day)} · Weather alert<strong>${escapeHtml(stop.name)}</strong></span><span>See option ↓</span>`;
      const weather = weatherChoiceHtml(choice, Boolean(state.tripPreviewPlanId));
      const day = state.session.selected_day;
      const showDay = day && day !== stop.day && !state.tripPreviewPlanId;
      if (showDay) {
        $("#repair-panel").innerHTML = dayActionsHtml(acceptedBaseline, day,
          `<details id="day-weather"><summary>Day ${stop.day} · Weather alert</summary>
          ${weather.replace('id="repair-heading"', 'id="weather-heading"')}
        </details>`);
        bindDayActions();
      } else {
        $("#repair-panel").innerHTML = weather;
      }
      $("#preview-weather").addEventListener("click", event => previewWeatherChoice(event.currentTarget, choice));
      $("#compare-repair").addEventListener("click", () => navigate("/app/compare"));
      $("#review-evidence").addEventListener("click", async () => {
        const navigation = state.navigationRevision;
        const id = choice.alternative.plan_id;
        if (state.session.selected_alternative_id !== id && !await selectContext({ selected_alternative_id: id })) return;
        if (navigation === state.navigationRevision && state.session.selected_alternative_id === id) navigate("/app/evidence");
      });
      $("#keep-original").addEventListener("click", () => submitAcceptance("keep_original"));
      $("#return-to-accepted")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await selectContext({ selected_alternative_id: null });
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      });
      return;
    }
    const hasAcceptedRepair = state.workspace.accepted_plan_pointer?.decision_id
      && acceptedBaseline?.plan_id !== state.workspace.accepted_plan_pointer.original_plan_id
      && acceptedBaseline?.content_hash === state.workspace.accepted_plan_pointer.accepted_plan_content_hash
      && planPresentationEvidence(acceptedBaseline).certificateId;
    const acceptedChild = !proposal && hasAcceptedRepair && activeRenderPlan()?.plan_id === acceptedBaseline.plan_id;
    const continuePlanning = acceptedChild && !state.session.draft.length && state.session.selected_day
      && !state.workspaceSyncPending && state.workspace.draft_capabilities && state.route === "/app/itinerary";
    // The issue is resolved once none of its target stops is in the accepted trip.
    const acceptedStopNames = new Set((acceptedBaseline?.stops?.features || []).map((feature) => feature.properties?.name));
    const issueResolved = Boolean(hasAcceptedRepair) && Array.isArray(issue?.targets) && issue.targets.length > 0
      && issue.targets.every((name) => typeof name === "string" && !acceptedStopNames.has(name));
    const displayed = activeRenderPlan();
    const hasRenderedRepair = hasAcceptedRepair || (reviewable && displayed?.plan_id === proposal.child_plan_id
      && displayed?.content_hash === proposal.child_plan_content_hash);
    const canAccept = reviewable && previewCanBeAccepted();
    const parameters = proposal?.runtime_execution?.planning_bundle?.parameters;
    const showMapPlan = eligible && (parameters?.map_visits || parameters?.end_city);
    const datedDetails = evaluated && proposal.runtime_execution?.official_visit_schedule
      ? datedRepairDetailsHtml(proposal, acceptedBaseline) : "";
    const repair = evaluated || registered ? proposal.repair : state.workspace.repair;
    const repairPlan = proposal?.geography_plan || state.workspace.geography?.plans?.find(plan =>
      plan.plan_id === proposal?.child_plan_id && plan.content_hash === proposal?.child_plan_content_hash);
    const repairFacts = (evaluated || registered) && repairPlan?.plan_id === proposal?.child_plan_id
      && repairPlan?.content_hash === proposal?.child_plan_content_hash ? planPresentationEvidence(repairPlan) : null;
    const assessment = repairFacts?.assessment;
    const checking = state.previewRuntime?.status === "PREVIEW_RUNNING";
    const statusLabel = checking ? "Checking the route…" : localEdit ? "Weather alert remains" : eligible ? "Route checked" : evaluated ? "Needs changes" : unevaluated ? "Check incomplete" : acceptedChild ? "Saved trip" : registered ? "Sample route · preview needed" : "Preview needed";
    const repairTitle = checking ? "Checking your change" : reviewable ? "What changes" : evaluated ? "What needs to change" : unevaluated ? "We couldn’t check this route" : acceptedChild ? "Your saved route" : registered ? "Suggested change" : "Proposed change";
    const repairBody = checking
      ? '<p role="status">Checking roads and visit times. Your saved trip stays in place.</p>'
      : unevaluated
      ? `<ul>${(proposal.blocking_findings || []).map((finding) => `<li>${escapeHtml(humanLabel(finding.code))}: ${escapeHtml(finding.origin_id || "")} ${finding.destination_id ? `→ ${escapeHtml(finding.destination_id)}` : ""}. ${escapeHtml(finding.corrective_action)}</li>`).join("")}</ul><p>Your edits are still here. Your saved route is unchanged.</p>`
      : acceptedChild ? `<p>These checks reflect conditions when you saved the route.</p>`
      : !evaluated && !registered
      ? `<p>${state.session.draft?.length ? "Preview the route to see how this affects your day." : "Compare available options or ask Copilot to suggest a change."}</p>`
      : repair ? `
      <p>${escapeHtml(repair.result)}</p>
      <ul class="change-list">
        <li>${repair.changed.affected_day_count} day${repair.changed.affected_day_count === 1 ? "" : "s"} changed</li>
        ${repair.permissions.booked_change_count || repair.permissions.locked_change_count
            ? `<li>${repair.permissions.booked_change_count} booked and ${repair.permissions.locked_change_count} locked stop${repair.permissions.booked_change_count + repair.permissions.locked_change_count === 1 ? "" : "s"} changed</li>`
            : "<li>No booked or locked stop changed</li>"}
        ${assessment?.weather?.comparable ? `<li>${assessment.weather.mean_change < 0 ? "Less exposure to bad weather" : assessment.weather.mean_change > 0 ? "More exposure to bad weather" : "Same weather exposure"} in this scenario</li>` : ""}
      </ul>
      <details class="decision-detail"><summary>Weather calculation</summary>
        <p>${assessment ? `Saved weather mean change: ${assessment.weather.comparable
            ? `${assessment.weather.mean_change > 0 ? "+" : ""}${Number(assessment.weather.mean_change.toFixed(4))}`
            : "Unavailable; saved coverage or reference context is not comparable"}`
            : repairFacts && !repairFacts.certificateId ? "Weather risk change: Unavailable"
            : `Weather risk change: ${formatMetric(repair.tradeoffs.weather_risk_delta)}`}</p>
      </details>` : `<p>This route can’t be saved yet. ${escapeHtml(humanLabel(proposal?.reason || "Unavailable"))}</p>`;
    // The workspace issue belongs to the sample trip, even after a traveler starts their own route.
    const ownTrip = parameters?.end_city || state.session.draft?.[0]?.parameters?.end_city
      || state.workspace.draft_capabilities?.operations?.replan_trip?.accepted_profile?.end_city;
    const issueCard = ownTrip ? "" : `<article class="issue-card">
    <h3>${issueResolved ? "Original issue · resolved" : hasRenderedRepair ? "Original repair context" : "Issue detected"}</h3>
    ${issueResolved ? `<p>Resolved in your accepted trip: ${escapeHtml(issue.targets.join(", "))} ${issue.targets.length === 1 ? "is" : "are"} no longer on it.</p><p class="truth-note">Original issue: ${escapeHtml(issue.summary)}</p>` : `<p>${escapeHtml(issue.summary)}</p>`}
  </article>`;
    const nextAlert = remaining.length === 1 ? remaining[0] : null;
    $("#repair-panel").innerHTML = `
    ${nextAlert ? `<section class="remaining-weather">
      <span class="eyebrow">Day ${nextAlert.day} · Weather alert</span>
      <h3>${escapeHtml(nextAlert.stop_name)}</h3>
      <p>Try ${escapeHtml(nextAlert.candidate_name)} with your saved changes.</p>
      <button type="button" class="secondary" data-unsafe-stop-fix>Preview replacement</button>
    </section>` : ""}
    ${continuePlanning ? dayActionsHtml(acceptedBaseline, state.session.selected_day) +
        '<details class="decision-detail"><summary>Saved trip details and undo</summary>' :
        `<span class="eyebrow">Trip changes</span>
      <h2 id="repair-heading">${showMapPlan ? "Your trip preview" : "Review the change"}</h2>`}
    <span class="status-pill ${eligible || registered ? "success" : "warning"}">${escapeHtml(statusLabel)}</span>
    ${showMapPlan
        ? mapPreviewSummaryHtml(proposal, displayed, acceptedBaseline) : ""}
    ${state.session.draft?.[0]?.parameters?.map_visits ? mapVisitEditorHtml() : ""}
    ${datedDetails || showMapPlan || reviewable || checking ? "" : issueCard}
    ${showMapPlan
        ? '<details class="repair-card"><summary>Route checks and full comparison</summary>' : '<article class="repair-card">'}
      ${datedDetails || `<h3>${escapeHtml(checking && state.planningVisit?.label || repairTitle)}</h3>
      ${proposal?.message && !reviewable ? `<p class="truth-note">${escapeHtml(proposal.message)}</p>` : ""}
      ${!reviewable && !nextAlert && currentUnsafeStopFixes().length ? `<button type="button" class="primary" data-unsafe-stop-fix>${escapeHtml(unsafeStopFixLabel(currentUnsafeStopFixes()))}</button>` : ""}
      ${reviewable ? `<p data-panel-preview-claim>${escapeHtml(previewClaimText())}</p>` : ""}
      ${repairBody}
      ${evaluatedEditEvidenceHtml(proposal)}`}
    ${showMapPlan ? "</details>" : "</article>"}
    ${showMapPlan ? "<details class=\"decision-detail\"><summary>Other options</summary>" : ""}
    <div class="action-stack">
      <button class="primary" id="accept-repair" ${canAccept ? "" : "disabled"} ${reviewable && !showMapPlan ? "" : "hidden"}>Review &amp; save…</button>
      <button id="compare-repair">Compare alternatives</button>
      <button id="review-evidence">${datedDetails ? "View repair details and visit times" : "View trip checks"}</button>
      <button id="keep-original">Keep original</button>
      ${!proposal && acceptedChangeCanBeUndone()
          ? '<button id="undo-accepted">Undo last accepted change</button>' : ""}
    </div>
    ${datedDetails ? `${issueCard}${evaluatedEditEvidenceHtml(proposal)}` : ""}
    ${issueCard && eligible && !showMapPlan && !datedDetails ? `<details class="decision-detail"><summary>Why this trip needed a change</summary>${issueCard}</details>` : ""}
    <p class="truth-note">You can undo a saved change later.</p>
    ${showMapPlan ? "</details>" : ""}
    <details class="decision-detail"><summary>How decisions are saved</summary><p>Each confirmed change creates a new entry in your trip history. You can undo it without losing the previous plan.</p></details>
    ${continuePlanning ? "</details>" : ""}`;
    if (continuePlanning) bindDayActions();
    $("#compare-repair").addEventListener("click", () => navigate("/app/compare"));
    $("#review-evidence").addEventListener("click", () => navigate("/app/evidence"));
    $("#accept-repair").addEventListener("click", () => submitAcceptance("accept_repair"));
    if (state.session.draft?.[0]?.parameters?.map_visits) bindMapVisitEditor();
    $("#keep-original").addEventListener("click", () => submitAcceptance("keep_original"));
    $("#undo-accepted")?.addEventListener("click", () => { void undoLastAcceptedChange(); });
  }

  return { renderRepair };
}
