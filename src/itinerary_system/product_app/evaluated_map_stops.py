"""Evaluate stops a traveler placed on the map, using the router evidence they were confirmed with.

A confirmed map stop names its day, its insertion slot (the accepted-plan leg it splits) and the two
road legs the router checked for it. This module inserts each stop into that slot, adds those legs to
the route matrix as additive evidence, and lets the independent plan evaluator judge the result. No
weather or opening-hours data exists for an arbitrary point, so the stop carries none: the evaluation
reports its weather as unknown instead of inventing a value.
"""

from __future__ import annotations

from dataclasses import fields, replace
from types import SimpleNamespace
from typing import Any

from ..evaluation import PlanEvaluator
from ..evaluation.plan_evaluator import PlanEvaluatorConfig
from ..plans.diff import PlanDiffBuilder
from ..research_artifacts import PlanArtifactV2, PlannerRun, stable_content_hash
from ..routing import RouteMatrix
from ..routing.matrix import RouteMatrixCell
from .evaluated_stop_edits import EvaluatedStopEditArtifacts, _ordered_stop_ids, _required_cell, _route_legs
from .island_excursion import EXCURSION, PORT
from .workspace import WorkspaceError, WorkspaceStore

MAP_STOP_OPERATIONS = frozenset(WorkspaceStore.CONFIRMED_MAP_OPERATIONS)
MAP_COMPATIBLE_EDITS = frozenset({"replace_nearby", "remove_stop"})
METHOD_ID = "typed_map_stop_insertion_v1"


def resolve_map_stops(operations: tuple[dict[str, Any], ...]) -> dict[str, dict[str, Any]]:
    """Return each map stop's final confirmed parameters, after any relocation, in draft order."""

    if not operations or any(row["type"] not in MAP_STOP_OPERATIONS for row in operations):
        raise WorkspaceError("map_stop_requires_separate_draft", 409)
    rows = tuple(
        SimpleNamespace(
            type=row["type"],
            source=row.get("source"),
            target=row["target"],
            parameters=row["parameters"],
            evidence_refs=tuple(row.get("evidence_refs") or ()),
        )
        for row in operations
    )
    stops = WorkspaceStore.reduce_confirmed_map_draft(rows)
    if not stops:
        raise WorkspaceError("map_stop_requires_separate_draft", 409)
    return stops


def map_stop_route_cells(stops: dict[str, dict[str, Any]], context_snapshot_id: str) -> list[dict[str, Any]]:
    """Turn each stop's two router-checked legs into additive route matrix cells."""

    names = {field.name for field in fields(RouteMatrixCell)}
    rows: list[dict[str, Any]] = []
    for waypoint_id, parameters in stops.items():
        insertion = parameters["insertion"]
        expected = {
            (insertion["predecessor_id"], waypoint_id),
            (waypoint_id, insertion["successor_id"]),
        }
        legs = parameters.get("affected_route_legs") or []
        if {(leg.get("origin_id"), leg.get("destination_id")) for leg in legs} != expected or len(legs) != 2:
            raise WorkspaceError("map_stop_route_evidence_invalid", 409)
        for leg in legs:
            geometry = leg.get("geometry") or {}
            coordinates = geometry.get("coordinates") if isinstance(geometry, dict) else None
            if geometry.get("type") != "LineString" or not isinstance(coordinates, list) or len(coordinates) < 2:
                raise WorkspaceError("map_stop_route_evidence_invalid", 409)
            row = {
                "origin_id": leg["origin_id"],
                "destination_id": leg["destination_id"],
                "distance_m": leg.get("distance_m"),
                "duration_s": leg.get("duration_s"),
                "route_leg_id": f"leg_{leg['origin_id']}_{leg['destination_id']}",
                "road_validated": leg.get("road_validated"),
                "fallback_used": leg.get("fallback_used"),
                "provider": leg.get("provider"),
                "query_hash": leg.get("query_hash"),
                "context_snapshot_id": context_snapshot_id,
                # Stored legs are GeoJSON (longitude, latitude); matrix cells are (latitude, longitude).
                "geometry": [[point[1], point[0]] for point in coordinates],
                "routing_profile": "driving",
                "routing_status": leg.get("routing_status"),
                "geometry_source": leg.get("geometry_source"),
                "distance_source": leg.get("distance_source"),
                "duration_source": leg.get("duration_source"),
                "fallback_reason": None,
            }
            if set(row) != names:
                raise WorkspaceError("map_stop_route_evidence_invalid", 409)
            rows.append(row)
    return rows


def _visit_minutes(parameters: dict[str, Any]) -> int:
    # Whole minutes, like every other stop: later duration edits check the type.
    duration = parameters.get("duration")
    if duration is None:
        # A route-only waypoint is passed through, not visited.
        return 0
    for key in ("preferred_minutes", "minimum_minutes", "maximum_minutes"):
        value = duration.get(key)
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    raise WorkspaceError("map_stop_duration_invalid", 409)


