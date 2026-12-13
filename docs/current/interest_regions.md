# Persistent interest regions

The map opens the interest layer automatically and refreshes it after a day or stop selection. Explicitly hiding the layer is remembered. Radius, stated preference, model mass, and park search-area choice are saved per trip in the browser. Derived estimates are requested again against the current displayed plan; old geometry is not treated as current evidence.

The same browser profile and app address resume the saved workspace across tab/browser closure. The browser stores the workspace's existing session credential and scopes unfinished-action journals and unsent text to that session. Pending edits retain the existing confirmation/revision checks. Reopening does not automatically accept a plan or replay an unknown action.

Workspace authentication now expires after 90 days without activity. Saved session snapshots are retained for 365 days without activity; this is separate from the existing 30-day conversation retention. Clearing site data, using a private browser profile, changing the app's address, or deleting the server state directory prevents automatic resume.

## Learning from a conversation

Open Map, choose a day and turn on Explore. In Copilot, try “I like coastal views and dislike museums.” Then ask “Recommend a nearby place for me.” Find on map opens the selected place. Like and Dislike rate that pick. Another pick keeps its day and radius. The map's Ask Copilot button sends the current radius and day. Chat suggestions refer to the accepted trip. A preview remains read-only until accepted.

The OpenAI adapter extracts a topic, sentiment and source quote from the current utterance. The app checks that the quote is present. A single lookup such as “Recommend a nearby museum” can filter the current results without becoming a preference. The offline adapter recognizes a smaller set of literal statements. The supported topics are nature, culture (including museums), coast, walking trails and shorter drives. A shorter-drive preference only helps when the candidate has a measured detour. Titles and categories can be incomplete.

The recommender uses a contextual bandit, implemented in `travel_preferences.py`. Its actions are individual nearby catalog places. The feature vector contains category indicators, measured driving convenience and an identity feature. An explicit rating of the previous offer contributes a reward of +1 or −1. Reading, zooming, asking a question or accepting a trip supplies no reward. One completed offer receives at most one rating. Replaying the same client message does not repeat the update.

The active profile’s ridge fit uses `A = I + Σxxᵀ` and `b = Σrx`. Stated tastes set an initial log-odds offset and the fitted reward term adjusts the existing interest draws. The map and list use the adjusted draws. A LinUCB exploration bonus only affects ranking. It uses the square root of remaining feature variance divided by prior variance, so a place does not earn a larger exploration bonus simply by having more tags. A beach tag or physical beach name carries more weight than a coastal viewpoint. A shop name containing “Beach” alone supplies no coast signal. The latest explicit dislike removes the place from suggested picks while keeping it inspectable at the end of the list. The displayed intervals describe variation in the base model draws conditional on the adjustments. They do not measure uncertainty in the learned personal weights. Numerical scores are uncalibrated.

A correction replaces the stated value for that topic. The category selector overrides the nature/culture part of the stated prior. When enough evidence is available, the panel distinguishes stated preferences from patterns estimated from at least two distinct rated places. Asking which existing stop fits your tastes limits the choices to stops that passed the saved weather check. A day's driving time can break a tie when you prefer short drives. It conveys no preference for a short visit.

### What survives a new chat

Open **Copilot → Travel preferences** to see the current scope and ratings. **+ New chat** starts an empty conversation and keeps the trip and profile. A rating must refer to the previous suggestion in that chat. No pending offer crosses over. Deleting or expiring a chat does not erase the account profile.

* Private sign-in uses the verified Supabase user’s PostgreSQL workspace. The profile holds the current topic values, the latest 100 ratings (place ID, name, features and reward) and reconciliation metadata. It has no transcript or coordinates. Chat messages still have their own 30-day inactivity limit.
* Public trial and local demo profiles belong to one session. Their files are eligible for cleanup 30 days after the last profile write. Starting a different session does not inherit those tastes.
* **Clear saved preferences** or “重置我的旅行偏好” clears the active tastes and ratings. The original messages remain until separately deleted or expired. A reset timestamp prevents older messages from restoring the profile. Relevant preferences may be included with OpenAI requests. The app updates the individual recommendation policy. It never trains shared OpenAI weights.

### Editing a stop

