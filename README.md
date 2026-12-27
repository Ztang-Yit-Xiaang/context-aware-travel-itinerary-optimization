<p align="center">
  <a href="https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/">
    <img src="docs/assets/readme/coast.svg" width="100%" alt="Change one stop. Keep the trip. A seven-day drive from San Francisco to Los Angeles. Open the California demo.">
  </a>
</p>

<h1 align="center">Itinerary Repair Copilot</h1>

<p align="center">
  Preview a change to a road trip, see what it costs in driving time, and decide what to keep.
</p>

<p align="center">
  <a href="https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/"><strong>Explore the interactive demo →</strong></a> ·
  <a href="https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/">Try the planner</a> ·
  <a href="#open-the-itinerary-repair-copilot">Watch the walkthrough</a> ·
  <a href="#quick-start">Run locally</a>
</p>

## How much driving does one stop add?

Each preview skips one park and keeps the same overnight stops. Follow the original route on the left and the shorter route on the right. Both maps use the same scale and clock.

<p align="center">
  <a href="https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/#compare">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/route-comparisons.png">
      <img src="docs/portfolio-previews/day-five.gif" width="100%" alt="Two side-by-side route comparisons. Skipping Yosemite on day 3 saves about 180 km. Skipping Kings Canyon on day 4 while keeping Sequoia saves about 295 km.">
    </picture>
  </a>
</p>

- **Day 3 · Mariposa → Oakhurst** — Driving directly instead of visiting Yosemite cuts the drive from **4 h 10 min to 44 min**.
- **Day 4 · Oakhurst → Three Rivers** — Keeping Sequoia and skipping Kings Canyon cuts the drive from **10 h 04 min to 4 h 44 min**.

