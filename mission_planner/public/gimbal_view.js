// The Gimbal view of the waypoint editor: a square pane over the map showing what the camera sees from a point, at the
// gimbal's pitch and the aircraft's heading there, over the same ground as the 3D view (a second MapLibre map whose
// camera is put at the point's height above sea level). Crosshairs at the middle, the photo's frame (and the thermal
// camera's, narrower, when it is chosen), the horizon where it falls, and a dial with the pitch; the scroll wheel in the
// pane tilts the gimbal. The camera's footprint on the ground is outlined on the main map while the pane is open.
// Under the view, a button for the point's aim and one for each of its fixed-angle photos: a photo picked is shown and
// aimed in its place (side to side in every heading mode: the aircraft turns for it).
// It is a rendering of the map, not a camera preview: near the horizon the lidar surface (one height per cell) draws
// trees as blobs and walls without faces. Plain ES5; the pure parts are exported for the tests.
(function (root) {
    // The pane's map is drawn SCALE times its size and shrunk (at 1 / SCALE of the screen's pixel ratio, so no more
    // pixels): MapLibre picks its tiles by CSS pixels, and with the camera's wide angle the pane's own size would take
    // tiles two zooms coarser than the editor's, the ground and the lidar's trees and roofs flattened
    var MIN_PITCH = -90, MAX_PITCH = 35, SIZE = 320, SCALE = 4, NOTCH_PX = 100, LINE_PX = 33, PAGE_PX = 800, REACH_M = 1000, EDGE_SAMPLES = 8;
    var FOOTPRINT = "mp-gimbal-footprint";
    var SKY = {"sky-color": "#9cc3e6", "horizon-color": "#e4edf5", "fog-color": "#e4edf5", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.4, "fog-ground-blend": 0.9};
    var RAD = Math.PI / 180;

    function isNumber(v) { return typeof v === "number" && isFinite(v); }
    function clampPitch(p) { return Math.max(MIN_PITCH, Math.min(MAX_PITCH, p)); }

    // MapLibre's pitch for a gimbal pitch: 0 looks straight down (gimbal -90), 90 at the horizon (gimbal 0)
    function mapPitch(gimbal) { return 90 + clampPitch(gimbal); }

    // A camera's field of view across and up its photo, in degrees (drones.json: sensor size and focal length)
    function cameraFov(camera) {
        return {h: 2 * Math.atan(camera.sensor_w_mm / (2 * camera.focal_mm)) / RAD,
                v: 2 * Math.atan(camera.sensor_h_mm / (2 * camera.focal_mm)) / RAD};
    }

    // The cameras the pane shows from a drone's list: the wide camera (the pane's width is its photo's), and the thermal
    // one when the route takes its photos with it. {wide, ir (or null), showWide, showIr}
    function viewCameras(cameras, lensVisible, lensIr) {
        cameras = cameras || [];
        lensVisible = lensVisible === true || lensVisible === "true";      // the form reads its switches as strings
        lensIr = lensIr === true || lensIr === "true";
        var wide = cameras.filter(function (c) { return c.key === "visable"; })[0] || cameras.filter(function (c) { return c.key !== "ir"; })[0] || cameras[0] || null;
        var ir = cameras.filter(function (c) { return c.key === "ir"; })[0] || null;
        var showIr = !!(ir && lensIr);
        return {wide: wide, ir: ir, showIr: showIr, showWide: !!wide && (!!lensVisible || !showIr)};
    }

    // The pane's square spans the wide camera's width: its vertical field of view is the wide camera's across
    function squareFov(cams) { return cameraFov(cams.wide).h; }

    // The cameras zoomed (a factor: 1x the wide camera): the wide camera's photo narrows by it, so the square narrows
    // with it; the thermal camera keeps its own. {wide, ir, showWide, showIr, zoom}
    function zoomCameras(cams, zoom) {
        zoom = isNumber(zoom) && zoom > 1 ? zoom : 1;
        var wide = cams.wide && zoom > 1 ? Object.assign({}, cams.wide, {focal_mm: cams.wide.focal_mm * zoom}) : cams.wide;
        return Object.assign({}, cams, {wide: wide, zoom: zoom});
    }

    // A camera's photo as a rectangle in the square, in fractions of its side: {x, y, w, h}, centred
    function frameRect(camera, fov) {
        var f = cameraFov(camera), t = Math.tan(fov / 2 * RAD);
        var w = Math.min(1, Math.tan(f.h / 2 * RAD) / t), h = Math.min(1, Math.tan(f.v / 2 * RAD) / t);
        return {x: (1 - w) / 2, y: (1 - h) / 2, w: w, h: h};
    }

    function bearingOf(a, b) {
        var dLon = (b[0] - a[0]) * RAD, lat1 = a[1] * RAD, lat2 = b[1] * RAD;
        var y = Math.sin(dLon) * Math.cos(lat2), x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        return ((Math.atan2(y, x) / RAD) + 360) % 360;
    }

    // Along the route at point i: the way it came in (the first point: the way it leaves); null for a single point
    function alongRoute(points, i) {
        var from = i > 0 ? points[i - 1] : points[i], to = i > 0 ? points[i] : points[i + 1];
        if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) return null;
        return bearingOf([from.lon, from.lat], [to.lon, to.lat]);
    }

    // The aircraft's heading at point i (degrees from north) for the route's heading mode: {heading, set}. Along the
    // route: the way it flies in; set per point: the point's own, else the last one set before it; toward the POI: at
    // the POI. `set` is false where the heading is a guess (no heading set yet: along the route; no POI yet).
    function headingAt(points, i, mode, poi) {
        var p = points[i];
        if (!p) return {heading: 0, set: false};
        if (mode === "towardPOI" && poi && (poi[0] !== p.lat || poi[1] !== p.lon)) return {heading: bearingOf([p.lon, p.lat], [poi[1], poi[0]]), set: true};
        if (mode === "manually") {
            for (var k = i; k >= 0; k--) {
                if (isNumber(points[k].heading)) return {heading: ((points[k].heading % 360) + 360) % 360, set: true};
            }
        }
        var along = alongRoute(points, i);
        return {heading: along === null ? 0 : along, set: mode === "followWayline" && along !== null};
    }

    // The heading a sideways drag in the view changes at point i: set per point, the last point's at or before it that
    // sets one (`from`), else the shown point's own (`set` false); along the route and toward the POI none (the aircraft
    // is not turned by hand there). {mode, from (index or null), set}
    function turnAt(points, i, mode) {
        if (mode !== "manually" || !points[i]) return {mode: mode, from: null, set: false};
        for (var k = i; k >= 0; k--) {
            if (isNumber(points[k].heading)) return {mode: mode, from: k, set: true};
        }
        return {mode: mode, from: i, set: false};
    }

    function tenth(v) { return Math.round(v * 10) / 10; }
    function signedDegrees(d) { d = ((d % 360) + 360) % 360; return d > 180 ? d - 360 : d; }

    // The aim after a drag of dx, dy pixels from where it was pressed ({pitch, heading}), the view `size` pixels across
    // `fov` degrees: the camera follows the pointer (as FlightHub 2's viewer): dragged up it tilts up, right it turns
    // right. A tenth of a degree; the pitch in the gimbal's range (one not set yet starts straight down), the heading from -180 to 180
    // (null stays null: the heading is not turned).
    function dragAim(start, dx, dy, fov, size) {
        var deg = fov / size, pitch = isNumber(start.pitch) ? start.pitch : MIN_PITCH;
        return {pitch: clampPitch(tenth(pitch - dy * deg)),
                heading: isNumber(start.heading) ? tenth(signedDegrees(start.heading + dx * deg)) : null};
    }

    // The gimbal's pitch at point i and the setting it comes from, which the wheel changes: the last point at or before
    // it that sets its own (`from`, its index), else the route's Gimbal pitch (held from the first point on).
    // {pitch (null where none is set yet), target: "point" | "route", from (the point's index, or null)}
    function pitchAt(points, i, routePitch) {
        for (var k = Math.min(i, points.length - 1); k >= 0; k--) {
            if (isNumber(points[k].pitch)) return {pitch: points[k].pitch, target: "point", from: k};
        }
        return {pitch: isNumber(routePitch) ? routePitch : null, target: "route", from: null};
    }

    // The wheel's steps (up is positive: the gimbal tilts up) from a wheel event, carrying what is left of small moves
    // (a touchpad's) in `rest` ({px}): a mouse's notch is one step, whatever its size in pixels
    function wheelSteps(rest, deltaY, deltaMode) {
        var px = deltaY * (deltaMode === 1 ? LINE_PX : deltaMode === 2 ? PAGE_PX : 1);
        if (Math.abs(px) >= NOTCH_PX / 2) { rest.px = 0; return px < 0 ? 1 : -1; }
        rest.px = (rest.px || 0) + px;
        if (Math.abs(rest.px) < NOTCH_PX) return 0;
        var steps = rest.px < 0 ? 1 : -1;
        rest.px = 0;
        return steps;
    }

    // The next pitch after `steps` (each one degree, five with Shift), rounded to whole degrees and kept in range; a
    // pitch not set yet starts straight down
    function stepPitch(pitch, steps, big) {
        var start = isNumber(pitch) ? pitch : MIN_PITCH, step = big ? 5 : 1;
        // from the whole step at or below it going up, at or above it going down: -44.5 goes to -44 or -45
        var base = steps > 0 ? Math.floor(start / step + 1e-9) * step : Math.ceil(start / step - 1e-9) * step;
        return clampPitch(Math.round(base + steps * step));
    }

    // Where the horizon falls in the square (pixels from its top, the size `size`), or null outside it: a flat world,
    // the camera level (no roll)
    function horizonY(pitch, fov, size) {
        var t = Math.tan(-pitch * RAD) / Math.tan(fov / 2 * RAD);
        if (!isFinite(t) || Math.abs(t) > 1) return null;
        return size / 2 - t * size / 2;
    }

    // The camera's footprint on flat ground `above` meters below it: a ring of [lng, lat] round the photo's edges, the
    // rays at or above the horizon (or reaching farther) cut at `reach` meters. fov: {h, v} of the photo, degrees.
    function footprint(lng, lat, above, heading, pitch, fov, reach) {
        if (!isNumber(above) || above <= 0) return null;
        reach = reach || REACH_M;
        var th = heading * RAD, ph = pitch * RAD;
        var f = [Math.sin(th) * Math.cos(ph), Math.cos(th) * Math.cos(ph), Math.sin(ph)];
        var r = [Math.cos(th), -Math.sin(th), 0];
        var u = [-Math.sin(th) * Math.sin(ph), -Math.cos(th) * Math.sin(ph), Math.cos(ph)];
        var tx = Math.tan(fov.h / 2 * RAD), ty = Math.tan(fov.v / 2 * RAD);
        var mLat = 110540, mLng = 111320 * Math.cos(lat * RAD), ring = [];
        function ground(a, b) {
            var d = [f[0] + a * tx * r[0] + b * ty * u[0], f[1] + a * tx * r[1] + b * ty * u[1], f[2] + a * tx * r[2] + b * ty * u[2]];
            var flat = Math.sqrt(d[0] * d[0] + d[1] * d[1]), x, y;
            var t = d[2] < 0 ? above / -d[2] : Infinity;
            if (t * flat > reach || !isFinite(t)) {
                if (flat < 1e-9) return null;
                x = d[0] / flat * reach; y = d[1] / flat * reach;
            } else {
                x = d[0] * t; y = d[1] * t;
            }
            return [lng + x / mLng, lat + y / mLat];
        }
        var n = EDGE_SAMPLES, corners = [[-1, 1], [1, 1], [1, -1], [-1, -1]];
        for (var side = 0; side < 4; side++) {
            var a = corners[side], b = corners[(side + 1) % 4];
            for (var k = 0; k < n; k++) {
                var g = ground(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n);
                if (g) ring.push(g);
            }
        }
        if (ring.length < 3) return null;
        ring.push(ring[0].slice());
        return ring;
    }

    var COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    function compass(deg) { return COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]; }

    // The pane's line under the view; shot: the fixed-angle photo shown (its index), or none; zoom: the camera's zoom
    // there (shown past 1x)
    function viewText(index, pitch, heading, shot, zoom) {
        var p = isNumber(pitch) ? "gimbal " + Math.round(pitch) + "°" : "gimbal not set (shown straight down)";
        var h = "facing " + Math.round(heading.heading) % 360 + "° " + compass(heading.heading) + (heading.set ? "" : " (a guess)");
        var z = isNumber(zoom) && zoom > 1 ? ", zoom " + Math.round(zoom * 10) / 10 + "x" : "";
        return "Point " + (index + 1) + (isNumber(shot) ? ", photo " + (shot + 1) : "") + ": " + p + ", " + h + z;
    }

    // A fixed-angle photo as the view's target: its heading and pitch, which the wheel and a drag change (target and
    // turn "shot", `from` its index). {heading, pitch, turn}, as headingAt, pitchAt and turnAt give them for the point
    function shotTarget(shot, k) {
        return {heading: {heading: ((shot.heading % 360) + 360) % 360, set: true},
                pitch: {pitch: shot.pitch, target: "shot", from: k}, turn: {mode: "shot", from: k, set: true}};
    }

    // The aim a new fixed-angle photo takes from the view's target: what it shows, to a tenth of a degree (a pitch not
    // set yet: straight down, as shown)
    function shotAim(t) {
        return {heading: tenth(signedDegrees(t.heading.heading)), pitch: isNumber(t.pitch.pitch) ? tenth(t.pitch.pitch) : MIN_PITCH};
    }

    // The pane's line naming the setting the pitch comes from (pitchAt's), which the wheel changes
    function sourceText(pitch) {
        if (pitch.target === "shot") return "Fixed-angle photo " + (pitch.from + 1) + ": drag or scroll to aim it";
        if (pitch.target === "point") return "Pitch from point " + (pitch.from + 1) + "'s own";
        return isNumber(pitch.pitch) ? "Pitch from the route's Gimbal pitch" : "Pitch not set: the view sets the route's Gimbal pitch";
    }

    // The pane's line naming the heading a sideways drag changes (turnAt's), or how to turn where it does not
    function turnText(turn) {
        if (turn.mode === "shot") return "The aircraft turns to the photo's heading, whatever the route's";
        if (turn.mode === "towardPOI") return "Heading toward the POI: move its marker to turn";
        if (turn.mode !== "manually" || turn.from === null) return "Heading along the route: to turn, set Heading to Set per point";
        return turn.set ? "Heading from point " + (turn.from + 1) + "'s own: drag sideways to turn"
                        : "Heading not set: dragging sideways sets point " + (turn.from + 1) + "'s";
    }

    // The dial: a quarter and a bit of a circle from +35 (up) to -90 (straight down), the gimbal a line from its pivot
    function dialPoint(cx, cy, radius, pitch) {
        return [cx + radius * Math.cos(pitch * RAD), cy - radius * Math.sin(pitch * RAD)];
    }

    var SVG = "http://www.w3.org/2000/svg";

    // opts: {maplibregl, map (the editor's), doc, container (the map's), cameras() -> viewCameras(...),
    //        target() -> null or {index, lng, lat, asl (null while the route's heights are not known), heading: {heading,
    //        set}, pitch: pitchAt(...)}, groundAt(lng, lat) -> Promise<meters above sea level or null>,
    //        demSource() (the 3D view's elevation source spec), copied: [source ids of the editor's map to show, in order],
    //        route3d(paneMap, onFrame) -> a route_3d instance on the pane's map (the route in the air, without its discs:
    //        the overlay numbers the points) or null, air() -> {air, takeoff},
    //        onPitch(pitch, target, from) (the wheel or a drag set a pitch: pitchAt's target and from), onHeading(heading, from, mode) (a drag
    //        set the heading of point `from`, or of fixed-angle photo `from` when mode is "shot": turnAt's), target().turn: turnAt(...),
    //        target().shots: null (none offered) or {count, selected (index or null), max}, onShot(k) (a photo's button,
    //        null: the point's), onAddShot(aim) (the add button: {heading, pitch} of the view), onToggle(open),
    //        before (the editor map's layer the footprint goes under)}
    // Returns {open(), close(), toggle(), isOpen(), update() (the point, its pitch or heading, or the route changed),
    //          sync() (the editor's layers changed)}
    function createGimbalView(opts) {
        var doc = opts.doc, M = opts.maplibregl, main = opts.map;
        var pane = null, paneMap = null, overlay = null, footer = null, source = null, turnLine = null, message = null, loaded = false, open = false;
        var shotBar = null, shownShots = null;
        var route = null, shownAir = null, shownTakeoff = null, rest = {px: 0}, footprintRun = 0, last = null, sources = {};

        function el(tag, cls, parent) {
            var e = doc.createElement(tag);
            if (cls) e.className = cls;
            if (parent) parent.appendChild(e);
            return e;
        }

        function build() {
            pane = el("div", "mp-gimbal", opts.container);
            pane.style.width = SIZE + "px";
            var head = el("div", "mp-gimbal-head", pane);
            var title = el("span", "mp-gimbal-title", head);
            title.textContent = "Gimbal view";
            var close = el("button", "btn btn-default btn-xs mp-gimbal-close", head);
            close.type = "button";
            close.title = "Close the Gimbal view";
            close.innerHTML = '<i class="fa fa-times"></i>';
            close.addEventListener("click", function () { setOpen(false); });
            var body = el("div", "mp-gimbal-body", pane);
            body.style.width = SIZE + "px";
            body.style.height = SIZE + "px";
            var mapDiv = el("div", "mp-gimbal-map", body);
            mapDiv.style.width = mapDiv.style.height = SIZE * SCALE + "px";
            mapDiv.style.transform = "scale(" + 1 / SCALE + ")";
            overlay = doc.createElementNS(SVG, "svg");
            overlay.setAttribute("class", "mp-gimbal-overlay");
            overlay.setAttribute("width", SIZE);
            overlay.setAttribute("height", SIZE);
            body.appendChild(overlay);
            message = el("div", "mp-gimbal-message", body);
            message.hidden = true;
            shotBar = el("div", "mp-gimbal-shots", pane);
            shotBar.hidden = true;
            shotBar.addEventListener("click", onShotButton);
            footer = el("div", "mp-gimbal-text", pane);
            source = el("div", "mp-gimbal-source", pane);
            turnLine = el("div", "mp-gimbal-turn", pane);
            var hint = el("div", "mp-gimbal-hint", pane);
            hint.title = "Pick a fixed-angle photo below the view to aim it instead of the point";
            hint.textContent = "Drag to aim; scroll to tilt (Shift: 5° a notch). A rendering of the map, not a camera preview.";

            // the editor's map neither pans nor zooms under the pane
            ["pointerdown", "mousedown", "touchstart", "click", "dblclick", "contextmenu", "mousemove"].forEach(function (type) {
                pane.addEventListener(type, function (e) { e.stopPropagation(); });
            });
            body.addEventListener("wheel", onWheel, {passive: false});
            dragToAim(body);
            dragByHead(head);

            paneMap = new M.Map({container: mapDiv, interactive: false, attributionControl: false, maxPitch: 180, maxZoom: 24,
                                 centerClampedToGround: false, fadeDuration: 0, pixelRatio: pixelRatio(),
                                 style: {version: 8, sources: {}, layers: [], sky: SKY}, center: main.getCenter(), zoom: 16});
            paneMap.on("load", function () {
                loaded = true;
                sync();
                route = opts.route3d ? opts.route3d(paneMap, function () { if (open && last) drawOverlay(last); }) : null;
                if (route) route.show(true);
                update();
            });
        }

        // The pane moves by its head, within the map
        function dragByHead(head) {
            head.addEventListener("mousedown", function (e) {
                if (e.target.closest && e.target.closest("button")) return;
                e.preventDefault();
                var box = opts.container.getBoundingClientRect(), start = pane.getBoundingClientRect();
                var dx = e.clientX - start.left, dy = e.clientY - start.top;
                function move(ev) {
                    var x = Math.max(0, Math.min(box.width - pane.offsetWidth, ev.clientX - box.left - dx));
                    var y = Math.max(0, Math.min(box.height - pane.offsetHeight, ev.clientY - box.top - dy));
                    pane.style.left = x + "px"; pane.style.top = y + "px"; pane.style.right = "auto"; pane.style.bottom = "auto";
                }
                // caught before the pane, which stops the moves over it from reaching the editor's map
                function up() { doc.removeEventListener("mousemove", move, true); doc.removeEventListener("mouseup", up, true); }
                doc.addEventListener("mousemove", move, true);
                doc.addEventListener("mouseup", up, true);
            });
        }

        // Press and drag to aim: the pitch into the setting it comes from (as the wheel), the heading, set per point, into
        // the point turnAt names; what each goes into is taken when pressed. Moves are applied once a frame.
        function dragToAim(body) {
            var start = null, pending = null, frame = null;
            function apply() {
                frame = null;
                if (!start || !pending) return;
                var aim = dragAim(start, pending.x - start.x, pending.y - start.y, last ? last.fov : squareFov(zoomCameras(opts.cameras(), start.zoom)), SIZE);
                pending = null;
                if (aim.pitch !== start.shownPitch) { start.shownPitch = aim.pitch; opts.onPitch(aim.pitch, start.target, start.from); }
                if (aim.heading !== null && aim.heading !== start.shownHeading && opts.onHeading) {
                    start.shownHeading = aim.heading;
                    opts.onHeading(aim.heading, start.turnFrom, start.turnMode);
                }
            }
            body.addEventListener("pointerdown", function (e) {
                if (e.button !== 0) return;
                var t = opts.target();
                if (!t) return;
                e.preventDefault();
                var turnFrom = t.turn ? t.turn.from : null;
                start = {x: e.clientX, y: e.clientY, pitch: t.pitch.pitch, target: t.pitch.target, from: t.pitch.from,
                         heading: turnFrom === null ? null : t.heading.heading, turnFrom: turnFrom, turnMode: t.turn ? t.turn.mode : null,
                         shownPitch: t.pitch.pitch, shownHeading: null};
                start.shownHeading = start.heading === null ? null : tenth(signedDegrees(start.heading));
                if (body.setPointerCapture && e.pointerId !== undefined) { try { body.setPointerCapture(e.pointerId); } catch (err) { /* the drag still works inside the pane */ } }
                body.classList.add("mp-gimbal-dragging");
            });
            body.addEventListener("pointermove", function (e) {
                if (!start) return;
                pending = {x: e.clientX, y: e.clientY};
                if (frame === null) frame = root.requestAnimationFrame ? root.requestAnimationFrame(apply) : (apply(), null);
            });
            function end(e) {
                if (!start) return;
                if (e && e.clientX !== undefined) pending = {x: e.clientX, y: e.clientY};
                if (frame !== null && root.cancelAnimationFrame) root.cancelAnimationFrame(frame);
                apply();
                start = null;
                body.classList.remove("mp-gimbal-dragging");
            }
            body.addEventListener("pointerup", end);
            body.addEventListener("pointercancel", function () { end(null); });
        }

        // The buttons under the view: the point's aim, each fixed-angle photo, and one to add a photo at the view's angle
        function showShots(shots) {
            if (!shotBar) return;
            var key = shots ? JSON.stringify(shots) : null;
            if (key === shownShots) return;
            shownShots = key;
            shotBar.hidden = !shots;
            while (shotBar.firstChild) shotBar.removeChild(shotBar.firstChild);
            if (!shots) return;
            function button(text, value, title, active) {
                var b = el("button", "btn btn-default btn-xs" + (active ? " active" : ""), shotBar);
                b.type = "button";
                b.textContent = text;
                b.title = title;
                b.setAttribute("data-shot", value);
                return b;
            }
            button("Point", "point", "The point's own heading and pitch", shots.selected === null);
            for (var k = 0; k < shots.count; k++) button(String(k + 1), String(k), "Fixed-angle photo " + (k + 1) + ": shown and aimed here", shots.selected === k);
            var add = button("+ Photo at this angle", "add", "A fixed-angle photo at the angle shown, then aimed by dragging", false);
            add.disabled = shots.count >= shots.max;
        }

        function onShotButton(e) {
            var b = e.target.closest ? e.target.closest("button") : null;
            if (!b || b.disabled) return;
            var value = b.getAttribute("data-shot"), t = opts.target();
            if (value === "add") { if (t && opts.onAddShot) opts.onAddShot(shotAim(t)); return; }
            if (opts.onShot) opts.onShot(value === "point" ? null : parseInt(value, 10));
        }

        function onWheel(e) {
            e.preventDefault();
            e.stopPropagation();
            var t = opts.target();
            if (!t) return;
            var steps = wheelSteps(rest, e.deltaY, e.deltaMode);
            if (!steps) return;
            var next = stepPitch(t.pitch.pitch, steps, e.shiftKey);
            if (next !== t.pitch.pitch) opts.onPitch(next, t.pitch.target, t.pitch.from);
        }

        // The editor's sources the pane shows (the basemap, a task's orthophoto) and the elevation, as on the editor's
        // map; a source whose spec changed is put back
        function sync() {
            if (!open || !loaded) return;
            var style = main.getStyle ? main.getStyle() : null, wanted = {};
            (opts.copied || []).forEach(function (id) { if (style && style.sources && style.sources[id]) wanted[id] = style.sources[id]; });
            // the elevation: new tiles of the same source (the lidar's, built further) by setTiles, another source anew
            var dem = opts.demSource(), demKey = JSON.stringify(dem), demKind = JSON.stringify(Object.assign({}, dem, {tiles: null}));
            if (sources["mp-dem"] !== demKey) {
                var had = paneMap.getSource("mp-dem");
                if (had && had.setTiles && sources.demKind === demKind) {
                    had.setTiles(dem.tiles);
                } else {
                    paneMap.setTerrain(null);
                    if (had) paneMap.removeSource("mp-dem");
                    paneMap.addSource("mp-dem", dem);
                    paneMap.setTerrain({source: "mp-dem", exaggeration: 1});
                }
                sources["mp-dem"] = demKey;
                sources.demKind = demKind;
            }
            var below = route && paneMap.getLayer(route.layer.id) ? route.layer.id : undefined;
            (opts.copied || []).forEach(function (id) {
                var key = wanted[id] ? JSON.stringify(wanted[id]) : null;
                if (sources[id] === key) return;
                if (paneMap.getLayer(id)) paneMap.removeLayer(id);
                if (paneMap.getSource(id)) paneMap.removeSource(id);
                sources[id] = key;
                if (!key) return;
                paneMap.addSource(id, wanted[id]);
                // in the editor's order: each above the ones before it
                var after = (opts.copied || []).slice(opts.copied.indexOf(id) + 1).filter(function (other) { return paneMap.getLayer(other); })[0];
                paneMap.addLayer({id: id, type: "raster", source: id}, after || below);
            });
        }

        function setText(text, from, turn) {
            if (footer) footer.textContent = text;
            if (source) source.textContent = from || "";
            if (turnLine) turnLine.textContent = turn || "";
        }
        function pixelRatio() { return (root.devicePixelRatio || 1) / SCALE; }
        function setMessage(text) { if (!message) return; message.textContent = text || ""; message.hidden = !text; }

        // Puts the camera at the point and draws the overlay
        function update() {
            if (!open) return;
            var t = opts.target();
            if (opts.air && route) {
                var a = opts.air();
                if (a.air !== shownAir || JSON.stringify(a.takeoff) !== JSON.stringify(shownTakeoff)) {
                    shownAir = a.air; shownTakeoff = a.takeoff;
                    route.setAir(a.air, a.takeoff);
                }
            }
            showShots(t ? t.shots || null : null);
            if (!t) { last = null; setText(""); setMessage("Add a point to the route to see the view from it."); drawOverlay(null); showFootprint(null); return; }
            var pitch = isNumber(t.pitch.pitch) ? t.pitch.pitch : MIN_PITCH;
            setText(viewText(t.index, t.pitch.pitch, t.heading, t.shots ? t.shots.selected : null, t.zoom), sourceText(t.pitch), t.turn ? turnText(t.turn) : "");
            if (!isNumber(t.asl)) {
                setMessage("Waiting for the route's heights: the view needs the plan (and, in ASL, the takeoff point's ground height).");
                last = null;
                drawOverlay(null);
                showFootprint(null);
                return;
            }
            setMessage("");
            var cams = zoomCameras(opts.cameras(), t.zoom), fov = squareFov(cams);
            if (loaded) {
                if (paneMap.getPixelRatio && paneMap.getPixelRatio() !== pixelRatio()) paneMap.setPixelRatio(pixelRatio());  // the browser zoomed
                paneMap.setVerticalFieldOfView(fov);
                paneMap.jumpTo(paneMap.calculateCameraOptionsFromCameraLngLatAltRotation([t.lng, t.lat], t.asl, t.heading.heading, mapPitch(pitch)));
            }
            last = {t: t, pitch: pitch, cams: cams, fov: fov};
            drawOverlay(last);
            showFootprint(last);
        }

        // -- the overlay: frames, crosshairs, horizon, dial, the route's point numbers --------------------------------

        function svg(tag, attrs, parent) {
            var e = doc.createElementNS(SVG, tag);
            Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
            (parent || overlay).appendChild(e);
            return e;
        }

        function drawOverlay(view) {
            if (!overlay) return;
            while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
            if (!view) return;
            var s = SIZE, c = s / 2;
            function rect(cam, cls) {
                var r = frameRect(cam, view.fov);
                svg("rect", {x: r.x * s, y: r.y * s, width: r.w * s, height: r.h * s, "class": cls});
            }
            if (view.cams.showWide) rect(view.cams.wide, "mp-gimbal-frame");
            // the thermal camera does not zoom: its frame is left out once it covers the whole zoomed view
            if (view.cams.showIr && frameRect(view.cams.ir, view.fov).w < 1) rect(view.cams.ir, "mp-gimbal-frame mp-gimbal-frame-ir");
            var y = horizonY(view.pitch, view.fov, s);
            if (y !== null) {
                svg("line", {x1: 0, y1: y, x2: s, y2: y, "class": "mp-gimbal-horizon"});
                var label = svg("text", {x: 6, y: y - 4, "class": "mp-gimbal-label"});
                label.textContent = "horizon";
            }
            [[c - 22, c, c - 6, c], [c + 6, c, c + 22, c], [c, c - 22, c, c - 6], [c, c + 6, c, c + 22]].forEach(function (l) {
                svg("line", {x1: l[0], y1: l[1], x2: l[2], y2: l[3], "class": "mp-gimbal-cross"});
            });
            svg("circle", {cx: c, cy: c, r: 3, "class": "mp-gimbal-cross"});
            drawDial(view.pitch);
            drawNumbers();
        }

        // Bottom left: the pitch on an arc from +35 to -90, the gimbal a line from its pivot, its angle beside it
        function drawDial(pitch) {
            var cx = 18, cy = SIZE - 66, radius = 48;
            var g = svg("g", {"class": "mp-gimbal-dial"});
            var a = dialPoint(cx, cy, radius, MAX_PITCH), b = dialPoint(cx, cy, radius, MIN_PITCH);
            svg("path", {d: "M " + a[0] + " " + a[1] + " A " + radius + " " + radius + " 0 0 1 " + b[0] + " " + b[1], "class": "mp-gimbal-arc"}, g);
            [30, 0, -30, -60, -90].forEach(function (tick) {
                var p = dialPoint(cx, cy, radius - 5, tick), q = dialPoint(cx, cy, radius + 1, tick);
                svg("line", {x1: p[0], y1: p[1], x2: q[0], y2: q[1], "class": "mp-gimbal-tick"}, g);
            });
            var end = dialPoint(cx, cy, radius + 6, pitch);
            svg("line", {x1: cx, y1: cy, x2: end[0], y2: end[1], "class": "mp-gimbal-needle"}, g);
            svg("circle", {cx: cx, cy: cy, r: 3, "class": "mp-gimbal-pivot"}, g);
            var text = svg("text", {x: cx + 8, y: cy - 6, "class": "mp-gimbal-angle"}, g);
            text.textContent = Math.round(pitch) + "°";
        }

        // The route's other points, numbered where they are in view (the route's line is drawn by route_3d)
        function drawNumbers() {
            if (!route || !last || !route.resolved()) return;
            var path = route.resolved().points && route.resolved().points[0];
            if (!path) return;
            path.forEach(function (p, i) {
                if (i === last.t.index) return;
                var at = route.project(p[0], p[1], p[2]);     // in the pane's map's pixels: SCALE times the square's
                if (at) at = {x: at.x / SCALE, y: at.y / SCALE};
                if (!at || at.x < 0 || at.y < 0 || at.x > SIZE || at.y > SIZE) return;
                svg("circle", {cx: at.x, cy: at.y, r: 8, "class": "mp-gimbal-point"});
                var n = svg("text", {x: at.x, y: at.y + 3.5, "class": "mp-gimbal-point-text"});
                n.textContent = String(i + 1);
            });
        }

        // -- the footprint on the editor's map ------------------------------------------------------------------------

        function showFootprint(view) {
            var run = ++footprintRun;
            if (!view) { setFootprint(null); return; }
            var cam = view.cams.showWide ? view.cams.wide : view.cams.ir;
            opts.groundAt(view.t.lng, view.t.lat).then(function (ground) {
                if (run !== footprintRun) return;
                var ring = isNumber(ground) ? footprint(view.t.lng, view.t.lat, view.t.asl - ground, view.t.heading.heading, view.pitch, cameraFov(cam), REACH_M) : null;
                setFootprint(ring);
            }, function () { if (run === footprintRun) setFootprint(null); });
        }

        function setFootprint(ring) {
            var data = {type: "FeatureCollection", features: ring ? [{type: "Feature", properties: {}, geometry: {type: "Polygon", coordinates: [ring]}}] : []};
            var src = main.getSource(FOOTPRINT);
            if (!src) {
                // not isStyleLoaded: it stays false while any tile loads (the editor's map has its style by then)
                if (!ring) return;
                main.addSource(FOOTPRINT, {type: "geojson", data: data});
                var before = opts.before && main.getLayer(opts.before) ? opts.before : undefined;
                main.addLayer({id: FOOTPRINT + "-fill", type: "fill", source: FOOTPRINT, paint: {"fill-color": "#00acc1", "fill-opacity": 0.15}}, before);
                main.addLayer({id: FOOTPRINT, type: "line", source: FOOTPRINT, paint: {"line-color": "#00acc1", "line-width": 2}}, before);
                return;
            }
            src.setData(data);
        }

        function removeFootprint() {
            footprintRun++;
            [FOOTPRINT, FOOTPRINT + "-fill"].forEach(function (id) { if (main.getLayer(id)) main.removeLayer(id); });
            if (main.getSource(FOOTPRINT)) main.removeSource(FOOTPRINT);
        }

        function setOpen(on) {
            on = !!on;
            if (on === open) return;
            open = on;
            if (on) {
                if (!pane) build(); else pane.hidden = false;
                if (paneMap) paneMap.resize();
                sync();
                update();
            } else {
                if (pane) pane.hidden = true;
                removeFootprint();
            }
            if (opts.onToggle) opts.onToggle(open);
        }

        return {
            open: function () { setOpen(true); }, close: function () { setOpen(false); },
            toggle: function () { setOpen(!open); }, isOpen: function () { return open; },
            update: update, sync: sync
        };
    }

    var api = {createGimbalView: createGimbalView, mapPitch: mapPitch, cameraFov: cameraFov, viewCameras: viewCameras,
               squareFov: squareFov, zoomCameras: zoomCameras, frameRect: frameRect, headingAt: headingAt, turnAt: turnAt, dragAim: dragAim, shotTarget: shotTarget, shotAim: shotAim, turnText: turnText, pitchAt: pitchAt, wheelSteps: wheelSteps,
               stepPitch: stepPitch, horizonY: horizonY, footprint: footprint, compass: compass, viewText: viewText, sourceText: sourceText,
               dialPoint: dialPoint, MIN_PITCH: MIN_PITCH, MAX_PITCH: MAX_PITCH, SIZE: SIZE, FOOTPRINT: FOOTPRINT};
    root.MissionPlannerGimbalView = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : {});
