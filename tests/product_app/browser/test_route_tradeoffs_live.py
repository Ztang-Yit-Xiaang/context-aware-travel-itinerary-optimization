"""Real, opt-in OpenAI / road / Chrome test. No seeded history or direct mutations."""

import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse

import pytest
from test_e2e1_live_copilot_chat import CHROME, _wait_evidence_route, expect, sync_playwright

BASE = os.environ.get("PRODUCT_E2E_BASE_URL", "")
# The user never tells Copilot how to rank. These policies control only which
# rendered button to click after the order has been recorded.
CRITERIA = {"visits": "Two extra stops", "nights": "Same overnight stays", "drive": "Least driving"}
ASK = "Compare routes with Point Lobos."
FOUR = ["Golden Gate Bridge", "Yosemite National Park", "Stearns Wharf", "Griffith Observatory"]


def _preview(page, places):
    page.locator("#plan-own-trip").click()
    brief = f"{len(places)} days from San Francisco to Los Angeles. Active pace.\n"
    brief += "\n".join(f"Day {i}: {p}" for i, p in enumerate(places, 1))
    page.locator("#brief-text").fill(brief)
    page.get_by_role("button", name="Review with Copilot").click()
    sent = []

    def audit(request):
        if request.method == "POST" and urlparse(request.url).path.endswith("/copilot/messages"):
            sent.append(request.method)

    def preview_response(response):
        return response.request.method == "POST" and urlparse(response.url).path.endswith("/preview")

    button = page.get_by_role("button", name="Preview my trip", exact=True)
    expect(button).to_be_visible(timeout=35000)
    page.on("request", audit)
    with page.expect_response(preview_response, timeout=60000) as preview:
        button.click()
    response = preview.value
    if response.status == 409 and response.json().get("detail") == "official_source_unavailable":
        # A temporary bulletin failure must leave the existing trip active.
        # Retry only the actual road check of that draft, with no new message.
        expect(page.locator("#inline-accept")).to_have_count(0)
        expect(page.locator("#copilot-lifecycle")).to_contain_text("official road or park bulletin")
        with page.expect_response(preview_response, timeout=60000) as retry:
            page.locator("#inline-preview").click()
        response = retry.value
    assert response.ok, response.status
    page.remove_listener("request", audit)
    assert not sent, "Road verification must not repeat the paid trip request"
    expect(page.locator("#inline-accept")).to_be_enabled(timeout=60000)
    page.get_by_role("button", name="Itinerary", exact=True).click()
    expect(page.locator("#trip-kind")).to_have_text("Trip preview")
    expect(page.locator("#day-list button")).to_have_count(len(places))
    for i, p in enumerate(places):
        expect(page.locator("#day-list button").nth(i)).to_contain_text(p)


def _menu(page, text):
    if not page.locator("#copilot-input").is_visible():
        page.locator("#open-copilot").click()
    save = page.locator("#inline-accept")
    expect(save).to_be_enabled(timeout=30000)
    original = save.element_handle()
    page.locator("#copilot-input").fill(text)
    page.get_by_role("button", name="Send message").click()
    expect(page.locator("#copilot-submit")).to_have_attribute("data-mode", "send", timeout=90000)
    cards = page.locator("#conversation .indoor-option")
    expect(cards).to_have_count(3, timeout=15000)
    choices = [c.inner_text() for c in cards.all()]
    assert all("Point Lobos" in t and "driving in total" in t for t in choices)
    assert original.is_visible() and original.is_enabled(), "A chat-only choice remounted the checked preview"
    return choices


def _choose(cards, criterion):
    matches = [i for i, text in enumerate(cards, 1) if CRITERIA[criterion] in text]
    assert len(matches) == 1, cards
    return matches[0]


def _rendered(page):
    surface = page.locator('[data-map-ready="true"][data-rendered-geometry-hash]')
    expect(surface).to_be_visible(timeout=30000)
    assert "point_lobos" in surface.get_attribute("data-rendered-marker-ids")
    return [surface.get_attribute("data-rendered-" + field) for field in ("map-plan-id", "geometry-hash")]


def _count(page, saved, previewed):
    page.locator("#open-copilot").click()
    if not page.locator("#tastes-summary").is_visible():
        page.locator("#tastes-title").click()
    expect(page.locator("#tastes-summary")).to_contain_text(
        f"Route comparisons · {saved} saved, {previewed} in preview"
    )


