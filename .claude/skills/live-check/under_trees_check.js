// Live check of the open space under trees (Phase 28), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/under_trees_check.js <port> <out folder> <route name>
// Copies the area route named <route name> (an area over trees with USGS lidar classed by vegetation; the place is not
// printed) as "Live check trees", opens it with the lidar on and waits while its units build (units built before
// SURFACE_VERSION 4 are built again once). Then reads the zoom-18 surface and gap tiles round the area's middle (as the
// editors do, decoded here) and finds a stretch of about 11 m with at least 5 m open under the canopy all round it, a
// flat lawn (the takeoff point) and a solid stretch (a roof, or trees with nothing open under them). Two ALT waypoint
// routes from the lawn, at the middle of the open space: "Live check trees under" through the gap (expected: the side
// panel's line says it passes under trees, purple, none red; purple on the 2D map), "Live check trees roof" through
// the solid stretch (red). Over the first, the pointer tooltip over the line and a Pointer dot say "open up to".
// Screenshots in 2D and 3D. Deletes its routes.
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const P = require(path.join(repo, 'mission_planner/public/pointer_height.js'));
const port = process.argv[2] || '8009', out = process.argv[3], sourceName = process.argv[4];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const errors = [], problems = [];
const log = (...a) => console.log(...a);
const expect = (ok, what) => { log((ok ? '  ok   ' : '  FAIL ') + what); if (!ok) problems.push(what); };

const INIT = () => { let ml; Object.defineProperty(window, 'maplibregl', {configurable: true, get: () => ml, set: v => {
  const o = Object.assign({}, v); o.Map = class extends v.Map { constructor(a) { super(a); window.__mpMap = this; } }; ml = o; }}); };

async function api(page, method, p, body) {
  return page.evaluate(async ([method, p, body, SLUG]) => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
    const res = await fetch('/api/plugins/' + SLUG + '/' + p, {method, headers: {'Content-Type': 'application/json', 'X-CSRFToken': csrf}, body: body ? JSON.stringify(body) : undefined});
    let data = null; try { data = await res.json(); } catch (e) {}
    return {status: res.status, data};
  }, [method, p, body, SLUG]);
}

const said = page => page.evaluate(() => { const e = document.getElementById('mp-collisions'); return e && !e.hidden ? {text: e.textContent, cls: e.className} : null; });
const status = page => page.evaluate(() => { const b = document.querySelector('.mp-lidar-status'); return b && !b.hidden ? b.textContent : ''; });

async function untilBuilt(page) {
  const start = Date.now();
  let text = await status(page);
  while (Date.now() - start < 10 * 60 * 1000) {
    await page.waitForTimeout(2000);
    text = await status(page);
    if (!/Building/.test(text)) break;
  }
  log('  lidar ready after ' + Math.round((Date.now() - start) / 1000) + ' s' + (text ? ' (' + text + ')' : ''));
}

async function open(page, id) {
  await page.goto(base + '/plugins/' + SLUG + '/route/' + id);
  await page.waitForSelector('.mp-layers-button');
  await untilBuilt(page);
  for (let i = 0; i < 60 && !(await said(page)); i++) await page.waitForTimeout(250);
}

async function setMargin(page, value) {
  const before = JSON.stringify(await said(page));
  await page.evaluate(v => { const i = document.getElementById('mp-collision-margin'); i.value = v; i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new Event('change', {bubbles: true})); }, String(value));
  for (let i = 0; i < 40 && JSON.stringify(await said(page)) === before; i++) await page.waitForTimeout(250);
  return said(page);
}

// A zoom-18 tile's pixels (RGBA), fetched by the logged-in page, decoded here as the editors do; null when missing
async function tilePixels(page, kind, x, y, v) {
  const b64 = await page.evaluate(async ([url]) => {
    const r = await fetch(url, {credentials: 'same-origin'});
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }, ['/api/plugins/' + SLUG + '/lidar/' + kind + '/18/' + x + '/' + y + '.png?v=' + v]);
  if (!b64) return null;
  const buf = Buffer.from(b64, 'base64');
  return P.decodePng(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), bytes => Promise.resolve(new Uint8Array(zlib.inflateSync(Buffer.from(bytes)))));
}

const N = 3 * 256;
const lngLatOf = (x0, y0, col, row) => {
  const n = Math.pow(2, 18) * 256, wx = x0 * 256 + col + 0.5, wy = y0 * 256 + row + 0.5;
  return [wx / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * wy / n))) * 180 / Math.PI];
};

// The surface (S), the gaps' floor (F) and height (H, 0: none) of the 3 x 3 zoom-18 tiles round a point
async function grids(page, lng, lat, v) {
  const t = P.tileAt(lng, lat, 18), x0 = t.x - 1, y0 = t.y - 1;
  const S = new Float64Array(N * N), F = new Float64Array(N * N), H = new Float64Array(N * N);
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
    const s = await tilePixels(page, 'tiles', x0 + i, y0 + j, v), g = await tilePixels(page, 'gaps', x0 + i, y0 + j, v);
    if (!s || !g) throw new Error('a surface or gap tile is missing');
    for (let py = 0; py < 256; py++) for (let px = 0; px < 256; px++) {
      const k = (j * 256 + py) * N + i * 256 + px, gp = P.gapPixel(g, px, py);
      S[k] = P.decodePixel(s, px, py);
      if (gp) { F[k] = gp.floor; H[k] = gp.height; }
    }
  }
  return {S, F, H, x0, y0};
}

