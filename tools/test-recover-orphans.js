/* 8899 副本：补识别并发 / 降级 / 实时让路 + 孤儿音频找回
   用法: node tools/test-recover-orphans.js concurrent|serial|degrade|priority
   需要副本目录在 %TEMP%\lt-12615-lab（可用 LT_LAB 覆盖），服务已启动在 8899。 */
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.LT_BASE || 'http://127.0.0.1:8899';
const LAB = process.env.LT_LAB || path.join(os.tmpdir(), 'lt-12615-lab');
const SHOTS = process.env.LT_SHOTS || path.join(process.cwd(), 'shots');
const MODE = process.argv[2] || 'concurrent';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { mode: MODE, events: [], asserts: [] };
const ok = (name, cond, detail) => {
  out.asserts.push({ name, ok: !!cond, detail: detail == null ? '' : detail });
  console.log(`${cond ? '✓' : '✗'} ${name} ${detail == null ? '' : detail}`);
};

function wav() {
  const n = 16000, data = Buffer.alloc(n * 2);
  const b = Buffer.alloc(44);
  b.write('RIFF', 0); b.writeUInt32LE(36 + data.length, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(data.length, 40);
  return Buffer.concat([b, data]);
}

function makeOrphans(sid, count) {
  const dir = path.join(LAB, 'sessions', '_audio', sid);
  fs.mkdirSync(dir, { recursive: true });
  const start = Number(String(sid).slice(1));
  const w = wav();
  for (let i = 0; i < count; i += 1) {
    const p = path.join(dir, String(650 + i).padStart(5, '0') + '.wav');
    fs.writeFileSync(p, w);
    const t = new Date(start + i * 7000);
    fs.utimesSync(p, t, t);
  }
  return dir;
}

function secs(label) {
  const p = String(label).split(':').map(Number);
  if (p.some(Number.isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

async function newPage(browser, query, opts = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.setCacheEnabled(false);
  const net = { tf: [], tr: [], tfCount: 0, trCount: 0, trEnd: 0 };
  page.on('dialog', (d) => d.accept().catch(() => {}));
  page.on('requestfinished', (req) => {
    try {
      if (new URL(req.url()).pathname === '/api/transcribe') net.trEnd = Date.now();
    } catch (_) {}
  });
  page.on('requestfailed', (req) => {
    try {
      if (new URL(req.url()).pathname === '/api/transcribe') net.trEnd = Date.now();
    } catch (_) {}
  });
  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    const u = new URL(req.url());
    if (u.pathname === '/api/transcribe-file') {
      net.tfCount += 1;
      net.tf.push({ t: Date.now(), n: net.tfCount, ev: 'req' });
      const delay = opts.delay || 3000;
      const fail = opts.fail && (net.tfCount % 2 === 0);
      await sleep(delay);
      if (fail) {
        return req.respond({ status: 429, contentType: 'application/json', body: '{"error":"fake 429"}' });
      }
      return req.respond({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ text: `补回第${net.tfCount}段` }),
      });
    }
    if (u.pathname === '/api/transcribe') {
      net.trCount += 1;
      net.tr.push({ t: Date.now(), n: net.trCount, ev: 'req' });
      await sleep(opts.realtimeDelay || 1500);
      return req.respond({ status: 200, contentType: 'application/json', body: '{"text":"实时段"}' });
    }
    return req.continue();
  });
  await page.goto(BASE + '/?' + query, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 10000 });
  await sleep(600);
  const sid = await page.evaluate(() => window.__ltDebug.state().sessionId);
  return { ctx, page, net, sid };
}

async function startImport(page) {
  await page.click('#railJobs');
  await sleep(200);
  const before = Date.now();
  await page.click('#btnOrphans');
  return before;
}

async function waitDone(page, count, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const st = await page.evaluate(() => window.__ltDebug.state());
    if (st.segments >= count && st.storedCount === 0 && !st.recoverBusy) return Date.now();
    await sleep(200);
  }
  return 0;
}

