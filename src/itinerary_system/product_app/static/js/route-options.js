// Display only the server-checked choices. The shared preview action rechecks
// the parent and revision at click time and never accepts a plan.
export function appendRouteCards(group, offer, selected, chosen, zh, line, duration, previewButton) {
  const say = (en, cn) => zh ? cn : en;
  const cards = offer.alternatives;
  const least = Math.min(...cards.map(card => card.drive));
  const most = Math.max(...cards.map(card => card.added.length));
  for (const [index, item] of cards.entries()) {
    const card = document.createElement("div");
    card.className = "indoor-option" + (index === chosen || (!Number.isInteger(chosen) && item === selected) ? " picked" : "");
    const labels = [say("Route ", "方案 ") + (index + 1)];
    if (index === chosen) labels.push(say("Your pick", "你选的路线"));
    if (item.drive === least && cards.some(other => other.drive > least)) labels.push(say("Least driving", "开车最少"));
    if (item.added.length === most && most > 1) labels.push(say("Two extra stops", "多去两站"));
    if (index === 0 && offer.personalized && cards.length > 1) labels.push(say("Based on your choices", "参考之前的选择"));
    line(card, "small", labels.join(" · "));
    const stops = item.added.map((name, i) => {
      const d = item.parameters.visit_days[item.added_ids[i]];
      return say("Day " + d, "第 " + d + " 天") + " · " + name;
    });
    stops.forEach(stop => line(card, "strong", stop));
    const delta = item.drive - offer.drive;
    const diff = !delta ? say("Same drive time", "车程不变") : zh
      ? (delta > 0 ? "比当前行程多开 " : "比当前行程少开 ") + duration(Math.abs(delta))
      : duration(Math.abs(delta)) + (delta > 0 ? " more" : " less") + " than your current trip";
    line(card, "p", duration(item.drive) + say(" driving in total · ", " 总车程 · ") + diff);
    if (item.days.length > 1 && !item.changed_nights.length) line(card, "p", say("Same overnight stays", "住宿不变"));
    for (const night of item.changed_nights) line(card, "p", say("Night ", "住宿第 ") + (zh ? night.replace(" · ", " 晚 · ") : night));
    const days = document.createElement("details");
    line(days, "summary", say("All days & stays", "查看每日行程与住宿"));
    item.days.forEach((text, i) => line(days, "p", say("Day " + (i + 1), "第 " + (i + 1) + " 天") + " · " + text));
    const action = previewButton(item, item.added_ids[0], item.added[0]);
    action.setAttribute("aria-label", action.textContent + " · " + labels[0] + " · " + item.added.join(" + "));
    card.append(action, days);
    group.append(card);
  }
}

export function routeTransition(session, message) {
  const shell = document.querySelector(".desktop-shell");
  // The mobile chat dialog independently manages the shell's inert state.
  // Freeze only its interactive children so closing chat cannot strand it.
  const frozen = [];
  const status = document.createElement("div");
  status.className = "route-transition";
  status.setAttribute("role", "status");
  status.textContent = message;
  return {
    session,
    hold() {
      if (status.isConnected) return;
      for (const child of shell.children) {
        if (child.inert) continue;
        child.inert = true;
        frozen.push(child);
      }
      shell.before(status);
    },
    release() {
      if (!status.isConnected) return false;
      status.remove();
      for (const child of frozen.splice(0)) child.inert = false;
      return true;
    },
  };
}