const RUN = 24, HALF = 4;      // pixels: a stretch about 11 m long, checked 4 pixels (about 1.8 m) to each side

function findGap(g) {
  let best = null;
  for (let r = HALF; r < N - HALF; r += 2) for (let c = HALF; c < N - RUN - HALF; c += 2) {
    let fmax = -Infinity, cmin = Infinity, smin = Infinity, ok = true;
    for (let rr = r - HALF; rr <= r + HALF && ok; rr++) for (let cc = c - HALF; cc <= c + RUN + HALF; cc++) {
      const k = rr * N + cc;
      if (!g.H[k]) { ok = false; break; }
      fmax = Math.max(fmax, g.F[k]); cmin = Math.min(cmin, g.F[k] + g.H[k]); smin = Math.min(smin, g.S[k]);
    }
    if (!ok || cmin - fmax < 5) continue;
    const height = (fmax + cmin) / 2;
    if (smin < height + 3) continue;                              // the canopy over it: inside the surface, not clear
    if (!best || cmin - fmax > best.open) best = {r, c, height, open: cmin - fmax, floor: fmax, ceiling: cmin, top: smin};
  }
  return best;
}

function findLawn(g, near) {
  let best = null;
  for (let r = 6; r < N - 6; r += 3) for (let c = 6; c < N - 6; c += 3) {
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let rr = r - 6; rr <= r + 6 && ok; rr++) for (let cc = c - 6; cc <= c + 6; cc++) {
      const k = rr * N + cc;
      if (g.H[k]) { ok = false; break; }
      lo = Math.min(lo, g.S[k]); hi = Math.max(hi, g.S[k]);
    }
    if (!ok || hi - lo > 0.3 || lo > near.floor + 1) continue;
    const d = (r - near.r) ** 2 + (c - near.c) ** 2;
    if (!best || d < best.d) best = {r, c, ground: g.S[r * N + c], d};
  }
  return best;
}

