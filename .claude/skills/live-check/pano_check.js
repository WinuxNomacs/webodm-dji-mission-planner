// Live check of the 360 pano at a waypoint (Phase 32), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/pano_check.js <port> <out folder>
// Makes an ALT waypoint route (3 points, at the moved place of the pano samples), opens it, ticks "360 pano" on point 2:
// the marker's mark, the summary bar and table; downloads the KMZ and reads point 2's group (panoShot after the aim);
// "Fly through" blocks Download with the message, "Stop and turn" frees it; saves and reads the saved point. A DJI Fly
// route shows no pano tick. No elevation call (ALT, the takeoff height given). Deletes its routes.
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

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, acceptDownloads: true});
  await context.addInitScript(() => { try { window.localStorage.setItem('mission-planner:lidar', 'off'); } catch (e) { /* none */ } });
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
    // the samples' (moved) place: their first point
    const kml = unzip(fs.readFileSync(SAMPLE))['wpmz/template.kml'];
    const [lon0, lat0] = kml.match(/<coordinates>\s*([-\d.]+),([-\d.]+)/).slice(1).map(Number);
    const points = [[0, 0], [0.0003, 0], [0.0003, 0.0004]].map(([dlat, dlon]) => ({lat: +(lat0 + dlat).toFixed(9), lon: +(lon0 + dlon).toFixed(9)}));
    const wp = await api(page, 'POST', 'routes', {name: 'Live check pano', route_type: 'waypoint', model: 'm4t',
      settings: {height: '40', height_mode: 'alt', gimbal_pitch: '-30', takeoff_altitude: '200', takeoff: [lat0, lon0], points}});
    made.push(wp.data && wp.data.id);
    const fly = await api(page, 'POST', 'routes', {name: 'Live check pano DJI Fly', route_type: 'waypoint', model: 'mini4pro',
      settings: {height: '40', height_mode: 'alt', takeoff_altitude: '200', takeoff: [lat0, lon0], points}});
    made.push(fly.data && fly.data.id);
    log('routes made', wp.status, fly.status);

    await page.goto(base + '/plugins/' + SLUG + '/route/' + wp.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(3000);
    await page.evaluate(() => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith('2'))[0].click());
    await page.waitForTimeout(500);
    check(await page.isVisible('#mp-point-pano'), 'a Pilot 2 drone\'s point panel has the "360 pano" tick');
    await page.check('#mp-point-pano');
    await page.waitForTimeout(2500);
    check(await page.evaluate(() => [...document.querySelectorAll('.mp-wp-marker')].filter(m => m.textContent.trim().startsWith('2'))[0].classList.contains('pano')), 'point 2\'s marker is marked');
    const bar = await page.textContent('#mp-sum-photos');
    log('  summary bar photos:', bar);
    check(/\+ 1 pano$/.test(bar), 'the summary bar counts the pano');
    const rows = await page.$$eval('#mp-results tr', trs => trs.map(t => t.textContent));
    check(rows.some(r => /360 panos\s*1/.test(r)), 'the summary table has "360 panos 1"');
    await page.screenshot({path: path.join(out, 'pano-ticked.png')});

    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#mp-download')]);
    const file = path.join(out, 'pano.kmz');
    await download.saveAs(file);
    const wpml = unzip(fs.readFileSync(file))['wpmz/waylines.wpml'];
    const pm2 = wpml.split('<Placemark>')[2];
    const funcs = (pm2.match(/<wpml:actionActuatorFunc>[^<]*/g) || []).map(s => s.split('>')[1]);
    log('  point 2 actions:', funcs.join(', '));
    check(funcs.includes('panoShot') && /panoShot_360/.test(pm2) && /<wpml:payloadLensIndex>wide</.test(pm2), 'the KMZ takes a 360 pano on the wide camera at point 2');

    await page.click('[data-seg="turn_mode"][data-value="pass"]');
    await page.waitForTimeout(2500);
    const message = await page.textContent('#mp-errors');
    log('  under Fly through:', message);
    check(await page.$eval('#mp-download', b => b.disabled) && /Stop and turn under At the points \(point 2\)/.test(message), 'Fly through blocks Download and says why');
    check(await page.$eval('#mp-download-kml', b => !b.disabled), 'the KML can still be downloaded');
    check(await page.$eval('#mp-save-button', b => !b.disabled), 'and the route can still be saved');
    await page.screenshot({path: path.join(out, 'pano-fly-through.png')});
    await page.click('[data-seg="turn_mode"][data-value="stop"]');
    await page.waitForTimeout(2500);
    check(await page.$eval('#mp-download', b => !b.disabled) && (await page.textContent('#mp-errors')) === '', 'Stop and turn frees Download');

    await page.click('#mp-save-button');
    await page.waitForTimeout(2000);
    const saved = (await api(page, 'GET', 'routes/' + wp.data.id)).data.settings;
    check(saved.points[1].pano === true && !saved.points[0].pano, 'saved: point 2 takes the pano');

    await page.goto(base + '/plugins/' + SLUG + '/route/' + fly.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(2000);
    await page.evaluate(() => document.querySelectorAll('.mp-wp-marker')[1].click());
    await page.waitForTimeout(500);
    check(!(await page.isVisible('#mp-point-pano')), 'a DJI Fly drone\'s point panel has no pano tick');
  } finally {
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    const after = (await api(page, 'GET', 'routes')).data.map(r => r.id);
    log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(CHANGED)');
    log('console errors', errors);
    log(failed ? failed + ' FAILED' : 'all checks passed');
    await browser.close();
  }
})();
