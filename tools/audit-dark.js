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

  const forceDark = async () => {
    await pg.evaluate(() => {
      localStorage.setItem('lecture-transcribe:theme', 'dark');
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    await sleep(300);
  };

  // 1) 记录页
  await pg.goto('http://127.0.0.1:8787/', { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await forceDark();
  await pg.screenshot({ path: 'shots/dark-audit-main.png' });

  // 2) 处理页 + 文档
  await pg.evaluate(() => document.getElementById('railJobs').click());
  await sleep(1200);
  await pg.evaluate(() => { const r = document.querySelector('#histList .file-row'); if (r) r.click(); });
  await sleep(1500);
  await pg.screenshot({ path: 'shots/dark-audit-jobs.png' });

  // 3) 笔记弹窗
  await pg.goto('http://127.0.0.1:8787/?notesdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  await forceDark();
  await pg.screenshot({ path: 'shots/dark-audit-notes.png' });
  await pg.evaluate(() => document.getElementById('btnCloseNotes').click());
  await sleep(300);

  // 4) 设置
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/dark-audit-settings.png' });
  await pg.evaluate(() => document.getElementById('btnCfgClose').click());
  await sleep(300);

  // 5) 拍板书空态
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/dark-audit-camera-empty.png' });

  // 6) 拍板书开摄像头 + 圈选
  await pg.evaluate(() => document.getElementById('camOpen').click());
  await sleep(2500);
  const r = await pg.evaluate(() => {
    const x = document.getElementById('camStage').getBoundingClientRect();
    return { x: x.left, y: x.top, w: x.width, h: x.height };
  });
  await pg.mouse.move(r.x + 20, r.y + 16);
  await pg.mouse.down();
  await pg.mouse.move(r.x + 20 + r.w * 0.45, r.y + 16 + r.h * 0.45, { steps: 12 });
  await pg.mouse.up();
  await sleep(600);
  await pg.screenshot({ path: 'shots/dark-audit-camera-zoom.png' });

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
