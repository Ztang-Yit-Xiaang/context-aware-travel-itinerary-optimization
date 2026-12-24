"""Hash-bound edit routes. Registered matrices are immutable."""

from __future__ import annotations

import hashlib
import json
import math
import re
from copy import deepcopy
from dataclasses import fields
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

from ..routing import ROAD_ROUTE_CACHE_FILENAME, freeze_route_evidence_bundle
from ..routing.matrix import load_route_matrix_from_cache, validate_route_matrix
from ..routing.road_cache_builder import ROAD_ROUTE_CACHE_AUDIT_FILENAME, ROAD_ROUTE_REQUESTS_FILENAME
from .workspace import WorkspaceError

_MAP_STOP_NODE = re.compile(r"waypoint_[0-9a-f]{32}")


# The original pier and observatory lie outside the road provider's 350 m
# radius. Use trip_replanner's existing public parking approaches for new legs.
DRIVING_ACCESS = {
    "stearns_wharf": ((34.410121, -119.685609), (34.41433, -119.68766)),
    "griffith_observatory": ((34.119175, -118.300375), (34.120747, -118.296812)),
    # The terminal loop returns an access restriction. Use the economy lot.
    "los_angeles_international_airport": ((33.942502, -118.407858), (33.951264, -118.390012)),
}


# A road re-fetched for the same place may snap a few metres away; about 28 m, the same
# allowance trip_replanner gives a dated plan's access points.
ENDPOINT_TOLERANCE = 0.00025


def at_parking(node, coordinate):
    return all(abs(a - b) <= 0.00012 for a, b in zip(coordinate, DRIVING_ACCESS[node][1], strict=True))


def edit_route_evidence(base: dict[str, Any], cells: list[dict[str, Any]]) -> dict[str, Any]:
    """Bind directed road checks to an immutable registered matrix."""
    payload = {
        "schema_version": "product-edit-route-evidence-v1",
        "base_matrix_id": base["matrix_id"],
        "base_content_sha256": base["source_content_sha256"],
        "context_snapshot_id": base["context_snapshot_id"],
        "cells": json.loads(json.dumps(cells, allow_nan=False)),
    }
    digest = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()
    return {**payload, "content_hash": digest}


