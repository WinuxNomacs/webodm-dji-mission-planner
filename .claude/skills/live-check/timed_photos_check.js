// Live check of timed photos and the thermal camera alone in the area editor (Phase 27), headless:
//   MP_ADMIN_USER=... MP_ADMIN_PASSWORD=... node .claude/skills/live-check/timed_photos_check.js <port> <out folder>
// Imports FlightHub's m4t-timed-area-dsm.kmz (its DSM becomes the terrain: no OpenTopography call) as "Live check
// timed", reads Photo mode, the seconds beside it (Advanced settings) and the summary's "A photo every", downloads
// the KMZ (shootType, the time lapse), switches to photos by distance (the note hides) and back, turns the wide camera
// off (thermal alone) and downloads again. Then imports FlightHub's m4t-timed-oblique-ir.kmz (thermal alone, timed,
// ALT with its Terrain Altitude Relative to Takeoff Point) as "Live check timed ALT": reads the height and "Ground
// relative to the takeoff point", and downloads it (the heights flown). Last, Pilot 2's m4t-test-linear-zigzag.kmz
// as "Live check timed linear": switched to timed photos, its note, summary and download. Screenshots in <out folder>.
// Nothing is saved; deletes the routes.
const path = require('path');
const fs = require('fs');
const repo = path.join(__dirname, '../../..');
const {chromium} = require(path.join(repo, 'node_modules/playwright'));
const {execFileSync} = require('child_process');
const port = process.argv[2] || '8009', out = process.argv[3];
const base = 'http://localhost:' + port, SLUG = 'mission_planner';
const KMZ = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-timed-area-dsm.kmz');
const ALT_KMZ = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-timed-oblique-ir.kmz');
const LINEAR_KMZ = path.join(repo, 'mission_planner/tests/fixtures/dji-kmz/m4t-test-linear-zigzag.kmz');
const entry = (file, name) => execFileSync('unzip', ['-p', file, name]).toString();
const tags = (text, tag) => [...text.matchAll(new RegExp('<wpml:' + tag + '>([^<]*)<', 'g'))].map(m => m[1]);

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({headless: true});
  const context = await browser.newContext({acceptDownloads: true, viewport: {width: 1400, height: 1000}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept());
  await page.goto(base + '/login/');
  await page.fill('input[name=username]', process.env.MP_ADMIN_USER);
  await page.fill('input[name=password]', process.env.MP_ADMIN_PASSWORD);
  await Promise.all([page.waitForNavigation(), page.click('button[type=submit], input[type=submit]')]);
  const api = (method, p) => page.evaluate(async ([method, p, SLUG]) => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
    const res = await fetch('/api/plugins/' + SLUG + '/' + p, {method, headers: {'X-CSRFToken': csrf}});
    let data = null; try { data = await res.json(); } catch (e) {}
    return {status: res.status, data};
  }, [method, p, SLUG]);
  const photoRow = () => page.evaluate(() => {
    const row = [...document.querySelectorAll('#mp-results tr')].find(r => r.cells[0].textContent === 'A photo every');
    return row ? row.cells[1].textContent : null;
  });
  const note = () => page.evaluate(() => { const n = document.getElementById('mp-photo-interval'); return {hidden: n.hidden, text: n.textContent}; });
  const replanned = async (change) => {
    const before = await page.innerHTML('#mp-results');
    await change();
    await page.waitForFunction(b => document.getElementById('mp-results').innerHTML !== b && document.getElementById('mp-results').innerHTML !== '', before, {timeout: 60000});
    await page.waitForSelector('#mp-download:not([disabled])', {timeout: 60000});
  };
  const download = async (name) => {
    const [dl] = await Promise.all([page.waitForEvent('download', {timeout: 90000}), page.click('#mp-download')]);
    const file = path.join(out, name);
    await dl.saveAs(file);
    const t = entry(file, 'wpmz/template.kml'), w = entry(file, 'wpmz/waylines.wpml');
    console.log(name + ': shootType', tags(t, 'shootType'), 'height', tags(t, 'height'), 'executeHeight', [...new Set(tags(w, 'executeHeight'))], 'imageFormat', tags(t, 'imageFormat'), 'payloadSub', tags(t, 'payloadSubEnumValue'),
                '| startTimeLapse', (w.match(/startTimeLapse/g) || []).length, 'minShootInterval', tags(w, 'minShootInterval'),
                'triggers', [...new Set(tags(w, 'actionTriggerType'))]);
    fs.unlinkSync(file);
  };
  const before = (await api('GET', 'routes')).data.map(r => r.id);
  console.log('routes before', before);
  const created = [];
  const importKmz = async (file, name) => {
    const up = await page.evaluate(async ([b64, SLUG, name]) => {
      const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
      const form = new FormData();
      form.append('file', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))]), name);
      const res = await fetch('/api/plugins/' + SLUG + '/routes/import', {method: 'POST', headers: {'X-CSRFToken': csrf}, body: form});
      return {status: res.status, data: await res.json()};
    }, [fs.readFileSync(file).toString('base64'), SLUG, name]);
    console.log('import', name, up.status, up.data.error || '');
    const id = up.data.id || (up.data.route && up.data.route.id);
    if (id) created.push(id);
    return id;
  };
  try {
    const id = await importKmz(KMZ, 'Live check timed.kmz');
    await page.goto(base + '/plugins/' + SLUG + '/route/' + id);
    await page.waitForSelector('#mp-download:not([disabled])', {timeout: 90000});
    await page.evaluate(() => document.querySelectorAll('details.mp-more').forEach(d => { d.open = true; }));
    console.log('photo mode', await page.inputValue('#mp-photo-mode'), '| note', await note(), '| summary', await photoRow());
    await page.locator('#mp-photo-mode').scrollIntoViewIfNeeded();
    await page.locator('#mp-photo-mode').locator('xpath=ancestor::div[contains(@class,"form-group")]').screenshot({path: path.join(out, 'timed-advanced.png')});
    await download('timed.kmz');

    await replanned(() => page.selectOption('#mp-photo-mode', 'distance'));
    console.log('distance: note', await note(), '| summary', await photoRow());
    await download('distance.kmz');

    await replanned(() => page.selectOption('#mp-photo-mode', 'time'));
    await replanned(() => page.click('#mp-lens-visible'));
    console.log('thermal alone: wide checked', await page.isChecked('#mp-lens-visible'), 'ir checked', await page.isChecked('#mp-lens-ir'),
                '| note', await note(), '| summary', await photoRow(), '| errors', await page.textContent('#mp-errors'));
    await page.locator('#mp-photo-mode').locator('xpath=ancestor::div[contains(@class,"form-group")]').screenshot({path: path.join(out, 'timed-thermal.png')});
    await download('thermal.kmz');

    const altId = await importKmz(ALT_KMZ, 'Live check timed ALT.kmz');
    await page.goto(base + '/plugins/' + SLUG + '/route/' + altId);
    await page.waitForSelector('#mp-download:not([disabled])', {timeout: 90000});
    console.log('ALT: mode', await page.inputValue('#mp-altitude-mode'), 'height', await page.inputValue('#mp-height'),
                'ground offset', await page.inputValue('#mp-ground-offset'), 'row shown', await page.isVisible('#mp-ground-offset-row'),
                'label', await page.textContent('#mp-ground-offset-label'), '| wide', await page.isChecked('#mp-lens-visible'),
                'ir', await page.isChecked('#mp-lens-ir'), '| photo mode', await page.inputValue('#mp-photo-mode'));
    await page.locator('#mp-ground-offset-row').scrollIntoViewIfNeeded();
    await page.locator('#mp-ground-offset-row').locator('xpath=..').screenshot({path: path.join(out, 'alt-ground-offset.png')});
    await download('alt.kmz');

    const linearId = await importKmz(LINEAR_KMZ, 'Live check timed linear.kmz');
    await page.goto(base + '/plugins/' + SLUG + '/route/' + linearId);
    await page.waitForSelector('#mp-download:not([disabled])', {timeout: 90000});
    await page.evaluate(() => document.querySelectorAll('details.mp-more').forEach(d => { d.open = true; }));
    console.log('linear: photo mode', await page.inputValue('#mp-photo-mode'), '| note', await note(), '| summary', await photoRow());
    await replanned(() => page.selectOption('#mp-photo-mode', 'time'));
    console.log('linear timed: note', await note(), '| summary', await photoRow(), '| errors', await page.textContent('#mp-errors'));
    await page.locator('#mp-photo-mode').locator('xpath=ancestor::div[contains(@class,"form-group")]').screenshot({path: path.join(out, 'linear-timed.png')});
    await download('linear.kmz');
  } finally {
    for (const id of created) console.log('delete', id, (await api('DELETE', 'routes/' + id)).status);
    const after = (await api('GET', 'routes')).data.map(r => r.id);
    console.log('routes after', after, JSON.stringify(after) === JSON.stringify(before) ? '(as before)' : '(DIFFERENT)');
    console.log('page errors', errors);
    await browser.close();
  }
})();
