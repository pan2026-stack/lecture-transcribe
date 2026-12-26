const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pos = (pg) => pg.evaluate(() => {
  const p = document.getElementById('cameraPanel');
  const r = p.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), hidden: p.classList.contains('hidden') };
});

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
  await pg.evaluate(() => localStorage.removeItem('lecture-transcribe:cameraPos'));
  await pg.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2200);

  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(800);
  const start = await pos(pg);
  console.log('初始位置:', JSON.stringify(start));

  // 拖标题栏到左上
  const head = await pg.evaluate(() => {
    const h = document.querySelector('#cameraPanel .cp-head').getBoundingClientRect();
    return { x: Math.round(h.left + h.width / 2), y: Math.round(h.top + h.height / 2) };
  });
  await pg.mouse.move(head.x, head.y);
  await pg.mouse.down();
  await pg.mouse.move(head.x - 900, head.y - 500, { steps: 12 });
  await pg.mouse.up();
  await sleep(400);
  const moved = await pos(pg);
  console.log('拖动后:', JSON.stringify(moved));

  // 超出屏幕也应被夹住
  await pg.mouse.move(moved.x + 120, moved.y + 20);
  await pg.mouse.down();
  await pg.mouse.move(20, 10, { steps: 8 });
  await pg.mouse.up();
  await sleep(300);
  const clamped = await pos(pg);
  console.log('拖到左上角:', JSON.stringify(clamped));

  // 刷新后位置应保留
  await pg.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2000);
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(700);
  const after = await pos(pg);
  console.log('刷新后:', JSON.stringify(after));
  console.log('位置保留:', (after.x === clamped.x && after.y === clamped.y) ? '✓' : '✗');

  await pg.screenshot({ path: 'shots/camera-dragged.png', clip: { x: 0, y: 0, width: 760, height: 520 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
