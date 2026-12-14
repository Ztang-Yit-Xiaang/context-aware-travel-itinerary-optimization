# Forensic audit triage (2026-12-08)

This report checks an external "forensic audit" claim by claim against the code. It fixes nothing.

**Code checked:** the main checkout on branch `claude/frontend-medium-fixes`, including its uncommitted work (HEAD `5a58cc949` plus the working tree as of 2026-12-08). It is not a worktree copy. All `path:line` references point at that working tree. Where a claim gives no directory, the path is under `src/itinerary_system/`.

**Method:**
- Every claim was opened in the code, together with its callers and tests.
- Four read-only subagents gathered evidence for Sections 1, 3, 4 and 5.
- I checked Section 2 myself and spot-checked the subagents' deciding lines (claims 1.1, 1.8, 1.9, 3A, 3B, 4g, 5a, 5c).
- Tests run:
  - the 6 E2E-1 verifier unit-test files: 471 passed;
  - `tests/product_app/browser`: 97 collected, 19 passed, 78 skipped;
  - `tests/product_app/test_confirmed_waypoint_api.py` with `test_evaluated_map_stop_preview.py`: 17 passed.
- Throw-away probes on `generate_gap_instance(0)` and `generate_gap_instance(1)` (scripts in the session scratchpad, not in the repo). They ran progressive repair through the gap pilot path and through the pipeline path.

**Classes:**
- (a) a deliberate, documented guard or scope limit;
- (b) an unfinished feature that users can still reach;
- (c) a research-integrity risk;
- (d) a test or verifier gap;
- (e) dead code.

**Severity:**
- Critical: it can change a number or label in the planned paper.
- High: a user-visible failure, or a mislabel on a published method path.
- Medium: a legacy or secondary path, or a gap that hides failures.
- Low: cosmetic, latent, or cleanup.
- Info: holds, but it is by design and needs no fix.

**Effort:** S < 2 h, M ≈ half a day, L = 1 to 3 days.

## Counts

| Verdict | Count |
|---|---|
| CONFIRMED | 27 |
| PARTLY TRUE | 22 |
| FALSE | 1 (claim 1.13; also the sub-claims in 5a about two crashes, and `routing/provider.py` in 3E) |
| STALE | 1 (claim 4e) |
| Total scored | 51 |
| New findings the audit missed | 1 (N1, ranked first) |

Section 6 ("Keep") lists genuine guards and makes no defect claim, so it is not scored.

Of the 50 claims that hold, plus N1:
- Critical: 2
- High: 5
- Medium: 11
- Low: 24
- Info: 9

## Summary table

