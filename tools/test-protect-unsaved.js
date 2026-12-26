const puppeteer = require('puppeteer-core');
const fs = require('fs');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-first-run', '--disable-gpu'] });
  const pg = await b.newPage();
  await pg.setViewport({ width: 1440, height: 900 });
  const calls = [];
  pg.on('request', (req) => {
    const u = req.url();
    if (u.includes('/api/save') || u.includes('/api/notes')) {
      calls.push({ url: u.replace('http://127.0.0.1:8899', ''), method: req.method(), body: (req.postData() || '').slice(0, 160) });
    }
  });

  // A) 手动整理：先存转写稿
  await pg.goto('http://127.0.0.1:8899/?spkdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  const before = calls.length;
  await pg.evaluate(() => document.getElementById('btnNotes').click());
  await sleep(6000);
  const aCalls = calls.slice(before).map((c) => c.url.split('?')[0]);
  console.log('A 生成笔记时发出的请求:', JSON.stringify(aCalls));
  console.log('A 含 /api/save:', aCalls.includes('/api/save'));

  // B) 有未保存内容时点开始 → 先保存再开新会话
  await pg.goto('http://127.0.0.1:8899/?spkdemo=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  const before2 = calls.length;
  // 填课程名
  await pg.evaluate(() => document.getElementById('btnMain').click());
  await sleep(500);
  const modalOpen = await pg.evaluate(() => !document.getElementById('courseModal').classList.contains('hidden'));
  if (modalOpen) {
    await pg.evaluate(() => { document.getElementById('courseInput').value = '保护测试'; });
    await pg.evaluate(() => document.getElementById('btnCourseGo').click());
  }
  await sleep(5000);
  const bCalls = calls.slice(before2).map((c) => c.url.split('?')[0]);
  console.log('B 点开始时发出的请求:', JSON.stringify(bCalls));
  console.log('B 含 /api/save:', bCalls.includes('/api/save'));
  console.log('B 课程弹窗出现过:', modalOpen);

  await pg.evaluate(() => { try { document.getElementById('btnMain').click(); } catch (e) {} });
  await sleep(1000);
  await b.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
