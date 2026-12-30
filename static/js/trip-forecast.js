// The saved route certificate is immutable. This view follows the plan currently on the map.
const when = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {
  month: "short", day: "numeric", weekday: "short", timeZone: "UTC",
});
const temperature = v => Math.round(v * 1.8 + 32) + "°";
const wind = v => Math.round(v / 1.609344);
function conditions(w) {
  return w ? [w.issues.join(", "), temperature(w.low) + "–" + temperature(w.high) + "F",
    w.chance + "% precip.", "Gusts " + wind(w.gust) + " mph"].filter(Boolean).join(" · ") : "Forecast unavailable";
}

export function checkedDayBudget(plan, assessment) {
  return assessment?.certificate?.eligible === true && assessment.plan_id === plan.plan_id
    && plan.content_hash && assessment.plan_content_hash === plan.content_hash ? assessment.day_budget : null;
}

function timeCheck(data) {
  const p = data?.base;
  const days = budgetDays(data);
  if (!days.length) return "";
  const amount = (n, limit) => n + (limit ? " of " + limit : "") + " min";
  return days.map(({day, drive, active, evening, extra}) =>
    "Day " + day + " · " + amount(drive, p.day_drive_limit) + " driving · " + amount(active, p.day_time_limit)
      + (evening ? " including visits, breaks and evening waits. Evening stops run within 18:00–20:30. Confirm entry and service times." : " including visits and breaks.")
      + (p.day_time_limit ? " " + (p.day_time_limit - active) + " min left." : "")
      + (extra ? " Allow " + extra + " min for waits or transfers outside this budget." : "")
  ).join(" ") + (p.overnight_ids.length ? " Checked with these overnight stops fixed." : "");
}

function budgetDays(data) {
  const p = data?.base;
  if (p && Array.isArray(data.checked_days)) return data.checked_days;
  const key = p?.timed_id || p?.indoor_id;
  if (!data?.timing || !key) return [];
  const day = p.visit_days[key];
  const evening = p.web_visits?.some(v => v.worship?.evening && v.worship.day === day);
  return [{...data.timing, day, evening}];
}

