"""Offline layout and hit testing for the Copilot dock and mobile trip review."""

from pathlib import Path
from urllib.parse import urlsplit

import pytest

pytest.importorskip("playwright.sync_api")
from playwright.sync_api import Error, sync_playwright

STATIC = Path(__file__).resolve().parents[3] / "src/itinerary_system/product_app/static"
ORIGIN = "https://copilot-layout.test"
PROPOSAL = """
<article class="message message-assistant">
  <span class="avatar">C</span>
  <div>
    <strong>OpenAI Copilot</strong>
    <p>The seven-day preview starting 2026-11-16 keeps the original days and lodging,
      swaps Bixby for Point Lobos, and checks Golden Gate visitor parking, Grant Grove and all eight visit times.</p>
    <div class="copilot-proposal-list"><div class="copilot-proposal-card">
      <strong class="copilot-card-eyebrow">Typed suggestion</strong>
      <p>Check the fixed seven-day route from 2026-11-16.</p>
      <small>Suggestion only · no itinerary change has been applied.</small>
    </div></div>
    <div class="copilot-proposal-actions">
      <button type="button" data-icon="map">Show on map</button>
      <div class="copilot-proposal-action-row">
        <strong class="copilot-action-target">Check the fixed seven-day route from 2026-11-16.
          Preview compares arrival and visit times with official access hours.</strong>
        <button type="button" data-icon="preview" class="copilot-primary-action">Preview this repair</button>
        <button type="button" data-icon="done" disabled>Added to draft</button>
        <p class="copilot-proposal-note">This exact suggestion is staged. Preview will run the
          deterministic repair and independent evaluation.</p>
      </div>
      <button type="button" data-icon="compare">Compare</button>
      <button type="button" data-icon="evidence">Review evidence</button>
    </div>
  </div>
</article>
"""


@pytest.fixture(scope="module")
def layout_browser():
    with sync_playwright() as runtime:
        channel = {} if Path(runtime.chromium.executable_path).is_file() else {"channel": "chrome"}
        try:
            browser = runtime.chromium.launch(args=["--disable-background-networking"], **channel)
        except Error as error:
            if "not found" in str(error) or "Executable doesn't exist" in str(error):
                pytest.skip("Requires installed Playwright Chromium or Chrome")
            raise
        yield browser
        browser.close()


def test_phone_legend_remains_available_with_a_selected_stop(layout_browser):
    page = layout_browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    try:
        page.set_content("""
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <main id="workspace-content"><div class="map-stage geographic-map-stage">
              <div id="geographic-map" class="geographic-canvas"></div>
              <div class="map-legend">Selected day</div>
              <section class="map-context-card destination-details is-collapsed">Selected stop</section>
            </div></main>""")
        page.add_style_tag(path=STATIC / "css/app.css")
        legend = page.locator(".map-legend")
        assert legend.is_visible()
        assert legend.bounding_box()["y"] >= page.locator("#geographic-map").bounding_box()["height"]
        assert legend.evaluate("el => getComputedStyle(el).position") == "static"
    finally:
        page.close()


