import { declarations } from "./client-source.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { invalidateMapReadiness, retainedOverview } from "../../src/itinerary_system/product_app/static/js/map-controller-v2.js";

const root = new URL("../../src/itinerary_system/product_app/static/js/", import.meta.url);
const source = name => readFileSync(new URL(name, root), "utf8");
function section(text, start, end) {
  const from = text.indexOf(start), to = end ? text.indexOf(end, from + start.length) : text.length;
  assert.ok(from >= 0 && to > from);
  return text.slice(from, to).replaceAll("export function", "function").replaceAll("export async function", "async function");
}
const load = (text, name, deps) => new Function(...Object.keys(deps), `${text}\nreturn ${name};`)(...Object.values(deps));
const camera = { center: [-121.89, 36.25], zoom: 12, bearing: 0, pitch: 0 };

// Exercise the pinned vendor's real Mercator projection and Camera.panBy without
// creating a Map, DOM, canvas, worker, provider, or browser. Internal names are
// pinned deliberately: a vendor update must review this sign/geometry contract.
const vendorSource = readFileSync(new URL("../vendor/maplibre-gl.js", root), "utf8");
const cameraMarker = "let ds=class extends Qr";
assert.equal(vendorSource.split(cameraMarker).length, 2, "Review camera internals when changing the vendor pin");
const vendorContext = {console,URL,Blob,TextDecoder,TextEncoder,performance,setTimeout,clearTimeout};
runInNewContext(vendorSource.replace(cameraMarker,
  "globalThis.__cameraInternals={Transform:Xt,Helper:Jt,Camera:Qr};" + cameraMarker), vendorContext);
const vendor = vendorContext.maplibregl, pinned = vendorContext.__cameraInternals;
assert.equal(vendor.getVersion(), "5.24.0");
function pinnedTransform(view, width, height) {
  const transform = new pinned.Transform();
  transform.resize(width,height);
  transform.setZoom(view.zoom);
  transform.setCenter(new vendor.LngLat(...view.center));
  transform.setBearing(view.bearing); transform.setPitch(view.pitch);
  return transform;
}

test("the local archive covers the actual fitted canvas around the day, including preview controls", () => {
  const header = {minLon:-123, minLat:33.5, maxLon:-117.5, maxLat:38.5, maxZoom:15};
  const coast = [-122.485013, 36.599796, -121.765081, 37.83604];
  for (const [bounds, width, height, padding] of [
    [coast, 1418, 654, {top:54, left:54, right:54, bottom:150}],
    [coast, 706, 704, 54],
    [[-122.48,37.6,-119.5,37.8], 215, 560, 26],
  ]) {
    const view = new pinned.Camera(pinnedTransform(camera,width,height), new pinned.Helper(), {bearingSnap:0,zoomSnap:0});
    const options = {padding, maxZoom:13};
    const fit = view.cameraForBounds(bounds, options);
    const transform = pinnedTransform({...camera, zoom:fit.zoom, center:fit.center.toArray()},width,height);
    const viewport = transform.getBounds().toArray().flat();
    const retained = retainedOverview(bounds, header, viewport);
    assert.throws(() => retainedOverview(bounds, header, viewport.slice(1)), /bounds/);
    const [west,south,east,north] = retained.bounds;
    for (const [x,y] of [[0,0],[width,height]]) {
      const {lng, lat} = transform.screenPointToLocation(new vendor.Point(x,y));
      assert.ok(west <= lng && lng <= east && south <= lat && lat <= north,
        `missing ${lng},${lat} at ${width} × ${height} from ${retained.bounds}`);
    }
    if (width === 706) assert.equal(retained.maxzoom, 6, "keep finer tiles where they cover the map");
  }
});

