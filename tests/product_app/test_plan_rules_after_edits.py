"""Edits made after a whole-trip plan was accepted are checked against that plan's own rules.

Each case runs the real service: preview, formal acceptance and the reloaded plan. The roads
are an offline straight-line network and the official sources are fixtures, so a passing case
says the product applies its rules consistently, not that a road or a venue is open.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from itinerary_system.daily_limits import break_minutes
from itinerary_system.evaluation import PlanEvaluator
from itinerary_system.product_app import trip_replanner as replanner
from itinerary_system.product_app.copilot import DeterministicCopilotAdapter
from itinerary_system.product_app.official_visit_hours import VISIT_SOURCES, california_visit_access
from itinerary_system.product_app.registry import ProductRunRegistry
from itinerary_system.product_app.routing_runtime import RuntimeRoutingService
from itinerary_system.product_app.service import ProductService
from itinerary_system.product_app.trip_planning import (
    DatedBigSurParameters,
    DayFitParameters,
    IndividualizedTripParameters,
    PersonalTripParameters,
)
from itinerary_system.product_app.workspace import WorkspaceError
from tests.product_app.test_accepted_plan_rules import _official, _swap
from tests.product_app.test_hosted_storage_bounds import _open_official_sources, _StraightRoads
from tests.repair import test_rest_days as rest

ROOT = Path(__file__).resolve().parents[2]
GRIFFITH = "griffith_observatory"
GOLDEN_GATE = "golden_gate_bridge"
KINGS_CANYON = "kings_canyon_national_park"


class Trip:
    """One visitor's session on a real service with offline roads."""

    def __init__(self, transport=None):
        self.service = ProductService(
            ProductRunRegistry(ROOT, ROOT / "configs/product_app_registry.json"),
            Path(tempfile.mkdtemp(prefix="plan-rules-")),
            copilot=DeterministicCopilotAdapter(),
            planning_router=RuntimeRoutingService(
                base_url="http://127.0.0.1:5000", transport=transport or _StraightRoads()
            ),
            runtime_config=SimpleNamespace(
                isolate_session_trips=True, routing_base_url=None, copilot_adapter="deterministic"
            ),
        )
        self.session, self.token, _view = self.service.create_session(self.service.registry.default.run_id)
        self._accepted = 0

    def _refresh(self):
        self.session = self.service.workspace.authenticate(self.session.session_id, self.token)
        return self.session

    @property
    def compiler(self):
        return self.service.compiler_for_session(self._refresh())

    @property
    def plan(self):
        return self.compiler.parent_plan

    def preview(self, *edits):
        for edit in edits:
            session = self._refresh()
            domain = self.service.draft_domain(session)
            self.service.workspace.add_operation(
                session,
                {**edit, "source": "test", "expected_revision": session.revision},
                valid_stop_ids=self.service.valid_stops(session.run_id, trip_id=session.trip_id),
                parent_stop_ids=domain.pop("parent_targets"),
                **domain,
            )
        session = self._refresh()
        return self.service.preview(session.session_id, expected_revision=session.revision, mutation_token=self.token)

    def accept(self):
        session = self._refresh()
        self._accepted += 1
        self.service.accept_evaluated(
            session,
            expected_revision=session.revision,
            confirmation="accept_evaluated_repair",
            idempotency_key=f"plan_rules_accept_{self._accepted:04d}",
            mutation_token=self.token,
        )
        return self._refresh()

    def replan(self, parameters):
        preview = self.preview({"type": "replan_trip", "target": "trip", "parameters": parameters.model_dump()})
        assert preview["state"] == "eligible", preview.get("message")
        self.accept()
        return self


def failure_codes(preview):
    # Every preview shape, single edit or combined, shows its independent check under "repair".
    return {row["code"] for row in ((preview.get("repair") or {}).get("certificate") or {}).get("failures") or ()}


def move(stop, day):
    return {"type": "set_stop_day", "target": stop, "parameters": {"day": day}}


def stay(stop, minutes):
    exact = {"mode": "exact", "preferred_minutes": minutes, "minimum_minutes": minutes, "maximum_minutes": minutes}
    return {"type": "set_stop_duration", "target": stop, "parameters": {"duration": exact}}


