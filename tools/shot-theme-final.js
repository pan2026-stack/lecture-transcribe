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
  await sleep(1800);

  const themeOf = () => pg.evaluate(() => document.documentElement.getAttribute('data-theme') || 'light');
  const labelOf = () => pg.evaluate(() => document.getElementById('themeLabel').textContent);

  // 先保证是浅色
  if ((await themeOf()) === 'dark') {
    await pg.evaluate(() => document.getElementById('btnTheme').click());
    await sleep(400);
  }
  console.log('起点:', await themeOf(), '按钮:', await labelOf());

  await pg.screenshot({ path: 'shots/theme-light-main.png' });

  // 切深色
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(500);
  const dark = await pg.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    saved: localStorage.getItem('lecture-transcribe:theme'),
    label: document.getElementById('themeLabel').textContent,
    bg: getComputedStyle(document.body).backgroundColor,
    ink: getComputedStyle(document.body).color,
    card: getComputedStyle(document.querySelector('.card')).backgroundColor,
  }));
  console.log('切深色:', JSON.stringify(dark));
  await pg.screenshot({ path: 'shots/theme-dark-main.png' });

  // 刷新验证不闪白 + 保持深色
  await pg.reload({ waitUntil: 'domcontentloaded' });
  await sleep(1500);
  console.log('刷新后:', await themeOf(), '按钮:', await labelOf());

  // 设置弹窗
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/theme-dark-settings.png' });
  await pg.keyboard.press('Escape');
  await sleep(400);

  // 拍板书
  await pg.evaluate(() => document.getElementById('btnCamera').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/theme-dark-camera.png' });
  await pg.evaluate(() => document.getElementById('camClose').click());
  await sleep(300);

  // 处理页
  await pg.evaluate(() => document.getElementById('railJobs').click());
  await sleep(800);
  await pg.screenshot({ path: 'shots/theme-dark-jobs.png' });

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
