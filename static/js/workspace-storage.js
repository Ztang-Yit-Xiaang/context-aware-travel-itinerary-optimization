// Keep the workspace across browser restarts; unfinished actions belong to one session.
export function createWorkspaceStorage({persistent, tab, sessionKey, scopedKeys = [], accountScope = () => ""}) {
  const read = (storage, key) => { try { return storage.getItem(key); } catch { return null; } };
  const accountKey = key => {
    const account = accountScope();
    return account === null ? null : account ? `${key}:account:${account}` : key;
  };
  const owner = () => {
    const key = accountKey(sessionKey);
    try { return key && JSON.parse(read(tab, key) || read(persistent, key) || "null")?.session_id; }
    catch { return null; }
  };
  const scoped = key => scopedKeys.includes(key) ? `${accountKey(key)}:${owner() || "unbound"}` : accountKey(key);
  return {
    getItem(key) {
      const tabKey = accountKey(key);
      if (tabKey === null) return null;
      const target = scoped(key);
      const local = read(tab, target);
      if (local !== null) {
        // Import a tab from the older storage format only once. A read in an
        // older tab must never roll back a newer workspace's resume link.
        if (key === sessionKey && read(persistent, target) === null) {
          try { persistent.setItem(target, local); } catch { /* Tab-only storage. */ }
        }
        return local;
      }
      const value = read(persistent, target);
      if (scopedKeys.includes(key)) {
        const legacy = read(tab, tabKey);
        if (legacy !== null && owner()) {
          try {
            if (value === null) this.setItem(key, legacy);
            tab.removeItem(tabKey);
          } catch { /* Retain the only copy if migration failed. */ }
          return value ?? legacy;
        }
      }
      if (key === sessionKey && value !== null) {
        try { tab.setItem(tabKey, value); } catch { /* Persistent storage is still available. */ }
      }
      return value;
    },
    setItem(key, value) {
      const tabKey = accountKey(key);
      if (tabKey === null) throw new Error("Sign in before editing a workspace.");
      if (key === sessionKey && read(tab, tabKey)) {
        // Associate any older unscoped journal with its original owner first.
        for (const item of scopedKeys) this.getItem(item);
      }
      const target = scoped(key);
      let saved = false;
      try { persistent.setItem(target, value); saved = true; } catch { /* Try tab storage. */ }
      try { tab.setItem(target, value); saved = true; } catch { /* Persistent storage may be available. */ }
      if (!saved) throw new Error("Workspace storage is unavailable. Enable browser storage before editing.");
    },
    removeItem(key) {
      const tabKey = accountKey(key);
      if (tabKey === null) return;
      const target = scoped(key);
      // Closing an older workspace must not remove another tab's newer resume link.
      // One blocked storage must not stop the other from clearing (callers reset state after this).
      if (key !== sessionKey || read(persistent, tabKey) === read(tab, tabKey)) {
        try { persistent.removeItem(target); } catch { /* Tab storage is still cleared. */ }
      }
      try {
        tab.removeItem(target);
        if (scopedKeys.includes(key)) tab.removeItem(tabKey);
      } catch { /* Persistent storage was already cleared. */ }
    },
  };
}

export function restoreInterestPreferences(storage, key) {
  const defaults = {enabled: true, radiusKm: 5, naturePreference: 0, massLevel: 0.8, searchArea: "visitor_area"};
  try {
    const saved = JSON.parse(storage.getItem(key) || "null");
    if (!saved || typeof saved.enabled !== "boolean" || !Number.isInteger(saved.radiusKm) || saved.radiusKm < 1 || saved.radiusKm > 25
        || ![-1, 0, 1].includes(saved.naturePreference) || ![0.5, 0.8, 0.95].includes(saved.massLevel)
        || !["visitor_area", "itinerary_pin"].includes(saved.searchArea)) return defaults;
    return {...defaults, ...Object.fromEntries(Object.keys(defaults).map(key => [key, saved[key]]))};
  } catch { return defaults; }
}
