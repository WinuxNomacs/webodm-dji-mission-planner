const G = require('../gimbal_view');
const drones = require('../../drones.json');

const M4T = drones.m4t.cameras;
const pt = (lat, lon, extra) => Object.assign({lat, lon, height: null, heading: null, pitch: null, photo: false, hover: 0, ground: null}, extra);
// Three points: north, then east
const POINTS = [pt(41.0, -79.0), pt(41.001, -79.0), pt(41.001, -78.999)];

describe("the gimbal's pitch as the map's", () => {
    it("is 0 straight down, 90 at the horizon and up to 125, kept in the gimbal's range", () => {
        expect(G.mapPitch(-90)).toBe(0);
        expect(G.mapPitch(-45)).toBe(45);
        expect(G.mapPitch(0)).toBe(90);
        expect(G.mapPitch(35)).toBe(125);
        expect(G.mapPitch(60)).toBe(125);
        expect(G.mapPitch(-120)).toBe(0);
    });
});

describe("the zoom in the view", () => {
    it("narrows the square by the zoom, the wide frame still filling it and the thermal frame no larger than it", () => {
        const cams = G.viewCameras(M4T, true, true), z = G.zoomCameras(cams, 3);
        const t1 = Math.tan(G.squareFov(cams) / 2 * Math.PI / 180), t3 = Math.tan(G.squareFov(z) / 2 * Math.PI / 180);
        expect(t1 / t3).toBeCloseTo(3, 9);
        expect(G.frameRect(z.wide, G.squareFov(z)).w).toBeCloseTo(1, 9);
        expect(G.frameRect(z.ir, G.squareFov(z)).w).toBe(1);
        expect(cams.wide.focal_mm).toBe(6.7);     // the drone's own camera is left as it is
    });

    it("reads the form's lens switches, which come as strings", () => {
        expect(G.viewCameras(M4T, "true", "false")).toEqual(G.viewCameras(M4T, true, false));
        const irAlone = G.viewCameras(M4T, "false", "true");
        expect([irAlone.showWide, irAlone.showIr]).toEqual([false, true]);
    });

    it("leaves the view as it is at 1x or without a zoom", () => {
        const cams = G.viewCameras(M4T, true, false);
        [null, undefined, 1, 0.5].forEach(zoom => expect(G.squareFov(G.zoomCameras(cams, zoom))).toBe(G.squareFov(cams)));
    });

    it("names the zoom in the line under the view past 1x", () => {
        expect(G.viewText(0, -30, {heading: 90, set: true}, null, 3)).toBe("Point 1: gimbal -30°, facing 90° E, zoom 3x");
        expect(G.viewText(0, -30, {heading: 90, set: true}, null, 1)).toBe("Point 1: gimbal -30°, facing 90° E");
    });
});

describe("the cameras the view shows", () => {
    it("are the wide camera's frame, with the thermal camera's inside it when the route takes photos with it", () => {
        const both = G.viewCameras(M4T, true, true);
        expect(both.wide.key).toBe("visable");
        expect(both.showWide).toBe(true);
        expect(both.showIr).toBe(true);
        const ir = G.frameRect(both.ir, G.squareFov(both)), wide = G.frameRect(both.wide, G.squareFov(both));
        expect(wide.w).toBeCloseTo(1, 9);
        expect(wide.h).toBeCloseTo(7.25 / 9.66, 6);
        expect(ir.w).toBeLessThan(wide.w);
        expect(ir.x).toBeGreaterThan(0);
    });

    it("keep the wide camera's view when only the thermal camera takes photos, without its frame", () => {
        const v = G.viewCameras(M4T, false, true);
        expect(v.showWide).toBe(false);
        expect(v.showIr).toBe(true);
        expect(G.squareFov(v)).toBeCloseTo(G.cameraFov(v.wide).h, 9);
    });

    it("are the wide camera alone on a drone without a thermal one, even with IR ticked", () => {
        const v = G.viewCameras(drones.m4e.cameras, true, true);
        expect(v.ir).toBe(null);
        expect(v.showIr).toBe(false);
        expect(v.showWide).toBe(true);
    });

    it("see the M4T wide camera about 72 degrees across, from its sensor and lens", () => {
        expect(G.cameraFov(M4T.filter(c => c.key === "visable")[0]).h).toBeCloseTo(71.6, 1);
    });
});

