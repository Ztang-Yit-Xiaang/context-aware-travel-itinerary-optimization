"""Application boundary over immutable product-dashboard artifacts."""

from __future__ import annotations

import asyncio
import json
import math
from collections.abc import Callable
from copy import deepcopy
from dataclasses import replace
from datetime import timedelta
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from threading import RLock
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from ..evaluation import PlanEvaluator, PlanEvaluatorConfig
from ..plans.diff import PlanDiffBuilder, build_attribute_diff_context
from ..product_dashboard_adapter import load_product_dashboard_source
from ..product_dashboard_view_models import build_plan_assessment, build_product_dashboard_view_model
from ..research_artifacts import stable_content_hash
from .acceptance import AcceptanceError, AcceptanceStore
from .california_places import CITY_VISITS, INDOOR_VISITS
from .conversations import ConversationError, ConversationRepository
from .copilot import (
    CopilotAdapter,
)
from .copilot_steps import StepJournal
from .draft_compiler import CANONICAL_OPERATIONS, FrozenDraftCompiler
from .draft_types import CompiledDraftPreview
from .evaluated_map_stops import MAP_COMPATIBLE_EDITS
from .evaluated_stop_edits import build_role_constraint_evidence
from .geography_v2 import build_geographic_workspace_v2
from .indoor_options import checked_day_budget
from .interaction_contracts import (
    ATOMIC_DIRECT_EDIT_OPERATIONS,
    DRAFT_ONLY_TYPED_EDIT_OPERATIONS,
    EVALUATED_TYPED_EDIT_OPERATIONS,
    DraftOperationTypeV2,
    typed_edit_capabilities,
)
from .models import (
    ProductSession,
)
from .nearby_places import NearbyPlaceCache
from .ors_runtime import ORSRuntimeRoutingService
from .product_demo import load_product_demo_package
from .proposal_evidence import (  # noqa: F401  (re-exported: callers import these from here)
    ALL_ROLE_VALUES,
    EVALUATED_STOP_ROLES,
    _accounting_evidence_without_identity,
    _attach_role_proposal_evidence,
    _attach_time_window_proposal_evidence,
    _canonical_duration_record,
    _canonical_time_window_record,
    _clock_minutes,
    _copilot_name_aliases,
    _copilot_plan_place,
    _expected_role_constraint_warning_codes,
    _expected_role_owner_strength,
    _first_plan_field,
    _plan_clock_minute,
    _plan_opening_window,
    _role_changes_match_states,
    _role_only_selected_stop_change,
    _role_states_match_plan,
    _time_window_changes_match_traces,
    _time_window_traces_match_plan,
    _valid_clock,
    _valid_clock_minute_number,
    _valid_duration_change,
    _valid_duration_cost_policy,
    _valid_duration_minutes,
    _valid_finite_number,
    _valid_nonnegative_finite,
    _valid_role_change,
    _valid_role_cost_policy,
    _valid_time_window_change,
    _valid_time_window_cost_policy,
    _valid_time_window_route_evidence,
    _valid_time_window_schedule_accounting,
    _valid_time_window_trace,
)
from .proposal_integrity import (  # noqa: F401  (re-exported: callers import these from here)
    _attach_role_proposal_integrity,
    _draft_content_hash,
    _replay_direct_certificate_with_persisted_timestamp,
    _replay_role_certificate_with_persisted_timestamp,
    _verify_role_proposal_integrity,
    local_edit_review,
)
from .registry import ProductRunRegistry
from .route_delta import apply_edit_route_evidence, configured_route_matrix
from .service_copilot import CopilotServiceMixin
from .service_places import PlacesServiceMixin
from .service_support import (  # noqa: F401  (re-exported: callers import these from here)
    CopilotServiceError,
    _ineligible_message,
    _over_time_limit_message,
    _parent_stops_by_id,
    _relineage_geography_plan,
    _route_endpoint,
    _route_projection,
    _StoredSnapPreview,
    _unsafe_stop_fixes,
    _utc_now,
    _weekly_spend_budget,
)
from .trip_brief import PLACES
from .workspace import WorkspaceError, WorkspaceStore, preview_is_selectable

if TYPE_CHECKING:
    from .config import ProductRuntimeConfig


# Marks a public-trial visitor trip; only these are ever discarded.
VISITOR_TRIP_MARKER = "-visitor-"
TRIAL_SESSION_TTL = timedelta(hours=24)
TRIAL_SESSION_RETENTION = timedelta(days=2)

_CheckedBaseline = tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]


def _demo_artifacts(root: Path, run_dir: Path):
    package = load_product_demo_package(root, run_dir)
    geography = build_geographic_workspace_v2(
        package.primary_bundle,
        additional_plans=package.additional_plans,
        route_legs_by_plan=package.route_legs_by_plan,
    )
    return package, geography, build_product_dashboard_view_model(package.primary_bundle)


@lru_cache(maxsize=1)
def _public_coast(root: Path, run_dir: Path, manifest_hash: str):
    # The template never leaves this module. In particular, never retain a
    # workspace, compiler, router, user snapshot or bound method here.
    result = _demo_artifacts(root, run_dir)
    if sha256((run_dir / "manifest.json").read_bytes()).hexdigest() != manifest_hash:
        raise ValueError("manifest_hash_mismatch")
    return result


def _workspace_demo(registry: ProductRunRegistry, run_id: str):
    root, run_dir = registry.repository_root, registry.run_dir(run_id)
    # The older package references external runs outside its inventory.
    if run_id != "california_coast_coherent_demo_v1":
        return _demo_artifacts(root, run_dir)
    from .coherent_product_demo import verified_manifest

    digest = registry.get(run_id).manifest_hash
    if sha256((run_dir / "manifest.json").read_bytes()).hexdigest() != digest:
        raise ValueError("manifest_hash_mismatch")
    verified_manifest(run_dir)
    package, geography, view = _public_coast(root, run_dir, digest)
    # Numeric coordinate pairs dominate deepcopy. Clone their two list
    # levels directly and keep the same isolation for the remaining records.
    lines = [cell["geometry"] for cell in package.primary_bundle.route_matrix["cells"] if cell.get("geometry")]
    lines.extend(
        leg["geometry"]["coordinates"] for plan in geography["plans"] for leg in plan["validated_legs"]["features"]
    )
    return deepcopy((package, geography, view), {id(line): [p.copy() for p in line] for line in lines})