@pytest.mark.parametrize(
    ("width", "height", "keyboard_bottom"),
    [
        (470, 586, 0),
        (390, 480, 0),
        (390, 844, 0),
        (390, 844, 500),
        (320, 568, 0),
        (668, 320, 0),
        (844, 390, 0),
        (915, 412, 0),
        (1280, 720, 0),
        (1360, 960, 0),
    ],
)
def test_copilot_proposal_actions_fit_and_receive_input(layout_browser, width, height, keyboard_bottom):
    mobile = width <= 820
    context = layout_browser.new_context(
        viewport={"width": width, "height": height},
        is_mobile=mobile,
        has_touch=mobile,
        offline=True,
        service_workers="block",
    )
    try:
        assets = {
            "/": STATIC / "index.html",
            "/static/css/app.css": STATIC / "css/app.css",
            "/static/vendor/fonts/tabler-buttons-3.34.1.woff": STATIC / "vendor/fonts/tabler-buttons-3.34.1.woff",
        }

        def serve_layout(route):
            url = urlsplit(route.request.url)
            asset = assets.get(url.path) if url.netloc == "copilot-layout.test" else None
            if asset:
                route.fulfill(path=asset)
            else:
                route.abort()

        context.route("**/*", serve_layout)
        page = context.new_page()
        page.goto(ORIGIN)
        page.evaluate(
            """([proposal, keyboardBottom]) => {
                document.querySelector('#loading-screen').hidden = true;
                document.querySelector('#app-shell').hidden = false;
                const dock = document.querySelector('#copilot-dock');
                dock.hidden = false;
                if (keyboardBottom) {
                    dock.classList.add('has-keyboard');
                    dock.style.setProperty('--copilot-viewport-bottom', keyboardBottom + 'px');
                }
                document.querySelector('#context-chips').innerHTML =
                    '<span>Run: California Coast · San Francisco to Los Angeles · v1</span>' +
                    '<span>Day 2</span><span>No stop selected</span>' +
                    '<span>Segment: leg_stanford_university_main_quad_best_western_plus_yosemite_way_station_motel</span>' +
                    '<span>Revision 1</span>';
                document.querySelector('#copilot-disclosure').textContent =
                    'Before you send: visible trip context, your message, and a bounded recent conversation ' +
                    'window are sent to OpenAI. Local conversations expire after 30 days without a new turn. ' +
                    'Delete here removes the conversation and dispatch journal; separately saved test/evidence reports are not deleted.';
                document.querySelector('#copilot-lifecycle').textContent = 'Proposal ready: The seven-day preview ' +
                    'starting 2026-11-16 will keep the original days and lodging, swap only Bixby for Point Lobos, ' +
                    'and check Golden Gate visitor parking, Grant Grove and all eight visit times.';
                if (innerWidth === 1280) {
                    document.querySelector('#saved-tastes').open = true;
                    document.querySelector('#tastes-scope').textContent =
                        'Saved to your account across chats and sign-ins. New chats start without previous messages.';
                    document.querySelector('#tastes-summary').textContent =
                        'Two chat reactions. Your reply suggests you might enjoy a long coastal walk. '.repeat(4);
                    document.querySelector('#forget-tastes').hidden = false;
                }
                const log = document.querySelector('#conversation');
                log.innerHTML = proposal;
                log.addEventListener('click', event => {
                    const button = event.target.closest('button');
                    if (button) log.dataset.clicked = button.textContent;
                });
            }""",
            [PROPOSAL, keyboard_bottom],
        )
        page.evaluate("document.fonts.ready")
        conversation = page.locator("#conversation")
        log = conversation.bounding_box()
        composer = page.locator("#copilot-form").bounding_box()
        assert log and composer and log["height"] >= (120 if height == 586 and mobile else 64)
        if width == 1280:
            assert log["height"] >= 140
        assert page.locator(".quick-prompts").is_visible() == (not mobile or height > 600 and not keyboard_bottom)
        assert log["y"] + log["height"] <= composer["y"] + 1
        assert composer["y"] + composer["height"] <= height - keyboard_bottom + 1
        if mobile:
            assert not page.locator(".mobile-nav").is_visible()
            for selector in ("#close-copilot", "#copilot-open-evidence", "#copilot-submit"):
                hit = page.locator(selector).evaluate(
                    """node => {
                        const b = node.getBoundingClientRect();
                        return b.width >= 44 && b.height >= 44 && b.left >= 0 && b.right <= innerWidth
                            && node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
                    }"""
                )
                assert hit, selector
        if not mobile:
            workspace = page.locator("#main-workspace").bounding_box()
            assert workspace and workspace["x"] + workspace["width"] <= log["x"]
        if mobile and height <= 600:
            page.mouse.move(log["x"] + log["width"] / 2, log["y"] + log["height"] / 2)
            page.mouse.wheel(0, 60)
            page.wait_for_function("document.querySelector('#conversation').scrollTop > 0")

        for label in ("Preview this repair", "Review evidence"):
            button = conversation.get_by_role("button", name=label, exact=True)
            button.evaluate("node => node.scrollIntoView({block: 'center'})")
            hit = button.evaluate(
                """node => {
                    const box = node.getBoundingClientRect();
                    const log = node.closest('#conversation').getBoundingClientRect();
                    const hitCorners = [box.left + 6, box.right - 6].every(x =>
                        [box.top + 6, box.bottom - 6].every(y => node.contains(document.elementFromPoint(x, y))));
                    return {box: box.toJSON(), log: log.toJSON(), hitCorners};
                }""",
            )
            assert hit["box"]["width"] >= 44 and hit["box"]["height"] >= 44, hit
            assert hit["box"]["top"] >= hit["log"]["top"] and hit["box"]["bottom"] <= hit["log"]["bottom"], hit
            assert hit["hitCorners"], hit
            box = button.bounding_box()
            tap = page.touchscreen.tap if mobile else page.mouse.click
            tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            assert conversation.get_attribute("data-clicked") == label

        if mobile:
            textarea = page.locator("#copilot-input")
            textarea.fill("Keep the lodging")
            textarea.press("End")
            textarea.press("Shift+Enter")
            assert textarea.input_value() == "Keep the lodging\n"
            page.evaluate("""() => {
                document.querySelector('#copilot-dock').hidden = true;
                document.querySelector('#hosted-sign-out').hidden = false;
            }""")
            logo = page.locator(".brand-mark").bounding_box()
            ask = page.locator("#open-copilot").bounding_box()
            assert logo["x"] + logo["width"] + 4 <= ask["x"]
            assert page.locator("#hosted-sign-out").bounding_box()["height"] >= 44
    finally:
        context.close()


