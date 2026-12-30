import { escapeHtml } from "./dom.js?v=1b203e5c532b477f";
import { dayDriving, hasSeaCrossing, stayDays } from "./trip-summary.js?v=1b203e5c532b477f";

// Read only the exact rendered route. The small overview is never used to
// calculate distance, driving time, weather, or directions.
function routeDays(plan) {
  const legs = plan?.validated_legs?.features;
  const coverage = plan?.coverage;
  if (!plan?.plan_id || !plan.content_hash || coverage?.complete !== true || coverage.gap_count !== 0
      || plan.gaps?.features?.length || !legs?.length || coverage.required_leg_count !== legs.length
      || coverage.road_validated_leg_count !== legs.length) return [];
  const visits = plan.stops?.features?.map(f => f.properties) || [];
  const matches = p => p?.plan_id === plan.plan_id && p.content_hash === plan.content_hash
    && Number.isInteger(p.day) && p.day > 0;
  if (!visits.every(matches) || !legs.every(({properties: p}) =>
    matches(p) && p.road_validated === true && p.fallback_used === false)) return [];
  const stays = stayDays(plan);
  const days = [...dayDriving(plan)].sort(([a], [b]) => a - b);
  if (!days.every(([day, minutes], i) => day === i + 1 && Number.isFinite(minutes))
      || visits.some(p => p.day > days.length)) return [];
  return days.map(([day, minutes]) => {
    const roads = legs.filter(f => f.properties.day === day).sort((a,b) => a.properties.leg_index - b.properties.leg_index);
    const stops = visits.filter(p => p.day === day).sort((a,b) => a.stop_order - b.stop_order);
    const stop = stops.find(p => p.inspector_metadata?.weather_feasible === false);
    const last = roads.at(-1)?.properties;
    return {
      day, minutes, roads, stops, rest: stays.has(day), sea: hasSeaCrossing(plan, day),
      end: stays.get(day)?.properties.node_id || last?.destination_id,
      conflict: stop?.name || (stop ? "A visit" : ""),
      missing: stops.some(p => typeof p.inspector_metadata?.weather_feasible !== "boolean"),
    };
  });
}

export function timeLabel(minutes) {
  const total = Math.round(minutes);
  if (!total && minutes > 0) return "under a minute";
  const h = Math.floor(total / 60), m = total % 60;
  return [h && `${h} hour${h === 1 ? "" : "s"}`, (m || !h) && `${m} minute${m === 1 ? "" : "s"}`].filter(Boolean).join(" ");
}

function weatherNote(row) {
  if (row.conflict) return `Weather may affect ${row.conflict}`;
  if (row.missing) return "Weather missing for some visits";
  return row.stops.length ? `No weather alerts for Day ${row.day} in the saved check` : "";
}

// Quantize to display pixels only. Each verified leg gets its own subpath
// so the illustration can never draw a shortcut across a gap or sea leg.
function roadArtwork(days) {
  const parts = [];
  let west = 180, east = -180, south = 90, north = -90;
  for (const {day, roads} of days) {
    for (const {geometry} of roads) {
      const points = geometry?.coordinates;
      if (geometry?.type !== "LineString" || !Array.isArray(points) || points.length < 2) return "";
      for (const point of points) {
        if (!Array.isArray(point)) return "";
        const [x,y] = point;
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) return "";
        west = Math.min(west, x);
        east = Math.max(east, x);
        south = Math.min(south, y);
        north = Math.max(north, y);
      }
      parts.push({day, points});
    }
  }
  if (!parts.length || east - west > 180 || (west === east && south === north)) return "";
  const aspect = Math.cos((north + south) * Math.PI / 360);
  const scale = Math.min(224 / ((east - west) * aspect), 168 / (north - south));
  const project = ([x,y]) => [Math.round(128 + (x - (west + east) / 2) * aspect * scale),
    Math.round(100 - (y - (south + north) / 2) * scale)];
  const pins = [];
  const strokes = parts.map(({day, points}, i) => {
    const path = [];
    for (const point of points) {
      const pair = project(point).join(",");
      if (pair !== path.at(-1)) path.push(pair);
    }
    if (!i) {
      const [x,y] = project(points[0]);
      pins.push(`<circle cx="${x}" cy="${y}" r="4"/>`);
    }
    if (parts[i + 1]?.day !== day) {
      const [x,y] = project(points.at(-1));
      pins.push(`<circle data-trace-pin="${day}" cx="${x}" cy="${y}" r="4"/>`);
    }
    return `<path data-trace="${day}" pathLength="1" d="M${path.join(" ")}"/>`;
  });
  return `<svg viewBox="0 0 256 200" aria-hidden="true" class="road-trace">
    <g class="road-base">${strokes.join("")}</g>
    <g class="road-ink"></g><g class="road-pins">${pins.join("")}</g>
  </svg>`;
}

