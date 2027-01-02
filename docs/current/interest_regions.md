# Persistent interest regions

The map opens the interest layer automatically and refreshes it after a day or stop selection. Explicitly hiding the layer is remembered. Radius, stated preference, model mass, and park search-area choice are saved per trip in the browser. Derived estimates are requested again against the current displayed plan; old geometry is not treated as current evidence.

The same browser profile and app address resume the saved workspace across tab/browser closure. The browser stores the workspace's existing session credential and scopes unfinished-action journals and unsent text to that session. Pending edits retain the existing confirmation/revision checks. Reopening does not automatically accept a plan or replay an unknown action.

When a pace calls for rest, the planner can leave a day free between two nights at the same hotel. A free day has no stops and no road legs. The map centers on the overnight location, and Trip checks shows the stay. A short outing can also qualify as rest if it meets the driving limit and contains no required, locked or booked stop. A change of hotel still requires a checked drive.

Workspace authentication now expires after 90 days without activity. Saved session snapshots are retained for 365 days without activity; this is separate from the existing 30-day conversation retention. Clearing site data, using a private browser profile, changing the app's address, or deleting the server state directory prevents automatic resume.

## Learning from a conversation

### Search for a place in Edit

Type a California location, choose the intended result and check its road connection.
Choose a day or replace a visit, inspect the proposed route, then confirm to save.
The editor also accepts a map click, including when a name is missing or ambiguous.
A suggested map label can be a city center or an approximate point within a large area.
Check the entrance, opening times, parking and weather before going. The route check
only evaluates the road legs and constraints shown for this itinerary.

Search runs on the trip server on submission. Queries stay out of request URLs,
shared caches and saved preferences. The ordinary conversation retention policy
still applies to chat. The editor and Copilot use the same lookup. Neither assigns
a rating for a lookup, stages an edit on search or treats a search hit as a road.

#### Sources and refresh