def apply_edit_route_evidence(base: dict[str, Any], evidence: dict[str, Any]) -> dict[str, Any]:
    from ..routing.matrix import RouteMatrixCell
    from .routing_runtime import valid_runtime_route_provenance
    from .trip_replanner import _crosses_big_sur

    if (
        not isinstance(evidence, dict)
        or not isinstance(evidence.get("cells"), list)
        or not 1 <= len(evidence["cells"]) <= 256
    ):
        raise WorkspaceError("route_edit_evidence_invalid", 409)
    try:
        expected = edit_route_evidence(base, evidence["cells"])
    except (ValueError, TypeError) as exc:
        raise WorkspaceError("route_edit_evidence_invalid", 409) from exc
    if evidence != expected or not evidence["cells"]:
        raise WorkspaceError("route_edit_evidence_invalid", 409)
    original = {(row["origin_id"], row["destination_id"]): row for row in base["cells"]}
    # Where each place's checked roads begin and end in the registered matrix.
    known_points: dict[str, list[Any]] = {}
    for row in base["cells"]:
        if len(row.get("geometry") or ()) >= 2:
            known_points.setdefault(row["origin_id"], []).append(row["geometry"][0])
            known_points.setdefault(row["destination_id"], []).append(row["geometry"][-1])
    pairs = set()
    rerouted = set()
    nodes = set(base["entity_ids"])
    for row in evidence["cells"]:
        try:
            if not isinstance(row, dict) or any(
                type(row.get(k)) not in {int, float} for k in ("distance_m", "duration_s")
            ):
                raise ValueError("invalid road values")
            if set(row) != {field.name for field in fields(RouteMatrixCell)}:
                raise ValueError("incomplete road evidence")
            cell = RouteMatrixCell(**row)
            pair = cell.origin_id, cell.destination_id
            avoids_big_sur = not _crosses_big_sur(cell.geometry)
            cell.require_publication_eligible()
            if (
                pair in pairs
                or pair != (row["origin_id"], row["destination_id"])
                or cell.route_leg_id != f"leg_{cell.origin_id}_{cell.destination_id}"
                or not isinstance(row["query_hash"], str)
                or re.fullmatch(r"[0-9a-f]{64}", row["query_hash"]) is None
                # A stop placed on the map is a new road endpoint; every other node must exist.
                or any(node not in nodes and _MAP_STOP_NODE.fullmatch(node) is None for node in pair)
                or row.get("road_validated") is not True
                or row.get("fallback_used") is not False
                or cell.context_snapshot_id != base["context_snapshot_id"]
                or not valid_runtime_route_provenance(cell, allow_detours=True)
                or len(cell.geometry) < 2
                or any(
                    len(point) != 2
                    or any(
                        isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in point
                    )
                    or not (-90 <= point[0] <= 90 and -180 <= point[1] <= 180)
                    for point in cell.geometry
                )
            ):
                raise ValueError("invalid additive road")
            if pair in original and (
                len(original[pair].get("geometry") or ()) < 2
                or (avoids_big_sur and _crosses_big_sur(original[pair]["geometry"]))
            ):
                # A whole-trip plan keeps road-table times without a road for pairs it
                # did not drive, and a plan that avoids Big Sur replaces a registered
                # road through the corridor with a checked road outside it. Either way the
                # new road must still start and end where the plan's places are.
                old = original[pair].get("geometry") or ()
                for i, node in ((0, pair[0]), (-1, pair[1])):
                    expected = [old[i]] if len(old) >= 2 else known_points.get(node, ())
                    if (
                        expected
                        and not any(math.dist(cell.geometry[i], point) <= ENDPOINT_TOLERANCE for point in expected)
                        and not (node in DRIVING_ACCESS and at_parking(node, cell.geometry[i]))
                    ):
                        raise ValueError("replacement road moved an endpoint")
                rerouted.add(pair)
            elif pair in original:
                # A registered leg may only change in a derived matrix for
                # the exact original entrances with checked replacement access.
                old = original[pair]["geometry"]
                corrected = False
                for i, node in ((0, pair[0]), (-1, pair[1])):
                    if tuple(cell.geometry[i]) == tuple(old[i]):
                        continue
                    if (
                        node not in DRIVING_ACCESS
                        or tuple(old[i]) != DRIVING_ACCESS[node][0]
                        or not at_parking(node, cell.geometry[i])
                    ):
                        raise ValueError("registered route conflict")
                    corrected = True
                if not corrected:
                    raise ValueError("registered route conflict")
                rerouted.add(pair)
            pairs.add(pair)
        except (ValueError, TypeError, KeyError) as exc:
            raise WorkspaceError("route_edit_evidence_invalid", 409) from exc
    digest = evidence["content_hash"]
    # A map stop is a new road endpoint; list it so the entity index covers every cell.
    added_nodes = [
        node for row in evidence["cells"] for node in (row["origin_id"], row["destination_id"]) if node not in nodes
    ]
    return {
        **base,
        "entity_ids": [*base["entity_ids"], *dict.fromkeys(added_nodes)],
        "cells": [
            *(row for pair, row in original.items() if pair not in rerouted),
            *deepcopy(evidence["cells"]),
        ],
        "matrix_id": "route_matrix_edit_" + digest[:16],
        "source_bundle_id": "route_bundle_edit_" + digest[:16],
        "source_content_sha256": digest,
    }


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _contained(root: Path, relative: str) -> Path:
    candidate = (root / relative).resolve()
    if Path(relative).is_absolute() or not candidate.is_relative_to(root.resolve()):
        raise ValueError("route_delta_path_not_contained")
    return candidate


def configured_route_matrix(
    root: Path, run_id: str, base: dict[str, Any], *, shared_geometry: bool = False
) -> dict[str, Any]:
    registry_path = root / "configs/product_route_delta.json"
    if not registry_path.is_file():
        return base
    try:
        registry = json.loads(registry_path.read_text(encoding="utf-8"))
        if (
            set(registry) != {"schema_version", "run_id", "descriptor_path", "descriptor_sha256"}
            or registry["schema_version"] != "product-route-delta-registration-v1"
        ):
            raise ValueError("route_delta_registration_invalid")
        if registry["run_id"] != run_id:
            return base
        descriptor_path = _contained(root, registry["descriptor_path"])
        return load_frozen_route_delta(
            root, descriptor_path, registry["descriptor_sha256"], base, shared_geometry=shared_geometry
        )
    except (OSError, ValueError, TypeError, KeyError) as exc:
        raise WorkspaceError("route_delta_evidence_invalid", 409) from exc


# Cache only successful audits of identical public inputs. Rehash every file,
# including the provenance and cache audit CSV, on each workspace load.
@lru_cache(maxsize=1)
def _checked_freeze(directory, expected_count, days, generated_at, bundle_id, hashes):
    audit = freeze_route_evidence_bundle(
        directory,
        provider_provenance_path=directory / "source-provenance.json",
        expected_request_count=expected_count,
        max_cache_age_days=days,
        as_of=datetime.fromisoformat(generated_at),
        write=False,
    )
    if not audit.publication_ready or audit.bundle_id != bundle_id or audit.artifact_hashes != dict(hashes):
        raise ValueError("route_delta_freeze_mismatch")


