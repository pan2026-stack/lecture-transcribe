/* 8899 副本：断线自动恢复（真杀进程/真重启）+ 整理让路给转写队列
   用法: node tools/verify-offline.js [baseUrl] [shotsDir] */
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.argv[2] || 'http://127.0.0.1:8899';
const SHOTS = process.argv[3] || path.join(process.cwd(), 'shots');
const TEMP = 'C:\\Users\\92182\\AppData\\Local\\Temp\\lt-ui2';
const TITLE = '测试课·断线';

const results = [];
let BASE_CFG = null;
let HTML = '';
function ok(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: String(detail == null ? '' : detail) });
  console.log(`${cond ? '✓' : '✗'} ${name}  ${detail == null ? '' : detail}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(step);
  }
  return !!(await fn());
}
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
    notes: [], saves: [], transcribe: [], dialogs: [], errors: [],
    asrOn: true, asrDelay: 0, asrEmpty: false, notesProgress: 'done',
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
        if (net.asrDelay) await sleep(net.asrDelay);
        if (!net.asrOn) return req.continue();     // 真打到死掉的服务，走真实失败
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: `断线测试第${net.transcribe.length}段` }) });
      }
      if (u.pathname === '/api/translate') return req.respond({ status: 200, contentType: 'application/json', body: '{"text":"（译）"}' });
      if (u.pathname === '/api/chatter') return req.respond({ status: 200, contentType: 'application/json', body: '{"line":""}' });
      if (u.pathname === '/api/words') return req.respond({ status: 200, contentType: 'application/json', body: '{"words":[]}' });
      if (u.pathname === '/api/notes' && req.method() === 'POST') {
        net.notes.push({ at: Date.now(), body: JSON.parse(req.postData() || '{}') });
        return req.respond({ status: 200, contentType: 'application/json', body: '{"accepted":true,"job":"srv-offline"}' });
      }
      if (u.pathname === '/api/notes-progress') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ stage: 'done', done: 1, total: 1, result: { notes_path: 'sessions/测试-notes.md', article_path: 'sessions/测试-article.md', notes: '# 笔记', article: '# 原文', where: 'sessions' } }) });
      }
      if (u.pathname === '/api/save' && req.method() === 'POST') {
        net.saves.push({ at: Date.now(), body: JSON.parse(req.postData() || '{}') });
        return req.continue();
      }
      if (u.pathname === '/api/client-log') return req.respond({ status: 200, contentType: 'application/json', body: '{}' });
      return req.continue();
    } catch (err) {
      net.errors.push('intercept: ' + err.message);
      try { req.continue(); } catch (_) {}
    }
  });
  page.on('dialog', async (d) => { net.dialogs.push(d.message()); await d.accept().catch(() => {}); });
  page.on('pageerror', (e) => net.errors.push('pageerror: ' + e.message));
  return { ctx, page, net };
}

const state = (page) => page.evaluate(() => window.__ltDebug.state());
const shot = async (page, name) => { await page.screenshot({ path: path.join(SHOTS, name) }); console.log('  📸 ' + name); };

async function passCourse(page, title) {
  await page.waitForFunction(() => document.getElementById('courseModal') && !document.getElementById('courseModal').classList.contains('hidden'), { timeout: 6000 });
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

  // ---------- A) 整理让路：转写还在排队时不提交整理，队空后继续并跑完 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await page.goto(BASE + '/?pause=' + Date.now(), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    await sleep(500);
    net.asrDelay = 3500;                 // 每段识别 3.5 秒，制造排队
    await page.click('#btnMain');
    await passCourse(page, TITLE);
    await until(async () => (await state(page)).inflight >= 1, 10000);
    const stBusy = await state(page);
    ok('A1 造出转写排队', stBusy.inflight >= 1 || stBusy.pending >= 1, `inflight=${stBusy.inflight} pending=${stBusy.pending}`);
    await page.click('#btnMain');        // 结束并整理
    const stopAt = Date.now();
    let early = null;
    await until(async () => {
      if (!early && (net.saves.length || net.notes.length)) early = { at: Date.now(), s: await state(page) };
      return net.notes.length > 0;
    }, 45000);
    await sleep(500);
    const stAfter = await state(page);
    ok('A2 排队期间没有提前提交整理', !early || (early.s.pending === 0 && early.s.inflight === 0),
      early ? `提交时 pending=${early.s.pending} inflight=${early.s.inflight}` : '没有提前提交');
    ok('A3 队空后整理最终还是提交了', net.notes.length === 1, `notes=${net.notes.length}`);
    const body = net.notes[0] ? net.notes[0].body : {};
    const segs = body.segments || [];
    ok('A4 整理内容包含排队的那几段', segs.length >= 1, `segments=${segs.length} ${segs.map((s) => s.time).join(',')}`);
    ok('A5 整理跑完（任务结束）', stAfter.mainState !== 'busy', `mainState=${stAfter.mainState}`);
    await shot(page, 'resume-pause-background.png');
    await ctx.close();
  }

  // ---------- B) 断线自动恢复 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await page.goto(BASE + '/?offline=' + Date.now(), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    // 恢复提示可能只闪一下就被「补传完成」覆盖：用 MutationObserver 留住文本
    await page.evaluate(() => {
      window.__alertLog = [];
      const grab = () => ({
        alert: (document.getElementById('serverAlertText') || {}).textContent || '',
        banner: (document.getElementById('banner') || {}).textContent || '',
      });
      window.__alertLog.push(grab());
      new MutationObserver(() => {
        const g = grab();
        const last = window.__alertLog[window.__alertLog.length - 1];
        if (!last || last.alert !== g.alert || last.banner !== g.banner) window.__alertLog.push(g);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await sleep(500);
    await page.click('#btnMain');
    await passCourse(page, TITLE);
    await until(async () => (await state(page)).segments >= 2, 15000);
    const st0 = await state(page);
    ok('B1 正常录音并识别', st0.segments >= 2, `segments=${st0.segments}`);

    const info = await ping();
    ok('B2 拿到 8899 服务 pid', !!info && info.ok, info ? `pid=${info.pid}` : '拿不到');
    net.asrOn = false;                  // 之后的转写真打到服务上（失败就是真失败）
    process.kill(info.pid);
    const killedAt = Date.now();
    const wentDown = await until(async () => (await state(page)).serverDown, 12000);
    const stDown = await state(page);
    ok('B3 服务断开被探测到', wentDown, `${Date.now() - killedAt}ms 后 serverDown=true，healthDelay=${stDown.healthDelay}`);
    ok('B4 失败后先等 2.5 秒，断开后退避 2 秒', stDown.healthDelay === 2000, `healthDelay=${stDown.healthDelay}`);
    ok('B5 断开提示出现', /无法连接|自动重连|服务已停止/.test(stDown.serverAlert), `alert="${stDown.serverAlert}"`);

    // 等下一段失败：保留 blob、标记待重试
    const gotPending = await until(async () => {
      const p = await page.evaluate(() => window.__ltDebug.pending());
      return p.some((it) => it.state === 'retry' || it.state === 'queued');
    }, 15000);
    const pend = await page.evaluate(() => window.__ltDebug.pending());
    ok('B6 失败段落保留并待重试', gotPending, JSON.stringify(pend.slice(-3)));
    await shot(page, 'resume-07a-down.png');

    // 重启服务
    net.asrOn = true;
    await restartServer();
    const up = await until(async () => { const p = await ping(); return !!(p && p.ok); }, 20000);
    ok('B7 服务重启成功', up, up ? 'ping ok' : 'ping 失败');
    let sawRecover = false;
    let sawReplay = false;
    const recovered = await until(async () => {
      const s = await state(page);
      if (/服务已恢复/.test(s.banner) || /服务已恢复/.test(s.serverAlert)) sawRecover = true;
      if (/正在补传/.test(s.banner) || /正在补传/.test(s.serverAlert)) sawReplay = true;
      return !s.serverDown;
    }, 15000);
    const stUp = await state(page);
    const alertLog = await page.evaluate(() => window.__alertLog || []);
    const replayLine = alertLog.find((x) => /正在补传/.test(x.alert) || /正在补传/.test(x.banner));
    ok('B8 自动恢复（无需刷新）', recovered, `serverDown=${stUp.serverDown}`);
    ok('B9 提示「服务已恢复，正在补传 N 段」', !!replayLine || sawReplay,
      replayLine ? `捕获：${replayLine.alert || replayLine.banner}` : `alert="${stUp.serverAlert}" banner="${stUp.banner.slice(0, 40)}"`);
    await shot(page, 'resume-07b-recovered.png');

    const drained = await until(async () => (await state(page)).pending === 0, 40000);
    const stEnd = await state(page);
    ok('B10 队列自动补传完', drained, `pending=${stEnd.pending} failed=${stEnd.failed} segments=${stEnd.segments}`);
    const seqs = await page.evaluate(() => [...document.querySelectorAll('#transcript .seg')].map((r) => r.dataset.time));
    ok('B11 没有重复段（时间标签不重复）', new Set(seqs).size === seqs.length, `${seqs.length} 行 / ${new Set(seqs).size} 唯一`);
    ok('B12 补传后段数增加', stEnd.segments > st0.segments, `${st0.segments} → ${stEnd.segments}`);
    await shot(page, 'resume-07c-after-replay.png');
    await ctx.close();
  }

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - bad.length}/${results.length}`);
  if (bad.length) console.log('失败：\n' + bad.map((r) => ' - ' + r.name + '  ' + r.detail).join('\n'));
  fs.writeFileSync(path.join(SHOTS, 'verify-offline.json'), JSON.stringify(results, null, 2));
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('脚本自身出错:', (e && e.stack) || e);
  process.exit(3);
});
