const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({
    executablePath: EDGE, headless: 'new',
    args: ['--no-first-run', '--disable-gpu', '--force-color-profile=srgb'],
  });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(2000);

  // 切到深色
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(600);
  const st = await pg.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    saved: localStorage.getItem('lecture-transcribe:theme'),
    label: document.getElementById('themeLabel').textContent,
    bg: getComputedStyle(document.body).backgroundColor,
    bodyText: getComputedStyle(document.body).color,
  }));
  console.log('切换后:', JSON.stringify(st));

  await pg.screenshot({ path: 'shots/theme-dark-main.png' });

  // 设置弹窗
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/theme-dark-settings.png' });
  await pg.keyboard.press('Escape');
  await sleep(400);

  // 拍板书面板
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/theme-dark-camera.png' });
  await pg.evaluate(() => document.getElementById('camClose').click());
  await sleep(300);

  // 处理页
  await pg.evaluate(() => document.getElementById('railJobs').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/theme-dark-jobs.png' });

  // 切回浅色对比
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(500);
  console.log('切回后:', JSON.stringify(await pg.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    label: document.getElementById('themeLabel').textContent,
  }))));

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
