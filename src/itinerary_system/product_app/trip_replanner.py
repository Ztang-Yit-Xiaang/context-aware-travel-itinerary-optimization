"""Road-backed whole-trip planning with immutable evidence and independent evaluation."""

from __future__ import annotations

import hashlib
import json
import math
import os
import struct
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import fields, replace
from datetime import UTC, datetime
from itertools import batched, pairwise
from pathlib import Path

from ..blueprint_core import SOCIAL_MUST_GO_PLACES
from ..daily_limits import rest_days
from ..evaluation import PlanEvaluator, PlanEvaluatorConfig
from ..plans.diff import PlanDiffBuilder
from ..research_artifacts import PlanArtifactV2, PlannerRun, stable_content_hash
from ..routing import RouteLegRequest, RouteMatrix, RouteMatrixCell, RouteMatrixRequest
from .california_places import (
    BIXBY,
    CATALOG_VERSION,
    CITY_ANCHORS,
    CITY_VISITS,
    COAST_VISITS,
    DATED_ACCESS_POINTS,
    GRANT_GROVE_DISPLAY,
    GRANT_GROVE_NAME,
    INDOOR_VISITS,
    INLAND,
    OPEN_DAY_STOPS,
    PARKING,
    POINT_LOBOS,
    REDWOOD_TRAILHEAD,
    SF_ACADEMY,
)
from .candidate_discovery import _haversine_m
from .island_excursion import CHANNEL_ISLANDS, CHANNEL_URLS, EXCURSION, NOTICE, PORT
from .official_travel import OFFICIAL_URLS, REDWOOD_URLS, VISITOR_ACCESS_URLS, read_official_sources
from .official_visit_hours import (
    VISIT_SOURCES,
    california_visit_access,
)
from .ors_runtime import ORSRuntimeRoutingService
from .persistence import LocalStateLayout
from .routing_runtime import RuntimeRoutingError, RuntimeRoutingService, route_endpoint_matches_snap
from .trip_planning import (
    STOPS_PER_DAY,
    CheckedTripParameters,
    DatedBigSurParameters,
    IndividualizedTripParameters,
    IndoorTripParameters,
    MapTripParameters,
    PersonalTripParameters,
    RouteComparisonParameters,
    TripPlanParameters,
    pace_limits,
    resolve_trip_profile,
    trip_day_count,
    validate_trip_parameters,
)
from .trip_solver import optional_visit_cost, solve_trip
from .workspace import WorkspaceError
from .yosemite_extension import NOTICE as YOSEMITE_NOTICE
from .yosemite_extension import YOSEMITE_POIS, YOSEMITE_URLS, extend_yosemite_solution, validate_yosemite_extension

MAX_EVIDENCE_AGE_SECONDS = 1800
_SITE_BULLETINS = {"pfeiffer_big_sur_state_park": "big_sur_park", "hearst_castle": "hearst_castle"}
_FIXED_VISITS = "fixed-visits-v1"


def _unvisited_sites(parameters):
    """Scope site checks to fixed briefs, catalog indoor visits and whole-route comparisons."""
    if type(parameters) not in (PersonalTripParameters, IndoorTripParameters, RouteComparisonParameters):
        return set()
    required = set(parameters.required_place_ids)
    if (
        not required
        or parameters.web_visits
        or parameters.needs_suggestions()
        or required != parameters.visit_days.keys()
        or BIXBY in required  # Keep its registered Pfeiffer replacement available.
    ):
        return set()
    return _SITE_BULLETINS.keys() - required


def _trip_context(parent, parameters, official):
    return "context_trip_" + stable_content_hash(
        {"parent": parent["content_hash"], "parameters": parameters.model_dump(), "official": official}
    )


def _fixed_replacement(parameters, parent):
    """Keep the parent's daily visit order for a single explicit Big Sur substitution.

    Chat promises this swap keeps the other stops, days and lodging. After a personalized
    plan the request carries that profile and the plan's earlier exclusions; neither changes
    the swap, so the days stay fixed instead of becoming a full re-optimization.
    """
    sequence = set(parent["sequence"])
    excluded = set(parameters.excluded_place_ids)
    if (
        type(parameters) in {TripPlanParameters, DatedBigSurParameters, IndividualizedTripParameters}
        and parameters.avoid_regions == ["big_sur"]
        and not parameters.coastal
        and parameters.start_city is None
        and BIXBY in excluded
        and not (excluded - {BIXBY}) & sequence
        and getattr(parameters, "total_days", len(parent["ordered_days"])) == len(parent["ordered_days"])
        and BIXBY in sequence
        and POINT_LOBOS not in sequence
        and set(parameters.required_place_ids) == (sequence - {BIXBY}) | {POINT_LOBOS}
    ):
        return [[POINT_LOBOS if stop == BIXBY else stop for stop in day["stop_ids"]] for day in parent["ordered_days"]]
    return None


def _day_edges(day):
    """A stay at the same base has no road evidence. Transfers still need a real leg."""
    start, end = day["start_anchor_id"], day["end_anchor_id"]
    if not day["stop_ids"] and start == end:
        return ()
    return pairwise((start, *day["stop_ids"], end))


def planned_rest_days(days, matrix, required, pace):
    """Days of a planned trip that count as rest days (daily_limits.rest_days)."""
    driving = {}
    for day in days:
        minutes = sum(matrix.cell(u, v).require_duration_s() / 60 for u, v in _day_edges(day))
        driving[day["day"]] = (minutes, tuple(day["stop_ids"]))
    # The night after day d is spent at its end anchor; day 1 starts at the trip's start,
    # not after a planned night, so it is never a rest day.
    nights = {day["day"]: day["end_anchor_id"] for day in days}
    return rest_days(driving, nights, required, pace)


def rest_day_notice(parameters, found):
    needed, limit = pace_limits(parameters)[1:]
    if not needed:
        return f"Rest days: none required for a {parameters.total_days}-day {parameters.pace} trip."
    days = ", ".join(f"day {day}" for day in found)
    return (
        f"Rest days: {days} ({needed} required for a {parameters.total_days}-day {parameters.pace} trip). "
        f"A rest day starts and ends at the same overnight base, drives at most {limit:g} minutes "
        "and holds no required stop."
    )


def _hash(value):
    return _planning_hashes(value)[0]


def _planning_hashes(value, *, cells=None):
    """Digest both the enclosing record and its actual matrix during one traversal.

    Nothing survives this call. Even immediately after creation, validation
    encodes every vertex afresh and compares both stored digests.
    """
    # Raw planning dictionaries mix integers and floats. JSON loses that distinction
    # in JavaScript, so hash each numeric value by its exact binary64 representation.
    pack = struct.Struct(">d").pack
    cell_digest = None

    def number(value):
        if not math.isfinite(value):
            raise ValueError("non_finite_planning_hash_number")
        return "#" + pack(value).hex()

    def canonical(item):
        nonlocal cell_digest
        if isinstance(item, (list, tuple)):
            # Road vertices dominate both hashes. Keep the exact number encoding,
            # without another generator and two recursive dispatches per point.
            if len(item) == 2 and type(item[0]) is float and type(item[1]) is float:
                return f"[{number(item[0])},{number(item[1])}]"
            text = "[" + ",".join(canonical(part) for part in item) + "]"
            if item is cells:
                cell_digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            return text
        if isinstance(item, str):
            return json.encoder.encode_basestring(item)
        if item is None or isinstance(item, bool):
            return json.dumps(item, allow_nan=False)
        if isinstance(item, (int, float)):
            return number(float(item))
        return (
            "{"
            + ",".join(json.encoder.encode_basestring(key) + ":" + canonical(item[key]) for key in sorted(item))
            + "}"
        )

    digest = hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()
    return digest, cell_digest


def _crosses_big_sur(geometry):
    """Intersect road segments with a declared conservative corridor, not a fire perimeter."""

    def inequalities(point):
        lat, lon = point
        return lat - 35.7, 36.45 - lat, lon + 122.1, -lon - 121.2 - 0.8 * (lat - 35.7)

    for a, b in pairwise(geometry):
        # A segment wholly outside any one half-plane cannot intersect.
        # A segment with both endpoints outside on opposite sides still can.
        if (a[0] < 35.7 and b[0] < 35.7) or (a[0] > 36.45 and b[0] > 36.45) or (a[1] < -122.1 and b[1] < -122.1):
            continue
        low, high = 0.0, 1.0
        for first, last in zip(inequalities(a), inequalities(b), strict=True):
            delta = last - first
            if abs(delta) < 1e-12:
                if first < 0:
                    high = -1
                    break
            elif delta > 0:
                low = max(low, -first / delta)
            else:
                high = min(high, -first / delta)
        if low <= high:
            return True
    return False


def discovery_places(root):
    directory = root / "configs/interest_regions"
    manifest = json.loads((directory / "exploration_manifest.json").read_text())
    payload = (directory / "exploration_catalog.json").read_bytes()
    if hashlib.sha256(payload).hexdigest() != manifest["sha256"]:
        raise WorkspaceError("trip_planning_catalog_evidence_mismatch", 409)
    return json.loads(payload)["places"]


def _worship_fields(visit):
    from .evaluated_stop_edits import _canonical_time_window_parameters

    note = "Public address only. Check entry, opening hours and services with the venue."
    if not visit.evening:
        return {"access_note": note}
    return {
        "access_note": "Evening stop after 6 pm. " + note,
        "evening_visit": True,
        "time_window_constraint": _canonical_time_window_parameters(
            {"earliest_arrival": "18:00", "latest_departure": "20:30"}
        ),
    }