describe("the heading at a point", () => {
    it("along the route is the way it flies in, and the first point's the way it leaves", () => {
        expect(G.headingAt(POINTS, 0, "followWayline").heading).toBeCloseTo(0, 3);
        expect(G.headingAt(POINTS, 1, "followWayline").heading).toBeCloseTo(0, 3);
        expect(G.headingAt(POINTS, 2, "followWayline").heading).toBeCloseTo(90, 1);
        expect(G.headingAt(POINTS, 2, "followWayline").set).toBe(true);
    });

    it("set per point is the point's own, else the last one set before it, else a guess along the route", () => {
        const points = [pt(41.0, -79.0), pt(41.001, -79.0, {heading: -120}), pt(41.001, -78.999)];
        expect(G.headingAt(points, 1, "manually")).toEqual({heading: 240, set: true});
        expect(G.headingAt(points, 2, "manually")).toEqual({heading: 240, set: true});
        expect(G.headingAt(points, 0, "manually").set).toBe(false);
    });

    it("toward the POI faces the POI", () => {
        expect(G.headingAt(POINTS, 0, "towardPOI", [41.0, -78.999]).heading).toBeCloseTo(90, 1);
        expect(G.headingAt(POINTS, 1, "towardPOI", [41.0, -79.0]).heading).toBeCloseTo(180, 3);
    });

    it("of a single point is north, as a guess", () => {
        expect(G.headingAt([pt(41, -79)], 0, "followWayline")).toEqual({heading: 0, set: false});
    });
});

describe("the pitch at a point", () => {
    it("is the route's at the first point, which the wheel changes there", () => {
        expect(G.pitchAt(POINTS, 0, -45)).toEqual({pitch: -45, target: "route", from: null});
    });

    it("is the route's at a later point while no point up to it sets its own, and the wheel changes the route's", () => {
        expect(G.pitchAt(POINTS, 2, -45)).toEqual({pitch: -45, target: "route", from: null});
    });

    it("is the first point's own over the route's, which the wheel then changes", () => {
        const points = [pt(41, -79, {pitch: -60}), pt(41.001, -79)];
        expect(G.pitchAt(points, 0, -45)).toEqual({pitch: -60, target: "point", from: 0});
    });

    it("is held from the last point that set one, and the wheel changes that point's", () => {
        const points = [pt(41, -79), pt(41.001, -79, {pitch: -30}), pt(41.002, -79)];
        expect(G.pitchAt(points, 2, -45)).toEqual({pitch: -30, target: "point", from: 1});
        expect(G.pitchAt(points, 1, -45)).toEqual({pitch: -30, target: "point", from: 1});
    });

    it("is not set when neither the route nor a point before sets one, and the wheel sets the route's", () => {
        expect(G.pitchAt(POINTS, 1, null)).toEqual({pitch: null, target: "route", from: null});
    });
});

describe("the line naming the setting the pitch comes from", () => {
    it("names the route's Gimbal pitch or the point's own", () => {
        expect(G.sourceText({pitch: -45, target: "route", from: null})).toBe("Pitch from the route's Gimbal pitch");
        expect(G.sourceText({pitch: -30, target: "point", from: 2})).toBe("Pitch from point 3's own");
        expect(G.sourceText({pitch: null, target: "route", from: null})).toBe("Pitch not set: the view sets the route's Gimbal pitch");
    });
});