[Scroll through both routes](https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/#compare) · [View both route comparisons](docs/assets/readme/route-comparisons.png) · [How the demos were made](#product-walkthrough) · Maps by [Protomaps](https://protomaps.com/) with data from [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)

## Open the Itinerary Repair Copilot

A simulated weather alert flags **Bixby Creek Bridge** on day 5. Swapping in **Pfeiffer Big Sur State Park** lowers simulated weather exposure but adds 41 minutes of driving.

<p align="center">
  <a href="https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/#walkthrough">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/day-five.jpg">
      <img src="docs/portfolio-previews/planner-walkthrough.gif" width="100%" alt="Day 5 in the planner. Select Preview replacement on the weather alert, then open Compare to see the extra 41 minutes of driving and seven of eight stops kept.">
    </picture>
  </a>
</p>

[Watch the 11-second walkthrough](https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/#walkthrough) · [View the comparison](docs/assets/readme/day-five.jpg)

1. [Open the planner](https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/) and choose **Continue as guest**.
2. In a fresh trip, find the **Day 5** weather alert and select **Preview replacement**.
3. Open **Compare** to check both routes, driving time and retained stops. You can leave the preview without accepting it.

To start your own route, select **Plan my own trip**. Describe 1–7 days in California, or paste a list like this one.

> San Francisco to Los Angeles. I love coastal views.<br>
> Day 1 · Golden Gate Bridge (60 min)<br>
> Day 2 · Hearst Castle<br>
> Day 3 · Stearns Wharf

Review the stops in Copilot, then choose **Preview my trip**. Check the map and suggested overnight stays before saving. Saving replaces the current route and can be undone. The planner uses San Francisco and Los Angeles airport endpoints, up to eight named stops from its California catalog and at least one visit per day. It does not book rooms, tours or ferries.

To try the original Day 5 change in **Ask Copilot**, start with the seven-day example and type the following.

> Replace Bixby Creek Bridge with Pfeiffer Big Sur State Park

Supported requests can open a preview automatically. If a draft is already in progress, review it first. Only an explicit confirmation saves a change to the itinerary.

**Demo scope.** This research prototype starts from one seven-day California itinerary. It uses a limited catalog of places, road data and simulated weather. A lower score means less exposure in the model. It won’t tell you the chance of rain. Check current conditions, access and reservations with the relevant operators.

<details>
<summary>Accounts and saved preferences</summary>

After previewing your own trip, open **Copilot → Compare routes** or ask “What different routes could we take if we included Point Lobos?” Compare total driving, added visits and each night that would change. Say “I’ll take route 2” or choose **Preview trip**. **Review & save** is a separate step.

Select **Create an account** to save a trip and preferences across sessions. Choose a username of 3–32 characters and a password of 15–128 characters. Username accounts have no email recovery. Guest sessions do not have account memory.

Registered travelers have separate PostgreSQL workspaces. Compare a few options and say “Let’s go with the third one” or preview one on the map. Your choices can guide the next recommendation across chats and sign-ins. Ratings are optional. Saving carries the most weight and undoing a change retracts its contribution. See or clear what the app learned under **Copilot → Travel preferences**. [How choices influence ranking](docs/current/interest_regions.md#learning-from-route-choices)

</details>

## Quick start

Install **Git LFS** and activate a **Python 3.12+** virtual environment. From the repository root, fetch the data files and start the app.

```bash
git lfs pull
python -m pip install -e .
python scripts/run_product_app.py --open
```

Open [127.0.0.1:8127/app](http://127.0.0.1:8127/app). On Windows, after installing dependencies, you can also run [OPEN_ITINERARY_COPILOT.cmd](OPEN_ITINERARY_COPILOT.cmd). Keep the terminal open and press `Ctrl+C` to stop the server.

The default **Deterministic demo** needs no OpenAI key. The [local map](docker/maplibre/README.md) and [live road checks](docker/osrm/README.md) use separate services and data packages. Without map tiles, the app shows a text route. The hosted demo is the quickest way to see the map.

<details>
<summary>Local state, optional OpenAI adapter and hosting</summary>

The default trip comes from `runs/california-coast-coherent-demo-v1/`. Saved workspaces live in `.product_app_state/`. For an isolated session, use `python scripts/run_product_app.py --port 8139 --state-root tmp/demo-state` and configure the map service to allow that origin.

Maps, place search and official-source lookups can use the network. To use the optional OpenAI adapter, set the following in a Git-ignored `.env.local` file. Keep keys out of commits and screenshots.

```dotenv
PRODUCT_COPILOT_ADAPTER=openai
OPENAI_API_KEY=replace-with-your-local-key
```

This enables billable requests. The provider receives the visible itinerary context, your message and a limited conversation history. Local transcripts expire after 30 days of inactivity and can be deleted in Copilot settings. Audit records have separate retention. Inspect `components.openai` at [the local health endpoint](http://127.0.0.1:8127/api/health) to check the selected adapter without a model call.

The [hosting guide](docs/deployment/railway_supabase_ors.md) covers GitHub Pages, Railway, Supabase and OpenRouteService. The hosted API uses one worker and one replica. Compare the build IDs in Pages `release.json` and backend `/healthz` when checking a deployment.

</details>

## How it works

The research question behind **Context-Aware Travel Itinerary Optimization** is how to repair a trip when the traveler already has a plan worth keeping. The original itinerary is the baseline for every comparison.

| What you want to do | What the planner checks |
| --- | --- |
| **Replace a stop** | The [repair pipeline](src/itinerary_system/product_app/draft_compiler.py) applies a supported edit to the current trip. An [independent evaluator](src/itinerary_system/evaluation/plan_evaluator.py) checks the result against the original plan, constraints and available route evidence. |
| **Explore nearby places** | [Explore](docs/current/interest_regions.md) ranks places using stated interests and feedback. The 50%, 80% and 95% regions contain that share of modeled interest on the map. These estimates are uncalibrated. A place still needs access and route checks before scheduling. |
| **Replan the trip** | A [mixed-integer model](src/itinerary_system/product_app/trip_solver.py) selects stops, orders visits, assigns days and connects overnight stays. It enforces required visits, endpoints and daily time limits over the supported catalog. |
| **Save a change** | [Acceptance](src/itinerary_system/product_app/acceptance.py) checks that the preview is eligible and still matches the current draft. Confirmation records the new plan and its parent. Rollback is a separate action. |

The [Copilot](src/itinerary_system/product_app/openai_copilot.py) interprets requests. It cannot certify a route, accept a change or make a booking. Missing route or access evidence can block a preview.

<details>
<summary>Optimization model, supported requests and research baselines</summary>

For example, try “Start in Los Angeles and limit driving to three hours a day.” The [whole-trip planner](src/itinerary_system/product_app/trip_replanner.py) checks whether the request fits the available places and roads. A request can be infeasible. The Channel Islands example separates the road stop in Ventura from an illustrative ferry excursion. The Yosemite extension uses a fixed seven-to-ten-day template.

The whole-trip objective adds road minutes, 15 minutes per additional optional stop and declared interest-mismatch penalties. SciPy/HiGHS solves this finite model. An optimality claim applies only to that formulation. Weather exposure is a separate evaluation measure. The day 5 example uses a local repair with no global optimality claim.

[Progressive Repair](src/itinerary_system/repair/progressive.py) compares candidate day routes using [lexicographic selection](src/itinerary_system/repair/lexicographic.py). Its search is limited to the candidate pool. The legacy whole-trip comparisons use hierarchical enumeration with a Gurobi selector, a greedy baseline and a strategy read from a saved bandit summary. Gurobi-backed runs need a local license.

</details>

## Product walkthrough

**Route comparisons.** The first GIF redraws road geometry from two independently evaluated previews in the California demo. Each starts from the same itinerary after the day 5 swap. Only the day shown changes. Distances and driving times come from the saved OSRM road legs, rounded to the nearest kilometer and minute. The dots illustrate progress within each leg and exclude time spent visiting stops.

**Day 5 swap.** The [walkthrough GIF](#open-the-itinerary-repair-copilot) and [11-second video](https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/#walkthrough) use Chrome screenshots from local build `761aaf7dfa0be4bf` with captions, zooms, highlights and a pointer added. Total driving goes from 32 h 32 min to 33 h 13 min, and the simulated weather exposure score drops from 0.2825 to 0.1975. [Inspect the comparison](docs/assets/readme/day-five.jpg). The preview passed evaluation and the recording stopped before acceptance. The demos used the deterministic adapter and made no paid model calls.

<details>
<summary>Earlier demos and verification records</summary>

- [Explore interest regions and inspect Point Lobos](docs/assets/readme/interest-and-repair.gif) · [Capture record and known issue](docs/assets/readme/capture-20261029.json). In this earlier build, exploration worked on the evaluated preview and failed on the original plan. The [later release checks](docs/reports/full_app_release_20261029/README.md) cover the fix.
- [Earlier workspace and comparison](docs/assets/readme/product-walkthrough.gif) · [Mobile view](docs/assets/readme/mobile-trip.png)
- [Copilot checkpoint](docs/reports/copilot_checkpoint_20261029/README.md) · [Historical integration report](docs/reports/runtime_coherence_status_20261007.md). These records describe their own builds and test environments.

<!-- BEGIN portfolio-project-animations -->
[Original dashboard playback](docs/portfolio-previews/context-aware-travel-itinerary-optimization.gif) shows saved route variants, map layers and stop selection. Run `python scripts/serve_dashboard.py` to open the archived dashboard locally.
<!-- END portfolio-project-animations -->

</details>

## Research and development

Start with the [repair method](docs/methods/repair_method.md), [IE 5533 report](report/IE_5533_Final_Report.pdf) or [literature guide](docs/literature/literature_onboarding_guide.md). The [current evidence](docs/current/current_problem_manifest.md) separates tested behavior from the [product roadmap](docs/planning/current_execution_plan.md). The [documentation index](docs/README.md) covers the remaining methods, audits and data sources.

<details>
<summary>Run the research notebook and validation checks</summary>

From the repository root in PowerShell, use the Python environment from Quick start.

```powershell
$env:TRIP_CONFIG_PATH = "configs/nature_trip_config.yaml"
python -m jupyter nbconvert --to notebook --execute notebook/production_system_blueprint.ipynb --output production_system_blueprint_nature_executed.ipynb --output-dir notebook --ExecutePreprocessor.timeout=1800 --ExecutePreprocessor.kernel_name=python3
```

For development, install the test tools and run the checks relevant to your change.

```bash
python -m pip install -e ".[product-test]" pytest ruff
python -B -m pytest tests/product_app -q
python -m ruff check src tests scripts
python -m ruff format --check src tests scripts
python scripts/validate_dashboard_export.py
python scripts/validate_nature_route_pipeline.py --strict
```

Run `python -B -m pytest` for the full suite. For the separate deterministic browser checks, free port 8127 and run `python scripts/run_e2e1_vertical_slice.py --browser-test aggregate`. These checks use disposable state. Live provider and hosted account tests have separate requirements.

</details>

[Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)
