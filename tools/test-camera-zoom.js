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
  await sleep(600);
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);

  const read = () => pg.evaluate(() => {
    const v = document.getElementById('camVideo');
    return {
      zoom: document.getElementById('camZoomVal').textContent,
      transform: v.style.transform,
      w: v.videoWidth, h: v.videoHeight,
      dz: v.dataset.live === '1',
    };
  });

  console.log('初始:', JSON.stringify(await read()));

  await pg.evaluate(() => document.getElementById('camZoomIn').click());
  await sleep(300);
  console.log('放大一次:', JSON.stringify(await read()));

  await pg.evaluate(() => document.getElementById('camZoomIn').click());
  await sleep(300);
  const z2 = await read();
  console.log('放大两次:', JSON.stringify(z2));

  // 拖动取景
  const stage = await pg.evaluate(() => {
    const r = document.getElementById('camStage').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await pg.mouse.move(stage.x, stage.y);
  await pg.mouse.down();
  await pg.mouse.move(stage.x - 40, stage.y - 20, { steps: 8 });
  await pg.mouse.up();
  await sleep(300);
  console.log('拖动后:', JSON.stringify(await read()));

  // 拍一张，检查落盘图片尺寸是否符合裁剪倍率
  await pg.evaluate(() => document.getElementById('camShot').click());
  await sleep(2500);

  const after = fs.existsSync(ATT) ? fs.readdirSync(ATT) : [];
  const added = after.filter((f) => !before.has(f));
  console.log('新增截图:', added);
  if (added.length) {
    const p = path.join(ATT, added[0]);
    const size = execSync(`python -c "from PIL import Image;im=Image.open(r'${p}');print(im.size)"`, { encoding: 'utf-8' });
    console.log('落盘尺寸:', size.trim(), '（视频', z2.w + 'x' + z2.h, '倍率', z2.zoom, '）');
  }

  await pg.screenshot({ path: 'shots/camera-zoom.png', clip: { x: 980, y: 420, width: 440, height: 460 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