// A road check says nothing about opening hours. Name only visits covered
// by this plan's own warning, never interpret a missing schedule as a closure.
export function openingHoursNote(plan, certificate, dayStops) {
  if (!plan?.plan_id || !plan.content_hash || certificate?.plan_id !== plan.plan_id
      || certificate.plan_content_hash !== plan.content_hash || !Array.isArray(certificate.warnings)) return "";
  const missing = new Set(certificate.warnings.flatMap(w =>
    w?.code === "opening_window_evidence_missing" && Array.isArray(w.evidence_refs) ? w.evidence_refs : []));
  if (!missing.size) return "";
  const stops = dayStops || plan.stops?.features?.map(f => f.properties) || [];
  const affected = stops.filter(p => p?.stop_id && missing.has(p.stop_id)
    && p.plan_id === plan.plan_id && p.content_hash === plan.content_hash);
  if (!affected.length || (!dayStops && affected.length !== missing.size)) return "";
  if (affected.length === stops.length) {
    if (dayStops || stops.length === 1) return "Check opening hours before you go.";
    return `Check opening hours for ${stops.length === 2 ? "both" : "all " + stops.length} stops.`;
  }
  const names = affected.map(p => p.name !== p.stop_id && p.name);
  const places = names.every(Boolean) && (dayStops || names.length <= 2)
    ? names.join(" and ") : `${affected.length} of ${stops.length} stops`;
  return `Check opening hours for ${places}.`;
}

export function tripStory(plan, readName, selectedDay, scope, certificate) {
  const days = routeDays(plan);
  if (!days.length) return "";
  const focus = days.find(d => d.conflict) || days.find(d => d.day === selectedDay) || days[0];
  const artwork = roadArtwork(days);
  const buttons = days.map(({day, conflict}) => `<button type="button" data-show-day="${day}"
    aria-label="Day ${day}${conflict ? ", weather alert" : ""}" aria-pressed="${day === focus.day}">${day}${conflict ? "<sup>!</sup>" : ""}</button>`);
  const cards = days.map(row => {
    const drive = row.rest ? "No driving" : `${timeLabel(row.minutes)} driving`;
    const visits = row.stops.length && row.stops.every(p => Number.isFinite(p.visit_duration_minutes) && p.visit_duration_minutes >= 0)
      ? row.stops.reduce((sum, p) => sum + p.visit_duration_minutes, 0) : null;
    const title = row.stops.map(p => p.name || "Visit").join(" & ") || (row.rest ? "A day to rest" : "On the road");
    const note = row.conflict && row.stops.length === 1 ? "Weather alert for this stop" : weatherNote(row);
    const hours = openingHoursNote(plan, certificate, row.stops);
    return `<div class="road-frame" data-story-day="${row.day}" ${row === focus ? "" : "hidden"}>
      <span>Day ${row.day} of ${days.length} · ${escapeHtml(scope)}</span>
      <h3>${escapeHtml(title)}</h3>
      <p>${drive}${visits ? ` · ${timeLabel(visits)} visiting` : ""}${row.sea ? " · Boat travel separate" : ""}</p>
      ${row.end ? `<p>${row.day === days.length ? "Finish at" : "Stay at"} ${escapeHtml(readName(row.end, plan))}</p>` : ""}
      ${note ? `<strong class="${row.conflict ? "needs-review" : ""}">${escapeHtml(note)}</strong>` : ""}
      ${hours ? `<div><strong class="needs-review">${escapeHtml(hours)}</strong></div>` : ""}
    </div>`;
  });
  return `<section class="road-story" aria-label="Trip by day">
    <div class="road-stage"><div class="road-frames" aria-live="polite">${cards.join("")}</div>
    ${artwork ? `<div class="road-atlas">${artwork}<span>Road overview</span></div>` : ""}</div>
    <div class="road-controls">
      ${days.length > 1 ? '<button type="button" data-story-play>Play trip</button>' : ""}
      <div role="group" aria-label="Show day">${buttons.join("")}</div>
    </div>
  </section>`;
}