def dated_trip(start_date, transport=None):
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _official)
        trip = Trip(transport)
        return trip.replan(DatedBigSurParameters(**_swap(trip.compiler), start_date=start_date))


# 2026-12-16 is a Wednesday: day 6 is Monday 21 December and day 7 is Tuesday 22 December.
@pytest.fixture(scope="module")
def monday_on_day_six():
    trip = dated_trip("2026-12-16")
    assert trip.plan["day_assignments"][GRIFFITH] == 7
    return trip


@pytest.mark.parametrize("extra", [(), (stay(GRIFFITH, 45),)], ids=["move", "move and stay"])
def test_a_stop_moved_onto_its_weekly_closing_day_is_refused_and_cannot_be_saved(monday_on_day_six, extra):
    trip = monday_on_day_six
    before = trip.plan["content_hash"]
    refused = trip.preview(move(GRIFFITH, 6), *extra)
    # The observatory is closed on Mondays. The edit used to be checked against Tuesday's hours.
    assert refused["state"] == "ineligible"
    assert "griffith_observatory_closed_monday" in failure_codes(refused)
    assert "closed on Mondays" in refused["message"]
    with pytest.raises(WorkspaceError):
        trip.accept()
    assert trip.plan["content_hash"] == before
    assert trip.plan["day_assignments"][GRIFFITH] == 7
    session = trip._refresh()
    trip.service.workspace.clear_draft(session)


def test_fourteen_days_with_six_hotel_stays_can_keep_the_full_optional_pool(monkeypatch):
    monkeypatch.setattr(replanner, "read_official_sources", _open_official_sources)
    stays = [2, 4, 6, 8, 10, 12]
    trip = Trip().replan(
        IndividualizedTripParameters(
            total_days=14,
            pace="active",
            stay_days=stays,
            excluded_place_ids=[replanner.BIXBY],
            required_place_ids=[replanner.POINT_LOBOS],
            verify_official=True,
        )
    )
    bundle = trip.compiler._planning_baseline_bundle
    assert bundle["solver"]["solver_backend"] == "daily_path_dp"
    assert len(bundle["solver"]["candidate_stop_ids"]) >= 17
    assert [row["day"] for row in trip.plan["ordered_days"] if not row["stop_ids"]] == stays
    assert replanner.POINT_LOBOS in trip.plan["sequence"]
    assert len(set(trip.plan["sequence"])) == len(trip.plan["sequence"])


@pytest.mark.parametrize("consecutive", [False, True], ids=["new-road", "reused-roads"])
def test_moving_a_visit_into_a_reserved_stay_is_explained_and_cannot_be_saved(monkeypatch, tmp_path, consecutive):
    monkeypatch.setattr(replanner, "read_official_sources", _official)
    stays = [2, 3] if consecutive else [2]
    outing = "sf_california_academy_of_sciences" if consecutive else "uc_berkeley"
    last = "stanford_university_main_quad"
    pins = {GOLDEN_GATE: 1, outing: stays[-1] + 1, last: stays[-1] + 2}
    # The browser checks geometric length. Use exact straight-line lengths
    # in this fixture, without the storage stress fixture's detour factor.
    roads = _StraightRoads()
    roads.distance_factor = 1.0
    trip = Trip(roads).replan(
        PersonalTripParameters(
            start_city="San Francisco",
            end_city="San Francisco",
            total_days=pins[last],
            stay_days=stays,
            required_place_ids=list(pins),
            visit_days=pins,
            visit_minutes={},
            verify_official=True,
        )
    )
    original = trip.plan["content_hash"]
    # Moving the entire round trip to the previous day can reuse every
    # directed road. The reason it fails must still reach the traveler.
    refused = trip.preview(move(outing if consecutive else last, stays[-1]))
    assert f"Day {stays[-1]} was reserved" in refused["message"]
    if consecutive:
        assert refused["route_validation"]["matrix_id"] == trip.compiler._base_bundle.route_matrix["matrix_id"]
    assert refused["state"] == "ineligible"
    assert "hotel_stay_changed" in failure_codes(refused)
    session = trip._refresh().public_dict()
    before = {**session, "proposal": None, "revision": refused["expected_revision"]}
    fixture = tmp_path / "reserved-day.json"
    fixture.write_text(
        json.dumps(
            dict(
                workspace=trip.service.workspace_view_for_session(trip.session),
                before_session=before,
                expected={**before, "parent_plan_content_hash": original},
                preview={"proposal": refused, "session": session},
                reserved_stay=stays[-1],
                reused_roads=consecutive,
            )
        ),
        encoding="utf8",
    )
    result = subprocess.run(
        ["node", str(Path(__file__).with_name("evaluated_day_frontend_contract.test.mjs"))],
        cwd=ROOT,
        env={**os.environ, "ACTUAL_EVALUATED_DAY_CONTRACT_PATH": str(fixture)},
        capture_output=True,
        text=True,
        encoding="utf8",
    )
    assert result.returncode == 0, result.stdout + result.stderr
    with pytest.raises(WorkspaceError):
        trip.accept()
    assert trip.plan["content_hash"] == original
    trip.service.workspace.clear_draft(trip._refresh())
    assert trip.preview(move(last, pins[outing]))["state"] == "eligible"
    trip.accept()
    assert trip.plan["ordered_days"][1]["stop_ids"] == []