export function createForecast({ $, $$, api, escapeHtml: esc, state, getPlan, preview }) {
  let entry;
  let timer;
  function context() {
    const plan = getPlan();
    const saved = plan?.plan_id === state.session?.accepted_plan_id;
    const proposal = state.session?.proposal;
    const accepted = state.workspace?.draft_capabilities?.operations?.replan_trip?.accepted_profile;
    const info = saved ? accepted
      : proposal?.state === "eligible" && proposal.child_plan_id === plan?.plan_id
        ? proposal.runtime_execution?.planning_bundle?.parameters || accepted : null;
    if (!info?.end_city || !plan?.plan_id || state.workspaceSyncPending
        || state.previewRuntime.status === "PREVIEW_RUNNING") return null;
    const assessment = saved ? state.workspace?.plan_assessments?.[plan.plan_id] : proposal.repair?.plan_assessment;
    const budget = saved || proposal.child_plan_content_hash === plan.content_hash ? checkedDayBudget(plan, assessment) : null;
    return { id: plan.plan_id, date: info.departure_date || null, saved, budget, timing:timeCheck(budget),
      key: [state.session.session_id, plan.plan_id, plan.content_hash, info.departure_date].join("/") };
  }

  function option(o, i) {
    const swap = o.kind === "swap";
    const title = swap ? "Day " + o.day + " · " + o.name : "Leave " + when(o.date);
    const note = swap ? "Instead of " + o.old + " · " + o.previous.chance + "% → " + o.weather.chance
      + "% precip." + (o.fit.length ? " · Matches " + o.fit.join(" & ") : "")
      : "Keep every visit on the same trip day. No weather flags on those dates.";
    return `<article><strong>${esc(title)}</strong><p>${esc(note)}</p>
      ${swap ? "<p>" + esc(conditions(o.weather)) + "</p>" : ""}
      <button type="button" class="secondary" data-option="${i}">Preview ${esc(swap ? o.name : when(o.date))}</button></article>`;
  }

  function paint() {
    const current = context();
    if (!current || current.key !== entry?.key) return;
    const data = entry.data;
    const visits = data?.visits || [];
    const alerts = visits.filter(v => v.weather?.issues.length);
    const options = data?.options || [];
    const label = !current.date && data?.edited ? "No departure date"
      : !current.date && data?.status !== "unavailable" ? "Add departure date" : !data ? "Checking the forecast…" : data.status === "outside" ? "Outside the 16-day forecast"
      : data.status === "unavailable" ? "Forecast unavailable" : alerts.length
        ? "Day " + alerts[0].day + " · " + alerts[0].weather.issues[0]
        : data.status === "partial" ? "Partial forecast" : "No weather flags at stops";
    const rows = visits.map(v => `<li class="${v.weather?.issues.length ? "forecast-alert" : ""}">
       <strong>${esc(when(v.date))} · ${esc(v.name)}</strong><span>${esc(conditions(v.weather))}</span></li>`).join("");
    const credit = data?.checked_at ? " · Checked " + new Date(data.checked_at).toLocaleString("en-US", {
      timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    }) + " PT" : "";
    const note = !current.date && data?.edited ? "This edited trip has no travel date. Include a date when planning your next trip for a daily forecast."
      : !current.date ? "Choose a date for your trip. See the next 16 days of weather using public stop coordinates."
      : data?.status === "outside" ? "Forecasts cover today and the next 15 days in California. Check again closer to departure."
      : data?.status === "unavailable" ? "Try again later. Your trip is still available."
      : "Daily estimates at stops. Weather along roads, ferry conditions and closures need separate checks.";
    const details = `<p>${esc(note)}</p>${rows ? '<ul class="forecast-days">' + rows + '</ul>' : ""}
      <p class="forecast-source"><a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Weather by Open-Meteo</a>${esc(credit)}</p>`;
    const summary = $("#forecast-open");
    summary.hidden = false;
    summary.classList.toggle("at-risk", Boolean(alerts.length));
    summary.textContent = label + (options.length ? " · See " + options.length + (options.length === 1 ? " option ›" : " options ›") : " · Forecast ›");
    const timed = budgetDays(current.budget);
    const limit = current.budget?.base.day_time_limit;
    for (const card of $$(".day-card")) {
      const clock = card.querySelector(".day-budget");
      const checked = timed.find(d => d.day === Number(card.dataset.day));
      if (clock) clock.textContent = checked && limit && !checked.extra
        ? (limit - checked.active) + " min left · " + checked.active + " of " + limit + " min" : "";
      const matches = visits.filter(v => v.day === Number(card.dataset.day));
      const row = matches.find(v => v.weather?.issues.length) || matches.find(v => !v.weather) || matches[0];
      const line = card.querySelector(".day-forecast");
      if (line) line.textContent = row ? when(row.date) + " · " + (row.weather
        ? [row.weather.issues.join(", "), temperature(row.weather.high)+"F", row.weather.chance+"% precip."].filter(Boolean).join(" · ")
        : "No forecast") : "";
      if (clock?.textContent && state.route === "/app/itinerary" && checked.day === state.session.selected_day) {
        const rail = card.closest(".itinerary-rail");
        const key = current.id + "/" + checked.day;
        // Reveal the changed day once. A forecast refresh must not move the
        // traveler back, and the phone layout scrolls the page, not the rail.
        if (rail && rail.dataset.revealed !== key && rail.clientHeight && rail.scrollHeight > rail.clientHeight) {
          const box = rail.getBoundingClientRect();
          const row = card.getBoundingClientRect();
          if (row.top < box.top) rail.scrollTop += row.top - box.top - 8;
          else if (row.bottom > box.bottom) rail.scrollTop += row.bottom - box.bottom + 8;
          rail.dataset.revealed = key;
        }
      }
    }
    const map = $("#forecast-map");
    map.hidden = state.route !== "/app/map";
    const day = visits.filter(v => v.day === state.session.selected_day);
    const stop = day.find(v => v.id === state.session.selected_stop_id) || day.find(v => v.weather?.issues.length) || day[0];
    const nudge = alerts.length && !stop?.weather?.issues.length ? " · " + label : options.length ? " · See options" : "";
    map.classList.toggle("at-risk", Boolean(alerts.length));
    map.textContent = stop ? when(stop.date) + " · " + stop.name + " · " + conditions(stop.weather) + nudge + " ›" : label + " ›";
    const evidence = $(".route-view[data-evidence-plan-id]");
    const sources = data?.sources || data?.base?.web_visits || [];
    const timing = current.timing || timeCheck(data);
    if ((current.date || timing || sources.length) && evidence?.dataset.evidencePlanId === current.id) {
      let box = evidence.querySelector(".visitor-forecast");
      if (!box) {
        box = document.createElement("section");
        box.className = "visitor-forecast evidence-card";
        evidence.querySelector(".route-heading")?.after(box);
      }
      const model = [...evidence.querySelectorAll("dt")].find(term => term.textContent === "Weather exposure");
      if (model) model.textContent = "Saved weather model";
      const venues = sources.map(v => {
        const url = new URL(v.source);
        if (url.protocol !== "https:" || url.username || url.password) return "";
        const window = [v.window?.earliest_arrival || "…", v.window?.latest_departure || "…"].join("–");
        const visit = v.worship ? ["Day " + (v.day || v.worship.day), window !== "…–…" && window,
          v.minutes && v.minutes + " min"].filter(Boolean).join(" · ") + " · " : "";
        return '<li><strong>' + esc(visit + v.name) + '</strong><span>' + esc(v.address) + '</span>'
          + '<a target="_blank" rel="noopener noreferrer" href="' + esc(url.href) + '">'
          + esc(url.hostname.replace(/^www\./, "")) + ' ↗</a> · ' + esc(v.checked) + ' UTC</li>';
      }).join("");
      box.innerHTML = (timing ? "<h3>Time and stays</h3><p>" + esc(timing) + "</p>" : "")
        + (venues ? '<h3>' + (sources.some(v => v.worship) ? "Visitor addresses" : "Places found online") + '</h3><ul class="forecast-days">' + venues
          + '</ul><p>Street addresses matched with US Census data. Check visitor access, opening hours and parking with the venue.</p>' : "")
        + `<h3>Forecast for your dates · ${esc(label)}</h3>${details}<p>These forecasts can change independently of saved route checks.</p>`;
    }
    $("#forecast-title").textContent = label;
    $("#forecast-scope").textContent = (current.saved ? "Saved trip" : "Preview") + (current.date ? " · " + current.date : "");
    $("#forecast-details").innerHTML = details;
    const busy = state.previewRuntime.status === "PREVIEW_RUNNING" || (current.saved && state.session.draft.length);
    $("#forecast-reschedule").hidden = Boolean(busy || !data?.base);
    $("#forecast-refresh").hidden = !current.date && data?.status === "undated";
    $("#forecast-options").innerHTML = alerts.length ? data?.edited
      ? "<p>Forecasts follow the edited stops. Review the flagged days on the map before changing the trip.</p>" : busy
      ? "<p>Finish the current edit before previewing a weather change.</p>" : options.length
        ? `<h3>Ways around the weather</h3><p>Preview rechecks roads and stays${current.saved ? "" : " and replaces this preview"}. Your saved trip stays in place.</p>${options.map(option).join("")}`
        : "<p>No lower-risk alternative found nearby or within three days. Try a different departure date.</p>" : "";
    $("#forecast-refresh").disabled = !data;
  }

  async function update(force = false, included = null) {
    const current = context();
    if (!force && current && current.key === entry?.key && Date.now() < entry.expires) return paint();
    clearTimeout(timer);
    entry?.request.abort();
    if (current?.key !== entry?.key) {
      $("#forecast-dialog").close();
      $("#forecast-date").value = current?.date || "";
    }
    entry = null;
    $("#forecast-map").hidden = $("#forecast-open").hidden = true;
    if (!current) return;
    const request = new AbortController();
    const record = { key: current.key, request, expires: Date.now() + 900000 };
    entry = record;
    const matching = !force && !current.saved && !current.date && included?.status === "undated"
      && included.plan_id === current.id && included.departure_date === null;
    if (!matching) paint();
    const timeout = setTimeout(() => request.abort(), 18000);
    try {
      const data = matching ? included : await api("/api/sessions/" + encodeURIComponent(state.session.session_id)
        + "/forecast?plan_id=" + encodeURIComponent(current.id), { signal: request.signal });
      if (data.plan_id !== current.id || data.departure_date !== current.date) throw new Error("different_plan");
      record.data = data;
    } catch {
      record.data = { status: "unavailable" };
    } finally {
      clearTimeout(timeout);
    }
    if (entry !== record || context()?.key !== current.key) return;
    paint();
    timer = setTimeout(() => update(true), 900000);
  }

  function choose(event) {
    const button = event.target.closest("button[data-option]");
    if (!button) return;
    const current = context();
    const choice = entry?.data?.options?.[Number(button.dataset.option)];
    if (!choice || !current || current.key !== entry.key || Date.now() >= entry.expires) return void update(true);
    if (current.saved && state.session.draft.length) return paint();
    $("#forecast-dialog").close();
    void preview(choice.parameters, current.saved ? undefined : state.session.draft[0]?.operation_id, choice);
  }
  function reschedule(event) {
    event.preventDefault();
    const current = context();
    const start = $("#forecast-date").value;
    if (!current || !start || !entry?.data?.base || current.key !== entry.key || current.saved && state.session.draft.length) return;
    if (current.date === start) {
      $("#forecast-date").focus();
      $("#forecast-title").textContent = "Choose a different departure date";
      return;
    }
    $("#forecast-dialog").close();
    void preview({ ...entry.data.base, departure_date: start }, current.saved ? undefined : state.session.draft[0]?.operation_id);
  }
  function timingForPreview() {
    const current = context();
    if (!current || current.saved) return "";
    return current.timing || (entry?.key === current.key ? timeCheck(entry.data) : "");
  }
  // Only dated forecasts use preferences to rank alternatives. Reuse an
  // undated plan's timing, including a matching request still in flight.
  function preferencesChanged() {
    return update(Boolean(context()?.date));
  }
  return { update, choose, reschedule, timingForPreview, preferencesChanged };
}