function controllerHarness({ point = null, pose = camera, width = 800, height = 600, initialSample = true, noExposureDependencies = false, localStyle } = {}) {
  const box = { left: 100, top: 150, width, height }, observers = [], frames = new Map(), statuses = [];
  let frameId = 0, lastMap, blocked = false, readyTiles = true;
  const scrollListeners = new Set(), observed = new Set();
  const rootScroll={scrollLeft:0,scrollTop:0},workspace={scrollLeft:0,scrollTop:0},stage={scrollLeft:0,scrollTop:0};
  const container = { dataset: {}, isConnected: true, clientWidth: width, clientHeight: height,
    closest:()=>{assert.equal(noExposureDependencies,false,"No closest dependency without selected coordinates");return workspace;},parentElement:stage,
    getBoundingClientRect: () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height }) };
  const location = point ? pinnedTransform(pose,width,height).screenPointToLocation(new vendor.Point(point.x,point.y)) : null;
  const stop = location ? {type:"Feature", properties:{stop_id:"selected", plan_id:"parent"},
    geometry:{type:"Point", coordinates:[location.lng,location.lat]}} : null;
  class FakeMap {
    constructor(options) { this.options = options; this.events = new Map(); this.fits = 0; this.pans = [];
      this.view = options.center ? {center:[...options.center],zoom:options.zoom,bearing:options.bearing,pitch:options.pitch}
        : { ...camera, center:[...camera.center], zoom:6 };
      this.transformWidth = container.clientWidth; this.transformHeight = container.clientHeight;
      this.moving = false; this.canvas = { setAttribute() {} }; lastMap = this; }
    on(name, ...args) { this.listen(name, args.at(-1), false); }
    once(name, callback) { this.listen(name, callback, true); }
    listen(name, callback, once) { this.events.set(name, [...(this.events.get(name) || []), { callback, once }]); }
    emit(name, event = {}) { const rows = this.events.get(name) || []; this.events.set(name, rows.filter(r => !r.once)); rows.forEach(r => r.callback(event)); }
    getCenter() { assert.equal(noExposureDependencies,false,"No camera read without selected coordinates");return { lng: this.view.center[0], lat: this.view.center[1] }; }
    getZoom() { return this.view.zoom; } getBearing() { return this.view.bearing; } getPitch() { return this.view.pitch; }
    getCanvasContainer() { return { addEventListener() {} }; }
    getCanvas() { return this.canvas; }
    isMoving() { return this.moving; }
    project(coordinate) {
      return pinnedTransform(this.view,this.transformWidth,this.transformHeight)
        .locationToScreenPoint(new vendor.LngLat(...coordinate));
    }
    queryRenderedFeatures() { return stop ? [stop] : []; }
    addSource() {} addLayer() {} triggerRepaint() {}
    resize() { this.transformWidth = container.clientWidth; this.transformHeight = container.clientHeight; }
    panBy(offset, options) {
      this.pans.push({offset:[...offset],options:{...options}});
      const transform=pinnedTransform(this.view,this.transformWidth,this.transformHeight);
      const actualCamera=new pinned.Camera(transform,new pinned.Helper(),{bearingSnap:0,zoomSnap:0});
      for(const type of ["movestart","move","moveend"])actualCamera.on(type,()=>{
        this.view={center:[transform.center.lng,transform.center.lat],zoom:transform.zoom,bearing:transform.bearing,pitch:transform.pitch};
        this.emit(type);
      });
      actualCamera.panBy(offset,{...options,animate:false});
    }
    fitBounds() { this.fits += 1; this.view.zoom = 6; }
    remove() { this.emit("remove"); }
  }
  const noop = () => {}, empty = () => ({ features: [] });
  const create = load(section(source("map-controller-v2.js"), "export function createGeographicMapController(", "/** Link two pane-owned controllers"), "createGeographicMapController", {
    window: { maplibregl: { Map: FakeMap }, addEventListener() {}, removeEventListener() {} },
    document: new Proxy({ elementFromPoint: (x,y) => !blocked && x >= box.left && x <= box.left + box.width
      && y >= box.top && y <= box.top + box.height ? lastMap?.canvas : null,
      scrollingElement:rootScroll,
      addEventListener:(_type,listener)=>scrollListeners.add(listener),removeEventListener:(_type,listener)=>scrollListeners.delete(listener) },
      {get:(target,key)=>{assert.equal(noExposureDependencies,false,"No exposure DOM dependency without selected coordinates");return Reflect.get(target,key);}}),
    ResizeObserver: class {
      constructor(callback) { observers.push(callback); }
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: id => frames.delete(id),
    selectVisiblePlans: () => ({ original: { plan_id: "parent" }, plans: [{ plan_id: "parent" }] }),
    collectFeatureCollection: (_plans,field) => ({features:field === "stops" && stop ? [stop] : []}),
    deriveRouteAnchors: empty, resolveGapMarkers: () => ({ descriptions: [] }),
    exploratoryPinFeature: empty, draftRouteFeatureCollection: empty, poiCandidateFeatureCollections: empty,
    validateDraftWaypoint: noop, textFallbackFor: empty,
    diagnosticsFor: async () => ({ activePlanId: "parent", activePlanContentHash: "hash", activeGeometryHash:"geometry", activeMarkerIds:stop ? ["selected"] : [],gapCount: 0 }),
    loadMapRuntime: async () => ({}), boundsForDay: () => null, boundsForPlans: () => [-122, 36, -121, 37],
    styleForRetainedCoverage: localStyle || (async () => ({ style: {}, overview: false })), validateBounds: Array.isArray,
    invalidateMapReadiness, hideVisualCanvas: noop, canvasViewportCoverage: () => 1,
    mapTileReadiness: () => ({ tilesLoaded: readyTiles, tileCoverageRatio: readyTiles ? 1 : 0.9 }),
    addInterestAreaLayers: noop, addInterestPointLayers: noop, addRouteLayers: noop,
    addDraftRouteLayers: noop, addPointLayers: noop, addPoiCandidateLayers: noop, addDraftWaypointMarkers: () => [],
    isPosition: v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite), isFiniteNumber: Number.isFinite,
  });
  const controller = create({ container, paneId: localStyle ? "workspace-map" : undefined, mapConfig: {}, onStatus: status => statuses.push(status) });
  const flush = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); };
  const notify = (nextWidth = 600, nextHeight = box.height, { nativeFirst = false } = {}) => {
    box.width = nextWidth; box.height = nextHeight; container.clientWidth = nextWidth; container.clientHeight = nextHeight;
    if (nativeFirst) { lastMap.resize(); lastMap.emit("move"); lastMap.emit("moveend"); lastMap.emit("idle"); }
    observers.at(-1)();
  };
  return { container, controller, statuses, stop, box, flush, notify, currentMap: () => lastMap,
    rootScroll,workspace,observed,
    resizeCard: target => { observers.at(-1)([{target}]); flush(); },
    ancestorScroll:()=>scrollListeners.forEach(listener=>listener({target:{contains:element=>element===container}})),
    setBlocked: value => { blocked = value; }, setTiles: value => { readyTiles = value; },
    render: async (initialCamera = point ? pose : undefined, patch = {}) => {
      const map = await controller.render({ geography: {}, activePlanId: "parent", initialCamera,
        ...(stop ? {selectedStopId:"selected"} : {}), ...patch });
      assert.ok(map, JSON.stringify(statuses)); map.emit("load"); map.emit("idle");
      if(initialSample){observers.at(-1)();flush();map.emit("idle");}return map;
    },
    resize: (nextWidth, nextHeight, options) => { notify(nextWidth, nextHeight, options); flush(); } };
}