def test_a_stop_moved_onto_an_open_day_is_saved_and_later_edits_use_its_new_date():
    # 2026-12-17 is a Thursday: day 6 is Tuesday 22 December, when the observatory is open.
    trip = dated_trip("2026-12-17")
    moved = trip.preview(move(GRIFFITH, 6))
    assert moved["state"] == "eligible"
    trip.accept()
    assert trip.plan["day_assignments"][GRIFFITH] == 6
    # The reloaded plan is checked on the day the stop is now on, not the day it was planned for.
    compiler = trip.compiler
    fields = compiler._evaluator_rule_fields(compiler._runtime_inputs()[1])
    rows = fields["official_visit_access_for"](compiler.parent_plan["day_assignments"])
    assert rows[GRIFFITH]["date"] == "2026-12-22" and rows[GRIFFITH]["blocking_code"] is None
    # Tuesday opens at 12:00, so a short stay there still passes after the reload.
    assert trip.preview(stay(GRIFFITH, 60))["state"] == "eligible"


def _checked_dates(trip):
    compiler = trip.compiler
    fields = compiler._evaluator_rule_fields(compiler._runtime_inputs()[1])
    return fields["official_visit_access_for"](compiler.parent_plan["day_assignments"])


def test_undoing_a_saved_move_restores_the_stop_and_the_date_it_is_checked_on():
    # 2026-12-17 is a Thursday: day 6 is Tuesday 22 December and day 7 is Wednesday 23 December.
    trip = dated_trip("2026-12-17")
    planned = trip.plan["plan_id"]
    assert trip.plan["day_assignments"][GRIFFITH] == 7
    assert trip.preview(move(GRIFFITH, 6))["state"] == "eligible"
    trip.accept()
    assert _checked_dates(trip)[GRIFFITH]["date"] == "2026-12-22"

    session = trip._refresh()
    target = next(row for row in trip.service.acceptance.history(session.trip_id) if row["selected_plan_id"] == planned)
    trip.service.rollback_acceptance(
        session,
        target_decision_id=target["decision_id"],
        expected_revision=session.revision,
        confirmation="rollback_to_prior_decision",
        idempotency_key="plan_rules_undo_0001",
    )
    # The restored plan is the planned one, and its stop is checked on its own day again.
    assert trip.plan["plan_id"] == planned and trip.plan["day_assignments"][GRIFFITH] == 7
    assert _checked_dates(trip)[GRIFFITH]["date"] == "2026-12-23"
    # The same edit is judged by the restored plan's dates, so it is offered again.
    assert trip.preview(move(GRIFFITH, 6))["state"] == "eligible"