def _personal_places(compiler, parameters, stops, points, names, access_sources):
    """Resolve extra pins from the same map inventory. Never route to model coordinates."""

    wanted = set(parameters.required_place_ids) | set(parameters.excluded_place_ids)
    for key in wanted & (COAST_VISITS.keys() - {"hearst_castle", CHANNEL_ISLANDS}):
        pin = COAST_VISITS[key]
        points[key] = pin["latitude"], pin["longitude"]
        names[key] = pin["name"]
        stops[key] = {
            "poi_id": key,
            "attraction_name": names[key],
            "latitude": pin["latitude"],
            "longitude": pin["longitude"],
            "visit_duration_minutes": pin["minutes"],
            "access_note": pin["note"],
            "place_categories": pin["place_categories"],
            "source_list": "traveler_map_catalog",
        }
    # The verified hotels leave a 5h+ transfer across the central coast.
    # A city base can bridge this gap, with no claim of a hotel reservation.
    base = "ca_gateway_san_luis_obispo"
    needs_base = (
        bool(set(parameters.required_place_ids) & {"hearst_castle", "elephant_seal"})
        and base not in wanted
        and parameters.total_days > 1
    )
    web = [visit.catalog_row() for visit in parameters.web_visits]
    indoor = (wanted & INDOOR_VISITS.keys()) | {row["place_id"] for row in web}
    closed = parameters.closed_suggestion_days()
    indoor.update(
        k for k in parameters.suggestion_ids() & INDOOR_VISITS.keys() if len(closed.get(k, ())) < parameters.total_days
    )
    needs_base |= "san_luis_obispo_overnight_area" in getattr(parameters, "overnight_ids", ())
    if needs_base or wanted & CITY_VISITS or indoor:
        catalog = json.loads(
            (compiler.repository_root / "configs/product_poi_catalogs/california_statewide/catalog.json").read_text(
                encoding="utf-8"
            )
        )
        router = compiler.planning_router or RuntimeRoutingService(
            base_url=compiler.planning_routing_url
            or os.environ.get("PRODUCT_ROUTING_BASE_URL", "http://127.0.0.1:5000")
        )
        rows = [*catalog["places"]]
        if indoor:
            rows.extend(row for row in discovery_places(compiler.repository_root) if row["place_id"] in indoor)
            rows.extend(web)
        for row in rows:
            key = row["place_id"]
            overnight = needs_base and key == base
            if not overnight and key not in (wanted & CITY_VISITS) | indoor:
                continue
            coord = row["display_coordinate"]
            raw = coord["latitude"], coord["longitude"]
            if overnight:
                key = "san_luis_obispo_overnight_area"
            points[key] = raw
            names[key] = row["name"] + (
                " overnight area · hotel not selected" if overnight else "" if key in indoor else " · City center"
            )
            if key in parameters.excluded_place_ids:
                continue
            try:
                snap = router.nearest(key, raw)
            except RuntimeRoutingError as error:
                raise _routing_preview_failure(error) from None
            if not _usable_discovery_snap(snap):
                if overnight or key not in wanted:
                    del points[key]
                    continue
                raise WorkspaceError("trip_map_visit_access_unverified", 409)
            points[key] = snap.snapped_point
            access_sources[key] = row["source_refs"][0]
            if overnight:
                continue
            note = (
                "Indoor exhibits. Check hours, admission and the walk from parking."
                if key in indoor
                else "City center road point. Check parking separately."
            )
            stops[key] = {
                "poi_id": key,
                "attraction_name": names[key],
                "latitude": snap.snapped_point[0],
                "longitude": snap.snapped_point[1],
                "visit_duration_minutes": 60,
                "source_list": row["source_refs"],
                **(
                    {"place_categories": row["place_categories"], "description": row.get("description")}
                    if key in indoor
                    else {}
                ),
                "access_note": row["description"] if key == SF_ACADEMY else note,
                **(_worship_fields(row["worship"]) if row.get("worship") else {}),
                "road_access": {
                    "status": "road_snap_only",
                    "snap_distance_m": snap.snap_distance_m,
                    "raw_point": list(raw),
                },
            }
    for key, minutes in parameters.visit_minutes.items():
        if key in stops:
            stops[key]["visit_duration_minutes"] = minutes