test("expanding an app-fitted day requests wider retained tiles and still waits for coverage", async () => {
  const views = [];
  const expanded = [-124.57,36,-119.65,37.98];
  const h = controllerHarness({width:706, height:704, localStyle: async (_url, _base, _bounds, viewport) => {
    views.push(viewport);
    const bounds = viewport ? [-135,22,-112.5,41] : [-123.75,32,-112.5,41];
    return {style:{sources:{local:{bounds}}}, archiveBounds:[bounds], overview:true};
  }});
  const first = await h.render();
  first.getBounds = () => ({toArray: () => [expanded.slice(0,2), expanded.slice(2)]});
  h.resize(1418,654);
  h.setTiles(false);
  first.emit("idle");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(views, [null, expanded]);
  const next = h.currentMap();
  assert.notEqual(next, first);
  next.getBounds = first.getBounds;
  next.emit("load");
  next.emit("idle");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(views.length, 2, "an actual gap inside the archive must not trigger another refit");
  h.setTiles(true);
  first.emit("idle");
  assert.notEqual(h.container.dataset.mapReady, "true", "the old map cannot acknowledge this preview");
  next.emit("idle");
  assert.equal(h.container.dataset.mapReady, "true");
  assert.equal(h.container.dataset.renderedGeometryHash, "geometry");

  next.view = structuredClone(camera);
  next.getBounds = () => ({toArray: () => [[-140,36],[-139,37]]});
  h.setTiles(false);
  next.emit("idle");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(views.length, 2, "never reset the traveler's own zoom to repair coverage");
  assert.notEqual(h.container.dataset.mapReady, "true");
  h.controller.dispose();
});

test("a day fitted by the app refits on a phone and waits for fresh tile coverage", async () => {
  const h = controllerHarness({width:750, height:630, initialSample:true});
  const map = await h.render();
  const fits = map.fits;
  h.resize(348, 390, {nativeFirst:true});
  assert.equal(map.fits, fits+1);
  assert.notEqual(h.container.dataset.mapReady, "true");
  h.setTiles(false); map.emit("idle");
  assert.notEqual(h.container.dataset.mapReady, "true");
  h.setTiles(true); map.emit("idle");
  assert.equal(h.container.dataset.mapReady, "true");
  map.view = structuredClone(camera);
  h.resize(750, 630);
  assert.equal(map.fits, fits+1);
  assert.deepEqual(map.view, camera);
});