| # | Claim (short) | Verdict | Class | Severity |
|---|---|---|---|---|
| **N1** | **(new) Gap pilot ignores the request's daily driving cap; the pipeline applies it as a whole-day cap** | **NEW** | **c** | **Critical** |
| 2.2 | Gap pilot `AcceptAllEvaluator` | CONFIRMED | c, d | Critical |
| 3A | RepairRadius ladder is mostly decorative | PARTLY TRUE | c | High |
| 3D | Disruption keys never read (no backup hotel) | CONFIRMED | c | High |
| 2.1 | Pipeline adapter stamps FEASIBILITY_CERTIFIED | PARTLY TRUE | c | High |
| 1.9 | Route-only waypoint preview always fails | PARTLY TRUE (500, not 409) | b | High |
| 5c | E2E-1 verifiers still require set_stop_day disabled | CONFIRMED | d | High |
| 3B | Stage 0 always 0; stage 2 ⊆ stage 1 | CONFIRMED | c | Medium |
| 2.4a | `bandit_master` runs no bandit | PARTLY TRUE | c | Medium |
| 2.4b | Greedy failure silently runs Gurobi | CONFIRMED | c | Medium |
| 2.3 | `gurobi_master` / lexicographic = 1-of-N selector | CONFIRMED | c | Medium |
| 2.4d | Forced top-1 stop; anchors added without recheck | CONFIRMED | c | Medium |
| 2.5 | Explanation validator ignores claim values | CONFIRMED | d | Medium |
| 4b | Exact Chinese demo sentences | CONFIRMED | c | Medium |
| 4g | 7-day ceilings | PARTLY TRUE | b | Medium |
| 3F2 | Candidate discovery placeholders | CONFIRMED | b | Medium |
| 5a | 51/66 mjs tests slice source | PARTLY TRUE (crash claims FALSE) | d | Medium |
| 5d | Browser E2E skipped by project checks | PARTLY TRUE (28/30, not 30) | d | Medium |
| 1.4 | mark_flexible / route_feedback / remove_stop | PARTLY TRUE | a, b | Low |
| 1.8 | replace_stop_near_location snap never confirmable | CONFIRMED (latent) | b | Low |
| 1.15 | Layers button is not a picker | CONFIRMED | b | Low |
| 1.16 | Single-operation refusal codes | PARTLY TRUE | a, b | Low |
| 3F7 | Fidelity omits 7 intent types | PARTLY TRUE | b | Low |
| 1.5 | Permission codes; /permissions unread | PARTLY TRUE | a, e | Low |
| 1.3 | Draft-only edits block preview | PARTLY TRUE | a | Low |
| 1.1 | WorkspaceStore.accept/keep_original stubs | PARTLY TRUE | e | Low |
| 1.2 | change_route_preference | CONFIRMED | a | Low |
| 1.14 | Regex refusal walls | PARTLY TRUE | a | Low |
| 2.4c | +1.50 hotel bonus in debug CSV | CONFIRMED | c | Low |
| 2.6 | Interaction CLI replays frozen JSON; rule-based provider | PARTLY TRUE | a, e | Low |
| 2.8 | Route oracle dead code; greedy fallback | PARTLY TRUE | e | Low |
| 3C | Patch compiler keys unconsumed | PARTLY TRUE (8 keys) | c | Low |
| 3E | Modules with no production callers | PARTLY TRUE (6 of 7) | e | Low |
| 3F1 | 6 of 15 interaction metrics always None | CONFIRMED | e | Low |
| 3F4 | Unreachable `elif remove_stop` | CONFIRMED | e | Low |
| 4a | Fullmatch "What is Hearst Castle" | CONFIRMED | a | Low |
| 4c | B007 comment; "visit my friend there" | CONFIRMED | a | Low |
| 4d | Kings Canyon typo aliases | CONFIRMED | a | Low |
| 4e | reduce_driving / preserve_experience fixed candidates | STALE (product) | e | Low |
| 4f | Planner locked to the demo region | CONFIRMED | a | Low |
| 5b | Source-substring assertions | PARTLY TRUE (~650 in 13/14) | d | Low |
| 5e | tests/interaction only frozen or stubbed | PARTLY TRUE | d | Low |
| 1.6 | Draft-only stop roles | CONFIRMED | a | Info |
| 1.7 | 10 vocabulary members unimplemented | CONFIRMED | a | Info |
| 1.10 | Driving-only travel mode | CONFIRMED | a | Info |
| 1.11 | allow_live_llm hard off | CONFIRMED | a | Info |
| 1.12 | run_research_pipeline needs an executor | PARTLY TRUE | a | Info |
| 2.7 | Role compiler does no re-optimization | PARTLY TRUE | a | Info |
| 3F3 | learning_to_rank never trains | CONFIRMED | e | Info |
| 3F5 | persistence "deferred_w5" | CONFIRMED | a | Info |
| 3F6 | interaction_enabled always False | CONFIRMED | a | Info |
| 1.13 | Lodging/road ownership "not_migrated" raises | FALSE | — | — |

## Ranked findings with fix proposals

Items are ranked by severity. Within one severity level, items that touch the paper's gap experiment come first.

### 1. N1 (new, Critical, c): the gap pilot never enforces the request's driving cap

**What happens:**
- The disruption generator puts a driving cap on every request: `tolerance_profile={"max_daily_travel_minutes": 360}` at `benchmark/disruptions.py:131,149,168`. The reduced-driving family uses 180 (`:192-194`).
- No repair solver reads that field. It is read only by `repair/context.py:122-133`, which maps it to `max_day_minutes`.
- The pipeline then applies that value as a cap on the whole day, visits included (`pipeline_runner.py:1334-1338`).
- `scripts/run_gap_pilot.py:119,129,145` passes `instance.day_route_config` (540-min day, `benchmark/gap_instances.py:44`) straight to both methods. So in the pilot, neither progressive repair nor the MILP sees any cap.

**Probe evidence (seeds 0 and 1, 6 families each):**
- Pilot path: progressive repair accepts 10 of 12 scenarios, all at the first rung (`same_stop_time_shift`). This includes `reduced_driving_tolerance`, whose 180-min cap is never applied.
- Pipeline path (cap applied as a 360/180-min whole day): 0 of 12 accepted. Even with an accept-all evaluator, all 12 are infeasible.

