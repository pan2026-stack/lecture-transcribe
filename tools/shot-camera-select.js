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
  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(500);
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);

  const r = await pg.evaluate(() => {
    const x = document.getElementById('camStage').getBoundingClientRect();
    return { x: x.left, y: x.top, w: x.width, h: x.height };
  });

  // 框选右下角一块（假摄像头那里有个扇形，好辨认）
  await pg.mouse.move(r.x + r.w * 0.45, r.y + r.h * 0.35);
  await pg.mouse.down();
  await pg.mouse.move(r.x + r.w * 0.85, r.y + r.h * 0.8, { steps: 14 });
  await sleep(150);
  await pg.screenshot({ path: 'shots/camera-select-box.png', clip: { x: 980, y: 430, width: 440, height: 430 } });
  await pg.mouse.up();
  await sleep(400);
  const st = await pg.evaluate(() => ({
    zoom: document.getElementById('camZoomVal').textContent,
    transform: document.getElementById('camVideo').style.transform,
  }));
  console.log('圈选后:', JSON.stringify(st));
  await pg.screenshot({ path: 'shots/camera-select-zoomed.png', clip: { x: 980, y: 430, width: 440, height: 430 } });
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
