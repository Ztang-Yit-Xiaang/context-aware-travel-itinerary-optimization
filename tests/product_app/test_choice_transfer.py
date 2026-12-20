"""Transfer only comparisons that distinguish tastes from trip constraints."""

from datetime import date
from pathlib import Path

import pytest

from itinerary_system.product_app.interest_regions import load_exploration_catalog
from itinerary_system.product_app.trip_brief import _local_brief
from itinerary_system.product_app.trip_planning import INDOOR_VISITS, indoor_closed

SF_ART = "sf_museum_of_modern_art"
SF_SCIENCE = "sf_california_academy_of_sciences"


@pytest.mark.parametrize("name", ["San Francisco Museum of Modern Art", "舊金山現代藝術博物館"])
def test_sf_catalog_matches_brief_and_weekly_closure(name):
    places, _ = load_exploration_catalog(Path(__file__).resolve().parents[2])
    rows = {row["place_id"]: row for row in places}
    for key, theme in ((SF_ART, "art"), (SF_SCIENCE, "science")):
        assert {"indoor", theme}.issubset(rows[key]["place_categories"])
        assert rows[key]["source_refs"][0].startswith("https://")
        assert INDOOR_VISITS[key][0] == theme
    plan = _local_brief(f"3 days San Francisco to Los Angeles\nDay 1 {name}\nDay 2 California Academy of Sciences")
    assert (plan.start, plan.finish) == ("San Francisco", "Los Angeles")
    assert [(visit.place_id, visit.day) for visit in plan.visits] == [(SF_ART, 1), (SF_SCIENCE, 2)]
    assert indoor_closed(date(2026, 12, 23), *INDOOR_VISITS[SF_ART])
    assert not indoor_closed(date(2026, 12, 22), *INDOOR_VISITS[SF_ART])
