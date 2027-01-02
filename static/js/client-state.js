import { workspaceAccountScope } from "./deployment-client.js?v=d2846dd442663407";
import { createWorkspaceStorage } from "./workspace-storage.js?v=d2846dd442663407";

const SKIP_HISTORY = "Skip past preferences for this trip.\n";

// One live session owns its revision, draft, proposal and accepted plan pointer.
// Keep UI selections and outstanding work here, never on the persisted session.
function createClientState() {
  return {
    clientBuildId: "",
    buildRecovery: null,
    health: null,
    mapConfig: null,
    workspace: null,
    session: null,
    token: null,
    undoPending: false,
    workspaceConflict: null,
    workspaceSyncPending: false,
    sessionRecoveryNotice: null,
    mutationRecovery: { status: "idle", blocked: false, message: "" },
    registry: null,
    route: "/app/itinerary",
    pendingSelection: null,
    interestRefreshRunning: false,
    workspaceChannel: null,
    workspaceCheck: null,
    navigationRevision: 0,
    tripPreviewPlanId: null,
    acknowledgedPreviewPlanId: null,
    mapInteraction: {
      mode: "select",
      selectionKind: null,
      selectedStopPlanId: null,
      selectedRouteLeg: null,
      selectedWaypointId: null,
      exploratoryPin: null,
      placeSearch: null,
      snapPreview: null,
      snapState: "idle",
    },
    poiDiscovery: {
      generation: 0,
      status: "idle",
      response: null,
      selectedCandidateId: null,
      replacementTargetId: null,
      showLayer: true,
      role: "",
      maxDetourMinutes: 60,
      limit: 5,
      error: null,
    },
    interestRegions: {
      enabled: false, status: "idle", response: null, error: null,
      naturePreference: 0, massLevel: 0.8, selectedId: null, generation: 0, controller: null, queuedRefresh: null,
      placeSearch: "", placeScope: "all", radiusKm: 5, focusStopId: null, searchArea: "visitor_area",
    },
    typedImpact: {
      request: null,
      status: "idle",
      response: null,
      error: null,
    },
    previewRuntime: {
      epoch: 0,
      status: "PARENT_RENDERED",
      requestId: null,
    },
  };
}

const state = createClientState();

const SESSION_STORAGE_KEY = "itinerary-repair-copilot.session.v1";
const PENDING_MUTATION_KEY = "itinerary-repair-copilot.pending-mutation.v1";
const PENDING_INPUT_KEY = "itinerary-repair-copilot.pending-input.v1";
const PENDING_MESSAGE_KEY = "itinerary-repair-copilot.pending-message.v1";

// Reading window.localStorage throws when a browser blocks site data; without this guard the
// module stops before startup can show anything. The storage wrapper treats null as unavailable.
const browserStorage = name => { try { return window[name]; } catch { return null; } };
const workspaceStorage = createWorkspaceStorage({
  persistent: browserStorage("localStorage"), tab: browserStorage("sessionStorage"), sessionKey: SESSION_STORAGE_KEY,
  scopedKeys: [PENDING_MUTATION_KEY, PENDING_INPUT_KEY, PENDING_MESSAGE_KEY],
  accountScope: workspaceAccountScope,
});

function normalizeRoute(path) {
  if (path === "/app" || path === "/app/") return "/app/itinerary";
  const allowed = ["/app/itinerary", "/app/map", "/app/repairs", "/app/compare", "/app/evidence"];
  return allowed.includes(path) ? path : "/app/itinerary";
}

export {
  createClientState, SKIP_HISTORY, state, SESSION_STORAGE_KEY, PENDING_MUTATION_KEY, PENDING_INPUT_KEY,
  PENDING_MESSAGE_KEY, workspaceStorage, normalizeRoute,
};
