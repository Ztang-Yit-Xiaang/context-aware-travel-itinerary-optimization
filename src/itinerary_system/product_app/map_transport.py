"""Lossless road transport for the browser. Never change persisted route evidence."""

from __future__ import annotations

from typing import Any

import numpy as np

MAP_PROFILE = "application/json; profile=trip-map-v1"


def _encode_line(points: np.ndarray) -> dict:
    # Whole-trip verification compares every vertex with the hashed route
    # matrix. Use integer microdegrees only where the conversion is exact.
    scaled = np.rint(points * 1_000_000).astype(np.int64)
    if not np.array_equal(scaled / 1_000_000, points):
        return {"coordinates": points.tolist()}
    scaled[1:] -= scaled[:-1]
    if len(points) == 2:
        return {"deltas": scaled.ravel().tolist()}
    # Encoded polyline in GeoJSON order (longitude, latitude). A delta of at
    # most 360 degrees needs at most six five-bit groups after zigzag encoding.
    unsigned = (scaled << 1) ^ (scaled >> 63)
    groups = unsigned.reshape(-1, 1) >> np.arange(0, 30, 5)
    keep = groups != 0
    keep[:, 0] = True
    values = groups[keep]
    codes = (values & 31) + 32 * (values >= 32) + 63
    return {"lonlat6": codes.astype(np.uint8).tobytes().decode("ascii")}


def pack_map_lines(payload: dict[str, Any]) -> dict[str, Any]:
    """Copy only the paths to road features. Scope all sharing to this response."""
    lines: list[dict] = []
    indices: dict[bytes, int] = {}

    def line_index(coordinates, *, lat_first=False):
        points = np.asarray(coordinates, dtype=np.float64)
        if points.ndim != 2 or points.shape[1] != 2 or len(points) < 2 or not (np.abs(points) <= 180).all():
            return None
        if lat_first:
            points = points[:, ::-1]
        # A replan can reuse the same leg ID with a different road.
        key = points.tobytes()
        if key not in indices:
            indices[key] = len(lines)
            lines.append(_encode_line(points))
        return indices[key]

    def road(feature):
        geometry = feature.get("geometry") or {}
        if geometry.get("type") != "LineString":
            return feature
        index = line_index(geometry.get("coordinates"))
        if index is None:
            return feature
        return {**feature, "geometry": {"type": "LineString", "line_index": index}}

    def cell(row):
        index = line_index(row.get("geometry"), lat_first=True)
        return row if index is None else {**row, "geometry": {"line_index": index}}

    def plan(value):
        legs = value.get("validated_legs") or {}
        if not legs.get("features"):
            return value
        return {**value, "validated_legs": {**legs, "features": [road(f) for f in legs["features"]]}}

    def with_proposal(record):
        proposal = record.get("proposal") or {}
        if not proposal.get("geography_plan"):
            return record
        execution = proposal.get("runtime_execution") or {}
        bundle = execution.get("planning_bundle") or {}
        matrix = bundle.get("route_matrix") or {}
        if matrix.get("cells"):
            # Index the matrix independently. Even a single inconsistent
            # interior point must remain distinguishable to the verifier.
            matrix = {**matrix, "cells": [cell(row) for row in matrix["cells"]]}
            execution = {**execution, "planning_bundle": {**bundle, "route_matrix": matrix}}
            proposal = {**proposal, "runtime_execution": execution}
        return {**record, "proposal": {**proposal, "geography_plan": plan(proposal["geography_plan"])}}

    result = dict(with_proposal(payload))
    if result.get("session"):
        result["session"] = with_proposal(payload["session"])
    workspace = payload.get("workspace", payload)
    geography = workspace.get("geography") or {}
    if geography.get("plans"):
        packed = {**geography, "plans": [plan(p) for p in geography["plans"]]}
        if "workspace" in payload:
            result["workspace"] = {**workspace, "geography": packed}
        else:
            result["geography"] = packed
    if lines:
        result["map_lines_v1"] = lines
    return result