def test_a_departure_date_that_puts_a_stop_on_its_closing_day_is_refused_and_the_trip_stays():
    def dated(trip, start_date):
        parameters = DatedBigSurParameters(**_swap(trip.compiler), start_date=start_date)
        return {"type": "replan_trip", "target": "trip", "parameters": parameters.model_dump()}

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _official)
        trip = Trip()
        before = trip.plan["content_hash"]
        # Leaving on Tuesday 15 December puts the observatory's day 7 on Monday 21 December.
        refused = trip.preview(dated(trip, "2026-12-15"))
        assert refused["state"] == "ineligible" and "closed on Mondays" in refused["message"]
        with pytest.raises(WorkspaceError):
            trip.accept()
        assert trip.plan["content_hash"] == before
        trip.service.workspace.clear_draft(trip._refresh())

        # One day later the same trip is planned and saved, checked on its own dates.
        planned = trip.preview(dated(trip, "2026-12-16"))
        assert planned["state"] == "eligible", planned.get("message")
        trip.accept()
        saved = trip.plan["content_hash"]
        assert _checked_dates(trip)[GRIFFITH]["date"] == "2026-12-22"

        # A saved dated trip cannot be moved to other dates by a second dated plan. The request
        # is refused as a whole, so no stop can land on a day it was not checked for.
        with pytest.raises(WorkspaceError, match="trip_planning_dated_route_unsupported"):
            trip.preview(dated(trip, "2026-12-15"))
    assert trip.plan["content_hash"] == saved
    assert _checked_dates(trip)[GRIFFITH]["date"] == "2026-12-22"


@pytest.mark.parametrize(
    "edit",
    [
        {"type": "lock_stop", "target": GOLDEN_GATE, "parameters": {}},
        {"type": "keep_stop", "target": GOLDEN_GATE, "parameters": {}},
        stay(GOLDEN_GATE, 50),
    ],
    ids=["lock", "keep", "stay"],
)
def test_a_lock_or_keep_alone_is_checked_under_the_same_rules_as_a_direct_edit(monday_on_day_six, edit):
    # A plan the old check saved with the observatory on a Monday. It is not rewritten; every
    # kind of edit that leaves the stop there reports the same closing-day conflict.
    compiler = monday_on_day_six.compiler
    plan = deepcopy(compiler.parent_plan)
    bundle = deepcopy(compiler._planning_baseline_bundle)
    bundle["effective_parameters"]["start_date"] = "2026-12-15"
    saved_on_monday = compiler.for_parent(plan, planning_bundle=bundle)
    compiled = saved_on_monday.compile([edit], accepted_plan_id=saved_on_monday.parent_plan_id)
    assert compiled.state == "ineligible"
    assert "griffith_observatory_closed_monday" in {row["code"] for row in compiled.certificate["failures"]}
    assert saved_on_monday.parent_plan["content_hash"] == plan["content_hash"]
    # The way out is offered: moving the stop to a day it is open passes, alone or with the edit.
    for edits in ([move(GRIFFITH, 6)], [move(GRIFFITH, 6), edit]):
        repaired = saved_on_monday.compile(edits, accepted_plan_id=saved_on_monday.parent_plan_id)
        assert repaired.state == "eligible", repaired.message


def test_reviewed_hours_follow_each_stop_and_skip_places_without_reviewed_hours():
    days = dict.fromkeys(VISIT_SOURCES, 1)
    days[GRIFFITH] = 6
    with pytest.raises(ValueError, match="official_visit_hours_stop_set_mismatch"):
        california_visit_access("2026-12-16", {**days, "new_place": 2})
    days.pop("stearns_wharf")
    rows = california_visit_access("2026-12-16", {**days, "new_place": 2}, require_all=False)
    # A dropped stop and a place with no reviewed hours get no row; nothing is assumed open.
    assert set(rows) == set(VISIT_SOURCES) - {"stearns_wharf"}
    assert rows[GRIFFITH]["date"] == "2026-12-21"
    assert rows[GRIFFITH]["blocking_code"] == "griffith_observatory_closed_monday"


def _budget_codes(budget, *, visit_a=30, day_of_a=1, fields=None):
    """Evaluate the four-day fixture (each stop 45 minutes from its hotels) under a day budget."""
    parent = rest._parent()
    stops = tuple(
        {**stop, "day": day_of_a, "visit_duration_minutes": visit_a, **(fields or {})}
        if stop["stop_id"] == "a"
        else stop
        for stop in parent.selected_stops
    )
    assignments = {**parent.day_assignments, "a": day_of_a}
    plan = replace(
        parent,
        selected_stops=stops,
        day_assignments=assignments,
        sequence=tuple(s for day in range(1, 5) for s, d in assignments.items() if d == day),
        ordered_days=tuple(
            {"day": day, "stop_ids": tuple(s for s, d in assignments.items() if d == day)} for day in range(1, 5)
        ),
    )
    config = replace(rest._evaluator(None).config, traveler_day_budget=budget)
    report = PlanEvaluator(route_matrix=rest._matrix(), config=config, reference_plan=parent)
    return {
        (row.code, row.evidence_refs) for row in report.evaluate_final_plan(plan).failures if "traveler" in row.code
    }