describe("the heading a sideways drag changes", () => {
    it("is, set per point, the last point's at or before the shown one that sets one", () => {
        const points = [pt(41, -79), pt(41.001, -79, {heading: 30}), pt(41.002, -79)];
        expect(G.turnAt(points, 2, "manually")).toEqual({mode: "manually", from: 1, set: true});
        expect(G.turnAt(points, 1, "manually")).toEqual({mode: "manually", from: 1, set: true});
    });

    it("is the shown point's own when none is set before it", () => {
        expect(G.turnAt(POINTS, 2, "manually")).toEqual({mode: "manually", from: 2, set: false});
    });

    it("is none along the route or toward the POI: the aircraft is not turned by hand there", () => {
        const points = [pt(41, -79, {heading: 30}), pt(41.001, -79)];
        expect(G.turnAt(points, 1, "followWayline")).toEqual({mode: "followWayline", from: null, set: false});
        expect(G.turnAt(points, 1, "towardPOI")).toEqual({mode: "towardPOI", from: null, set: false});
    });

    it("is named under the view, with how to turn where the drag does not", () => {
        expect(G.turnText({mode: "manually", from: 2, set: true})).toBe("Heading from point 3's own: drag sideways to turn");
        expect(G.turnText({mode: "manually", from: 4, set: false})).toBe("Heading not set: dragging sideways sets point 5's");
        expect(G.turnText({mode: "followWayline", from: null, set: false})).toBe("Heading along the route: to turn, set Heading to Set per point");
        expect(G.turnText({mode: "towardPOI", from: null, set: false})).toBe("Heading toward the POI: move its marker to turn");
    });
});

describe("a drag in the view", () => {
    const fov = 80, size = 320;    // a quarter of a degree a pixel

    it("points the camera: dragged up it tilts up, dragged right it turns right", () => {
        expect(G.dragAim({pitch: -45, heading: 90}, 40, -20, fov, size)).toEqual({pitch: -40, heading: 100});
        expect(G.dragAim({pitch: -45, heading: 90}, -40, 20, fov, size)).toEqual({pitch: -50, heading: 80});
    });

    it("keeps a tenth of a degree, the pitch in the gimbal's range and the heading from -180 to 180", () => {
        expect(G.dragAim({pitch: -45, heading: 90}, 1.2, 1.2, fov, size)).toEqual({pitch: -45.3, heading: 90.3});
        expect(G.dragAim({pitch: -80, heading: 175}, 40, 100, fov, size)).toEqual({pitch: -90, heading: -175});
        expect(G.dragAim({pitch: 30, heading: -175}, -40, -100, fov, size)).toEqual({pitch: 35, heading: 175});
    });

    it("starts a pitch not set yet straight down, and leaves a heading it may not turn", () => {
        expect(G.dragAim({pitch: null, heading: null}, -40, -20, fov, size)).toEqual({pitch: -85, heading: null});
    });
});

describe("a fixed-angle photo in the view", () => {
    it("is a target of its own, its heading and pitch set, turned whatever the route's heading", () => {
        expect(G.shotTarget({heading: -90, pitch: -12.5}, 2)).toEqual({heading: {heading: 270, set: true},
            pitch: {pitch: -12.5, target: "shot", from: 2}, turn: {mode: "shot", from: 2, set: true}});
    });

    it("is added at the angle the view shows, to a tenth of a degree, straight down where no pitch is set", () => {
        expect(G.shotAim({heading: {heading: 270.04, set: true}, pitch: {pitch: -45.06}})).toEqual({heading: -90, pitch: -45.1});
        expect(G.shotAim({heading: {heading: 12, set: false}, pitch: {pitch: null}})).toEqual({heading: 12, pitch: -90});
    });

    it("names itself in the lines under the view", () => {
        expect(G.viewText(1, -10, {heading: 270, set: true}, 0)).toBe("Point 2, photo 1: gimbal -10°, facing 270° W");
        expect(G.sourceText({pitch: -10, target: "shot", from: 0})).toBe("Fixed-angle photo 1: drag or scroll to aim it");
        expect(G.turnText({mode: "shot", from: 0, set: true})).toMatch(/turns to the photo's heading/);
    });
});

describe("the scroll wheel", () => {
    it("tilts one step a notch, up when scrolled up, whatever the notch's size in pixels", () => {
        const rest = {};
        expect(G.wheelSteps(rest, -100, 0)).toBe(1);
        expect(G.wheelSteps(rest, 120, 0)).toBe(-1);
        expect(G.wheelSteps(rest, 3, 1)).toBe(-1);      // Firefox: three lines a notch
    });

    it("adds up a touchpad's small moves to one step", () => {
        const rest = {};
        const steps = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10].map(d => G.wheelSteps(rest, d, 0));
        expect(steps.filter(s => s !== 0)).toEqual([-1]);
    });

    it("moves by whole degrees, or five with Shift, within -90 to 35, starting straight down when not set", () => {
        expect(G.stepPitch(-45, 1)).toBe(-44);
        expect(G.stepPitch(-44.5, 1)).toBe(-44);
        expect(G.stepPitch(-44.5, -1)).toBe(-45);
        expect(G.stepPitch(-44, 1, true)).toBe(-40);
        expect(G.stepPitch(-44, -1, true)).toBe(-45);
        expect(G.stepPitch(35, 1)).toBe(35);
        expect(G.stepPitch(-90, -1)).toBe(-90);
        expect(G.stepPitch(null, 1)).toBe(-89);
    });
});

