from __future__ import annotations

import gc
from collections.abc import Callable, Iterator

import pytest
from fastapi.dependencies import models as dependency_models

from itinerary_system.product_app.models import ComponentHealthV1
from itinerary_system.product_app.runtime import ProductRuntime


@pytest.fixture(autouse=True)
def fastapi_dependency_cache_cleanup() -> Iterator[Callable[[], None]]:
    """Release closed test apps without changing any running app's artifacts."""

    names = ("_is_gen_callable_cached", "_is_async_gen_callable_cached", "_is_coroutine_callable_cached")
    caches = [getattr(dependency_models, name, None) for name in names]

    def clear() -> None:
        # FastAPI's classification keys retain handler closures.
        # These are derived booleans, not app state; live handlers recompute them.
        for cache in caches:
            if callable(getattr(cache, "cache_clear", None)):
                cache.cache_clear()
        gc.collect()

    yield clear
    # Pure parser and contract tests never register FastAPI handlers. Avoid
    # traversing the entire Python heap after each of their parameter cases.
    if any(not hasattr(cache, "cache_info") or cache.cache_info().currsize for cache in caches):
        clear()


@pytest.fixture(autouse=True)
def deterministic_product_routing_health(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep product tests independent of a developer's local OSRM process.

    RuntimeRoutingService has focused transport/contract tests.  Tests that
    construct the whole FastAPI application should not wait on or infer
    readiness from port 5000 unless they explicitly exercise that boundary.
    """

    monkeypatch.setattr(
        ProductRuntime,
        "_probe_routing",
        lambda self: ComponentHealthV1("routing", "ready", False, "runtime_osrm_ready"),
    )


@pytest.fixture
def without_frozen_move_legs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Serve the coherent demo with the earlier Pfeiffer/Point Lobos road delta.

    The registered delta also freezes every cross-day move leg, so a day edit in
    the demo never needs a runtime road. Tests of the runtime road path (fetch,
    cache, fail closed) opt in here to keep those legs absent.
    """
    from pathlib import Path

    from itinerary_system.product_app import service
    from itinerary_system.product_app.route_delta import load_frozen_route_delta

    root = Path(__file__).resolve().parents[2]
    descriptor = root / "results/route_deltas/product_pfeiffer_point_lobos_20260908_v1/descriptor.json"
    expected = "525e1bb70f864759957a9e7fb34dc3901ca31ed72424c1fdf6bbaf30bef32c9e"
    original = service.configured_route_matrix

    def earlier_delta(repository_root, run_id, base, *, shared_geometry):
        if run_id != "california_coast_coherent_demo_v1":
            return original(repository_root, run_id, base, shared_geometry=shared_geometry)
        return load_frozen_route_delta(repository_root, descriptor, expected, base, shared_geometry=shared_geometry)

    monkeypatch.setattr(service, "configured_route_matrix", earlier_delta)


@pytest.fixture(autouse=True)
def offline_nearby_transport(monkeypatch):
    from itinerary_system.product_app import nearby_places

    original = nearby_places._fetch

    def unavailable(_query):
        raise OSError("network disabled in automated tests")

    monkeypatch.setattr("itinerary_system.product_app.nearby_places._fetch", unavailable)
    return original


@pytest.fixture(autouse=True)
def forecast_failures_forgotten():
    # The chat waits a minute before asking a failed forecast grid again. One test's outage
    # must not hold back the next test's forecast.
    from itinerary_system.product_app import trip_forecast

    trip_forecast._recent_failures.clear()
