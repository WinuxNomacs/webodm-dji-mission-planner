// Live check of the camera zoom at waypoints (Phase 35), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/zoom_check.js <port> <out folder>
// Makes an M4T ALT waypoint route (3 points, at the moved place of the pano samples), opens it with the Gimbal view:
// point 2 zoomed to 3x (its mm, the view's line and its narrower footprint on the map), point 3 holding it; a zoom pano
// and a fixed-angle photo at 7x at point 2; a zoom past the M4T's 112x refused; the KMZ's actions; saves and reads the
// saved points; imports FlightHub's zoom pano sample (m4t-wp-pano-zoom.kmz). Deletes its routes.
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const port = process.argv[2] || '8009', out = process.argv[3];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const SAMPLE = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-wp-pano-zoom.kmz');
const errors = [];
const log = (...a) => console.log(...a);
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; log((ok ? '  ok   ' : '  FAIL ') + what); };

// The entries of a zip (stored or deflated), enough for a KMZ
function unzip(buf) {
  const files = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), nameLen = buf.readUInt16LE(i + 26), extra = buf.readUInt16LE(i + 28);
    const name = buf.toString('utf8', i + 30, i + 30 + nameLen), start = i + 30 + nameLen + extra, data = buf.subarray(start, start + size);
    files[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    i = start + size;
  }
  return files;
}

async function api(page, method, p, body) {
  return page.evaluate(async ([method, p, body, SLUG]) => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
    const res = await fetch('/api/plugins/' + SLUG + '/' + p, {method, headers: {'Content-Type': 'application/json', 'X-CSRFToken': csrf}, body: body ? JSON.stringify(body) : undefined});
    let data = null; try { data = await res.json(); } catch (e) {}
    return {status: res.status, data};
  }, [method, p, body, SLUG]);
}


const marker = (page, n) => page.evaluate(n => { const m = [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith(String(n)))[0]; return {cls: m.className, shots: m.getAttribute('data-shots'), title: m.title}; }, n);
async function pick(page, n) {
  const open = await page.evaluate(() => { const f = document.getElementById('mp-point-form'); return f && !f.hidden ? document.getElementById('mp-point-title').textContent : ''; });
  if (open.startsWith('Point ' + n + ' ')) return;
  await page.evaluate(n => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith(String(n)))[0].click(), n);
  await page.waitForTimeout(400);
}
const rows = page => page.$$eval('#mp-point-shots .mp-shot-row', rs => rs.map(r => ({heading: r.querySelector('.mp-shot-heading').value, pitch: r.querySelector('.mp-shot-pitch').value, active: r.classList.contains('active')})));
const paneText = page => page.$eval('.mp-gimbal-text', e => e.textContent);
const shotButtons = page => page.$$eval('.mp-gimbal-shots button', bs => bs.map(b => b.textContent + (b.classList.contains('active') ? '*' : '')));
const clickShotButton = (page, text) => page.evaluate(t => [...document.querySelectorAll('.mp-gimbal-shots button')].filter(b => b.textContent === t)[0].click(), text);
async function drag(page, dx, dy) {
  const box = await page.$eval('.mp-gimbal-body', e => { const r = e.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(box.x + dx * i / 10, box.y + dy * i / 10); await page.waitForTimeout(30); }
  await page.mouse.up();
  await page.waitForTimeout(1500);
}
async function kmzPoint(page, out, name, i) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#mp-download')]);
  const file = path.join(out, name + '.kmz');
  await download.saveAs(file);
  const pm = unzip(fs.readFileSync(file))['wpmz/waylines.wpml'].split('<Placemark>')[i + 1];
  const shots = pm.split('<wpml:action>').filter(a => /orientedShoot/.test(a)).map(a => ({
    heading: a.match(/<wpml:aircraftHeading>([^<]*)/)[1], pitch: a.match(/<wpml:gimbalPitchRotateAngle>([^<]*)/)[1],
    yaw: a.match(/<wpml:gimbalYawRotateAngle>([^<]*)/)[1], file: a.match(/<wpml:orientedFilePath>([^<]*)/)[1]}));
  return {funcs: (pm.match(/<wpml:actionActuatorFunc>([^<]*)/g) || []).map(s => s.split('>')[1]), shots};
}


