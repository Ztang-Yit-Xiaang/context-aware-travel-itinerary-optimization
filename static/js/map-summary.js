import { state } from "./client-state.js?v=13b6229ccfe60cc3";
import { sameJson } from "./data-integrity.js?v=13b6229ccfe60cc3";
import { escapeHtml, safeExternalLink } from "./dom.js?v=13b6229ccfe60cc3";
import { planRouteMinutes, readableRouteAnchor, stopNameForId } from "./plan-view.js?v=13b6229ccfe60cc3";
import { validYosemiteGuide } from "./planning-validation.js?v=13b6229ccfe60cc3";
import { dayDriving, durationLabel } from "./trip-summary.js?v=13b6229ccfe60cc3";

function overnightOptions(locked, disabled = false) {
  const draft = state.session.draft[0]?.parameters;
  const saved = state.workspace?.trip?.day_count || state.workspace?.timeline?.length || 0;
  const count = Math.min(saved, draft?.total_days || draft?.map_days || saved, 21) - 1;
  if (count < 1) return "";
  return `<details class="hotel-choice" ${locked.length ? "open" : ""}>
    <summary>Keep specific hotels</summary>
    <small>Choose the nights that must stay at your saved hotels.</small>
    <div>${Array.from({length: count}, (_, i) => `<label>
      <input id="keep-night-${i+1}" type="checkbox" name="keep-night" value="${i+1}"
        ${locked.includes(i+1) ? "checked" : ""} ${disabled ? "disabled" : ""}>Night ${i+1}</label>`).join("")}</div>
  </details>`;
}

function destinationInformationHtml(properties, name) {
  const regional = Array.isArray(properties.destination_places) ? properties.destination_places : [];
  const places = (regional.length ? regional : [{attraction_name: name, guide: properties.guide, official_url: properties.official_url}])
    .filter(place => validYosemiteGuide(place.guide));
  const overview = regional.length && places.length ? `<h4>Places within this destination</h4><p class="truth-note">Reference guide only. These places have not been added to your itinerary. Opening hours and seasonal access need confirmation.</p>${places.map(place => `<details><summary>${escapeHtml(place.attraction_name)}</summary><p>${escapeHtml(place.guide.intro)}</p><p>Access: ${escapeHtml(place.guide.access_name)}</p>${safeExternalLink(place.official_url, "Official place information")}</details>`).join("")}` : "";
  const photos = places.map(place => {
    const photo = place.guide.photo;
    return `<figure><h4>${escapeHtml(place.attraction_name)}</h4><img loading="lazy" src="${escapeHtml(photo.url)}" alt="${escapeHtml(photo.alt)}" referrerpolicy="no-referrer"><figcaption>${escapeHtml(photo.caption_and_credit || photo.alt)}<br>${escapeHtml(photo.credit)} · ${safeExternalLink(photo.source_url, "Photo source")}</figcaption></figure>`;
  }).join("") || "<p>No sourced photos are available for this destination.</p>";
  const reviews = places.map(place => `<article><h4>${escapeHtml(place.attraction_name)}</h4>${place.guide.visitor_reviews.length ? place.guide.visitor_reviews.map(review => `<blockquote><p>${escapeHtml(review.summary)}</p><footer>${escapeHtml(review.author)} · ${escapeHtml(review.date_label)} · ${safeExternalLink(review.source_url, "Read visitor report")}</footer></blockquote>`).join("") : "<p>No verified visitor reports are available for this place.</p>"}<p class="truth-note">${escapeHtml(place.guide.review_disclosure)}</p></article>`).join("") || "<p>No verified visitor reports are available for this destination.</p>";
  const sources = places.map(place => `<p><strong>${escapeHtml(place.attraction_name)}</strong> · ${safeExternalLink(place.official_url, "Official place information")}</p>`).join("");
  return {overview, photos, reviews, sources};
}