describe("the horizon in the view", () => {
    it("is across the middle looking level, above it looking down, and out of view looking well down", () => {
        expect(G.horizonY(0, 70, 320)).toBeCloseTo(160, 6);
        expect(G.horizonY(-20, 70, 320)).toBeLessThan(160);
        expect(G.horizonY(20, 70, 320)).toBeGreaterThan(160);
        expect(G.horizonY(-45, 70, 320)).toBe(null);
    });
});

describe("the footprint on the ground", () => {
    const fov = {h: 60, v: 45};
    const metersFrom = (p, lng, lat) => [(p[0] - lng) * 111320 * Math.cos(lat * Math.PI / 180), (p[1] - lat) * 110540];

    it("is centred under the point looking straight down, as wide as the height and the lens give", () => {
        const ring = G.footprint(-79, 41, 100, 0, -90, fov);
        const xs = ring.map(p => metersFrom(p, -79, 41)[0]), ys = ring.map(p => metersFrom(p, -79, 41)[1]);
        expect(Math.max(...xs)).toBeCloseTo(100 * Math.tan(30 * Math.PI / 180), 1);
        expect(Math.min(...xs)).toBeCloseTo(-100 * Math.tan(30 * Math.PI / 180), 1);
        expect(Math.max(...ys)).toBeCloseTo(100 * Math.tan(22.5 * Math.PI / 180), 1);
        expect(ring[0]).toEqual(ring[ring.length - 1]);
    });

    it("lies ahead in the heading's direction when the gimbal looks forward", () => {
        const ring = G.footprint(-79, 41, 50, 90, -45, fov);
        const xs = ring.map(p => metersFrom(p, -79, 41)[0]);
        expect(Math.min(...xs)).toBeGreaterThan(0);
    });

    it("is cut at its reach where the photo sees the horizon", () => {
        const ring = G.footprint(-79, 41, 50, 0, 0, fov, 500);
        const far = Math.max(...ring.map(p => Math.hypot(...metersFrom(p, -79, 41))));
        expect(far).toBeLessThanOrEqual(500.5);
        expect(far).toBeGreaterThan(400);
    });

    it("is none for a point not above the ground", () => {
        expect(G.footprint(-79, 41, 0, 0, -90, fov)).toBe(null);
        expect(G.footprint(-79, 41, null, 0, -90, fov)).toBe(null);
    });
});

describe("the line under the view", () => {
    it("names the point, its pitch and where it faces", () => {
        expect(G.viewText(2, -45, {heading: 135, set: true})).toBe("Point 3: gimbal -45°, facing 135° SE");
        expect(G.viewText(0, null, {heading: 0, set: false})).toBe("Point 1: gimbal not set (shown straight down), facing 0° N (a guess)");
    });
});

