"""Day-card and park pin visibility, separate from the four fixed workspace evidence journeys."""

from pathlib import Path

import pytest
from waypoint_ui_fixture import OBSERVE_REAL_MAPS

pytest.importorskip("playwright.sync_api")
from test_e2e1_live_copilot_chat import CHROME, _capture_ready, _map_ack, expect, sync_playwright
from test_workspace_stability_live import BASE_URL, _probe_selected_marker


@pytest.mark.skipif(not BASE_URL, reason="Requires isolated real application server")
@pytest.mark.parametrize("width,height", [(1440, 900), (1024, 768), (390, 844)])
def test_day_selection_keeps_the_itinerary_pin_reachable(tmp_path: Path, width: int, height: int) -> None:
    mobile = width == 390
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(
            headless=True, **({"executable_path": str(CHROME)} if CHROME.is_file() else {})
        )
        context = browser.new_context(viewport={"width": width, "height": height}, is_mobile=mobile, has_touch=mobile)
        context.add_init_script(OBSERVE_REAL_MAPS)
        page = context.new_page()
        try:
            page.goto(f"{BASE_URL}/app/itinerary", wait_until="domcontentloaded")
            _map_ack(page)
            # Park visitor areas can be far from the itinerary pin. On desktop,
            # Yosemite and Stearns Wharf sit behind opposite edges of the map.
            second = (4, "sequoia_national_park") if mobile else (6, "stearns_wharf")
            for day, stop in ((3, "yosemite_national_park"), second):
                if mobile and day != 3:
                    page.locator('.mobile-nav [data-route="/app/itinerary"]').tap()
                card = page.locator(f'.day-card[data-day="{day}"]')
                card.tap() if mobile else card.click()
                expect(card).to_have_attribute("aria-pressed", "true")
                expect(page.locator(f'[data-geo-stop="{stop}"]')).to_have_attribute("aria-pressed", "true")
                if mobile:
                    expect(page.locator("#interest-radius")).to_be_visible(timeout=30_000)
                _capture_ready(page, tmp_path / f"day{day}.png", full_page=False)
                _probe_selected_marker(page, tmp_path, f"day{day}", check=True)
                if not mobile and day == 3:
                    toggle = page.locator("#collapse-destination-details")
                    expand = page.locator("#expand-destination-details")
                    for button, mode, expanded in (
                        (toggle, "show", "true"),
                        (expand, "expand", "true"),
                        (expand, "compact", "false"),
                    ):
                        button.click()
                        expect(button).to_have_attribute("aria-expanded", expanded)
                        _capture_ready(page, tmp_path / f"{mode}.png", full_page=False)
                        _probe_selected_marker(page, tmp_path, mode, check=True)
                    toggle.click()
        finally:
            context.close()
            browser.close()