def _catalog(compiler, parameters):
    fresh = isinstance(parameters, PersonalTripParameters)
    catalog_bundle = next(iter(compiler._bundles_by_plan.values()))
    source = catalog_bundle if fresh else compiler._base_bundle
    scenario = source.run_manifest["scenario"]
    points = {p["entity_id"]: (p["latitude"], p["longitude"]) for p in scenario["place_sources"]}
    names = {p["entity_id"]: p["name"] for p in scenario["place_sources"]}
    # Existing road endpoints outrank a park/landmark display centroid.
    for cell in source.route_matrix["cells"]:
        if len(cell.get("geometry", [])) >= 2 and cell.get("road_validated") and not cell.get("fallback_used"):
            points[cell["origin_id"]] = tuple(cell["geometry"][0])
            points[cell["destination_id"]] = tuple(cell["geometry"][-1])
    original_catalog = catalog_bundle.parent_plan
    if fresh:
        # The comparison layer still needs endpoints of the traveler's preceding plan.
        for row in compiler._base_bundle.run_manifest["scenario"]["place_sources"]:
            key = row["entity_id"]
            points.setdefault(key, (row["latitude"], row["longitude"]))
            names.setdefault(key, row["name"])
    stops = {str(p.get("poi_id") or p.get("stop_id")): deepcopy(p) for p in original_catalog["selected_stops"]}
    if not fresh:
        stops.update(
            {str(p.get("poi_id") or p.get("stop_id")): deepcopy(p) for p in compiler.parent_plan["selected_stops"]}
        )
    access_sources = {}
    parking = {"stearns_wharf"} & stops.keys()
    if isinstance(parameters, DatedBigSurParameters) and DATED_ACCESS_POINTS.keys() <= stops.keys():
        parking.update(DATED_ACCESS_POINTS)
        names["kings_canyon_national_park"] = GRANT_GROVE_NAME
        stops["kings_canyon_national_park"].update(
            attraction_name=GRANT_GROVE_NAME,
            latitude=GRANT_GROVE_DISPLAY[0],
            longitude=GRANT_GROVE_DISPLAY[1],
        )
    if fresh or _fixed_replacement(parameters, compiler.parent_plan) is not None:
        parking.update({"griffith_observatory"} & stops.keys())
        parking.add(CITY_ANCHORS["Los Angeles"])
    for key in sorted(parking):
        access = PARKING[key]
        points[key] = access.parking
        access_sources[key] = access.source
        if key in stops:
            stops[key].update(access_note=access.note, official_url=access.source)
    for item in compiler._build_candidates(compiler._bundles_by_plan).values():
        stops.setdefault(
            item.candidate_id,
            {
                **deepcopy(item.record),
                "poi_id": item.candidate_id,
                "attraction_name": item.label,
                "visit_duration_minutes": 45,
            },
        )
    for row in SOCIAL_MUST_GO_PLACES:
        key = row["name"].lower().replace(" ", "_")
        if (
            key in stops
            or row["city"] not in {"Los Angeles", "Santa Barbara"}
            and not isinstance(parameters, IndividualizedTripParameters)
        ):
            continue
        points[key] = row["latitude"], row["longitude"]
        names[key] = row["name"]
        stops[key] = {
            "poi_id": key,
            "attraction_name": row["name"],
            "city": row["city"],
            "latitude": row["latitude"],
            "longitude": row["longitude"],
            "visit_duration_minutes": 45,
            "source_list": "repository_curated_social_places",
        }
    castle = COAST_VISITS["hearst_castle"]
    points["hearst_castle"] = castle["latitude"], castle["longitude"]
    names["hearst_castle"] = castle["name"]
    stops["hearst_castle"] = {
        "poi_id": "hearst_castle",
        "attraction_name": names["hearst_castle"],
        "city": "San Simeon",
        "latitude": points["hearst_castle"][0],
        "longitude": points["hearst_castle"][1],
        "visit_duration_minutes": castle["minutes"],
        "source_list": "OSM way 90955598; official Hearst Castle visitor-center access",
        "official_url": "https://hearstcastle.org/plan/faqs/",
        "tour_reservation_status": "not_verified",
        "access_note": "Road destination is the visitor center. Castle access requires the official shuttle; no tour ticket is reserved.",
    }
    points[CHANNEL_ISLANDS] = (PORT[1], PORT[0])
    names[CHANNEL_ISLANDS] = "Channel Islands day trip · Ventura Harbor ferry"
    stops[CHANNEL_ISLANDS] = {
        "poi_id": CHANNEL_ISLANDS,
        "attraction_name": names[CHANNEL_ISLANDS],
        "city": "Ventura",
        "latitude": PORT[1],
        "longitude": PORT[0],
        "visit_duration_minutes": EXCURSION["planning_minutes"],
        "source_list": "NPS and Island Packers; US Census terminal address; OSM Scorpion pier",
        "official_url": CHANNEL_URLS["channel_islands_nps"],
        "excursion": deepcopy(EXCURSION),
        "access_note": NOTICE,
    }
    # NPS REDW trailhead feature 30580, not the park's discovery/display centroid.
    points["redwood_national_park"] = REDWOOD_TRAILHEAD
    names["redwood_national_park"] = "Redwood National Park · Lady Bird Johnson Grove"
    stops["redwood_national_park"] = {
        "poi_id": "redwood_national_park",
        "attraction_name": names["redwood_national_park"],
        "city": "Orick",
        "latitude": REDWOOD_TRAILHEAD[0],
        "longitude": REDWOOD_TRAILHEAD[1],
        "visit_duration_minutes": 90,
        "source_list": "NPS REDW trailhead feature 30580; Lady Bird Johnson Grove walking guide",
        "official_url": REDWOOD_URLS["redwood_walk"],
        "access_note": "Drive to the Bald Hills Road trailhead parking lot, then walk the forest loop. Allow 90 minutes including the NPS 45–60 minute walk. Narrow road; no RVs or trailers, no roadside parking. Road damage and trip-date conditions need rechecking.",
    }
    if fresh:
        _personal_places(compiler, parameters, stops, points, names, access_sources)
    original = set() if fresh else set(compiler.parent_plan["sequence"])
    excluded = set(parameters.excluded_place_ids) | {
        p for p, row in stops.items() if row.get("weather_feasible") is False
    }
    if parameters.coastal:
        excluded |= INLAND | {"hollywood_walk_of_fame", "tcl_chinese_theatre"}
    if parameters.avoid_regions:
        excluded |= {p for p, point in points.items() if _crosses_big_sur((point, point))}
    if isinstance(parameters, MapTripParameters):
        router = getattr(compiler, "planning_router", None) or RuntimeRoutingService(
            base_url=compiler.planning_routing_url
            or os.environ.get("PRODUCT_ROUTING_BASE_URL", "http://127.0.0.1:5000")
        )
        for visit in parameters.map_visits:
            key = visit.place_id
            if key in stops:
                raise WorkspaceError("trip_map_visit_already_present", 409)
            try:
                snap = router.nearest(key, visit.point)
            except RuntimeRoutingError as error:
                raise _routing_preview_failure(error) from None
            if not _usable_discovery_snap(snap):
                raise WorkspaceError("trip_map_visit_access_unverified", 409)
            if parameters.avoid_regions and _crosses_big_sur((snap.snapped_point, snap.snapped_point)):
                raise WorkspaceError("trip_planning_required_place_unavailable", 409)
            points[key] = snap.snapped_point
            names[key] = visit.name
            access_sources[key] = "traveler_map_visit"
            stops[key] = {
                "poi_id": key,
                "attraction_name": visit.name,
                "latitude": snap.snapped_point[0],
                "longitude": snap.snapped_point[1],
                "itinerary_role": visit.role,
                "itinerary_role_source": "user_declared_itinerary_role",
                "visit_duration_minutes": visit.minutes,
                "source_list": "traveler_map_visit",
                "road_access": {
                    "status": "road_snap_only",
                    "snap_distance_m": snap.snap_distance_m,
                    "raw_point": list(visit.point),
                },
                "access_note": "Road access checked. Entrance, hours and weather at this pin are unknown.",
            }
    hotel_plan = original_catalog if fresh else compiler.parent_plan
    hotels = set(hotel_plan["lodging_assignments"].values()) - excluded
    if fresh and "san_luis_obispo_overnight_area" in access_sources:
        hotels.add("san_luis_obispo_overnight_area")
    required = (original - excluded) | set(parameters.required_place_ids)
    required.update(visit.place_id for visit in getattr(parameters, "map_visits", ()))
    if "redwood_national_park" in required:
        catalog = json.loads(
            (compiler.repository_root / "configs/product_poi_catalogs/california_statewide/catalog.json").read_text(
                encoding="utf-8"
            )
        )
        gateway = next(p for p in catalog["places"] if p["place_id"] == "ca_gateway_arcata")
        coordinate = gateway["display_coordinate"]
        points["arcata_overnight_area"] = (coordinate["latitude"], coordinate["longitude"])
        names["arcata_overnight_area"] = "Arcata overnight area · hotel not selected"
        hotels.add("arcata_overnight_area")
    stops = {p: row for p, row in stops.items() if p not in excluded}
    if not required <= stops.keys() or set(parameters.required_place_ids) & excluded:
        raise WorkspaceError("trip_planning_required_place_unavailable", 409)
    if not (set(parameters.required_place_ids) | set(parameters.excluded_place_ids)) <= set(points):
        raise WorkspaceError("trip_planning_place_not_in_catalog", 422)
    # A start/closure/required-place request reoptimizes the requested itinerary;
    # only an explicit coastal replan opens the additional coastal candidate pool.
    if not parameters.coastal and not isinstance(parameters, IndividualizedTripParameters):
        stops = {p: row for p, row in stops.items() if p in required}
    if fresh:
        # Only offer optional stops for unfilled days, keeping transfer candidates finite.
        options = OPEN_DAY_STOPS.keys() | parameters.suggestion_ids() if parameters.needs_suggestions() else set()
        stops = {k: v for k, v in stops.items() if k in required | options}
    personalized = isinstance(parameters, IndividualizedTripParameters) or getattr(parameters, "map_days", 0) > len(
        stops
    )
    interest_set = set(getattr(parameters, "interests", ()))
    if personalized and not fresh:
        for special in (CHANNEL_ISLANDS, "redwood_national_park"):
            if special not in required:
                stops.pop(special, None)
        # Reuse the hash-pinned discovery catalog, but require a fresh near-road
        # access check before a discovery location may enter the route matrix.
        rows = discovery_places(compiler.repository_root)
        existing_names = {str(r.get("attraction_name", "")).casefold() for r in stops.values()}
        blocked_names = {names[p].casefold() for p in excluded if p in names}
        pool = [
            r
            for r in rows
            if r["name"].casefold() not in existing_names | blocked_names
            and r["place_id"] not in excluded
            and r["place_categories"]
            and "national_park" not in r.get("category_source_text", "")
            and 33.5 <= r["display_coordinate"]["latitude"] <= 38.5
        ]

        def rank(row):
            point = row["display_coordinate"]
            distance = min(
                (point["latitude"] - points[p][0]) ** 2 + (point["longitude"] - points[p][1]) ** 2 for p in original
            )
            return (-len(interest_set & set(row["place_categories"])), distance, row["place_id"])

        router = getattr(compiler, "planning_router", None) or RuntimeRoutingService(
            base_url=compiler.planning_routing_url
            or os.environ.get("PRODUCT_ROUTING_BASE_URL", "http://127.0.0.1:5000")
        )
        target = max(len(required), trip_day_count(parameters, compiler.parent_plan)) + 3
        for row in sorted(pool, key=rank):
            if len(stops) >= target:
                break
            point = row["display_coordinate"]
            raw = (point["latitude"], point["longitude"])
            if parameters.coastal and raw[1] > -120 and raw[0] > 35:
                continue
            if parameters.avoid_regions and _crosses_big_sur((raw, raw)):
                continue
            try:
                snap = router.nearest(row["place_id"], raw)
            except RuntimeRoutingError as error:
                raise _routing_preview_failure(error) from None
            if not _usable_discovery_snap(snap):
                continue
            key = row["place_id"]
            points[key] = snap.snapped_point
            names[key] = row["name"]
            stops[key] = {
                "poi_id": key,
                "attraction_name": row["name"],
                "latitude": snap.snapped_point[0],
                "longitude": snap.snapped_point[1],
                "visit_duration_minutes": row.get("recommended_visit_minutes") or 60,
                "source_list": row["source_refs"],
                "place_categories": row["place_categories"],
                "description": row.get("description"),
                "access_note": row["description"]
                if key == SF_ACADEMY
                else "Fresh road snap within 50 m; entrance, opening hours and tickets remain unverified.",
                "road_access": {
                    "snap_distance_m": snap.snap_distance_m,
                    "raw_point": list(raw),
                    "status": "road_snap_only",
                },
            }
    if personalized:
        weights = parameters.preference_minutes if fresh else {}
        # Relative opportunity cost keeps optional visits nonnegative. The
        # optimizer can never earn a reward by adding unnecessary stops.
        best = max([0, *(weights.get(k, 0) for k in stops if k not in required)])
        daily = parameters.day_preference_minutes if fresh else {}
        day_best = {
            day: max([0, *(values.get(k, 0) for k in stops if k not in required)]) for day, values in daily.items()
        }
        for key, row in stops.items():
            categories = set(row.get("place_categories", []))
            label = names.get(key, key).lower()
            if any(word in label for word in ("park", "forest", "trail", "grove", "meadow")):
                categories.add("nature")
            if any(word in label for word in ("museum", "courthouse", "theatre", "campus", "castle")):
                categories.add("culture")
            if (fresh and key == "golden_gate_bridge") or any(
                word in label for word in ("beach", "coast", "wharf", "pier", "lobos", "bixby")
            ):
                categories.add("coast")
            row["preference_penalty_minutes"] = 120 if interest_set and not interest_set & categories else 0
            if key not in required:
                if daily:
                    row["day_preference_penalty_minutes"] = {
                        day: row["preference_penalty_minutes"] + day_best[day] - values.get(key, 0)
                        for day, values in daily.items()
                    }
                row["preference_penalty_minutes"] += best - weights.get(key, 0)
    if SF_ACADEMY in stops:
        # A retained stop on a map edit needs the same source and snapped
        # point as a newly selected garage, even after route rounding.
        academy = stops[SF_ACADEMY]
        access_sources[SF_ACADEMY] = academy["source_list"][0]
        points[SF_ACADEMY] = academy["latitude"], academy["longitude"]
    first = scenario["days"][0]["start_anchor_id"]
    start = CITY_ANCHORS.get(parameters.start_city, first)
    end = CITY_ANCHORS[parameters.end_city] if fresh else scenario["days"][-1]["end_anchor_id"]
    entities = set(stops) | hotels | {start, end}
    if getattr(parameters, "additional_yosemite_days", 0):
        if len(compiler.parent_plan["ordered_days"]) != 7:
            raise WorkspaceError("yosemite_extension_requires_seven_day_parent", 409)
        for key, row in YOSEMITE_POIS.items():
            stops[key] = deepcopy(row)
            points[key] = (row["latitude"], row["longitude"])
            names[key] = row["attraction_name"]
        required |= set(YOSEMITE_POIS)
        entities |= set(YOSEMITE_POIS)
    if not entities <= points.keys():
        raise WorkspaceError("trip_planning_catalog_coordinate_missing", 409)
    # Route only usable candidates and original-plan endpoints needed for comparison.
    # Discovery-only and unused optional points do not belong in the OSRM table.
    comparison = (
        set(original_catalog["sequence"])
        | set(compiler.parent_plan["sequence"])
        | set(compiler.parent_plan["lodging_assignments"].values())
    )
    routing_points = entities | comparison | (set(CITY_ANCHORS.values()) if fresh else set())
    return (
        stops,
        hotels,
        {p: points[p] for p in sorted(routing_points)},
        required,
        excluded,
        start,
        end,
        names,
        access_sources,
    )


