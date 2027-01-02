"""Generate the California map label index. Needs pyosmium only at build time.

The OSM labels describe locations, not legal entrances, parking or road access.
No address/person metadata, tags or geometry are shipped with the labels.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
from collections import defaultdict
from pathlib import Path

import osmium as osm
from scipy.spatial import cKDTree

from itinerary_system.product_app.map_search import normalize

# Searchable feature types, independent of tour itineraries and attraction IDs.
# None includes every named subtype.
TYPES = {
    "place": "city town village hamlet suburb neighbourhood locality quarter island islet",
    "tourism": None,
    "leisure": "park garden nature_reserve marina beach_resort amusement_arcade water_park stadium sports_centre golf_course dog_park ice_rink swimming_area recreation_ground",
    "boundary": "national_park protected_area",
    "natural": "wood beach peak bay cape hot_spring spring cliff cave_entrance valley waterfall arch glacier volcano lake",
    "amenity": "place_of_worship monastery theatre arts_centre fountain townhall cinema library public_bookcase marketplace food_court restaurant cafe fast_food ice_cream bar pub biergarten university college community_centre events_venue music_venue exhibition_centre parking ferry_terminal bus_station boat_rental planetarium",
    "historic": None,
    "railway": "station halt museum",
    "landuse": "forest recreation_ground vineyard cemetery",
    "shop": None,
    "craft": "winery brewery distillery",
    "waterway": "waterfall",
    "water": "lake reservoir lagoon",
    "aeroway": "aerodrome terminal",
    "highway": "trailhead rest_area services",
    "office": "visitor_information",
}


def _text(value):
    return " ".join((value or "").split())[:96].strip()


def _label(obj):
    tags = dict(obj.tags)
    name = _text(tags["name"])
    if not normalize(name) or tags.get("access") in ("no", "private"):
        return None
    if tags.get("tourism") == "information" and tags.get("information") in ("board", "map", "guidepost"):
        return None
    for tag, values in TYPES.items():
        kind = tags.get(tag)
        if not kind or (values and kind not in values.split()):
            continue
        if kind in ("no", "vacant", "closed", "yes", "disused", "abandoned", "proposed", "construction"):
            continue
        # A place can have only a script-specific name (e.g. zh-Hant),
        # or a generic Chinese name that differs from its zh-Hans spelling.
        aliases = dict.fromkeys(
            _text(value)
            for key, value in tags.items()
            if value != name
            and (
                key in ("short_name", "name:es", "alt_name", "name:en")
                or key.partition("-")[0] in ("name:zh", "alt_name:zh")
            )
        )
        return name, _text(kind).replace("_", " "), " ".join(aliases)
    return None


def _extract(pbf):
    def named(entities):
        return (
            osm.FileProcessor(pbf, entities)
            .with_filter(osm.filter.KeyFilter("name"))
            .with_filter(osm.filter.KeyFilter(*TYPES))
        )

    # Use the largest outer segment by node count as a representative for
    # multipolygons. Keep the relation's name even if that way is also named.
    outer = defaultdict(list)
    for relation in named(osm.osm.RELATION):
        if relation.tags.get("type") in ("multipolygon", "boundary") and (label := _label(relation)):
            for member in relation.members:
                if member.type == "w" and member.role in ("outer", ""):
                    outer[member.ref].append((relation.id, label))

    ways = {}
    for way in named(osm.osm.WAY):
        if label := _label(way):
            ways[way.id] = [label]
    areas = {}
    for way in osm.FileProcessor(pbf, osm.osm.WAY).with_filter(osm.filter.IdFilter(outer)):
        for rid, label in outer[way.id]:
            if rid not in areas or len(way.nodes) > areas[rid][0]:
                areas[rid] = len(way.nodes), way.id, label
    for _, wid, label in areas.values():
        ways.setdefault(wid, []).append(label)

    # A few boundary samples per feature bound memory without a planet-sized
    # node table. A result remains an approximate pin until the user checks it.
    refs = {}
    for way in osm.FileProcessor(pbf, osm.osm.WAY).with_filter(osm.filter.IdFilter(ways)):
        n = len(way.nodes)
        if n:
            stop = n - 1 if n > 1 and way.is_closed() else n
            refs[way.id] = tuple(way.nodes[i].ref for i in range(0, stop, math.ceil(n / 6)))
    ids = {k for sample in refs.values() for k in sample}
    xy = {
        n.id: (n.location.lon, n.location.lat)
        for n in osm.FileProcessor(pbf, osm.osm.NODE).with_filter(osm.filter.IdFilter(ids))
        if n.location.valid()
    }
    for n in named(osm.osm.NODE):
        if n.location.valid() and (label := _label(n)):
            yield *label, n.location.lon, n.location.lat
    for wid, sample in refs.items():
        coords = [xy[k] for k in sample if k in xy]
        if coords:
            lon, lat = (sum(axis) / len(coords) for axis in zip(*coords, strict=True))
            for label in ways[wid]:
                yield *label, lon, lat


_PLACES = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_gaz_place_06.txt"
_PLACES_SHA256 = "5b6b6d1c6c4be364b22b583e18157dc2a338bead635f6a5cd6627ca058b446cd"


def _communities(points, gazetteer):
    """Fill gaps for census-designated places without replacing mapped towns."""
    data = gazetteer.read_bytes()
    if hashlib.sha256(data).hexdigest() != _PLACES_SHA256:
        raise ValueError(f"Expected the California Places file from {_PLACES}")
    locations = defaultdict(list)
    for name, kind, _, x, y in points:
        if kind in {"city", "town", "village", "hamlet", "suburb", "neighbourhood", "locality", "quarter"}:
            locations[normalize(name)].append((x, y))
    for row in csv.DictReader(data.decode("utf-8").splitlines(), delimiter="|"):
        if not row["NAME"].endswith(" CDP"):
            continue
        name = row["NAME"].removesuffix(" CDP")
        x, y = float(row["INTPTLONG"]), float(row["INTPTLAT"])
        # A named town and its statistical area can have different centers.
        # Merge within ~20 km for label discovery only, never for road checks.
        if not any(math.hypot(0.8 * (lon - x), lat - y) < 0.18 for lon, lat in locations[normalize(name)]):
            yield name, "census community", "", x, y


def _index(points):
    # A nearby town distinguishes identically named places. It is not an address.
    towns = [(name, (0.8 * x, y)) for name, kind, _, x, y in points if kind in ("city", "town", "village")]
    tree = cKDTree([p for _, p in towns])
    nearest = tree.query([(0.8 * x, y) for _, _, _, x, y in points], distance_upper_bound=0.55)[1]
    for (name, kind, aliases, x, y), i in zip(points, nearest, strict=True):
        town = towns[i][0] if i < len(towns) and towns[i][0] != name else ""
        words = normalize(f"{name} {aliases} {town}")
        yield f"{words}\t{name}\t{kind}\t{town}\t{round(x * 100000)}\t{round(y * 100000)}\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extract", type=Path)
    parser.add_argument("--places", required=True, type=Path, help=_PLACES)
    parser.add_argument("--output", type=Path, default=Path("configs/product_poi_catalogs/california_statewide"))
    args = parser.parse_args()
    header = osm.FileProcessor(args.extract).header
    source = header.get("osmosis_replication_base_url")
    if source != "https://download.geofabrik.de/north-america/us/california-updates":
        parser.error("Expected the Geofabrik California extract")
    with args.extract.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    points = list(_extract(args.extract))
    communities = list(_communities(points, args.places))
    rows = sorted(set(_index(points + communities)))
    data = "".join(rows).encode()
    args.output.mkdir(parents=True, exist_ok=True)
    with (
        (args.output / "map-labels.tsv.gz").open("wb") as f,
        gzip.GzipFile(filename="", mode="wb", fileobj=f, mtime=0) as gz,
    ):
        gz.write(data)
    manifest = {
        "schema": "map-labels-v1",
        "source": "https://download.geofabrik.de/north-america/us/california.html",
        "attribution": "© OpenStreetMap contributors",
        "license": "https://opendatacommons.org/licenses/odbl/1-0/",
        "as_of": header.get("osmosis_replication_timestamp"),
        "extract_sha256": digest,
        "communities": {
            "source": _PLACES,
            "attribution": "U.S. Census Bureau, 2026 Gazetteer Files",
            "sha256": _PLACES_SHA256,
            "records": len(communities),
        },
        "records": len(rows),
        "tsv_sha256": hashlib.sha256(data).hexdigest(),
    }
    (args.output / "map-labels.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf8", newline="\n"
    )
    print(manifest)


if __name__ == "__main__":
    main()
