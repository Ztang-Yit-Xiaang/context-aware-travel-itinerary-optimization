import { state } from "./client-state.js?v=e1cbd0ede0ec9cad";
import { disposeCompareWorkspace, renderCompareWorkspace } from "./compare.js?v=e1cbd0ede0ec9cad";
import { appRouteUrl } from "./deployment-client.js?v=e1cbd0ede0ec9cad";
import { $, escapeHtml } from "./dom.js?v=e1cbd0ede0ec9cad";
import {
  acceptedPlan, activeGeography, activeProposalPlan, boundPlanAssessment, planPresentationEvidence,
  planRouteMinutes, proposalCertificate, readableRouteAnchor,
} from "./plan-view.js?v=e1cbd0ede0ec9cad";
import { datedRepairDetailsHtml } from "./trip-evidence.js?v=e1cbd0ede0ec9cad";

export function createComparePanel({ navigate, selectContext }) {
  function originalTripAssessment() {
    const pointer = state.workspace.accepted_plan_pointer;
    const id = state.session.accepted_plan_id;
    if (!id || state.session.selected_alternative_id || state.session.proposal || pointer?.accepted_plan_id !== id) return null;
    const matches = state.workspace.geography?.plans?.filter(plan => plan.plan_id === id) || [];
    if (matches.length !== 1 || matches[0].role !== "original"
        || matches[0].content_hash !== pointer.accepted_plan_content_hash) return null;
    const facts = planPresentationEvidence(matches[0]);
    return facts.assessment ? { plan: matches[0], assessment: facts.assessment } : null;
  }

  function evaluatedProposalCompareContext() {
    const proposal = state.session.proposal;
    const plan = activeProposalPlan();
    if (!plan || proposal?.child_plan_id !== plan.plan_id) return null;
    const option = {
      plan_id: proposal.child_plan_id,
      plan_content_hash: proposal.child_plan_content_hash,
      role: "evaluated_preview",
      status: proposal.state,
      display_status: proposal.state === "eligible" ? "Eligible" : "Ineligible",
      ranking_eligible: proposal.ranking_eligible === true,
      method_label: "Evaluated draft repair",
      route_total_minutes: planRouteMinutes(plan),
      weighted_edit_cost: proposal.repair?.tradeoffs?.weighted_edit_cost ?? null,
      route_validated: proposal.route_validation?.publication_ready === true,
    };
    const evidence = {
      parent_plan_id: proposal.parent_plan_id,
      plan_id: proposal.child_plan_id,
      plan_content_hash: proposal.child_plan_content_hash,
      diff_id: proposal.diff_id,
      certificate_id: proposal.certificate_id,
      certificate: proposalCertificate(proposal),
      diff: proposal.runtime_execution?.plan_diff || proposal.plan_diff || null,
      source_hashes: {child: proposal.child_plan_content_hash, diff: proposal.diff_content_hash,
        certificate: proposal.certificate_content_hash},
      methods: {requested: [proposal.evidence?.requested_method || "Unavailable"],
        executed: [proposal.evidence?.executed_method || proposal.execution_mode]},
    };
    return {
      scope: "preview",
      workspace: {
        ...state.workspace,
        alternatives: [option],
        alternative_evidence: { [proposal.child_plan_id]: evidence },
        geography: activeGeography(),
      },
      session: { ...state.session, selected_alternative_id: proposal.child_plan_id },
    };
  }

  function evidencePresentationContext() {
    const preview = evaluatedProposalCompareContext();
    if (preview) return preview;
    // Explicit Compare selection wins; otherwise inspect the exact accepted snapshot.
    if (state.session.selected_alternative_id) return null;
    const pointer = state.workspace.accepted_plan_pointer;
    const id = state.session.accepted_plan_id;
    const plans = activeGeography()?.plans?.filter(plan => plan.plan_id === id) || [];
    const evidence = state.workspace.alternative_evidence?.[id];
    const certificate = evidence?.certificate;
    if (!pointer?.decision_id || pointer.accepted_plan_id !== id || plans.length !== 1
        || plans[0].content_hash !== pointer.accepted_plan_content_hash
        || evidence?.plan_id !== id || evidence.plan_content_hash !== plans[0].content_hash
        || certificate?.plan_id !== id || certificate.plan_content_hash !== plans[0].content_hash
        || certificate.certificate_id !== evidence.certificate_id
        || evidence.diff?.child_plan_id !== id || evidence.diff.diff_id !== evidence.diff_id
        || evidence.diff.parent_plan_id !== evidence.parent_plan_id) return null;
    return {
      scope: "accepted",
      workspace: { ...state.workspace, geography: activeGeography(), alternatives: [{
        plan_id: id, plan_content_hash: plans[0].content_hash, role: "accepted",
        method_label: "Accepted evaluated itinerary", status: certificate.comparison_eligibility,
        display_status: "Accepted", ranking_eligible: false,
      }] },
      session: { ...state.session, selected_alternative_id: id },
    };
  }

  function renderCompare() {
    const dated = state.workspaceSyncPending ? null : state.session.proposal;
    if (dated?.state === "ineligible" && dated.runtime_execution?.official_visit_schedule) {
      disposeCompareWorkspace();
      $("#workspace-content").innerHTML = `<div class="route-view">
      <header class="route-heading"><div><h2>Compare repairs</h2><p>This evaluated preview is blocked. Review its checks before choosing a repair.</p></div></header>
      ${datedRepairDetailsHtml(dated, acceptedPlan(state.workspace.geography))}
      <a class="repair-evidence-link" href="${escapeHtml(appRouteUrl("/app/evidence"))}">View repair details and blocked visits</a></div>`;
      return;
    }
    const context = evaluatedProposalCompareContext();
    const sourceWorkspace = context?.workspace || state.workspace;
    const assessments = {};
    for (const plan of sourceWorkspace.geography?.plans || []) {
      const proposal = context?.scope === "preview" && state.session.proposal?.child_plan_id === plan.plan_id
        ? state.session.proposal : null;
      const evidence = sourceWorkspace.alternative_evidence?.[plan.plan_id];
      const raw = proposal ? proposal.repair?.plan_assessment : sourceWorkspace.plan_assessments?.[plan.plan_id];
      const facts = planPresentationEvidence(plan);
      const assessment = facts.assessment && boundPlanAssessment(raw, plan,
        evidence?.certificate || facts.certificate, evidence?.diff, proposal);
      if (assessment) assessments[plan.plan_id] = assessment;
    }
    renderCompareWorkspace({
      container: $("#workspace-content"),
      workspace: sourceWorkspace,
      session: context?.session || state.session,
      assessments,
      readName: readableRouteAnchor,
      repairDetails: context?.scope === "preview" && state.session.proposal.runtime_execution?.official_visit_schedule
        ? datedRepairDetailsHtml(state.session.proposal, acceptedPlan(state.workspace.geography)) : "",
      mapConfig: state.mapConfig,
      onBack: () => navigate("/app/itinerary"),
      onSelectAlternative: context
        ? () => {}
        : (planId) => selectContext({ selected_alternative_id: planId }),
      onChooseAlternative: (planId) => { state.tripPreviewPlanId = planId; },
      onOpenEvidence: (planId) => {
        if (context?.session.selected_alternative_id === planId
            || state.session.selected_alternative_id === planId) navigate("/app/evidence");
      },
    });
  }

  return {
    originalTripAssessment, evaluatedProposalCompareContext, evidencePresentationContext, renderCompare,
  };
}