def _usable_discovery_snap(snap) -> bool:
    """A discovered place joins the route only when it snaps within 50 m without a warning."""
    # ORS reports no distance for a place it cannot snap; that place is rejected, not a crash.
    return (
        snap.validation_state != "rejected"
        and snap.snap_distance_m is not None
        and snap.snap_distance_m <= 50
        and not snap.confirmation_required
    )


def _routing_preview_failure(error: RuntimeRoutingError) -> WorkspaceError:
    # These provider errors leave the workspace transaction safe to commit.
    # Keep the provider's sanitized budget, availability and timeout codes.
    statuses = {
        "routing_daily_budget_exceeded": 429,
        "routing_minute_budget_exceeded": 429,
        "routing_rate_limited": 429,
        "routing_timeout": 503,
        "routing_unavailable": 503,
        "routing_forbidden_or_quota_exceeded": 503,
        "routing_cache_busy": 503,
    }
    if error.code in statuses:
        return WorkspaceError(error.code, statuses[error.code])
    return WorkspaceError("trip_planning_road_connection_unavailable", 409)


def _road_leg(routing, origin, destination, points, avoid_big_sur):
    def route(u, v, locations):
        try:
            return routing.route(RouteLegRequest(u, v, locations[u], locations[v]))
        except RuntimeRoutingError as error:
            raise _routing_preview_failure(error) from None

    leg = route(origin, destination, points)
    if not avoid_big_sur or not _crosses_big_sur(leg.geometry):
        return leg
    via = [("salinas_detour", (36.6777, -121.6555)), ("paso_robles_detour", (35.6369, -120.6545))]
    if points[origin][0] < points[destination][0]:
        via.reverse()
    locations = {**points, **dict(via)}
    ids = [origin, *[name for name, _ in via], destination]
    legs = [route(u, v, locations) for u, v in zip(ids, ids[1:], strict=False)]
    geometry = tuple(point for index, item in enumerate(legs) for point in item.geometry[1 if index else 0 :])
    if _crosses_big_sur(geometry):
        raise WorkspaceError("trip_planning_avoidance_route_unavailable", 409)
    return replace(
        leg,
        geometry=geometry,
        duration_s=sum(p.duration_s for p in legs),
        distance_m=sum(p.distance_m for p in legs),
        # A full SHA-256 like every routed leg, so later edits can reuse the detour as road evidence.
        query_hash=_hash([p.query_hash for p in legs]),
        routing_status="ors_waypoint_detour_validated"
        if leg.provider == "openrouteservice"
        else "osrm_waypoint_detour_validated",
        geometry_source="runtime_ors_geojson_via_highway_101"
        if leg.provider == "openrouteservice"
        else "runtime_osrm_geojson_via_highway_101",
    )


def _selected_road_legs(routing, edges, points, avoid_big_sur, *, batch=None):
    # Only route selected, not-yet-verified pairs. Keep the solver and matrix
    # single-threaded, including when routes complete out of order.
    pairs = tuple(dict.fromkeys(edges))

    def check(pair):
        if batch is None:
            return pair, _road_leg(routing, *pair, points, avoid_big_sur)
        # One comparison, one router. Pairs are distinct in each pool and
        # workers finish before the next alternative is compiled. Only a
        # successful frozen leg can be shared. Its context belongs to the cell.
        u, v = pair
        key = (u, v, tuple(points[u]), tuple(points[v]), avoid_big_sur)
        if key not in batch:
            batch[key] = _road_leg(routing, u, v, points, avoid_big_sur)
        return pair, batch[key]

    if len(pairs) < 2 or not isinstance(routing, ORSRuntimeRoutingService):
        yield from map(check, pairs)
        return

    # A failed batch must join before the store transaction can finish.
    # Don't spend quota on later batches if a required leg failed.
    width = 4
    with ThreadPoolExecutor(max_workers=width) as pool:
        for group in batched(pairs, width):
            yield from pool.map(check, group)


def _official_sources(compiler, **scope):
    """Read the official pages. Versions compared together share one read of each scope.

    A comparison checks several versions of one trip within seconds, and each used to read
    the same pages again. The comparison's probe carries a batch: the first version reads a
    scope and the others receive a copy with the same retrieval time and page hashes. A read
    that failed fails for the whole batch. A preview or a refresh has no batch and reads the
    pages itself, so a draft the traveler can save never rests on a comparison's read.
    """
    batch = getattr(compiler, "official_source_batch", None)
    if batch is None:
        return read_official_sources(**scope)
    key = tuple(sorted(scope.items()))
    if key not in batch:
        try:
            batch[key] = read_official_sources(**scope)
        except WorkspaceError as error:
            batch[key] = error
    held = batch[key]
    if isinstance(held, WorkspaceError):
        raise WorkspaceError(held.code, held.status_code)
    return deepcopy(held)


def road_table_requests(ids):
    """Point sets whose road tables together hold every directed pair of a trip over 25 points.

    Each set joins two different groups of twelve. Every group is in at least one set, so a
    set also holds the pairs inside its two groups: a table of one group alone adds no pair.
    """
    ids = sorted(ids)
    groups = [ids[i : i + 12] for i in range(0, len(ids), 12)]
    return [group + other for i, group in enumerate(groups) for other in groups[i + 1 :]]


def _matrix_record(matrix):
    # Only geometry is nested. Detach it as wire lists without formatting
    # and parsing every coordinate as decimal text.
    names = [field.name for field in fields(RouteMatrixCell)]
    cells = [{name: getattr(cell, name) for name in names} for _, cell in sorted(matrix.cells.items())]
    for cell in cells:
        cell["geometry"] = [list(point) for point in cell["geometry"]]
    digest = _hash(cells)
    return {
        "matrix_id": "route_matrix_" + digest[:16],
        "context_snapshot_id": matrix.context_snapshot_id,
        "entity_ids": list(matrix.entity_ids),
        "cells": cells,
        "source_bundle_id": "route_bundle_" + digest[:16],
        "source_content_sha256": digest,
    }


def _verify_map_visits(requested, parameters, plan, bundle, *, restoring_accepted=False):
    """Bind user pins to the independently checked plan, including their actual routed endpoints."""
    visits = getattr(requested, "map_visits", ())
    if visits != getattr(parameters, "map_visits", ()):
        raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    endpoints = {}
    for visit in visits:
        key = visit.place_id
        matches = [s for s in plan.selected_stops if s.get("poi_id") == key]
        sources = [s for s in bundle["place_sources"] if s["entity_id"] == key]
        if len(matches) != 1 or len(sources) != 1 or key not in bundle["required_stop_ids"]:
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
        stop, source = matches[0], sources[0]
        access = stop.get("road_access") or {}
        distance = access.get("snap_distance_m")
        point = (stop.get("latitude"), stop.get("longitude"))
        if (
            stop.get("attraction_name") != visit.name
            or stop.get("visit_duration_minutes") != visit.minutes
            or stop.get("itinerary_role") != visit.role
            or access.get("raw_point") != list(visit.point)
            or access.get("status") != "road_snap_only"
            or type(distance) not in (int, float)
            or not 0 <= distance <= 50
            or point != (source.get("latitude"), source.get("longitude"))
            or source.get("source_ref") != "traveler_map_visit"
            or source.get("name") != visit.name
            or any(type(v) not in (float, int) or not math.isfinite(v) for v in point)
            or _haversine_m(*point, *visit.point) > 51
            or plan.sequence.count(key) != 1
            or [d["day"] for d in bundle["days"] if key in d["stop_ids"]] != [stop.get("day")]
        ):
            raise WorkspaceError("trip_map_visit_mismatch", 409)
        endpoints[key] = point
    web = {v.place_id: v.catalog_row() for v in getattr(parameters, "web_visits", ())}
    indoor = set(plan.sequence) & (INDOOR_VISITS.keys() | web.keys())
    if not indoor:
        return endpoints
    rows = {r["place_id"]: r for r in discovery_places(Path(__file__).resolve().parents[3])}
    rows.update(web)
    for stop in plan.selected_stops:
        key = stop.get("poi_id")
        if key not in indoor:
            continue
        source = rows.get(key) or {}
        pin = source.get("display_coordinate", {})
        access = stop.get("road_access") or {}
        raw = access.get("raw_point")
        refs = source.get("source_refs", [])
        if request := source.get("worship"):
            # Rebuild the traveler's window from the signed request, not the solver output.
            if any(stop.get(k) != value for k, value in _worship_fields(request).items()) or (
                request.evening
                and (
                    request.day > len(bundle.get("days") or ())
                    or bundle["days"][request.day - 1].get("stop_ids", [])[-1:] != [key]
                )
            ):
                raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
        if key == SF_ACADEMY:
            # Only signed-off history may be bound to the former visitor address.
            # New previews must always route both ways via the garage entrance.
            address = source.get("visitor_address", {})
            if restoring_accepted and address and raw == [address["latitude"], address["longitude"]]:
                pin, refs = address, address.get("source_refs", [])
            elif stop.get("access_note") != source.get("description"):
                raise WorkspaceError("trip_map_visit_mismatch", 409)
        point = (stop["latitude"], stop["longitude"])
        if (
            not source
            or stop.get("attraction_name") != source.get("name")
            or raw != [pin.get("latitude"), pin.get("longitude")]
            or access.get("status") != "road_snap_only"
            or type(access.get("snap_distance_m")) not in (int, float)
            or not 0 <= access["snap_distance_m"] <= 50
            or _haversine_m(*point, *raw) > 51
            or not any(
                row["entity_id"] == key
                and (row["latitude"], row["longitude"]) == point
                and (
                    (key not in web and key != SF_ACADEMY)
                    or (
                        refs
                        and row["source_ref"] == refs[0]
                        and row["name"] == source["name"]
                        and stop.get("source_list") == refs
                        and stop.get("place_categories") == source["place_categories"]
                    )
                )
                for row in bundle["place_sources"]
            )
        ):
            raise WorkspaceError("trip_map_visit_mismatch", 409)
        endpoints[key] = point
    return endpoints


