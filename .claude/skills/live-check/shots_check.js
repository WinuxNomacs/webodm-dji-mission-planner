// Live check of fixed-angle photos at waypoints (Phase 34), headless, against a dev stack:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/shots_check.js <port> <out folder>
// Makes an ALT waypoint route along the route (3 points, at the moved place of the pano samples), opens it with the
// Gimbal view: adds a photo at point 2 from the view's button, aims it by dragging (it turns too, along the route), back
// to the point's aim; a second photo from the panel's Add, its pitch typed; the marker's badge; the KMZ's actions at
// point 2; Fly through refused while it has them; a photo removed; saves and reads the saved points. Deletes its route.
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const port = process.argv[2] || '8009', out = process.argv[3];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const SAMPLE = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-wp-fixed-angle.kmz');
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
    const wp = await api(page, 'POST', 'routes', {name: 'Live check shots', route_type: 'waypoint', model: 'm4t',
      settings: {height: '60', height_mode: 'alt', gimbal_pitch: '-30', takeoff_altitude: ground.toFixed(2), takeoff: [lat0, lon0], points}});
    made.push(wp.data && wp.data.id);
    await page.goto(base + '/plugins/' + SLUG + '/route/' + wp.data.id);
    await page.waitForSelector('.mp-layers-button');
    await page.waitForTimeout(3000);

    await pick(page, 2);
    check(await page.isVisible('#mp-point-shot-add'), 'the point panel has Fixed-angle photos with Add');
    await page.click('#mp-gimbal-pitch + .mp-gimbal-toggle');
    await page.waitForSelector('.mp-gimbal:not([hidden])');
    await page.waitForTimeout(6000);
    log('  pane:', await paneText(page), JSON.stringify(await shotButtons(page)));
    check(JSON.stringify(await shotButtons(page)) === JSON.stringify(['Point*', '+ Photo at this angle']), 'the view offers the point and a photo at this angle');
    await clickShotButton(page, '+ Photo at this angle');
    await page.waitForTimeout(1500);
    const r1 = await rows(page);
    log('  rows after the view\'s button:', JSON.stringify(r1), await paneText(page));
    check(r1.length === 1 && r1[0].heading === '0' && r1[0].pitch === '-30' && r1[0].active, 'a photo at the view\'s angle (north along the route, the route\'s -30), its row lit');
    check(JSON.stringify(await shotButtons(page)) === JSON.stringify(['Point', '1*', '+ Photo at this angle']) && /^Point 2, photo 1:/.test(await paneText(page)), 'the view shows photo 1');
    await drag(page, 80, -40);
    const r2 = await rows(page);
    log('  after a drag right and up:', JSON.stringify(r2), await paneText(page));
    check(parseFloat(r2[0].heading) > 10 && parseFloat(r2[0].pitch) > -30, 'a drag right and up turns the photo right (along the route too) and tilts it up');
    await page.screenshot({path: path.join(out, 'shots-pane.png')});
    await clickShotButton(page, 'Point');
    await page.waitForTimeout(800);
    check(/^Point 2: gimbal -30°, facing 0° N/.test(await paneText(page)), 'Point shows the point\'s own aim again, unchanged');

    await page.click('#mp-point-shot-add');
    await page.waitForTimeout(800);
    const pitch2 = await page.$$('#mp-point-shots .mp-shot-pitch');
    await pitch2[1].fill('-80');
    await page.waitForTimeout(1800);
    const r3 = await rows(page);
    log('  rows after Add and a typed pitch:', JSON.stringify(r3));
    check(r3.length === 2 && r3[1].pitch === '-80' && /photo 2/.test(await paneText(page)), 'the panel\'s Add makes photo 2, its typed pitch kept, the view showing it');
    await page.locator('#mp-point-form').screenshot({path: path.join(out, 'shots-panel.png')});
    const m = await marker(page, 2);
    check(/photo/.test(m.cls) && m.shots === '2' && /2 fixed-angle photos/.test(m.title), 'the marker is a photo point with a badge of 2');

    const k = await kmzPoint(page, out, 'shots', 1);
    log('  KMZ point 2:', JSON.stringify(k));
    check(JSON.stringify(k.funcs) === JSON.stringify(['orientedShoot', 'orientedShoot', 'gimbalRotate']), 'the KMZ takes the two photos at point 2, then sets the gimbal back');
    check(k.shots.length === 2 && Math.abs(parseFloat(k.shots[0].heading) - parseFloat(r3[0].heading)) < 1e-6 && k.shots[0].yaw === k.shots[0].heading &&
          k.shots[1].pitch === '-80' && k.shots[0].file !== k.shots[1].file, 'their headings and pitches as in the panel, the gimbal\'s yaw the heading, a reference id each');

    await page.click('[data-seg=turn_mode][data-value=pass]');
    await page.waitForTimeout(2500);
    const err = await page.textContent('#mp-errors');
    log('  under Fly through:', err);
    check(/^A fixed-angle photo needs the aircraft to stop/.test(err) && await page.$eval('#mp-download', b => b.disabled), 'Fly through is refused with them and Download is off');
    await page.click('[data-seg=turn_mode][data-value=stop]');
    await page.waitForTimeout(2000);

    await pick(page, 2);
    await page.click('#mp-point-shots .mp-shot-row .mp-shot-delete');
    await page.waitForTimeout(1500);
    const r4 = await rows(page);
    check(r4.length === 1 && r4[0].pitch === '-80' && (await marker(page, 2)).shots === '1', 'removing photo 1 leaves photo 2, now 1');
    await page.click('#mp-save-button');
    await page.waitForTimeout(2000);
    const saved = (await api(page, 'GET', 'routes/' + wp.data.id)).data.settings;
    log('  saved point 2:', JSON.stringify(saved.points[1].shots));
    check(saved.points[1].shots.length === 1 && saved.points[1].shots[0].pitch === -80, 'saved: point 2 with its one photo');
  } finally {
    for (const id of made.filter(Boolean)) log('delete', id, (await api(page, 'DELETE', 'routes/' + id)).status);
    const after = (await api(page, 'GET', 'routes')).data.map(r => r.id);
    log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(CHANGED)');
    log('console errors', errors);
    log(failed ? failed + ' FAILED' : 'all checks passed');
    await browser.close();
  }
})();