**Effect:** the reduced-driving family is not a disruption in the pilot. The pipeline path, which `benchmark/methods.py` uses, turns a driving cap into a day-length cap, so it measures a different constraint from the one the request names.

**Fix:** you need to decide one thing first: is the cap travel minutes (as the field name says) or day minutes?
- If it is travel minutes, add a per-day travel-minutes constraint to the master model, the day-route solver, the MILP and the evaluator. Then have the pilot build its config through the same request-to-config function as the pipeline.
- If it is day minutes, rename the field in the generator and still route the pilot through that function.
- Either way, add a test that fails when a child plan exceeds the cap.

**Effort:** M (wiring) to L (if a new travel constraint is needed in the MILP).

### 2. Claim 2.2 (Critical, c and d): the gap pilot's evaluator accepts every child

**Evidence:**
- `scripts/run_gap_pilot.py:42-52`: `AcceptAllEvaluator.evaluate` always returns eligible / PASSED / `pilot_accept_all`. It is used for both methods (`:108`).
- The docstring says "Both methods already check route feasibility". That holds only against the solvers' own config, which N1 shows is not the request.
- `score()` does record `shared_check_violations` (`:92`), but `classify()` (`:165`) never looks at them. A child plan that violates the shared check is still compared and counted.
- The MILP's no-good-cut loop gets no rejections, so its certificate covers only its own model.
- This checkout has no `gap_runs/` output. However, the notebook entry of 11-29 records a 60-run pilot in which progressive repair always stopped at the first radius. Treat those numbers as affected by N1 and this item.

**Fix:**
- Use the real `PlanEvaluator`, with the request's requirements (as `_evaluator_config_for_repair` builds them), for both methods.
- Add an `invalid_child` outcome in `classify()` whenever `shared_check_violations` is non-empty.
- Report the counts of those rows.

**Effort:** S to M.

### 3. Claim 3A (High, c): the radius ladder is not nested, and three rungs are identical for progressive repair

**What holds:**
- The radius changes only the editable days, the editable lodging nights and the boundary days (`repair/neighborhood.py:248-293`). Nothing else reads `neighborhood.radius`.
- TIME_SHIFT and SAME_DAY give the same neighbourhood. The code says so itself (`benchmark/response_aware.py:361-362`), and so does `docs/reports/response_aware_repair_20261019.md:25`.
- Progressive candidates copy `parent.lodging_assignments` at every radius (`repair/day_route_solver.py:447,638`). So ADJACENT_DAY_MOVE, HOTEL_PRESERVING_REROUTE and HOTEL_CHANGING_REPAIR search the same space.

**What the audit missed (the more serious part):**
- In the exact MILP, `ADJACENT_DAY_MOVE` frees the lodging nights (`neighborhood.py:276-277`), while the next rung, `HOTEL_PRESERVING_REROUTE`, fixes them (`:278`). So the ladder is not monotone.
- `run_gap_pilot.py:142-156` uses `exact_by_radius` over all six rungs to split "pool loss" from "stopping loss". That split assumes nested radii.
- This was already observed on 11-29 (`.duck/notebook.md`, last entry): in 10 hotel-change runs, rung 3 was feasible and rung 4 was not. It has not been fixed.

**What the audit got wrong:** "lodging copied even at HOTEL_CHANGING/FULL" is false for the MILP. It takes lodging from `editable_lodging_nights` (`master_model.py:574-577`).

**Docs that overclaim:**
- `docs/current/current_score_audit.md:89`
- `docs/planning/travel_itinerary_repair_technical_specification.md:1472,1925` ("smallest certified repair radius")

**Fix:**
- Make ADJACENT_DAY_MOVE lodging-preserving, so the rungs are nested.
- In the paper, merge the rungs that are identical for progressive repair, or let progressive change lodging at HOTEL_CHANGING.
- Add a test that each rung's feasible set contains the previous rung's.

**Effort:** M.

### 4. Claim 3D (High, c): hotel-unavailability scenarios carry no backup hotel