def test_map_visit_checks_keep_weather_and_overnight_readable(layout_browser):
    """Exercise the actual checks markup with a saved pin, without a routing provider."""
    source = (STATIC / "js/trip-checks.js").read_text(encoding="utf-8")
    render = source[source.index("function visitChecksHtml(") : source.index("function renderEvidence(")]
    page = layout_browser.new_page(offline=True, viewport={"width": 320, "height": 568})
    try:
        page.set_content('<meta name="viewport" content="width=device-width"><main class="route-view"></main>')
        page.add_style_tag(path=STATIC / "css/app.css")
        page.add_script_tag(content=render)
        page.evaluate("""() => {
            window.escapeHtml = String;
            window.readableRouteAnchor = () => "Hotel Zephyr San Francisco";
            window.drivingAccessNote = () => "";
            const stops = [
                {day: 1, stop_id: "bridge", name: "Golden Gate Bridge", visit_duration_minutes: 45,
                    inspector_metadata: {weather_feasible: true}},
                {day: 1, stop_id: "waypoint_walk", name: "Richmond walk", visit_duration_minutes: 60}
            ];
            document.querySelector("main").innerHTML =
                visitChecksHtml({stops: {features: stops.map(properties => ({properties}))}});
        }""")
        table = page.get_by_role("table")
        assert table.get_by_role("columnheader").count() == 4
        row = table.get_by_role("row").filter(has_text="Richmond walk")
        assert row.get_by_role("cell").all_text_contents() == ["60 min", "Not checked", "Hotel Zephyr San Francisco"]
        for width in (320, 390, 768, 1280):
            page.set_viewport_size({"width": width, "height": 640})
            assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
            assert table.evaluate("el => el.scrollWidth <= el.parentElement.clientWidth")
            name, time, weather, stay = (cell.bounding_box() for cell in row.locator("th, td").all())
            if width <= 390:
                assert name["y"] < time["y"] == weather["y"] < stay["y"]
                assert stay["width"] >= 200 and weather["width"] >= 100
            else:
                assert name["y"] == time["y"] == weather["y"] == stay["y"]
    finally:
        page.close()


@pytest.fixture
def offline_trip(layout_browser, tmp_path, monkeypatch):
    """Exercise the real local app and a failed map without a server or external requests."""
    from fastapi.testclient import TestClient

    from itinerary_system.product_app import nearby_places
    from itinerary_system.product_app.api import create_product_app
    from itinerary_system.product_app.models import ComponentHealthV1
    from itinerary_system.product_app.runtime import ProductRuntime

    def offline(*args, **kwargs):
        raise OSError("offline")

    monkeypatch.delenv("PRODUCT_COPILOT_ADAPTER", raising=False)
    monkeypatch.setattr(nearby_places, "_fetch", offline)
    monkeypatch.setattr(
        ProductRuntime, "_probe_map", lambda self: ComponentHealthV1("map", "degraded", False, "map_unavailable")
    )
    root = STATIC.parents[3]
    app = create_product_app(
        repository_root=root,
        registry_path=root / "configs/product_app_registry.json",
        state_root=tmp_path / "state",
    )
    origin = "http://127.0.0.1:8127"
    with TestClient(app, base_url=origin) as client:

        def serve(route):
            request = route.request
            if not request.url.startswith(origin + "/"):
                return route.abort()
            headers = {k: v for k, v in request.headers.items() if k not in ("content-length", "connection", "host")}
            headers["accept-encoding"] = "identity"
            response = client.request(request.method, request.url, headers=headers, content=request.post_data_buffer)
            route.fulfill(status=response.status_code, headers=dict(response.headers), body=response.content)

        page = layout_browser.new_page(
            viewport={"width": 390, "height": 844},
            has_touch=True,
            is_mobile=True,
            offline=True,
            service_workers="block",
            reduced_motion="reduce",
        )
        try:
            page.route("**/*", serve)
            page.set_default_timeout(60000)
            page.goto(origin + "/app", wait_until="domcontentloaded")
            page.locator("#jump-weather").wait_for()
            yield page
        finally:
            page.close()


