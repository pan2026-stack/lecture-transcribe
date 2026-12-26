const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');

const base = process.argv[2];
assert.equal(base, 'http://127.0.0.1:8898');
async function post(endpoint, payload) {
  const response = await fetch(base + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

async function main() {
  const segments = Array.from({ length: 50 }, (_, index) => ({
    seq: index + 1, time: '00:' + String(index).padStart(2, '0'), text: '假字幕 ' + index,
  }));
  const title = 'Synthetic same-name lesson';
  const first = await post('/api/save', { session: 'fixture-first', title, segments });
  const note = await post('/api/notes', { source: first.path });
  await post('/api/save', { session: 'fixture-second', title, segments });
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH, headless: true, args: ['--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.click('#railJobs');
    await page.waitForFunction((path) => [...document.querySelectorAll('#histList [data-path]')]
      .some((row) => row.dataset.path === encodeURIComponent(path)), { timeout: 5000 }, note.notes_path);
    await page.evaluate((path) => [...document.querySelectorAll('#histList [data-path]')]
      .find((row) => row.dataset.path === encodeURIComponent(path)).click(), note.notes_path);
    await page.waitForFunction(() => [...document.querySelectorAll('#jpRight a, #jpRight button')]
      .some(control => control.textContent.trim() === '原文'));
    const sidebarHeading = await page.evaluateHandle(() =>
      [...document.querySelectorAll('#jpRight a, #jpRight button')]
        .find(control => control.textContent.trim() === '原文'));
    await sidebarHeading.asElement().click();
    await page.waitForFunction(() => {
      const pane = document.querySelector('#jpMain');
      const heading = [...pane.querySelectorAll('h2,h3,h4')].find(node => node.textContent === '原文');
      if (!heading) return false;
      const bounds = heading.getBoundingClientRect(), viewport = pane.getBoundingClientRect();
      return document.activeElement === heading && pane.scrollTop > 0
        && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    }, { timeout: 5000 });
    await page.waitForSelector('#jpMain .ts-jump[data-t="00:42"]', { timeout: 5000 });
    await page.focus('#jpMain .ts-jump[data-t="00:42"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction((path) => document.querySelector('#histList .is-on')?.dataset.path
      === encodeURIComponent(path) && !!document.querySelector('#jpMain #jpRegen'), { timeout: 5000 }, first.path);
    await page.waitForFunction(() => {
      const pane = document.querySelector('#jpMain');
      const anchor = pane.querySelector('.ts-jump[data-t="00:42"]');
      if (!anchor) return false;
      const bounds = anchor.getBoundingClientRect(), viewport = pane.getBoundingClientRect();
      return pane.scrollTop > 0 && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    }, { timeout: 5000 });
    await page.screenshot({ path: 'shots/time-anchor-linked-transcript.png' });
    assert.deepEqual(errors, []);
    console.log('PASS keyboard note timecode opened the exact linked transcript despite duplicate lesson title, and scrolled to 00:42');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