class ProductService(PlacesServiceMixin, CopilotServiceMixin):
    MAX_STORED_SNAP_PREVIEWS = 128

    def __init__(
        self,
        registry: ProductRunRegistry,
        state_root: Path,
        *,
        copilot: CopilotAdapter | None = None,
        runtime_config: ProductRuntimeConfig | None = None,
        planning_router: Any = None,
    ) -> None:
        self.registry = registry
        self._planning_state_root = Path(state_root) / "trip_plans"
        self.nearby_places = NearbyPlaceCache(Path(state_root) / "nearby_places")
        self._planning_routing_url = runtime_config.routing_base_url if runtime_config else None
        self._planning_router = planning_router
        self.acceptance = AcceptanceStore(state_root)
        # Public trial: every new session gets its own trip, so one visitor's accepted change
        # never becomes another visitor's baseline. Local use keeps one trip per registered run.
        self.isolate_session_trips = bool(getattr(runtime_config, "isolate_session_trips", False))
        self.workspace = WorkspaceStore(
            state_root,
            accepted_plan_resolver=self._load_acceptance_pointer,
            accepted_selection_resolver=self._load_accepted_selection,
        )
        if self.isolate_session_trips:
            # Visitor sessions, their trips and stored decisions last a day (files kept two days), so
            # the size-bounded hosted store holds recent visitors rather than every past one.
            self.workspace.SESSION_TTL = TRIAL_SESSION_TTL
            self.workspace.SESSION_RETENTION = TRIAL_SESSION_RETENTION
        self.conversations = ConversationRepository(
            state_root, account_preferences=bool(getattr(runtime_config, "account_preferences", False))
        )
        self.copilot_unavailable_code: str | None = None
        self.copilot_mode = (
            runtime_config.copilot_adapter
            if runtime_config is not None
            else getattr(copilot, "provider_name", "deterministic")
        )
        self.copilot = copilot if copilot is not None else self._configured_copilot(runtime_config)
        self._copilot_locks: dict[str, asyncio.Lock] = {}
        # Which model requests each chat operation sent. A hosted runtime passes a journal kept
        # outside the workspace snapshot, so a rolled-back request cannot erase a sent request.
        self.copilot_steps = getattr(runtime_config, "copilot_step_journal", None) or StepJournal(
            Path(state_root) / "copilot_steps"
        )
        self._copilot_step_namespace = str(getattr(runtime_config, "copilot_step_namespace", "") or "")
        self._bundles: dict[str, Any] = {}
        self._views: dict[str, dict[str, Any]] = {}
        self._geographies: dict[str, dict[str, Any]] = {}
        self._alternative_evidence: dict[str, dict[str, dict[str, Any]]] = {}
        self._evidence_bundles: dict[str, dict[str, Any]] = {}
        self._draft_compilers: dict[str, FrozenDraftCompiler | None] = {}
        self._accepted_compilers: dict[tuple[str, str, str], FrozenDraftCompiler] = {}
        self._accepted_compiler_lock = RLock()
        self._accepted_planning_validation: tuple[tuple[str, str, str], Any] | None = None
        self._map_preview_lock = RLock()
        self._map_snap_previews: dict[str, _StoredSnapPreview] = {}

    def load(self, run_id: str) -> tuple[Any, dict[str, Any]]:
        bundle = self._load_bundle(run_id)
        return bundle, deepcopy(self._views[run_id])

    def _load_bundle(self, run_id: str) -> Any:
        """Read the registered bundle without copying the dashboard for validation."""
        if run_id not in self._bundles:
            run_dir = self.registry.run_dir(run_id)
            if "multi_plan_product_demo" in self.registry.get(run_id).capabilities:
                package, geography, view = _workspace_demo(self.registry, run_id)
                bundle = package.primary_bundle
                view["alternatives"] = [deepcopy(row) for row in package.alternatives]
                view["alternative_evidence"] = deepcopy(package.evidence)
                self._alternative_evidence[run_id] = deepcopy(package.evidence)
                self._evidence_bundles[run_id] = dict(package.evidence_bundles)
                self._draft_compilers[run_id] = FrozenDraftCompiler(
                    bundle.parent_plan,
                    self._evidence_bundles[run_id],
                    repository_root=self.registry.repository_root,
                    route_matrix=configured_route_matrix(
                        self.registry.repository_root, run_id, bundle.route_matrix, shared_geometry=True
                    ),
                    planning_state_root=self._planning_state_root,
                    planning_routing_url=self._planning_routing_url,
                    planning_router=self._planning_router,
                )
            else:
                bundle = load_product_dashboard_source(run_dir)
                geography = build_geographic_workspace_v2(bundle)
                view = build_product_dashboard_view_model(bundle)
                self._alternative_evidence[run_id] = {}
                self._evidence_bundles[run_id] = {}
                self._draft_compilers[run_id] = None
            assessments = {}
            for candidate in self._evidence_bundles[run_id].values():
                if candidate.child_plan and candidate.diff and candidate.certificate:
                    assessments[candidate.child_plan["plan_id"]] = build_plan_assessment(
                        candidate.parent_plan, candidate.child_plan, candidate.diff, candidate.certificate
                    )
            compiler = self._draft_compilers[run_id]
            if compiler is not None:
                matrix, day_config, _ = compiler._runtime_inputs()
                parent = compiler._parent_artifact
                evaluator = PlanEvaluator(
                    route_matrix=matrix,
                    planner_runs={row["run_id"]: row for row in bundle.planner_runs},
                    reference_plan=parent,
                    config=PlanEvaluatorConfig(
                        strict_routes=True,
                        max_day_minutes=day_config.max_day_minutes,
                        day_start_time=day_config.day_start_time,
                        default_visit_minutes=day_config.default_visit_minutes,
                        enforce_opening_windows=day_config.enforce_opening_windows,
                        start_anchor_by_day=dict(day_config.start_anchor_by_day),
                        end_anchor_by_day=dict(day_config.end_anchor_by_day),
                        require_lodging_assignments=bool(parent.lodging_assignments),
                        include_schedule_metrics=True,
                    ),
                )
                certificate = evaluator.evaluate_final_plan(parent).to_record()
                baseline_diff = (
                    PlanDiffBuilder(default_visit_minutes=day_config.default_visit_minutes)
                    .diff(parent, parent)
                    .to_record()
                )
                assessments[parent.plan_id] = build_plan_assessment(
                    bundle.parent_plan, bundle.parent_plan, baseline_diff, certificate
                )
            view["plan_assessments"] = assessments
            self._bundles[run_id] = bundle
            self._views[run_id] = view
            self._geographies[run_id] = geography
        record = self.registry.get(run_id)
        self.acceptance.ensure_pointer(
            trip_id=record.trip_id,
            run_id=run_id,
            original_plan=self._bundles[run_id].parent_plan,
        )
        return self._bundles[run_id]

    def _load_acceptance_pointer(self, trip_id: str) -> dict[str, Any]:
        try:
            return self.acceptance.load_pointer(trip_id)
        except AcceptanceError as exc:
            if exc.code != "acceptance_pointer_not_found":
                raise
        matches = [record for record in self.registry.all() if record.trip_id == trip_id]
        if len(matches) != 1:
            raise AcceptanceError("acceptance_pointer_context_mismatch")
        self._load_bundle(matches[0].run_id)
        return self.acceptance.load_pointer(trip_id)

    def _load_accepted_selection(self, trip_id: str) -> dict[str, Any]:
        """Resolve canonical selection when returning to a saved itinerary."""

        pointer = self._load_acceptance_pointer(trip_id)
        self._load_bundle(pointer["run_id"])
        geography = next(
            (
                plan
                for plan in self._geographies[pointer["run_id"]]["plans"]
                if plan["plan_id"] == pointer["accepted_plan_id"]
                and plan["content_hash"] == pointer["accepted_plan_content_hash"]
            ),
            None,
        )
        if geography is None and pointer.get("decision_id"):
            geography = self.acceptance.load_snapshot(pointer["decision_id"]).get("geography_plan")
        if (
            not isinstance(geography, dict)
            or geography.get("plan_id") != pointer["accepted_plan_id"]
            or geography.get("content_hash") != pointer["accepted_plan_content_hash"]
        ):
            raise WorkspaceError("accepted_selection_context_unavailable", 409)
        return {
            **pointer,
            "day_count": self._plan_day_count(pointer["accepted_plan_id"]),
            "selection_geography": geography,
        }

    def evidence_bundle(self, run_id: str, plan_id: str | None) -> Any:
        bundle = self._load_bundle(run_id)
        alternatives = self._evidence_bundles[run_id]
        if not alternatives:
            return bundle
        if not plan_id:
            raise WorkspaceError("evidence_plan_required")
        selected = alternatives.get(plan_id)
        if selected is None:
            raise WorkspaceError("evidence_plan_not_found")
        return selected

    def workspace_view(
        self, run_id: str, trip_id: str | None = None, *, read_only_geography: bool = False
    ) -> dict[str, Any]:
        _, view = self.load(run_id)
        # Internal readers only inspect features. Keep a separate envelope so
        # session-specific plans can still be attached without touching the registry.
        geography = self._geographies[run_id]
        view["geography"] = dict(geography) if read_only_geography else deepcopy(geography)
        compiler = self._draft_compilers[run_id]
        if compiler is not None and compiler._coherent_product:
            compiler = self._baseline_compiler(run_id, self._current_baseline(run_id, trip_id))
        view["draft_capabilities"] = (
            compiler.capabilities()
            if compiler
            else {
                "schema_version": "draft-capabilities-v1",
                "operations": {},
                "candidate_choices": [],
            }
        )
        if "replan_trip" in view["draft_capabilities"]["operations"]:
            # Presentation only. Keep venue labels out of edit parameters and model requests.
            view["trip_place_labels"] = {
                key: aliases[0] + (" city center" if key in CITY_VISITS else "")
                for key, aliases in PLACES.items()
                if key in INDOOR_VISITS or key in CITY_VISITS
            }
            scenario = compiler._base_bundle.run_manifest["scenario"]
            nights = {day["end_anchor_id"] for day in scenario["days"][:-1]}
            view["trip_place_labels"].update(
                {row["entity_id"]: row["name"] for row in scenario["place_sources"] if row["entity_id"] in nights}
            )
        view["map_edit_capabilities"] = {
            "schema_version": "map-edit-capabilities-v1",
            "operations": {
                operation: {
                    "enabled": True,
                    "feedback_tier": "evaluated" if compiler else "route_checked",
                    "preview_executable": compiler is not None,
                    "evaluated_repair": compiler is not None,
                }
                for operation in (
                    "add_custom_waypoint",
                    "add_route_waypoint",
                    "relocate_custom_waypoint",
                )
            },
        }
        combinations = view["draft_capabilities"].get("executable_combinations") or ()
        view["typed_edit_capabilities"] = typed_edit_capabilities(
            combinable_operation_types=tuple(combinations[0]["operations"]) if combinations else (),
        )
        if compiler:
            for name, capability in view["typed_edit_capabilities"]["operations"].items():
                if compiler._unsupported_product_operation(name):
                    capability.update(
                        {
                            "enabled": False,
                            "feedback_tier": "draft_only",
                            "preview_executable": False,
                            "evaluated_repair": False,
                            "blocking_code": "unsupported_optimizer_mapping",
                        }
                    )
        view["role_constraint_evidence"] = build_role_constraint_evidence(
            compiler.parent_plan if compiler is not None else self._bundles[run_id].parent_plan
        )
        if compiler is not None and compiler._coherent_product:
            view["attribute_diff_context"] = build_attribute_diff_context(
                compiler._parent_artifact,
                default_visit_minutes=compiler._runtime_inputs()[1].default_visit_minutes,
            )
        if self.copilot_mode == "deterministic":
            view["interaction"] = {
                "enabled": True,
                "provider": "deterministic",
                "state": "deterministic_demo",
                "message": "Demo mode processes messages in the trip service without an external language model.",
            }
        else:
            view["interaction"] = {
                "enabled": self.copilot is not None,
                "provider": "openai",
                "state": self.copilot_unavailable_code or "openai_configured",
                "message": (
                    "OpenAI Copilot sends the visible trip context, your message, and bounded recent conversation history to OpenAI."
                    if self.copilot is not None
                    else "OpenAI Copilot is unavailable in the current configuration."
                ),
            }
        return view

    def workspace_view_for_session(
        self, session: ProductSession, *, read_only_geography: bool = False, include_comparison: bool = False
    ) -> dict[str, Any]:
        view = self.workspace_view(session.run_id, session.trip_id, read_only_geography=read_only_geography)
        pointer = self.acceptance.load_pointer(session.trip_id)
        if pointer["accepted_plan_id"] != session.accepted_plan_id:
            raise WorkspaceError("acceptance_pointer_conflict", 409)
        geography = view.get("geography") or {}
        plans = list(geography.get("plans") or ())
        snapshot = None
        if pointer.get("decision_id") is not None and session.accepted_plan_id != pointer["original_plan_id"]:
            snapshot = self.acceptance.load_snapshot(pointer["decision_id"])
        if not any(plan.get("plan_id") == session.accepted_plan_id for plan in plans):
            decision_id = pointer.get("decision_id")
            if not isinstance(decision_id, str):
                raise WorkspaceError("acceptance_snapshot_not_found", 409)
            snapshot = snapshot or self.acceptance.load_snapshot(decision_id)
            # load_snapshot decodes a private copy for this read, including every road vertex.
            accepted_geography = snapshot.get("geography_plan")
            if (
                not isinstance(accepted_geography, dict)
                or accepted_geography.get("plan_id") != session.accepted_plan_id
                or accepted_geography.get("content_hash") != pointer["accepted_plan_content_hash"]
            ):
                raise WorkspaceError("acceptance_snapshot_invalid", 409)
            # Older map snapshots omit timing fields. Rehydrate the display
            # from the accepted stop records without rewriting a signed artifact.
            plan = snapshot["plan"]
            if (
                plan["plan_id"] != session.accepted_plan_id
                or plan["content_hash"] != accepted_geography["content_hash"]
            ):
                raise WorkspaceError("acceptance_snapshot_invalid", 409)
            stops = {s.get("poi_id") or s.get("stop_id"): s for s in plan["selected_stops"]}
            for feature in accepted_geography["stops"]["features"]:
                props = feature["properties"]
                stop = stops.get(props["stop_id"], {})
                for field in ("time_window_constraint", "evening_visit"):
                    if field in stop:
                        if props.setdefault(field, deepcopy(stop[field])) != stop[field]:
                            raise WorkspaceError("acceptance_snapshot_invalid", 409)
            geography["plans"] = [
                *[plan for plan in plans if plan.get("plan_id") != session.accepted_plan_id],
                accepted_geography,
            ]
        view["geography"] = geography
        if snapshot is not None:
            certificate = snapshot.get("certificate") or {}
            diff = snapshot.get("diff") or {}
            if (
                certificate.get("plan_id") != session.accepted_plan_id
                or certificate.get("plan_content_hash") != pointer["accepted_plan_content_hash"]
                or diff.get("child_plan_id") != session.accepted_plan_id
            ):
                raise WorkspaceError("acceptance_snapshot_invalid", 409)
            view.setdefault("alternative_evidence", {})[session.accepted_plan_id] = {
                "plan_id": session.accepted_plan_id,
                "plan_content_hash": pointer["accepted_plan_content_hash"],
                "parent_plan_id": diff.get("parent_plan_id"),
                "certificate_id": certificate.get("certificate_id"),
                "diff_id": diff.get("diff_id"),
                "certificate": deepcopy(certificate),
                "diff": deepcopy(diff),
            }
            reference = self.acceptance.plan_repository.load(diff["parent_plan_id"]).to_record()
            view.setdefault("plan_assessments", {})[session.accepted_plan_id] = build_plan_assessment(
                reference,
                snapshot["plan"],
                diff,
                certificate,
                day_budget=checked_day_budget(snapshot.get("planning_bundle"), snapshot["plan"], certificate),
            )
            if include_comparison:
                comparison = self._comparison_parent(pointer, reference, plans)
                if comparison:
                    view["comparison_parent"] = comparison
        view["accepted_plan_pointer"] = {
            "schema_version": pointer["schema_version"],
            "accepted_plan_id": pointer["accepted_plan_id"],
            "accepted_plan_content_hash": pointer["accepted_plan_content_hash"],
            "decision_id": pointer["decision_id"],
            "revision": pointer["revision"],
        }
        original_id = pointer["original_plan_id"]
        compiler = self._draft_compilers.get(session.run_id)
        if snapshot and snapshot.get("edit_review") and compiler and compiler._coherent_product:
            # Recompute the next swap from the saved child. A registered
            # alternative's route and times describe the original itinerary.
            view["remaining_weather_fixes"] = _unsafe_stop_fixes(
                snapshot["certificate"], snapshot["plan"], compiler._candidates, ()
            )
        if session.accepted_plan_id != original_id and (compiler is None or not compiler._coherent_product):
            blocker = "accepted_plan_requires_new_repair_baseline"
            for name in ("draft_capabilities", "map_edit_capabilities", "typed_edit_capabilities"):
                for capability in (view.get(name) or {}).get("operations", {}).values():
                    capability["enabled"] = False
                    capability["preview_executable"] = False
                    capability["evaluated_repair"] = False
                    capability["blocking_code"] = blocker
        # The registered view counts the run's original timeline; an accepted plan of another
        # length (a ten-day replan) bounds every day a request on this session may name.
        view["trip"]["day_count"] = self.accepted_day_count(session)
        if view["trip"]["selected_day"] > view["trip"]["day_count"]:
            view["trip"]["selected_day"] = 1
        return view

    def _comparison_parent(self, pointer, reference, plans):
        """Read just the prior trip's display facts. Never extend the editable map or export its geometry."""
        identity = {key: reference[key] for key in ("plan_id", "content_hash")}
        scenario = self._bundles[pointer["run_id"]].run_manifest.get("scenario") or {}
        result = dict(identity)
        if not any(all(plan.get(k) == v for k, v in identity.items()) for plan in plans):
            # A personal route drops out of geography when a new one is saved.
            # On undo the restored assessment still names its own original parent.
            try:
                history = self.acceptance.history(pointer["trip_id"])
                decision = next(
                    (
                        row
                        for row in reversed(history)
                        if row["trip_id"] == pointer["trip_id"]
                        and row["run_id"] == pointer["run_id"]
                        and row["pointer_revision_after"] < pointer["revision"]
                        and row["selected_plan_id"] == reference["plan_id"]
                        and row["selected_plan_content_hash"] == reference["content_hash"]
                        and row["snapshot_content_hash"]
                    ),
                    None,
                )
                if not decision:
                    return None
                prior = self.acceptance.load_snapshot(decision["decision_id"])
            except (AcceptanceError, OSError, ValueError):
                # Unavailable history must not prevent opening the independently checked current trip.
                return None
            route = prior.get("geography_plan") or {}
            if (
                any(prior[k] != decision[k] for k in ("trip_id", "run_id", "decision_id"))
                or prior["content_hash"] != decision["snapshot_content_hash"]
                or prior["plan"] != reference
                or any(route.get(k) != v for k, v in identity.items())
                or (route.get("gaps") or {}).get("features")
            ):
                return None
            scenario = prior.get("planning_bundle") or scenario
            result["coverage"] = route.get("coverage")
            # Keep the same day, stay and duration checks as the preview. No
            # coordinates, router provenance or unrelated inspector fields.
            for name, keys in (
                ("stops", ("day", "stop_id", "stop_order", "name", "visit_duration_minutes")),
                (
                    "validated_legs",
                    (
                        "day",
                        "leg_index",
                        "origin_id",
                        "destination_id",
                        "road_validated",
                        "fallback_used",
                        "duration_s",
                    ),
                ),
                ("route_path", ("route_anchor", "node_id", "arrival_day", "departure_day", "occurrence_index")),
                ("marine_routes", ("day",)),
                ("offshore_stops", ("day",)),
            ):
                if route.get(name) is None:
                    continue
                features = []
                for feature in route[name]["features"]:
                    props = feature["properties"]
                    fields = {k: props.get(k) for k in (*identity, *keys)}
                    if name == "stops":
                        fields["inspector_metadata"] = {
                            "weather_feasible": (props.get("inspector_metadata") or {}).get("weather_feasible")
                        }
                    features.append({"properties": fields})
                result[name] = {"features": features}
        nights = set((reference.get("lodging_assignments") or {}).values())
        result["stay_names"] = {
            p["entity_id"]: p["name"] for p in scenario.get("place_sources", ()) if p["entity_id"] in nights
        }
        return result

    def accepted_day_count(self, session: ProductSession) -> int:
        """Number of days of the session's accepted plan (``len(ordered_days)``).

        ``load(run_id)[1]["trip"]["day_count"]`` is the registered bundle's count and stays
        at the original plan's length after a plan with more or fewer days is accepted.
        """

        return self._plan_day_count(session.accepted_plan_id)

    def _plan_day_count(self, plan_id: str) -> int:
        accepted = self.acceptance.plan_repository.load(plan_id).to_record()
        days = accepted.get("ordered_days")
        if not isinstance(days, list) or not days:
            raise WorkspaceError("accepted_plan_days_unavailable", 409)
        return len(days)

    def ensure_editable_baseline(self, session: ProductSession) -> None:
        self.compiler_for_session(session)

    def _edit_review(self, run_id, parent, child, diff, certificate) -> dict[str, Any] | None:
        original = self._bundles[run_id].parent_plan
        check = self._views[run_id]["plan_assessments"].get(original["plan_id"], {}).get("certificate")
        if not check:
            return None
        return local_edit_review(original, check, parent, child, diff, certificate)

    @staticmethod
    def _replay_preview_certificate(
        compiled: CompiledDraftPreview, proposal: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Match the freshly evaluated facts to the exact certificate the traveler saw."""
        certificate = deepcopy(compiled.certificate or {})
        if (
            compiled.schedule_impact is not None
            and compiled.schedule_impact.get("schema_version") == "evaluated-role-impact-v1"
        ):
            certificate = _replay_role_certificate_with_persisted_timestamp(certificate, proposal)
        elif compiled.execution_mode == "typed_direct_edit_independent_evaluation":
            certificate = _replay_direct_certificate_with_persisted_timestamp(certificate, proposal)
        revalidation_certificate = None
        if compiled.runtime_execution is not None:
            # Disk/API JSON stores evidence references as arrays. Normalize the
            # freshly recomputed record to that same wire representation before
            # exact semantic comparison; do not discard any evaluation fields.
            certificate = json.loads(json.dumps(certificate, allow_nan=False))
            revalidation_certificate = deepcopy(certificate)
            stored = (proposal.get("runtime_execution") or {}).get("evaluation_certificate")
            if not isinstance(stored, dict):
                raise WorkspaceError("acceptance_proposal_invalid", 409)
            stored_payload = {key: value for key, value in stored.items() if key != "content_hash"}
            ignored = {"content_hash", "evaluated_at"}
            if stable_content_hash(stored_payload) != stored.get("content_hash") or {
                key: value for key, value in stored.items() if key not in ignored
            } != {key: value for key, value in certificate.items() if key not in ignored}:
                raise WorkspaceError("acceptance_proposal_invalid", 409)
            # Accept exactly the certificate the user inspected, after a fresh
            # execution independently reproduces every semantic evaluation field.
            certificate = deepcopy(stored)
        return certificate, revalidation_certificate

    def _review_local_changes(self, run_id, compiler, compiled, certificate) -> dict[str, Any] | None:
        if (
            compiled.state != "ineligible"
            or compiled.reason != "independent_evaluation_failed"
            or compiler._planning_baseline_bundle is not None
            or not compiled.operations
            or not compiled.child_plan
            or not compiled.diff
            or not certificate
            or any(
                row["type"]
                not in {
                    "set_stop_duration",
                    "set_stop_time_window",
                    "set_stop_order",
                    "set_stop_day",
                    "move_day",
                    "remove_stop",
                    "replace_nearby",
                    "add_candidate",
                    *WorkspaceStore.CONFIRMED_MAP_OPERATIONS,
                }
                for row in compiled.operations
            )
        ):
            return None
        review = self._edit_review(run_id, compiler.parent_plan, compiled.child_plan, compiled.diff, certificate)
        if review:
            affected = {alert["day"] for alert in review["alerts"]}
            for row in compiled.operations:
                if (
                    compiler.parent_plan["day_assignments"].get(row["target"]) in affected
                    or row["parameters"].get("day") in affected
                ):
                    return None
        return review

    def _current_baseline(self, run_id: str, trip_id: str | None = None) -> _CheckedBaseline:
        """Load the authoritative accepted artifact and verify its saved evidence.

        This bounded continuation uses the registered immutable route matrix.
        A different route/context bundle requires explicit onboarding, never a
        silent substitution or a reconstructed certificate.
        """
        bundle = self._load_bundle(run_id)
        trip_id = trip_id or self.registry.get(run_id).trip_id
        pointer = self.acceptance.load_pointer(trip_id)
        plan = self.acceptance.plan_repository.load(pointer["accepted_plan_id"]).to_record(include_content_hash=True)
        if plan["content_hash"] != pointer["accepted_plan_content_hash"]:
            raise WorkspaceError("accepted_baseline_plan_mismatch", 409)
        if plan["plan_id"] == pointer["original_plan_id"]:
            if plan != bundle.parent_plan:
                raise WorkspaceError("accepted_baseline_plan_mismatch", 409)
            return pointer, plan, None
        snapshot = self.acceptance.load_snapshot(pointer["decision_id"])
        decisions = [row for row in self.acceptance.history(trip_id) if row["decision_id"] == pointer["decision_id"]]
        certificate = snapshot.get("certificate") or {}
        diff = snapshot.get("diff") or {}
        certificate_payload = {key: value for key, value in certificate.items() if key != "content_hash"}
        if "edit_review" in snapshot:
            if not plan.get("parent_plan_id") or snapshot.get("planning_bundle"):
                raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
            previous = self.acceptance.plan_repository.load(plan["parent_plan_id"]).to_record(include_content_hash=True)
            review = self._edit_review(run_id, previous, plan, diff, certificate)
            if not review or snapshot["edit_review"] != review:
                raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
        elif certificate.get("comparison_eligibility") != "eligible" or certificate.get("evaluation_status") not in {
            "PASSED",
            "PASSED_WITH_WARNINGS",
        }:
            raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
        if (
            len(decisions) != 1
            or decisions[0]["snapshot_content_hash"] != snapshot["content_hash"]
            or decisions[0]["selected_plan_id"] != plan["plan_id"]
            or decisions[0]["selected_plan_content_hash"] != plan["content_hash"]
            or snapshot["trip_id"] != trip_id
            or snapshot["run_id"] != run_id
            or snapshot["plan"] != plan
            or certificate.get("content_hash") != stable_content_hash(certificate_payload)
            or certificate.get("plan_id") != plan["plan_id"]
            or certificate.get("plan_content_hash") != plan["content_hash"]
            or diff.get("child_plan_id") != plan["plan_id"]
            or diff.get("parent_plan_id") != plan.get("parent_plan_id")
        ):
            raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
        snapshot = self._rollback_snapshot_with_target_evidence(decisions[0], snapshot)
        planning = snapshot.get("planning_bundle")
        if planning is not None:
            from .trip_replanner import validate_planning_bundle

            ancestor_parent = self.acceptance.plan_repository.load(planning["parent_plan_id"]).to_record(
                include_content_hash=True
            )
            validation_key = (run_id, snapshot["content_hash"], ancestor_parent["content_hash"])
            # load_snapshot and the decision above verify the whole snapshot,
            # including planning bytes. Reuse only that exact immutable material;
            # current pointer, certificate, context and lineage checks remain fresh.
            with self._accepted_compiler_lock:
                cached = self._accepted_planning_validation
                if cached is None or cached[0] != validation_key:
                    ancestor, _, _, checked = validate_planning_bundle(
                        ancestor_parent, planning, check_age=False, restoring_accepted=True
                    )
                    if checked["comparison_eligibility"] != "eligible":
                        raise WorkspaceError("accepted_baseline_route_evidence_mismatch", 409)
                    self._accepted_planning_validation = (validation_key, ancestor)
                else:
                    ancestor = cached[1]
            if (
                plan["context_snapshot_id"] != ancestor.context_snapshot_id
                or plan["catalog_snapshot_id"] != ancestor.catalog_snapshot_id
            ):
                raise WorkspaceError("accepted_baseline_route_evidence_mismatch", 409)
            cursor = plan
            for _ in range(1000):
                if cursor["plan_id"] == ancestor.plan_id:
                    break
                if not cursor.get("parent_plan_id"):
                    raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
                cursor = self.acceptance.plan_repository.load(cursor["parent_plan_id"]).to_record(
                    include_content_hash=True
                )
            else:
                raise WorkspaceError("accepted_baseline_evidence_mismatch", 409)
            route = certificate.get("route_validation") or {}
            expected_matrix = planning["route_matrix"]
            if snapshot.get("route_evidence") is not None:
                expected_matrix = apply_edit_route_evidence(expected_matrix, snapshot["route_evidence"])
            if not route.get("publication_ready") or any(
                route.get(key) != expected_matrix.get(key)
                for key in ("matrix_id", "context_snapshot_id", "source_bundle_id", "source_content_sha256")
            ):
                raise WorkspaceError("accepted_baseline_route_evidence_mismatch", 409)
            return pointer, plan, snapshot
        route = certificate.get("route_validation") or {}
        matrices = [bundle.route_matrix or {}]
        compiler = self._draft_compilers.get(run_id)
        if compiler is not None:
            matrices.append(compiler._base_bundle.route_matrix or {})
            if snapshot.get("route_evidence") is not None:
                matrices.append(
                    apply_edit_route_evidence(compiler._base_bundle.route_matrix, snapshot["route_evidence"])
                )
        if (
            route.get("publication_ready") is not True
            or not any(
                all(
                    route.get(key) == matrix.get(key)
                    for key in (
                        "matrix_id",
                        "context_snapshot_id",
                        "source_bundle_id",
                        "source_content_sha256",
                    )
                )
                for matrix in matrices
            )
            or plan["context_snapshot_id"] != bundle.parent_plan["context_snapshot_id"]
            or plan["catalog_snapshot_id"] != bundle.parent_plan["catalog_snapshot_id"]
        ):
            raise WorkspaceError("accepted_baseline_route_evidence_mismatch", 409)
        return pointer, plan, snapshot

    def _rollback_snapshot_with_target_evidence(
        self, decision: dict[str, Any], snapshot: dict[str, Any]
    ) -> dict[str, Any]:
        """Give a rollback the road evidence of the decision it restored.

        Rollbacks recorded before 2026-12-07 copied the restored plan and its
        certificate but not the planning bundle or added road evidence that the
        certificate's matrix is built from, so the trip could no longer load.
        The target snapshot is loaded with its own hash check, and it is used
        only when it holds the same plan.
        """

        keys = ("planning_bundle", "route_evidence")
        if decision.get("decision_type") != "rollback_to_eligible_plan" or any(key in snapshot for key in keys):
            return snapshot
        target_id = decision.get("proposal_id")
        if not isinstance(target_id, str) or not target_id:
            return snapshot
        try:
            target = self.acceptance.load_snapshot(target_id)
        except (AcceptanceError, WorkspaceError, OSError, ValueError):
            return snapshot
        if target.get("plan") != snapshot.get("plan"):
            return snapshot
        return {**snapshot, **{key: target[key] for key in keys if key in target}}

    def map_stop_draft_previewable(self, session: Any) -> bool:
        """Whether this draft combines map stops with supported repairs."""

        self._load_bundle(session.run_id)
        if self._draft_compilers.get(session.run_id) is None:
            return False
        if any(row.type == "remove_stop" for row in session.draft):
            compiler = self.compiler_for_session(session)
            if compiler is None or compiler._unsupported_product_operation("remove_stop"):
                return False
        allowed = self.workspace.CONFIRMED_MAP_OPERATIONS | MAP_COMPATIBLE_EDITS
        return any(row.type in self.workspace.CONFIRMED_MAP_OPERATIONS for row in session.draft) and all(
            row.type in allowed for row in session.draft
        )

    def _baseline_compiler(self, run_id: str, baseline: _CheckedBaseline) -> FrozenDraftCompiler | None:
        pointer, parent, snapshot = baseline
        compiler = self._draft_compilers[run_id]
        if compiler is None or parent["plan_id"] == pointer["original_plan_id"]:
            return compiler
        if not compiler._coherent_product:
            raise WorkspaceError("accepted_plan_requires_new_repair_baseline", 409)
        key = (run_id, parent["plan_id"], parent["content_hash"])
        with self._accepted_compiler_lock:
            if key not in self._accepted_compilers:
                current = compiler.for_parent(
                    parent,
                    planning_bundle=(snapshot or {}).get("planning_bundle"),
                    route_evidence=(snapshot or {}).get("route_evidence"),
                )
                # Keep a few accepted baselines per run: trial visitors each have their own.
                same_run = [saved for saved in self._accepted_compilers if saved[0] == run_id]
                for saved in same_run[: max(0, len(same_run) - 7)]:
                    del self._accepted_compilers[saved]
                self._accepted_compilers[key] = current
            return self._accepted_compilers[key]

    def _session_inputs(self, session: ProductSession) -> tuple[FrozenDraftCompiler | None, _CheckedBaseline]:
        """Bind the compiler and the selectable roads to the same checked decision."""
        self._load_bundle(session.run_id)
        pointer = self.acceptance.load_pointer(session.trip_id)
        if pointer["run_id"] != session.run_id or pointer["accepted_plan_id"] != session.accepted_plan_id:
            raise WorkspaceError("acceptance_pointer_conflict", 409)
        baseline = self._current_baseline(session.run_id, session.trip_id)
        if baseline[0] != pointer:
            raise WorkspaceError("acceptance_pointer_conflict", 409)
        compiler = self._baseline_compiler(session.run_id, baseline)
        if compiler is not None and compiler.parent_plan_id != session.accepted_plan_id:
            raise WorkspaceError("acceptance_pointer_conflict", 409)
        return compiler, baseline

    def compiler_for_session(self, session: ProductSession) -> FrozenDraftCompiler | None:
        return self._session_inputs(session)[0]

    def _discard_departed_visitor_trips(self) -> None:
        # Visitor trips live only as long as their session; drop the ones whose session is gone
        # so stored decisions stay bounded by the active visitors, not by every past visitor.
        live = self.workspace.live_trip_ids()
        for stale in self.acceptance.trip_ids():
            if VISITOR_TRIP_MARKER in stale and stale not in live:
                self.acceptance.discard_trip(stale)

    def _session_has_work(self, session: ProductSession) -> bool:
        """Whether deleting this session would lose something its visitor made.

        A visitor trip is discarded with its last session, so an accepted change on it counts.
        So does a chat: its turns and any pending model request are read back through the
        session. Anything that cannot be read is treated as work and kept.
        """
        try:
            if VISITOR_TRIP_MARKER in session.trip_id and self.acceptance.load_pointer(session.trip_id)["revision"]:
                return True
            if session.conversation_id is None:
                return False
            conversation = self.conversations.get(session.conversation_id, session.session_id)
            return bool(conversation.turns) or bool(
                self.conversations.dispatch_history(session.conversation_id, session.session_id)
            )
        except (AcceptanceError, ConversationError, WorkspaceError):
            return True

    def reclaim_storage(self, *, enough: Callable[[], bool] | None = None) -> None:
        """Delete state that no live session can use again, for a store with a hard size limit.

        Caches and expired sessions go first: a whole-trip request file is a cache (an accepted
        plan keeps its own copy of the bundle, and a pending preview is kept only while a live
        session's proposal names it), and any other request is computed again if asked. Only if
        ``enough()`` still says the store is short do idle sessions go, and then only the ones
        that hold no draft, preview, accepted change or chat. A visitor who comes back inside
        the session lifetime finds their work. The shared trial can then compact committed
        visitor snapshots losslessly before refusing new writes.
        """

        def drop_unreferenced_requests(proposals: list[dict[str, Any]]) -> None:
            referenced = {
                str(((proposal.get("runtime_execution") or {}).get("planning_bundle") or {}).get("request_id") or "")
                for proposal in proposals
            }
            if self._planning_state_root.is_dir():
                for path in self._planning_state_root.glob("*.json"):
                    if "trip_request_" + path.stem not in referenced:
                        path.unlink(missing_ok=True)

        if isinstance(self._planning_router, ORSRuntimeRoutingService):
            self._planning_router.reclaim_expired_responses()
        drop_unreferenced_requests(self.workspace.reclaim_idle_sessions())
        if self.isolate_session_trips:
            self._discard_departed_visitor_trips()
        if enough is not None and enough():
            return
        # Read each idle session's trip and chat before taking the workspace lock again; the
        # locked step re-checks that the session is still idle and still has no draft.
        empty = frozenset(
            session.session_id for session in self.workspace.idle_sessions() if not self._session_has_work(session)
        )
        if empty:
            self.workspace.reclaim_idle_sessions(evict=empty, enough=enough)
            if self.isolate_session_trips:
                self._discard_departed_visitor_trips()
        if self.isolate_session_trips and enough is not None and not enough():
            for trip_id in sorted(self.workspace.live_trip_ids()):
                if VISITOR_TRIP_MARKER in trip_id and self.acceptance.compact_snapshots(trip_id, enough=enough):
                    break

    def create_session(self, run_id: str, *, read_only_geography: bool = False) -> tuple[Any, str, dict[str, Any]]:
        bundle, view = self.load(run_id)
        record = self.registry.get(run_id)
        trip_id = record.trip_id
        if self.isolate_session_trips:
            self._discard_departed_visitor_trips()
            # A visitor's own trip starts from the original plan, not from anyone's accepted change.
            trip_id = f"{record.trip_id}{VISITOR_TRIP_MARKER}{uuid4().hex[:20]}"
            self.acceptance.ensure_pointer(trip_id=trip_id, run_id=run_id, original_plan=bundle.parent_plan)
        pointer = self.acceptance.load_pointer(trip_id)
        # The registered weather alert may be on Day 5 of a now one-day trip.
        # Bind the correct selection in the first persisted session revision.
        day = int(view["trip"]["selected_day"])
        if day > self._plan_day_count(pointer["accepted_plan_id"]):
            day = 1
        session, mutation_token = self.workspace.create_session(
            run_id,
            pointer["accepted_plan_id"],
            day,
            trip_id=trip_id,
        )
        self._conversation_for(session)
        return (
            session,
            mutation_token,
            self.workspace_view_for_session(session, read_only_geography=read_only_geography, include_comparison=True),
        )

    def accept_evaluated(
        self,
        session: ProductSession,
        *,
        expected_revision: Any,
        confirmation: Any,
        idempotency_key: Any,
        mutation_token: str | None,
        read_only_geography: bool = False,
    ) -> dict[str, Any]:
        with_alert = confirmation == "save_edit_with_existing_alert"
        if not with_alert and confirmation != "accept_evaluated_repair":
            raise WorkspaceError("acceptance_confirmation_required", 422)
        if "local_acceptance" not in self.registry.get(session.run_id).capabilities:
            raise WorkspaceError("acceptance_not_enabled_for_run", 409)
        if not isinstance(idempotency_key, str):
            raise WorkspaceError("acceptance_idempotency_key_invalid", 422)
        replay = self.acceptance.find_idempotent(session.trip_id, idempotency_key)
        if replay is not None:
            if (
                replay.decision["session_id"] != session.session_id
                or replay.decision["decision_type"] != "accept_repair"
                or with_alert != ("edit_review" in self.acceptance.load_snapshot(replay.decision["decision_id"]))
            ):
                raise WorkspaceError("acceptance_idempotency_conflict", 409)
            return self._acceptance_response(replay, session, read_only_geography=read_only_geography)

        self.workspace.expect_revision(session, expected_revision)
        self.validate_session_draft(session)
        proposal = deepcopy(session.proposal or {})
        if proposal.get("schema_version") != "draft-preview-v1":
            raise WorkspaceError("acceptance_proposal_required", 409)
        if (
            self._roles_only(session)
            or (proposal.get("role_impact") or {}).get("schema_version") == "evaluated-role-impact-v1"
        ):
            _verify_role_proposal_integrity(proposal, mutation_token)
        compiler = self.compiler_for_session(session)
        if compiler is None:
            raise WorkspaceError("draft_preview_not_supported", 409)
        compiled = compiler.compile(
            session.draft,
            accepted_plan_id=session.accepted_plan_id,
            # Acceptance replays the roads the preview fetched; it never routes a new leg.
            read_only=compiler.changes_day_routes(operation.as_dict() for operation in session.draft),
        )
        child = deepcopy(compiled.child_plan or {})
        diff = deepcopy(compiled.diff or {})
        certificate, revalidation_certificate = self._replay_preview_certificate(compiled, proposal)
        diff_hash = stable_content_hash(diff) if diff else None
        if with_alert:
            review = self._review_local_changes(session.run_id, compiler, compiled, certificate)
            if (
                not review
                or review != proposal.get("edit_review")
                or proposal.get("state") != "ineligible"
                or proposal.get("decision_eligible") is not False
                or proposal.get("ranking_eligible") is not False
                or proposal.get("eligibility") != "ineligible"
                or proposal.get("reason") != compiled.reason
                or proposal.get("acceptance_eligible") is not False
                or proposal.get("evaluation_status") != "FAILED"
            ):
                raise WorkspaceError("acceptance_proposal_invalid", 409)
        elif (
            compiled.state != "eligible"
            or certificate.get("comparison_eligibility") != "eligible"
            or proposal.get("state") != "eligible"
            or proposal.get("acceptance_eligible") is not True
            or "edit_review" in proposal
        ):
            raise WorkspaceError("acceptance_proposal_invalid", 409)
        if (
            not child
            or not diff
            or not certificate
            or proposal.get("draft_content_hash") != _draft_content_hash(session.draft)
            or proposal.get("session_revision") != session.revision
            or proposal.get("parent_plan_id") != compiler.parent_plan_id
            or proposal.get("parent_plan_content_hash") != compiler.parent_plan.get("content_hash")
            or proposal.get("child_plan_id") != child.get("plan_id")
            or proposal.get("child_plan_content_hash") != child.get("content_hash")
            or proposal.get("diff_id") != diff.get("diff_id")
            or proposal.get("diff_content_hash") != diff_hash
            or proposal.get("certificate_id") != certificate.get("certificate_id")
            or proposal.get("certificate_content_hash") != certificate.get("content_hash")
        ):
            raise WorkspaceError("acceptance_proposal_invalid", 409)
        geography_plan = self._accepted_geography_plan(
            session.run_id,
            compiler,
            compiled,
            child,
            diff,
            certificate,
        )
        pointer = self.acceptance.load_pointer(session.trip_id)
        if pointer["run_id"] != session.run_id or pointer["accepted_plan_id"] != session.accepted_plan_id:
            raise WorkspaceError("acceptance_pointer_conflict", 409)
        proposal_identity = {
            key: proposal.get(key)
            for key in (
                "proposal_id",
                "draft_content_hash",
                "diff_id",
                "diff_content_hash",
                "certificate_id",
                "certificate_content_hash",
            )
        }
        result = self.acceptance.commit(
            trip_id=session.trip_id,
            run_id=session.run_id,
            session_id=session.session_id,
            session_revision_before=session.revision,
            expected_pointer_revision=pointer["revision"],
            expected_plan_id=pointer["accepted_plan_id"],
            expected_plan_content_hash=pointer["accepted_plan_content_hash"],
            decision_type="accept_repair",
            idempotency_key=idempotency_key,
            selected_plan=child,
            snapshot={
                "diff": diff,
                "certificate": certificate,
                "route_legs": [deepcopy(row) for row in compiled.route_legs],
                "geography_plan": geography_plan,
                "proposal_identity": proposal_identity,
                "acceptance_revalidation_certificate": revalidation_certificate,
                **({"edit_review": review} if with_alert else {}),
                **(
                    {"route_evidence": compiled.route_evidence or compiler._route_evidence}
                    if compiled.route_evidence or compiler._route_evidence
                    else {}
                ),
                **(
                    {
                        "planning_bundle": (compiled.runtime_execution or {}).get("planning_bundle")
                        or compiler._planning_baseline_bundle
                    }
                    if (compiled.runtime_execution or {}).get("planning_bundle") or compiler._planning_baseline_bundle
                    else {}
                ),
            },
            proposal_identity=proposal_identity,
        )
        operation = session.draft[0] if len(session.draft) == 1 else None
        self.workspace.apply_acceptance(
            session,
            expected_revision=expected_revision,
            accepted_plan_id=result.pointer["accepted_plan_id"],
        )
        self.conversations.record_choice(session, "save", operation, decision=result.decision["decision_id"])
        return self._acceptance_response(result, session, read_only_geography=read_only_geography)

    def keep_original_plan(
        self,
        session: ProductSession,
        *,
        expected_revision: Any,
        confirmation: Any,
        idempotency_key: Any,
        read_only_geography: bool = False,
    ) -> dict[str, Any]:
        if confirmation != "keep_original_plan":
            raise WorkspaceError("acceptance_confirmation_required", 422)
        if "local_acceptance" not in self.registry.get(session.run_id).capabilities:
            raise WorkspaceError("acceptance_not_enabled_for_run", 409)
        if not isinstance(idempotency_key, str):
            raise WorkspaceError("acceptance_idempotency_key_invalid", 422)
        replay = self.acceptance.find_idempotent(session.trip_id, idempotency_key)
        if replay is not None:
            if (
                replay.decision["session_id"] != session.session_id
                or replay.decision["decision_type"] != "keep_original"
            ):
                raise WorkspaceError("acceptance_idempotency_conflict", 409)
            return self._acceptance_response(replay, session, read_only_geography=read_only_geography)
        self.workspace.expect_revision(session, expected_revision)
        pointer = self.acceptance.load_pointer(session.trip_id)
        original = self.acceptance.plan_repository.load(pointer["original_plan_id"])
        result = self.acceptance.commit(
            trip_id=session.trip_id,
            run_id=session.run_id,
            session_id=session.session_id,
            session_revision_before=session.revision,
            expected_pointer_revision=pointer["revision"],
            expected_plan_id=pointer["accepted_plan_id"],
            expected_plan_content_hash=pointer["accepted_plan_content_hash"],
            decision_type="keep_original",
            idempotency_key=idempotency_key,
            selected_plan=original.to_record(include_content_hash=True),
            snapshot=None,
            proposal_identity=None,
        )
        self.workspace.apply_acceptance(
            session,
            expected_revision=expected_revision,
            accepted_plan_id=result.pointer["accepted_plan_id"],
        )
        self.conversations.record_choice(session, "rollback", history=self.acceptance.history(session.trip_id))
        return self._acceptance_response(result, session, read_only_geography=read_only_geography)

    def rollback_acceptance(
        self,
        session: ProductSession,
        *,
        target_decision_id: str,
        expected_revision: Any,
        confirmation: Any,
        idempotency_key: Any,
        read_only_geography: bool = False,
    ) -> dict[str, Any]:
        if confirmation != "rollback_to_prior_decision":
            raise WorkspaceError("acceptance_confirmation_required", 422)
        if "local_acceptance" not in self.registry.get(session.run_id).capabilities:
            raise WorkspaceError("acceptance_not_enabled_for_run", 409)
        if not isinstance(idempotency_key, str):
            raise WorkspaceError("acceptance_idempotency_key_invalid", 422)
        replay = self.acceptance.find_idempotent(session.trip_id, idempotency_key)
        if replay is not None:
            if (
                replay.decision["session_id"] != session.session_id
                or replay.decision["decision_type"] != "rollback_to_eligible_plan"
                or replay.decision["proposal_id"] != target_decision_id
            ):
                raise WorkspaceError("acceptance_idempotency_conflict", 409)
            return self._acceptance_response(replay, session, read_only_geography=read_only_geography)
        self.workspace.expect_revision(session, expected_revision)
        history = self.acceptance.history(session.trip_id)
        targets = [row for row in history if row["decision_id"] == target_decision_id]
        if len(targets) != 1:
            raise WorkspaceError("acceptance_rollback_target_not_found", 404)
        target = targets[0]
        pointer = self.acceptance.load_pointer(session.trip_id)
        if target["selected_plan_id"] == pointer["accepted_plan_id"]:
            raise WorkspaceError("acceptance_rollback_no_effect", 409)
        selected = self.acceptance.plan_repository.load(target["selected_plan_id"])
        snapshot = None
        if target["snapshot_content_hash"] is not None:
            stored = self.acceptance.load_snapshot(target_decision_id)
            if (
                stored["content_hash"] != target["snapshot_content_hash"]
                or stored["plan"]["plan_id"] != target["selected_plan_id"]
                or stored["plan"]["content_hash"] != target["selected_plan_content_hash"]
            ):
                raise WorkspaceError("acceptance_snapshot_invalid", 409)
            snapshot = {
                "diff": stored["diff"],
                "certificate": stored["certificate"],
                "route_legs": stored["route_legs"],
                "geography_plan": stored["geography_plan"],
                "proposal_identity": {"proposal_id": target_decision_id},
            }
            # The restored plan's certificate names the matrix these rebuild; without
            # them the baseline check cannot verify the plan it rolled back to.
            for key in ("planning_bundle", "route_evidence", "edit_review"):
                if key in stored:
                    snapshot[key] = stored[key]
        result = self.acceptance.commit(
            trip_id=session.trip_id,
            run_id=session.run_id,
            session_id=session.session_id,
            session_revision_before=session.revision,
            expected_pointer_revision=pointer["revision"],
            expected_plan_id=pointer["accepted_plan_id"],
            expected_plan_content_hash=pointer["accepted_plan_content_hash"],
            decision_type="rollback_to_eligible_plan",
            idempotency_key=idempotency_key,
            selected_plan=selected.to_record(include_content_hash=True),
            snapshot=snapshot,
            proposal_identity={"proposal_id": target_decision_id},
        )
        self.workspace.apply_acceptance(
            session,
            expected_revision=expected_revision,
            accepted_plan_id=result.pointer["accepted_plan_id"],
        )
        self.conversations.record_choice(session, "rollback", history=self.acceptance.history(session.trip_id))
        return self._acceptance_response(result, session, read_only_geography=read_only_geography)

    def acceptance_history(self, session: ProductSession) -> dict[str, Any]:
        return {
            "schema_version": "acceptance-history-v1",
            "pointer": self.acceptance.load_pointer(session.trip_id),
            "decisions": list(self.acceptance.history(session.trip_id)),
        }

    def _acceptance_response(
        self, result: Any, session: ProductSession, *, read_only_geography: bool
    ) -> dict[str, Any]:
        return {
            "schema_version": "acceptance-action-v1",
            "result": result.as_dict(),
            "session": session.public_dict(),
            "workspace": self.workspace_view_for_session(
                session, include_comparison=True, read_only_geography=read_only_geography
            ),
        }

    def _accepted_geography_plan(
        self,
        run_id: str,
        compiler: FrozenDraftCompiler,
        compiled: Any,
        child: dict[str, Any],
        diff: dict[str, Any],
        certificate: dict[str, Any],
    ) -> dict[str, Any]:
        plan = next(
            (
                deepcopy(row)
                for row in self._geographies[run_id].get("plans") or ()
                if row.get("plan_id") == child.get("plan_id") and row.get("content_hash") == child.get("content_hash")
            ),
            None,
        )
        if plan is None and not compiled.route_legs:
            source_child = compiled.source_bundle.child_plan or {}
            source_geography = next(
                (
                    row
                    for row in self._geographies[run_id].get("plans") or ()
                    if row.get("plan_id") == source_child.get("plan_id")
                    and row.get("content_hash") == source_child.get("content_hash")
                ),
                None,
            )
            if source_geography is not None and _route_projection(child) == _route_projection(source_child):
                plan = _relineage_geography_plan(source_geography, child)
        if plan is None and compiled.route_legs:
            runtime_bundle = replace(
                compiled.source_bundle,
                child_plan=child,
                diff=diff,
                certificate=certificate,
                planner_runs=(compiled.planner_run,) if compiled.planner_run else compiled.source_bundle.planner_runs,
            )
            geography = build_geographic_workspace_v2(
                runtime_bundle,
                route_legs_by_plan={
                    compiler.parent_plan_id: compiled.parent_route_legs,
                    str(child.get("plan_id") or ""): compiled.route_legs,
                },
            )
            plan = next(
                (
                    deepcopy(row)
                    for row in geography.get("plans") or ()
                    if row.get("plan_id") == child.get("plan_id")
                    and row.get("content_hash") == child.get("content_hash")
                ),
                None,
            )
        route_validation = certificate.get("route_validation") or {}
        coverage = (plan or {}).get("coverage") or {}
        if (
            plan is None
            or coverage.get("complete") is not True
            or coverage.get("required_leg_count") != route_validation.get("required_leg_count")
            or coverage.get("road_validated_leg_count") != route_validation.get("road_validated_leg_count")
            or coverage.get("gap_count") != route_validation.get("missing_leg_count")
        ):
            raise WorkspaceError("acceptance_geography_evidence_mismatch", 409)
        plan["role"] = "accepted"
        plan["label"] = "Accepted plan"
        for collection_name in ("stops", "route_path", "validated_legs", "gaps"):
            for feature in plan[collection_name]["features"]:
                feature["properties"]["role"] = "accepted"
        return plan

    def preview_for_selection(
        self, session: ProductSession, *, compiler: FrozenDraftCompiler | None = None
    ) -> CompiledDraftPreview | None:
        """Resolve child-only map features against the exact preview being inspected."""
        proposal = session.proposal or {}
        if (
            not preview_is_selectable(proposal)
            or not proposal.get("child_plan_id")
            or not proposal.get("child_plan_content_hash")
        ):
            return None
        if compiler is None:
            compiler = self.compiler_for_session(session)
        if compiler is None:
            return None
        # A whole-trip replan identifies its independently evaluated itinerary
        # by the child ID and hash. Local edits also need the exact parent and
        # diff, particularly when a weather alert remains on the trip.
        replan = proposal.get("execution_mode") == "trip_replan_independent_evaluation"
        if replan:
            if proposal["state"] != "eligible":
                return None
        elif (
            proposal.get("session_revision") != session.revision
            or proposal.get("parent_plan_id") != session.accepted_plan_id
            or proposal.get("draft_content_hash") != _draft_content_hash(session.draft)
            or proposal.get("parent_plan_content_hash") != compiler.parent_plan.get("content_hash")
        ):
            return None
        compiled = compiler.compile(session.draft, accepted_plan_id=session.accepted_plan_id, read_only=True)
        child = compiled.child_plan
        if (
            compiled.state != proposal["state"]
            or not child
            or child.get("plan_id") != proposal.get("child_plan_id")
            or child.get("content_hash") != proposal.get("child_plan_content_hash")
        ):
            return None
        if not replan and (
            not compiled.diff or stable_content_hash(compiled.diff) != proposal.get("diff_content_hash")
        ):
            return None
        if compiled.state == "ineligible":
            # A preview may be inspected with an unchanged alert only when
            # replay reproduces the complete local review, including its days.
            try:
                certificate, _ = self._replay_preview_certificate(compiled, proposal)
            except WorkspaceError:
                return None
            if self._review_local_changes(session.run_id, compiler, compiled, certificate) != proposal["edit_review"]:
                return None
        return compiled

    def valid_stops(self, run_id: str, trip_id: str | None = None) -> set[str]:
        return self._stop_ids(run_id, self._current_baseline(run_id, trip_id))

    def _stop_ids(self, run_id: str, baseline: _CheckedBaseline) -> set[str]:
        pointer, parent, _ = baseline
        if parent["plan_id"] != pointer["original_plan_id"]:
            return set(parent["sequence"])
        view = self._views[run_id]
        visible = {str(stop["id"]) for day in view["timeline"] for stop in day["stops"] if stop.get("id")}
        artifact_stops = {
            str(feature.get("properties", {}).get("stop_id") or "")
            for plan in self._geographies[run_id].get("plans", [])
            for feature in plan.get("stops", {}).get("features", [])
        }
        return visible | {stop_id for stop_id in artifact_stops if stop_id}

    def valid_segments(self, run_id: str) -> set[str]:
        self._load_bundle(run_id)
        return {
            str(feature.get("properties", {}).get("route_leg_id") or "")
            for plan in self._geographies[run_id].get("plans", [])
            for feature in plan.get("validated_legs", {}).get("features", [])
            if feature.get("properties", {}).get("route_leg_id")
        }

    def valid_segments_for_plan(self, run_id: str, plan_id: str, trip_id: str | None = None) -> set[str]:
        self._load_bundle(run_id)
        return self._segment_ids(run_id, plan_id, trip_id)

    def _segment_ids(
        self, run_id: str, plan_id: str, trip_id: str | None, *, baseline: _CheckedBaseline | None = None
    ) -> set[str]:
        matches = [plan for plan in self._geographies[run_id].get("plans", []) if plan.get("plan_id") == plan_id]
        if not matches:
            _, parent, snapshot = baseline or self._current_baseline(run_id, trip_id)
            geography = (snapshot or {}).get("geography_plan") or {}
            if (
                parent["plan_id"] == plan_id
                and geography.get("plan_id") == plan_id
                and geography.get("content_hash") == parent["content_hash"]
            ):
                matches = [geography]
        if len(matches) != 1:
            raise WorkspaceError("accepted_route_context_unavailable", 409)
        return {
            str(feature.get("properties", {}).get("route_leg_id") or "")
            for feature in matches[0].get("validated_legs", {}).get("features", [])
            if feature.get("properties", {}).get("route_leg_id")
        }

    def protected_stop_ids(self, run_id: str, trip_id: str | None = None) -> set[str]:
        """Return artifact-owned hard commitments that direct editing cannot weaken."""

        _, parent, _ = self._current_baseline(run_id, trip_id)
        return self._protected_stop_ids(parent)

    @staticmethod
    def _protected_stop_ids(parent: dict[str, Any]) -> set[str]:
        protected: set[str] = set()
        for row in parent.get("owned_constraints") or ():
            if not isinstance(row, dict):
                continue
            strength = str(row.get("strength") or row.get("commitment_strength") or "").lower()
            target = str(row.get("target_stop_id") or row.get("target_id") or row.get("stop_id") or "")
            if target and strength in {"must_keep", "locked", "booked"}:
                protected.add(target)
        return protected

    @staticmethod
    def _parent_day_by_stop(parent: dict[str, Any]) -> dict[str, int]:
        result: dict[str, int] = {}
        for row in parent.get("selected_stops") or ():
            if not isinstance(row, dict):
                continue
            stop_id = str(row.get("stop_id") or row.get("poi_id") or "")
            day = row.get("day")
            if stop_id and isinstance(day, int) and not isinstance(day, bool):
                result[stop_id] = day
        return result

    def parent_order_by_day(self, run_id: str, trip_id: str | None = None) -> dict[int, tuple[str, ...]]:
        """Return the accepted parent order used to validate same-day edits."""

        _, parent, _ = self._current_baseline(run_id, trip_id)
        return self._parent_order_by_day(parent)

    @staticmethod
    def _parent_order_by_day(parent: dict[str, Any]) -> dict[int, tuple[str, ...]]:
        result: dict[int, tuple[str, ...]] = {}
        for row in parent.get("ordered_days") or ():
            if not isinstance(row, dict):
                continue
            day = row.get("day")
            stop_ids = row.get("stop_ids")
            if (
                isinstance(day, int)
                and not isinstance(day, bool)
                and isinstance(stop_ids, list)
                and all(isinstance(stop_id, str) and stop_id for stop_id in stop_ids)
            ):
                result[day] = tuple(stop_ids)
        return result

    @staticmethod
    def _parent_duration_by_stop(parent: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """Return only explicit parent duration data; evaluator defaults stay implicit."""

        result: dict[str, dict[str, Any]] = {}
        for row in parent.get("selected_stops") or ():
            if not isinstance(row, dict):
                continue
            stop_id = str(row.get("stop_id") or row.get("poi_id") or "")
            if not stop_id:
                continue
            scalar = next(
                (
                    row.get(key)
                    for key in (
                        "visit_duration_minutes",
                        "duration_minutes",
                        "service_minutes",
                        "dwell_minutes",
                    )
                    if row.get(key) is not None
                ),
                None,
            )
            result[stop_id] = {
                "duration_constraint": deepcopy(row.get("duration_constraint")),
                "visit_duration_minutes": scalar,
            }
        return result

    @staticmethod
    def _parent_time_window_by_stop(parent: dict[str, Any]) -> dict[str, dict[str, Any] | None]:
        """Return only trip-owned required windows, never place opening hours."""

        result: dict[str, dict[str, Any] | None] = {}
        for row in parent.get("selected_stops") or ():
            if not isinstance(row, dict):
                continue
            stop_id = str(row.get("stop_id") or row.get("poi_id") or "")
            if stop_id:
                result[stop_id] = deepcopy(row.get("time_window_constraint"))
        return result

    @staticmethod
    def _parent_role_by_stop(parent: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """Return trip-owned itinerary roles without inferring place categories."""

        result: dict[str, dict[str, Any]] = {}
        for row in parent.get("selected_stops") or ():
            if not isinstance(row, dict):
                continue
            stop_id = str(row.get("stop_id") or row.get("poi_id") or "")
            if stop_id:
                result[stop_id] = {
                    "itinerary_role": row.get("itinerary_role"),
                    "itinerary_role_source": row.get("itinerary_role_source"),
                }
        return result

    @staticmethod
    def _role_constraints_by_stop(parent: dict[str, Any]) -> dict[str, tuple[dict[str, Any], ...]]:
        """Return only active STOP/POI constraints explicitly scoped to role."""

        evidence = build_role_constraint_evidence(parent)
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in evidence["constraints"]:
            target = row["target_stop_id"]
            grouped.setdefault(target, []).append(
                {
                    "constraint_id": row["constraint_id"],
                    "strength": row["strength"],
                    "value": row["required_role"],
                    "permission_semantics": row["permission_semantics"],
                }
            )
        return {target: tuple(rows) for target, rows in grouped.items()}

    def draft_domain(self, session: ProductSession, *, for_add: bool = False) -> dict[str, Any]:
        """Validate one edit against one accepted plan. Re-read it on every request."""
        return self._draft_domain(session, *self._session_inputs(session), for_add=for_add)

    def _draft_domain(self, session, compiler, baseline, *, for_add=False):
        parent = compiler.parent_plan if compiler else self._bundles[session.run_id].parent_plan
        candidates = compiler.candidate_choices() if compiler else []
        domain = {
            "parent_targets": set(compiler.parent_stop_ids) if compiler else set(),
            "candidate_ids": {row["candidate_id"] for row in candidates},
            "candidate_replacements": {
                row["candidate_id"]: row["replaces_stop_id"] for row in candidates if row["replaces_stop_id"]
            },
            "day_count": self.accepted_day_count(session),
            "route_leg_ids": self._segment_ids(
                session.run_id, session.accepted_plan_id, session.trip_id, baseline=baseline
            ),
            "protected_stop_ids": self._protected_stop_ids(parent),
            "parent_day_by_stop": self._parent_day_by_stop(parent),
            "parent_order_by_day": self._parent_order_by_day(parent),
            "parent_duration_by_stop": self._parent_duration_by_stop(parent),
            "parent_time_window_by_stop": self._parent_time_window_by_stop(parent),
            "parent_role_by_stop": self._parent_role_by_stop(parent),
            "role_constraints_by_stop": self._role_constraints_by_stop(parent),
        }
        if for_add:
            domain["valid_stop_ids"] = self._stop_ids(session.run_id, baseline)
        return domain

    def validate_session_draft(self, session: ProductSession) -> FrozenDraftCompiler | None:
        """Validate against the current baseline and return the compiler for that exact draft."""

        self._load_bundle(session.run_id)
        # Accepted runtime children have no staged draft and their geography is
        # loaded from the committed snapshot, not the registered-demo inventory.
        # Authentication and accepted-pointer reconciliation happen at the API
        # boundary; there are no draft-domain route requirements to validate.
        if not session.draft:
            return
        compiler, baseline = self._session_inputs(session)
        self.workspace.validate_draft_domain(session.draft, **self._draft_domain(session, compiler, baseline))
        return compiler

    def select(
        self,
        session: ProductSession,
        payload: dict[str, Any],
        mutation_token: str | None,
    ) -> None:
        """Keep a validated role preview bound to an atomic selection update."""
        with self.workspace._lock:
            if "mutation_id" in payload and self.workspace.replay_mutation(session, "selection", payload):
                return
            self.workspace.expect_revision(session, payload.get("expected_revision"))
            role_proposal = self._role_proposal_after_revision(session, mutation_token)
            self.workspace.select(session, payload, role_proposal=role_proposal)

    @staticmethod
    def _roles_only(session: ProductSession) -> bool:
        return bool(session.draft) and all(op.type == DraftOperationTypeV2.SET_STOP_ROLE.value for op in session.draft)

    def _role_proposal_after_revision(
        self,
        session: ProductSession,
        mutation_token: str | None,
    ) -> dict[str, Any] | None:
        proposal = session.proposal or {}
        if not (proposal and self._roles_only(session)):
            if (
                preview_is_selectable(proposal)
                and proposal.get("parent_plan_id") == session.accepted_plan_id
                and proposal.get("draft_content_hash") == _draft_content_hash(session.draft)
            ):
                refreshed = deepcopy(proposal)
                refreshed["expected_revision"] = session.revision
                refreshed["session_revision"] = session.revision + 1
                return refreshed
            return None
        self.validate_cached_role_proposal(session, mutation_token)
        role_proposal = deepcopy(proposal)
        role_proposal["expected_revision"] = session.revision
        role_proposal["session_revision"] = session.revision + 1
        _attach_role_proposal_integrity(role_proposal, mutation_token)
        return role_proposal

    def resolve_pending_mutation(
        self,
        session: ProductSession,
        action: str,
        payload: dict[str, Any],
        mutation_token: str | None,
    ) -> dict[str, Any] | None:
        with self.workspace._lock:
            self.validate_session_draft(session)
            role_proposal = self._role_proposal_after_revision(session, mutation_token)
            if role_proposal is None:
                self.validate_cached_role_proposal(session, mutation_token)
            return self.workspace.resolve_pending_mutation(
                session,
                action,
                payload,
                role_proposal=role_proposal,
            )

    def validate_cached_role_proposal(
        self,
        session: ProductSession,
        mutation_token: str | None,
    ) -> None:
        """Recompile and compare a persisted role proposal without mutating it."""

        proposal = session.proposal or {}
        if proposal and self._roles_only(session):
            self.preview(session.session_id, session.revision, mutation_token=mutation_token)

    def _validate_endpoint_preview(self, session: ProductSession, proposal: dict[str, Any]) -> None:
        """An endpoint changes the road route and has an atomic receipt, not a category impact."""
        compiler = self.compiler_for_session(session)
        if not compiler or not compiler.changes_day_routes(op.as_dict() for op in session.draft):
            raise WorkspaceError("draft_role_proposal_invalid", 409)
        compiled = compiler.compile(session.draft, accepted_plan_id=session.accepted_plan_id, read_only=True)
        receipt = proposal.get("runtime_execution") or {}
        certificate, _ = self._replay_preview_certificate(compiled, proposal)
        if (
            compiled.execution_mode != "atomic_combined_independent_evaluation"
            or proposal.get("execution_mode") != compiled.execution_mode
            or proposal.get("session_revision") != session.revision
            or proposal.get("parent_plan_id") != compiler.parent_plan_id
            or proposal.get("parent_plan_content_hash") != compiler.parent_plan.get("content_hash")
            or proposal.get("state") != compiled.state
            or not compiled.child_plan
            or receipt.get("child_plan") != json.loads(json.dumps(compiled.child_plan, allow_nan=False))
            or proposal.get("child_plan_id") != compiled.child_plan["plan_id"]
            or proposal.get("child_plan_content_hash") != compiled.child_plan["content_hash"]
            or not compiled.diff
            or stable_content_hash(receipt.get("plan_diff") or {}) != stable_content_hash(compiled.diff)
            or proposal.get("diff_content_hash") != stable_content_hash(compiled.diff)
            or proposal.get("certificate_content_hash") != certificate.get("content_hash")
        ):
            raise WorkspaceError("draft_role_proposal_invalid", 409)

    def draft_impact_preview(self, session: ProductSession, expected_revision: Any) -> dict[str, Any]:
        """Describe persisted draft effects without evaluating or certifying them."""

        self.workspace.expect_revision(session, expected_revision)
        compiler = self.validate_session_draft(session) if session.draft else self.compiler_for_session(session)
        bundle = self._load_bundle(session.run_id)
        impact_parent = (
            self.acceptance.plan_repository.load(session.accepted_plan_id).to_record(include_content_hash=True)
            if session.accepted_plan_id != bundle.parent_plan.get("plan_id")
            else bundle.parent_plan
        )
        executable_legacy = (
            {name for name in CANONICAL_OPERATIONS if not compiler._unsupported_product_operation(name)}
            if compiler is not None
            else set()
        )
        rows: list[dict[str, Any]] = []
        blocking_codes: list[str] = []
        changed_attribute_by_type = {
            "move_day": ("day",),
            DraftOperationTypeV2.SET_STOP_ROLE.value: ("itinerary_role",),
            DraftOperationTypeV2.SET_STOP_DAY.value: ("day",),
            DraftOperationTypeV2.SET_STOP_ORDER.value: ("day", "sequence_order"),
            DraftOperationTypeV2.SET_STOP_DURATION.value: ("duration",),
            DraftOperationTypeV2.SET_STOP_TIME_WINDOW.value: ("time_window",),
            DraftOperationTypeV2.SET_STOP_COMMITMENT.value: ("commitment",),
            DraftOperationTypeV2.SET_ATTRIBUTE_CONSTRAINT.value: (),
            DraftOperationTypeV2.REPORT_ROUTE_ISSUE.value: ("user_route_report",),
            DraftOperationTypeV2.CHANGE_ROUTE_PREFERENCE.value: ("route_preference",),
        }
        for operation in session.draft:
            kind = operation.type
            addition_readiness = (
                compiler.candidate_addition_readiness(operation.target, operation.parameters.get("day"))
                if compiler and compiler._coherent_product and kind == "add_candidate"
                else None
            )
            if addition_readiness and not addition_readiness["preview_executable"]:
                tier = "draft_only"
                executable = False
                codes = [addition_readiness["status"]]
            elif compiler and compiler._unsupported_product_operation(kind):
                tier = "draft_only"
                executable = False
                codes = ["unsupported_optimizer_mapping"]
            elif kind == DraftOperationTypeV2.SET_STOP_ROLE.value and operation.parameters.get(
                "role"
            ) not in EVALUATED_STOP_ROLES | {"origin", "destination"}:
                tier = "draft_only"
                executable = False
                codes = ["stop_role_evaluation_not_supported"]
            elif kind == DraftOperationTypeV2.SET_STOP_DURATION.value and (
                operation.parameters.get("duration") or {}
            ).get("mode") not in {"exact", "preferred", "minimum", "maximum", "range"}:
                tier = "draft_only"
                executable = False
                codes = ["duration_mode_evaluation_not_supported"]
            elif kind in self.workspace.CONFIRMED_MAP_OPERATIONS and compiler is not None:
                executable = self.map_stop_draft_previewable(session)
                tier = "evaluated" if executable else "draft_only"
                codes = [] if executable else ["map_stop_requires_separate_draft"]
            elif kind in EVALUATED_TYPED_EDIT_OPERATIONS or kind in executable_legacy:
                tier = "evaluated"
                executable = True
                codes: list[str] = []
            elif kind in DRAFT_ONLY_TYPED_EDIT_OPERATIONS or kind in self.workspace.CONFIRMED_MAP_OPERATIONS:
                tier = "draft_only"
                executable = False
                code = {
                    DraftOperationTypeV2.CHANGE_ROUTE_PREFERENCE.value: ("route_preference_not_supported"),
                    DraftOperationTypeV2.SET_STOP_TIME_WINDOW.value: ("departure_window_evaluation_not_supported"),
                }.get(kind, "full_evaluation_not_supported")
                codes = [code]
            else:
                tier = "draft_only"
                executable = False
                codes = ["draft_operation_not_executable"]
            changed_attributes = changed_attribute_by_type.get(kind, ())
            if kind == DraftOperationTypeV2.SET_ATTRIBUTE_CONSTRAINT.value:
                changed_attributes = (str(operation.parameters.get("attribute") or ""),)
            rows.append(
                {
                    "operation_id": operation.operation_id,
                    "type": kind,
                    "target": operation.target,
                    "feedback_tier": tier,
                    "preview_executable": executable,
                    "evaluated_repair": executable,
                    "changed_attributes": list(changed_attributes),
                    "blocking_codes": codes,
                }
            )
            blocking_codes.extend(codes)
        unique_blocking = list(dict.fromkeys(blocking_codes))
        operation_count = len(rows)
        executable_count = sum(1 for row in rows if row["preview_executable"])
        direct_types = ATOMIC_DIRECT_EDIT_OPERATIONS
        present_direct_types = {row["type"] for row in rows} & direct_types
        mixed = bool(present_direct_types) and (
            len(present_direct_types) != 1 or any(row["type"] not in present_direct_types for row in rows)
        )
        combinations = compiler.capabilities()["executable_combinations"] if mixed and compiler else ()
        combination_unsupported = mixed and not any(
            {row["type"] for row in rows}.issubset(set(combination["operations"]))
            and len(rows) <= combination["cardinality"]
            for combination in combinations
        )
        if combination_unsupported:
            unique_blocking.append("draft_evaluated_operation_combination_unsupported")
        unique_blocking = list(dict.fromkeys(unique_blocking))
        return {
            "schema_version": "product-draft-impact-preview-v1",
            "session_id": session.session_id,
            "session_revision": session.revision,
            "parent_plan_id": str(impact_parent.get("plan_id") or ""),
            "parent_plan_content_hash": str(impact_parent.get("content_hash") or ""),
            "certification_status": "not_certified",
            "is_certified": False,
            "operations": rows,
            "summary": {
                "operation_count": operation_count,
                "evaluated_executable_count": executable_count,
                "draft_only_count": operation_count - executable_count,
                "can_run_evaluated_preview": (
                    bool(operation_count) and executable_count == operation_count and not unique_blocking
                ),
                "blocking_codes": unique_blocking,
            },
        }

    def trip_preview_context(self, session: ProductSession) -> dict[str, Any] | None:
        """Return optional reads for this published trip, never transcript or proposal bytes."""
        from pydantic import ValidationError

        from .trip_forecast import trip_forecast

        proposal = session.proposal or {}
        bundle = (proposal.get("runtime_execution") or {}).get("planning_bundle")
        if (
            not session.conversation_id
            or proposal.get("state") != "eligible"
            or not bundle
            or not bundle["parameters"].get("end_city")
            or bundle["plan"]["plan_id"] != proposal["child_plan_id"]
        ):
            return None
        # No new chat, new binding, or duplicate write of the just-published session.
        # A deleted/expired chat must use the normal restore path.
        try:
            chat = self.conversations.get(session.conversation_id, session.session_id)
            if (chat.trip_id, chat.run_id) != (session.trip_id, session.run_id):
                return None
            context = {
                "session_id": session.session_id,
                "revision": session.revision,
                "plan_id": proposal["child_plan_id"],
                "conversation_id": chat.conversation_id,
                "conversation_revision": chat.revision,
                "conversation_updated_at": chat.updated_at,
                "preferences": self._preference_summary(session, chat),
                "draft_impact": self.draft_impact_preview(session, session.revision),
            }
            # A dated forecast has its own expiry, provider and user-specific options.
            if not bundle["parameters"].get("departure_date"):
                context["undated"] = trip_forecast(bundle, None)
        except (ConversationError, WorkspaceError, ValidationError):
            # The preview is already durable. Let the separate reads report the error.
            return None
        return context

    def valid_alternatives(self, run_id: str) -> set[str]:
        self._load_bundle(run_id)
        return {
            str(plan.get("plan_id") or "")
            for plan in self._geographies[run_id].get("plans", [])
            if plan.get("role") != "original" and plan.get("plan_id")
        }

    def preview(
        self,
        session_id: str,
        expected_revision: Any,
        *,
        mutation_token: str | None = None,
        publish: bool = True,
        include_edit_review: bool = False,
    ) -> dict[str, Any]:
        with self.workspace._lock:
            session = self.workspace.get(session_id)
            if not publish:
                session = deepcopy(session)
        compiler = self.validate_session_draft(session)
        draft_content_hash = _draft_content_hash(session.draft)
        existing = session.proposal or {}
        existing_revision = existing.get("expected_revision")
        cache_matches = (
            existing.get("schema_version") == "draft-preview-v1"
            and existing.get("execution_mode") != "registered_independent_evaluation"
            and (
                existing.get("execution_mode") != "deterministic_repair_pipeline"
                or (existing.get("runtime_execution") or {}).get("schema_version") == "runtime-repair-execution-v1"
            )
            and existing.get("draft_content_hash") == draft_content_hash
            and isinstance(existing_revision, int)
            and existing_revision + 1 == session.revision
            and expected_revision in {existing_revision, session.revision}
        )
        existing_is_role = (existing.get("role_impact") or {}).get("schema_version") == "evaluated-role-impact-v1"
        if existing_is_role or (existing and self._roles_only(session)):
            _verify_role_proposal_integrity(existing, mutation_token)
            if not cache_matches:
                raise WorkspaceError("draft_role_proposal_invalid", 409)
            if not existing_is_role:
                self._validate_endpoint_preview(session, existing)
                return deepcopy(existing)
        revalidate_cached_role = existing_is_role and cache_matches
        trip_replan = any(row.type == "replan_trip" for row in session.draft)
        if cache_matches and not revalidate_cached_role:
            if not trip_replan:
                return deepcopy(existing)
            from .trip_replanner import validate_planning_bundle

            parent = self.acceptance.plan_repository.load(session.accepted_plan_id).to_record(include_content_hash=True)
            bundle = (existing.get("runtime_execution") or {}).get("planning_bundle") or {}
            try:
                validate_planning_bundle(parent, bundle)
            except WorkspaceError as exc:
                if exc.code != "trip_planning_evidence_expired":
                    raise
                validate_planning_bundle(parent, bundle, check_age=False)
            else:
                return deepcopy(existing)
        if not revalidate_cached_role:
            self.workspace.expect_revision(session, expected_revision)
        if not session.draft:
            raise WorkspaceError("draft_is_empty")
        if compiler is None:
            raise WorkspaceError("draft_preview_not_supported", 409)
        if trip_replan:
            compiled = compiler.compile(session.draft, accepted_plan_id=session.accepted_plan_id, refresh_expired=True)
        else:
            compiled = compiler.compile(session.draft, accepted_plan_id=session.accepted_plan_id)
        certificate = deepcopy(compiled.certificate or {})
        if (
            compiled.schedule_impact is not None
            and compiled.schedule_impact.get("schema_version") == "evaluated-role-impact-v1"
        ):
            certificate = json.loads(
                json.dumps(
                    certificate,
                    allow_nan=False,
                    ensure_ascii=False,
                )
            )
        if revalidate_cached_role:
            certificate = _replay_role_certificate_with_persisted_timestamp(
                certificate,
                existing,
            )
        child = compiled.child_plan or {}
        diff = compiled.diff or {}
        eligible = compiled.state == "eligible"
        repair = None
        geography_plan = None
        if child and diff and certificate:
            runtime_bundle = replace(
                compiled.source_bundle,
                child_plan=child,
                diff=diff,
                certificate=certificate,
                planner_runs=(compiled.planner_run,) if compiled.planner_run else compiled.source_bundle.planner_runs,
                request=(compiled.runtime_execution or {}).get("repair_request", compiled.source_bundle.request),
                metrics={} if compiled.runtime_execution else compiled.source_bundle.metrics,
            )
            repair = build_product_dashboard_view_model(runtime_bundle)["repair"]
            bundle = (compiled.runtime_execution or {}).get("planning_bundle") or compiler._planning_baseline_bundle
            repair["plan_assessment"] = build_plan_assessment(
                compiler.parent_plan,
                child,
                diff,
                certificate,
                day_budget=checked_day_budget(bundle, child, certificate) if eligible else None,
            )
            geography_plan = next(
                (
                    deepcopy(plan)
                    for plan in self._geographies[session.run_id].get("plans") or ()
                    if plan.get("plan_id") == child.get("plan_id")
                    and plan.get("content_hash") == child.get("content_hash")
                ),
                None,
            )
            if geography_plan is None and not compiled.route_legs:
                source_child = compiled.source_bundle.child_plan or {}
                source_geography = next(
                    (
                        plan
                        for plan in self._geographies[session.run_id].get("plans") or ()
                        if plan.get("plan_id") == source_child.get("plan_id")
                        and plan.get("content_hash") == source_child.get("content_hash")
                    ),
                    None,
                )
                if source_geography is not None and _route_projection(child) == _route_projection(source_child):
                    geography_plan = _relineage_geography_plan(source_geography, child)
            if geography_plan is None and compiled.route_legs:
                runtime_geography = build_geographic_workspace_v2(
                    runtime_bundle,
                    route_legs_by_plan={
                        compiler.parent_plan_id: compiled.parent_route_legs,
                        str(child.get("plan_id") or ""): compiled.route_legs,
                    },
                )
                geography_plan = next(
                    (
                        plan
                        for plan in runtime_geography.get("plans") or ()
                        if plan.get("plan_id") == child.get("plan_id")
                        and plan.get("content_hash") == child.get("content_hash")
                    ),
                    None,
                )
                route_validation = certificate.get("route_validation") or {}
                coverage = (geography_plan or {}).get("coverage") or {}
                if (
                    geography_plan is None
                    or coverage.get("complete") is not True
                    or coverage.get("required_leg_count") != route_validation.get("required_leg_count")
                    or coverage.get("road_validated_leg_count") != route_validation.get("road_validated_leg_count")
                    or coverage.get("gap_count") != route_validation.get("missing_leg_count")
                ):
                    raise WorkspaceError("draft_geography_evidence_mismatch", 409)
            if geography_plan:
                geography_plan["role"] = "draft_preview"
                geography_plan["label"] = "Evaluated draft preview"
                for collection_name in ("stops", "route_path", "validated_legs", "gaps"):
                    for feature in geography_plan[collection_name]["features"]:
                        feature["properties"]["role"] = "draft_preview"
        # Offering a weather swap as the fix for a time or road failure
        # leads straight back to a blocked preview.
        unsafe_stop_fixes = (
            _unsafe_stop_fixes(certificate, compiler.parent_plan, compiler._candidates, compiled.operations)
            if compiled.state == "ineligible"
            and all(f.get("code") == "weather_infeasible" for f in certificate.get("failures") or ())
            else []
        )
        proposal = {
            "schema_version": "draft-preview-v1",
            "state": compiled.state,
            "reason": compiled.reason,
            "eligibility": certificate.get("comparison_eligibility") or "not_evaluated",
            "provenance": (
                "independent_evaluated_combined_edit"
                if compiled.execution_mode == "atomic_combined_independent_evaluation"
                else "independent_evaluated_direct_edit"
                if compiled.execution_mode == "typed_direct_edit_independent_evaluation"
                else "registered_independent_evaluation"
                if compiled.execution_mode == "registered_independent_evaluation"
                else "deterministic_repair_pipeline"
            ),
            "execution_mode": compiled.execution_mode,
            "expected_revision": (existing_revision if revalidate_cached_role else expected_revision),
            "session_revision": (session.revision if revalidate_cached_role else session.revision + 1),
            "draft_content_hash": draft_content_hash,
            "draft_operation_ids": [row.get("operation_id") for row in compiled.operations],
            "message": (
                "The typed draft produced an immutable in-memory child that passed independent evaluation."
                if eligible
                else _ineligible_message(certificate, compiler.parent_plan, unsafe_stop_fixes)
                if compiled.state == "ineligible"
                else "Preview blocked: required road evidence is unavailable. No child was evaluated; the accepted itinerary remains active."
                if compiled.state == "blocked"
                else "The repair did not complete. No child was evaluated; the accepted itinerary remains active."
                if compiled.state == "failed"
                else _over_time_limit_message(compiled.blocking_findings)
                or "No admissible child was produced for independent evaluation. The accepted itinerary remains active."
            ),
            "parent_plan_id": compiler.parent_plan_id,
            "parent_plan_content_hash": compiler.parent_plan.get("content_hash"),
            "child_plan_id": child.get("plan_id"),
            "child_plan_content_hash": child.get("content_hash"),
            "certificate_id": certificate.get("certificate_id"),
            "certificate_content_hash": certificate.get("content_hash"),
            "diff_id": diff.get("diff_id"),
            "diff_content_hash": stable_content_hash(diff) if diff else None,
            "diff_identity": {
                "diff_id": diff.get("diff_id"),
                "parent_plan_id": diff.get("parent_plan_id"),
                "child_plan_id": diff.get("child_plan_id"),
                "content_hash": stable_content_hash(diff) if diff else None,
            },
            "evaluation_status": certificate.get("evaluation_status"),
            "certificate_identity": {
                "certificate_id": certificate.get("certificate_id"),
                "plan_id": certificate.get("plan_id"),
                "plan_content_hash": certificate.get("plan_content_hash"),
                "content_hash": certificate.get("content_hash"),
            },
            "route_validation": deepcopy(certificate.get("route_validation") or {}),
            "route_validation_identity": {
                key: (certificate.get("route_validation") or {}).get(key)
                for key in (
                    "matrix_id",
                    "context_snapshot_id",
                    "source_bundle_id",
                    "source_content_sha256",
                )
            },
            "evidence": {
                "artifact_grounding_status": certificate.get("artifact_grounding_status"),
                "hard_feasibility_status": certificate.get("hard_feasibility_status"),
                "evaluation_status": certificate.get("evaluation_status"),
                "comparison_eligibility": certificate.get("comparison_eligibility"),
                "route_validation": deepcopy(certificate.get("route_validation") or {}),
                "requested_method": (compiled.planner_run or {}).get("method_requested")
                or certificate.get("requested_method"),
                "executed_method": (compiled.planner_run or {}).get("method_executed")
                or certificate.get("executed_method"),
            },
            "geography_plan": geography_plan,
            "compiled_request": {
                "schema_version": "typed-repair-request-v1",
                "source_request_id": compiled.source_request_id,
                "operations": [deepcopy(row) for row in compiled.operations],
            },
            "repair": repair,
        }
        if not certificate:
            proposal["blocking_findings"] = deepcopy(list(compiled.blocking_findings))
        if compiled.runtime_execution is not None:
            proposal["runtime_execution"] = json.loads(json.dumps(compiled.runtime_execution, allow_nan=False))
        elif compiled.execution_mode == "typed_direct_edit_independent_evaluation" and compiled.schedule_impact is None:
            proposal["evaluation_certificate"] = json.loads(json.dumps(certificate, allow_nan=False))
            proposal["plan_diff"] = deepcopy(diff)
        decision_eligible = eligible and certificate.get("comparison_eligibility") == "eligible"
        proposal["decision_eligible"] = decision_eligible
        proposal["ranking_eligible"] = False
        proposal["acceptance_eligible"] = decision_eligible
        proposal["acceptance_blocking_code"] = None if decision_eligible else "proposal_not_eligible"
        if unsafe_stop_fixes:
            proposal["unsafe_stop_fixes"] = unsafe_stop_fixes
        if (
            compiled.schedule_impact is not None
            and compiled.schedule_impact.get("schema_version") == "evaluated-role-impact-v1"
        ):
            route_matrix, _, _ = compiler._runtime_inputs()
            _attach_role_proposal_evidence(
                proposal,
                role_impact=compiled.schedule_impact,
                diff=diff,
                certificate=certificate,
                parent_plan=compiler.parent_plan,
                child_plan=child,
                route_matrix=route_matrix,
                expected_route_legs=compiled.parent_route_legs,
            )
            _attach_role_proposal_integrity(proposal, mutation_token)
            if revalidate_cached_role:
                if proposal != existing:
                    raise WorkspaceError("draft_role_proposal_invalid", 409)
                return deepcopy(existing)
            if publish:
                self.workspace.set_proposal(session, proposal, expected_revision)
            return proposal
        if (
            compiled.schedule_impact is not None
            and compiled.schedule_impact.get("schema_version") == "evaluated-time-window-schedule-impact-v1"
        ):
            route_matrix, _, _ = compiler._runtime_inputs()
            _attach_time_window_proposal_evidence(
                proposal,
                schedule_impact=compiled.schedule_impact,
                diff=diff,
                certificate=certificate,
                parent_plan=compiler.parent_plan,
                child_plan=child,
                route_matrix=route_matrix,
                expected_route_legs=compiled.parent_route_legs,
            )
        elif compiled.schedule_impact is not None:
            schedule_impact = deepcopy(compiled.schedule_impact)
            schedule_payload = dict(schedule_impact)
            schedule_hash = str(schedule_payload.pop("content_hash", ""))
            parent_schedule = schedule_impact.get("parent") or {}
            child_schedule = schedule_impact.get("child") or {}
            default_visit_minutes = schedule_impact.get("configured_default_visit_minutes")
            duration_cost_policy = schedule_impact.get("duration_cost_policy")
            duration_changes = diff.get("duration_changes")
            if (
                stable_content_hash(schedule_payload) != schedule_hash
                or not isinstance(default_visit_minutes, (int, float))
                or isinstance(default_visit_minutes, bool)
                or not math.isfinite(default_visit_minutes)
                or not 15 <= float(default_visit_minutes) <= 480
                or not _valid_duration_cost_policy(duration_cost_policy)
                or diff.get("schema_version") != "plan-diff-v2"
                or not isinstance(duration_changes, list)
                or not duration_changes
                or diff.get("time_shifts")
                or diff.get("road_changes")
                or any(
                    not _valid_duration_change(
                        change,
                        float(default_visit_minutes),
                        duration_cost_policy,
                    )
                    for change in duration_changes
                )
                or schedule_impact.get("route_matrix_id")
                != (certificate.get("route_validation") or {}).get("matrix_id")
                or parent_schedule.get("plan_id") != compiler.parent_plan_id
                or parent_schedule.get("plan_content_hash") != compiler.parent_plan.get("content_hash")
                or child_schedule.get("plan_id") != child.get("plan_id")
                or child_schedule.get("plan_content_hash") != child.get("content_hash")
            ):
                raise WorkspaceError("draft_schedule_evidence_mismatch", 409)
            proposal["schedule_impact"] = schedule_impact
            proposal["plan_diff"] = deepcopy(diff)
            certificate_metrics = certificate.get("metrics") or {}
            schedule_metrics = {
                key: value
                for key, value in certificate_metrics.items()
                if key.startswith("day_") or key.startswith("route_") or key == "schedule_missing_opening_window_count"
            }
            accounting_metrics = {
                key: value for key, value in schedule_metrics.items() if key != "schedule_missing_opening_window_count"
            }
            certificate_warning_codes = [row.get("code") for row in certificate.get("warnings") or ()]
            certificate_failure_codes = [row.get("code") for row in certificate.get("failures") or ()]
            missing_window_ids = child_schedule.get("missing_opening_window_stop_ids") or []
            warning_codes = ["opening_window_evidence_missing"] if missing_window_ids else []
            schedule_blocking_codes = list(child_schedule.get("blocking_codes") or ())
            failure_codes = certificate_failure_codes
            expected_schedule_outcome = (
                ("FAILED", "ineligible")
                if failure_codes
                else ("PASSED_WITH_WARNINGS", "eligible")
                if warning_codes
                else ("PASSED", "eligible")
            )
            if (
                accounting_metrics != child_schedule.get("metrics")
                or schedule_metrics.get("schedule_missing_opening_window_count") != float(len(missing_window_ids))
                or warning_codes != certificate_warning_codes
                or any(code not in failure_codes for code in schedule_blocking_codes)
                or (
                    certificate.get("evaluation_status"),
                    certificate.get("comparison_eligibility"),
                )
                != expected_schedule_outcome
            ):
                raise WorkspaceError("draft_schedule_evidence_mismatch", 409)
            certificate_schedule_payload = {
                "schema_version": "evaluated-duration-certificate-schedule-evidence-v1",
                "certificate_record": json.loads(json.dumps(certificate, allow_nan=False)),
                "certificate_id": certificate.get("certificate_id"),
                "certificate_content_hash": certificate.get("content_hash"),
                "plan_id": certificate.get("plan_id"),
                "plan_content_hash": certificate.get("plan_content_hash"),
                "evaluator_version": certificate.get("evaluator_version"),
                "evaluation_status": certificate.get("evaluation_status"),
                "comparison_eligibility": certificate.get("comparison_eligibility"),
                "warning_codes": warning_codes,
                "failure_codes": failure_codes,
                "schedule_metrics": schedule_metrics,
            }
            proposal["certificate_schedule_evidence"] = {
                **certificate_schedule_payload,
                "content_hash": stable_content_hash(certificate_schedule_payload),
            }
            duration_eligible = certificate.get("comparison_eligibility") == "eligible"
            proposal["decision_eligible"] = duration_eligible
            proposal["ranking_eligible"] = False
            proposal["acceptance_eligible"] = duration_eligible
            proposal["acceptance_blocking_code"] = None if duration_eligible else "proposal_not_eligible"
            proposal["schedule_impact_identity"] = {
                "content_hash": schedule_hash,
                "evaluator_version": schedule_impact.get("evaluator_version"),
                "route_matrix_id": schedule_impact.get("route_matrix_id"),
                "parent_plan_id": parent_schedule.get("plan_id"),
                "parent_plan_content_hash": parent_schedule.get("plan_content_hash"),
                "child_plan_id": child_schedule.get("plan_id"),
                "child_plan_content_hash": child_schedule.get("plan_content_hash"),
                "certificate_id": certificate.get("certificate_id"),
                "certificate_content_hash": certificate.get("content_hash"),
            }
        if include_edit_review:
            review = self._review_local_changes(session.run_id, compiler, compiled, certificate)
            if review:
                proposal["edit_review"] = review
                stops = _parent_stops_by_id(compiler.parent_plan)
                remaining = ", ".join(
                    f"Day {row['day']} · {stops[row['stop_id']].get('attraction_name') or row['stop_id']}"
                    for row in review["alerts"]
                )
                proposal["message"] = (
                    f"Your changes can be saved separately. The existing weather alert remains on {remaining}. "
                    "The full trip still needs attention."
                )
        if self._roles_only(session):
            _attach_role_proposal_integrity(proposal, mutation_token)
        if publish:
            self.workspace.set_proposal(session, proposal, expected_revision)
        return proposal

    def registered_proposal(self, session_id: str, expected_revision: Any) -> dict[str, Any]:
        session = self.workspace.get(session_id)
        bundle, view = self.load(session.run_id)
        if not (bundle.child_plan and bundle.certificate and bundle.diff):
            raise WorkspaceError("registered_repair_unavailable", 409)
        proposal = {
            "state": "eligible",
            "provenance": "registered_fixture_artifacts",
            "message": "Registered repair ready for comparison and evidence review.",
            "parent_plan_id": bundle.parent_plan["plan_id"],
            "child_plan_id": bundle.child_plan["plan_id"],
            "certificate_id": bundle.certificate.get("certificate_id"),
            "diff_id": bundle.diff.get("diff_id"),
            "repair": view["repair"],
        }
        self.workspace.set_proposal(session, proposal, expected_revision)
        return proposal