// Play is opt-in. Returning to another view removes the story and stops the
// next tick. Picking a day here never changes the editor's selected stop.
export function connectStory(root) {
  const story = root.querySelector?.(".road-story");
  if (!story) return;
  const cards = [...story.querySelectorAll("[data-story-day]")];
  const buttons = [...story.querySelectorAll("[data-show-day]")];
  const play = story.querySelector("[data-story-play]");
  const ink = story.querySelector(".road-ink");
  // Changes opens on the first changed day that is still on this route.
  // Review trip keeps its weather-first overview.
  const changed = root.querySelector(".day-difference[data-change-day]")?.dataset.changeDay;
  const firstChange = cards.findIndex(card => card.dataset.storyDay === changed);
  let index = firstChange >= 0 ? firstChange : cards.findIndex(card => !card.hidden);
  let timer;
  let paused = false;
  function show(i) {
    index = i;
    const day = buttons[i].dataset.showDay;
    cards.forEach((card, n) => {
      card.hidden = n !== i;
      buttons[n].setAttribute("aria-pressed", String(n === i));
    });
    if (!ink) return;
    const lines = story.querySelectorAll(`.road-base [data-trace="${day}"]`);
    ink.replaceChildren(...Array.from(lines, path => path.cloneNode()));
    story.querySelectorAll("[data-trace-pin]").forEach(pin => {
      pin.classList.toggle("is-current", pin.dataset.tracePin === day);
    });
  }
  function pause(canResume = false) {
    clearInterval(timer);
    timer = null;
    paused = canResume && index + 1 < cards.length;
    if (play) play.textContent = paused ? "Resume" : "Play trip";
    story.querySelector(".road-frames").setAttribute("aria-live", "polite");
  }
  show(index);
  buttons.forEach((button, i) => button.addEventListener("click", () => {
    pause();
    show(i);
    story.scrollIntoView({block: "nearest"});
  }));
  play?.addEventListener("click", () => {
    if (timer) return pause(true);
    play.textContent = "Pause";
    story.querySelector(".road-frames").setAttribute("aria-live", "off");
    if (!paused) show(0);
    story.scrollIntoView({block: "nearest"});
    timer = setInterval(() => {
      if (!story.isConnected || document.hidden || index + 1 === cards.length) return pause(document.hidden);
      show(index + 1);
    }, 3800);
  });
}

function driveBars(before, after, saved) {
  const max = Math.max(before, after);
  const delta = Math.round(after - before);
  const about = Math.round(after) - Math.round(before) === delta ? "" : "About ";
  const label = !delta ? "About the same driving time"
    : `${about}${timeLabel(Math.abs(delta))} ${delta > 0 ? "more" : "less"} driving`;
  const bar = (minutes, title) => `<div><span>${title}</span>
    <svg aria-hidden="true" viewBox="0 0 100 8" preserveAspectRatio="none">
      <rect width="100" height="8" rx="3"/><rect width="${max ? 100 * minutes / max : 0}" height="8" rx="3"/>
    </svg><span>${timeLabel(minutes)}</span></div>`;
  return `<div class="drive-bars"><h4>${label}</h4>${bar(before, saved ? "Before" : "Current")}${bar(after, saved ? "Saved" : "Option")}</div>`;
}

function visitLabel(row, otherDays) {
  if (row.rest) return "Rest day";
  return row.stops.map(stop => {
    const duration = stop.visit_duration_minutes;
    const visit = !Number.isFinite(duration) || duration < 0 ? stop.name : `${stop.name} (${timeLabel(duration)})`;
    const moved = otherDays.find(d => d.day !== stop.day && d.stops.some(p => p.stop_id && p.stop_id === stop.stop_id));
    return moved ? `${visit} · moves to Day ${moved.day}` : visit;
  }).join(", then ") || "Travel day";
}

