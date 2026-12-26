const puppeteer = require('puppeteer-core');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ATT = 'D:\\知识库\\attachments';

(async () => {
  const before = fs.existsSync(ATT) ? new Set(fs.readdirSync(ATT)) : new Set();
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

  const read = () => pg.evaluate(() => ({
    zoom: document.getElementById('camZoomVal').textContent,
    transform: document.getElementById('camVideo').style.transform,
    selHidden: document.getElementById('camSelect').classList.contains('hidden'),
    vw: document.getElementById('camVideo').videoWidth,
    vh: document.getElementById('camVideo').videoHeight,
  }));

  console.log('初始:', JSON.stringify(await read()));

  // 在预览里拖一个框（左上角 1/3 区域）
  const box = await pg.evaluate(() => {
    const r = document.getElementById('camStage').getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  await pg.mouse.move(box.x + 20, box.y + 15);
  await pg.mouse.down();
  await pg.mouse.move(box.x + 20 + box.w * 0.34, box.y + 15 + box.h * 0.34, { steps: 12 });
  await sleep(200);
  const during = await pg.evaluate(() => {
    const el = document.getElementById('camSelect');
    return { hidden: el.classList.contains('hidden'), w: el.style.width, h: el.style.height };
  });
  console.log('拖动中框:', JSON.stringify(during));
  await pg.screenshot({ path: 'shots/camera-select-drag.png', clip: { x: 980, y: 430, width: 440, height: 420 } });
  await pg.mouse.up();
  await sleep(400);

  const after = await read();
  console.log('松手后:', JSON.stringify(after));

  // 拍一张
  await pg.evaluate(() => document.getElementById('camShot').click());
  await sleep(2500);
  const added = (fs.existsSync(ATT) ? fs.readdirSync(ATT) : []).filter((f) => !before.has(f));
  console.log('新增截图:', added);
  if (added.length) {
    const p = path.join(ATT, added[0]);
    const dims = execSync(`python -c "from PIL import Image;im=Image.open(r'${p}');print(im.size)"`, { encoding: 'utf-8' });
    console.log('落盘尺寸:', dims.trim(), '| 源', after.vw + 'x' + after.vh);
  }

  // 复位
  await pg.evaluate(() => document.getElementById('camZoomReset').click());
  await sleep(300);
  console.log('复位后:', JSON.stringify(await read()));

  await pg.screenshot({ path: 'shots/camera-select-view.png', clip: { x: 980, y: 430, width: 440, height: 440 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
