const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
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
  await sleep(2000);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(500);
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);

  const state = () => pg.evaluate(() => ({
    zoom: document.getElementById('camZoomVal').textContent,
    note: document.getElementById('camNote').textContent,
  }));
  const rect = await pg.evaluate(() => {
    const r = document.getElementById('camStage').getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });

  console.log('初始:', JSON.stringify(await state()));

  // ① 太小的框（10% 宽）→ 应该被忽略
  await pg.mouse.move(rect.x + 30, rect.y + 30);
  await pg.mouse.down();
  await pg.mouse.move(rect.x + 30 + rect.w * 0.1, rect.y + 30 + rect.h * 0.1, { steps: 8 });
  await pg.mouse.up();
  await sleep(400);
  console.log('小框后:', JSON.stringify(await state()));

  // ② 合法的框（50% 宽）→ 200%
  await pg.mouse.move(rect.x + 20, rect.y + 20);
  await pg.mouse.down();
  await pg.mouse.move(rect.x + 20 + rect.w * 0.5, rect.y + 20 + rect.h * 0.5, { steps: 12 });
  await pg.mouse.up();
  await sleep(400);
  console.log('50% 框后:', JSON.stringify(await state()));

  // ③ 最小合法框（约 1/3 宽）→ 300%
  await pg.evaluate(() => document.getElementById('camZoomReset').click());
  await sleep(200);
  await pg.mouse.move(rect.x + 20, rect.y + 20);
  await pg.mouse.down();
  await pg.mouse.move(rect.x + 20 + rect.w * 0.34, rect.y + 20 + rect.h * 0.34, { steps: 12 });
  await pg.mouse.up();
  await sleep(400);
  console.log('1/3 框后:', JSON.stringify(await state()));

  // ④ 连按 ＋，确认封顶 300%
  for (let i = 0; i < 5; i += 1) {
    await pg.evaluate(() => document.getElementById('camZoomIn').click());
    await sleep(120);
  }
  console.log('连按放大后:', JSON.stringify(await state()));

  await pg.screenshot({ path: 'shots/camera-zoom-limit.png', clip: { x: 980, y: 430, width: 440, height: 420 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
