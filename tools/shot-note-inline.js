const puppeteer = require('puppeteer-core');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  await pg.evaluate(async () => {
    const hit = [...document.querySelectorAll('nav.rail button, nav.rail a')]
      .find((e) => (e.textContent || '').includes('处理'));
    if (hit) hit.click();
    await new Promise((r) => setTimeout(r, 900));
    const rows = [...document.querySelectorAll('#histList .file-row')];
    const target = rows.find((r) => (r.textContent || '').includes('截图端到端'));
    if (target) target.click();
  });
  await sleep(3000);
  await pg.evaluate(() => {
    const img = document.querySelector('img.note-img');
    if (img) img.scrollIntoView({ block: 'center' });
  });
  await sleep(800);
  await pg.screenshot({ path: 'shots/note-shot-inline.png', clip: { x: 380, y: 120, width: 700, height: 620 } });
  console.log('ok');
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
