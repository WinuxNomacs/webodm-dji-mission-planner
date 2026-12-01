// Live check of the Gimbal view (Phase 29), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/gimbal_view_check.js <port> <out folder> [lidar [area route id]]
// Imports the oblique AGL sample for its place, makes an ALT waypoint route there (4 points 60 m up, the route's gimbal
// pitch -45), opens the Gimbal view by the route's pitch button: the camera's line, the footprint layer on the map,
// screenshots at -45 (its map drawn at 4x and shrunk); scrolls up to 0 (the route's pitch field follows and flashes),
// Shift-scrolls to -90; on point 3 (no pitch of its own) the wheel still changes the route's; typed a pitch of its own,
// the wheel changes point 3's; on point 4 too (held from point 3); a drag along the route only tilts (Phase 30); set per
// point, a drag on point 4 tilts and turns it (its Heading field follows); saves and reads the saved settings; closes it
// (the footprint goes). Lidar off unless "lidar" (then the units round the route are built: clear them after as in
// SKILL.md); with an area route's id after it, the route is made at the middle of that route's area instead (a place
// whose lidar is built already), and the sample is not imported. Deletes its routes.
const path = require('path');
const fs = require('fs');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const port = process.argv[2] || '8009', out = process.argv[3], withLidar = process.argv[4] === 'lidar', placeRoute = process.argv[5];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const KMZ = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-testkmz-oblique-AGL.kmz');
const errors = [];
const log = (...a) => console.log(...a);
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; log((ok ? '  ok   ' : '  FAIL ') + what); };

async function api(page, method, p, body) {
  return page.evaluate(async ([method, p, body, SLUG]) => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
    const res = await fetch('/api/plugins/' + SLUG + '/' + p, {method, headers: {'Content-Type': 'application/json', 'X-CSRFToken': csrf}, body: body ? JSON.stringify(body) : undefined});
    let data = null; try { data = await res.json(); } catch (e) {}
    return {status: res.status, data};
  }, [method, p, body, SLUG]);
}

async function scroll(page, notches, shift) {
  const box = await page.$eval('.mp-gimbal-body', e => { const r = e.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; });
  await page.mouse.move(box.x, box.y);
  if (shift) await page.keyboard.down('Shift');
  for (let i = 0; i < Math.abs(notches); i++) { await page.mouse.wheel(0, notches > 0 ? -100 : 100); await page.waitForTimeout(15); }
  if (shift) await page.keyboard.up('Shift');
  await page.waitForTimeout(1500);
}

