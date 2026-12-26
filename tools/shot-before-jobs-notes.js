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

  // 处理页
  await pg.evaluate(() => document.getElementById('railJobs').click());
  await sleep(1200);
  await pg.screenshot({ path: 'shots/before-jobs.png' });

  // 点第一条记录
  const clicked = await pg.evaluate(() => {
    const row = document.querySelector('.file-row');
    if (!row) return false;
    row.click();
    return true;
  });
  await sleep(1500);
  await pg.screenshot({ path: 'shots/before-jobs-doc.png' });
  console.log('点开记录:', clicked);

  // 打开笔记弹窗：先找按钮
  const opened = await pg.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find((x) => /查看笔记|笔记/.test(x.textContent) && x.offsetParent !== null);
    if (b) { b.click(); return b.textContent.trim(); }
    return null;
  });
  await sleep(1500);
  console.log('打开笔记的按钮:', opened);
  await pg.screenshot({ path: 'shots/before-notes.png' });

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
