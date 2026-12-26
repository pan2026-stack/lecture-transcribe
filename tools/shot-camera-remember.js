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
  await sleep(1800);
  // 统一用浅色，截图清晰
  await pg.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(500);
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);

  const rect = await pg.evaluate(() => {
    const r = document.getElementById('camStage').getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const state = () => pg.evaluate(() => ({
    zoom: document.getElementById('camZoomVal').textContent,
    badge: document.getElementById('camSelectZoom').textContent,
    saved: localStorage.getItem('lecture-transcribe:cameraView'),
  }));

  console.log('打开后:', JSON.stringify(await state()));

  // 拖动中截图：看徽标和实时百分比
  await pg.mouse.move(rect.x + 24, rect.y + 20);
  await pg.mouse.down();
  await pg.mouse.move(rect.x + 24 + rect.w * 0.42, rect.y + 20 + rect.h * 0.42, { steps: 14 });
  await sleep(200);
  console.log('拖动中:', JSON.stringify(await state()));
  await pg.screenshot({ path: 'shots/camera-drag-zoom-badge.png', clip: { x: 980, y: 420, width: 440, height: 430 } });
  await pg.mouse.up();
  await sleep(400);

  console.log('确认后:', JSON.stringify(await state()));

  // 关掉摄像头再打开 → 应恢复刚才的取景
  await pg.evaluate(() => document.getElementById('camClose').click());
  await sleep(400);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(400);
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);
  console.log('重开后:', JSON.stringify(await state()));
  await pg.screenshot({ path: 'shots/camera-restored-view.png', clip: { x: 980, y: 420, width: 440, height: 430 } });

  // 复位后应清掉记忆
  await pg.evaluate(() => document.getElementById('camZoomReset').click());
  await sleep(300);
  console.log('复位后:', JSON.stringify(await state()));

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
