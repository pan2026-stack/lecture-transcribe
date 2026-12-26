const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/?spkdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  await pg.evaluate(() => document.documentElement.removeAttribute('data-theme'));
  await sleep(300);
  await pg.screenshot({ path: 'shots/spk-light.png', clip: { x: 60, y: 60, width: 900, height: 420 } });

  const chips = await pg.evaluate(() => [...document.querySelectorAll('.seg .spk')].map((e) => ({
    text: e.textContent, spk: e.dataset.spk, hidden: e.classList.contains('hidden'),
  })));
  console.log('标签:', JSON.stringify(chips));

  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/spk-dark.png', clip: { x: 60, y: 60, width: 900, height: 420 } });

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
