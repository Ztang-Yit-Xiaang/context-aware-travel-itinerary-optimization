import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { invalidateMapReadiness, mapTileReadiness } from "../../src/itinerary_system/product_app/static/js/map-controller-v2.js";

const quadrant = (x, y, state = "loaded", z = 1) => ({ canonical: { x, y, z }, wrap: 0, state });
const full = [quadrant(0, 0), quadrant(0, 1), quadrant(1, 0), quadrant(1, 1)];
function mapWith(tiles, { width = 256, height = 256, allTiles = true, second = null } = {}) {
  const sourceTiles = { base: tiles, ...(second ? { labels: second } : {}) };
  return {
    areTilesLoaded: () => allTiles,
    isSourceLoaded: () => true,
    getStyle: () => ({ sources: Object.fromEntries(Object.keys(sourceTiles).map(id => [id, { type: "vector" }])) }),
    getContainer: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width, height }) }),
    getProjection: () => ({ type: "mercator" }),
    project: ([lng, lat]) => ({ x: (lng + 180) / 360 * 256,
      y: (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 256 }),
    style: { tileManagers: Object.fromEntries(Object.entries(sourceTiles).map(([id, rows]) => [id, {
      getVisibleCoordinates: () => rows,
      getTile: tile => ({ state: tile.state, isRenderable: () => tile.state === "loaded" }),
    }])) },
  };
}

test("all sources loaded cannot disguise a missing quarter of the visible map", () => {
  const ready = mapTileReadiness(mapWith(full.slice(0, 3)));
  assert.ok(Math.abs(ready.tileCoverageRatio - 0.75) < 1e-8);
  assert.equal(ready.tilesLoaded, false);
});
test("full loaded projected area is ready", () => {
  const ready = mapTileReadiness(mapWith(full));
  assert.ok(Math.abs(ready.tileCoverageRatio - 1) < 1e-12);
  assert.equal(ready.tilesLoaded, true);
});
test("failed tile is not covered even when renderer aggregate reports loaded", () => {
  const ready = mapTileReadiness(mapWith([...full.slice(0, 3), quadrant(1, 1, "errored")]));
  assert.ok(Math.abs(ready.tileCoverageRatio - 0.75) < 1e-8);
  assert.equal(ready.tilesLoaded, false);
});
test("overlapping parent and child tiles are counted only once", () => {
  assert.ok(Math.abs(mapTileReadiness(mapWith([...full, quadrant(0, 0, "loaded", 0)])).tileCoverageRatio - 1) < 1e-12);
});
test("coverage is clipped to the actual map viewport", () => {
  assert.ok(Math.abs(mapTileReadiness(mapWith(full.slice(0, 2), { width: 128 })).tileCoverageRatio - 1) < 1e-12);
});
test("every visible tile source must cover the viewport", () => {
  assert.ok(Math.abs(mapTileReadiness(mapWith(full, { second: full.slice(0, 3) })).tileCoverageRatio - 0.75) < 1e-8);
});
test("absent renderer tile access fails closed instead of calling source count coverage", () => {
  const map = mapWith(full); delete map.style.tileManagers;
  assert.equal(mapTileReadiness(map).tilesLoaded, false);
  assert.equal(mapTileReadiness(map).tileCoverageRatio, 0);
});
test("all projected tiles are insufficient while tile loading is still in flight", () => {
  assert.equal(mapTileReadiness(mapWith(full, { allTiles: false })).tilesLoaded, false);
});

