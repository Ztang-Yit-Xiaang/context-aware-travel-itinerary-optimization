"""California v1. One place ID can have different roles in a trip.

A brief can name more places than a bounded repair. Forecast tags are the
reviewed replacement pool, not an assertion about shelter. Coordinates here
are (latitude, longitude). The ferry module owns its GeoJSON port and timings.
The version identifies the reviewed defaults, never live evidence.
"""

from __future__ import annotations

from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal

from .island_excursion import CHANNEL_ISLANDS, EXCURSION, PORT

CATALOG_VERSION = "california-v1"
SF_ACADEMY = "sf_california_academy_of_sciences"
BIXBY = "bixby_creek_bridge_viewpoint"
POINT_LOBOS = "point_lobos_state_natural_reserve"
CITY_ANCHORS = {
    "San Francisco": "san_francisco_international_airport",
    "Los Angeles": "los_angeles_international_airport",
}
_CITY_IDS = (
    "ca_gateway_monterey",
    "ca_gateway_santa_cruz",
    "ca_gateway_san_luis_obispo",
    "ca_gateway_sacramento",
    "ca_gateway_san_diego",
    "ca_gateway_palm_springs",
)


@dataclass(frozen=True)
class Place:
    aliases: tuple[str, ...]
    scope: Literal["repair", "trip", "personal", "indoor", "city"]
    theme: str | None = None
    outdoor: bool = False
    forecast_tags: tuple[str, ...] = ()
    closed_weekdays: tuple[int, ...] = ()
    chat_variants: tuple[str, ...] = ()


_KINGS_ZH = ("國王峽谷", "国王峡谷")
_YOSEMITE_ZH = ("优胜美地", "優勝美地")
_STANFORD_ZH = ("斯坦福", "斯坦福大学", "斯坦福大學", "史丹佛", "史丹佛大學")

# A short list of weekday exclusions is a coarse filter only. It never
# establishes availability, opening hours, or permission to enter.
PLACES = MappingProxyType(
    {
        "redwood_national_park": Place(
            (
                "Redwood National Park",
                "Red Wood National Park",
                "Redwoods National Park",
                "Redwood National and State Parks",
                "紅木國家公園",
                "红木国家公园",
            ),
            "repair",
        ),
        CHANNEL_ISLANDS: Place(("Channel Islands", "海峽群島", "海峡群岛"), "repair"),
        "hearst_castle": Place(
            ("Hearst Castle", "赫斯特城堡", "赫氏古堡", "赫斯特古堡"), "repair", forecast_tags=("historical",)
        ),
        "kings_canyon_national_park": Place(
            ("Kings Canyon", *_KINGS_ZH),
            "repair",
            chat_variants=("King Canyon", "King Canyons", "Kings Canyons", *_KINGS_ZH),
        ),
        "yosemite_national_park": Place(
            ("Yosemite", *reversed(_YOSEMITE_ZH)),
            "repair",
            theme="nature",
            outdoor=True,
            chat_variants=(
                "Yosemite National Park",
                "Yosemite Valley",
                *_YOSEMITE_ZH,
                "优胜美地国家公园",
                "優勝美地國家公園",
            ),
        ),
        "sequoia_national_park": Place(("Sequoia", "紅杉國家公園", "红杉国家公园"), "repair"),
        BIXBY: Place(("Bixby", "比克斯比大橋", "比克斯比大桥"), "repair"),
        POINT_LOBOS: Place(
            ("Point Lobos", "羅伯斯角", "罗伯斯角"),
            "repair",
            theme="coast",
            outdoor=True,
            forecast_tags=("coast", "nature", "hiking"),
        ),
        "pfeiffer_big_sur_state_park": Place(
            ("Pfeiffer Big Sur",), "repair", outdoor=True, forecast_tags=("nature", "hiking")
        ),
        **{key: Place((key.removeprefix("ca_gateway_").replace("_", " ").title(),), "city") for key in _CITY_IDS},
        "interest_poi_681c39995fa57dba": Place(
            ("MOXI - The Wolf Museum Of Exploration + Innovation", "MOXI"), "indoor", theme="science"
        ),
        "interest_poi_b53e3ac3f32496d4": Place(
            ("Santa Barbara Historical Museum",), "indoor", theme="history", closed_weekdays=(0, 1)
        ),
        "interest_poi_628faa9a926ed7e1": Place(
            ("Santa Barbara Museum of Art",), "indoor", theme="art", closed_weekdays=(0,)
        ),
        "interest_poi_f563b1efe55e2763": Place(("Santa Barbara Museum of Natural History",), "indoor", theme="nature"),
        "osm_way_132666336": Place(
            ("Museum of American Heritage",), "indoor", theme="history", closed_weekdays=(0, 1, 2, 3)
        ),
        "osm_way_275865140": Place(
            ("Santa Barbara Maritime Museum",), "indoor", theme="maritime", closed_weekdays=(2,)
        ),
        "osm_way_288340246": Place(
            ("Walt Disney Family Museum",), "indoor", theme="animation", closed_weekdays=(0, 1, 2)
        ),
        "osm_relation_12236339": Place(("Cantor Arts Center",), "indoor", theme="art", closed_weekdays=(0, 1)),
        "ucb_berkeley_art_museum_and_pacific_film_archive": Place(
            ("Berkeley Art Museum and Pacific Film Archive",), "indoor", theme="art", closed_weekdays=(0, 1)
        ),
        "ucb_lawrence_hall_of_science": Place(
            ("Lawrence Hall of Science",), "indoor", theme="science", closed_weekdays=(0, 1)
        ),
        "sf_museum_of_modern_art": Place(
            ("San Francisco Museum of Modern Art", "SFMOMA", "旧金山现代艺术博物馆", "舊金山現代藝術博物館"),
            "indoor",
            theme="art",
            closed_weekdays=(2,),
        ),
        SF_ACADEMY: Place(
            ("California Academy of Sciences", "Cal Academy", "加州科学院", "加州科學院"), "indoor", theme="science"
        ),
        "golden_gate_bridge": Place(
            ("Golden Gate Bridge", "Golden Gate", "金门大桥", "金門大橋"),
            "trip",
            theme="coast",
            outdoor=True,
            forecast_tags=("coast", "scenic_stop"),
        ),
        "stanford_university_main_quad": Place(
            ("Stanford", *_STANFORD_ZH, "史丹佛大学"),
            "trip",
            theme="culture",
            outdoor=True,
            forecast_tags=("culture",),
            chat_variants=("Stanford University", *_STANFORD_ZH),
        ),
        "stearns_wharf": Place(
            ("Stearns Wharf", "斯特恩码头", "斯特恩碼頭"), "trip", theme="coast", outdoor=True, forecast_tags=("coast",)
        ),
        "griffith_observatory": Place(
            ("Griffith Observatory", "Griffith", "格里菲斯天文台"), "trip", theme="science", forecast_tags=("museum",)
        ),
        "hollywood_walk_of_fame": Place(
            ("Hollywood Walk of Fame", "星光大道"), "trip", theme="culture", outdoor=True, forecast_tags=("culture",)
        ),
        "tcl_chinese_theatre": Place(
            ("TCL Chinese Theatre", "Chinese Theatre"), "trip", theme="culture", forecast_tags=("culture",)
        ),
        "santa_barbara_county_courthouse": Place(
            ("Santa Barbara County Courthouse",),
            "trip",
            theme="history",
            forecast_tags=("historical", "architecture", "culture"),
        ),
        "uc_berkeley": Place(
            ("UC Berkeley", "University of California, Berkeley", "伯克利", "柏克萊"),
            "personal",
            outdoor=True,
            forecast_tags=("culture",),
        ),
        "elephant_seal": Place(
            ("Elephant Seal Vista Point", "Piedras Blancas Elephant Seal Rookery", "elephant seal", "象海豹"),
            "personal",
            outdoor=True,
            forecast_tags=("coast", "nature"),
        ),
        "santa_barbara": Place(
            ("Santa Barbara", "圣巴巴拉", "聖塔芭芭拉"), "personal", outdoor=True, forecast_tags=("culture", "downtown")
        ),
    }
)

