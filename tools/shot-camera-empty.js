const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await pg.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
  await sleep(200);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/camera-empty-light.png', clip: { x: 980, y: 400, width: 440, height: 440 } });

  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/camera-empty-dark.png', clip: { x: 980, y: 400, width: 440, height: 440 } });

  const st = await pg.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    emptyHidden: document.getElementById('camEmpty').classList.contains('hidden'),
    hintHidden: document.getElementById('camHint').classList.contains('hidden'),
    stageBg: getComputedStyle(document.getElementById('camStage')).backgroundColor,
  }));
  console.log(JSON.stringify(st));
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