def _budget(**changes):
    return {
        "drive_limit": None, "time_limit": None, "every_day": False, "days": (1,), "stop_id": "a", "pace": None,
        **changes,
    }  # fmt: skip


@pytest.mark.parametrize(("visit", "over"), [(149, False), (150, False), (151, True)], ids=["239", "240", "241"])
def test_a_day_time_budget_counts_driving_and_every_visit_to_the_minute(visit, over):
    # Day 1 drives 45 + 45 minutes, so the stay decides whether the day totals 239, 240 or 241.
    codes = _budget_codes(_budget(time_limit=240), visit_a=visit)
    assert codes == ({("traveler_day_time_limit_exceeded", ("1",))} if over else set())


def test_a_day_time_budget_counts_the_breaks_its_pace_requires():
    # Day 3 drives 135 minutes and visits two stops for 30 minutes each.
    breaks = break_minutes(135, "relaxed")
    assert breaks > 0
    needed = 135 + breaks + 60
    day_three = {"days": (3,), "stop_id": None, "pace": "relaxed"}
    assert _budget_codes(_budget(time_limit=needed, **day_three)) == set()
    assert _budget_codes(_budget(time_limit=needed - 1, **day_three)) == {("traveler_day_time_limit_exceeded", ("3",))}
    # Without a pace no break is required, so the same day fits a budget without them.
    assert _budget_codes(_budget(time_limit=needed - breaks, **{**day_three, "pace": None})) == set()


def test_subsequent_edits_include_the_evening_wait_in_the_original_budget():
    from itinerary_system.product_app.trip_planning import WorshipVisit

    fields = replanner._worship_fields(WorshipVisit(day=1, evening=True))
    # The 45-minute outbound drive is already part of the 09:00 to 18:00 interval.
    needed = 540 + 30 + 45
    assert _budget_codes(_budget(time_limit=needed), fields=fields) == set()
    assert _budget_codes(_budget(time_limit=needed - 1), fields=fields) == {
        ("traveler_day_time_limit_exceeded", ("1",))
    }


def test_evening_breaks_are_separate_from_waiting_in_the_evaluator_and_browser():
    from itinerary_system.product_app.trip_planning import WorshipVisit

    parent = rest._parent()
    fields = replanner._worship_fields(WorshipVisit(day=3, evening=True))
    plan = replace(
        parent,
        selected_stops=tuple(
            {**stop, **fields} if stop["stop_id"] == "far2" else stop for stop in parent.selected_stops
        ),
    )
    config = replace(
        rest._evaluator("relaxed").config, max_day_minutes=720, day_start_time="09:00", include_schedule_metrics=True
    )
    evaluator = PlanEvaluator(route_matrix=rest._matrix(), config=config, reference_plan=parent)
    schedule = evaluator.evaluate_schedule_accounting(plan)
    timed = evaluator.evaluate_time_window_schedule_accounting(plan)
    metrics = schedule["metrics"]
    assert metrics == timed["metrics"]
    assert metrics["day_3_break_minutes"] == break_minutes(135, "relaxed") > 0
    assert metrics["day_3_waiting_minutes"] == 540 - 90 - 30
    assert metrics["day_3_total_minutes"] == 540 + 30 + 45 + metrics["day_3_break_minutes"]
    assert "day_1_break_minutes" not in metrics
    # Check the actual JS boundary, including a validly hashed, inconsistent total.
    script = """
    const {readFileSync} = require('node:fs');
    const assert = require('node:assert/strict');
    const source = readFileSync('src/itinerary_system/product_app/static/js/app.js','utf8');
    const code = source.slice(source.indexOf("const TYPED_EDIT_OPERATIONS"),source.indexOf("function safeExternalLink"));
    const {schedule:s, route:r} = JSON.parse(readFileSync(0,'utf8'));
    const plan = {plan_id:s.plan_id, stops:{features:[{properties:{day:3,evening_visit:true}}]}};
    const state = {session:{accepted_plan_id:s.plan_id},workspace:{trip:{day_count:4}, geography:{plans:[plan]}}};
    const {check,hash} = new Function("state",code+";return {check:normalizeScheduleAccounting,hash:computedStableContentHash}")(state);
    const args = {planId:s.plan_id,planContentHash:s.plan_content_hash,routeMatrixId:s.route_matrix_id,
      evaluatorVersion:s.evaluator_version,routeValidation:r};
    (async()=>{
      assert.ok(await check(s,args));
      plan.stops.features[0].properties.evening_visit = false;
      assert.equal(await check(s,args),null);
      plan.stops.features[0].properties.evening_visit = true;
      delete s.content_hash;
      s.metrics.day_3_break_minutes--;
      s.content_hash = await hash(s);
      assert.equal(await check(s,args),null);
    })().catch(e=>{console.error(e);process.exitCode=1});
    """
    subprocess.run(
        ["node", "-e", script],
        cwd=ROOT,
        check=True,
        text=True,
        input=json.dumps({"schedule": schedule, "route": evaluator.evaluate_final_plan(plan).route_validation}),
    )