def test_phone_can_reload_the_current_planner_when_a_module_fails(offline_trip):
    page = offline_trip
    page.route("**/js/route-options.js*", lambda route: route.abort(), times=1)
    url = page.url.split("?")[0] + "?view=itinerary"
    page.goto(url, wait_until="domcontentloaded")
    retry = page.get_by_role("link", name="Reload planner")
    retry.wait_for(state="visible", timeout=12000)

    with page.expect_request(lambda request: request.resource_type == "document") as navigation:
        retry.focus()
        page.keyboard.press("Enter")
    assert navigation.value.url == url
    page.locator("#jump-weather").wait_for()
    assert page.locator(".startup-retry").count() == 0


def test_compare_replaces_the_route_pair_only_for_the_committed_option(offline_trip):
    page = offline_trip

    def select(control):
        with (
            page.expect_response(lambda r: r.url.endswith("/draft/impact-preview")) as impact,
            page.expect_response(lambda r: r.url.endswith("/selection") and r.request.method == "POST") as saved,
        ):
            control.click()
        assert saved.value.status == impact.value.status == 200
        selection = saved.value.json()["session"]
        assert impact.value.json()["session_revision"] == selection["revision"]
        selected = selection["selected_alternative_id"]
        page.locator(f'[data-compare-option="{selected}"][aria-pressed="true"]').wait_for()
        page.wait_for_load_state("networkidle")
        return selected

    current = select(page.locator('.mobile-nav [data-route="/app/compare"]'))
    page.locator("#workspace-content").evaluate(
        """root => {
            window.renderedOptions = [];
            new MutationObserver(records => {
                for (const record of records) for (const node of record.addedNodes) {
                    if (node.matches?.('[data-compare-workspace]')) {
                        const chosen = node.querySelector('[data-compare-option][aria-pressed="true"]');
                        window.renderedOptions.push(chosen?.dataset.compareOption);
                    }
                }
            }).observe(root, {childList: true});
        }"""
    )
    # A tap on the already selected route must not submit the same selection
    # or replace the maps and close the traveler's expanded directions.
    writes = []
    page.on("request", lambda r: writes.append(r) if r.method == "POST" and r.url.endswith("/selection") else None)
    active = page.locator(f'[data-option-card="{current}"]')
    active.locator("details > summary").click()
    active.locator("[data-compare-option]").click()
    page.evaluate("async () => (await import('/static/js/client-state.js')).state.pendingSelection")
    assert not writes
    assert active.locator("details").get_attribute("open") is not None
    assert page.evaluate("window.renderedOptions") == []

    chosen = select(page.locator('[data-compare-option][aria-pressed="false"]').first)
    assert len(writes) == 1
    assert chosen and chosen != current
    assert page.evaluate("window.renderedOptions") == [chosen]
    assert page.locator("[data-compare-map-pane]").count() == 2
    assert "Same overnight stays" in page.locator(".trip-changes").inner_text()