const footprintArea = page => page.evaluate(() => {
  const m = window.__mpMap; if (!m || !m.getSource('mp-gimbal-footprint')) return null;
  const s = m.getSource('mp-gimbal-footprint'), f = s._data && s._data.geojson ? s._data.geojson : s._data; const ring = f && f.features && f.features[0] && f.features[0].geometry.coordinates[0];
  if (!ring) return null;
  let a = 0; for (let i = 0; i < ring.length - 1; i++) a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return Math.abs(a / 2);
});

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, acceptDownloads: true});
  await context.addInitScript(() => {
    try { window.localStorage.setItem('mission-planner:lidar', 'off'); } catch (e) { /* none */ }
    // keep the editor's map at hand to read the footprint: the map that adds the footprint's source
    const keep = () => { const ml = window.maplibregl; if (!ml || ml.__mpKept) return !!ml; const add = ml.Map.prototype.addSource;
      ml.Map.prototype.addSource = function (id, s) { if (id === 'mp-gimbal-footprint') window.__mpMap = this; return add.apply(this, arguments); };
      ml.__mpKept = true; return true; };
    const t = setInterval(() => { if (keep()) clearInterval(t); }, 5);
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
    const kml = unzip(fs.readFileSync(SAMPLE))['wpmz/template.kml'];
    const [lon0, lat0] = kml.match(/<coordinates>\s*([-\d.]+),([-\d.]+)/).slice(1).map(Number);
    const points = [0, 1, 2].map(i => ({lat: +(lat0 + 0.0003 * i).toFixed(9), lon: lon0}));
    await page.goto(base + '/plugins/' + SLUG + '/route/' + before[0]);     // only read: the decoder is loaded there
    await page.waitForFunction(() => window.MissionPlannerPointerHeight);
    const ground = await page.evaluate(([lng, lat]) => {
      const P = window.MissionPlannerPointerHeight, t = P.tileAt(lng, lat, 15);
      return fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/15/' + t.x + '/' + t.y + '.png').then(r => r.arrayBuffer())
        .then(P.decodeInBrowser).then(rgba => P.decodePixel(rgba, t.px, t.py));
    }, [lon0, lat0]);
    const wp = await api(page, 'POST', 'routes', {name: 'Live check zoom', route_type: 'waypoint', model: 'm4t',
      settings: {height: '60', height_mode: 'alt', gimbal_pitch: '-30', takeoff_altitude: ground.toFixed(2), takeoff: [lat0, lon0], points}});
    made.push(wp.data && wp.data.id);
    await page.goto(base + '/plugins/' + SLUG + '/route/' + wp.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(3000);

    await pick(page, 2);
    check(await page.isVisible('#mp-point-zoom') && await page.isVisible('#mp-point-pano-lens'), 'an M4T point has Zoom and the pano\'s Wide / Zoom');
    check(await page.$eval('#mp-point-zoom', e => e.placeholder) === 'unchanged' && await page.textContent('#mp-point-zoom-mm') === '24 mm', 'no zoom yet: unchanged, 24 mm');
    await page.click('#mp-gimbal-pitch + .mp-gimbal-toggle');
    await page.waitForSelector('.mp-gimbal:not([hidden])');
    await page.waitForTimeout(6000);
    await page.screenshot({path: path.join(out, 'zoom-1x.png')});
    // the footprints compared straight down, where neither reaches the horizon
    await page.fill('#mp-point-pitch', '-90');
    await page.waitForTimeout(3000);
    const wideArea = await footprintArea(page);
    await page.fill('#mp-point-zoom', '3');
    await page.waitForTimeout(3000);
    const zoomArea = await footprintArea(page);
    await page.fill('#mp-point-pitch', '');
    await page.waitForTimeout(3000);
    log('  pane:', await paneText(page), 'footprint', wideArea, '->', zoomArea);
    check(await page.textContent('#mp-point-zoom-mm') === '72 mm', 'typed 3x: 72 mm beside it');
    check(/^Point 2: gimbal -30°, facing 0° N, zoom 3x/.test(await paneText(page)), 'the view\'s line says zoom 3x');
    check(wideArea && zoomArea && Math.abs(wideArea / zoomArea - 9) < 1.5, 'the footprint on the map is about 9 times smaller (3x each way)');
    await page.screenshot({path: path.join(out, 'zoom-3x.png')});

    await pick(page, 3);
    await page.waitForTimeout(2000);
    check(await page.$eval('#mp-point-zoom', e => e.placeholder) === '3x (held)' && await page.textContent('#mp-point-zoom-mm') === '72 mm' &&
          /zoom 3x/.test(await paneText(page)), 'point 3 holds 3x: its placeholder, its mm and the view');

    await pick(page, 2);
    await page.check('#mp-point-pano');
    await page.selectOption('#mp-point-pano-lens', 'zoom');
    await page.click('#mp-point-shot-add');
    await page.waitForTimeout(800);
    check(await page.$eval('#mp-point-shots .mp-shot-zoom', e => e.placeholder) === '3x', 'a new photo\'s zoom shows the point\'s 3x');
    await page.fill('#mp-point-shots .mp-shot-zoom', '7');
    await page.waitForTimeout(2000);
    check(/photo 1: .*zoom 7x/.test(await paneText(page)), 'the photo at 7x in the view');
    await page.locator('#mp-point-form').screenshot({path: path.join(out, 'zoom-panel.png')});
    await page.fill('#mp-point-zoom', '200');
    await page.waitForTimeout(800);
    const err = await page.textContent('#mp-point-errors');
    check(err === 'The zoom of the point must be between 1x and 112x', 'a zoom past 112x is refused: ' + err);
    await page.fill('#mp-point-zoom', '3');
    await page.waitForTimeout(2500);

    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#mp-download')]);
    const file = path.join(out, 'zoom.kmz');
    await download.saveAs(file);
    const pms = unzip(fs.readFileSync(file))['wpmz/waylines.wpml'].split('<Placemark>').slice(1);
    const funcs = pm => (pm.match(/<wpml:actionActuatorFunc>([^<]*)/g) || []).map(s => s.split('>')[1]);
    const focals = pm => (pm.match(/<wpml:focalLength>([^<]*)/g) || []).map(s => s.split('>')[1]);
    log('  KMZ point 2:', JSON.stringify(funcs(pms[1])), JSON.stringify(focals(pms[1])), 'point 3:', JSON.stringify(funcs(pms[2])));
    check(JSON.stringify(funcs(pms[1])) === JSON.stringify(['zoom', 'panoShot', 'orientedShoot', 'gimbalRotate', 'zoom']) &&
          JSON.stringify(focals(pms[1])) === JSON.stringify(['72', '168', '72']), 'point 2: zoom to 72 mm, the pano, the photo at 168 mm, then back to 72 mm');
    check(/<wpml:payloadLensIndex>zoom<\/wpml:payloadLensIndex>/.test(pms[1]), 'the pano on the zoom camera');
    check(!funcs(pms[2]).includes('zoom'), 'point 3 writes no zoom: it holds 3x');

    await page.click('#mp-save-button');
    await page.waitForTimeout(2000);
    const saved = (await api(page, 'GET', 'routes/' + wp.data.id)).data.settings.points;
    log('  saved:', JSON.stringify(saved.map(p => [p.zoom, p.pano_lens, (p.shots || []).map(s => s.zoom)])));
    check(saved[1].zoom === 3 && saved[1].pano_lens === 'zoom' && saved[1].shots[0].zoom === 7 && saved[2].zoom == null, 'saved: point 2 at 3x, its zoom pano and its 7x photo');

    await page.goto(base + '/plugins/' + SLUG + '/');
    await page.setInputFiles('#mp-import-file', SAMPLE);
    await page.waitForSelector('#mp-import-open', {timeout: 30000});
    const ids = (await api(page, 'GET', 'routes')).data.map(r => r.id).filter(id => !before.includes(id) && !made.includes(id));
    made.push(...ids);
    const imported = (await api(page, 'GET', 'routes/' + ids[0])).data.settings.points;
    check(ids.length === 1 && imported[1].pano && imported[1].pano_lens === 'zoom', 'FlightHub\'s zoom pano sample imports, its pano on the zoom camera');
  } finally {
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    const after = (await api(page, 'GET', 'routes')).data.map(r => r.id);
    log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(CHANGED)');
    log('console errors', errors);
    log(failed ? failed + ' FAILED' : 'all checks passed');
    await browser.close();
  }
})();