def test_a_day_driving_budget_is_checked_on_its_own():
    assert _budget_codes(_budget(drive_limit=90)) == set()
    assert _budget_codes(_budget(drive_limit=89)) == {("traveler_day_drive_limit_exceeded", ("1",))}
    # Day 3 holds two stops and drives 135 minutes; only a budget for every day reaches it.
    every_day = {code for code, _days in _budget_codes(_budget(drive_limit=134, every_day=True))}
    assert every_day == {"traveler_day_drive_limit_exceeded"}
    assert {days for _code, days in _budget_codes(_budget(drive_limit=134, every_day=True))} == {("3",)}


def test_a_day_budget_follows_its_stop_and_still_binds_the_day_it_was_set_for():
    # With the stop moved to day 2, that day drives 135 minutes and day 1 drives 45.
    moved = _budget_codes(_budget(drive_limit=100), day_of_a=2)
    assert moved == {("traveler_day_drive_limit_exceeded", ("2",))}
    assert _budget_codes(_budget(drive_limit=40), day_of_a=2) == {
        ("traveler_day_drive_limit_exceeded", ("1",)),
        ("traveler_day_drive_limit_exceeded", ("2",)),
    }


def _four_hour_request():
    return DayFitParameters(
        start_city="San Francisco",
        end_city="Los Angeles",
        total_days=2,
        required_place_ids=[GOLDEN_GATE, GRIFFITH],
        visit_days={GOLDEN_GATE: 1, GRIFFITH: 2},
        visit_minutes={GOLDEN_GATE: 45, GRIFFITH: 45},
        pace="active",
        max_daily_drive_minutes=420,
        verify_official=True,
        day_drive_limit=None,
        day_time_limit=240,
        every_day=False,
        overnight_ids=[],
        timed_id=GOLDEN_GATE,
    )


@pytest.fixture(scope="module")
def four_hour_day():
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(replanner, "read_official_sources", _open_official_sources)
        yield Trip().replan(_four_hour_request())


def test_a_skip_and_a_duration_share_one_checked_preview_with_the_original_budget(monkeypatch):
    monkeypatch.setattr(replanner, "read_official_sources", _open_official_sources)
    trip = Trip().replan(_four_hour_request())
    assert trip.compiler.capabilities()["operations"]["remove_stop"]["preview_executable"]
    original = trip.plan["content_hash"]
    skip = {"type": "remove_stop", "target": GRIFFITH, "parameters": {}}
    refused = trip.preview(skip, stay(GOLDEN_GATE, 240))
    assert refused["state"] == "ineligible"
    assert failure_codes(refused) == {"traveler_day_time_limit_exceeded"}
    with pytest.raises(WorkspaceError):
        trip.accept()
    trip.service.workspace.clear_draft(trip._refresh())
    proposal = trip.preview(stay(GOLDEN_GATE, 105), skip)
    assert proposal["state"] == "eligible"
    assert trip.plan["content_hash"] == original
    trip.accept()
    assert trip.plan["sequence"] == [GOLDEN_GATE]
    assert _visit_minutes(trip, GOLDEN_GATE) == 105
    assert trip.plan["ordered_days"][1] == {"day": 2, "stop_ids": []}
    matrix, config, _ = trip.compiler._runtime_inputs()
    leg = matrix.cell(config.start_anchor_by_day[2], config.end_anchor_by_day[2])
    leg.require_publication_eligible()
    assert len(leg.geometry) >= 2 and leg.require_duration_s() > 0
    assert failure_codes(trip.preview(stay(GOLDEN_GATE, 240))) == {"traveler_day_time_limit_exceeded"}


