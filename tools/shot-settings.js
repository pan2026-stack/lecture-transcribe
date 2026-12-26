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
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(700);
  await pg.screenshot({ path: 'shots/settings-light.png' });

  const box = await pg.evaluate(() => {
    const el = document.querySelector('.cfg-card');
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), scrollable: el.querySelector('.cfg-body').scrollHeight > el.querySelector('.cfg-body').clientHeight };
  });
  const of = await pg.evaluate(() => {
    const body = document.querySelector('.cfg-body');
    return { scrollH: body.scrollHeight, clientH: body.clientHeight, over: body.scrollHeight - body.clientHeight };
  });
  console.log('卡片尺寸:', JSON.stringify(box), '溢出:', JSON.stringify(of));

  // 深色
  await pg.evaluate(() => document.getElementById('btnTheme').click());
  await sleep(600);
  await pg.screenshot({ path: 'shots/settings-dark.png' });

  // Esc 关闭
  await pg.keyboard.press('Escape');
  await sleep(400);
  const closed = await pg.evaluate(() => document.getElementById('modal').classList.contains('hidden'));
  console.log('Esc 关闭:', closed);

  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