class EvaluatedMapStopCompiler:
    """Insert confirmed map stops into their slots and evaluate the whole child plan."""

    def __init__(
        self,
        *,
        parent: PlanArtifactV2,
        route_matrix: RouteMatrix,
        start_anchor_by_day: dict[int, str],
        end_anchor_by_day: dict[int, str],
        max_day_minutes: float,
        default_visit_minutes: float,
        daily_limits: dict[str, Any] | None = None,
    ) -> None:
        self._parent = parent
        self._route_matrix = route_matrix
        self._start_anchors = dict(start_anchor_by_day)
        self._end_anchors = dict(end_anchor_by_day)
        self._config = PlanEvaluatorConfig(
            strict_routes=True,
            max_day_minutes=max_day_minutes,
            default_visit_minutes=default_visit_minutes,
            start_anchor_by_day=dict(start_anchor_by_day),
            end_anchor_by_day=dict(end_anchor_by_day),
            require_lodging_assignments=bool(parent.lodging_assignments),
            # The accepted plan's daily limits (daily_limits.py); none for a plan without them.
            **(daily_limits or {}),
        )

    def ordered_visits(self, stops, replacements, removals):
        """Resolve each action against its original slot before requesting new connecting roads."""
        parent_order = _ordered_stop_ids(self._parent)
        existing = {stop_id for ids in parent_order.values() for stop_id in ids}
        before = {}
        swaps = {target: row["poi_id"] for target, row in replacements.items()}
        for waypoint_id, parameters in stops.items():
            day = parameters["day"]
            insertion = parameters["insertion"]
            if waypoint_id in existing or day not in parent_order:
                raise WorkspaceError("map_stop_insertion_slot_stale", 409)
            path = [self._start_anchors.get(day), *parent_order[day], self._end_anchors.get(day)]
            path = [value for value in path if value]
            a, b = insertion["predecessor_id"], insertion["successor_id"]
            leg = insertion["route_leg_id"]
            if leg.startswith("swap_visit__"):
                target = leg.removeprefix("swap_visit__")
                if target in removals:
                    raise WorkspaceError("draft_conflicts_with_removal", 409)
                if target in swaps or (a, target, b) not in zip(path, path[1:], path[2:], strict=False):
                    raise WorkspaceError("map_stop_insertion_slot_stale", 409)
                swaps[target] = waypoint_id
            elif (a, b) in zip(path, path[1:], strict=False):
                visits = before.setdefault((day, b), [])
                if any(stops[other]["snapped_coordinate"] == parameters["snapped_coordinate"] for other in visits):
                    raise WorkspaceError("map_stops_share_insertion_slot", 409)
                visits.append(waypoint_id)
            else:
                raise WorkspaceError("map_stop_insertion_slot_stale", 409)
        ordered = {}
        for day, ids in parent_order.items():
            rebuilt = []
            for stop_id in ids:
                rebuilt.extend(before.get((day, stop_id), []))
                if stop_id not in removals:
                    rebuilt.append(swaps.get(stop_id, stop_id))
            rebuilt.extend(before.get((day, self._end_anchors.get(day)), []))
            ordered[day] = rebuilt
        return ordered

    def compile(
        self,
        operations: tuple[dict[str, Any], ...],
        stops: dict[str, dict[str, Any]],
        replacements: dict[str, dict[str, Any]],
        ordered: dict[int, list[str]],
        parent_matrix: RouteMatrix,
    ) -> EvaluatedStopEditArtifacts:
        parent_order = _ordered_stop_ids(self._parent)

        affected_days = {day for day in ordered if ordered[day] != parent_order[day]}
        records = {
            str(stop.get("stop_id") or stop.get("poi_id") or ""): dict(stop) for stop in self._parent.selected_stops
        }
        for target, candidate in replacements.items():
            previous = records[target]
            records[candidate["poi_id"]] = {
                **candidate,
                "day": previous["day"],
                "lodging_id": previous.get("lodging_id", ""),
            }
        for waypoint_id, parameters in stops.items():
            day = parameters["day"]
            snapped = parameters["snapped_coordinate"]
            records[waypoint_id] = {
                "poi_id": waypoint_id,
                "attraction_name": parameters["name"],
                "day": day,
                "itinerary_role": parameters["role"],
                "itinerary_role_source": "user_declared_itinerary_role",
                "latitude": float(snapped["latitude"]),
                "longitude": float(snapped["longitude"]),
                "lodging_id": self._parent.lodging_assignments.get(str(day), ""),
                "source_list": "confirmed_map_interaction",
                "visit_duration_minutes": _visit_minutes(parameters),
                "visit_duration_rule": parameters.get("duration"),
                # No saved weather, closure or opening-hours context exists for a map point.
                "road_access": {
                    "status": "road_snap_only",
                    "snap_preview_id": parameters["snap_preview_id"],
                    "raw_coordinate": parameters["raw_coordinate"],
                },
            }
            raw = parameters["raw_coordinate"]
            if (
                parameters["name"] == "Channel Islands · Ventura Harbor ferry"
                and (raw["longitude"], raw["latitude"]) == PORT
                and _visit_minutes(parameters) == EXCURSION["planning_minutes"]
            ):
                records[waypoint_id]["excursion"] = EXCURSION
        selected_stops: list[dict[str, Any]] = []
        for day, stop_ids in sorted(ordered.items()):
            for stop_order, stop_id in enumerate(stop_ids, start=1):
                stop = records[stop_id]
                if day in affected_days:
                    stop = {**stop, "stop_order": stop_order}
                    for alias in ("order", "route_sequence_index", "visit_order"):
                        if alias in stop:
                            stop[alias] = stop_order
                selected_stops.append(stop)

        if sum(bool(stop.get("excursion")) for stop in selected_stops) > 1:
            raise WorkspaceError("island_excursion_duplicate", 422)

        semantic_operations = tuple(
            {"type": row["type"], "target": row["target"], "parameters": dict(row["parameters"])} for row in operations
        )
        request_seed = {
            "parent_plan_id": self._parent.plan_id,
            "parent_content_hash": self._parent.content_hash,
            "route_matrix_id": self._route_matrix.matrix_id,
            "operations": semantic_operations,
            "method": METHOD_ID,
        }
        request_hash = stable_content_hash(request_seed)
        source_request_id = f"w4r_map_{request_hash}"
        source_run_id = f"w4r_map_run_{request_hash}"
        child_plan_id = f"plan_{stable_content_hash({**request_seed, 'source_run_id': source_run_id})}"
        route_ids = dict(self._parent.route_ids_by_day)
        for day in affected_days:
            route_ids[day] = self._route_id(day, ordered[day])
        child = replace(
            self._parent,
            plan_id=child_plan_id,
            parent_plan_id=self._parent.plan_id,
            source_run_id=source_run_id,
            planning_request_id=source_request_id,
            selected_stops=tuple(selected_stops),
            day_assignments={stop_id: day for day, stop_ids in ordered.items() for stop_id in stop_ids},
            sequence=tuple(stop_id for _, stop_ids in sorted(ordered.items()) for stop_id in stop_ids),
            ordered_days=tuple({"day": day, "stop_ids": tuple(stop_ids)} for day, stop_ids in sorted(ordered.items())),
            route_ids_by_day=route_ids,
            modeled_metrics={"selected_attractions": float(len(selected_stops))},
            context_exposure_components={},
            change_components={},
            certificate_id=None,
            created_at="",
        )
        planner_run = PlannerRun(
            run_id=source_run_id,
            parent_run_id=self._parent.source_run_id or None,
            planning_request_id=source_request_id,
            catalog_snapshot_id=child.catalog_snapshot_id,
            context_snapshot_id=child.context_snapshot_id,
            planner_specification_id=METHOD_ID,
            method_requested=METHOD_ID,
            method_executed=METHOD_ID,
            execution_status="COMPLETED",
            solver_certification="FEASIBILITY_CERTIFIED",
            solver_backend="independent_plan_evaluator",
            result_plan_id=child.plan_id,
        )
        try:
            diff = PlanDiffBuilder(default_visit_minutes=self._config.default_visit_minutes).diff(self._parent, child)
        except ValueError as error:
            # A stop record the plan diff refuses is a refused preview, never a server error.
            raise WorkspaceError("draft_pipeline_diff_invalid", 409) from error
        if not diff.added_stops:
            raise WorkspaceError("draft_pipeline_diff_invalid", 409)
        certificate = PlanEvaluator(
            route_matrix=self._route_matrix,
            planner_runs={source_run_id: planner_run},
            config=self._config,
            reference_plan=self._parent,
        ).evaluate_final_plan(child, planner_run=planner_run)
        return EvaluatedStopEditArtifacts(
            source_request_id=source_request_id,
            child_plan=child,
            diff=diff,
            certificate=certificate,
            planner_run=planner_run,
            parent_route_legs=_route_legs(self._parent, parent_matrix, self._start_anchors, self._end_anchors),
            route_legs=_route_legs(child, self._route_matrix, self._start_anchors, self._end_anchors),
        )

    def _route_id(self, day: int, stop_ids: list[str]) -> str:
        sequence = [value for value in (self._start_anchors.get(day), *stop_ids, self._end_anchors.get(day)) if value]
        query_hashes = [
            _required_cell(self._route_matrix, origin, destination).query_hash
            for origin, destination in zip(sequence, sequence[1:], strict=False)
            if origin != destination
        ]
        return "route_w4r_" + stable_content_hash(
            {"day": day, "stops": stop_ids, "matrix_id": self._route_matrix.matrix_id, "query_hashes": query_hashes}
        )