@pytest.mark.skipif(
    urlparse(BASE).hostname not in {"localhost", "127.0.0.1"}
    or os.environ.get("PRODUCT_E2E_ROUTE_CHOICES_DISPOSABLE") != "1",
    reason="Requires a disposable local server with OpenAI and live road access",
)
@pytest.mark.parametrize("criterion", CRITERIA)
def test_route_picks_transfer_to_other_itineraries_and_undo(tmp_path, criterion):
    evidence = Path(os.environ.get("PRODUCT_E2E_ROUTE_EVIDENCE_DIR", tmp_path)) / criterion
    evidence.mkdir(parents=True, exist_ok=True)
    rows, errors = [], []
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(**({"executable_path": str(CHROME)} if CHROME.is_file() else {}))
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_default_timeout(35000)
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        try:
            page.goto(BASE.rstrip("/") + "/app/itinerary", wait_until="domcontentloaded")
            for i, places in enumerate([FOUR, ["UC Berkeley", *FOUR[1:]], [FOUR[0], *FOUR[2:]]]):
                _preview(page, places)
                first_night = (
                    page.locator("#day-list button").first.inner_text().partition("Stay · ")[2].splitlines()[0]
                )
                assert first_night
                neutral = _menu(page, "Just this once, compare routes with Point Lobos.")
                ranked = _menu(
                    page,
                    "What different routes could we take if we included Point Lobos on this trip?" if i == 0 else ASK,
                )

                # Remove only the heading with its rank and personalization label.
                def contents(items):
                    return sorted(text.partition("\n")[2] for text in items)

                assert contents(neutral) == contents(ranked)
                before, pick = _choose(neutral, criterion), _choose(ranked, criterion)
                rows.append(dict(places=places, prior=before, learned=pick, neutral=neutral, ranked=ranked))
                (evidence / "choices.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False), "utf-8")
                if i == 0:
                    assert neutral == ranked
                    picked = _menu(page, f"I'll take route {pick}")
                    assert contents(picked) == contents(ranked)
                    assert "Your pick" in picked[pick - 1]
                    expect(page.locator("#tastes-summary")).to_contain_text("1 picked in chat")
                    expect(page.locator("#day-list")).not_to_contain_text("Point Lobos")
                else:
                    assert "Based on your choices" in ranked[0]
                if i == 1:
                    page.set_viewport_size({"width": 390, "height": 844})
                button = page.get_by_role("button", name=re.compile(rf"^Preview trip · Route {pick} ·"))
                button.scroll_into_view_if_needed()
                page.screenshot(path=evidence / f"{i}-options.png")
                button.click()
                expect(page.locator("#day-list")).to_contain_text("Point Lobos", timeout=60000)
                expect(page.locator("#inline-accept")).to_be_enabled(timeout=30000)
                snapshot = _rendered(page)
                days = page.locator("#day-list").inner_text()
                night = re.search(r"Night 1 · (.+) → (.+)", ranked[pick - 1])
                hotel = night[2] if night else first_night
                assert hotel in days
                assert ("MOXI" in days) == ("MOXI" in ranked[pick - 1])
                page.screenshot(path=evidence / f"{i}-preview.png")
                _count(page, i, 1)
                page.locator("#close-copilot").click()
                page.locator("#inline-accept").click()
                page.get_by_role("button", name="Save trip", exact=True).click()
                expect(page.locator("#trip-kind")).to_have_text("Saved trip", timeout=30000)
                page.reload(wait_until="domcontentloaded")
                expect(page.locator("#trip-kind")).to_have_text("Saved trip", timeout=30000)
                assert _rendered(page) == snapshot
                expect(page.locator("#day-list")).to_contain_text("Point Lobos")
                page.get_by_role("button", name=re.compile("^Trip checks ·")).click()
                review = page.locator("#workspace-content [data-evidence-scope='accepted']")
                expect(review).to_have_attribute("data-evidence-plan-id", snapshot[0])
                expect(review.locator(".road-story")).to_be_visible()
                expect(review.locator(".visit-checks")).to_be_hidden()
                assert _wait_evidence_route(page) == "Your route, day by day"
                expect(page.get_by_text(re.compile(r"eligible with \d+/\d+ road-validated legs"))).to_be_visible()
                row = page.get_by_role("row", name=re.compile("Point Lobos"))
                expect(row).to_be_visible()
                expect(page.get_by_role("row", name=re.compile("^Day 1 ·")).first).to_contain_text(hotel)
                page.screenshot(path=evidence / f"{i}-checks.png")
                page.get_by_role("button", name="Back to trip").click()
                _count(page, i + 1, 0)
                page.locator("#new-chat").click()
                expect(page.locator("#conversation .message-user")).to_have_count(0)
                page.locator("#close-copilot").click()
                page.set_viewport_size({"width": 1440, "height": 900})
            page.get_by_text("Saved trip details and undo", exact=True).click()
            page.locator("#undo-accepted").click()
            page.get_by_role("button", name="Undo change", exact=True).click()
            expect(page.locator("#day-list")).to_contain_text("UC Berkeley", timeout=30000)
            _count(page, 2, 0)
            assert not errors
        except BaseException:
            page.screenshot(path=evidence / "failure.png")
            raise
        finally:
            browser.close()
