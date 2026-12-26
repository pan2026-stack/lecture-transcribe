const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');

const base = process.argv[2];
assert.equal(base, 'http://127.0.0.1:8898');

async function main() {
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH, headless: true,
    args: ['--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(base + '/?selftest=fakeaudio', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug?.state().running);
    const session = await page.evaluate(() => window.__ltDebug.state().sessionId);
    await page.setViewport({ width: 959, height: 720 });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.stage')).display === 'none',
      { timeout: 3000 });
    const visibleControls = await page.evaluate(() => [
      'btnMain', 'btnPause', 'btnNotes', 'btnAnnotation', 'btnCopy', 'btnCamera',
    ].map((id) => {
      const element = document.getElementById(id);
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return [id, box.width > 0 && box.top >= 0 && box.bottom <= innerHeight
        && box.left >= 0 && box.right <= innerWidth && !!hit && element.contains(hit)];
    }));
    assert.deepEqual(visibleControls.filter(([, shown]) => !shown), []);
    assert.equal(await page.evaluate(() => window.__ltDebug.state().sessionId), session);
    await page.click('#btnPause');
    await page.waitForFunction(() => window.__ltDebug.state().paused);
    await page.screenshot({ path: 'shots/compact-controls-paused.png' });
    await page.click('#btnPause');
    await page.waitForFunction(() => !window.__ltDebug.state().paused);
    await page.setViewport({ width: 1440, height: 900 });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.stage')).display !== 'none');
    assert.equal(await page.evaluate(() => window.__ltDebug.state().sessionId), session);
    assert.equal(await page.evaluate(() => window.__ltDebug.state().running), true);
    assert.deepEqual(errors, []);
    console.log('PASS wide → 959×720 → wide retains the same active fake recording, hides the stage only while compact, and permits pause/resume');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