**Evidence:**
- `replacement_lodging_candidates`, `route_revalidation_required` and `pace_accessibility` are written only in `benchmark/disruptions.py:134-135,153,195`. Nothing in `src/`, `scripts/` or `tests/` reads them.
- Progressive repair never changes lodging (see 3A), so the hotel-unavailability family is structurally unsolvable for it.
- The probe agrees: `hotel_unavailability` was the only family that failed at every attempted radius on seeds 0 and 1, even with the accept-all evaluator.
- The counterfactual keys (`explanation/counterfactual.py:155-156,178-179`) are also unread, but that module has no production caller (3E).

**Effect:** the gap for that family measures a missing feature, not the cost of stopping early.

**Fix:** either feed the replacement hotels into progressive candidate generation at HOTEL_CHANGING, or report the family as out of scope for progressive repair in every table.

**Effort:** M.

### 5. Claim 2.1 (High, c): the pipeline adapter's planner run replaces the HEURISTIC_ONLY record

**Evidence:**
- `_planner_run_for_child_plan` (`pipeline_runner.py:1361-1373`) builds a run for every child: `execution_status="COMPLETED"`, `solver_certification="FEASIBILITY_CERTIFIED"`, method_requested = method_executed = method_id, no solver_backend.
- `PlanEvaluator._check_artifact_lineage` (`evaluation/plan_evaluator.py:323-360`) then compares the plan's own fields with a run that was copied from them. That provenance check is tautological.
- The evaluator's route, time and constraint checks are independent and real.
- The record is also published. With the default evaluator, the adapter run is appended (`pipeline_runner.py:775-777`). It then satisfies `has_canonical_method_run` (`:778`), so the honest `HEURISTIC_ONLY` record (`:785-798`) is never added.
- The benchmark adapter does this correctly: `benchmark/response_aware.py:209-222` labels the same kind of receipt `HEURISTIC_ONLY`, "not an optimality certificate".

**Verdict detail:** PARTLY TRUE, because the evaluation itself is real; the problem is the label and the lineage check. In my probe no child was produced, so I did not see the record in an output file; the code path is unambiguous.

**Fix:**
- Label the adapter run `HEURISTIC_ONLY` with `solver_backend="pipeline_evaluator_adapter"`, as response_aware does.
- Always keep the canonical run record.
- Add a test asserting that progressive repair's exported run is never FEASIBILITY_CERTIFIED or OPTIMALITY_CERTIFIED.

**Effort:** S.

### 6. Claim 1.9 (High, b): a route-only waypoint preview fails with HTTP 500

**Evidence:**
- `add_route_waypoint` must have `duration=None` (`product_app/workspace.py:563-567`).
- `_visit_minutes` then returns 0 (`product_app/evaluated_map_stops.py:97-99`).
- The PlanDiff check raises a bare `ValueError("... must be a finite number from 15 to 480")` (`plans/diff_support.py:185-186`). The API returns that as 500 `internal_server_error`.
- The geography check the audit cites (`geography_v2.py:531-532`) is never reached; it would be the next blocker.
- Users reach this through "Consider a route-only waypoint" (`static/js/app.js:5665`) and see "Preview could not finish".
- Decision 12-07 (0-minute drive-through) exempted only the parent-record check.
- No test previews an `add_route_waypoint`, so the suite passes.

**Fix:**
- Let PlanDiff and geography accept 0 minutes for stops with the `route_waypoint` role, or give such waypoints their own duration rule.
- Turn the remaining ValueError into a 409 with copy.
- Add a preview test.

**Effort:** S to M.

### 7. Claim 5c (High, d): the E2E-1 verifiers pin an outdated capability

**Evidence:**
- `scripts/verify_e2e1_control_actions.py:368` requires `capability["enabled"] is False` for set_stop_day.
- It is called from `verify_e2e1_capability_controls.py:452-456`.
- The live payload has set_stop_day enabled and evaluated (`product_app/interaction_contracts.py:157-173`).
- The unit tests pass only because they feed stale dicts (`tests/.../test_e2e1_capability_controls_verifier.py:98`, `test_e2e1_control_actions_verifier.py:444`).
- The same stale expectation is in `tests/product_app/browser/test_capability_controls_live.py:2001-2045`, for lock_stop, move_day and set_stop_day.
- This matters because the E2E-1 live evidence still has to be re-recorded (project memory). A verifier that expects the old capability will either fail on the new recording or certify a stale one.

**Fix:** update the verifier, its unit tests and the browser test to the current capability payload. Derive the expectation from `typed_edit_capabilities()` rather than hard-coding it.

**Effort:** S.

### 8. Claim 3B (Medium, c): two lexicographic stages are degenerate