function yosemiteGuideHtml(planId) {
  const bundle=state.session.proposal?.runtime_execution?.planning_bundle;
  if (bundle?.parameters?.additional_yosemite_days!==3 || bundle.plan.plan_id!==planId) return "";
  const guides=bundle.plan.selected_stops.filter(s=>s.guide);
  if (!guides.every(s=>validYosemiteGuide(s.guide))) return "";
  return `<section class="yosemite-guide" id="yosemite-guide" aria-label="新增三天優勝美地圖文"><h2>新增三天 · 優勝美地圖文導覽</h2><p>三天使用不同景點與主題；共同進出道路可能重疊。照片與個人遊記均附來源，飯店、季節道路和接駁須按實際日期再確認。</p><div class="yosemite-guide-grid">${guides.map(stop=>{const g=stop.guide;return `<article class="yosemite-guide-card" data-yosemite-stop="${escapeHtml(stop.poi_id)}"><p class="eyebrow">Day ${stop.day} · ${escapeHtml(g.theme)}</p><h3>${escapeHtml(stop.attraction_name)}</h3><figure><img src="${escapeHtml(g.photo.url)}" alt="${escapeHtml(g.photo.alt)}" referrerpolicy="no-referrer"><figcaption>${escapeHtml(g.photo.caption_and_credit || g.photo.alt)}<br>${escapeHtml(g.photo.credit)} · ${safeExternalLink(g.photo.source_url,"照片原頁")}</figcaption></figure><p>${escapeHtml(g.intro)}</p><p><strong>預留 ${stop.visit_duration_minutes} 分鐘</strong> · 車程終點：${escapeHtml(g.access_name)}</p><h4>遊客分享</h4>${g.visitor_reviews.length?g.visitor_reviews.map(r=>`<blockquote><p>${escapeHtml(r.summary)}</p><footer>${escapeHtml(r.author)} · ${escapeHtml(r.date_label)} · ${safeExternalLink(r.source_url,"閱讀原始遊記")}</footer></blockquote>`).join(""):"<p>目前未取得可核實的遊客評論。</p>"}<p class="truth-note">${escapeHtml(g.review_disclosure)}</p><p>${safeExternalLink(stop.official_url,"NPS 官方簡介")}</p><button type="button" data-yosemite-day="${stop.day}" data-yosemite-stop-id="${escapeHtml(stop.poi_id)}">在地圖查看 ${escapeHtml(stop.attraction_name)}</button></article>`}).join("")}</div></section>`;
}