def test_copilot_notices_keep_the_message_and_reply_visible(offline_trip):
    page = offline_trip
    page.set_viewport_size({"width": 1440, "height": 920})
    notice = page.locator("#toast-region")
    message = "Trip saved. You can review or undo this change in your itinerary."
    show = """async text => (await import('/static/js/dom.js')).toast(text)"""
    page.evaluate(show, message)
    page.locator("#open-copilot").click()
    assert notice.inner_text() == message
    assert notice.get_attribute("aria-live") == "assertive"
    for width, height, bottom in (
        (1440, 920, 0),
        (821, 680, 0),
        (844, 390, 0),
        (390, 844, 0),
        (390, 844, 500),
        (660, 320, 0),
    ):
        page.set_viewport_size({"width": width, "height": height})
        if width == 821:
            handle = page.locator("#dock-resizer")
            dock = page.locator("#copilot-dock")
            for expected in range(460, 561, 20):
                handle.press("ArrowLeft")
                assert handle.get_attribute("aria-valuenow") == str(expected)
                assert dock.bounding_box()["width"] == expected
            assert dock.bounding_box()["width"] == 560
        if bottom:
            page.locator("#copilot-dock").evaluate(
                """(dock, bottom) => {
                dock.classList.add('has-keyboard');
                dock.style.setProperty('--copilot-viewport-bottom', bottom + 'px');
            }""",
                bottom,
            )
        page.locator("#copilot-input").fill("What changes on Day 3?")
        box = page.locator("#copilot-form").bounding_box()
        if width != 1440:
            page.evaluate(show, message)
        toast = notice.locator(".toast")
        assert toast.is_visible() and toast.inner_text() == message
        status = toast.bounding_box()
        assert status["y"] + status["height"] <= page.locator("#conversation").bounding_box()["y"]
        assert page.locator("#conversation").bounding_box()["height"] >= 44
        assert page.locator("#copilot-form").bounding_box() == box
        assert box["y"] + box["height"] <= height - bottom + 1
        assert page.locator("#copilot-input").input_value() == "What changes on Day 3?"
        assert toast.evaluate("""el => {
            const box = el.getBoundingClientRect();
            return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
        }""")
        for control in ("#copilot-input", "#copilot-submit"):
            assert page.locator(control).evaluate("""el => {
                const r = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }""")
        if bottom:
            page.locator("#copilot-dock").evaluate("""dock => {
                dock.classList.remove('has-keyboard');
                dock.style.removeProperty('--copilot-viewport-bottom');
            }""")
    page.locator("#close-copilot").click()
    assert notice.is_visible() and notice.inner_text() == message
    assert page.locator("#toast-region").count() == 1
    assert notice.evaluate("el => !el.closest('#copilot-dock')")


def test_landscape_itinerary_leaves_room_for_the_route(offline_trip):
    page = offline_trip
    page.set_viewport_size({"width": 844, "height": 390})
    day = page.locator('.day-card[data-day="2"]')
    day.wait_for()
    # The top bar, trip summary, date controls and day picker used to leave
    # less than a button's height for the entire route.
    view = page.locator("#workspace-content").bounding_box()
    assert view["height"] >= 180
    assert view["width"] >= 320
    for selector in ("#plan-own-trip", "#toggle-checks", ".day-card"):
        control = page.locator(selector).first
        control.scroll_into_view_if_needed()
        assert control.evaluate("""el => {
            const b = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
        }""")


def test_short_screen_playback_keeps_the_title_and_actions_in_view(offline_trip):
    page = offline_trip
    page.locator('.mobile-nav [data-route="/app/evidence"]').tap()
    tour = page.locator(".road-story")
    tour.wait_for()
    for width, height in ((360, 640), (320, 568), (667, 375), (844, 390)):
        page.set_viewport_size({"width": width, "height": height})
        play = tour.locator("[data-story-play]")
        for step in (play, tour.locator('[data-show-day="4"]')):
            # Enter with just the controls showing, as after reading the checks below the route.
            step.evaluate("el => el.scrollIntoView({block: 'center'})")
            step.tap()
            assert tour.evaluate("""el => {
                const seen = node => {
                    const r = node.getBoundingClientRect();
                    return [r.top + 2, r.bottom - 2].every(y =>
                        node.contains(document.elementFromPoint(r.x + r.width / 2, y)));
                };
                return seen(el.querySelector('.road-frame:not([hidden]) h3')) &&
                    seen(el.querySelector('[data-story-play]')) &&
                    seen(el.querySelector('[data-show-day][aria-pressed=true]'));
            }"""), (width, height, step)
        assert "Sequoia" in tour.locator(".road-frame:visible").inner_text()