def test_reviewed_fixed_swap_does_not_enable_unrestricted_skips(monday_on_day_six):
    assert not monday_on_day_six.compiler.capabilities()["operations"]["remove_stop"]["preview_executable"]


def test_versions_compared_together_share_one_read_of_the_official_pages(four_hour_day, monkeypatch):
    # Three cards of one comparison read Big Sur, Highway 1 and Hearst Castle three times.
    from itinerary_system.product_app import indoor_options as indoor

    trip = four_hour_day
    compiler = trip.compiler
    saved = compiler._planning_baseline_bundle
    reads, compiled = [], []

    def counted(**scope):
        reads.append(scope)
        return _open_official_sources(**scope)

    def three_versions(bundle, *_rest):
        for minutes in (30, 35, 40):
            data = {
                **bundle["parameters"],
                "visit_minutes": {**bundle["parameters"]["visit_minutes"], GRIFFITH: minutes},
            }
            yield {"theme": "shorter", "score": minutes}, DayFitParameters(**data), None, {"changed_minutes": minutes}

    def card(child, _item, params, _changed):
        compiled.append(child)
        return params.visit_minutes[GRIFFITH]

    monkeypatch.setattr(replanner, "read_official_sources", counted)
    monkeypatch.setattr(indoor, "_candidates", three_versions)
    monkeypatch.setattr(indoor, "_summary", card)
    options, reason, conflicts = indoor._compare(compiler, saved, GRIFFITH, None, [], None, {})
    assert (sorted(options), reason, conflicts) == ([(30, 30), (35, 35), (40, 40)], None, [])
    # Each card is a trip of its own, checked on its own, on the same reading of the pages.
    assert len({child["plan"]["content_hash"] for child in compiled}) == 3
    assert len({child["request_id"] for child in compiled}) == 3
    pages = [
        [(row["source_id"], row["retrieved_at"], row["body_sha256"]) for row in child["official_sources"]]
        for child in compiled
    ]
    assert pages[0] == pages[1] == pages[2] and len(pages[0]) == 3
    assert len(reads) == 1
    # A card cannot change the pages another card received.
    compiled[0]["official_sources"][0]["park_access"] = "closed"
    assert compiled[1]["official_sources"][0]["park_access"] == "open"
    # The comparison left no batch on the session's compiler: a new comparison reads again,
    # and so does the preview that makes the draft the traveler can save.
    assert not hasattr(compiler, "official_source_batch")
    indoor._compare(compiler, saved, GRIFFITH, None, [], None, {})
    assert len(reads) == 2
    preview = trip.preview(
        {"type": "replan_trip", "target": "trip", "parameters": compiled[0]["parameters"]},
    )
    assert preview["state"] == "eligible" and len(reads) == 3
    trip.service.workspace.clear_draft(trip._refresh())


def test_one_comparison_never_shares_pages_across_scopes_or_hides_a_failed_read(monkeypatch):
    reads = []

    def reader(**scope):
        reads.append(scope)
        if scope["hearst"]:
            raise WorkspaceError("official_source_unavailable", 409)
        return [{"source_id": "highway_1", "retrieved_at": f"read {len(reads)}"}]

    monkeypatch.setattr(replanner, "read_official_sources", reader)
    probe = SimpleNamespace(official_source_batch={})
    coast = replanner._official_sources(probe, big_sur=True, hearst=False)
    assert replanner._official_sources(probe, big_sur=True, hearst=False) == coast and len(reads) == 1
    # Another scope is another set of pages.
    assert replanner._official_sources(probe, big_sur=False, hearst=False, visitor_access=True) != coast
    assert len(reads) == 2
    # A failed read stays a failure for every version of the comparison; nothing stands in for it.
    for _version in range(3):
        with pytest.raises(WorkspaceError, match="official_source_unavailable"):
            replanner._official_sources(probe, big_sur=True, hearst=True)
    assert len(reads) == 3
    # Without a comparison every caller reads the pages itself.
    alone = SimpleNamespace()
    replanner._official_sources(alone, big_sur=True, hearst=False)
    replanner._official_sources(alone, big_sur=True, hearst=False)
    assert len(reads) == 5