// The preview and its confirmation compare the same child with the saved trip.
function mapVisitImpact(proposal, displayed, parent) {
  const before = planRouteMinutes(parent);
  const after = planRouteMinutes(displayed);
  const delta = Number.isFinite(before) && Number.isFinite(after) ? Math.round(after - before) : null;
  const diff = proposal.plan_diff || proposal.runtime_execution?.plan_diff;
  const skipped = (diff?.deleted_stops || []).map(s => stopNameForId(s.stop_id, parent));
  const bundle = proposal.runtime_execution?.planning_bundle;
  const locks = bundle?.parameters?.locked_nights || [];
  const hotels = new Map((bundle?.place_sources || []).map(row => [row.entity_id, row.name]));
  const oldDays = dayDriving(parent).size;
  const newDays = bundle?.days?.length;
  // The artifact also stores a lodging ID on the departure day. The last
  // leg that day goes to the airport, so it never represents another night.
  const changedNights = (diff?.lodging_changes || [])
    .filter(row => !oldDays || !newDays || row.day < Math.min(oldDays, newDays))
    .map(row => {
      const from = hotels.get(row.from_lodging_id);
      const to = hotels.get(row.to_lodging_id);
      return from && to ? `Night ${row.day} · ${from} → ${to}` : `Night ${row.day}`;
    });
  for (let day = Math.min(oldDays, newDays); oldDays && newDays && day < Math.max(oldDays, newDays); day++) {
    const hotel = hotels.get(bundle.days[day - 1]?.end_anchor_id);
    changedNights.push(newDays > oldDays ? `Night ${day} added${hotel ? " · " + hotel : ""}` : `Night ${day} removed`);
  }
  const count = changedNights.length;
  const longest = Number.isFinite(after) && [...dayDriving(displayed)]
    .filter(([, minutes]) => Number.isFinite(minutes))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  const about = delta !== null && Math.round(after) - Math.round(before) !== delta ? "About " : "";
  return {
    driving: delta === null ? "Driving time unavailable." : before === after ? "Same total driving time."
      : delta === 0 ? "About the same driving time."
      : `${about}${durationLabel(Math.abs(delta))} ${delta > 0 ? "more" : "less"} driving than your saved trip.`,
    moreDriving: delta > 0,
    longest: longest ? `Most driving on Day ${longest[0]} · ${durationLabel(Math.round(longest[1]))} total.` : "",
    removed: skipped.length ? `No longer visiting ${skipped.join(", ")}.` : "",
    lodging: count ? `Compared with your saved trip, ${count} overnight ${count === 1 ? "stay changes" : "stays change"}.` : "",
    changedNights,
    lengthHint: delta > 0 && oldDays && newDays > oldDays
      ? `Each day needs a stop. To compare, try ${oldDays} days again with the same visits.` : "",
    kept: locks.length ? "Keeping your hotel on " + locks.map(d => "night " + d).join(", ") + "." : "",
    limited: proposal.runtime_execution?.planning_bundle?.solver?.status === "FEASIBLE"
      ? "A shorter route may be possible." : "",
  };
}

function personalDays(bundle) {
  const names = new Map(bundle.place_sources.map(row => [row.entity_id, row.name]));
  const stops = new Map(bundle.plan.selected_stops.map(s => [s.poi_id, s]));
  return bundle.days.map((day, i) => ({
    visits: day.stop_ids.map(id => {
      const stop = stops.get(id);
      return stop.attraction_name + " · " + durationLabel(stop.visit_duration_minutes)
        + (stop.evening_visit ? " within 18:00–20:30" : "")
        + (bundle.parameters.required_place_ids.includes(id) ? ""
          : (bundle.parameters.day_preference_minutes?.[i + 1] ?? bundle.parameters.preference_minutes)?.[id] > 0
            ? " (matches your preferences)" : " (suggested)");
    }).join(" · ") || "Rest day · No driving",
    end: (i === bundle.days.length - 1 ? "Finish · " : "Stay · ") + (names.get(day.end_anchor_id) || readableRouteAnchor(day.end_anchor_id)),
  }));
}

function mapPlanBase() {
  const capability = state.workspace?.draft_capabilities?.operations?.replan_trip;
  if (!capability?.preview_executable) return null;
  const draft = state.session.draft;
  if (!draft.length) return {
    start_city: null, coastal: false, required_place_ids: [], excluded_place_ids: [],
    avoid_regions: [], verify_official: false, max_daily_drive_minutes: capability.accepted_profile?.max_daily_drive_minutes ?? 720,
    locked_nights: capability.accepted_profile?.locked_nights || [],
  };
  const p = draft[0].parameters;
  return draft.length === 1 && draft[0].type === "replan_trip" && !p.end_city && !p.start_date && !p.additional_yosemite_days
    && (p.map_visits?.length || 0) < 4 ? p : null;
}

function plannedVisits(proposal) {
  const bundle = proposal?.runtime_execution?.planning_bundle;
  return (bundle?.plan?.selected_stops || []).filter(s => (bundle.parameters.map_visits || []).some(v =>
    sameJson(s.road_access?.raw_point, [v.latitude_e6 / 1e6, v.longitude_e6 / 1e6])
  ));
}

export {
  overnightOptions, destinationInformationHtml, yosemiteGuideHtml, mapVisitImpact, personalDays,
  mapPlanBase, plannedVisits,
};