In **Itinerary** or **Map**, choose the day and enter **Edit**. Clicking empty map space starts a read-only road check. The side panel shows the insertion point, stop type, duration and confirmation. A drive-through waypoint has no visit duration. Only **Add to draft** stages the point. Use **Move on map** and click a new location, or drag the selected pin. **Move in draft** adds a separate operation. **Undo move** restores the last location. Once the addition is the most recent operation, **Remove this draft waypoint** removes it. Select an existing accepted stop for **Edit visit time** or **Move or reorder**.

A selected catalog place can go directly to Check road access. The name carries over, the app checks the road and insertion, and you still choose a visit duration and confirm the draft. Preview checks the entire itinerary. A weather conflict elsewhere can prevent acceptance even after the local road check succeeds. Undo latest draft leaves the accepted trip intact.

## Place coverage and search centers

The local catalog includes the original POIs, California State Parks entries, official Presidio places, and a cached, attributed OpenStreetMap snapshot around all eight stops of the default seven-day itinerary. No live third-party search is required to reopen the layer. The snapshot is dated, and does not certify current opening conditions, public access or route feasibility.

At a 2 km straight-line radius, the 2026-10-29 verification found 18 places around Golden Gate Bridge, 66 around Stanford Main Quad, 14 around Yosemite Valley, 16 around Giant Forest, 4 around Grant Grove, 3 around Bixby, 72 around Stearns Wharf, and 12 around Griffith Observatory. Counts describe this catalog's locations, not completeness of all nearby places.

Broad park coordinates are unsuitable for a small visitor search. For those specific park stop IDs, the default center is an explicitly labelled visitor area using published NPS coordinates. The Search area selector retains an Original itinerary pin option. Accepted itinerary coordinates and routes are unchanged.