**Evidence:**
- `relaxed_constraint_ids` is written only in tests, so stage 0 (`hard_and_booked_relaxation`) is identically 0 (`master_model.py:878-883`).
- In the MILP it has no expression, and a nonzero fixed value makes the model infeasible (`exact_preservation_milp.py:172,286-331`).
- Road and lodging terms go into both `context_terms` and `edit_terms` (`master_model.py:885-887`). So stage 2 is a subset of stage 1, and those changes are counted twice.
- TIME_SHIFT exists only in PlanDiff mode (`plans/diff.py:233,575`), which is off by default (`lexicographic.py:89`).
- The gap-pilot vector consists of exactly these components (`run_gap_pilot.py:75-77`).

**Fix:**
- In the paper, describe stage 0 as "hard constraints enforced; no relaxation modelled", or drop it from the vector.
- Decide whether road and lodging belong in stage 1, stage 2, or both. This is a modelling decision for you.

**Effort:** S (documentation) or M (model change).

### 9. Claims 2.4a, 2.4b and 2.3 (Medium, c): legacy method labels overstate the work done

These methods are on the legacy whole-trip line, not the repair paper line. The README still advertises "hybrid bandit + small-Gurobi planning methods" (`README.md:31`).

**2.4a:**
- `experiment_runner.py:3208-3219` reads a saved bandit summary CSV. The fallback strategy is `"scenic_social"`.
- It stamps one `posterior_reward` on every day count and profile (`:3307`).
- It runs no bandit in this function. PARTLY TRUE, because the reward comes from an earlier bandit run, if that CSV exists.

**2.4b:** `:3238-3244`: any exception in the greedy baseline silently reruns Gurobi, and the row is still labelled greedy (`:3268-3272`).

**2.3:**
- `hierarchical_gurobi.py:935-985` enumerates the plans in Python, then has Gurobi pick 1 of N.
- The docstring is honest ("choose the best pre-generated hierarchical plan"), but the role label is `hierarchical_gurobi_master` (`:683`).
- `repair/lexicographic.py:296-388` is the same kind of selector, documented as a "reference test".
- `LexicographicRepairSolver.solver_backend` is only a label (`:88-117`).

**Fix:**
- Label the rows by what ran: `bandit_strategy_from_saved_summary`, `greedy_failed→gurobi_fallback`, `enumeration_select (gurobi argmax)`.
- Correct the README wording.

**Effort:** S.

### 10. Claim 2.5 (Medium, d): the explanation validator checks references, not values

**Evidence:**
- `explanation/evidence.py:401-483` checks only that `evidence_refs` exist and that their `source_type` is allowed. It never compares `claim.values` with `EvidenceRecord.payload`.
- Today every claim is built in deterministic code from the same objects (`pipeline_runner.py:1460-1475`, `explanation/evidence.py:283-289`). No value is generated by an LLM.
- So nothing is wrong now. The risk is that the validator's name promises more than it checks.

**Fix:** compare each claim value with the payload at `field_path`, and add a mismatch test.

**Effort:** S.

### Medium items 11–16

| # | Claim | Evidence | Fix | Effort |
|---|---|---|---|---|
| 11 | 2.4d | `experiment_runner.py:1648-1656,1697-1705`: when the solver returns nothing, the top-1 stop is forced in with no feasibility check. `_ensure_required_anchor_stops` (`:2204-2272`) adds anchors after optimization; the note says "added to feasible day", but feasibility is never checked. | Re-run the route check after insertion and mark rows "unchecked" otherwise. | S |
| 12 | 4b | The parsing part only affects parsing. Two parts change results: `trip_replanner.py:67-80` keeps the parent's daily order only for the exact Bixby→Point Lobos request, and `:62,144-159` (`DATED_ACCESS_POINTS`) swaps access-point coordinates whenever a date is given. | Document these as registered demo scenarios in the UI and docs, or generalise them. | M |
| 13 | 4g | `copilot_typed_edits.py:29` caps destination day at 7. `api.py:431,611` and `service.py:1202` check `view["trip"]["day_count"]` from the registered 7-day bundle. From the code (no runtime reproduction): after a 10-day plan is accepted, edits on days 8–10 would be refused. `copilot_fidelity.py:92-93` ordinals stop at "eighth" (a parsing limit only). | Read the day count from the accepted plan. Add a 10-day test. | S |
| 14 | 3F2 | `product_app/candidate_discovery.py:246,288-290,785-787`: precheck "unavailable", insertion minutes None, never ranking-eligible. `_candidate_cells_are_exact` (`:667-700`) rejects runtime and ORS cells, so live/ORS trips get places listed with `candidate=None`. | Accept the provenance of ORS and runtime cells, or tell users that live trips show unranked places. | M |
| 15 | 5a | Count confirmed: 51 of 66 `.test.mjs` files slice `app.js` and run it via `new Function`/vm. This is a known trade-off (decisions 12-04 and 12-05). Both named crashes are FALSE: `copilot.js:723` passes icon `"map"` to `button(icon, label, action, disabled)` (`:571`), and `#inline-accept` is re-enabled by `syncInlineAccept` (`app.js:6560-6565`). New point: by grep, about 20 mjs files are not named by any pytest wrapper, so they may never run in CI (not verified). | List the mjs files that no wrapper runs and add them. Keep the app.js split deferred. | S |
| 16 | 5d | `run_project_checks.py` runs plain pytest. 28 of 30 browser files skip without a server (97 collected, 19 passed, 78 skipped). The stale assertions are in one file (see item 7). | Add a documented `run_browser_checks` step on port 8127 to the release checklist. | M |