class IndoorTimeConflict(WorkspaceError):
    """Report a real lower bound for this candidate without approving the change."""

    def __init__(self, day, driving, active):
        super().__init__("trip_indoor_budget_exceeded", 409)
        self.day = day
        self.driving = math.ceil(driving)
        self.active = math.ceil(active)


def elapsed_day_minutes(travel, pace, visits, *, evening_minutes=None, final_leg=None):
    """Use the same clock when explaining an existing route and checking a new one."""
    from ..daily_limits import break_minutes

    end = travel + visits
    if evening_minutes is not None:
        if final_leg is None:
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
        # A 09:00 start and no earlier than 18:00 at the last visit. Reserve
        # driving breaks separately even if the day has time to spare.
        end = max(end, 540 + evening_minutes + final_leg)
    return end + break_minutes(travel, pace)


def check_indoor_time(parameters, day, travel, *, final_leg=None):
    """Compare unrounded road minutes including required breaks and every visit."""
    d = day["day"]
    evening = None
    for visit in getattr(parameters, "web_visits", ()):
        if visit.worship and visit.worship.evening and visit.worship.day == d:
            if day["stop_ids"][-1:] != [visit.place_id]:
                raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
            evening = parameters.visit_minutes[visit.place_id]
    active = elapsed_day_minutes(
        travel,
        parameters.pace,
        sum(parameters.visit_minutes[k] for k in day["stop_ids"]),
        evening_minutes=evening,
        final_leg=final_leg,
    )
    if evening is not None and active > 720 + 1e-6:
        raise IndoorTimeConflict(d, travel, active)
    if parameters.every_day or d == parameters.visit_days[parameters.focus_id]:
        if (parameters.day_drive_limit is not None and travel > parameters.day_drive_limit + 1e-6) or (
            parameters.day_time_limit is not None and active > parameters.day_time_limit + 1e-6
        ):
            raise IndoorTimeConflict(d, travel, active)
    return active


def _locked_nights(parameters, parent):
    """Map locks use saved nights. An indoor alternative can also pin a checked preview."""
    if isinstance(parameters, CheckedTripParameters):
        return dict(enumerate(parameters.overnight_ids, 1))
    result = {}
    for night in getattr(parameters, "locked_nights", ()):
        hotel = parent["lodging_assignments"].get(str(night))
        if not hotel or night >= min(trip_day_count(parameters, parent), len(parent["ordered_days"])):
            raise WorkspaceError("trip_planning_overnight_unavailable", 409)
        result[night] = hotel
    return result


def _require_yosemite_access(sources):
    access = next((row.get("park_access") for row in sources if row["source_id"] == "yosemite_conditions"), None)
    if access not in {"open", "open_with_hazards"}:
        raise WorkspaceError("trip_planning_official_access_unresolved", 409)