function dayChange(day, from, to, readName) {
  const items = [];
  const change = (label, before, after) => {
    if (before === after) return;
    items.push(`<li><span>${label}</span><div>${before ? `<span>${escapeHtml(before)}</span>` : ""}
      ${before && after ? "<span aria-hidden='true'> → </span>" : ""}
      ${after ? `<strong>${escapeHtml(after)}</strong>` : ""}</div></li>`);
  };
  const a = from.rows[day - 1], b = to.rows[day - 1];
  if (a?.stops.length && b?.stops.length) {
    // A shared prefix or suffix isn't another visit. Keep the changed part in order.
    const left = a.stops.slice(), right = b.stops.slice();
    const same = (x, y) => x?.stop_id && x.stop_id === y?.stop_id
      && x.name === y.name && x.visit_duration_minutes === y.visit_duration_minutes;
    while (same(left[0], right[0])) { left.shift(); right.shift(); }
    while (same(left.at(-1), right.at(-1))) { left.pop(); right.pop(); }
    const label = !left.length ? "Added" : !right.length ? "Removed" : "Visits";
    change(label, left.length ? visitLabel({stops: left}, to.rows) : "", right.length ? visitLabel({stops: right}, []) : "");
  } else {
    change("Visits", a && visitLabel(a, to.rows), b && visitLabel(b, []));
  }
  const stay = (entry, row) => row?.end && day < entry.rows.length ? readName(row.end, entry.plan) : null;
  const oldStay = stay(from, a), newStay = stay(to, b);
  if (a?.end !== b?.end || Boolean(oldStay) !== Boolean(newStay)) {
    if (oldStay && oldStay === newStay) items.push(`<li><span>Stay</span><div>Different location · ${escapeHtml(newStay)}</div></li>`);
    else change(oldStay && !newStay ? "Night removed" : newStay && !oldStay ? "New night" : "Stay", oldStay, newStay);
  }
  change("Driving", a && timeLabel(a.minutes), b && timeLabel(b.minutes));
  if (a && b && (a.conflict || b.conflict || a.missing !== b.missing)) change("Weather", weatherNote(a), weatherNote(b));
  if (!items.length) return "";
  return `<div class="day-difference" data-change-day="${day}"><h4>Day ${day}${!a ? " added" : !b ? " removed" : ""}</h4><ul>${items.join("")}</ul></div>`;
}

export function savedTripChanges(current, workspace, readName) {
  const saved = workspace?.accepted_plan_pointer;
  const facts = workspace?.plan_assessments?.[current?.plan_id];
  if (!current?.plan_id || !current.content_hash || current.plan_id !== saved?.accepted_plan_id
    || current.content_hash !== saved.accepted_plan_content_hash || facts?.plan_id !== current.plan_id
    || facts.plan_content_hash !== current.content_hash || !facts.parent_plan_id
    || !facts.parent_plan_content_hash || facts.parent_plan_id === current.plan_id) return "";
  const matches = p => p?.plan_id === facts.parent_plan_id && p.content_hash === facts.parent_plan_content_hash;
  const prior = matches(workspace.comparison_parent) ? workspace.comparison_parent : null;
  const previous = workspace.geography?.plans?.find(matches) || prior;
  return tripChanges(previous, current, (id, plan) => {
    const name = plan === previous ? prior?.stay_names?.[id] : null;
    return typeof name === "string" && name ? name : readName(id, plan);
  }, true, facts.certificate);
}

// Callers first resolve the active parent and the exact requested child.
// Show the observable differences, never infer a passing verdict from a map.
export function tripChanges(parent, child, readName, saved = false, certificate) {
  const from = {plan: parent, rows: routeDays(parent)};
  const to = {plan: child, rows: routeDays(child)};
  if (!from.rows.length || !to.rows.length) return "";
  const total = list => list.reduce((sum, d) => sum + d.minutes, 0);
  const nights = list => list.slice(0,-1).map(d => d.end);
  const nightLabel = count => `${count} night${count === 1 ? "" : "s"}`;
  const stays = nights(from.rows);
  const next = nights(to.rows);
  const same = stays.length === next.length && stays.every((id, i) => id && next[i] === id);
  const days = Array.from({length: Math.max(from.rows.length, to.rows.length)},
    (_, i) => dayChange(i + 1, from, to, readName)).filter(Boolean);
  const alerts = to.rows.filter(row => row.conflict);
  const missing = to.rows.some(row => row.missing);
  const weather = alerts.length ? alerts.map(row => `Day ${row.day} · ${weatherNote(row)}`).join(" · ")
    : missing ? "Some visits still need a weather check."
    : to.rows.some(row => row.stops.length) ? "No visits flagged in the saved weather check." : "";
  const hours = openingHoursNote(child, certificate);
  return `<section class="trip-changes" aria-label="Day by day differences">
    <div class="change-pair">
      ${driveBars(total(from.rows), total(to.rows), saved)}
      <div class="night-notes">
        <h4>${stays.length !== next.length ? `${nightLabel(stays.length)} → ${nightLabel(next.length)}`
          : !stays.length ? "No overnight stays" : same ? "Same overnight stays" : "Overnight stays change"}</h4>
        ${weather ? `<p>${escapeHtml(weather)}</p>` : ""}
        ${hours ? `<p>${escapeHtml(hours)}</p>` : ""}
        ${from.rows.concat(to.rows).some(row => row.sea) ? "<p>Driving excludes boat travel.</p>" : ""}
      </div>
    </div>
    ${days.join("") || "<p>Visits, overnight stops and rounded driving times look the same. Check the route and timing details below.</p>"}
  </section>`;
}