### Low items

| Claim | Verdict and key evidence | Class | Fix (effort) |
|---|---|---|---|
| 1.4 | Unsupported only on coherent runs (`draft_compiler.py:1027-1030`, with the comment at `:1019-1022`). On dated replans, remove_stop is refused both alone and combined, but the message (`app.js:4020`) and the comment (`draft_compiler.py:394-395`) promise that a separate draft works. Disabled flexible/feedback buttons give no tooltip. | a, b | Fix the copy and add tooltips (S). |
| 1.8 | The `replace_stop_near_location` snap with a segment returns `draft_append_allowed=True`. `store_map_snap_preview` drops it (`service_places.py:412-413`), so confirm gives 404. The frontend never sends this intent (`app.js:8395-8400`). | b | Return `draft_append_allowed=False` for unconfirmed intents (S). |
| 1.15 | `app.js:4442-4450`: the button only toggles candidates or shows a toast, but its title says "Show route layers". | b | Rename the button or build a picker (S). |
| 1.16 | All three refusals are deliberate (decision 12-07). `map_stops_share_insertion_slot` and `draft_conflicting_candidates` have no `API_ERROR_COPY`, so users see raw codes. | a, b | Add copy (S). |
| 3F7 | Seven provider types are missing from `_TYPE_TRIGGERS`. An omitted type fails the check (`copilot_fidelity.py:392-394`), so the user gets a clarification, not a silent drop. This happens only on the parser-gap path. | b | Add triggers for add_candidate and set_stop_role (S). |
| 1.5 | `role_edit_permission_required` is conditional, not always raised. No unlock path exists. `/permissions` appends to a list that nothing reads for authorization (`workspace.py:1383-1401`), and the frontend never calls it. | a, e | Remove the endpoint or mark it reserved (S). |
| 1.3 | The UI labels these edits "Draft only" and blocks preview (`app.js:7417,8604,8926`). The audit missed the real cost: one draft-only edit blocks the whole draft. | a | Allow preview of the evaluable part (M), or leave as is. |
| 1.1 | The stubs exist (`workspace.py:1413-1419`) but are dead code. The live accept path is `service.accept_evaluated` (`service.py:645`) and `apply_acceptance`. An outdated test pins them (`tests/product_app/test_product_app.py:377`). | e | Delete the stubs and the test (S). |
| 1.2 | Refused on add (`workspace.py:866-867`), not at preview. If the server ever enabled it, `app.js:505-526` would null the whole typed-edit contract, not just this capability (deliberate fail-closed). | a | None. |
| 1.14 | Every refusal returns `clarification_required` with an explicit message. Arrival/departure refusals live in `copilot_typed_edits.py:56-82`, not in `trip_planning.py`. | a | None. |
| 2.4c | `experiment_runner.py:1948,2985`: the already-selected hotel gets +1.50 in `production_hotel_selection_debug.csv`. Diagnostic only. | c | Drop the bonus or name the column `display_score` (S). |
| 2.6 | `interaction/cli.py:31,61-72` requires frozen probe results. `RuleBasedSemanticCandidateProvider` matches 5 phrases and emits 5 of 10 PatchTypes with fixed constants (`semantic_candidates.py:89-98`). Documented as deterministic ("no live model dependency"). `CounterfactualProbeExecutor` has no production caller. Not on the paper's main line (decision 11-29). | a, e | State in any write-up that probes are replayed (S). |
| 2.8 | `route_gurobi_oracle.py:135-148` returns at once, and the code after it is quarantined dead code (with a comment saying so). The greedy fallback is not silent: `solver_status` gets `_after_gurobi_error:` (`multi_objective_route.py:579-590`). `solver_feasible=True` is passed to the route result (`:346,562`) but is not exported; `feasible` is computed honestly. | e | Delete the dead block (S). |
| 3C | 8 compiled keys (not 10) have no consumer. The conclusion that 8 of 10 PatchTypes change nothing holds. Research CLI only. | c | Document, or wire the keys before any interaction results are claimed (M). |
| 3E | No production callers for schedule_preview, geography, route_overlay, interaction_state_machine, gurobi_exact_v2 and explanation/counterfactual. `routing/provider.py` is FALSE: it is used by routing_runtime, ors_runtime and map_interactions. | e | Delete or move to `legacy/` (S). |
| 3F1 | `interaction/controller.py:336-346`: 6 of 15 metrics are hard-coded None. | e | Drop them from the schema or compute them (S). |
| 3F4 | `draft_compiler.py:1108-1116`: the `elif` cannot run. Protection is enforced at `workspace.py:805-813`. | e | Delete (S). |
| 4a, 4c, 4d | Parser and answer fullmatches for fixed test prompts. No solver effect. | a | Keep them out of any parser-accuracy number, or test with held-out phrasings (S). |
| 4e | STALE for the product: `draft_compiler.py:1229-1238,1321-1324` is reachable only in legacy non-coherent mode, because route_feedback is disabled. | e | Delete with the legacy mode (S). |
| 4f | 16 places, SF/LA, Big Sur, one ferry, one Yosemite template. `app.js:2503-2599` pins replans to the demo constants. `map-controller-v2.js:86-105` checks only the island geometry. No doc declares this scope. | a | State the scope in the README and docs (S). |
| 5b | AST count: about 650 asserts of the form `"…" in source` in 13 of the 14 `test_*frontend_contract*.py` files. The audit's 453 in 12 of 14 is low. | d | Move behaviour checks to mjs or browser tests over time (L). |
| 5e | `tests/interaction` uses frozen providers, or the real probe executor with a stubbed `run_repair`. No test runs the real repair solver. | d | Add one end-to-end test with the real solver (M). |