test("the observed narrow Compare tile footprint remains below the unchanged ready threshold", () => {
  const map = mapWith([quadrant(2, 6, "loaded", 4)], { width: 203.5, height: 334 });
  map.project = ([lng, lat]) => ({
    x: -232.39240214546714 + ((lng+180)/360-2/16)*8238.22388088522,
    y: 19.26875102105541 + ((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2-6/16)*8238.22388088522,
  });
  const result = mapTileReadiness(map);
  assert.ok(Math.abs(result.tileCoverageRatio-0.9423091286794749) < 1e-10);
  assert.equal(result.tilesLoaded, false);
});

test("camera padding scales to the actual pane instead of consuming half a narrow viewport", () => {
  const source = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/map-controller-v2.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const match = source.match(/const fitBoundsOptions = (\{[\s\S]*?\n      \});/);
  assert.ok(match, "Both construction and final fitting must use the same bounded viewport options");
  const options = new Function("container", `return (${match[1]});`);
  assert.deepEqual(options({ clientWidth:204, clientHeight:334 }), {padding:25.5,maxZoom:13,duration:0});
  assert.deepEqual(options({ clientWidth:720, clientHeight:650 }), {padding:54,maxZoom:13,duration:0});
  const panel = {top:480, height:120};
  const canvas = {
    clientWidth:640, clientHeight:600,
    getBoundingClientRect: () => ({top:0, bottom:600, height:600}),
    closest: () => ({querySelector: selector => ({
      getBoundingClientRect: () => selector === ".map-legend" ? {top:440, height:32} : panel,
    })}),
  };
  assert.deepEqual(options(canvas).padding, {top:54, left:54, right:54, bottom:178});
  panel.top = 606;
  assert.equal(options(canvas).padding, 54, "a mobile panel below the canvas needs no extra inset");
  const overlays = {
    ".destination-details": {top:12, bottom:72, height:60, left:320},
    ".map-accessibility-panel": {top:12, bottom:50, height:38, left:12},
    ".map-legend": {top:555, bottom:586, height:31},
  };
  const pane = options({...canvas,
    getBoundingClientRect: () => ({top:0, bottom:600, height:600, left:0, right:640, width:640}),
    closest: () => ({querySelector: selector => overlays[selector] && {getBoundingClientRect: () => overlays[selector]}}),
  });
  assert.deepEqual(pane.padding, {top:90, left:54, right:54, bottom:63});
  const editorPane = options({...canvas,
    getBoundingClientRect: () => ({top:0, bottom:600, height:600, left:0, right:640, width:640}),
    closest: () => ({querySelector: () => null}),
    ownerDocument: {querySelector: () => ({getBoundingClientRect: () => ({height:400,top:12,left:360})})},
  });
  assert.deepEqual(editorPane.padding, {top:54, left:54, right:296, bottom:54});
  overlays[".destination-details"] = {top:12, bottom:552, height:540, left:320};
  assert.deepEqual(pane.padding, {top:54, left:54, right:338, bottom:63});
  overlays[".destination-details"] = {top:154, bottom:694, height:540, left:16};
  overlays[".map-legend"] = {top:84, bottom:115, height:31};
  assert.equal(pane.padding, 54, "a full-width reading view leaves only the strip above the legend visible");
  for (const box of Object.values(overlays)) { box.top += 600; box.bottom += 600; }
  assert.equal(pane.padding, 54, "no space lost when the same controls stack below a mobile map");
  assert.ok(source.includes("{ bounds: fittedBounds, fitBoundsOptions }"));
  const construction = source.match(/new window\.maplibregl\.Map\((\{[\s\S]*?\n      \})\)/);
  assert.ok(construction, "Map construction must retain the canonical fit options");
  const fitOptions = options({clientWidth:204, clientHeight:334});
  const surface = {};
  const initial = new Function("container", "basemap", "initialCamera", "fittedBounds", "fitBoundsOptions", "surface", `return (${construction[1]});`)(
    {}, {style: "test-style"}, null, [-123, 34, -118, 39], fitOptions, surface);
  assert.equal(initial.container, surface, "Fit the same surface that the map displays");
  assert.equal(initial.fitBoundsOptions, fitOptions, "Initial fitting uses the same bounded options as refitting");
  assert.ok(source.includes("nextMap.fitBounds(fittedBounds, fitBoundsOptions)"));
});

test("switching comparison maps withdraws readiness until the new frame settles", () => {
  const source = readFileSync(new URL("../../src/itinerary_system/product_app/static/js/map-controller-v2.js", import.meta.url), "utf8");
  const observe = source.slice(source.indexOf("  function observeMapSize("), source.indexOf("  async function render("));
  assert.ok(observe.startsWith("  function observeMapSize("));
  const suspended = source.slice(source.indexOf("  function suspendedPane("), source.indexOf("  function waitForVisibleContainer("));
  const frames = [], pane = {hidden:false};
  let resizes = 0, repaints = 0, resize, idle, validations = 0;
  const nextMap = {resize: () => resizes++, triggerRepaint: () => repaints++,
    once(event, callback) { assert.equal(event, "idle"); idle = callback; },
    fitBounds() { assert.fail("Pane resizing must preserve the user's current camera"); }};
  const surface = {
    isConnected: true, dataset: {}, closest: () => pane,
    getBoundingClientRect: () => pane.hidden ? {width:0, height:0} : {width:204, height:334},
  };
  new Function("nextMap", "container", "ResizeObserver", "requestAnimationFrame", "window",
    "invalidateMapReadiness", "validate", `
    let generation = 1, map = nextMap, resizeFrame = null, resizeObserver, fittedCamera = null;
    const paneId = "compare-option";
    const emitStatus = () => {};
    ${suspended}
    ${observe}
    observeMapSize(nextMap, 1, validate);
  `)(nextMap, surface, class {constructor(callback) { resize = callback; } observe() { resize(); }},
    callback => { frames.push(callback); return 1; }, {addEventListener() {}, removeEventListener() {}},
    invalidateMapReadiness, () => validations++);
  assert.equal(frames.length, 1);
  frames[0]();
  assert.equal(resizes, 1);
  assert.equal(repaints, 1);
  Object.assign(surface.dataset, {mapReady:"true", renderedMapPlanId:"old"});
  pane.hidden = true;
  resize();
  assert.equal(surface.dataset.mapReady, "false");
  assert.equal(surface.dataset.renderedMapPlanId, undefined);
  assert.equal(frames.length, 1, "never resize a pane while hidden");
  pane.hidden = false;
  resize();
  assert.equal(frames.length, 2);
  frames[1]();
  assert.equal(resizes, 2);
  assert.equal(repaints, 2, "a single repaint when switching back");
  assert.equal(validations, 0);
  idle();
  assert.equal(validations, 1);
});