def test_offline_phone_review_keeps_text_route_and_draft_actions_reachable(offline_trip):
    page = offline_trip
    day_four = page.locator('.day-card[data-day="4"]')
    assert day_four.bounding_box()["y"] < page.locator(".mobile-nav").bounding_box()["y"]
    day_four.tap()
    page.wait_for_url("**/app/map")
    day = page.locator(".day-journey")
    day.wait_for()
    assert "Sequoia National Park" in day.inner_text()
    day.get_by_role("button", name="Edit visit to Kings Canyon National Park").tap()
    editor = page.locator("#map-edit-dialog[open]")
    editor.wait_for()
    assert "Kings Canyon" in editor.inner_text()
    rule = editor.locator('select[name="duration_mode"]')
    for mode in ("exact", "preferred", "minimum", "maximum", "range"):
        rule.select_option(mode)
        assert "evaluated preview" in rule.locator("option:checked").inner_text()
        note = editor.locator("[data-duration-capability-note].is-evaluated")
        assert note.is_visible() and "15–480 minutes" in note.inner_text()
    page.locator("#close-map-edit").tap()
    page.locator('.mobile-nav [data-route="/app/itinerary"]').tap()
    page.locator("#jump-weather").tap()
    assert page.locator("#preview-weather").evaluate("el => document.activeElement === el")
    page.locator("#preview-weather").tap()
    page.locator("#inline-accept:disabled").wait_for()
    page.locator(".textual-map-alternative[open] .text-route-summary").wait_for()
    assert "Pfeiffer Big Sur" in page.locator(".text-route-summary").inner_text()
    assert not page.locator("#geographic-map").is_visible()
    assert "verified map" in page.locator("#map-render-status").inner_text()
    for width, height in [(320, 568), (390, 844), (768, 990)]:
        page.set_viewport_size({"width": width, "height": height})
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        nav = page.locator(".mobile-nav").bounding_box()
        for selector in ("#inline-accept", "#inline-undo"):
            button = page.locator(selector)
            rect = button.bounding_box()
            assert rect["height"] >= 44 and rect["y"] + rect["height"] <= nav["y"]
            assert button.evaluate("""el => {
                const r = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }""")
    page.locator("#inline-undo").tap()
    page.locator("#preview-weather").wait_for()
    assert "Bixby" in page.locator('.day-card[data-day="5"]').inner_text()

    page.locator('.mobile-nav [data-route="/app/evidence"]').tap()
    tour = page.locator(".road-story")
    tour.wait_for()
    assert tour.locator('[data-show-day="5"]').get_attribute("aria-pressed") == "true"
    tour.locator('[data-show-day="3"]').tap()
    assert "Yosemite" in tour.locator(".road-frame:visible").inner_text()
    assert tour.evaluate("""el => [...el.querySelectorAll(".road-frame, button")].every(node => {
        const style = getComputedStyle(node);
        return style.animationName === "none" &&
            (style.transitionProperty === "none" || style.transitionDuration === "0s");
    })""")

    page.locator('.mobile-nav [data-route="/app/compare"]').tap()
    page.locator('[data-compare-option][aria-pressed="true"]').wait_for()
    alternative = page.locator('[data-compare-option][aria-pressed="false"]').first
    route_id = alternative.get_attribute("data-compare-option")
    alternative.press("Enter")
    chosen = page.locator(f'[data-compare-option="{route_id}"][aria-pressed="true"]')
    chosen.wait_for()
    assert chosen.evaluate("el => el === document.activeElement")
    assert "Same overnight stays" in page.locator(".trip-changes").inner_text()
    for opener, width, height in (
        ("#context-choose", 390, 844),
        ("#repairs-action", 320, 568),
        ("#repairs-action", 660, 320),
    ):
        page.set_viewport_size({"width": width, "height": height})
        page.locator(opener).tap()
        preview = page.locator("#preview-weather")
        preview.wait_for()
        if height >= 568:
            assert 64 <= page.locator(".weather-choice").bounding_box()["y"] <= 100
        assert preview.evaluate("""el => {
            const r = el.getBoundingClientRect();
            return el === document.activeElement &&
                el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }""")
        page.locator('.mobile-nav [data-route="/app/repairs"]').tap()
        assert "Viewing an option" in page.locator(".changes-advice").inner_text()
        assert "Point Lobos" in page.locator(".trip-changes").inner_text()