(async () => {
  if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: EDGE, headless: 'new',
    args: ['--no-first-run', '--disable-gpu', '--hide-scrollbars',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'],
  });

  if (MODE === 'concurrent' || MODE === 'serial') {
    const conc = MODE === 'concurrent' ? 3 : 1;
    const { ctx, page, net, sid } = await newPage(browser, 'recoverConcurrency=' + conc);
    makeOrphans(sid, 30);
    const t0 = await startImport(page);
    await sleep(1800);
    await page.screenshot({ path: path.join(SHOTS, 'orphans-progress.png') });
    const t1 = await waitDone(page, 30, conc === 3 ? 70000 : 150000);
    await sleep(600);
    const st = await page.evaluate(() => window.__ltDebug.state());
    const times = await page.evaluate(() =>
      [...document.querySelectorAll('#transcript .seg')].map((el) => el.dataset.time));
    const secsArr = times.map(secs);
    const monotonic = secsArr.every((v, i) => i === 0 || (v != null && secsArr[i - 1] != null && v >= secsArr[i - 1]));
    const saved = st.savedPath || (await page.evaluate(() => document.getElementById('savedPath').textContent));
    const savedPath = String(saved).replace(/^已保存[：:]\s*/, '').trim();
    await page.click('#railLog');
    await sleep(400);
    await page.screenshot({ path: path.join(SHOTS, 'orphans-result.png') });
    console.log(JSON.stringify({ mode: MODE, sid, elapsed_ms: t1 ? t1 - t0 : null, requests: net.tfCount, segments: st.segments, concurrency: st.recoverConcurrency, times: times.slice(0, 5), savedPath, monotonic, events: net.tf.slice(0, 5) }, null, 2));
    ok(`${MODE} 30 段耗时 ${t1 ? ((t1 - t0) / 1000).toFixed(1) : '?'}s`, !!t1, `concurrency=${st.recoverConcurrency}`);
    ok('30 段全部入页', st.segments >= 30, `segments=${st.segments}`);
    ok('时间标签单调递增', monotonic, times.slice(0, 4).join(','));
    ok('转写稿已保存且文件存在', !!savedPath && fs.existsSync(savedPath), savedPath);
    await ctx.close();
  }

  if (MODE === 'degrade') {
    const { ctx, page, net, sid } = await newPage(browser, 'recoverConcurrency=3', { delay: 200, fail: true });
    makeOrphans(sid, 12);
    const t0 = Date.now();
    await startImport(page);
    await sleep(30000);
    const st = await page.evaluate(() => window.__ltDebug.state());
    await page.screenshot({ path: path.join(SHOTS, 'orphans-degraded.png') });
    console.log(JSON.stringify({ mode: MODE, sid, requests_30s: net.tfCount, concurrency: st.recoverConcurrency, stored: st.storedCount, segments: st.segments, recoverLog: st.recoverLog, elapsed_ms: Date.now() - t0 }, null, 2));
    ok('失败后并发降到 1', st.recoverConcurrency === 1, `concurrency=${st.recoverConcurrency}`);
    ok('30 秒内请求数有上限', net.tfCount <= 10, `requests=${net.tfCount}`);
    ok('没有死循环刷请求', net.tfCount < 12, `requests=${net.tfCount}`);
    ok('失败日志有记录', st.recoverLog.some((x) => x.ok === false), JSON.stringify(st.recoverLog.slice(-2)));
    await ctx.close();
  }

  if (MODE === 'priority') {
    const { ctx, page, net, sid } = await newPage(browser, 'recoverConcurrency=3', { delay: 1500, realtimeDelay: 1500 });
    makeOrphans(sid, 15);
    const t0 = await startImport(page);
    await sleep(900);
    const rtStart = Date.now();
    await page.evaluate(() => { window.__ltDebug.holdRealtime(1500); });
    await sleep(2200);
    const rtEnd = net.trEnd || Date.now();
    const t1 = await waitDone(page, 15, 30000);
    const st = await page.evaluate(() => window.__ltDebug.state());
    await page.screenshot({ path: path.join(SHOTS, 'orphans-priority.png') });
    const startsInside = net.tf.filter((x) => x.t > rtStart + 50 && x.t < rtEnd - 50);
    console.log(JSON.stringify({ mode: MODE, sid, elapsed_ms: t1 ? t1 - t0 : null, realtime_ms: rtEnd - rtStart, backfill_starts: net.tf.map((x) => x.t - t0), realtime_starts: net.tr.map((x) => x.t - t0), starts_inside_realtime: startsInside.length, segments: st.segments, concurrency: st.recoverConcurrency }, null, 2));
    ok('实时期间没有新补识别请求抢占', startsInside.length === 0, `inside=${startsInside.length}`);
    ok('15 段最终全部补回', st.segments >= 15, `segments=${st.segments}`);
    await ctx.close();
  }

  await browser.close();
  const bad = out.asserts.filter((x) => !x.ok);
  console.log(`\n${bad.length ? 'FAIL ' + bad.length : 'PASS'}`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