- [Yosemite visitor information](https://www.nps.gov/yose/planyourvisit/basicinfo.htm)
- [Sequoia and Kings Canyon visitor centers](https://www.nps.gov/seki/planyourvisit/visitorcenters.htm)
- [Grant Grove](https://www.nps.gov/seki/grant-grove.htm)
- [OpenStreetMap attribution and license](https://www.openstreetmap.org/copyright)

Source records, retrieval times and hashes are in `configs/interest_regions/itinerary_places.json` and `exploration_manifest.json`. `scripts/prepare_interest_region_catalog.py` rebuilds the merged, deduplicated catalog from these checked-in inputs. Runtime build identity includes the interest configuration files.

## Online lookup and durable place cache

The interactive interest endpoint now queries OpenStreetMap's Overpass API around the displayed search center and radius. Successful results are stored under `<state-root>/nearby_places/`, independently of the browser and the derived probability surface. The cache key includes the geographic query and its categories, so another day or radius cannot inherit the wrong area's results. Model preference changes reuse the same source data.

Fresh saved responses are reused for seven days. A cache miss or an expired response attempts one online lookup; a timeout or outage falls back to the last good response, and then to the bundled catalog if no online response has ever been saved for that search. Older data is labelled. Valid empty online results are cached and distinguished from failed requests. Partial responses, malformed coordinates and oversized results do not replace good cached data.

The map shows Online places, Saved online places, Older saved online places, or Saved place catalog, with the original fetch time where available. Refresh online places in the place panel requests an update; Refresh estimates recalculates interest using the normal cache policy. Refreshing places does not stage a stop or establish road access, opening status or itinerary eligibility.

Requests are serialized across local processes, use a socket timeout and response-size limits, and wait at least ten seconds between public API requests. Failures pause requests for five minutes; provider Retry-After values are respected up to one hour. A broad query exceeding the result limit retains saved data and allows a smaller search after the normal request interval. Repeated clicks and restarts do not bypass these limits. The source response is saved atomically before it is reported as persisted.

The public endpoint is used for this bounded local research prototype. Its [usage policy](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html) calls for restrained shared-resource use and a separate instance for a public application's backend. Attribution and source-object links remain visible in the place details.

## Local service and hosted deployments

The existing local launcher is `results/repairs/copilot_user_recovery_20261021/run_app.py`. It resumes that workspace's existing `user_state` directory, starts its recorded stopped map container, and can recreate the old auto-removed container using the same pinned image, loopback port, read-only mounts and no-download policy. The map is stopped when the app exits and now remains available for the next launch. Docker Desktop must be running.

The generic launcher also supports `PRODUCT_STATE_ROOT` (or the existing explicit `--state-root`) for choosing a durable server state directory. Explicit arguments take precedence. Restarting against a different empty directory creates different state.

The source, catalog, browser preferences and saved server state provide local persistence. The local server must still be launched before its localhost address can be opened. A separate hosted launcher now prepares Railway/FastAPI, private Supabase PostgreSQL state and owner sign-in, ORS routing, and a gated GitHub Pages frontend. See the [deployment guide](../deployment/railway_supabase_ors.md). The hosted app supports username accounts and a guest trial. Interest exploration uses the labelled saved catalog. Public Overpass lookups are disabled on the host.

## Verification

### Hosted browser verification on 13 December 2026

The [public app](https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/)
served by GitHub Pages connected to Railway and private PostgreSQL. A new username account
was created through the public form. The database confirmed a different UUID from the owner.
An initial cross-workspace usage write restarted the service. After moving that write into
its own transaction, build `8629566863e400f2` completed the following test.

The question “Recommend a nearby place for me on Day 6 within 5 km.” stayed fixed.
Day 6 always had the same 125 places around Stearns Wharf. The four ratings were all
on Day 1, in order, with no explicit topic preferences at this stage.

| Latest feedback | Leadbetter Beach | East Beach | One Thousand Steps Beach | First recommendation |
| --- | ---: | ---: | ---: | --- |
| None | 54 | 68 | 116 | Santa Barbara Museum of Natural History Sea Center |
| Disliked Bay Area Discovery Museum | 37 | 48 | 79 | Eat This Shoot That! |
| Liked Marshall's Beach | 1 | 2 | 3 | Leadbetter Beach |
| Disliked Walt Disney Family Museum and liked Baker Beach | 1 | 2 | 3 | Leadbetter Beach |
| Signed out, signed into Edge, opened a new chat | 1 | 2 | 3 | Leadbetter Beach |

All 125 names, their display order and their rounded interest values matched across browsers
after the fourth rating. The three beaches showed 48%, 67% and 73% at zero, two and four
ratings. These are estimated interest scores. This single controlled example measures
transfer to unseen places. It cannot establish a population-wide satisfaction improvement.

The open-ended comparison favored Golden Gate Bridge over Stanford University Main Quad
based on the inferred coastal and nature preferences. Copilot recorded OpenAI model
`gpt-5.6-terra`. The shared usage ledger gained six provider entries during the
ratings-only retest. After sign-out, guest mode had no ratings and reported no saved
preferences in response to a direct question. Free-form model answers and the contextual
bandit's catalog ordering are distinct. No base model weights were changed.

Two earlier requests during the restart fault may incur OpenAI charges outside the
app ledger. The configured shared limit stayed at $50 per rolling seven days.

**Map and language checks.** At 1280 × 720 the Itinerary editor accepted a 60-minute
visit-time draft and its undo. The first hosted map check identified a client rule
that recognized only local OSRM. After fixing it, the same location passed both ORS
route legs. At 25 m from the pin the tester added Noe Valley lunch as a 30-minute meal
on Day 1. The draft survived reload. Full preview ran and kept the accepted trip
unchanged because Bixby Creek Bridge Viewpoint on Day 5 still failed the saved weather
check. A 172 m move required acknowledgement and could be undone. At 375 × 667 a
36 m move could be reviewed and cancelled without changing the one-item draft.

A second location exposed two independent rounding checks. At the pin
(-122.46388, 37.76140), ORS placed the road at longitude -122.463998 and both
directions at -122.463999. Exact comparison first rejected confirmation, then
the browser ignored the persisted relocation and rendered the old pin. Both now
allow one unit of ORS six-decimal rounding per axis. The stored shape is preserved.
A larger mismatch still fails and OSRM endpoints still require equality.

Build `f44bd993cea8fd66` reopened the affected draft after a fresh sign-in. The pin
and dashed route appeared at the new location, with the original name, day, role and
30-minute duration. Previewing this moved stop still surfaced the Day 5 weather
conflict. Undo returned the pin and route to the original location. Selecting a
point in the ocean showed “No road close enough” with no Add action. After removing
the lunch draft and reloading, the original trip showed 7 days, 8 stops, 32 h 32 min.
A read-only database check found zero draft changes and no proposal.

The tester stated a preference for hiking and shorter drives in Traditional Chinese,
including “我不喜歡長途開車”. The earlier wording had inverted the latter preference.
After correction, the stored signals were `hiking=1` and `short_drives=1`. In a new
chat without hints about those preferences, the model recommended Yosemite National
Park over Sequoia National Park, referring to hiking and their respective full-day
driving totals of 4 h 10 min and 10 h 4 min. A separate new chat recalled both
preferences and all four ratings. Repeating the English question in another new chat
and pressing **Find on map** selected Leadbetter Beach on Day 6 and showed the same
three leading beaches at 73% among 125 places.

Two further issues surfaced in fresh Chinese chats. One answer put a catalog
identifier before the name. A second identified the driving totals correctly but
described saved weather checks as missing. The prompt now keeps identifiers in
map highlights. Each shortlisted place carries its own recorded weather-checked
and weather-feasible fields. These data come from the saved itinerary scenario.
The 49 focused answer tests passed with the new assertions. The isolated frontend
suite passed 541 tests. Map checks ran in overlapping groups of 84 and 85 tests.
An earlier broader run in the changing workspace showed errors and failures and was
stopped. The passing results above apply to the focused suites on isolated releases.

**Final production replay.** [Pages commit c6a708a](https://github.com/Ztang-Yit-Xiaang/context-aware-travel-itinerary-optimization/commit/c6a708a00a3a3da26f43326817bcb12f1bb309a6)
and [Railway](https://itinerary-api-production-19d3.up.railway.app/healthz) served
build `02906cc94e204313`. All 22 public files matched the exported build byte for byte.
These are separate fresh chats after signing into the same ordinary account again.

- A question in Chinese asking which stop best fit the traveler, without mentioning
  any tastes, favored Golden Gate Bridge. The answer cited positive coastal ratings,
  48 minutes of driving on Day 1, and 4 h 10 min for Yosemite on Day 3. An open-ended
  choice varies across responses even with a fixed profile.
- Comparing Yosemite with Sequoia favored hiking at Yosemite. The answer correctly
  compared the two full-day drive times and stated that both passed saved checks.
  It distinguished the saved scenario from current weather. **Show on map** selected
  Day 3 and highlighted Yosemite National Park.
- The identical English nearby query again selected Leadbetter Beach. **Find on map**
  opened Day 6. Reading the 125 ranked rows gave the original three beaches in
  positions 1, 2, 3 at 73% each. No route or weather approval is implied by interest.
- The tester returned to Day 1, closed Explore, signed out, and refreshed to the
  sign-in page. No edits were accepted. The ordinary test account remains registered.

### Earlier local browser check with two private accounts

The local app used isolated Supabase Auth (GoTrue) and PostgreSQL, the saved California catalog and the existing road router. Account A had the OpenAI adapter. Account B used the regular signed-in guest's deterministic adapter. This exercise made no production changes.

**Learning from ratings alone** — Build `a7e10b17fad8bfca`. Start from an empty profile. Use a 5 km radius with balanced category settings. Ask for museums and beaches near Day 1. Dislike Bay Area Discovery Museum, like Marshall's Beach, dislike Walt Disney Family Museum, then like Baker Beach (Clothing-Optional Area). These were specific searches, with no lasting taste statements. After each checkpoint, inspect all places within 5 km of Stearns Wharf on Day 6. The 31 Day 1 names had no overlap with the 125 Day 6 names. The Day 6 inventory was the same at every checkpoint.

| Cumulative feedback | Ranks of Leadbetter Beach, East Beach, One Thousand Steps Beach | Displayed interest per beach | Beaches in top 5 | Sea Center rank |
| --- | --- | ---: | ---: | ---: |
| None | 54, 68, 116 | 48% | 0 | 1 |
| One museum dislike | 37, 48, 79 | 48% | 0 | 89 |
| Add one beach like | 1, 2, 3 | 67% | 3 | 89 |
| Two of each | 1, 2, 3 | 73% | 3 | 89 |

The neutral question “Recommend a nearby place for me on Day 6 within 5 km.” switched from Santa Barbara Museum of Natural History Sea Center to Leadbetter Beach. These are observed ranks and uncalibrated model estimates in a single scenario. They cannot establish satisfaction or an improvement at every turn. The separately tested explicit tastes came after the four ratings.

**Sign-out and restart** — After saving a liking for trails and shorter drives, sign out of A, sign in to B, return to A after a service restart and choose **+ New chat**. The blank chat retained A’s two statements and four ratings. The same neutral question yielded Leadbetter Beach for A and the Sea Center for B. On B, “Actually, I like coastal views and dislike museums.” switched the next chat to the beach. “其实我喜欢博物馆但不喜欢海边。” switched it back. In an open-ended comparison in A, the assistant picked Golden Gate Bridge. Restricting the selection to Day 5 produced no eligible option because of the Bixby weather conflict.

**Map** — On the desktop viewport, a Day 1 point near Noe Valley was 7 m from the checked road. Set a 30-minute meal, switch to a drive-through and back, and confirm. The fields survived. Click-to-move, drag preview, cancellation and removal were exercised. The draft count went from zero to one to two, then back to one and zero. An earlier pass also checked a narrow phone viewport, a pin over water, the 45-to-60-minute Golden Gate Bridge edit and full-trip preview with an existing Day 5 conflict. The original itinerary was preserved.

**Final browser checks** — On build `c4d7de1c500ad0ac`, a fresh chat after signing in again to A recommended Golden Gate Bridge for the itinerary. **Find on map** opened Day 6 with Leadbetter Beach selected and all three beach estimates at 73%. Switching days rapidly ended with the matching Day 1 Golden Gate Bridge list. The account test services were then shut down. The following changes concerned map controls on small screens and undo timing.

On local build `0b2613a6b6b9cfc2` the 375 × 667 editor’s submit button ended at y=589 and the navigation began at y=599. After moving a 30-minute stop the undo control ended at y=498 and the fixed draft bar began at y=517. During undo, the disabled “Updating draft…” label prevented another confirmation. Removing the point then succeeded. Reload showed the original seven days, eight stops, 32 h 32 min driving and zero active drafts. At 430 × 844 the previous mobile layout check measured y=766 and y=776 for the submit button and navigation.

The focused checks covered 538 standalone JavaScript tests, 30 fixture-based checks and 104 selected Python tests. Separate checks covered account isolation and a new session after a repository restart. Historical E2E-1 capture scripts for the manual road-check flow were not rerun. Their interaction and evidence contracts predate automatic point checks.

### Local browser checks on 2026-12-12

Ran the application in a separate local state directory with the OpenAI adapter, MapLibre and the local road router. The final browser pass used build `c9ec277b06106f98`. The tests used the saved California catalog. Candidate sets and numbers can change with different data. No production workspace or deployment was changed.

1. On Day 5, ask “我喜欢海边、自然步道，不喜欢博物馆，能记住我的偏好吗？” and then “根据我的偏好，推荐一个附近景点。” Dislike Rocky Creek Bridge, request another pick and like Hurricane View Point. The map showed the following estimates, which survived reloading. Resetting travel preferences restored the initial estimates.

   | Nearby place | Initial | Stated tastes | Two ratings | Reset |
   | --- | ---: | ---: | ---: | ---: |
   | Hurricane View Point | 48% | 70% | 84% | 48% |
   | Sea Otter Refuge View Point | 48% | 70% | 70% | 48% |
   | Rocky Creek Bridge | 48% | 70% | 51% | 48% |

2. Ask for a museum on Day 1 within 3 km. Find on map selected Bay Area Discovery Museum, at a straight-line distance of 1.8 km. Reload retained the radius and did not turn the lookup into a positive culture preference.
3. On Day 5 the 50% boundary filter returned one of the three places. Searching all places for “Hurricane” returned one. Land support excluded two candidates from the density on this coastline. All three remained inspectable. Inclusion in the shaded region is independent of a road check.
4. Select Rocky Creek Bridge and check road access. Change the name, role and duration, then refresh estimates. All three fields survived the refresh of the same checked point. A separate 15-minute draft preview on the preceding build showed the existing Bixby weather conflict in the draft bar. Undo removed the draft.
5. Ask “请把第五天的 Bixby Creek Bridge Viewpoint 换成 Point Lobos State Natural Reserve，先预览。” The evaluated preview identified that exact swap. The acceptance button enabled after map verification. The same request with 第四天 asked for clarification. Undo restored the original itinerary. The final state had no draft, no learned preferences and no accepted changes. The original trip still has its saved weather conflict.

These checks establish observable behavior on the demo trip. They do not establish a population-level improvement in recommendation quality, hosted availability or live weather accuracy.

### Earlier verification

The 2026-10-29 repair record is `results/repairs/interest_durable_20261029/`. It contains source diffs, state backups, source provenance, per-stop API coverage, automated test results, restart receipts and actual Day 2/Day 3 screenshots. Saved accepted plans, existing drafts and conversations are preserved; selecting days changes only the expected session selection metadata.

The density and 90% model intervals remain uncalibrated interest estimates. The 50/80/95% boundaries describe integrated model interest mass. Darkest must-go markers express confirmed constraints, not a model probability of 100%.
