import fs from "node:fs";
import path from "node:path";

const dataDir = path.resolve(process.cwd(), "data");
const stateFile = path.join(dataDir, "state.json");
const tempFile = path.join(dataDir, "state.json.tmp");

function defaultState() {
  return {
    meta: {
      lastRunAtIso: null,
      runs: 0,
      lastFetchedCount: 0,
      lastFetchError: null,
      providerStatus: [],
      lastNotificationError: null
    },
    settings: {
      preset: null
    },
    events: {},
    marketAlertState: {},
    alerts: []
  };
}

function ensure() {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(stateFile)) {
    fs.writeFileSync(stateFile, JSON.stringify(defaultState(), null, 2));
  }
}

export function loadState() {
  ensure();
  const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const base = defaultState();

  return {
    ...base,
    ...parsed,
    meta: {
      ...base.meta,
      ...(parsed.meta || {})
    },
    settings: {
      ...base.settings,
      ...(parsed.settings || {})
    },
    events: parsed.events || {},
    marketAlertState: parsed.marketAlertState || {},
    alerts: Array.isArray(parsed.alerts) ? parsed.alerts : []
  };
}

export function saveState(state) {
  ensure();
  fs.writeFileSync(tempFile, JSON.stringify(state, null, 2));
  fs.renameSync(tempFile, stateFile);
}

export function appendAlert(state, alert) {
  state.alerts.unshift(alert);
  if (state.alerts.length > 1000) {
    state.alerts = state.alerts.slice(0, 1000);
  }
}

export function pruneEvents(state, now, retainHours = 72) {
  const cutoff = now.getTime() - retainHours * 3600000;
  for (const [key, event] of Object.entries(state.events)) {
    if (!event?.startsAtIso) {
      delete state.events[key];
      continue;
    }
    const startsAtMs = new Date(event.startsAtIso).getTime();
    if (!Number.isFinite(startsAtMs) || startsAtMs < cutoff) {
      delete state.events[key];
    }
  }
}