### Info (holds, by design, no fix)

- 1.6: draft-only stop roles. They are labelled "· draft only" (`app.js:7370-7395`).
- 1.7: the vocabulary is frozen ahead of enablement (`interaction_contracts.py:3-4`). The UI exposes none of the 10 members.
- 1.10: driving-only travel mode. Documented at `ors_runtime.py:197`. The UI hard-codes driving.
- 1.11: `allow_live_llm` is a hard-off guard in the research extension.
- 1.12: the pipeline needs an injected executor by design, and every caller passes one.
- 2.7: the role compiler changes a visit label and then checks that sequence, routes and schedule are unchanged (`product_app/evaluated_stop_edits.py:735-743`). It declares `route_schedule_effect: none` and `semantic_fit_claim: unavailable`. It is evaluated by the real `PlanEvaluator`. No re-optimization is needed for a visit label.
- 3F3: learning-to-rank is disabled and audit-only.
- 3F5: legacy-file import deferred (`deferred_w5`).
- 3F6: the legacy dashboard is read-only (the flag is at `product_dashboard_view_models.py:174`, not at the cited line).

### FALSE

- 1.13: lodging and road changes are priced by rule C (`plans/diff.py:369-415`, decision 12-04). The raises at `diff.py:642-643,657-658` fire only for a mixed legacy/attribute-ownership case that no product path creates. "not_migrated" is an evidence label, not a refusal.

## Notes on the audit as a whole

- The audit's headline figures are partly accurate. "51/66" is right. "453 in 12 of 14" is low. "Real crashes still shipped" is false for both named examples.
- Most Section 1 items are deliberate backstops behind disabled or labelled controls. In those cases the audit read a server-side refusal as an unfinished feature.
- The audit missed the two most important issues for the paper: the unenforced driving cap (N1) and the non-nested radius ladder in the MILP (3A).
- Section 6 was not re-checked one by one. Nothing found here contradicts it.

## Fix status (2026-12-08)

