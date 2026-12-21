// The checked offer is a snapshot. Comparing it never sends a turn or picks a route.
function line(parent, tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}

export function showTripOptionComparison(group, rows, zh, checked) {
  const say = (en, cn) => zh ? cn : en;
  const dayName = n => say("Day " + n, "第 " + n + " 天");
  const option = i => say("Option " + (i + 1), "方案 " + (i + 1));
  const time = n => {
    if (n < 60) return n + say(" min", "分钟");
    const hours = Math.floor(n / 60) + say("h", "小时");
    if (n % 60 === 0) return hours;
    return hours + say(" " + n % 60 + "m", n % 60 + "分");
  };
  const common = fn => {
    const value = fn(rows[0]);
    return rows.every(r => fn(r) === value) ? value : null;
  };
  const day = common(r => r.day);
  const totalLimit = common(r => r.item.parameters.day_time_limit);
  const driveLimit = common(r => r.item.parameters.day_drive_limit);
  const nights = rows[0].item.parameters.overnight_ids;
  const locked = nights?.length && rows.every(({item}) => item.days.length === nights.length + 1
    && nights.every((id, i) => id === item.parameters.overnight_ids?.[i]));

  const dialog = line(group, "dialog", "", "trip-options");
  dialog.lang = zh ? "zh-CN" : "en";
  const title = say("Compare options", "行程对比");
  dialog.setAttribute("aria-label", title);
  dialog.addEventListener("close", () => dialog.remove(), {once: true});
  const header = line(dialog, "header");
  const heading = line(header, "div");
  const departure = common(r => r.item.parameters.departure_date);
  const date = departure && day ? new Date(departure + "T00:00:00Z") : null;
  if (date) date.setUTCDate(date.getUTCDate() + day - 1);
  const stamp = date && Number.isFinite(date.getTime()) && date.toLocaleDateString(dialog.lang,
    { month: "short", day: "numeric", weekday: "short", timeZone: "UTC" });
  if (day) line(heading, "span", [dayName(day), stamp].filter(Boolean).join(" · "));
  line(heading, "h2", title);
  const close = line(header, "button", "", "icon-button");
  close.type = "button";
  close.setAttribute("aria-label", say("Close comparison", "关闭对比"));
  close.addEventListener("click", () => dialog.close());

  const body = line(dialog, "div", "", "trip-options-body");
  const limits = [totalLimit && say(time(totalLimit) + " for the day", "全天最多 " + time(totalLimit)),
    driveLimit && say(time(driveLimit) + " driving limit", "开车最多 " + time(driveLimit)),
    locked && say("Overnight stops unchanged", "每晚住宿地点不变")].filter(Boolean);
  if (limits.length) line(body, "div", limits.join(" · "), "trip-option-limits");

  // On very small screens a full name can be wider than a third of the table.
  // Keep the semantic column headers and show a full-width numbered key.
  if (rows.length === 3) {
    const names = line(body, "ol", "", "trip-option-key");
    names.setAttribute("aria-hidden", "true");
    rows.forEach(({item}) => line(names, "li", item.name));
  }
  const table = line(body, "table");
  const head = line(line(table, "thead"), "tr");
  line(head, "td");
  rows.forEach(({item, day: dayNumber, picked, match}, i) => {
    const col = line(head, "th");
    col.scope = "col";
    line(col, "span", [option(i), !day && dayName(dayNumber), picked && say("Your pick", "已选")].filter(Boolean).join(" · "));
    line(col, "div", item.name, "trip-option-name");
    if (item.moved_to) {
      line(col, "small", say("Move to ", "移到") + dayName(item.moved_to)
        + say(" · " + time(item.moved_active) + " that day", " · 当天共 " + time(item.moved_active)));
    } else if (item.previous_minutes) {
      line(col, "small", time(item.previous_minutes) + " → " + time(item.changed_minutes));
    }
    if (match) line(col, "small", match);
  });

  const metrics = line(table, "tbody");
  function metric(label, value, highlight = () => false) {
    const row = line(metrics, "tr");
    line(row, "th", label).scope = "row";
    for (const entry of rows) line(row, "td", value(entry), highlight(entry) ? "trip-option-saving" : "");
  }
  const drives = rows.map(r => r.item.drive);
  const least = Math.min(...drives);
  const spread = Math.max(...drives) - least;
  metric(say("Driving", "车程"), ({item}) => time(item.drive), r => day && spread && r.item.drive === least);
  metric(say("Visits", "参观"), r => time(r.visiting));
  metric(say("Day total", "全天用时"), r => time(r.item.active));
  if (totalLimit) metric(say("Time left", "剩余时间"), r => time(totalLimit - r.item.active));
  metric(say("Precip. chance", "降水概率"), ({item}) => (item.moved_to ? dayName(item.moved_to) + " · " : "")
    + (item.chance == null ? say("No forecast", "暂无预报") : item.chance + "%")
    + (item.issues?.length ? say(" · Rain possible", " · 注意降雨") : ""));
  if (rows.every(r => r.item.theme === "worship")) {
    for (const visit of rows[0].item.parameters.web_visits.filter(v => v.worship && v.worship.day !== day)) {
      const d = visit.worship.day;
      metric(dayName(d), r => r.item.parameters.web_visits.find(v => v.worship?.day === d)?.name || "—");
    }
  }

  // Delegate to the original card so preview replacement, eligibility and learning
  // have a single entry point, including after a session changes in another tab.
  const actions = line(line(table, "tfoot"), "tr");
  line(actions, "td");
  rows.forEach(({item, selected, action}, i) => {
    const label = selected ? say("In preview", "正在预览") : say("Preview", "预览");
    const open = line(line(actions, "td"), "button", label, selected ? "secondary" : "primary");
    open.type = "button";
    open.disabled = action.disabled;
    open.setAttribute("aria-label", label + " · " + option(i) + " · " + item.name);
    open.addEventListener("click", () => {
      dialog.close();
      action.click();
    });
  });
  if (day && spread) {
    const fast = option(drives.indexOf(least)), slow = option(drives.indexOf(least + spread));
    line(body, "div", say(fast + " means about " + time(spread) + " less driving than " + slow + ".",
      fast + " 比" + slow + " 少开约 " + time(spread) + "。"), "trip-option-difference");
  }

  const details = line(body, "details");
  line(details, "summary", say("All days & overnight stops", "查看每天的行程和住宿"));
  rows[0].item.days.forEach((_, i) => {
    const same = common(r => r.item.days[i]);
    line(details, "b", dayName(i + 1));
    if (same) line(details, "div", same);
    else rows.forEach(({item}, index) => line(details, "div", option(index) + " · " + item.days[i]));
  });
  line(body, "small", checked + say("Day totals include breaks and round up to whole minutes. Check opening hours, tickets and parking. Preview rechecks the route before you save.",
    "全天用时含休息，不足一分钟按一分钟计。请另核实开放时间、门票和停车。预览会重新验路，确认保存后才会修改行程。"));
  dialog.showModal();
}