def validate_planning_bundle(parent, bundle, *, check_age=True, restoring_accepted=False):
    """Recompute artifact, road, user-requirement and schedule checks on every reuse."""
    from .draft_compiler import _plan_artifact, _route_matrix

    payload = {k: v for k, v in bundle.items() if k != "content_hash"}
    matrix_record = bundle.get("route_matrix")
    if not isinstance(matrix_record, dict) or not isinstance(matrix_record.get("cells"), list):
        raise WorkspaceError("trip_planning_evidence_mismatch", 409)
    cells = matrix_record["cells"]
    content_hash, matrix_hash = _planning_hashes(payload, cells=cells)
    if (
        bundle.get("content_hash") != content_hash
        or bundle["parent_plan_id"] != parent["plan_id"]
        or bundle["parent_content_hash"] != parent["content_hash"]
    ):
        raise WorkspaceError("trip_planning_evidence_mismatch", 409)
    requested = validate_trip_parameters(bundle["parameters"])
    parameters = validate_trip_parameters(bundle.get("effective_parameters", bundle["parameters"]))
    if isinstance(requested, PersonalTripParameters) or isinstance(parameters, PersonalTripParameters):
        if requested != parameters:
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    if isinstance(requested, IndividualizedTripParameters):
        if not isinstance(parameters, IndividualizedTripParameters) or parameters.total_days != requested.total_days:
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
        if any(getattr(parameters, key) != getattr(requested, key) for key in requested.profile_updates):
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
        if any(
            getattr(parameters, key) != getattr(requested, key)
            for key in ("start_city", "required_place_ids", "avoid_regions", "verify_official", "profile_updates")
        ) or not set(requested.excluded_place_ids) <= set(parameters.excluded_place_ids):
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    else:
        if (
            any(
                getattr(parameters, key) != getattr(requested, key)
                for key in ("start_city", "required_place_ids", "avoid_regions", "verify_official")
            )
            or not set(requested.excluded_place_ids) <= set(parameters.excluded_place_ids)
            or requested.coastal
            and not parameters.coastal
            or requested.max_daily_drive_minutes != 720
            and parameters.max_daily_drive_minutes != requested.max_daily_drive_minutes
            or trip_day_count(parameters, parent) != trip_day_count(requested, parent)
        ):
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    sources = bundle["official_sources"]
    dated = isinstance(parameters, DatedBigSurParameters)
    expected_sources = {"highway_1", *VISITOR_ACCESS_URLS} if dated else {"big_sur_park", "highway_1", "hearst_castle"}
    if "official_scope" in bundle:
        absent = _unvisited_sites(parameters)
        if (
            bundle["official_scope"] != _FIXED_VISITS
            or not absent
            or set(bundle["plan"]["sequence"]) != set(parameters.required_place_ids)
            or not absent.issubset(bundle["excluded_stop_ids"])
            or bundle["plan"]["context_snapshot_id"] != _trip_context(parent, parameters, sources)
            or bundle["route_matrix"]["context_snapshot_id"] != bundle["plan"]["context_snapshot_id"]
        ):
            raise WorkspaceError("trip_planning_official_evidence_mismatch", 409)
        expected_sources.difference_update(_SITE_BULLETINS[site] for site in absent)
    if CHANNEL_ISLANDS in bundle["plan"]["sequence"]:
        expected_sources |= set(CHANNEL_URLS)
    if "redwood_national_park" in bundle["plan"]["sequence"]:
        expected_sources |= set(REDWOOD_URLS)
    if getattr(parameters, "additional_yosemite_days", 0):
        expected_sources |= set(YOSEMITE_URLS)
    if (
        len(sources) != len(expected_sources)
        or {row["source_id"] for row in sources} != expected_sources
        or any(OFFICIAL_URLS[row["source_id"]] != row["url"] or row["status"] != "retrieved" for row in sources)
    ):
        raise WorkspaceError("trip_planning_official_evidence_mismatch", 409)
    if dated and next(row["park_access"] for row in sources if row["source_id"] == "grant_grove_roads") != "open":
        raise WorkspaceError("trip_planning_official_access_unresolved", 409)
    user_avoid = bundle["user_avoid_regions"]
    if (
        not set(parameters.avoid_regions) <= set(user_avoid)
        or not set(user_avoid) <= {"big_sur"}
        or bundle["enforced_avoid_big_sur"]
        != (bool(user_avoid) or any(row["big_sur_highway_closure"] for row in sources))
    ):
        raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    now = datetime.now(UTC)
    for timestamp in [bundle["created_at"], *[row["retrieved_at"] for row in bundle["official_sources"]]]:
        instant = datetime.fromisoformat(timestamp)
        if instant.tzinfo is None:
            raise WorkspaceError("trip_planning_evidence_mismatch", 409)
        age = (now - instant).total_seconds()
        if age < 0 or check_age and age > MAX_EVIDENCE_AGE_SECONDS:
            raise WorkspaceError("trip_planning_evidence_expired", 409)
    plan = _plan_artifact(bundle["plan"])
    visit_points = _verify_map_visits(requested, parameters, plan, bundle, restoring_accepted=restoring_accepted)
    fixed_stops = _fixed_replacement(parameters, parent)
    if (
        isinstance(requested, DatedBigSurParameters) != dated
        or dated
        and (
            requested.start_date != parameters.start_date
            or fixed_stops is None
            or set(plan.sequence) != set(VISIT_SOURCES)
            or bundle.get("official_visit_access")
            != california_visit_access(parameters.start_date, plan.day_assignments, place_points=DATED_ACCESS_POINTS)
        )
    ):
        raise WorkspaceError("trip_planning_visit_hours_mismatch", 409)
    if dated:
        place_points = {
            p["entity_id"]: (p["latitude"], p["longitude"])
            for p in bundle["place_sources"]
            if p["entity_id"] in DATED_ACCESS_POINTS
        }
        if place_points != DATED_ACCESS_POINTS:
            raise WorkspaceError("trip_planning_visit_access_point_mismatch", 409)
    if fixed_stops is not None and (
        [day["stop_ids"] for day in bundle["days"]] != fixed_stops
        or list(plan.sequence) != [stop for day in fixed_stops for stop in day]
        or plan.lodging_assignments != parent["lodging_assignments"]
        or any(day["end_anchor_id"] != parent["lodging_assignments"][str(day["day"])] for day in bundle["days"][:-1])
    ):
        raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    if (
        plan.parent_plan_id != parent["plan_id"]
        or not set(parameters.required_place_ids) <= set(bundle["required_stop_ids"])
        or not set(parameters.excluded_place_ids) <= set(bundle["excluded_stop_ids"])
        or parameters.coastal
        and set(plan.sequence) & INLAND
    ):
        raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    island_stops = [s for s in plan.selected_stops if (s.get("poi_id") or s.get("stop_id")) == CHANNEL_ISLANDS]
    if any(
        s.get("excursion") != EXCURSION
        or s.get("visit_duration_minutes") != EXCURSION["planning_minutes"]
        or (s.get("longitude"), s.get("latitude")) != PORT
        for s in island_stops
    ) or any(s.get("excursion") for s in plan.selected_stops if s not in island_stops):
        raise WorkspaceError("trip_planning_island_excursion_mismatch", 409)
    redwood_stops = [s for s in plan.selected_stops if (s.get("poi_id") or s.get("stop_id")) == "redwood_national_park"]
    if redwood_stops and (
        len(redwood_stops) != 1
        or redwood_stops[0].get("visit_duration_minutes") != 90
        or (redwood_stops[0].get("latitude"), redwood_stops[0].get("longitude")) != REDWOOD_TRAILHEAD
        or next(row["park_access"] for row in sources if row["source_id"] == "redwood_conditions")
        not in {"open", "open_with_hazards"}
    ):
        raise WorkspaceError("trip_planning_redwood_access_mismatch", 409)
    validate_yosemite_extension(plan, bundle["days"], bool(getattr(parameters, "additional_yosemite_days", 0)))
    if getattr(parameters, "additional_yosemite_days", 0):
        _require_yosemite_access(sources)
    matrix = _route_matrix(bundle["route_matrix"])
    if not matrix_hash or matrix_hash != matrix.source_content_sha256:
        raise WorkspaceError("trip_planning_route_evidence_mismatch", 409)
    config = PlanEvaluatorConfig(
        strict_routes=True,
        max_day_minutes=720.0,
        day_start_time="09:00",
        default_visit_minutes=45.0,
        enforce_opening_windows=True,
        start_anchor_by_day={r["day"]: r["start_anchor_id"] for r in bundle["days"]},
        end_anchor_by_day={r["day"]: r["end_anchor_id"] for r in bundle["days"]},
        required_stop_ids=tuple(bundle["required_stop_ids"]),
        stay_days=tuple(getattr(parameters, "stay_days", ())),
        excluded_stop_ids=tuple(bundle["excluded_stop_ids"]),
        require_lodging_assignments=True,
        include_schedule_metrics=True,
        official_visit_access=bundle["official_visit_access"] if dated else {},
        **(
            {"pace": parameters.pace, "max_daily_travel_minutes": pace_limits(parameters)[0]}
            if isinstance(parameters, IndividualizedTripParameters)
            else {}
        ),
    )
    expected_days = trip_day_count(parameters, parent)
    locked = _locked_nights(requested, parent)
    if locked != _locked_nights(parameters, parent) or any(
        plan.lodging_assignments.get(str(night)) != hotel or config.end_anchor_by_day.get(night) != hotel
        for night, hotel in locked.items()
    ):
        raise WorkspaceError("trip_planning_overnight_unavailable", 409)
    if [d["day"] for d in bundle["days"]] != list(range(1, expected_days + 1)) or config.start_anchor_by_day[
        1
    ] != bundle["start_anchor_id"]:
        raise WorkspaceError("trip_planning_route_requirements_mismatch", 409)
    if isinstance(parameters, IndividualizedTripParameters):
        limit = STOPS_PER_DAY[parameters.pace]
        if any(bundle["days"][d - 1]["stop_ids"] for d in parameters.stay_days):
            raise WorkspaceError("trip_planning_stay_day_conflict", 409)
        if any(len(day["stop_ids"]) > limit for day in bundle["days"]):
            raise WorkspaceError("trip_planning_pace_not_satisfied", 409)
    if parameters.start_city and config.start_anchor_by_day[1] != CITY_ANCHORS[parameters.start_city]:
        raise WorkspaceError("trip_planning_start_not_satisfied", 409)
    if isinstance(parameters, PersonalTripParameters):
        visits = {s["poi_id"]: s for s in plan.selected_stops}
        if (
            CITY_ANCHORS[parameters.end_city] != bundle["end_anchor_id"]
            or config.end_anchor_by_day[expected_days] != bundle["end_anchor_id"]
            or set(bundle["required_stop_ids"]) != set(parameters.required_place_ids)
            or not set(parameters.required_place_ids) <= visits.keys()
            or set(parameters.excluded_place_ids) & visits.keys()
            or any(plan.day_assignments.get(k) in closed for k, closed in parameters.closed_suggestion_days().items())
            or any(
                plan.day_assignments.get(k) != d or k not in bundle["days"][d - 1]["stop_ids"] or visits[k]["day"] != d
                for k, d in parameters.visit_days.items()
            )
            or any(visits[k]["visit_duration_minutes"] != m for k, m in parameters.visit_minutes.items())
            or any(plan.lodging_assignments.get(str(d)) != config.end_anchor_by_day[d] for d in range(1, expected_days))
        ):
            raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    if isinstance(parameters, CheckedTripParameters) and set(plan.sequence) != set(parameters.required_place_ids):
        raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
    if list(plan.ordered_days) != [{"day": d["day"], "stop_ids": d["stop_ids"]} for d in bundle["days"]]:
        raise WorkspaceError("trip_planning_route_requirements_mismatch", 409)
    previous = None
    stays = 0
    for day in bundle["days"]:
        if previous and day["start_anchor_id"] != previous:
            raise WorkspaceError("trip_planning_overnight_discontinuity", 409)
        if not day["stop_ids"]:
            stays += 1
            d = day["day"]
            if (
                not previous
                or previous != day["end_anchor_id"]
                or plan.lodging_assignments.get(str(d - 1)) != previous
                or plan.lodging_assignments.get(str(d)) != previous
                or stays > pace_limits(parameters)[1]
            ):
                raise WorkspaceError("trip_planning_route_requirements_mismatch", 409)
        previous = day["end_anchor_id"]
        travel = 0.0
        final_leg = None
        for u, v in _day_edges(day):
            cell = matrix.cell(u, v)
            cell.require_publication_eligible()
            if len(cell.geometry) < 2 or bundle["enforced_avoid_big_sur"] and _crosses_big_sur(cell.geometry):
                raise WorkspaceError("trip_planning_route_requirements_mismatch", 409)
            if dated and any(
                entity in DATED_ACCESS_POINTS and math.dist(point, DATED_ACCESS_POINTS[entity]) > 0.00025
                for entity, point in ((u, cell.geometry[0]), (v, cell.geometry[-1]))
            ):
                raise WorkspaceError("trip_planning_visit_access_point_mismatch", 409)
            if any(
                entity in visit_points and not route_endpoint_matches_snap(cell.provider, point, visit_points[entity])
                for entity, point in ((u, cell.geometry[0]), (v, cell.geometry[-1]))
            ):
                raise WorkspaceError("trip_planning_visit_access_point_mismatch", 409)
            final_leg = cell.require_duration_s() / 60
            travel += final_leg
        if travel > pace_limits(parameters)[0] + 1e-6:
            raise WorkspaceError("trip_planning_driving_limit_exceeded", 409)
        if isinstance(parameters, CheckedTripParameters):
            check_indoor_time(parameters, day, travel, final_leg=final_leg)
    if isinstance(parameters, IndividualizedTripParameters):
        found = planned_rest_days(bundle["days"], matrix, set(bundle["required_stop_ids"]), parameters.pace)
        if len(found) < pace_limits(parameters)[1]:
            raise WorkspaceError("trip_planning_rest_days_not_satisfied", 409)
    certificate = (
        PlanEvaluator(route_matrix=matrix, config=config, reference_plan=_plan_artifact(parent))
        .evaluate_final_plan(plan, planner_run=bundle["planner_run"])
        .to_record()
    )
    return plan, matrix, config, certificate