// A stand-in for MapLibre: the pane's map records where its camera was put
function fakeMaplibre() {
    const maps = [];
    function Map(options) {
        this.options = options;
        this.handlers = {};
        this.sources = {};
        this.layers = {};
        this.jumps = [];
        maps.push(this);
    }
    Map.prototype.on = function (type, f) { this.handlers[type] = f; };
    Map.prototype.getSource = function (id) { return this.sources[id]; };
    Map.prototype.addSource = function (id, s) { this.sources[id] = Object.assign({setTiles(t) { this.tiles = t; }}, s); };
    Map.prototype.removeSource = function (id) { delete this.sources[id]; };
    Map.prototype.getLayer = function (id) { return this.layers[id]; };
    Map.prototype.addLayer = function (l) { this.layers[l.id] = l; };
    Map.prototype.removeLayer = function (id) { delete this.layers[id]; };
    Map.prototype.setTerrain = function (t) { this.terrain = t; };
    Map.prototype.setVerticalFieldOfView = function (f) { this.fov = f; };
    Map.prototype.calculateCameraOptionsFromCameraLngLatAltRotation = function (ll, alt, bearing, pitch) { return {ll, alt, bearing, pitch}; };
    Map.prototype.jumpTo = function (o) { this.jumps.push(o); };
    Map.prototype.resize = function () {};
    return {Map, maps};
}

function editorMap() {
    const m = {sources: {}, layers: {}, styleSources: {"mp-basemap": {type: "raster", tiles: ["https://tiles.example/{z}/{x}/{y}.png"], tileSize: 256}}};
    m.getStyle = () => ({sources: m.styleSources});
    m.getCenter = () => ({lng: -79, lat: 41});
    m.isStyleLoaded = () => true;
    m.getSource = id => m.sources[id];
    m.addSource = (id, s) => { m.sources[id] = Object.assign({setData(d) { this.data = d; }}, s); };
    m.removeSource = id => { delete m.sources[id]; };
    m.getLayer = id => m.layers[id];
    m.addLayer = l => { m.layers[l.id] = l; };
    m.removeLayer = id => { delete m.layers[id]; };
    return m;
}

