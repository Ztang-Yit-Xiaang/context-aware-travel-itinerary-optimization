"""Offline place search. Labels and mapped park entries still require road checks."""

from __future__ import annotations

import gzip
import hashlib
import json
import re
import unicodedata
import zlib
from functools import lru_cache
from heapq import nsmallest
from pathlib import Path
from threading import Lock


def normalize(text: str) -> str:
    value = unicodedata.normalize("NFKD", text.casefold())
    return " ".join(re.findall(r"[^\W_]+", "".join(c for c in value if not unicodedata.combining(c))))


_INDEX_DIR = "configs/product_poi_catalogs/california_statewide"
_GUARD = Lock()
_MAX_BYTES = 40 * 1024 * 1024
_TOWNS = {"city", "town", "village", "census community"}
_PARKS = {"park", "national park", "protected area", "nature reserve"}
_WOODS = {"wood", "forest"} | _PARKS


class MapIndexError(ValueError):
    """Search is unavailable. A direct map click still works."""


@lru_cache(maxsize=1)
def _index(directory: Path) -> bytes:
    # Only the immutable public labels are shared across workspaces. Don't
    # retain search phrases or allocate a Python object per landmark.
    try:
        manifest = json.loads((directory / "map-labels.json").read_bytes())
        with gzip.open(directory / "map-labels.tsv.gz") as f:
            data = f.read(_MAX_BYTES + 1)
        if (
            len(data) <= _MAX_BYTES
            and manifest.get("schema") == "map-labels-v1"
            and hashlib.sha256(data).hexdigest() == manifest.get("tsv_sha256")
            and data.count(b"\n") == manifest.get("records")
        ):
            return data
    except (OSError, EOFError, zlib.error, ValueError, AttributeError) as exc:
        raise MapIndexError from exc
    raise MapIndexError


_PARK_CODES = {
    "SP": "State Park",
    "SB": "State Beach",
    "SHP": "State Historic Park",
    "SRA": "State Recreation Area",
    "SNR": "State Natural Reserve",
    "SVRA": "State Vehicular Recreation Area",
}


@lru_cache(maxsize=1)
def _entries(directory: Path):
    # Keep the source file unchanged. Expand GIS abbreviations only for display.
    raw = (directory / "park-entries.geojson").read_bytes()
    if hashlib.sha256(raw).hexdigest() != "e9000f4d4279f68b525d77a8f05718fb7169f317dc1c967fc94d0ea2d69fcf27":
        raise MapIndexError
    points = []
    for f in json.loads(raw)["features"]:
        props = f["properties"]
        base, _, code = props["PARK_NAME"].rpartition(" ")
        if code not in _PARK_CODES:
            continue
        name = f"{base} {_PARK_CODES[code]}"
        lon, lat = f["geometry"]["coordinates"]
        city = props["City"] or ""
        points.append((normalize(name + " " + code + " " + city), name, city, lon, lat))
    return tuple(points)


def _matches(data: bytes, entries: tuple, text: str):
    terms = text.split()
    # OSM labels woods and protected areas in several ways.
    forest = len(terms) > 1 and terms[-1] in ("forest", "forests")
    if forest:
        terms.pop()
    for field, name, city, lon, lat in entries:
        if forest and not name.endswith(("State Park", "State Natural Reserve")):
            continue
        if all(word in field for word in terms) and any(word in normalize(name) for word in terms):
            rank = (normalize(name) != text, 0, len(name), name)
            yield rank, name, "Park entry", city, lon, lat, "California State Parks"

    # Scan for a literal in C. Only decode matching rows, never cache queries.
    words = [word.encode() for word in terms]
    needle = max(words, key=len)
    start = 0
    while (at := data.find(needle, start)) >= 0:
        left = data.rfind(b"\n", 0, at) + 1
        start = data.index(b"\n", at) + 1
        row = data[left : start - 1]
        field = row.partition(b"\t")[0]
        if not all(word in field for word in words):
            continue
        _, name, kind, near, lon, lat = row.decode().split("\t")
        label = normalize(name)
        if forest and kind not in _WOODS and label != text:
            continue
        # Qualifying by town must not match every POI in it.
        if near and not any(word in label for word in terms) and all(word in normalize(near) for word in terms):
            continue
        rank = (
            label != text,
            1,
            forest and kind not in {"national park", "protected area", "nature reserve"},
            " " + text + " " not in " " + label + " ",
            not label.startswith(text),
            not all(word in label for word in terms),
            kind not in _TOWNS | _PARKS,
            kind == "census community",
            len(label),
            name,
        )
        source = "OpenStreetMap"
        if kind == "census community":
            kind, source = "community", "U.S. Census Bureau"
        yield rank, name, kind, near, int(lon) / 100000, int(lat) / 100000, source


def _catalog_matches(root: Path, text: str) -> list[dict]:
    # A short name can be the canonical alias of a museum in Explore.
    from .california_places import BRIEF_ALIASES
    from .interest_regions import load_exploration_catalog

    keys = {key for key, aliases in BRIEF_ALIASES.items() if any(normalize(a) == text for a in aliases)}
    if not keys:
        return []
    try:
        inventory, _ = load_exploration_catalog(root)
    except (OSError, ValueError) as exc:
        raise MapIndexError from exc
    return [
        {"name": item["name"], "kind": "Explore", "source": "Explore", "near": "", **item["display_coordinate"]}
        for item in inventory
        if item["place_id"] in keys
    ]


def map_query(query: str) -> str:
    """Share query normalization between the editor and Copilot."""
    # A generic redwood forest query is a category, not a single park.
    if re.fullmatch(r"[红紅][木杉]森?林", query.strip()):
        return "redwood forest"
    return normalize(re.sub(r"(?:,\s*(?:ca|california)|\s+ca)(?:,\s*usa)?\s*$", "", query, flags=re.I))


def search_map(root: Path, query: str) -> list[dict]:
    """Return label locations only. The snap and draft APIs still evaluate the pin."""
    text = map_query(query)
    if len(text.replace(" ", "")) < 2:
        return []
    try:
        with _GUARD:
            data = _index(root / _INDEX_DIR)
            entries = _entries(root / _INDEX_DIR)
    except OSError as exc:
        raise MapIndexError from exc
    results = _catalog_matches(root, text)
    # Adjacent OSM areas and nodes can describe the same venue. Don't hide
    # other towns with the same name, or a choice of distinct destinations.
    for _, name, kind, near, lon, lat, source in nsmallest(60, _matches(data, entries, text)):
        if any(
            r["name"] == name
            and (
                (source == "OpenStreetMap" and r["source"] == "California State Parks")
                or (abs(lon - r["longitude"]) < 0.006 and abs(lat - r["latitude"]) < 0.006)
            )
            for r in results
        ):
            continue
        results.append({"name": name, "kind": kind, "near": near, "source": source, "longitude": lon, "latitude": lat})
        if len(results) == 8:
            break
    return results