// Press and drag in the pane from its middle by dx, dy pixels, in steps
async function drag(page, dx, dy) {
  const box = await page.$eval('.mp-gimbal-body', e => { const r = e.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(box.x + dx * i / 10, box.y + dy * i / 10); await page.waitForTimeout(30); }
  await page.mouse.up();
  await page.waitForTimeout(1500);
}

const paneText = page => page.$eval('.mp-gimbal-text', e => e.textContent);
const shot = (page, name) => page.screenshot({path: path.join(out, 'gimbal-' + name + '.png')});
const paneShot = (page, name) => page.locator('.mp-gimbal').screenshot({path: path.join(out, 'gimbal-pane-' + name + '.png')});
// The footprint's layer on the editor's map: the map is not a global, so its canvas is read for the outline's colour
async function footprintShown(page) {
  return page.evaluate(() => {
    const c = document.querySelector('#mp-map canvas.maplibregl-canvas'), gl = c.getContext('webgl2') || c.getContext('webgl');
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let n = 0;
    for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - 0) < 30 && Math.abs(px[i + 1] - 172) < 30 && Math.abs(px[i + 2] - 193) < 30) n++;
    return n;
  });
}

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  const context = await browser.newContext({viewport: {width: 1400, height: 900}});
  await context.addInitScript(on => { try { window.localStorage.setItem('mission-planner:lidar', on ? 'on' : 'off'); } catch (e) { /* none */ } }, withLidar);
  // the editor's canvas is read back for the footprint: keep its drawing buffer
  await context.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) { return get.call(this, type, Object.assign({}, attrs, {preserveDrawingBuffer: true})); };
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', d => d.accept());
  await page.goto(base + '/login/');
  await page.fill('input[name=username]', process.env.MP_ADMIN_USER);
  await page.fill('input[name=password]', process.env.MP_ADMIN_PASSWORD);
  await Promise.all([page.waitForNavigation(), page.click('button[type=submit], input[type=submit]')]);
  const before = (await api(page, 'GET', 'routes')).data.map(r => r.id);
  log('routes before', before);
  const made = [];
  try {
    let lat0, lon0;
    if (placeRoute) {
      const poly = (await api(page, 'GET', 'routes/' + placeRoute)).data.settings.polygon;
      lon0 = poly.reduce((a, p) => a + p[0] / poly.length, 0);
      lat0 = poly.reduce((a, p) => a + p[1] / poly.length, 0);
      await page.goto(base + '/plugins/' + SLUG + '/route/' + placeRoute);     // only read: the ground decoder is loaded there
    } else {
      const up = await page.evaluate(async ([b64, SLUG]) => {
        const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
        const form = new FormData();
        form.append('file', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))]), 'Live check gimbal.kmz');
        const res = await fetch('/api/plugins/' + SLUG + '/routes/import', {method: 'POST', headers: {'X-CSRFToken': csrf}, body: form});
        return {status: res.status, data: await res.json()};
      }, [fs.readFileSync(KMZ).toString('base64'), SLUG]);
      const sampleId = up.data && (up.data.id || (up.data.route && up.data.route.id));
      made.push(sampleId);
      const planned = page.waitForResponse(r => r.url().endsWith('/plan') && r.request().method() === 'POST');
      await page.goto(base + '/plugins/' + SLUG + '/route/' + sampleId);
      const air = (await (await planned).json()).air;
      lat0 = air.paths[0][0][1]; lon0 = air.paths[0][0][0];
    }
    await page.waitForFunction(() => window.MissionPlannerPointerHeight).catch(() => {});
    const ground = await page.evaluate(([lng, lat]) => {
      const P = window.MissionPlannerPointerHeight, t = P.tileAt(lng, lat, 15);
      return fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/15/' + t.x + '/' + t.y + '.png').then(r => r.arrayBuffer())
        .then(P.decodeInBrowser).then(rgba => P.decodePixel(rgba, t.px, t.py));
    }, [lon0, lat0]);
    const points = [[0, 0], [0.0006, 0], [0.0006, 0.0008], [0, 0.0008]].map(([dlat, dlon]) => ({lat: +(lat0 + dlat).toFixed(9), lon: +(lon0 + dlon).toFixed(9)}));
    const wp = await api(page, 'POST', 'routes', {name: 'Live check gimbal view', route_type: 'waypoint', model: 'm4t',
      settings: {height: '60', height_mode: 'alt', gimbal_pitch: '-45', takeoff_altitude: ground.toFixed(2), takeoff: [lat0, lon0], points}});
    made.push(wp.data && wp.data.id);
    log('waypoint route', wp.status, wp.data && wp.data.id);

    await page.goto(base + '/plugins/' + SLUG + '/route/' + wp.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(4000);
    check(await page.$$eval('.mp-gimbal-toggle', b => b.length) === 2, 'a Gimbal view button by each pitch field');
    await page.click('#mp-gimbal-pitch + .mp-gimbal-toggle');
    await page.waitForSelector('.mp-gimbal:not([hidden])');
    await page.waitForTimeout(6000);
    const t45 = await paneText(page);
    log('  pane:', t45);
    check(/^Point 1: gimbal -45°, facing 0° N$/.test(t45), 'the first point at the route\'s -45, facing north along the route');
    const source = () => page.$eval('.mp-gimbal-source', e => e.textContent);
    const turn = () => page.$eval('.mp-gimbal-turn', e => e.textContent);
    check(/^Pitch from the route's Gimbal pitch/.test(await source()), 'the pane says the pitch comes from the route\'s Gimbal pitch');
    check(/Set per point/.test(await turn()), 'and, along the route, how to turn the aircraft');
    const canvas = await page.$eval('.mp-gimbal-map canvas', c => ({css: c.clientWidth, px: c.width, shown: c.getBoundingClientRect().width}));
    log('  pane canvas:', JSON.stringify(canvas));
    check(canvas.css === 1280 && canvas.px === 320 && Math.round(canvas.shown) === 320, 'its map is laid out at 4x, drawn at 320 pixels and shown at 320');
    check(await page.$eval('.mp-gimbal-message', e => e.hidden), 'no waiting message: the route\'s heights are known');
    check(await page.$eval('.mp-gimbal-toggle', b => b.classList.contains('active')), 'the buttons show the view open');
    check((await footprintShown(page)) > 50, 'the footprint is outlined on the map');
    await shot(page, 'open');
    await paneShot(page, 'm45');

    await scroll(page, 45);
    check(await page.inputValue('#mp-gimbal-pitch') === '0', 'scrolling up 45 notches sets the route\'s pitch to 0');
    check(await page.$eval('#mp-gimbal-pitch', e => e.classList.contains('mp-flash')), 'the route\'s field flashes');
    check(/gimbal 0°/.test(await paneText(page)), 'the view follows at 0');
    check(await page.$eval('.mp-gimbal-horizon', () => true).catch(() => false), 'the horizon is drawn at 0');
    await paneShot(page, '0');
    await scroll(page, 4);
    check(await page.inputValue('#mp-gimbal-pitch') === '4', 'and on up past the horizon');
    await paneShot(page, 'p4');
    await scroll(page, -30, true);
    check(await page.inputValue('#mp-gimbal-pitch') === '-90', 'Shift scrolls 5 degrees a notch, stopping at -90');
    await paneShot(page, 'm90');
    check(await page.$eval('#mp-save-button', b => !b.disabled), 'the route has unsaved changes');

    // point 3: no pitch of its own, so the route's holds there and the wheel changes the route's
    await page.evaluate(() => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith('3'))[0].click());
    await page.waitForTimeout(1500);
    const t3 = await paneText(page);
    log('  pane:', t3);
    check(/^Point 3: gimbal -90°, facing 90° E$/.test(t3), 'point 3 holds the route\'s pitch and faces east, the way it flies in');
    check(/^Pitch from the route's Gimbal pitch/.test(await source()), 'and the pane says it comes from the route\'s');
    await scroll(page, 30);
    check(await page.inputValue('#mp-gimbal-pitch') === '-60', 'scrolling on point 3 sets the route\'s pitch it holds');
    check(await page.inputValue('#mp-point-pitch') === '', 'and gives point 3 no pitch of its own');
    // typed a pitch of its own, point 3's is the one the wheel changes
    await page.fill('#mp-point-pitch', '-70');
    await page.waitForTimeout(1000);
    check(/^Pitch from point 3's own/.test(await source()), 'typed a pitch of its own, the pane says it comes from point 3\'s');
    await scroll(page, 20);
    check(await page.inputValue('#mp-point-pitch') === '-50', 'scrolling now changes point 3\'s own pitch');
    check(await page.$eval('#mp-point-pitch', e => e.classList.contains('mp-flash')), 'and its field flashes');
    check(await page.inputValue('#mp-gimbal-pitch') === '-60', 'and leaves the route\'s');
    await paneShot(page, 'point3');
    await shot(page, 'point3');
    // point 4 holds point 3's pitch: the wheel changes point 3's
    await page.evaluate(() => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith('4'))[0].click());
    await page.waitForTimeout(1500);
    check(/^Point 4: gimbal -50°/.test(await paneText(page)) && /^Pitch from point 3's own/.test(await source()), 'point 4 holds point 3\'s pitch, and says so');
    await scroll(page, 5);
    check(/^Point 4: gimbal -45°/.test(await paneText(page)) && await page.inputValue('#mp-point-pitch') === '', 'scrolling on point 4 changes point 3\'s pitch, not its own');


    // Phase 30: dragging. Along the route a drag only tilts (point 3's pitch, held at point 4: -45 now)
    const deg = 71.6 / 320;   // the M4T's wide camera across the 320 px view
    await drag(page, -80, -40);
    const t4 = await paneText(page);
    log('  pane after a drag along the route:', t4);
    check(/^Point 4: gimbal -54\.\d°|^Point 4: gimbal -5[345]°/.test(t4) && /facing 180° S/.test(t4), 'along the route (point 4 reached flying south), dragged up 40 px the camera tilts down about 9°, and does not turn');
    check(await page.inputValue('#mp-point-heading') === '', 'and point 4 gets no heading');
    await page.click('[data-seg="heading_mode"][data-value="manually"]');
    await page.waitForTimeout(1000);
    check(/^Heading not set: dragging sideways sets point 4's/.test(await turn()), 'set per point, the pane says a sideways drag sets point 4\'s heading');
    await drag(page, -80, 0);
    const h4 = parseFloat(await page.inputValue('#mp-point-heading'));
    const want = 180 + 80 * deg - 360;   // from facing south, about 18° right: 198°, written from -180 to 180
    log('  point 4 heading after dragging 80 px left:', h4, 'expected about', want.toFixed(1));
    check(Math.abs(h4 - want) < 1.5, 'dragged 80 px left, the aircraft turns right about 18° from south (point 4\'s Heading field, -180 to 180)');
    check(await page.$eval('#mp-point-heading', e => e.classList.contains('mp-flash')), 'and the field flashes');
    check(/^Heading from point 4's own/.test(await turn()), 'and the pane says the heading is point 4\'s own');
    await paneShot(page, 'dragged');

    await page.click('#mp-save-button');
    await page.waitForTimeout(2000);
    const saved = (await api(page, 'GET', 'routes/' + wp.data.id)).data.settings;
    log('  saved pitches:', saved.gimbal_pitch, JSON.stringify(saved.points.map(p => p.pitch)));
    check(saved.gimbal_pitch === '-60' && saved.points[2].pitch < -50 && saved.points[1].pitch == null && saved.points[3].pitch == null, 'saved: route -60, point 3 dragged below -50, points 2 and 4 without their own pitch');
    check(saved.heading_mode === 'manually' && Math.abs(saved.points[3].heading - h4) < 0.05 && saved.points[2].heading == null, 'saved: set per point, point 4\'s dragged heading, point 3 without one');

    await page.click('.mp-gimbal-close');
    await page.waitForTimeout(1500);
    check(await page.$eval('.mp-gimbal', e => e.hidden), 'closed by its X');
    check((await footprintShown(page)) < 5, 'the footprint is gone from the map');
    check(await page.$eval('.mp-gimbal-toggle', b => !b.classList.contains('active')), 'the buttons show it closed');
  } finally {
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    const after = (await api(page, 'GET', 'routes')).data.map(r => r.id);
    log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(CHANGED)');
    log('console errors', errors);
    log(failed ? failed + ' FAILED' : 'all checks passed');
    await browser.close();
  }
})();
