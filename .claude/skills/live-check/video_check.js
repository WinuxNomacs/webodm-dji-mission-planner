// Live check of video started and stopped at waypoints (Phase 33), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/video_check.js <port> <out folder>
// Makes an ALT waypoint route (5 points, at the moved place of the pano samples), opens it: Start on point 2, Stop on
// point 4 (the markers' marks, the recorded legs drawn as a teal band on the map, the KMZ's groups); Start on point 3 too (the
// error, Download off); the route-wide video ticked (the marks cleared, the field hidden); Start alone on point 2 (the
// KMZ stops it at point 5); saves and reads the saved points. No elevation call. Deletes its route.
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const port = process.argv[2] || '8009', out = process.argv[3];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const SAMPLE = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-wp-pano-wide.kmz');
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


const marker = (page, n) => page.evaluate(n => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith(String(n)))[0].className, n);
async function pick(page, n) {
  // a click on the point already selected closes its panel
  const open = await page.evaluate(() => { const f = document.getElementById('mp-point-form'); return f && !f.hidden ? document.getElementById('mp-point-title').textContent : ''; });
  if (open.startsWith('Point ' + n + ' ')) return;
  await page.evaluate(n => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith(String(n)))[0].click(), n);
  await page.waitForTimeout(400);
}
async function setVideo(page, n, value) {
  await pick(page, n);
  await page.selectOption('#mp-point-video', value);
  await page.waitForTimeout(1800);
}
// teal (#00897b, blended) pixels of the editor's map: the recorded legs
const tealPixels = page => page.evaluate(() => {
  const c = document.querySelector('#mp-map canvas.maplibregl-canvas'), gl = c.getContext('webgl2') || c.getContext('webgl');
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let n = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i + 1] - px[i] > 40 && px[i + 2] - px[i] > 25 && Math.abs(px[i + 1] - px[i + 2]) < 45) n++;
  return n;
});
async function kmzGroups(page, out, name) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#mp-download')]);
  const file = path.join(out, name + '.kmz');
  await download.saveAs(file);
  const wpml = unzip(fs.readFileSync(file))['wpmz/waylines.wpml'];
  return wpml.split('<Placemark>').slice(1).map(pm => (pm.match(/<wpml:actionActuatorFunc>(startRecord|stopRecord)/g) || []).map(s => s.split('>')[1]));
}

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, acceptDownloads: true});
  await context.addInitScript(() => { try { window.localStorage.setItem('mission-planner:lidar', 'off'); } catch (e) { /* none */ } });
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
    const kml = unzip(fs.readFileSync(SAMPLE))['wpmz/template.kml'];
    const [lon0, lat0] = kml.match(/<coordinates>\s*([-\d.]+),([-\d.]+)/).slice(1).map(Number);
    const points = [0, 1, 2, 3, 4].map(i => ({lat: +(lat0 + 0.0002 * i).toFixed(9), lon: +(lon0 + (i % 2) * 0.0002).toFixed(9)}));
    // the ground at the takeoff point, from AWS's terrain tiles (the editor's decoder), so the route is not underground
    await page.goto(base + '/plugins/' + SLUG + '/route/' + before[0]);     // only read: the decoder is loaded there
    await page.waitForFunction(() => window.MissionPlannerPointerHeight);
    const ground = await page.evaluate(([lng, lat]) => {
      const P = window.MissionPlannerPointerHeight, t = P.tileAt(lng, lat, 15);
      return fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/15/' + t.x + '/' + t.y + '.png').then(r => r.arrayBuffer())
        .then(P.decodeInBrowser).then(rgba => P.decodePixel(rgba, t.px, t.py));
    }, [lon0, lat0]);
    const wp = await api(page, 'POST', 'routes', {name: 'Live check video', route_type: 'waypoint', model: 'm4t',
      settings: {height: '60', height_mode: 'alt', gimbal_pitch: '-30', takeoff_altitude: ground.toFixed(2), takeoff: [lat0, lon0], points}});
    made.push(wp.data && wp.data.id);
    await page.goto(base + '/plugins/' + SLUG + '/route/' + wp.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(3000);
    const teal0 = await tealPixels(page);

    await pick(page, 2);
    check(await page.isVisible('#mp-point-video'), 'the point panel has Video');
    await setVideo(page, 2, 'start');
    await setVideo(page, 4, 'stop');
    check(/video-start/.test(await marker(page, 2)) && /video-stop/.test(await marker(page, 4)), 'points 2 and 4 are marked');
    const teal1 = await tealPixels(page);
    log('  teal pixels before and with the recorded legs:', teal0, teal1);
    check(teal1 > teal0 + 1000, 'the recorded legs are drawn as a teal band on the map');
    await page.screenshot({path: path.join(out, 'video-legs.png')});
    const g1 = await kmzGroups(page, out, 'video-2-4');
    log('  KMZ video actions by point:', JSON.stringify(g1));
    check(JSON.stringify(g1) === JSON.stringify([[], ['startRecord'], [], ['stopRecord'], []]), 'the KMZ starts at point 2 and stops at point 4');

    await setVideo(page, 3, 'start');
    const err = await page.textContent('#mp-errors');
    log('  with a second start:', err);
    check(err === 'Point 3 starts a video that is already recording' && await page.$eval('#mp-download', b => b.disabled), 'a second start is refused and Download is off');
    await setVideo(page, 3, '');

    await page.check('#mp-video');
    await page.waitForTimeout(1800);
    check(!/video-/.test(await marker(page, 2)) && !/video-/.test(await marker(page, 4)), 'ticking the route-wide video clears the marks');
    await pick(page, 2);
    check(!(await page.isVisible('#mp-point-video')), 'and hides the point\'s Video');
    await page.uncheck('#mp-video');
    await page.waitForTimeout(1500);

    await setVideo(page, 2, 'start');
    const g2 = await kmzGroups(page, out, 'video-2');
    log('  KMZ video actions by point:', JSON.stringify(g2));
    check(JSON.stringify(g2) === JSON.stringify([[], ['startRecord'], [], [], ['stopRecord']]), 'a start never stopped stops at the last point');

    await page.click('#mp-save-button');
    await page.waitForTimeout(2000);
    const saved = (await api(page, 'GET', 'routes/' + wp.data.id)).data.settings;
    check(saved.points[1].video === 'start' && !saved.points[3].video && saved.video === 'false', 'saved: point 2 starts the video, the route-wide one off');
  } finally {
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    const after = (await api(page, 'GET', 'routes')).data.map(r => r.id);
    log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(CHANGED)');
    log('console errors', errors);
    log(failed ? failed + ' FAILED' : 'all checks passed');
    await browser.close();
  }
})();
