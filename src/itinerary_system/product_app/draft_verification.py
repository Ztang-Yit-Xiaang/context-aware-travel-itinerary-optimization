"""Pipeline execution and artifact verification steps of the frozen draft compiler."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

from ..config import load_trip_config
from ..daily_limits import daily_limit_fields, daily_limits_for_pace
from ..pipeline_runner import (
    PipelineRunContext,
    RefreshPolicy,
    _evaluator_config_from_day_route_config,
    run_deterministic_context_aware_heuristic_executor,
)
from ..repair.day_route_solver import DayRouteSolverConfig
from ..repair_planner import RepairRequest
from ..research_artifacts import stable_content_hash
from ..routing import RouteMatrix
from .draft_compiler_support import (  # noqa: F401  (re-exported: callers import these from here)
    _candidate_parameter,
    _endpoint_roles,
    _finite_unit_interval,
    _operation_record,
    _plan_artifact,
    _plan_stop_ids,
    _record,
    _route_matrix,
    _stop_id,
    _unevaluated_outcome,
    _valid_day,
    _verify_certificate_id,
    _verify_diff,
)
from .draft_types import (  # noqa: F401  (re-exported: callers import these from here)
    _DAY_ANCHORS,
    _PREFERENCES,
    CANONICAL_OPERATIONS,
    LEGACY_CAPABILITY_OPERATIONS,
    CompiledDraftPreview,
    ExecutableCandidate,
)
from .interaction_contracts import (
    DraftOperationTypeV2,
)
from .workspace import WorkspaceError


class DraftVerificationMixin:
    def _execute(self, request: RepairRequest) -> Any:
        try:
            route_matrix, day_config, trip_config = self._runtime_inputs()
            context = PipelineRunContext(
                run_id=request.request_id,
                mode="repair",
                config=trip_config,
                catalog_snapshot_id=self._parent_artifact.catalog_snapshot_id,
                context_snapshot_id=self._parent_artifact.context_snapshot_id,
                output_dir=Path("<in-memory-w3-preview>"),
                refresh_policy=RefreshPolicy.NEVER,
                parent_plan_id=self.parent_plan_id,
                repair_request_id=request.request_id,
            )
            return run_deterministic_context_aware_heuristic_executor(
                context,
                parent_plan=self._parent_artifact,
                repair_request=request,
                route_matrix=route_matrix,
                day_route_config=day_config,
                # A lock or keep alone runs here. It is checked under the accepted plan's rules
                # like every direct edit; the executor adds the request's own limits on top.
                evaluator_config=replace(
                    _evaluator_config_from_day_route_config(day_config, parent_plan=self._parent_artifact),
                    **self._evaluator_rule_fields(day_config),
                ),
                publication_mode=True,
            )
        except TimeoutError as exc:
            raise WorkspaceError("draft_pipeline_execution_timed_out", 409) from exc
        except Exception as exc:
            raise WorkspaceError("draft_pipeline_execution_failed", 409) from exc

    def _runtime_inputs(self) -> tuple[RouteMatrix, DayRouteSolverConfig, Any]:
        with self._runtime_cache_lock:
            if self._runtime_cache is None:
                route_matrix = _route_matrix(self._base_bundle.route_matrix or {})
                run_manifest = self._base_bundle.run_manifest or {}
                scenario_days = (run_manifest.get("scenario") or {}).get("days") or ()
                declared_anchors = {
                    int(row["day"]): (
                        str(row["start_anchor_id"]),
                        str(row["end_anchor_id"]),
                    )
                    for row in scenario_days
                    if isinstance(row, dict)
                    and isinstance(row.get("day"), int)
                    and not isinstance(row.get("day"), bool)
                    and isinstance(row.get("start_anchor_id"), str)
                    and row.get("start_anchor_id")
                    and isinstance(row.get("end_anchor_id"), str)
                    and row.get("end_anchor_id")
                }
                anchors = (
                    declared_anchors
                    if set(declared_anchors) == {row["day"] for row in self.parent_plan["ordered_days"]}
                    else _DAY_ANCHORS
                )
                anchors = dict(anchors)
                for role, target in _endpoint_roles(self.parent_plan).items():
                    day = min(anchors) if role == "origin" else max(anchors)
                    starts, ends = anchors[day]
                    anchors[day] = (target, ends) if role == "origin" else (starts, target)
                day_config = DayRouteSolverConfig(
                    max_day_minutes=720.0,
                    default_visit_minutes=45.0,
                    strict_route_matrix=True,
                    start_anchor_by_day={day: pair[0] for day, pair in anchors.items()},
                    end_anchor_by_day={day: pair[1] for day, pair in anchors.items()},
                )
                day_config = replace(day_config, **self._accepted_daily_limits())
                trip_config = load_trip_config(self.repository_root / "configs" / "default_trip_config.yaml")
                self._runtime_cache = (route_matrix, day_config, trip_config)
            return self._runtime_cache

    def _accepted_daily_limits(self) -> dict[str, Any]:
        """The daily limits the accepted plan was planned under (daily_limits.py).

        A whole-trip plan keeps its parameters in its planning bundle, which travels with every
        accepted child. A chosen pace (a personalized profile) brings that pace's driving cap,
        rest days and breaks; the stated driving cap always binds. A plan without a planning
        bundle has no stated cap and no pace, so it keeps the configured limits only.
        """
        bundle = self._planning_baseline_bundle or {}
        raw = bundle.get("effective_parameters", bundle.get("parameters"))
        if raw is None:
            return {}  # A baseline without trip parameters states no cap and no pace.
        from .trip_planning import IndividualizedTripParameters, validate_trip_parameters

        parameters = validate_trip_parameters(raw)
        stated = float(parameters.max_daily_drive_minutes)
        if not isinstance(parameters, IndividualizedTripParameters):
            return {"max_daily_travel_minutes": stated}
        limits = daily_limits_for_pace(parameters.pace)
        return {
            "max_daily_travel_minutes": min(stated, limits.max_daily_travel_minutes),
            "min_daily_rest_minutes": limits.min_daily_rest_minutes,
            "pace": parameters.pace,
        }

    def _evaluator_rule_fields(self, day_config: Any) -> dict[str, Any]:
        """Daily limits plus the accepted whole-trip plan's rules, for every later edit's check.

        The planner checked its stops against reviewed official visiting hours and kept its
        required stops off rest days. A direct edit of that plan is checked the same way, so a
        stay past closing time or a rest day spent at a required stop is not eligible.
        """
        bundle = self._planning_baseline_bundle or {}
        profile = bundle.get("effective_parameters") or bundle.get("parameters") or {}
        fields = {
            **daily_limit_fields(day_config),
            "stay_days": tuple(profile.get("stay_days", ())),
            "official_visit_access": deepcopy(bundle.get("official_visit_access") or {}),
            "rest_day_fixed_stop_ids": tuple(str(stop) for stop in bundle.get("required_stop_ids") or ()),
        }
        start_date = profile.get("start_date")
        if fields["official_visit_access"] and start_date:
            # The bundle's rows hold the dates of the plan it was made for. An edit can move a
            # stop to another day, so each checked plan is projected onto its own dates.
            from .official_visit_hours import california_visit_access

            reviewed = fields["official_visit_access"]
            points = {
                row["entity_id"]: (row["latitude"], row["longitude"])
                for row in bundle.get("place_sources") or ()
                if row["entity_id"] in reviewed
            }
            fields["official_visit_access_for"] = partial(
                california_visit_access, start_date, place_points=points, require_all=False
            )
        raw = bundle.get("effective_parameters") or bundle.get("parameters") or {}
        if raw.get("day_drive_limit") is not None or raw.get("day_time_limit") is not None:
            # A day budget the traveler set when the plan was made stays in force. It binds the
            # day it was set for and the day its stop is on now, so moving that stop does not
            # lift it; only a new request that states another budget changes it.
            focus = raw.get("timed_id") or raw.get("indoor_id")
            fields["traveler_day_budget"] = {
                "drive_limit": raw.get("day_drive_limit"),
                "time_limit": raw.get("day_time_limit"),
                "every_day": bool(raw.get("every_day")),
                "days": tuple(day for day in [(raw.get("visit_days") or {}).get(focus)] if day is not None),
                "stop_id": focus,
                "pace": raw.get("pace"),
            }
        return fields

    def accepted_lodging_by_day(self) -> dict[int, str]:
        """The accepted plan's hotel for each night (day number -> lodging id)."""
        return {int(day): str(hotel) for day, hotel in self._parent_artifact.lodging_assignments.items() if hotel}

    def rest_day_fixed_stop_ids(self) -> set[str]:
        """Stops a rest day of the accepted plan may not hold: the planner's required stops
        (from the planning bundle) and the plan's locked or booked stops."""
        from ..evaluation.plan_evaluator import rest_day_fixed_stop_ids

        required = (self._planning_baseline_bundle or {}).get("required_stop_ids") or ()
        return rest_day_fixed_stop_ids(self._parent_artifact, required)

    def _verify_pipeline_artifacts(
        self,
        child: dict[str, Any],
        diff: dict[str, Any],
        certificate: dict[str, Any],
    ) -> None:
        child_payload = dict(child)
        child_hash = str(child_payload.pop("content_hash", ""))
        certificate_payload = dict(certificate)
        certificate_hash = str(certificate_payload.pop("content_hash", ""))
        if (
            stable_content_hash(child_payload) != child_hash
            or child.get("parent_plan_id") != self.parent_plan_id
            or diff.get("parent_plan_id") != self.parent_plan_id
            or diff.get("child_plan_id") != child.get("plan_id")
            or certificate.get("plan_id") != child.get("plan_id")
            or certificate.get("plan_content_hash") != child_hash
            or stable_content_hash(certificate_payload) != certificate_hash
        ):
            raise WorkspaceError("draft_pipeline_lineage_mismatch", 409)
        _verify_diff(
            diff,
            parent=self._parent_artifact,
            child=_plan_artifact(child),
            certificate=certificate,
            default_visit_minutes=self._runtime_inputs()[1].default_visit_minutes,
        )
        _verify_certificate_id(certificate)
        route_validation = certificate.get("route_validation") or {}
        matrix = self._base_bundle.route_matrix or {}
        if (
            route_validation.get("publication_ready") is not True
            or route_validation.get("fallback_leg_count") != 0
            or route_validation.get("missing_leg_count") != 0
            or route_validation.get("road_validated_leg_count") != route_validation.get("required_leg_count")
            or route_validation.get("matrix_id") != matrix.get("matrix_id")
            or route_validation.get("context_snapshot_id") != matrix.get("context_snapshot_id")
            or route_validation.get("source_bundle_id") != matrix.get("source_bundle_id")
            or route_validation.get("source_content_sha256") != matrix.get("source_content_sha256")
        ):
            raise WorkspaceError("draft_candidate_route_evidence_missing", 409)

    @staticmethod
    def _cross_check_frozen_candidate(
        candidate: ExecutableCandidate,
        child: dict[str, Any],
        diff: dict[str, Any],
        certificate: dict[str, Any],
    ) -> None:
        fields = (
            "certificate_id",
            "plan_id",
            "plan_content_hash",
            "source_run_id",
            "evaluation_status",
            "comparison_eligibility",
            "failures",
            "warnings",
            "route_validation",
        )
        if (
            child != candidate.bundle.child_plan
            or diff != candidate.bundle.diff
            or any(certificate.get(field) != candidate.bundle.certificate.get(field) for field in fields)
        ):
            raise WorkspaceError("draft_pipeline_artifact_mismatch", 409)

    def _semantic_failures(
        self,
        operations: tuple[dict[str, Any], ...],
        child: dict[str, Any],
    ) -> tuple[str, ...]:
        day_by_stop = {
            str(stop_id): int(day)
            for day, stop_ids in (
                (row.get("day"), row.get("stop_ids") or ()) for row in child.get("ordered_days") or ()
            )
            for stop_id in stop_ids
        }
        failures: list[str] = []
        for row in operations:
            kind = row["type"]
            target = row["target"]
            if kind in {"keep_stop", "lock_stop"} and target not in day_by_stop:
                failures.append("required_stop_not_preserved")
            elif kind in {"move_day", DraftOperationTypeV2.SET_STOP_DAY.value} and (
                day_by_stop.get(target) != row["parameters"]["day"]
            ):
                failures.append("requested_day_move_not_satisfied")
            elif kind == "replace_nearby":
                candidate_id = _candidate_parameter(row["parameters"])
                if target in day_by_stop or candidate_id not in day_by_stop:
                    failures.append("requested_replacement_not_satisfied")
            elif kind == "remove_stop" and target in day_by_stop:
                failures.append("requested_stop_removal_not_satisfied")
            elif kind == "add_candidate":
                if day_by_stop.get(target) != row["parameters"]["day"]:
                    failures.append("requested_candidate_addition_not_satisfied")
        if self._coherent_product:
            expected = self._expected_day_stops(operations)
            actual = {row["day"]: list(row["stop_ids"]) for row in child["ordered_days"]}
            # A stop moved to another day may land anywhere in it (the solver chooses), unless the
            # draft also gives it an explicit position; compare the other stops' order exactly.
            ordered = {row["target"] for row in operations if row["type"] == "set_stop_order"}
            arrivals: dict[int, set[str]] = {}
            for row in operations:
                if row["type"] in {"move_day", "set_stop_day"} and row["target"] not in ordered:
                    arrivals.setdefault(int(row["parameters"]["day"]), set()).add(row["target"])

            def without_arrivals(days: dict[int, list[str]]) -> dict[int, list[str]]:
                trimmed = {day: [s for s in stops if s not in arrivals.get(day, set())] for day, stops in days.items()}
                return {day: stops for day, stops in trimmed.items() if stops or day in arrivals}

            stops_without_arrivals = without_arrivals(actual)
            if stops_without_arrivals != without_arrivals(expected) or any(
                not stops <= set(actual.get(day, [])) for day, stops in arrivals.items()
            ):
                failures.append("unrequested_itinerary_change")
            if child.get("lodging_assignments") != self.parent_plan.get("lodging_assignments"):
                failures.append("unrequested_lodging_change")
        return tuple(dict.fromkeys(failures))