function findSolid(g, height) {
  for (let r = HALF; r < N - HALF; r += 2) for (let c = HALF; c < N - RUN - HALF; c += 2) {
    let ok = true;
    for (let rr = r - HALF; rr <= r + HALF && ok; rr++) for (let cc = c - HALF; cc <= c + RUN + HALF; cc++) {
      const k = rr * N + cc;
      if (g.H[k] || g.S[k] < height + 3) { ok = false; break; }
    }
    if (ok) return {r, c};
  }
  return null;
}

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-accelerated-2d-canvas']});
  const context = await browser.newContext({viewport: {width: 1400, height: 900}});
  await context.addInitScript(INIT);
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text() + ' ' + ((m.location() || {}).url || '')); });
  page.on('dialog', d => d.accept());
  await page.goto(base + '/login/');
  await page.fill('input[name=username]', process.env.MP_ADMIN_USER);
  await page.fill('input[name=password]', process.env.MP_ADMIN_PASSWORD);
  await Promise.all([page.waitForNavigation(), page.click('button[type=submit], input[type=submit]')]);
  const routes = (await api(page, 'GET', 'routes')).data;
  log('routes before', routes.map(r => r.id));
  await page.evaluate(() => { localStorage.setItem('mission-planner:lidar', 'on'); localStorage.setItem('mission-planner:units', 'metric'); });
  const made = [];
  try {
    const found = routes.find(r => r.name === sourceName);
    if (!found) throw new Error('no route named ' + sourceName);
    const src = (await api(page, 'GET', 'routes/' + found.id)).data;
    const copy = await api(page, 'POST', 'routes', {name: 'Live check trees', route_type: src.route_type, model: src.model, settings: src.settings});
    made.push(copy.data.id);
    log('area route');
    await open(page, copy.data.id);
    log('  line:', JSON.stringify(await said(page)));
    const poly = src.settings.polygon;
    const center = poly.reduce((a, p) => [a[0] + p[0] / poly.length, a[1] + p[1] / poly.length], [0, 0]);
    const unitsBox = [center[0] - 0.001, center[1] - 0.001, center[0] + 0.001, center[1] + 0.001];
    const units = (await page.evaluate(async b => (await (await fetch('/api/plugins/mission_planner/lidar/surface?bounds=' + b.join(','))).json()).units, unitsBox));
    const t15 = P.tileAt(center[0], center[1], 15);
    const unit = units.find(u => u.x === t15.x && u.y === t15.y);
    expect(unit && unit.state === 'done', 'the unit under the area is built');

    const g = await grids(page, center[0], center[1], unit.v);
    const openPixels = g.H.reduce((n, h) => n + (h > 0), 0);
    log('  gap pixels round the middle: ' + openPixels + ' of ' + N * N);
    expect(openPixels > 0, 'the gap tiles have open space under trees');
    const gap = findGap(g);
    if (!gap) throw new Error('no stretch with 5 m open under the canopy found');
    log('  a stretch under trees: open ' + gap.open.toFixed(1) + ' m, the canopy ' + (gap.top - gap.height).toFixed(1) + ' m over its middle');
    const lawn = findLawn(g, gap);
    if (!lawn) throw new Error('no flat lawn found');
    const solid = findSolid(g, gap.height);
    log('  a solid stretch: ' + (solid ? 'found' : 'none'));
    const toLatLon = (c, r) => { const ll = lngLatOf(g.x0, g.y0, c, r); return [+ll[1].toFixed(9), +ll[0].toFixed(9)]; };
    const takeoff = toLatLon(lawn.c, lawn.r);
    const above = +(gap.height - lawn.ground).toFixed(2);
    const route = (name, s) => {
      const points = [toLatLon(s.c, s.r), toLatLon(s.c + RUN, s.r)].map(p => ({lat: p[0], lon: p[1], height: above}));
      return api(page, 'POST', 'routes', {name, route_type: 'waypoint', model: 'm4t', settings: {height: String(above), height_mode: 'alt', takeoff, points}});
    };

    log('waypoint route under the trees');
    const under = await route('Live check trees under', gap);
    made.push(under.data.id);
    await open(page, under.data.id);
    const s1 = await setMargin(page, 1);
    log('  1 m:', JSON.stringify(s1));
    expect(s1 && /passes under trees in \d+ place/.test(s1.text) && /mp-under/.test(s1.cls) && !/red on the map/.test(s1.text),
           'the line says it passes under trees, purple, nothing red');
    const mid = lngLatOf(g.x0, g.y0, gap.c + RUN / 2, gap.r);
    await page.evaluate(c => new Promise(r => { window.__mpMap.jumpTo({center: c, zoom: 19.5, pitch: 0, bearing: 0}); window.__mpMap.once('idle', r); }), mid);
    await page.waitForTimeout(1500);
    const kinds = await page.evaluate(() => [...new Set(window.__mpMap.querySourceFeatures('mp-route-3d-flat').map(f => f.properties.kind))]);
    log('  2D stretches:', JSON.stringify(kinds));
    expect(kinds.includes('under') && !kinds.includes('inside'), 'purple on the 2D map, no red');
    await page.screenshot({path: path.join(out, 'trees-' + port + '-2d.png')});
    const xy = await page.evaluate(c => window.__mpMap.project(c), mid);
    const box = await page.evaluate(() => { const r = window.__mpMap.getContainer().getBoundingClientRect(); return {x: r.left, y: r.top}; });
    await page.mouse.move(box.x + xy.x, box.y + xy.y);
    await page.waitForTimeout(800);
    const tip = await page.evaluate(() => { const t = document.querySelector('.mp-pointer-height'); return t && !t.hidden ? t.textContent : null; });
    log('  tooltip over the line:', tip);
    expect(/route .* below, open up to .* above the ground/.test(tip || ''), 'the tooltip over the line says the open space');
    await page.click('[data-tool="pointer"]');
    await page.mouse.click(box.x + xy.x, box.y + xy.y + 3);
    await page.waitForTimeout(1200);
    const dot = await page.evaluate(() => [...document.querySelectorAll('.mp-measure-label')].map(e => e.textContent));
    log('  Pointer dot:', JSON.stringify(dot));
    expect(dot.length === 1 && /ASL, open up to/.test(dot[0]), 'a Pointer dot there says the open space');
    await page.click('.mp-layers-button');
    await page.click('.mp-layers-view:has-text("3D")');
    await page.click('.mp-layers-button');
    await page.evaluate(c => new Promise(r => { window.__mpMap.jumpTo({center: c, zoom: 19.3, pitch: 65, bearing: 20}); window.__mpMap.once('idle', r); }), mid);
    await page.waitForTimeout(2500);
    log('  3D line:', JSON.stringify(await said(page)));
    await page.screenshot({path: path.join(out, 'trees-' + port + '-3d.png')});

    if (solid) {
      log('waypoint route into the solid stretch');
      const roof = await route('Live check trees roof', solid);
      made.push(roof.data.id);
      await open(page, roof.data.id);
      const s2 = await setMargin(page, 1);
      log('  1 m:', JSON.stringify(s2));
      expect(s2 && /red on the map/.test(s2.text) && /mp-hit/.test(s2.cls), 'through solid canopy or a roof it is red');
    }
  } catch (e) {
    log('ERROR', e.message);
    problems.push(e.message);
  } finally {
    await page.goto(base + '/plugins/' + SLUG + '/');
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    log('routes after', (await api(page, 'GET', 'routes')).data.map(r => r.id));
    log('console errors', errors);
    log(problems.length ? 'FAILED: ' + problems.join('; ') : 'all passed');
    await browser.close();
  }
})();