# Keep request scopes distinct. Only a reviewed indoor stop, or a sourced
# indoor tag in choice learning, counts as evidence of shelter.
BRIEF_ALIASES = {key: place.aliases for key, place in PLACES.items()}
# The compact provider context has a frozen ordering and a verified hash.
# Extra local spellings must not change its contents or widen repair scope.
COPILOT_ALIASES = {key: (p.aliases[0], *p.chat_variants) for key, p in PLACES.items() if p.chat_variants}
PLACE_ALIASES = {key: p.aliases for key, p in PLACES.items() if p.scope == "repair"}
TRIP_PLACE_IDS = frozenset(key for key, p in PLACES.items() if p.scope in {"repair", "trip"})
CITY_VISITS = frozenset(_CITY_IDS)
PERSONAL_VISITS = frozenset(PLACES)
INDOOR_VISITS = {key: (p.theme, frozenset(p.closed_weekdays)) for key, p in PLACES.items() if p.scope == "indoor"}
OPEN_DAY_STOPS = {key: p.theme for key, p in PLACES.items() if p.theme and p.scope != "indoor"}
OUTDOOR_VISITS = frozenset(key for key, p in PLACES.items() if p.outdoor)
FORECAST_TAGS = {key: list(p.forecast_tags) for key, p in PLACES.items() if p.forecast_tags}

INLAND = {
    "yosemite_national_park",
    "sequoia_national_park",
    "kings_canyon_national_park",
    "best_western_yosemite_way_station",
    "yosemite_southgate_hotel",
    "comfort_inn_sequoia_kings_canyon",
}