The seven top items were fixed in the working tree. Nothing is committed. The earlier sections stay as written; the corrections below say what changed.

| # | Claim | Status | What changed | Regression test |
|---|---|---|---|---|
| 1 | N1 | Fixed, extended | `max_daily_travel_minutes` caps driving minutes per day. A daily rest limit keeps driving + visit + break minutes ≤ 840 (600 rest minutes; 15 unscheduled break minutes per 2 h of driving). The pace limits (driving cap, rest days, breaks) apply only when the traveller has chosen a pace or a personalized profile; a plan without one keeps only its stated limits and the configured 840-minute day, and needs no rest days. A stated tolerance always binds (the gap pilot's tolerance_profile cap counts as stated). All values are keyed by pace in one table in `src/itinerary_system/daily_limits.py`, with their sources (relaxed 210, balanced 300, active 420 driving minutes; a lower stated tolerance wins; rest days floor(days/4), floor(days/6), floor(days/7)). They are design parameters; the paper needs a ±60-minute sensitivity check. The day-route solver, the exact MILP, progressive repair (a candidate filter) and PlanEvaluator enforce them. The pipeline no longer reads the cap as a whole-day cap. The gap pilot builds its config through `_day_route_config_for_repair`. The product's whole-trip planner (`trip_solver.py`, `trip_replanner.py`) applies the pace's cap and rest days; plan notices and Copilot answers name the rest days; `copilot_prompt.py` is now v13. | `tests/repair/test_daily_limits.py`, `tests/repair/test_rest_days.py`, `tests/evaluation/test_plan_evaluator.py`, `tests/product_app/test_rest_days_planning.py` |
| 2 | 2.2 | Fixed | The pilot uses the pipeline's real evaluator for both methods; computed travel times become a warning only through an opt-in allowance; a child that fails the shared check is never compared. | `tests/benchmark/test_gap_pilot_classify.py`, `tests/evaluation/test_plan_evaluator.py` |
| 3 | 3A | Fixed | ADJACENT_DAY_MOVE no longer frees lodging nights; every editable set grows along the ladder. In the seed 0/1 probe every sequence of certified per-radius optima was lexicographically non-increasing. | `tests/repair/test_neighborhood.py` |
| 4 | 3D | Fixed | `replacement_lodging_candidates` joins the lodging domain at the hotel-changing rungs (master model, MILP and exact baselines read it). Progressive repair gets backup-hotel variants of its day candidates. A hotel scenario without backups is labelled "out of scope: no backup hotels available" for both methods. | `tests/repair/test_backup_lodging.py` |
| 5 | 2.1 | Fixed | The adapter run is labelled HEURISTIC_ONLY with backend `<method>:pipeline_evaluator_adapter`. | `tests/test_pipeline_runner.py` |
| 6 | 1.9 | Fixed | A 0-minute route waypoint passes PlanDiff, map geography and the time-window trace; a remaining PlanDiff refusal is a 409 with copy. | `tests/product_app/test_confirmed_waypoint_api.py`, `tests/product_app/test_evaluated_map_stop_preview.py` |
| 7 | 5c | Fixed | The verifiers, the coverage projection and the browser journey derive the day-move expectation from `typed_edit_capabilities()`. | `tests/product_app/test_e2e1_capability_controls_verifier.py` |

Corrections to earlier sections:

- 3D evidence: `replacement_lodging_candidates` is now read (master model lodging domain and progressive repair). `route_revalidation_required` and `pace_accessibility` are still unread.
- 1.13 was marked FALSE because no product path creates the mixed legacy/attribute-ownership case. The generated gap instances do create it: on seed 1 a booked hotel with a `relation: protect` constraint must change, and `plans/diff.py:643` raises "relation-specific attribute diff cannot bind legacy lodging ownership". The verdict for the research path is PARTLY TRUE. It blocks both methods on that scenario (open item).

Open items:

- The PlanDiff refusal above (booked-hotel change under relation-specific ownership).
- The MILP lodging domain also offers other nights' hotels; progressive offers only the backups. In generated instances hotels have no location, so the MILP may book another night's hotel at the same cost (seed 0 does).
- Progressive day candidates swap or append stops and never drop one, so it fails reduced-driving and relaxed-pace scenarios that need a lighter day.
- Generated instances put every night in a different town, so no generated trip can hold a rest day; a relaxed-pace pilot would make every 4-day scenario infeasible.