test("resizing a zoomed editor preserves the camera and still revalidates readiness", async () => {
  const h = controllerHarness(), map = await h.render();
  map.view = structuredClone(camera);
  const fits = map.fits;
  h.resize();
  assert.deepEqual(map.view, camera);
  assert.equal(map.fits, fits);
  assert.notEqual(h.container.dataset.mapReady, "true");
  map.emit("idle"); assert.equal(h.container.dataset.mapReady, "true");
});

test("a retained camera is installed before drawing and is not overwritten on load", async () => {
  const h = controllerHarness(), map = await h.render(camera);
  assert.deepEqual(map.options.center, camera.center);
  assert.equal(map.options.zoom, camera.zoom);
  assert.equal(map.options.bounds, undefined);
  assert.equal(map.fits, 0);
  assert.deepEqual(map.view, camera);
});

function adapterHarness() {
  const controllers = [];
  const code = section(source("map.js"), "let activeController", "\nconst CONFIRMED_PARAMETER_KEYS")
    + section(source("map.js"), "function activePlanId(");
  const api = load(code + "\nconst api = {renderGeographicMap, disposeGeographicMap};", "api", {
    createGeographicMapController: () => {
      const controller = { view: structuredClone(camera), camera() { return structuredClone(this.view); },
        dispose() {}, render: async args => args };
      controllers.push(controller); return controller;
    },
  });
  const geography = { plans: [{ plan_id: "parent", content_hash: "hash", role: "original" }] };
  return { ...api, geography, controllers, render: patch => api.renderGeographicMap({ geography, selectedDay: 5, ...patch }) };
}

test("same-day edit rerenders retain the live camera; new day, plan hash and interest focus refit", async () => {
  const h = adapterHarness();
  await h.render();
  assert.deepEqual((await h.render({ interactionMode: "edit" })).initialCamera, camera);
  assert.equal((await h.render({ selectedDay: 6 })).initialCamera, null);
  assert.deepEqual((await h.render({ selectedDay: 6 })).initialCamera, camera);
  h.geography.plans[0].content_hash = "changed";
  assert.equal((await h.render({ selectedDay: 6 })).initialCamera, null);
  assert.equal((await h.render({ selectedDay: 6, selectedInterestId: "new-place" })).initialCamera, null);
  h.disposeGeographicMap();
  assert.equal((await h.render({ selectedDay: 6, selectedInterestId: "new-place" })).initialCamera, null);
});

test("a second render during a day change cannot reuse the previous day's camera", async () => {
  const h = adapterHarness();
  await h.render();
  const controller = h.controllers[0];
  const { render } = controller;
  let release;
  controller.render = args => new Promise(resolve => { release = () => resolve(args); });
  const first = h.render({ selectedDay: 4 });
  controller.render = render;
  // Starting the nearby lookup rerenders before the Day 4 map has fitted.
  const loading = await h.render({ selectedDay: 4, interestViewContext: { stop_id: "park" } });
  release();
  await first;
  assert.equal(loading.initialCamera, null);
  const adjusted = { ...camera, center: [-118.96, 36.75] };
  controller.view = adjusted;
  assert.deepEqual((await h.render({ selectedDay: 4 })).initialCamera, adjusted);
});

test("rapid same-view rerenders retain the camera while an intermediate controller is loading", async () => {
  const h = adapterHarness();
  assert.equal((await h.render()).initialCamera, null);
  assert.deepEqual((await h.render()).initialCamera, camera);
  h.controllers.at(-1).view = null;
  assert.deepEqual((await h.render()).initialCamera, camera);
  const moved = { ...camera, center: [-120.5, 37], zoom: 13 };
  h.controllers.at(-1).view = moved;
  assert.deepEqual((await h.render()).initialCamera, moved);
  h.controllers.at(-1).view = null;
  assert.deepEqual((await h.render()).initialCamera, moved);
});