def _visit_minutes(trip, stop):
    return next(row["visit_duration_minutes"] for row in trip.plan["selected_stops"] if row["poi_id"] == stop)


def test_a_longer_stay_cannot_break_the_four_hour_day_the_traveler_set(four_hour_day):
    trip = four_hour_day
    before = trip.plan["content_hash"]
    # About 20 minutes of driving plus a 240-minute stay is 261 minutes on a 240-minute day.
    refused = trip.preview(stay(GOLDEN_GATE, 240))
    assert refused["state"] == "ineligible"
    assert failure_codes(refused) == {"traveler_day_time_limit_exceeded"}
    assert "limit set for this day is 240 minutes" in refused["message"]
    with pytest.raises(WorkspaceError):
        trip.accept()
    assert trip.plan["content_hash"] == before and _visit_minutes(trip, GOLDEN_GATE) == 45
    trip.service.workspace.clear_draft(trip._refresh())


def test_a_stay_that_fits_the_four_hour_day_is_saved_and_the_limit_stays(four_hour_day):
    trip = four_hour_day
    fits = trip.preview(stay(GOLDEN_GATE, 200))
    assert fits["state"] == "eligible"
    budget = fits["repair"]["plan_assessment"]["day_budget"]
    assert budget["base"]["day_time_limit"] == 240
    # The original 45-minute visit used 66 minutes. The same drive is just over 20 minutes.
    assert budget["checked_days"] == [dict(day=1, drive=20, active=221, evening=False)]
    trip.accept()
    assert _visit_minutes(trip, GOLDEN_GATE) == 200
    view = trip.service.workspace_view_for_session(trip._refresh())
    assert view["plan_assessments"][trip.plan["plan_id"]]["day_budget"] == budget
    # The saved plan still carries the limit: the next longer stay is checked against it.
    again = trip.preview(stay(GOLDEN_GATE, 230))
    assert again["state"] == "ineligible"
    assert failure_codes(again) == {"traveler_day_time_limit_exceeded"}
    assert "day_budget" not in again["repair"]["plan_assessment"]
    trip.service.workspace.clear_draft(trip._refresh())


def _dated_swap():
    return DatedBigSurParameters(
        required_place_ids=[replanner.POINT_LOBOS],
        excluded_place_ids=[replanner.BIXBY],
        avoid_regions=["big_sur"],
        verify_official=True,
        start_date="2027-03-03",
    )


def test_a_dated_swap_is_not_run_under_weaker_rules_than_a_trip_planned_with_rest_days():
    from itinerary_system.product_app.trip_planning import (
        pace_limits,
        resolve_trip_profile,
    )

    # Seven balanced days with a 300-minute cap were planned with one rest day. The dated swap
    # kept the cap and silently resolved to no rest days.
    rested = IndividualizedTripParameters(total_days=7, pace="balanced", max_daily_drive_minutes=300)
    assert pace_limits(rested) == (300.0, 1, 60.0)
    with pytest.raises(WorkspaceError) as refused:
        resolve_trip_profile(_dated_swap(), {"effective_parameters": rested.model_dump()})
    assert refused.value.code == "trip_planning_dated_profile_requires_clarification"
    # Five balanced days need no rest day, so the swap runs and keeps the cap.
    plain = IndividualizedTripParameters(total_days=5, pace="balanced", max_daily_drive_minutes=300)
    assert pace_limits(plain)[1] == 0
    swapped = resolve_trip_profile(_dated_swap(), {"effective_parameters": plain.model_dump()})
    assert pace_limits(swapped) == (300.0, 0, 60.0)
