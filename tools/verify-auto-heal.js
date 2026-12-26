/* 8899 副本：降级后自动补识别（真杀服务/重启）+ 失败退避
   用法: node tools/verify-auto-heal.js [baseUrl] [shotsDir] */
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.argv[2] || 'http://127.0.0.1:8899';
const SHOTS = process.argv[3] || path.join(process.cwd(), 'shots');
const TEMP = 'C:\\Users\\92182\\AppData\\Local\\Temp\\lt-ui2';
const TITLE = '测试课·自动补识别';

const results = [];
let BASE_CFG = null;
let HTML = '';
function ok(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: String(detail == null ? '' : detail) });
  console.log(`${cond ? '✓' : '✗'} ${name}  ${detail == null ? '' : detail}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(step);
  }
  return !!(await fn());
}
const fmt = (ms) => (ms >= 0 ? '+' + (ms / 1000).toFixed(1) + 's' : (ms / 1000).toFixed(1) + 's');
async function ping() {
  try {
    const r = await fetch(BASE + '/api/ping', { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch (_) { return null; }
}

async function newPage(browser) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.setCacheEnabled(false);
  await page.setDefaultTimeout(9000);
  const net = {
    asrFail: false, transcribeFileFail: false,
    transcribe: [], transcribeFile: [], segments: [], errors: [],
  };
  await page.setRequestInterception(true);
  const cfg = { ...BASE_CFG, segment_seconds: 2, has_key: true, has_notes_key: true, setup_required: false };
  page.on('request', async (req) => {
    if (req.isInterceptResolutionHandled && req.isInterceptResolutionHandled()) return;
    const u = new URL(req.url());
    try {
      if (u.pathname === '/' && req.resourceType() === 'document') {
        const injected = HTML.replace(/window\.__BOOT_CONFIG = \{[\s\S]*?\};<\/script>/, `window.__BOOT_CONFIG = ${JSON.stringify(cfg)};</script>`);
        return req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: injected });
      }
      if (u.pathname === '/api/health') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ asr: { ok: true, msg: '测试' }, notes: { ok: true, msg: '测试' } }) });
      }
      if (u.pathname === '/api/transcribe') {
        net.transcribe.push({ at: Date.now(), seq: u.searchParams.get('seq') });
        if (net.asrFail) return req.respond({ status: 500, contentType: 'application/json', body: '{"error":"模拟识别限流"}' });
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: `实时识别第${net.transcribe.length}段` }) });
      }
      if (u.pathname === '/api/transcribe-file') {
        net.transcribeFile.push({ at: Date.now() });
        if (net.transcribeFileFail) return req.respond({ status: 500, contentType: 'application/json', body: '{"error":"模拟补识别失败（额度用尽）"}' });
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: `自动补回第${net.transcribeFile.length}段` }) });
      }
      if (u.pathname === '/api/segment') {
        net.segments.push({ at: Date.now() });
        return req.continue();
      }
      if (u.pathname === '/api/translate') return req.respond({ status: 200, contentType: 'application/json', body: '{"text":""}' });
      if (u.pathname === '/api/chatter') return req.respond({ status: 200, contentType: 'application/json', body: '{"line":""}' });
      if (u.pathname === '/api/words') return req.respond({ status: 200, contentType: 'application/json', body: '{"words":[]}' });
      if (u.pathname === '/api/client-log') return req.respond({ status: 200, contentType: 'application/json', body: '{}' });
      return req.continue();
    } catch (err) {
      net.errors.push('intercept: ' + err.message);
      try { req.continue(); } catch (_) {}
    }
  });
  page.on('pageerror', (e) => net.errors.push('pageerror: ' + e.message));
  return { ctx, page, net };
}

const state = (page) => page.evaluate(() => window.__ltDebug.state());
const shot = async (page, name) => { await page.screenshot({ path: path.join(SHOTS, name) }); console.log('  📸 ' + name); };

async function passCourse(page, title) {
  await page.waitForFunction(() => {
    const el = document.getElementById('courseModal');
    return el && !el.classList.contains('hidden');
  }, { timeout: 6000 });
  await page.evaluate(() => { document.getElementById('courseInput').value = ''; });
  await page.type('#courseInput', title);
  await page.click('#btnCourseGo');
  await page.waitForFunction(() => window.__ltDebug.state().running, { timeout: 12000 });
  await sleep(300);
}

async function restartServer() {
  const child = spawn('python', ['server.py', '--port', '8899'], {
    cwd: TEMP, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  return child;
}

(async () => {
  if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
  BASE_CFG = await (await fetch(BASE + '/api/config')).json();
  HTML = await (await fetch(BASE + '/')).text();
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: ['--no-first-run', '--disable-gpu', '--hide-scrollbars',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'],
  });

  // ---------- A) 降级 → 杀服务 → 重启 → 不点按钮自动补回 live ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await page.goto(BASE + '/?heal=' + Date.now(), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    await sleep(500);
    net.asrFail = true;                  // 识别接口持续失败，制造降级
    await page.click('#btnMain');
    await passCourse(page, TITLE);
    const degraded = await until(async () => {
      const s = await state(page);
      return s.mode === 'deferred' && s.storedCount >= 5;
    }, 30000);
    const stD = await state(page);
    ok('A1 进入 deferred 且存盘 ≥5 段', degraded && stD.mode === 'deferred' && stD.storedCount >= 5,
      `mode=${stD.mode} stored=${stD.storedCount} 存盘请求=${net.segments.length}`);
    ok('A2 自动补识别前按钮不露面', await page.evaluate(() => document.getElementById('btnRecover').classList.contains('hidden')), 'btnRecover hidden');
    const trAtA1 = net.transcribe.length;
    const autoIn = stD.autoRecoverNextIn || 0;
    await sleep(autoIn > 2500 ? 1200 : 200);   // 在自动补识别开跑前观察：降级期间只存盘
    const trAfter = net.transcribe.length;
    ok('A3 降级期间只存盘、不再调 /api/transcribe', trAfter === trAtA1 && net.transcribeFile.length === 0,
      `transcribe ${trAtA1}→${trAfter}，transcribe-file=${net.transcribeFile.length}，stored=${(await state(page)).storedCount}`);
    await shot(page, 'resume-auto-heal-01-degraded.png');

    // 暂停录音，避免继续增加，再杀服务
    await page.click('#btnPause').catch(() => {});
    await sleep(400);
    const info = await ping();
    ok('A4 拿到 8899 pid', !!info && info.ok, info ? `pid=${info.pid}` : '拿不到');
    process.kill(info.pid);
    const killedAt = Date.now();
    const down = await until(async () => (await state(page)).serverDown, 12000);
    ok('A5 服务断开被探测到', down, `${Date.now() - killedAt}ms 后 serverDown`);
    const stDown = await state(page);
    ok('A6 断开后仍保持 deferred、存盘不丢', stDown.mode === 'deferred' && stDown.storedCount >= 5, `mode=${stDown.mode} stored=${stDown.storedCount}`);

    // 重启服务
    await restartServer();
    const up = await until(async () => { const p = await ping(); return !!(p && p.ok); }, 20000);
    const upAt = Date.now();
    ok('A7 服务重启成功', up, up ? 'ping ok' : '失败');

    // 不点任何按钮，等自动 /api/transcribe-file
    const trace = [];
    const firstAuto = await until(() => net.transcribeFile.length > 0, 35000);
    const firstAt = net.transcribeFile.length ? net.transcribeFile[0].at : 0;
    ok('A8 自动发出 /api/transcribe-file（未点按钮）', firstAuto && firstAt > upAt,
      firstAuto ? `服务重启后 ${fmt(firstAt - upAt)} 首次请求` : '没等到');
    const healed = await until(async () => {
      const s = await state(page);
      const last = trace[trace.length - 1];
      const snap = { t: Date.now() - upAt, mode: s.mode, stored: s.storedCount, fails: s.autoRecoverFails, err: s.lastRecoverErr, tf: net.transcribeFile.length };
      if (!last || last.mode !== snap.mode || last.stored !== snap.stored || last.fails !== snap.fails || last.tf !== snap.tf) trace.push(snap);
      return s.mode === 'live' && s.storedCount === 0;
    }, 30000);
    console.log('  状态轨迹：' + trace.map((x) => `${(x.t / 1000).toFixed(1)}s ${x.mode}/${x.stored}/fail${x.fails}/tf${x.tf}${x.err ? ' err=' + x.err : ''}`).join(' | '));
    const stH = await state(page);
    console.log('  recoverLog：' + JSON.stringify(stH.recoverLog || []));
    ok('A9 补完自动回 live、存盘清零', healed && stH.mode === 'live' && stH.storedCount === 0,
      `mode=${stH.mode} stored=${stH.storedCount} transcribe-file=${net.transcribeFile.length} 次`);
    ok('A10 顶部明确提示已自动补识别', /已自动补识别/.test(stH.banner), `banner="${stH.banner.slice(0, 40)}"`);
    await sleep(900);                    // 等统计数字动画落定再截图
    await shot(page, 'resume-auto-heal-02-auto-recovered.png');

    // 恢复实时识别：解除暂停，应重新出现 /api/transcribe
    const trBefore = net.transcribe.length;
    net.asrFail = false;
    await page.click('#btnPause');
    const backLive = await until(() => net.transcribe.length > trBefore, 15000);
    const stL = await state(page);
    ok('A11 实时识别恢复（重新出现 /api/transcribe）', backLive, `transcribe ${trBefore}→${net.transcribe.length} mode=${stL.mode}`);
    await shot(page, 'resume-auto-heal-03-live.png');
    console.log('  请求日志（transcribe-file，相对重启）：' + net.transcribeFile.map((x) => fmt(x.at - upAt)).join(' '));
    console.log('  最终 recoverLog：' + JSON.stringify((await state(page)).recoverLog || []));
    await ctx.close();
  }

  // ---------- B) 连续失败退避：30 秒内不能狂刷 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await page.goto(BASE + '/?backoff=' + Date.now(), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    await sleep(500);
    net.asrFail = true;
    await page.click('#btnMain');
    await passCourse(page, TITLE);
    await until(async () => {
      const s = await state(page);
      return s.mode === 'deferred' && s.storedCount >= 2;
    }, 30000);
    await page.click('#btnPause').catch(() => {});
    await sleep(300);
    net.transcribeFileFail = true;       // 让自动补识别一直失败
    // 从第一次自动请求起统计 30 秒
    const got = await until(() => net.transcribeFile.length > 0, 30000);
    const t0 = net.transcribeFile.length ? net.transcribeFile[0].at : Date.now();
    ok('B1 自动补识别开始尝试', got, got ? '已出现 /api/transcribe-file' : '没出现');
    await sleep(31000);
    const within = net.transcribeFile.filter((x) => x.at - t0 <= 31000);
    const gaps = within.slice(1).map((x, i) => x.at - within[i].at);
    ok('B2 30 秒内请求次数不狂刷', within.length <= 3, `30s 内 ${within.length} 次（${within.map((x) => fmt(x.at - t0)).join(' ')}）间隔 ${gaps.map((g) => (g / 1000).toFixed(1) + 's').join(',')}`);
    const stB = await state(page);
    ok('B3 失败原因显示在界面', /自动补识别失败/.test(stB.banner) && /额度|失败/.test(stB.banner), `banner="${stB.banner.replace(/\n/g, ' / ').slice(0, 80)}"`);
    const btn = await page.evaluate(() => ({
      hidden: document.getElementById('btnRecover').classList.contains('hidden'),
      text: document.getElementById('btnRecover').textContent,
    }));
    ok('B4 失败后手动按钮出现作兜底', !btn.hidden && /补识别/.test(btn.text), JSON.stringify(btn));
    await shot(page, 'resume-auto-heal-04-backoff.png');

    // 手动兜底：恢复接口，点按钮应立即补完
    net.transcribeFileFail = false;
    await page.click('#btnRecover');
    const manualOk = await until(async () => {
      const s = await state(page);
      return s.mode === 'live' && s.storedCount === 0;
    }, 20000);
    const stM = await state(page);
    ok('B5 手动兜底仍可用', manualOk, `mode=${stM.mode} stored=${stM.storedCount}`);
    await ctx.close();
  }

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - bad.length}/${results.length}`);
  if (bad.length) console.log('失败：\n' + bad.map((r) => ' - ' + r.name + '  ' + r.detail).join('\n'));
  fs.writeFileSync(path.join(SHOTS, 'verify-auto-heal.json'), JSON.stringify(results, null, 2));
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('脚本自身出错:', (e && e.stack) || e);
  process.exit(3);
});