test("same-context interest loading and refresh retain user zoom without displaying stale estimates", async () => {
  const h = adapterHarness();
  const context = { stop_id: "griffith", radius_km: 5, area_mode: "visitor_area" };
  const response = { exploration_plan_id: "parent", exploration_plan_content_hash: "hash",
    context: { day: 5 }, search_context: context };
  await h.render({ interestViewContext: context, interestRegions: response });
  const zoomed = { ...camera, center: [-118.3, 34.1], zoom: 14 };
  h.controllers.at(-1).view = zoomed;
  const clearing = await h.render({interestViewContext: {...context, stop_id: null}, interestRegions: null});
  assert.deepEqual(clearing.initialCamera, zoomed, "staging an edit must not zoom out before the next nearby lookup");
  assert.equal(clearing.interestRegions, null);
  h.controllers.at(-1).view = zoomed;
  const loading = await h.render({ interestViewContext: context, interestRegions: null });
  assert.deepEqual(loading.initialCamera, zoomed);
  assert.equal(loading.interestRegions, null, "loading must not display the old estimate");
  h.controllers.at(-1).view = null;
  const refreshed = await h.render({ interestViewContext: context, interestRegions: response });
  assert.deepEqual(refreshed.initialCamera, zoomed);
  h.controllers.at(-1).view = zoomed;
  assert.deepEqual((await h.render({ interestViewContext: context, interestRegions: null })).initialCamera, zoomed);
  assert.equal((await h.render({ interestViewContext: null, interestRegions: null })).initialCamera, null);
});

test("a first interest result and a changed search still fit their new extent", async () => {
  const h = adapterHarness();
  const context = { stop_id: "griffith", radius_km: 5, area_mode: "visitor_area" };
  const response = { exploration_plan_id: "parent", exploration_plan_content_hash: "hash",
    context: { day: 5 }, search_context: context };
  await h.render();
  await h.render({ interestViewContext: context });
  assert.equal((await h.render({ interestViewContext: context, interestRegions: response })).initialCamera, null);
  const changed = { ...context, radius_km: 10 };
  await h.render({ interestViewContext: changed });
  assert.equal((await h.render({ interestViewContext: changed,
    interestRegions: { ...response, search_context: changed } })).initialCamera, null);
});

test("a retained fallback is cleared at day, plan, focus, and external disposal boundaries", async () => {
  const changes = [
    () => ({ selectedDay: 6 }),
    h => { h.geography.plans[0].content_hash = "changed"; return {}; },
    h => { h.geography.plans.push({ plan_id: "other", content_hash: "other-hash" });
      return { selectedAlternativeId: "other" }; },
    () => ({ selectedInterestId: "new-place" }),
    () => ({ interestRegions: { exploration_plan_id: "parent", exploration_plan_content_hash: "hash", context: { day: 5 } } }),
    h => { h.disposeGeographicMap(); return {}; },
  ];
  for (const change of changes) {
    const h = adapterHarness();
    await h.render();
    await h.render();
    h.controllers.at(-1).view = null;
    const patch = change(h);
    assert.equal((await h.render(patch)).initialCamera, null);
    h.controllers.at(-1).view = null;
    assert.equal((await h.render(patch)).initialCamera, null);
  }
});

function refreshHarness({ changed = false, failure = false } = {}) {
  const session = { session_id: "session", trip_id: "trip", run_id: "run", revision: 1,
    accepted_plan_id: "parent", conversation_id: "conversation" };
  const state = { session, mutationRecovery: { blocked: false }, workspaceConflict: null, workspaceSyncPending: false,
    previewRuntime: { epoch: 0, status: "PREVIEW_RENDERED" }, mapInteraction: {} };
  let renders = 0, installs = 0;
  const refresh = load(declarations("workspace-sync", "refreshStaleWorkspace"), "refreshStaleWorkspace", {
    state, workspaceNoticeEpoch: 0,
    renderAll: () => { renders += 1; }, copilot: { previewStateChanged() {}, async restore() {} },
    api: async () => { if (failure) throw new Error("offline"); return { session: { ...session, revision: changed ? 2 : 1 }, workspace: {}, registry: {} }; },
    installDraftMutationSession: value => { installs += 1; state.session = value; },
    syncPreviewRuntimeFromSession() {}, resetPoiDiscovery() {}, selectedDraftWaypoint() {},
    loadDraftImpactPreview: async () => {}, toast() {},
  });
  return { state, run: () => refresh(null, true), counts: () => ({ renders, installs }) };
}

test("a background check with unchanged session does not rebuild the editing map", async () => {
  const h = refreshHarness(); await h.run();
  assert.deepEqual(h.counts(), { renders: 0, installs: 0 });
  assert.equal(h.state.previewRuntime.status, "PREVIEW_RENDERED");
});

test("real external changes and failed checks still protect the editor", async () => {
  const changed = refreshHarness({ changed: true }); await changed.run();
  assert.equal(changed.state.session.revision, 2);
  assert.equal(changed.counts().installs, 1); assert.ok(changed.counts().renders > 0);
  const failed = refreshHarness({ failure: true }); await failed.run();
  assert.equal(failed.state.workspaceSyncPending, true);
  assert.equal(failed.state.previewRuntime.status, "PREVIEW_FAILED");
});

