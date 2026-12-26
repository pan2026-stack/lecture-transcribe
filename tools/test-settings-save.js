const puppeteer = require('puppeteer-core');
const http = require('http');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getConfig() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:8899/api/config', (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

(async () => {
  const before = await getConfig();
  const origLang = before.language;
  const origSeg = before.segment_seconds;

  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.goto('http://127.0.0.1:8899/', { waitUntil: 'domcontentloaded' });
  await sleep(1400);
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(500);

  // 改两个值再保存
  await pg.evaluate(() => { document.getElementById('cfgLang').value = 'zh-test'; document.getElementById('cfgSeg').value = '16'; });
  await pg.evaluate(() => document.getElementById('btnSaveCfg').click());
  await sleep(1500);

  const after = await getConfig();
  console.log('保存后 language:', after.language, '| segment:', after.segment_seconds);

  // 还原
  await pg.evaluate(() => document.getElementById('btnSettings').click());
  await sleep(400);
  await pg.evaluate((l, s) => { document.getElementById('cfgLang').value = l; document.getElementById('cfgSeg').value = String(s); }, origLang, origSeg);
  await pg.evaluate(() => document.getElementById('btnSaveCfg').click());
  await sleep(1500);
  const restored = await getConfig();
  console.log('还原后 language:', restored.language, '| segment:', restored.segment_seconds);
  console.log('结果:', after.language === 'zh-test' && String(after.segment_seconds) === '16' && restored.language === origLang ? '保存/还原都正常' : '有问题');

  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
