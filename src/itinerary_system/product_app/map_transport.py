"""Optional browser-only representation. Never used for road evidence or persistence."""

from __future__ import annotations

from typing import Any

import numpy as np
from shapely import LineString

MAP_PROFILE = "application/json; profile=trip-map-v1"


def _display_line(points: np.ndarray) -> dict[str, list]:
    # Less than three metres in California. Retain both original road endpoints
    # (also used by the directions export), even on loops and zero-length legs.
    line = LineString(points).simplify(0.000025, preserve_topology=False)
    display = np.asarray(line.coords)
    if len(display) < 2 or not np.array_equal(display[[0, -1]], points[[0, -1]]):
        display = points
    scaled = np.rint(display * 1_000_000).astype(np.int64)
    if not np.array_equal(scaled / 1_000_000, display):
        return {"coordinates": display.tolist()}
    scaled[1:] -= scaled[:-1]
    return {"deltas": scaled.ravel().tolist()}


def pack_map_lines(payload: dict[str, Any]) -> dict[str, Any]:
    """Copy only the paths to road features. Scope all sharing to this response."""
    lines: list[dict] = []
    indices: dict[bytes, int] = {}

    def road(feature):
        geometry = feature.get("geometry") or {}
        if geometry.get("type") != "LineString":
            return feature
        points = np.asarray(geometry.get("coordinates"), dtype=np.float64)
        if points.ndim != 2 or points.shape[1] != 2 or len(points) < 2 or not np.isfinite(points).all():
            return feature
        # A replan can reuse the same leg ID with a different road.
        key = points.tobytes()
        if key not in indices:
            indices[key] = len(lines)
            lines.append(_display_line(points))
        return {**feature, "geometry": {"type": "LineString", "line_index": indices[key]}}

    def plan(value):
        legs = value.get("validated_legs") or {}
        if not legs.get("features"):
            return value
        return {**value, "validated_legs": {**legs, "features": [road(f) for f in legs["features"]]}}

    def with_proposal(record):
        proposal = record.get("proposal") or {}
        if not proposal.get("geography_plan"):
            return record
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