test("the adapter forwards the exact selected stop without making selection a camera refit key", async () => {
  const h = adapterHarness();
  assert.equal((await h.render({selectedStopId:"first"})).selectedStopId,"first");
  const second = await h.render({selectedStopId:"second"});
  assert.equal(second.selectedStopId,"second"); assert.deepEqual(second.initialCamera,camera);
});

const close = (actual, expected) => assert.ok(Math.abs(actual-expected)<1e-7, `${actual} != ${expected}`);
for (const nativeFirst of [false,true]) test(`a previously visible selected stop gets only the necessary horizontal resize pan (native first=${nativeFirst})`, async () => {
  // Captured preflight5 sizes/projection: 613 -> 483 makes x=60.0500844453 become -4.9499155547.
  const pose = {center:[-120.419549,36.68082279],zoom:6.86912251416,bearing:0,pitch:0};
  const h = controllerHarness({point:{x:60.0500844453,y:316.5014645541},width:613,height:505,pose});
  const map = await h.render(), before = structuredClone(map.view), fits = map.fits;
  h.resize(483,505,{nativeFirst});
  assert.equal(map.pans.length,1); close(map.pans[0].offset[0],-20.9499155547); close(map.pans[0].offset[1],0);
  close(map.project(h.stop.geometry.coordinates).x,16);
  close(map.project(h.stop.geometry.coordinates).y,316.5014645541);
  assert.deepEqual(map.pans[0].options,{duration:0}); assert.equal(map.fits,fits);
  for(const key of ["zoom","bearing","pitch"]) assert.equal(map.view[key],before[key]);
  assert.notEqual(h.container.dataset.mapReady,"true");
  h.setTiles(false); map.emit("idle"); assert.notEqual(h.container.dataset.mapReady,"true");
  h.setTiles(true); map.emit("idle"); assert.equal(h.container.dataset.mapReady,"true");
});

for (const [point,size,expected] of [
  [{x:740,y:300},[600,600],[584,300]],
  [{x:400,y:60},[800,400],[400,16]],
  [{x:400,y:540},[800,400],[400,384]],
  [{x:60,y:60},[600,400],[16,16]],
]) test(`resize correction clamps only the newly clipped axes: ${JSON.stringify(point)}`,async()=>{
  const pose={...camera,bearing:27,pitch:0}; const h=controllerHarness({point,pose});
  const map=await h.render(), before=structuredClone(map.view);
  h.resize(...size); assert.equal(map.pans.length,1);
  const actual=map.project(h.stop.geometry.coordinates); close(actual.x,expected[0]);close(actual.y,expected[1]);
  for(const key of ["zoom","bearing","pitch"])assert.equal(map.view[key],before[key]);
});

for(const point of [{x:400,y:300},{x:60.5,y:300},{x:-30,y:300},{x:400,y:-30}])
test(`in-bounds or previously panned-away stop is not recentered: ${JSON.stringify(point)}`,async()=>{
  const h=controllerHarness({point}),map=await h.render(),before=structuredClone(map.view),fits=map.fits;
  h.resize(point.x===60.5 ? 720 : point.x===400 ? 700 : 600,600);
  assert.equal(map.pans.length,0);assert.deepEqual(map.view,before);assert.equal(map.fits,fits);
});

for (const [refit, point] of [[false,{x:116,y:303}],[true,{x:159,y:276}]]) {
  test(`resizing the chat dock keeps the selected marker clear of the details card (refit=${refit})`, async () => {
    const pose = {...camera, zoom: 6};
    const h = controllerHarness({point, pose});
    const map = await h.render(refit ? null : pose);
    h.workspace.querySelectorAll = selector => {
      assert.match(selector, /\.destination-details/);
      return [{getBoundingClientRect: () => ({
        left: h.box.left+12, right: h.box.left+532, width: 520,
        top: h.box.top+10, bottom: h.box.top+296, height: 286,
      })}];
    };
    const fits = map.fits;
    h.resize(600,600);
    assert.equal(map.fits, fits + Number(refit));
    assert.equal(map.pans.length, 1);
    const projected = map.project(h.stop.geometry.coordinates);
    close(projected.x, point.x-100);
    close(projected.y, 312);
    assert.equal(map.view.zoom, pose.zoom);
  });
}