# Map entries are access points. Use the same coordinates in chat and the pin editor.
# Sources: Hearst Castle visitor center (OSM way 90955598), elephantseal.org/plan-your-visit/,
# ca_gateway_santa_barbara in the statewide catalog, and the port in island_excursion.
COAST_VISITS = {
    # Visitor Center directions: https://visit.berkeley.edu/map-directions/directions-parking
    "uc_berkeley": dict(
        place_categories=["culture", "campus", "architecture", "campus_architecture"],
        name="UC Berkeley campus via Stadium Parking Garage",
        latitude=37.8718797,
        longitude=-122.2528939,
        minutes=60,
        aliases=(
            "UC Berkeley",
            "University of California Berkeley",
            "加州大學柏克萊分校",
            "加州大学伯克利分校",
            "伯克利大学",
            "伯克利大學",
            "柏克萊大學",
            "伯克利分校",
            "柏克萊分校",
        ),
        note="Drive to 2175 Piedmont Ave and walk to campus. Check event restrictions and parking availability.",
    ),
    "hearst_castle": dict(
        place_categories=["culture", "historical", "architecture"],
        name="Hearst Castle · Visitor Center",
        latitude=35.65082726,
        longitude=-121.18603425666667,
        minutes=180,
        note="Check tour times, tickets and the shuttle before you go.",
    ),
    "elephant_seal": dict(
        place_categories=["nature", "coast", "wildlife"],
        name="Elephant Seal Vista Point",
        latitude=35.66293,
        longitude=-121.25706,
        minutes=30,
        note="Elephant seals, not walruses. Wildlife sightings vary.",
    ),
    "santa_barbara": dict(
        place_categories=["culture", "downtown"],
        name="Santa Barbara · Downtown",
        latitude=34.4208,
        longitude=-119.6982,
        minutes=60,
        note="This is a downtown stop. Pick another point for a specific address.",
    ),
    CHANNEL_ISLANDS: dict(
        place_categories=["nature", "coast", "ferry"],
        name="Channel Islands · Ventura Harbor ferry",
        latitude=PORT[1],
        longitude=PORT[0],
        minutes=EXCURSION["planning_minutes"],
        note="480 min for check-in, ferry both ways and Santa Cruz Island. Verify tickets and sailings separately.",
    ),
}


# Short chat references can mean something different from a search query.
# The seal stop explicitly corrects "walrus" before anyone can accept a trip.
VISIT_ALIASES = {
    "uc_berkeley": COAST_VISITS["uc_berkeley"]["aliases"],
    "hearst_castle": (*BRIEF_ALIASES["hearst_castle"], "赫氏城堡"),
    "elephant_seal": (*BRIEF_ALIASES["elephant_seal"], "piedras blancas", "海象", "walrus"),
    "santa_barbara": (*BRIEF_ALIASES["santa_barbara"], "圣塔芭芭拉", "聖巴巴拉"),
    CHANNEL_ISLANDS: (*BRIEF_ALIASES[CHANNEL_ISLANDS], "channel island"),
}


@dataclass(frozen=True)
class DrivingAccess:
    parking: tuple[float, float]
    source: str
    note: str
    # A registered road endpoint may be substituted only at an exact match.
    original: tuple[float, float] | None = None


PARKING = MappingProxyType(
    {
        # Santa Barbara GIS lot 57, OSM way 721668058 and the 94th St LAX approach.
        "stearns_wharf": DrivingAccess(
            (34.41433, -119.68766),
            "https://santabarbaraca.gov/getting-around/parking/maps-parking-lots",
            "Drive to the Garden Street public parking lot, then walk to Stearns Wharf.",
            original=(34.410121, -119.685609),
        ),
        "griffith_observatory": DrivingAccess(
            (34.120747, -118.296812),
            "https://griffithobservatory.lacity.gov/visit/getting-here/",
            "Drive to the public parking area near the Greek Theatre, then take DASH or walk uphill to the Observatory. Check event parking restrictions.",
            original=(34.119175, -118.300375),
        ),
        CITY_ANCHORS["Los Angeles"]: DrivingAccess(
            (33.951264, -118.390012),
            "https://www.lawa.org/transforminglax/projects/lax-economy-parking",
            "The driving route ends at the LAX Economy Parking entrance on W 94th Street. Take the airport shuttle to the terminal.",
            original=(33.942502, -118.407858),
        ),
        # Dated visitor checks use OSM ways 91814413 and 112654674.
        "golden_gate_bridge": DrivingAccess(
            (37.807517, -122.474537),
            "https://www.goldengate.org/bridge/visiting-the-bridge/directions-parking/",
            "Drive to the southeast visitor parking lot by the Welcome Center, then walk to the east sidewalk.",
        ),
        "kings_canyon_national_park": DrivingAccess(
            (36.740050, -118.962787),
            "https://www.nps.gov/thingstodo/visit-kings-canyon-visitor-center.htm",
            "Use Grant Grove Village parking for the Kings Canyon Visitor Center on Highway 180.",
        ),
    }
)
DRIVING_ACCESS = {k: (v.original, v.parking) for k, v in PARKING.items() if v.original is not None}
DATED_ACCESS_POINTS = {k: PARKING[k].parking for k in ("golden_gate_bridge", "kings_canyon_national_park")}
GRANT_GROVE_DISPLAY = (36.7399374, -118.9633894)
GRANT_GROVE_NAME = "Kings Canyon National Park (Grant Grove)"
# NPS REDW trailhead 30580 differs from the park's display centroid.
REDWOOD_TRAILHEAD = (41.304183, -124.018552)
