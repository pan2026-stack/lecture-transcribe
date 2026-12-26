const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await pg.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });

  await pg.evaluate(() => document.getElementById('railJobs').click());
  await sleep(1100);
  await pg.evaluate(() => { const r = document.querySelector('#histList .file-row'); if (r) r.click(); });
  await sleep(1500);
  await pg.screenshot({ path: 'shots/after-jobs.png' });

  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/after-jobs-dark.png' });

  // 笔记弹窗
  await pg.goto('http://127.0.0.1:8899/?notesdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  await pg.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
  await sleep(300);
  await pg.screenshot({ path: 'shots/after-notes.png' });
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/after-notes-dark.png' });

  const size = await pg.evaluate(() => {
    const c = document.querySelector('.notes-card');
    return c ? { w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height) } : null;
  });
  console.log('笔记弹窗尺寸:', JSON.stringify(size));
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