describe("the Gimbal view's pane", () => {
    let container, ML, main, pitches, headings, toggles, target, version, shotPicks, added;
    const flush = () => new Promise(r => setTimeout(r, 0));

    beforeEach(() => {
        document.body.innerHTML = '<div id="map"></div>';
        container = document.getElementById("map");
        ML = fakeMaplibre();
        main = editorMap();
        pitches = [];
        headings = [];
        toggles = [];
        shotPicks = [];
        added = [];
        version = 1;
        target = {index: 1, lng: -79, lat: 41.001, asl: 260, heading: {heading: 90, set: true}, pitch: {pitch: -45, target: "point", from: 0},
                  turn: {mode: "manually", from: 1, set: true}};
    });

    function create() {
        return G.createGimbalView({
            maplibregl: ML, map: main, doc: document, container, before: "mp-takeoff", copied: ["mp-basemap", "mp-task-ortho"],
            demSource: () => ({type: "raster-dem", encoding: "terrarium", tileSize: 256, maxzoom: 18, tiles: ["mplidar://{z}/{x}/{y}?v=" + version]}),
            cameras: () => G.viewCameras(M4T, true, false),
            target: () => target,
            groundAt: () => Promise.resolve(210),
            onPitch: (p, t, from) => pitches.push([p, t, from]),
            onHeading: (h, from, mode) => headings.push(mode === "shot" ? [h, from, mode] : [h, from]),
            onShot: k => shotPicks.push(k),
            onAddShot: aim => added.push(aim),
            onToggle: open => toggles.push(open)
        });
    }

    it("opens over the map with the camera at the point, its heading and the gimbal's pitch", async () => {
        const view = create();
        view.open();
        expect(container.querySelector(".mp-gimbal")).not.toBe(null);
        const pane = ML.maps[0];
        pane.handlers.load();
        expect(pane.options.interactive).toBe(false);
        expect(pane.jumps[pane.jumps.length - 1]).toEqual({ll: [-79, 41.001], alt: 260, bearing: 90, pitch: 45});
        expect(pane.fov).toBeCloseTo(71.6, 1);
        expect(pane.terrain).toEqual({source: "mp-dem", exaggeration: 1});
        expect(pane.layers["mp-basemap"]).toBeTruthy();
        expect(container.querySelector(".mp-gimbal-text").textContent).toBe("Point 2: gimbal -45°, facing 90° E");
        expect(container.querySelector(".mp-gimbal-source").textContent).toBe("Pitch from point 1's own");
        expect(container.querySelector(".mp-gimbal-turn").textContent).toBe("Heading from point 2's own: drag sideways to turn");
        expect(toggles).toEqual([true]);
    });

    it("draws its map four times larger and shrinks it, for tiles as fine as the editor's, at the pixels of its size", () => {
        const view = create();
        view.open();
        const pane = ML.maps[0], div = container.querySelector(".mp-gimbal-map");
        expect(div.style.width).toBe("1280px");
        expect(div.style.height).toBe("1280px");
        expect(div.style.transform).toBe("scale(0.25)");
        expect(pane.options.pixelRatio).toBe(0.25);
    });

    it("outlines the camera's footprint on the editor's map while open, and takes it away on closing", async () => {
        const view = create();
        view.open();
        ML.maps[0].handlers.load();
        await flush();
        expect(main.sources[G.FOOTPRINT].data.features).toHaveLength(1);
        view.close();
        expect(main.sources[G.FOOTPRINT]).toBeUndefined();
        expect(main.layers[G.FOOTPRINT]).toBeUndefined();
        expect(container.querySelector(".mp-gimbal").hidden).toBe(true);
        expect(toggles).toEqual([true, false]);
    });

    it("tilts the gimbal up a degree a notch scrolled up, and does not scroll the editor's map", () => {
        const view = create();
        view.open();
        const body = container.querySelector(".mp-gimbal-body");
        const wheel = new WheelEvent("wheel", {deltaY: -100, deltaMode: 0, bubbles: true, cancelable: true});
        let reached = false;
        container.addEventListener("wheel", () => { reached = true; });
        body.dispatchEvent(wheel);
        expect(pitches).toEqual([[-44, "point", 0]]);
        expect(wheel.defaultPrevented).toBe(true);
        expect(reached).toBe(false);
    });

    function drag(dx, dy) {
        const body = container.querySelector(".mp-gimbal-body");
        const at = (type, x, y) => body.dispatchEvent(new MouseEvent(type, {clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true}));
        at("pointerdown", 100, 100);
        at("pointermove", 100 + dx / 2, 100 + dy / 2);
        at("pointermove", 100 + dx, 100 + dy);
        at("pointerup", 100 + dx, 100 + dy);
    }

    it("aims by a drag: the pitch into the setting it comes from, the heading into the point's", () => {
        const view = create();
        view.open();
        ML.maps[0].handlers.load();
        const deg = G.squareFov(G.viewCameras(M4T, true, false)) / G.SIZE;
        drag(-20, -40);
        const last = (list) => list[list.length - 1];
        expect(last(pitches)[0]).toBeCloseTo(Math.round((-45 + 40 * deg) * 10) / 10, 9);
        expect(last(pitches).slice(1)).toEqual(["point", 0]);
        expect(last(headings)[0]).toBeCloseTo(Math.round((90 - 20 * deg) * 10) / 10, 9);
        expect(last(headings)[1]).toBe(1);
    });

    it("does not turn along the route or toward the POI, only tilts", () => {
        target = Object.assign({}, target, {turn: {mode: "followWayline", from: null, set: false}});
        const view = create();
        view.open();
        ML.maps[0].handlers.load();
        drag(-60, -40);
        expect(pitches.length).toBeGreaterThan(0);
        expect(headings).toEqual([]);
        expect(container.querySelector(".mp-gimbal-turn").textContent).toMatch(/Set per point/);
    });

    it("offers a button for the point, one for each fixed-angle photo and one to add a photo at the angle shown", () => {
        target = Object.assign({}, target, {shots: {count: 2, selected: null, max: 50}});
        const view = create();
        view.open();
        const buttons = () => [...container.querySelectorAll(".mp-gimbal-shots button")];
        expect(buttons().map(b => b.textContent)).toEqual(["Point", "1", "2", "+ Photo at this angle"]);
        expect(buttons()[0].classList.contains("active")).toBe(true);
        buttons()[2].click();
        buttons()[0].click();
        buttons()[3].click();
        expect(shotPicks).toEqual([1, null]);
        expect(added).toEqual([{heading: 90, pitch: -45}]);
        target = Object.assign({}, target, {shots: {count: 50, selected: 49, max: 50}});
        view.update();
        expect(buttons()[50].classList.contains("active")).toBe(true);
        expect(buttons()[51].disabled).toBe(true);
    });

    it("shows no photo buttons where the route offers none", () => {
        const view = create();
        view.open();
        expect(container.querySelector(".mp-gimbal-shots").hidden).toBe(true);
    });

    it("aims a fixed-angle photo picked, side to side whatever the route's heading", () => {
        target = Object.assign({}, target, {shots: {count: 1, selected: 0, max: 50}},
                               G.shotTarget({heading: -90, pitch: -10}, 0));
        const view = create();
        view.open();
        ML.maps[0].handlers.load();
        expect(ML.maps[0].jumps[ML.maps[0].jumps.length - 1].bearing).toBe(270);
        expect(container.querySelector(".mp-gimbal-text").textContent).toBe("Point 2, photo 1: gimbal -10°, facing 270° W");
        expect(container.querySelector(".mp-gimbal-source").textContent).toBe("Fixed-angle photo 1: drag or scroll to aim it");
        expect(container.querySelector(".mp-gimbal-turn").textContent).toMatch(/turns to the photo's heading/);
        const deg = G.squareFov(G.viewCameras(M4T, true, false)) / G.SIZE;
        drag(40, 20);
        const last = (list) => list[list.length - 1];
        expect(last(pitches)).toEqual([Math.round((-10 - 20 * deg) * 10) / 10, "shot", 0]);
        expect(last(headings)).toEqual([Math.round((-90 + 40 * deg) * 10) / 10, 0, "shot"]);
        container.querySelector(".mp-gimbal-body").dispatchEvent(new WheelEvent("wheel", {deltaY: -100, bubbles: true, cancelable: true}));
        expect(last(pitches)).toEqual([-9, "shot", 0]);
    });

    it("says it waits for the route's heights rather than placing the camera without them", () => {
        target = Object.assign({}, target, {asl: null});
        const view = create();
        view.open();
        const pane = ML.maps[0];
        pane.handlers.load();
        expect(pane.jumps).toHaveLength(0);
        expect(container.querySelector(".mp-gimbal-message").hidden).toBe(false);
    });

    it("asks for a point when the route has none", () => {
        target = null;
        const view = create();
        view.open();
        expect(container.querySelector(".mp-gimbal-message").textContent).toMatch(/Add a point/);
    });

    it("takes the editor's new basemap, and new lidar tiles without putting its ground back", () => {
        const view = create();
        view.open();
        const pane = ML.maps[0];
        pane.handlers.load();
        const dem = pane.sources["mp-dem"];
        main.styleSources["mp-basemap"] = {type: "raster", tiles: ["https://other.example/{z}/{x}/{y}.png"], tileSize: 256};
        version = 2;
        view.sync();
        expect(pane.sources["mp-basemap"].tiles[0]).toMatch(/other\.example/);
        expect(pane.sources["mp-dem"]).toBe(dem);
        expect(dem.tiles).toEqual(["mplidar://{z}/{x}/{y}?v=2"]);
    });
});