def compile_trip_replan(compiler, operations, *, read_only=False, refresh_expired=False):
    from .draft_compiler import CompiledDraftPreview, _plan_artifact
    from .evaluated_stop_edits import _route_legs

    if len(operations) != 1 or operations[0]["target"] != "trip" or compiler.planning_state_root is None:
        raise WorkspaceError("trip_planning_requires_separate_draft", 409)
    if read_only and refresh_expired:
        raise WorkspaceError("trip_planning_refresh_read_only", 409)
    record = operations[0]["parameters"]
    requested = validate_trip_parameters(record)
    parameters = resolve_trip_profile(requested, compiler._planning_baseline_bundle or {}, parent=compiler.parent_plan)
    locked = _locked_nights(parameters, compiler.parent_plan)
    # Do not reuse an address-based route for a new garage preview.
    uses_academy = (
        SF_ACADEMY in parameters.required_place_ids
        or (isinstance(parameters, PersonalTripParameters) and SF_ACADEMY in parameters.suggestion_ids())
        or (
            not isinstance(parameters, PersonalTripParameters)
            and SF_ACADEMY in compiler.parent_plan.get("sequence", ())
        )
    )
    identity = stable_content_hash(
        {
            "parent": compiler.parent_plan["content_hash"],
            **({"academy_access": "music_concourse_south"} if uses_academy else {}),
            "operation": operations[0],
            **({"map_solver": "daily_paths_v1"} if isinstance(parameters, MapTripParameters) else {}),
            **({"visitor_access": DATED_ACCESS_POINTS} if isinstance(parameters, DatedBigSurParameters) else {}),
        }
    )
    cache = compiler.planning_state_root / (identity + ".json")
    with compiler._runtime_cache_lock:
        bundle = None
        checked = None
        if cache.is_file():
            bundle = json.loads(cache.read_text(encoding="utf-8"))
            if bundle.get("parameters") != record or bundle.get("request_id") != "trip_request_" + identity:
                raise WorkspaceError("trip_planning_request_identity_mismatch", 409)
            if refresh_expired:
                try:
                    checked = validate_planning_bundle(compiler.parent_plan, bundle)
                except WorkspaceError as exc:
                    if exc.code != "trip_planning_evidence_expired":
                        raise
                    # Expiry may precede later integrity/road checks. Verify those
                    # too before replacing evidence; retain the old cache if fetching fails.
                    validate_planning_bundle(compiler.parent_plan, bundle, check_age=False)
                    bundle = None
        if bundle is None:
            if read_only:
                raise WorkspaceError("interest_preview_unavailable", 409)
            stops, hotels, points, required, excluded, start, end, names, access_sources = _catalog(
                compiler, parameters
            )
            fixed_stops = _fixed_replacement(parameters, compiler.parent_plan)
            dated = isinstance(parameters, DatedBigSurParameters)
            if dated and (fixed_stops is None or required != set(VISIT_SOURCES)):
                raise WorkspaceError("trip_planning_dated_route_unsupported", 409)
            fixed_days = None
            if fixed_stops is not None:
                _, parent_config, _ = compiler._runtime_inputs()
                fixed_days = [
                    {
                        "day": day,
                        "start_anchor_id": parent_config.start_anchor_by_day[day],
                        "end_anchor_id": parent_config.end_anchor_by_day[day],
                        "stop_ids": stop_ids,
                    }
                    for day, stop_ids in enumerate(fixed_stops, 1)
                ]
            unvisited = _unvisited_sites(parameters)
            if unvisited:
                # Check the actual solver domain as well as the signed request. A later
                # edit cannot introduce a venue without a new access check.
                if set(stops) != required or required != set(parameters.required_place_ids):
                    raise WorkspaceError("trip_planning_request_requirements_mismatch", 409)
                excluded.update(unvisited)
            official = _official_sources(
                compiler,
                big_sur=not dated and "pfeiffer_big_sur_state_park" not in unvisited,
                hearst=not dated and "hearst_castle" not in unvisited,
                **({"highway": True} if unvisited else {}),
                channel_islands=CHANNEL_ISLANDS in required,
                redwood="redwood_national_park" in required,
                yosemite=bool(getattr(parameters, "additional_yosemite_days", 0)),
                **({"visitor_access": True} if dated else {}),
            )
            if (
                dated
                and next(row["park_access"] for row in official if row["source_id"] == "grant_grove_roads") != "open"
            ):
                raise WorkspaceError("trip_planning_official_access_unresolved", 409)
            if getattr(parameters, "additional_yosemite_days", 0):
                _require_yosemite_access(official)
            if "redwood_national_park" in required and next(
                row["park_access"] for row in official if row["source_id"] == "redwood_conditions"
            ) not in {"open", "open_with_hazards"}:
                raise WorkspaceError("trip_planning_official_access_unresolved", 409)
            fresh = isinstance(parameters, PersonalTripParameters)
            # A new brief has no baseline, even if a different trip is open.
            # Exact swaps carry an explicit promise. The Yosemite template
            # inserts three days after the solve, so its dates do not align.
            revising = (
                compiler.parent_plan.get("parent_plan_id") is not None
                and (not fresh or isinstance(parameters, CheckedTripParameters))
                # The comparison already solves a fixed-hotel alternative.
                # A previous trip's stay penalty can erase the shorter route.
                and not isinstance(parameters, RouteComparisonParameters)
                and fixed_days is None
                and not getattr(parameters, "additional_yosemite_days", 0)
            )
            baseline = {} if fresh else compiler._planning_baseline_bundle or {}
            user_avoid = sorted(set(parameters.avoid_regions) | set(baseline.get("user_avoid_regions", [])))
            avoid_big_sur = bool(user_avoid) or any(row["big_sur_highway_closure"] for row in official)
            park_status = next((row["park_access"] for row in official if row["source_id"] == "big_sur_park"), None)
            if park_status != "open" or avoid_big_sur:
                if "pfeiffer_big_sur_state_park" in parameters.required_place_ids:
                    raise WorkspaceError("trip_planning_official_access_unresolved", 409)
                stops.pop("pfeiffer_big_sur_state_park", None)
                required.discard("pfeiffer_big_sur_state_park")
                excluded.add("pfeiffer_big_sur_state_park")
            context = _trip_context(compiler.parent_plan, parameters, official)
            routing = getattr(compiler, "planning_router", None) or RuntimeRoutingService(
                base_url=compiler.planning_routing_url
                or os.environ.get("PRODUCT_ROUTING_BASE_URL", "http://127.0.0.1:5000")
            )

            def road_table(entity_points):
                try:
                    return routing.table(RouteMatrixRequest(context, entity_points))
                except RuntimeRoutingError as error:
                    raise _routing_preview_failure(error) from None

            if len(points) <= 25:
                matrix = road_table(points)
            else:
                # Keep each router request within its 25-point bound while
                # retaining a complete directed matrix for the longer trip.
                ids = sorted(points)
                cells = {}
                for subset in road_table_requests(ids):
                    cells.update(road_table({key: points[key] for key in subset}).cells)
                matrix = RouteMatrix("route_matrix_" + stable_content_hash(points), context, tuple(ids), cells)
            cells = dict(matrix.cells)
            # Compare uses the original route, so only the parent's legs keep their polylines.
            # Copying every unused pair's polyline duplicates the whole road network into the
            # stored request and the session (75 MB for a default trip, over the 8 MiB file
            # limit of the hosted store). The chosen legs are routed below, and later edits
            # route any other pair they need.
            _, anchors, _ = compiler._runtime_inputs()
            parent_pairs = set()
            for row in compiler.parent_plan["ordered_days"]:
                d = row["day"]
                path = [anchors.start_anchor_by_day[d], *row["stop_ids"], anchors.end_anchor_by_day[d]]
                parent_pairs.update((u, v) for u, v in pairwise(path) if u != v)
            for raw in compiler._base_bundle.route_matrix["cells"]:
                pair = (raw["origin_id"], raw["destination_id"])
                if pair not in parent_pairs:
                    continue
                if pair in cells and len(raw.get("geometry", [])) >= 2:
                    cells[pair] = replace(cells[pair], geometry=tuple(tuple(p) for p in raw["geometry"]))
            validated = set()
            stay_days = getattr(parameters, "stay_days", ())
            for _attempt in range(3):
                matrix = replace(matrix, cells=cells)
                solution = solve_trip(
                    stops={
                        k: v
                        for k, v in stops.items()
                        if not getattr(parameters, "additional_yosemite_days", 0) or k not in YOSEMITE_POIS
                    },
                    hotels=hotels,
                    matrix=matrix,
                    required=required - set(YOSEMITE_POIS)
                    if getattr(parameters, "additional_yosemite_days", 0)
                    else required,
                    start=start,
                    end=end,
                    days=7
                    if getattr(parameters, "additional_yosemite_days", 0)
                    else trip_day_count(parameters, compiler.parent_plan),
                    max_stops_per_day=STOPS_PER_DAY[parameters.pace]
                    if isinstance(parameters, IndividualizedTripParameters)
                    else None,
                    max_drive=pace_limits(parameters)[0],
                    time_limit=8,
                    fixed_days=fixed_days,
                    parent_plan=compiler.parent_plan if revising else None,
                    map_replan=fresh or revising or isinstance(parameters, MapTripParameters) or bool(stay_days),
                    visit_days=parameters.visit_days if fresh else None,
                    closed_days=parameters.closed_suggestion_days() if fresh else None,
                    locked_nights=locked,
                    rest_days_required=pace_limits(parameters)[1],
                    stay_days=stay_days,
                    rest_day_max_drive=pace_limits(parameters)[2],
                )
                if getattr(parameters, "additional_yosemite_days", 0):
                    solution = extend_yosemite_solution(solution, matrix, parameters.max_daily_drive_minutes)
                changed = False
                missing = (pair for day in solution["days"] for pair in _day_edges(day) if pair not in validated)
                for pair, leg in _selected_road_legs(
                    routing, missing, points, avoid_big_sur, batch=getattr(compiler, "comparison_legs", None)
                ):
                    old = cells[pair].require_duration_s()
                    values = {
                        field.name: getattr(leg, field.name)
                        for field in fields(leg)
                        if field.name in RouteMatrixCell.__dataclass_fields__
                    }
                    cells[pair] = RouteMatrixCell(**values, context_snapshot_id=context)
                    validated.add(pair)
                    changed |= abs(old - leg.duration_s) > 1e-5
                if not changed:
                    break
            repriced = changed or getattr(parameters, "additional_yosemite_days", 0)
            if repriced:
                solution["status"] = "FEASIBLE"
                solution["optimality_gap"] = None
                solution["best_bound"] = None
            if repriced or revising:
                # Only the road component changes when a table estimate is
                # replaced by a checked driving leg on this same path.
                solution["driving_minutes"] = sum(
                    cells[u, v].require_duration_s() / 60 for day in solution["days"] for u, v in _day_edges(day)
                )
                solution["optional_visit_penalty_minutes"] = sum(
                    optional_visit_cost(stops[p], day["day"])
                    for day in solution["days"]
                    for p in day["stop_ids"]
                    if p not in required
                )
                price = (
                    solution["driving_minutes"]
                    + solution["optional_visit_penalty_minutes"]
                    + solution.get("preservation_penalty_minutes", 0)
                )
                if repriced:
                    solution["objective_value"] = price
                elif abs(solution["objective_value"] - price) > 1e-4:
                    raise WorkspaceError("trip_planning_solver_result_invalid", 409)
            solution["candidate_stop_ids"] = sorted(stops)
            solution["place_catalog_version"] = CATALOG_VERSION
            matrix = replace(matrix, cells=cells)
            matrix_record = _matrix_record(matrix)
            request_id = "trip_request_" + identity
            generation = stable_content_hash({"request": identity, "context": context})
            run_id = "trip_run_" + generation
            days = solution["days"]
            total_days = len(days)
            selected = []
            end_lodging = compiler.parent_plan["lodging_assignments"][
                str(max(int(d) for d in compiler.parent_plan["lodging_assignments"]))
            ]
            if fresh:
                end_lodging = "hotel_zephyr_san_francisco" if parameters.end_city == "San Francisco" else "the_line_la"
            for day in days:
                for index, stop_id in enumerate(day["stop_ids"], 1):
                    selected.append(
                        {
                            **stops[stop_id],
                            "poi_id": stop_id,
                            "day": day["day"],
                            "stop_order": index,
                            "lodging_id": day["end_anchor_id"] if day["day"] < total_days else end_lodging,
                        }
                    )
            plan = PlanArtifactV2(
                plan_id="plan_" + generation,
                source_run_id=run_id,
                planning_request_id=request_id,
                catalog_snapshot_id="catalog_trip_" + stable_content_hash(points),
                context_snapshot_id=context,
                selected_stops=tuple(selected),
                parent_plan_id=compiler.parent_plan_id,
                day_assignments={s["poi_id"]: s["day"] for s in selected},
                sequence=tuple(s["poi_id"] for s in selected),
                lodging_assignments={
                    str(d["day"]): d["end_anchor_id"] if d["day"] < total_days else end_lodging for d in days
                },
                ordered_days=tuple({"day": d["day"], "stop_ids": d["stop_ids"]} for d in days),
                route_ids_by_day={d["day"]: "trip_route_" + stable_content_hash(d) for d in days},
                owned_constraints=_plan_artifact(compiler.parent_plan).owned_constraints,
                created_at="",
            )
            method = "trip_daily_path_dp_v1" if solution["solver_backend"] == "daily_path_dp" else "trip_milp_v1"
            run = PlannerRun(
                run_id=run_id,
                parent_run_id=compiler.parent_plan["source_run_id"],
                planning_request_id=request_id,
                catalog_snapshot_id=plan.catalog_snapshot_id,
                context_snapshot_id=context,
                planner_specification_id=method,
                method_requested=method,
                method_executed=method,
                execution_status="COMPLETED",
                result_plan_id=plan.plan_id,
                solver_backend=solution["solver_backend"],
                objective_value=solution["objective_value"],
                best_bound=solution["best_bound"],
                optimality_gap=solution["optimality_gap"],
                runtime_seconds=solution["runtime_seconds"],
            )
            bundle = {
                "schema_version": "trip-planning-bundle-v1",
                "created_at": datetime.now(UTC).isoformat(),
                "parent_plan_id": compiler.parent_plan_id,
                "parent_content_hash": compiler.parent_plan["content_hash"],
                "request_id": request_id,
                "parameters": record,
                "effective_parameters": parameters.model_dump(),
                "plan": plan.to_record(),
                "planner_run": run.to_record(),
                "route_matrix": matrix_record,
                "days": days,
                "start_anchor_id": start,
                "end_anchor_id": end,
                "required_stop_ids": sorted(required),
                "excluded_stop_ids": sorted(excluded),
                **({"official_scope": _FIXED_VISITS} if unvisited else {}),
                "official_sources": official,
                "enforced_avoid_big_sur": avoid_big_sur,
                "user_avoid_regions": user_avoid,
                "solver": solution,
                **(
                    {
                        "official_visit_access": california_visit_access(
                            parameters.start_date, plan.day_assignments, place_points=points
                        )
                    }
                    if dated
                    else {}
                ),
                "place_sources": [
                    {
                        "entity_id": p,
                        "latitude": v[0],
                        "longitude": v[1],
                        "name": names.get(p, p),
                        "source_ref": access_sources.get(p, "trip_planning_catalog_v1")
                        if p != "arcata_overnight_area"
                        else "california_statewide_gateway_coordinates_v1; city-center planning base, hotel not selected",
                    }
                    for p, v in points.items()
                ],
                "notices": [
                    "Road times exclude live traffic. Hotel availability is not booked or verified.",
                    *([PARKING["stearns_wharf"].note] if "stearns_wharf" in plan.sequence else []),
                    *([stops[SF_ACADEMY]["access_note"]] if SF_ACADEMY in plan.sequence else []),
                    *([PARKING["griffith_observatory"].note] if "griffith_observatory" in access_sources else []),
                    *([PARKING[end].note] if end in access_sources and end == CITY_ANCHORS["Los Angeles"] else []),
                    *(
                        [
                            f"Personalized profile: {parameters.total_days} days, {parameters.pace} pace, {pace_limits(parameters)[0]:g} driving minutes/day maximum; interests: {', '.join(parameters.interests) or 'existing trip'}. Rest days can stay at the same hotel with no scheduled visits or driving.",
                            rest_day_notice(parameters, planned_rest_days(days, matrix, required, parameters.pace)),
                        ]
                        if isinstance(parameters, IndividualizedTripParameters)
                        else []
                    ),
                    *([YOSEMITE_NOTICE] if getattr(parameters, "additional_yosemite_days", 0) else []),
                    *([NOTICE] if CHANNEL_ISLANDS in plan.sequence else []),
                    *(
                        [
                            stops["redwood_national_park"]["access_note"],
                            "Arcata overnight area is a city-center planning base, not a selected or booked hotel. Final accommodation may change travel time.",
                        ]
                        if "redwood_national_park" in plan.sequence
                        else []
                    ),
                    (
                        "Highway 1 was checked. Park and castle bulletins apply only to scheduled visits on this fixed route."
                        if unvisited
                        else "Pfeiffer Big Sur access is excluded when official notices conflict, report closure, or cannot establish park access."
                    ),
                    "Official bulletins apply at retrieval time; recheck for the actual travel dates.",
                    *(
                        [
                            "Hearst Castle requires a shuttle and a tour ticket. A 180-minute planning allowance is not a reserved tour slot."
                        ]
                        if "hearst_castle" in plan.sequence
                        else []
                    ),
                ],
            }
            bundle["content_hash"] = _hash(bundle)
            checked = validate_planning_bundle(compiler.parent_plan, bundle)
            # The temporary comparison cannot be accepted or restored. A
            # traveler-requested preview always checks and persists its own evidence.
            if getattr(compiler, "comparison_legs", None) is None:
                cache.parent.mkdir(parents=True, exist_ok=True)
                LocalStateLayout._atomic_json_write(cache, bundle)
    if bundle["parameters"] != record or bundle["request_id"] != "trip_request_" + identity:
        raise WorkspaceError("trip_planning_request_identity_mismatch", 409)
    # Reuse only this invocation's check of the same immutable payload. A subsequent
    # request (including acceptance) still revalidates the stored evidence.
    if checked is None:
        checked = validate_planning_bundle(compiler.parent_plan, bundle, check_age=not read_only)
    plan, matrix, config, certificate = checked
    diff = (
        PlanDiffBuilder(default_visit_minutes=45.0, allow_snapshot_transition=True)
        .diff(_plan_artifact(compiler.parent_plan), plan)
        .to_record()
    )
    scenario = {
        **compiler._base_bundle.run_manifest["scenario"],
        "days": bundle["days"],
        "place_sources": bundle["place_sources"],
    }
    source = replace(
        compiler._base_bundle,
        route_matrix=bundle["route_matrix"],
        run_manifest={**compiler._base_bundle.run_manifest, "scenario": scenario},
    )
    old_matrix, old_config, _ = compiler._runtime_inputs()
    receipt = {
        "schema_version": "trip-planning-execution-v1",
        "planning_bundle": bundle,
        "evaluation_certificate": certificate,
        "repair_request": {
            "request_id": bundle["request_id"],
            "user_message": "Whole-trip constrained replan",
            "parameters": bundle["parameters"],
        },
        "plan_diff": diff,
        "solver": bundle["solver"],
        "official_sources": bundle["official_sources"],
        "notices": bundle["notices"],
        **(
            {
                "official_visit_schedule": PlanEvaluator(
                    route_matrix=matrix, config=config
                ).evaluate_time_window_schedule_accounting(plan)
            }
            if config.official_visit_access
            else {}
        ),
        "snapshot_transition": {
            "parent_catalog": compiler.parent_plan["catalog_snapshot_id"],
            "child_catalog": plan.catalog_snapshot_id,
            "parent_context": compiler.parent_plan["context_snapshot_id"],
            "child_context": plan.context_snapshot_id,
        },
    }
    eligible = certificate["comparison_eligibility"] == "eligible"
    return CompiledDraftPreview(
        state="eligible" if eligible else "ineligible",
        reason=None if eligible else "independent_evaluation_failed",
        source_request_id=bundle["request_id"],
        operations=operations,
        source_bundle=source,
        child_plan=plan.to_record(),
        diff=diff,
        certificate=certificate,
        planner_run=bundle["planner_run"],
        parent_route_legs=_route_legs(
            _plan_artifact(compiler.parent_plan),
            old_matrix,
            old_config.start_anchor_by_day,
            old_config.end_anchor_by_day,
        ),
        route_legs=_route_legs(plan, matrix, config.start_anchor_by_day, config.end_anchor_by_day),
        execution_mode="trip_replan_independent_evaluation",
        runtime_execution=receipt,
    )
