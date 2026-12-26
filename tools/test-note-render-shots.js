const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TARGET = process.env.NOTE_PATH || 'D:\\知识库\\00-收件箱\\课堂笔记-截图端到端-2026-10-29-2151.md';

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message.slice(0, 90)));

  await pg.goto('http://127.0.0.1:8899/' + encodeURIComponent('?' ).slice(0,0) + '', { waitUntil: 'domcontentloaded' });
  await sleep(2000);

  // 直接用内部入口打开文档
  const opened = await pg.evaluate(async (path) => {
    const hit = [...document.querySelectorAll('nav.rail button, nav.rail a')]
      .find((e) => (e.textContent || '').includes('处理'));
    if (hit) hit.click();
    await new Promise((r) => setTimeout(r, 800));
    // 列表里找到这个文件并点开
    const rows = [...document.querySelectorAll('#histList .file-row')];
    const target = rows.find((r) => (r.textContent || '').includes('截图端到端'));
    if (!target) return 'row-not-found';
    target.click();
    return 'clicked';
  }, TARGET);
  console.log('打开:', opened);
  await sleep(3500);

  const st = await pg.evaluate(() => {
    const imgs = [...document.querySelectorAll('#jpMain img, .jp-doc-body img')];
    return {
      count: imgs.length,
      loaded: imgs.filter((i) => i.naturalWidth > 0).length,
      srcs: imgs.map((i) => i.getAttribute('src')).slice(0, 3),
      title: (document.querySelector('.jp-doc-title, #jpMain h1') || {}).textContent || '',
    };
  });
  console.log('图片渲染:', JSON.stringify(st));

  await pg.screenshot({ path: 'shots/note-with-shots.png', clip: { x: 380, y: 60, width: 720, height: 620 } });
  console.log('页面错误:', errs.slice(0, 3));
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