* [California map labels](../../configs/product_poi_catalogs/california_statewide/map-labels.tsv.gz)
  © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
  The downloadable derived label database is licensed under
  [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
  [Geofabrik California](https://download.geofabrik.de/north-america/us/california.html)
  provides the source extract. Its timestamp, digest, record count and uncompressed
  index digest are in [map-labels.json](../../configs/product_poi_catalogs/california_statewide/map-labels.json).
  For communities missing a nearby named settlement in OpenStreetMap, the index
  includes representative locations from the [U.S. Census Bureau's 2026 California Places Gazetteer](https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_gaz_place_06.txt).
  The build adds a census-designated place only if no same-name settlement appears
  within about 20 km. This keeps distant namesakes available. The distance filter
  only avoids duplicate search results. A community pin is approximate and needs
  the same entrance review and road checks as any other pin.

  To rebuild, download the linked California text file unchanged. The build checks
  its digest. Run `python scripts/build_map_labels.py docker/osrm/data/california.osm.pbf --places 2026_gaz_place_06.txt`
  with the project installed and `osmium==4.4.0` in a separate build environment.
  The hosted app only reads the compressed file. It can also match Chinese names,
  including script variants, and Spanish names where the extract supplies them.
  The six tab-separated columns hold
  search text, display name, type, nearby town, longitude and latitude. Divide both
  coordinate columns by 100,000. The nearest town is for disambiguation only.
* [ParkEntryPoints](https://services2.arcgis.com/AhxrK3F6WM8ECvDi/arcgis/rest/services/ParkEntryPoints/FeatureServer/2)
  © California State Parks, Enterprise GIS. The separate [park entry snapshot](../../configs/product_poi_catalogs/california_statewide/park-entries.geojson)
  is the unmodified [GeoJSON response](https://services2.arcgis.com/AhxrK3F6WM8ECvDi/arcgis/rest/services/ParkEntryPoints/FeatureServer/2/query?where=1%3D1&outFields=PARK_NAME%2CCounty%2CCity%2CGISID%2CPARK_WEB_PG&returnGeometry=true&outSR=4326&orderByFields=GISID&f=geojson) for this free personal project.
  See the [CSP terms and disclaimers](https://www.parks.ca.gov/?page_id=29682).
  CSP requires prior approval for commercial use. Retain attribution and the original data.
  To refresh, verify the response and new SHA-256 before updating the reader.
  For supported park types, the UI expands the type abbreviation and prefers a mapped
  entry to the matching OSM area center. A mapped entry doesn't guarantee public access.

### From a nearby pick to a route

On a saved trip, open a day, choose **Explore nearby places** and try **Ask Copilot**. **Find on map** locates a suggestion. **Try in my trip** opens its visit editor. A direct follow-up such as “Add it for 90 minutes, keep night 2” or “把它加到行程里，停留90分钟，第二晚的酒店不要改” carries the visit length and overnight into **Review visit on map**. This particular shortcut recognizes a limited set of phrases and uses the immediately preceding recommendation from the same conversation.

The app reloads the selected day’s interest region and checks the current plan, focus, search area, radius, place ID and name. The place coordinates come from that inventory. The routing service checks the road independently. The recommendation and the road check leave the trip and preference ratings unchanged.

**Day N** keeps the edit local. **Find a day** opens whole-trip planning when the road match is close enough and the draft allows it. **Keep specific hotels** fixes the end of a selected day and the start of the next day to the hotel in your saved trip. Changing a visit, driving limit, hotel selection or a resized trip’s length requires a fresh preview. A shorter trip cannot end on or before a night you have kept. New map replans pick up saved hotel selections and the driving limit from the accepted planning profile. Booking availability and the entrance, opening hours and weather of a new pin remain unverified.

The preview shows the change in total driving, the day with the most driving, omitted stops and overnight changes. A return to the airport is excluded from the count of nights. The previous saved trip remains active until confirmation.

For example, include “Day 2: Rest at the same hotel. No driving or sightseeing.” between two travel days to request a completely free day. The hotel must be available for both nights. Moving a visit onto a reserved day requires changing that request.

When revising a saved trip, the planner weighs a changed night like 45 extra minutes of driving, a rescheduled visit like 20 and a reversed pair of same-day visits like 5. Inserting a stop between two visits leaves their order intact. These are design weights for comparing routes. They add no driving time to the map, schedule or daily limits. Locks and closures still take priority. A new trip starts without these costs. Explicit fixed swaps keep their promised days and hotels, and the three-day Yosemite extension uses its separate schedule.

Open Map, choose a day and turn on Explore. In Copilot, try “I like coastal views and dislike museums.” Then ask “Recommend a nearby place for me.” Find on map opens the selected place. Like and Dislike rate that pick. Another pick keeps its day and radius. The map's Ask Copilot button sends the current radius and day. Chat suggestions refer to the accepted trip. A preview remains read-only until accepted.

The OpenAI adapter extracts a topic, sentiment and source quote from the current utterance. The app checks that the quote is present. A single lookup such as “Recommend a nearby museum” can filter the current results without becoming a preference. The offline adapter recognizes a smaller set of literal statements. The supported topics are nature, culture (including museums), coast, walking trails and shorter drives. A shorter-drive preference only helps when the candidate has a measured detour. Titles and categories can be incomplete.

An account can also learn from personal travel stories without tapping either rating button. A model reading needs a reaction grounded in the user's own words. Each accepted story contributes at most one step per topic. These scores saturate at ±5, can cancel each other and count less than a stated preference. A direct correction clears the conversation score for that topic and takes precedence. Reset travel preferences clears both kinds of feedback. A new chat keeps the account preferences but starts without a pending recommendation to rate.

The recommender uses a contextual bandit, implemented in `travel_preferences.py`. Its actions are individual nearby catalog places. The feature vector contains category indicators, measured driving convenience and an identity feature. An explicit rating of the previous offer contributes a reward of +1 or −1. Reading, zooming and asking a question leave the rating history unchanged. One completed offer receives at most one rating. Replaying the same client message does not repeat the update.

The active profile’s ridge fit uses `A = I + Σxxᵀ` and `b = Σrx`. Stated tastes set an initial log-odds offset and the fitted reward term adjusts the existing interest draws. The map and list use the adjusted draws. A LinUCB exploration bonus only affects ranking. It uses the square root of remaining feature variance divided by prior variance, so a place does not earn a larger exploration bonus simply by having more tags. A beach tag or physical beach name carries more weight than a coastal viewpoint. A shop name containing “Beach” alone supplies no coast signal. The latest explicit dislike removes the place from suggested picks while keeping it inspectable at the end of the list. The displayed intervals describe variation in the base model draws conditional on the adjustments. They do not measure uncertainty in the learned personal weights. Numerical scores are uncalibrated.

A correction replaces the stated value for that topic. The category selector overrides the nature/culture part of the stated prior. When enough evidence is available, the panel distinguishes stated preferences from patterns estimated from at least two distinct rated places. Asking which existing stop fits your tastes limits the choices to stops that passed the saved weather check. A day's driving time can break a tie when you prefer short drives. It conveys no preference for a short visit.

### Starting a trip with personal interests

In **Plan my own trip**, combine an itinerary with a sentence like “I love science museums.” Copilot reads both in one request. Put your own preferences outside the day-by-day entries. Copied schedule rows are excluded from preference evidence, including numbered and bulleted days. An unrecognized requirement still needs clarification before the proposal or its preferences can be saved.

For a signed-in traveler, a verified taste can inform later suggestions, even in another chat. “I love science museums” can move a science museum higher in a list of checked options. It does not require a museum visit or imply that the traveler enjoys every cultural stop. Specifying a required visit still constrains the trip. The offline parser recognizes only a limited set of themes.

### Learning from route choices

**Whole-trip comparisons.** After previewing or saving a personal California trip, open **Copilot → Compare routes** or ask “Compare routes with Point Lobos.” The comparison starts from the displayed itinerary. Each card identifies its added stops, total driving, changed nights and full daily itinerary. The final save dialog always compares with the previously saved trip. “Just this once, compare routes with more stops” uses the default order and skips learning for that comparison.

The planner checks up to six candidate variations, with one or two added 60-minute visits within the eight-stop limit. The search covers supported nearby stops and can end early. Only eligible, distinct plans appear. A single feasible result earns no credit. A request to keep hotels binds the overnight stops. Existing dates, visit days, visit lengths, driving limits and time budgets carry through to the independent check. A preview rechecks the actual roads. Forecast gaps remain visible in **Trip checks**.

In `route_learning.py`, a regularized pairwise logistic model compares the selected route with other feasible routes from the same offer. Its inputs are differences in unchanged nights, driving minutes saved, extra visits and visits matching existing interests. Only tradeoffs with both gains and losses count. The starting weights value an overnight change at 45 minutes and charge 15 minutes per added visit, in line with the planning objective. A match adds one unit of preference. These ranking units never change road minutes or the evaluator's decision.

Each offer contributes at most one observation. An individual preview has weight 0.15, an unambiguous choice in chat 0.4, and a save 1. Switching between previews withdraws the tentative signal until the traveler chooses. Discard and Undo remove the corresponding contribution. Each account keeps at most 64 route observations with a 20-choice half-life. The account's route history contains the differences, choice state and identifiers needed for reversal. The full cards stay with the conversation. This is an online preference model for route ordering. It does not update OpenAI weights or override a hard constraint.

When two saved choices point in opposite directions, they can reveal a range. A traveler might keep a hotel for 25 extra minutes but change it to save 35. The model checks the last 20 active saves for comparisons differing by one changed night with the same added places, visit days, durations and interest counts. It stores only a yes/no visit comparison alongside the differences. If the fitted overnight price falls outside a consistent two-sided range, use its midpoint within the existing coefficient limits. One-sided or conflicting evidence, previews and older records without that comparison still inform the regularized fit. Undo removes the decision from both calculations.

**After the first save.** On a similar offer in the same setting, the app can put an option like the one you saved first. One save is an early signal. A switch leaves the explanation uncertain. “Just this once” stays out of future suggestions, and a rainy-day choice alone cannot become an everyday preference.

The short-term estimate matches up to three recent, distinct saves by their tradeoffs, independent of card order and place names. It starts with one vote distributed by the default scores. Each save adds a vote, with half a vote for the latest option when two options split the evidence. Its share falls as more comparisons arrive and tapers quadratically to zero at a 15-minute change in relative driving time. A switch at different prices, an established overnight range, or an ambiguous match leaves ordering to the regularized model. These weights guide ranking only. They have no interpretation as confidence percentages.

**Day comparisons.**

When Copilot offers two or three checked routes, use **Compare options** to see driving, visit time, the day total, precipitation and overnight stops side by side. A total time limit also shows how much time is left. Open **All days & overnight stops** to see the rest of the trip. Reading or closing this view sends no chat message and carries no preference weight.

You can still ask “How much longer is the third one?” or say “Let’s go with the third one” to highlight it. The comparison keeps the same numbering as the chat. **Preview** checks the route again and opens it on the map. You can switch between these options while reviewing the same trip. **Review & save** requires a separate confirmation.

Each comparison contributes at most one observation. A successful preview is weak evidence. Opening every option is neutral. A deliberate tap on the proposed stop, a choice in chat or saving the trip can replace that evidence. Automatically centering the map, switching days, repeated requests, unrelated edits and single-option suggestions earn no credit. Discarding a preview withdraws its signal. Undo follows the saved decision history, so other choices survive.

The app fits a small contextual bandit in **choice_learning.py** inside each private workspace. For each observed choice it compares the chosen features with the other options shown. Weighted ridge regression estimates relative preferences for themes, the type of request and individual venues. Choosing “the shortest drive” gives weight to driving time alone when the displayed travel times have a unique minimum. The category of the stop gets no credit for this choice. The next comparison uses that weight only on measured travel times. A small uncertainty term affects ordering only. A lower relative score never bans an option. The weather, overnight, time and road checks stay independent.

The initial weights for preview, map tap, chat choice and save are 0.10, 0.28, 0.50 and 1.00. Each is shared across the pairs in that comparison. Older evidence loses half its weight after 20 newer active comparisons. These are design choices for an uncalibrated ranking model. The traveler may have picked a venue for a reason the model cannot see.

Stored comparisons contain broad categories, place fingerprints, the type of comparison, interaction state and opaque identifiers for matching previews and undo. OpenAI reads conversation context and can see a summary of likely themes and counts. The app fits its own ranking weights without fine-tuning the OpenAI model.

### What can a choice tell us?

Each pair of checked routes can support a different conclusion. If either card trims or moves a visit, comes within 15 minutes of the stated total or driving limit, or the pick saves at least 15 minutes of driving or total time, the pair contributes no theme or venue weight. The same applies when forecast coverage or alert status differs. The 15-minute margin is an inference rule. It never changes a trip limit. A discarded pair's weight stays unused.

In a rain or sun scenario, picking the only indoor stop can teach a preference for shelter in that weather. It says nothing about the exhibits. A comparison with another indoor stop can also support an interest in art or science. Only the shared topic transfers to a new venue as a subject preference. Missing shelter information leaves a weather comparison inconclusive. The map uses general evidence, and scenario preferences apply only in the matching weather.

New records add relative day totals, a time-pressure flag and a coarse forecast status for each card. Older records retain only their original evidence. The model cannot recover missing historical constraints. A saved choice supersedes earlier interactions with that comparison. Undo removes its influence.

When no specific search or stated interest takes precedence, the comparison checks nearby places first. Once two options within 10 km of the old stop pass, it need not cross a city to fill a third slot. If local checks fail, farther places remain candidates. This distance only orders the search. Road checks still use the router.

Ask “Why these options?” or “你为什么推荐这几个地方？” while the cards are still current. Copilot recognizes the question and the app reads the original comparison, including any shorter visits, remaining time and differences in driving. A later pick cannot retroactively explain the order. The question itself gives no preference credit.

A nearby street can still have driving restrictions. For the California Academy of Sciences, the trip and map pin use the [south vehicle entrance](https://www.openstreetmap.org/node/345507520) to [Music Concourse Garage](https://www.sfmta.com/garages-lots/music-concourse-garage), following the [Academy's driving directions](https://www.calacademy.org/getting-here). Both road legs still need independent checks. Allow extra time for parking and the walk. An already accepted itinerary retains the exact venue address and road evidence saved with it.

### How well did previous choices predict the next one?

Open **Travel preferences** after choosing between routes several times. Once at least four earlier comparisons have a unique favorite and a confirmed pick, the drawer shows how often the weather-aware preference score matched the pick. It leaves out tied favorites, first picks, preview-only activity, explicit shortest-drive replies and undone saves. This measures behavior on the cards shown. A match does not establish that the traveler enjoyed the stop.

For comparisons driven by choices alone, the server estimates each card's chances **before** showing the checked routes. It stores the estimates privately, with the differences in driving minutes from the fastest card. It skips one-off requests, single destinations and profiles with ratings or stated tastes. The estimates stay out of the browser and OpenAI prompt. The models run locally on the server and never add a model API call, change the menu or override a route check.

For a reproducible comparison, run `python -m scripts.compare_choice_models` with one anonymous JSON array of chronological `TripChoice` records per account on standard input. The default scores frozen estimates only. `--holdout 3` refits on each earlier prefix and keeps it fixed through the last three choices. `--replay` reconstructs predictions from retained history and must be reported separately. Full histories are bounded to 64 comparisons. Do not share account files, transcripts or a database dump.

The report compares uniform guessing, the first displayed card, pooled and weather-specific ridge models, pairwise logistic regression, its approximate Bayesian predictive distribution, a Thompson sampling policy, a choice model with card position and a mixture weighted by earlier outcomes. An additional variant uses driving minutes and previous selections when all scored menus have timing data. Ties split credit equally. The Thompson policy's probability of drawing the chosen card is reported separately from the accuracy of its most likely action.

The `context` column preserves the earlier weather-specific baseline. The `transfer` column measures the current preference model with the controls above when every scored comparison has that prediction. The displayed order also accounts for trip costs, explicit requests and availability. Compare the models on identical menus and report how often each abstains through a tie. A handful of scripted choices can check behavior without establishing accuracy for travelers in general.

### When the same traveler makes different choices

Try asking for three alternatives to the same stop under “Assume rain on Day 3” and then “Assume sunshine on Day 3”. A choice can guide later comparisons in the same conditions. **Travel preferences** shows the counts separately. An indoor-only comparison can reveal a preference for art over science. It gives no evidence that the traveler preferred being indoors.

“Just for this trip” on the request or selection keeps the comparison out of future rankings, including later previews and saves. The conversation and the trip can still be saved. New chat clears the conversation context. Account preferences survive sign-out.

The decision is which checked options to show first. The immediate feedback is which alternative the traveler explored or chose. A separate pairwise fit for each weather context adds to the general fit only when the conditions match. Each fit ages on its own comparisons within the shared 64-record history. This is a contextual bandit approach to ranking. It estimates relative preference, with no learned long-term value function, randomized experiment or claim about satisfaction after travel.

### Personalizing a new trip

For a dated plan the planner looks up the forecast for each candidate and day within the forecast window. Only ordinary precipitation or confidently clear conditions activate weather-specific weights. Missing data and hazardous mixed conditions leave general preferences in place. A traveler can supply an explicit weather scenario for planning. It stays separate from measured forecasts and cannot override a safety check.

**Plan my own trip** also uses this account's previous choices when you leave days open. You can turn off **Use my past choices** for one plan or ask Copilot to ignore past preferences. That leaves your account history intact. A fully specified itinerary, a required visit, an exclusion, or a theme requested for this trip takes precedence.

OpenAI extracts the new request. The app scores the usual suggestions and up to three additional matching indoor stops using the same preference estimates as the map, without a bonus for exploration. It snapshots those soft weights with the proposal. A repeat preview uses the same weights. A suggested stop becomes fixed when a later weather change checks the saved itinerary.

The route objective charges each optional stop the difference between its weight and the best available weight (including neutral). Each weight is bounded to ±55 minute equivalents. Shorter-drive preferences reduce the benefit of a detour. These are tuning choices for ranking. The reported drive and all time limits use actual routed minutes. Known closed days exclude indoor suggestions, but the traveler still needs to confirm admission and opening hours.

### What survives a new chat

Open **Copilot → Travel preferences** to see the current scope and ratings. **+ New chat** starts an empty conversation and keeps the trip and profile. A rating must refer to the previous suggestion in that chat. No pending offer crosses over. Deleting or expiring a chat does not erase the account profile.

* Private sign-in uses the verified account’s PostgreSQL workspace. The profile holds current topic values, the latest 100 ratings (place ID, name, features and reward), up to 64 route comparisons and reconciliation metadata. It has no transcript or coordinates. Chat messages still have their own 30-day inactivity limit.
* Public trial and local demo profiles belong to one session. Their files are eligible for cleanup 30 days after the last profile write. Starting a different session does not inherit those tastes.
* **Clear saved preferences** or “重置我的旅行偏好” clears tastes, ratings and route comparisons. The original messages remain until separately deleted or expired. A reset timestamp prevents older messages from restoring the profile. Relevant preferences may be included with OpenAI requests. The app updates the individual recommendation policy. It never trains shared OpenAI weights.

### Editing a stop

In **Itinerary** or **Map**, choose the day and enter **Edit**. Clicking empty map space starts a read-only road check. The side panel shows the insertion point, stop type, duration and confirmation. A drive-through waypoint has no visit duration. Only **Add to draft** stages the point. Use **Move on map** and click a new location, or drag the selected pin. **Move in draft** adds a separate operation. **Undo move** restores the last location. Once the addition is the most recent operation, **Remove this draft waypoint** removes it. Select an existing accepted stop for **Edit visit time** or **Move or reorder**.

A selected catalog place can go directly to Check road access. The name carries over, the app checks the road and insertion, and you still choose a visit duration and confirm the draft. Preview checks the entire itinerary. A weather conflict elsewhere can prevent acceptance even after the local road check succeeds. Undo latest draft leaves the accepted trip intact.

Choose Add or replace a visit or ask Copilot about Hearst Castle, the elephant seal viewpoint, downtown Santa Barbara or the Channel Islands ferry. Check the day, existing stop to replace or insertion leg, road access and visit length before adding to the draft. The seal viewpoint is for elephant seals. Sightings are uncertain. A castle visit starts at the visitor center. Check tour and shuttle times separately. A ferry day uses a planning allowance. The sea crossing is schematic and the road check ends at the harbor.

If the saved Day 5 weather conflict blocks a preview, the inline replacement can join a draft containing map visits. Preview recomputes connecting roads, overnight assignments, durations and coverage. Check the new plan in Evidence before confirming. A stop without a weather record is shown as unchecked and reduces coverage. A separate full replan still needs an empty draft. Declining an incompatible operation leaves existing work editable.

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

### Conversation and edit continuity, December 13, 2026

On the hosted build `c1d033a5dfa70385` a newly registered username account had
three chats with 15 completed turns using `gpt-5.6-terra`. The account had no place
ratings. To repeat the comparison, ask “Recommend a nearby place for me on Day 6
within 5 km.” in a blank chat before and after describing a trip experience.

| Check | Result in the browser |
| --- | --- |
| Before sharing preferences | Santa Barbara Museum of Natural History Sea Center |
| A story about lingering by the waves and wanting to leave museums, plus dinner and walking constraints | The reply addressed dinner, walking and sunset. A second question in the same chat prioritized food. |
| Identical question in an empty chat | Leadbetter Beach. The profile showed possible interest in the coast and less interest in museums. |
| Added independent bookstores, small cafés and an aversion to large malls, signed out, signed in, started another chat | Without giving those examples again, the reply suggested a bookstore and café and accounted for the long drive. |
| Discussed the weather conflict and asked for the first replacement without naming it | The map preview showed Pfeiffer Big Sur State Park on Day 5. Acceptance persisted the repair. |
| Referred to the pier as “there” and requested another half hour | The chat distinguished the accepted 45 minutes from the pending 75. After acceptance it reported the 30-minute increase. |
| Asked for The Funk Zone for 90 minutes | The editor offered manual entrance selection for Day 6. The test point failed road access and was discarded. |

The browser test found a one-minute discrepancy when the model summed rounded
daily drives. Build `22016f470643ecdf` supplies totals from the unrounded route
legs, the exposure means from the evaluated plan and the lodging change count.
The same preview in the real provider test went from 1,952 to 1,993 minutes,
0.2825 to 0.1975 exposure and zero hotel changes. A missing visit duration or
weather check stays unknown.

The conversation uses recent turns bound to the accepted plan. After acceptance
the last verified change is available separately. New chats start without past
messages. Account preferences include up to 12 short additional interest labels.
A story contributes tentative evidence. Explicit feedback still uses the existing
LinUCB ranker. These observations test personalization and continuity, without
measuring a general improvement in recommendation quality or updating model weights.

The next ordinary account used a single message to describe a habit of
photographing waves and request a Day 5 replacement. Build `22016f470643ecdf`
recorded a tentative coastal preference and no ratings. In the browser the
assistant reported the exact 41-minute increase, both exposure means and zero
lodging changes before confirmation. The next edit selected Day 6 and moved
the interest area to Stearns Wharf. Evidence showed 45 to 75 minutes and
15/15 road-validated legs. Replacing a rejected manual pin kept the name
The Funk Zone. Neither test coordinate was saved.

After signing out and signing back in through GitHub Pages, an empty chat
used the coastal preference and the accepted 75 minutes. A request to exchange
the pier for a 90-minute visit to Hearst Castle opened the map with “Replace
Stearns Wharf” selected. The entrance was 49 m from the routed point. The
preview and chat agreed on 1,993 to 2,006 driving minutes, Hotel Milo Santa
Barbara and incomplete weather coverage. The pending preview survived another
sign-in. After acceptance the itinerary listed Hearst Castle on Day 6 and the
nearby map centered on its visitor center. Seven of eight stops had saved
exposure values. No new weather data or bookings were created.

Two issues surfaced in this run. A nearby-place explanation could contradict
a duration already supplied by the main answer. The place matcher now receives
only the location criteria and ranked options. Also, when a replacement had
a saved exposure score without its own pass/fail flag, the detail table used
to show it as unchecked. The accepted snapshot contained 0.18 for Pfeiffer,
no saved exposure for Hearst Castle and no explicit park visit length.

On build `4911273a40acd496` a fresh ordinary account asked about the scheduled
pier visit and a nearby place to sit by the water in one turn. The answer
included 45 minutes and Leadbetter Beach without a conflicting duration.
This account had three completed OpenAI turns across two chats and zero
place ratings. The saved coastal score was +1.

The same account asked to keep the pier and add Hearst Castle before it.
The first preview retained the castle draft and offered the inline weather
repair. Choosing it produced a combined preview with two changes. After
acceptance the browser showed the park, the castle and the pier in that
order, 33 h 28 min total driving, 16/16 validated legs, 8/9 weather records
and zero hotel changes. The combined repair supplied a 45-minute park visit
and its own weather result. This differs from the sequential repair above.
The sequential account had already signed out. We replayed its actual
saved data through the new Evidence renderer separately and observed one
unchecked visit in eight and a saved park score of 0.18.

After signing back into the combined account and starting a new chat, a
hypothetical sold-out tour question led to an elephant seal suggestion and
an accurate reconstruction of the accepted Day 6 from Monterey to Hotel
Milo. The reply included the 90-minute castle visit, 45-minute pier visit,
310 driving minutes and missing castle weather check. No edit was created.

#### Production follow-up on build `1d7abd55377922e6`

A fresh browser account stayed focused on Day 5. We asked “Suppose the tour
sells out at Hearst Castle. How could I salvage the afternoon without driving
inland? Would I still get to sleep in Santa Barbara?” An earlier provider test
had mixed up the two overnights. The production reply now placed the optional
coastal alternative on Day 6, identified Hotel Milo Santa Barbara and left
the original eight stops unchanged. A follow-up about rain and luggage also
left the plan alone. The request to plan 14 days in Japan got a short
not-implemented response.

For the four map shortcuts, the service uses the current stop order, hotels
and leg endpoints. It suggests the leg with the smallest extra straight-line
distance. This estimate cannot certify road access, driving time or a ferry.
The road preview still has to verify a proposed stop.

We resumed the combined-repair account, then asked where a wildlife viewpoint
would fit without naming a day. The reply suggested the gap between Monterey
and the castle. We asked to add “the stop you just mentioned” for half an
hour. The map verified a road point 3 m from the pin in that exact gap.
The saved interest area moved to Elephant Seal Vista Point. We then discussed
Channel Islands and added the ferry stop via Ventura Harbor. The map showed a
schematic sea route and a road point 5 m from the pin. In a 1280 × 720 window
with Explore open, we had to scroll up to see the whole map. The ferry and
the castle still require separate ticket and timetable checks.

| Final browser check after logging in again | Observed result |
| --- | --- |
| Active trip | 7 days, 11 stops, 33 h 26 min driving, 18/18 road legs validated |
| Day 6 | Elephant Seal Vista Point 30 min, Hearst Castle 90 min, Stearns Wharf 45 min. Hotel Milo Santa Barbara, 311 min driving. |
| Day 7 | Ventura Harbor ferry 480 min, Griffith Observatory 45 min, then LAX. No additional overnight, 154 min driving. |
| Evidence | 0 hotel changes. 8/11 weather values. No mean, since the viewpoint, castle and ferry lacked checks. |
| New chat with no names or numbers in the question | Correct stop order, visit times, drives, overnight, final airport and all three missing checks. |

Final read-only verification covered four ordinary test accounts, ten nonempty
chats and 34 turns recorded with OpenAI `gpt-5.6-terra`. Three profiles had
conversation evidence and zero ratings. The fourth had no profile. No test
account had a remaining draft or proposal. All 22 published files matched the
release, and the API and Pages build IDs agreed.

The version-matched frontend suite passed 542 tests. The updated answer suite
passed 59 tests, including changed day and overnight assignments. An opt-in
archived 14-day California preview exceeded the current daily drive limit
before its read-only replay. That legacy case remains unresolved.

### Ordinary account without ratings, 13 December 2026

The previous hosted build (`02906cc94e204313`) missed both stories. A newly registered ordinary account on `4790ff1f9d3f50fd` used the hosted OpenAI path. We asked “Recommend a nearby place for me on Day 6 within 5 km.” after each step, opened Find on map and compared the same 125 places around Stearns Wharf. The account had zero place ratings throughout.

| Conversation state | Leadbetter Beach rank | Displayed score | Sea Center rank |
| --- | ---: | ---: | ---: |
| Empty account | 54 | 48% | 1 |
| Story about staying by the water until sunset and watching sea lions | 1 | 70% | 34 |
| Story about leaving a museum early and enjoying wildlife on the coast | 1 | 76% | 89 |
| Signed out, signed in and opened a new chat | 1 | 76% | 89 |

The stored profile had no explicit topics and no ratings. Conversation scores were +2 for coast, +2 for nature and −1 for culture. This is one controlled ranking example. Scores are estimates, not a satisfaction rate or evidence of general improvement. The model's weights stayed fixed.

**Changes verified on the same account.** A map replacement exchanged Stearns Wharf for downtown Santa Barbara. One combined preview also replaced the conflicting Bixby visit with Pfeiffer Big Sur State Park. The Day 6 search centered on downtown with 131 places during preview. Total driving changed from 32 h 32 min to 32 h 47 min. After acceptance, a chat request added 30 minutes to the 60-minute visit. The 90-minute total survived a sign-out and sign-in. A subsequent combined draft added Elephant Seal Vista Point and Hearst Castle. The accepted Day 6 showed 30, 90 and 90 minutes in order, 5 h 14 min driving and Hotel Milo Santa Barbara. Weather records covered 7 of 10 stops.

### Cross-browser verification of the retained stops, 13 December 2026

On hosted build `ff03ae914f677be7`, another ordinary account repeated the two stories from an empty profile. The first recommendation changed from the Sea Center to Leadbetter Beach. After signing out of the in-app browser, the same username signed into Edge. The same query picked Leadbetter Beach in the empty conversation and again after pressing New chat. The account still had zero ratings. The hosted conversation recorded OpenAI `gpt-5.6-terra`. A new browser can start with empty chat history.

Using Edge, we requested “請在目前這條七天行程的第六天加上 Hearst Castle，停留 90 分鐘，保留其他景點和酒店。” The map showed a 49 m road snap between Portola Hotel Monterey and Stearns Wharf. We staged the visit, previewed the Bixby conflict, chose the inline replacement, inspected Evidence and accepted both changes. We then requested “Add Channel Island to Day 7.” The new point was 5 m from a drivable road. The preview showed a purple dashed crossing from Ventura Harbor to Santa Cruz Island. After confirmation and another sign-in, Evidence showed these rows.

| Day | Stop | Visit | Saved weather | Overnight or destination |
| --- | --- | ---: | --- | --- |
| 5 | Pfeiffer Big Sur State Park | 45 min | Passed | Portola Hotel Monterey |
| 6 | Hearst Castle visitor center | 90 min | Not checked | Hotel Milo Santa Barbara |
| 6 | Stearns Wharf | 45 min | Passed | Hotel Milo Santa Barbara |
| 7 | Channel Islands via Ventura Harbor | 480 min | Not checked | Los Angeles International Airport |
| 7 | Griffith Observatory | 45 min | Passed | Los Angeles International Airport |

The itinerary showed 5 h 10 min driving on Day 6 and 2 h 34 min on Day 7. The personalized map search moved to the new ferry port and returned the mainland visitor center at 0.7 km. The original Day 5 weather conflict disappeared. Days 6 and 7 displayed incomplete coverage. The overall exposure mean remained unavailable. Both the map and Evidence preserved the distinction between missing weather and a passing check.

The new roads use the project's existing access points for Garden Street parking, the lot near the Greek Theatre and LAX Economy Parking. Walks and shuttles need extra time. These tests confirm the planned route and ordinary-account persistence only. They do not verify ferry timetables, ticket availability, tour times or hotel bookings.

One more request revealed a problem that the duration fixture missed. With whole-trip planning enabled, the system interpreted “請把第六天的 Hearst Castle 多停留 30 分鐘，其他不變。” as a request for a new trip. The regression fixture now enables the same capability and checks that the accepted waypoint gets a 120-minute proposal, even if Day 7 is selected.

### Editing the accepted trip again

On `2a5a9b4198ac9e1d` the same Chinese request produced a local change to 120 minutes. The ordinary account previewed it from chat, confirmed, signed out and signed back in. Evidence showed 120 minutes and still listed Stearns Wharf, the harbor excursion and Griffith Observatory.

Next we used “Replace Stearns Wharf on Day 6 with Santa Barbara Downtown. Stay there for 60 minutes.” The editor preselected the correct target between the castle and the hotel. A 10 m road snap led to Replace in draft. Reload retained one draft change. Asking for a separate ten-day plan and clicking Add to draft left exactly one change and showed “Finish or undo your current draft before replanning the trip. Your draft is unchanged.” The message composer remained usable. A request about Japan for 14 days reported that planning there is not implemented. Asking about preferences returned the learned topics.

After preview and acceptance, the new Day 6 was Hearst Castle 120 min and Santa Barbara Downtown 60 min, 5 h 12 min driving, Hotel Milo Santa Barbara. Day 7 stayed intact. Evidence showed 7 of 10 stops with recorded weather and 9 of 10 stops retained from the immediate parent. These rows matched after another sign-out and sign-in and at the GitHub Pages entry point. In a new chat a 5 km query around the castle found no other picks. Expanding to 20 km returned the Hearst San Simeon State Park entrance at 7.9 km, with an explanation based on the account's nature preference.

One Edge tab temporarily showed the text itinerary while the preview map was loading. The acceptance control remained disabled until the map was ready. Reloading or reopening a tab can require another login, especially after a service restart. The signed-in account's accepted changes and preferences survived the observed reconnections.

### Retest of day totals on build `47d29dc632d28c5a`

The English model answer once listed the correct 2 h and 1 h but called their sum 4 h. Day-specific visit questions now read the accepted rows and their recorded sum. Unknown time stays unknown. The same ordinary account asked the following questions in Edge on the hosted app.

| Question | Displayed answer, excluding driving |
| --- | --- |
| Which stops are currently planned for Day 6, and how much time do I have at each? | 180 min. Castle 120, downtown 60. |
| 第六天的景點各停留多久？只算停留時間，總共多少分鐘？ | 180 分鐘。城堡 120 分鐘，市中心 60 分鐘。 |
| How long do the stops on Day 7 take in total? | 525 min. Harbor excursion 480, observatory 45. |

These are visit allowances. The 480 minutes cover the entire ferry outing, including the time on the island. Do not count that time again. Open-ended advice can still vary.

The public GitHub Pages entry point served all 22 expected public files from commit `bd67b896f72d733b6b22963b2fa89d7bd1b47ef3`. The application and API both reported `47d29dc632d28c5a`. Edge opened a new chat at that entry point and reproduced both English totals and the saved account preferences. Find on map selected Hearst San Simeon State Park entrance, 7.9 km from the new castle stop, at a 20 km radius. The panel showed a 63% estimated interest score, personalized ranking and zero place ratings. The test account then signed out.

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