@lru_cache(maxsize=1)
def _decoded_roads(path: Path, context: str, bundle_id: str, source_hash: str):
    return load_route_matrix_from_cache(
        path, context, source_bundle_id=bundle_id, expected_source_sha256=source_hash, share_points=True
    )


def load_frozen_route_delta(
    root: Path, descriptor_path: Path, expected_hash: str, base: dict[str, Any], *, shared_geometry: bool = False
) -> dict[str, Any]:
    if _sha256(descriptor_path) != expected_hash:
        raise ValueError("route_delta_descriptor_hash_mismatch")
    descriptor = json.loads(descriptor_path.read_text(encoding="utf-8"))
    if descriptor.get("schema_version") != "product-route-delta-v1" or descriptor.get("publication_ready") is not True:
        raise ValueError("route_delta_descriptor_invalid")
    base_path = _contained(root, descriptor["base_matrix_path"])
    if (
        _sha256(base_path) != descriptor["base_matrix_sha256"]
        or json.loads(base_path.read_text(encoding="utf-8")) != base
    ):
        raise ValueError("route_delta_base_hash_mismatch")
    if (
        descriptor["base_matrix_id"] != base["matrix_id"]
        or descriptor["context_snapshot_id"] != base["context_snapshot_id"]
    ):
        raise ValueError("route_delta_context_mismatch")
    directory = descriptor_path.parent
    for filename, field in (
        ("route_evidence_bundle_manifest.json", "delta_manifest_sha256"),
        ("routing/production_validated_route_matrix.csv", "delta_matrix_sha256"),
        ("provider_calls.json", "provider_calls_sha256"),
        ("raw_response.json", "raw_response_sha256"),
        ("runtime_witness.json", "runtime_witness_sha256"),
        ("exact_inputs.json", "exact_inputs_sha256"),
    ):
        if _sha256(directory / filename) != descriptor[field]:
            raise ValueError("route_delta_artifact_hash_mismatch")
    saved = json.loads((directory / "route_evidence_bundle_manifest.json").read_text(encoding="utf-8"))
    # Recheck the recorded freeze instant, not today's time: historical cells
    # retain their original evidence age and are never relabeled as fresh.
    hashes = {
        "cache_audit": _sha256(directory / ROAD_ROUTE_CACHE_AUDIT_FILENAME),
        "provider_provenance": _sha256(directory / "source-provenance.json"),
        "requests": _sha256(directory / ROAD_ROUTE_REQUESTS_FILENAME),
        "validated_cache": _sha256(directory / ROAD_ROUTE_CACHE_FILENAME),
    }
    if hashes != saved["artifact_hashes"]:
        raise ValueError("route_delta_freeze_mismatch")
    _checked_freeze(
        directory,
        len(descriptor["directed_pairs"]),
        saved["max_allowed_cache_age_days"],
        saved["generated_at"],
        descriptor["delta_bundle_id"],
        tuple(hashes.items()),
    )
    matrix = _decoded_roads(
        directory / ROAD_ROUTE_CACHE_FILENAME,
        base["context_snapshot_id"],
        descriptor["delta_bundle_id"],
        hashes["validated_cache"],
    )
    pairs = {tuple(pair) for pair in descriptor["directed_pairs"]}
    if matrix.matrix_id != descriptor["delta_matrix_id"] or set(matrix.cells) != pairs:
        raise ValueError("route_delta_pair_or_matrix_mismatch")
    if not validate_route_matrix(
        matrix, required_sequences=list(pairs), require_publication_ready=True
    ).publication_ready:
        raise ValueError("route_delta_matrix_ineligible")
    old_pairs = {(cell["origin_id"], cell["destination_id"]) for cell in base["cells"]}
    if old_pairs & pairs:
        raise ValueError("route_delta_must_not_replace_base_cells")
    combined = deepcopy(
        base,
        {
            id(row["geometry"]): [point.copy() for point in row["geometry"]]
            for row in base["cells"]
            if row.get("geometry") and isinstance(row["geometry"][0], list)
        },
    )
    # Each workspace owns the rows. Compilers can reuse the immutable point
    # tuples directly. Standalone evidence records keep their JSON list shape.
    for cell in matrix.cells.values():
        row = {field.name: getattr(cell, field.name) for field in fields(cell)}
        if not shared_geometry:
            row["geometry"] = [list(point) for point in cell.geometry]
        combined["cells"].append(row)
    combined["entity_ids"] = sorted(set(base["entity_ids"]) | set(matrix.entity_ids))
    combined["matrix_id"] = f"route_matrix_delta_{expected_hash[:16]}"
    combined["source_bundle_id"] = f"route_bundle_composite_{expected_hash[:16]}"
    # This is the actual immutable descriptor hash, not an invented cache hash.
    combined["source_content_sha256"] = expected_hash
    return combined