test("a late impact receipt swaps the observed card without replacing the verified map", async () => {
  const h = controllerHarness({point:{x:400,y:300}});
  const oldCard = {className:"destination-details is-collapsed"};
  let current = oldCard;
  h.workspace.querySelector = selector => selector === ".destination-details" ? current : null;
  const map = await h.render(null);
  const fits = map.fits;
  assert.ok(h.observed.has(oldCard));
  current = {...oldCard};
  h.controller.refreshDetails();
  assert.ok(!h.observed.has(oldCard));
  assert.ok(h.observed.has(current) && h.observed.has(h.container));
  h.resizeCard(current);
  assert.equal(map.fits, fits);
  assert.equal(h.container.dataset.mapReady, "true");
  current.className = "destination-details";
  h.resizeCard(current);
  assert.equal(map.fits, fits + 1);
  assert.notEqual(h.container.dataset.mapReady, "true");
  map.emit("idle");
  assert.equal(h.container.dataset.mapReady, "true");
  h.controller.dispose();
  assert.equal(h.observed.size, 0);
});

test("opening a stop card can refit the automatic view but never takes over a traveler pan", async () => {
  const h = controllerHarness({point:{x:400,y:300}});
  const card = {className:"destination-details is-collapsed"};
  h.workspace.querySelector = selector => selector === ".destination-details" ? card : null;
  const map = await h.render(null);
  const fits = map.fits;
  h.resizeCard(card);
  assert.equal(map.fits, fits, "loading status reflow cannot start another fit");
  card.className = "destination-details";
  h.resizeCard(card);
  assert.equal(map.fits, fits + 1);
  map.panBy([75,0], {duration:0});
  map.emit("idle");
  const view = structuredClone(map.view);
  card.className = "destination-details is-collapsed";
  h.resizeCard(card);
  assert.deepEqual(map.view, view);
  assert.equal(map.fits, fits + 1);
});

test("a new map resized before its first load refits within the narrower itinerary", async () => {
  const h = controllerHarness({localStyle: async () => ({style: {}, overview: false})});
  const loading = await h.controller.render({geography: {}, activePlanId: "parent"});
  const initial = h.controller.camera();
  assert.equal(loading.fits, 0);
  h.notify(484, 600);
  const current = await h.render(initial);
  assert.equal(current.fits, 1);
});

for (const panned of [false, true]) {
  test(`view replacement during resize only repeats an app-owned fit (panned=${panned})`, async () => {
    const h = controllerHarness({localStyle: async () => ({style: {}, overview: false})});
    const map = await h.render();
    if (panned) { map.view.center[0] += 1; map.emit("move"); }
    const before = structuredClone(map.view);
    h.notify(500, 600);
    const fits = map.fits;
    const current = await h.render(before);
    assert.equal(current.fits, (map === current ? fits : 0) + Number(!panned));
    if (panned) assert.deepEqual(current.view, before);
  });
}

test("a previously occluded selected stop does not authorize a resize pan",async()=>{
  const h=controllerHarness({point:{x:60,y:300}});h.setBlocked(true);const map=await h.render();
  h.setBlocked(false);h.resize();assert.equal(map.pans.length,0);
});

test("same size and data rerender never recenter a stop",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();
  h.resize(800,600);assert.equal(map.pans.length,0);
  const current=await h.render(map.view);h.resize(800,600);assert.equal(current.pans.length,0);
});

for(const selectedStopId of [null,"not-on-this-plan"])test(`no resize anchor for ${selectedStopId}`,async()=>{
  const h=controllerHarness({point:{x:60,y:300},noExposureDependencies:true}),map=await h.render(undefined,{selectedStopId});
  h.resize();assert.equal(map.pans.length,0);
});

for(const kind of ["pan","zoom","bearing","still_moving","away_and_back"])
test(`user camera motion before the queued frame cancels correction: ${kind}`,async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.notify();
  const before=structuredClone(map.view);
  if(kind==="still_moving")map.moving=true;
  else{
    if(kind==="zoom")map.view.zoom+=1;
    else if(kind==="bearing")map.view.bearing+=12;
    else map.view.center[0]+=1;
    map.emit("move");map.emit("idle");
    if(kind==="away_and_back"){map.view=before;map.emit("move");map.emit("idle");}
  }
  const userView=structuredClone(map.view);h.flush();
  assert.equal(map.pans.length,0);assert.deepEqual(map.view,userView);
});

test("a user-panned-away stop recorded at idle stays away on a later resize",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();
  map.view.center[0]+=10;map.emit("move");map.emit("idle");const before=structuredClone(map.view);
  h.resize();assert.equal(map.pans.length,0);assert.deepEqual(map.view,before);
});

