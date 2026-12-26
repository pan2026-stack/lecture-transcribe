const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({
    executablePath: EDGE, headless: 'new',
    args: ['--no-first-run', '--disable-gpu', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await pg.evaluate(() => { document.documentElement.setAttribute('data-theme', 'dark'); localStorage.setItem('lecture-transcribe:theme', 'dark'); });
  await sleep(300);

  // 打开面板（会自动开摄像头）→ 立刻截图看「正在打开」
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(120);
  await pg.screenshot({ path: 'shots/dark-camera-loading.png', clip: { x: 980, y: 470, width: 440, height: 380 } });

  await sleep(2500);
  // 关掉摄像头 → 看空态
  await pg.evaluate(() => document.getElementById('camClose').click());
  await sleep(300);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(400);
  await pg.evaluate(() => { const b = document.getElementById('camOpen'); if (b) b.dataset.noop = '1'; });
  // 直接调用关闭，让面板停在空态
  await pg.evaluate(() => { if (window.closeCamera) window.closeCamera(); });
  await sleep(400);
  const st = await pg.evaluate(() => ({
    emptyHidden: document.getElementById('camEmpty').classList.contains('hidden'),
    title: document.querySelector('#camEmpty b') && document.querySelector('#camEmpty b').textContent,
    sub: document.querySelector('#camEmpty .cp-empty-sub') && document.querySelector('#camEmpty .cp-empty-sub').textContent,
  }));
  console.log('空态:', JSON.stringify(st));
  await pg.screenshot({ path: 'shots/dark-camera-empty2.png', clip: { x: 980, y: 470, width: 440, height: 420 } });

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
