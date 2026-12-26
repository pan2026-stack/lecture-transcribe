const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.goto('http://127.0.0.1:8787/', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await pg.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await sleep(400);

  const info = await pg.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const bodyCs = getComputedStyle(document.body);
    const sheet = document.styleSheets[0];
    let darkRules = 0;
    let total = 0;
    try {
      for (const r of sheet.cssRules) {
        total += 1;
        if (r.selectorText && r.selectorText.includes('data-theme')) darkRules += 1;
      }
    } catch (e) {}
    return {
      attr: root.getAttribute('data-theme'),
      matches: root.matches('html[data-theme="dark"]'),
      varBg: cs.getPropertyValue('--bg').trim(),
      varInk: cs.getPropertyValue('--ink').trim(),
      bodyBgColor: bodyCs.backgroundColor,
      bodyBgImage: bodyCs.backgroundImage.slice(0, 60),
      bodyColor: bodyCs.color,
      sheetHref: sheet.href,
      totalRules: total,
      darkRules,
    };
  });
  console.log(JSON.stringify(info, null, 2));
  await pg.screenshot({ path: 'shots/theme-debug.png' });
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
