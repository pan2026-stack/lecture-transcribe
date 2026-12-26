const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: ['--no-first-run', '--disable-gpu',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(2200);

  // 打开相机面板
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(900);
  console.log('面板可见:', await pg.evaluate(() => !document.getElementById('cameraPanel').classList.contains('hidden')));

  // 打开摄像头（假设备）
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);
  const live = await pg.evaluate(() => {
    const v = document.getElementById('camVideo');
    return { w: v.videoWidth, h: v.videoHeight, live: v.dataset.live === '1',
             shotDisabled: document.getElementById('camShot').disabled,
             hint: document.getElementById('camHint').textContent };
  });
  console.log('摄像头:', JSON.stringify(live));

  // 按快门
  const before = await pg.evaluate(() => document.getElementById('camCount').textContent);
  await pg.evaluate(() => document.getElementById('camShot').click());
  await sleep(2000);
  const after = await pg.evaluate(() => ({
    count: document.getElementById('camCount').textContent,
    note: document.getElementById('camNote').textContent,
  }));
  console.log('拍照前:', before, '拍照后:', JSON.stringify(after));

  await pg.screenshot({ path: 'shots/camera-panel.png', clip: { x: 1000, y: 520, width: 420, height: 360 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
