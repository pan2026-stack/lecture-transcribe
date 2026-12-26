const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pg.goto('http://127.0.0.1:8899/?notesdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  await pg.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
  await sleep(300);
  await pg.screenshot({ path: 'shots/before-notes-modal.png' });
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/before-notes-modal-dark.png' });
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