test("coalesced notifications clamp against the fresh post-resize rectangle",async()=>{
  const h=controllerHarness({point:{x:740,y:300}}),map=await h.render();
  h.notify(700,600);h.notify(600,600);
  h.box.width=500;h.container.clientWidth=500;h.flush();assert.equal(map.pans.length,1);
  close(map.project(h.stop.geometry.coordinates).x,484);
});

test("disposal or a new generation invalidates queued resize ownership",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),old=await h.render();h.notify();
  const current=await h.render(camera);h.flush();
  assert.equal(old.pans.length,0);assert.equal(current.pans.length,0);
  h.notify(400,400);h.controller.dispose();h.flush();assert.equal(current.pans.length,0);
});

test("loss of container ownership prevents a pending correction",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.notify();h.container.isConnected=false;h.flush();
  assert.equal(map.pans.length,0);
});

test("a later resize after correction uses the new stable exposure",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.resize(600,600);map.emit("idle");
  h.resize(500,600);assert.equal(map.pans.length,2);close(map.project(h.stop.geometry.coordinates).x,16);
});

test("manual ancestor scrolling invalidates a cached visible marker",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.ancestorScroll();h.resize();
  assert.equal(map.pans.length,0);
});

test("ancestor scrolling while RAF is queued invalidates the captured snapshot even if offsets return",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.notify();h.ancestorScroll();h.flush();
  assert.equal(map.pans.length,0);
});

test("an unready map cannot provide a previous exposure snapshot",async()=>{
  const h=controllerHarness({point:{x:60,y:300}});h.setTiles(false);const map=await h.render();
  h.setTiles(true);h.resize();assert.equal(map.pans.length,0);
});

test("the first observer sample never authorizes a pan even after readiness",async()=>{
  const h=controllerHarness({point:{x:60,y:300},initialSample:false}),map=await h.render();
  assert.equal(h.container.dataset.mapReady,"true");h.resize();assert.equal(map.pans.length,0);
});

for(const owner of ["rootScroll","workspace"])test(`undelivered ${owner} scroll invalidates resize authorization`,async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.notify();h[owner].scrollTop=100;h.flush();
  assert.equal(map.pans.length,0);
});


test("continuous dock resizing keeps its own correction owned until idle",async()=>{
  const pose={center:[-120.41954899999996,36.68082279015968],zoom:6.97379132432589,bearing:0,pitch:0};
  const h=controllerHarness({point:{x:60.505338324324555,y:383.81741634237545},width:651,height:630,pose});
  const map=await h.render(),fits=map.fits;
  h.resize(571,610);map.emit("idle");
  h.notify(551,573);h.notify(531,573);h.flush();
  for(const width of [511,491,471,451])h.resize(width,573);
  const point=map.project(h.stop.geometry.coordinates);
  assert.ok(point.x>=12,JSON.stringify({point,center:map.view.center}));close(point.x,16);
  assert.equal(map.fits,fits);
  for(const key of ["zoom","bearing","pitch"])assert.equal(map.view[key],pose[key]);
  assert.notEqual(h.container.dataset.mapReady,"true");map.emit("idle");assert.equal(h.container.dataset.mapReady,"true");
});

test("a user camera change between corrective resize frames still revokes ownership",async()=>{
  const h=controllerHarness({point:{x:60,y:300}}),map=await h.render();h.resize(600,600);
  assert.equal(map.pans.length,1);map.view.center[0]+=1;map.emit("move");const userView=structuredClone(map.view);
  h.resize(500,600);assert.equal(map.pans.length,1);assert.deepEqual(map.view,userView);
});

test("six separate resize frames without idle preserve the selected stop and readiness gate",async()=>{
  const pose={center:[-120.54555838613851,36.68082279015968],zoom:6.869122514160688,bearing:0,pitch:0};
  const h=controllerHarness({point:{x:16,y:316.50146455414125},width:483,height:505,pose});
  const map=await h.render(),fits=map.fits;
  for(const width of [463,443,423,403,383,363]){
    h.resize(width,505);
    assert.notEqual(h.container.dataset.mapReady,"true");
  }
  const point=map.project(h.stop.geometry.coordinates);
  assert.ok(point.x>=12,JSON.stringify({point,center:map.view.center}));close(point.x,16);
  assert.equal(map.fits,fits);
  for(const key of ["zoom","bearing","pitch"])assert.equal(map.view[key],pose[key]);
  h.setTiles(false);map.emit("idle");assert.notEqual(h.container.dataset.mapReady,"true");
  h.setTiles(true);map.emit("idle");assert.equal(h.container.dataset.mapReady,"true");
});
