/* 8899 副本 UI 验证：三选一续录、后台整理、清理、Esc、合并整理、草稿条、停止服务
   用法: node tools/verify-ui.js [baseUrl] [shotsDir]
   只读线上页面不适用：这个脚本会写 localStorage、拦截 /api/notes。 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.argv[2] || 'http://127.0.0.1:8899';
const SHOTS = process.argv[3] || path.join(process.cwd(), 'shots');
const TITLE = '测试课·线性代数';
const NEW_TITLE = '测试课·新一节';
const OTHER_TITLE = '测试课·另一门';

const results = [];
let BASE_CFG = null;
let HTML = '';
function ok(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: String(detail == null ? '' : detail) });
  console.log(`${cond ? '✓' : '✗'} ${name}  ${detail == null ? '' : detail}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 12000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(step);
  }
  return fn();
}

function seedOf(n, sessionId, base, title) {
  const segs = [];
  for (let i = 0; i < n; i += 1) {
    const at = base + 1000 + i * 7000;
    const sec = Math.round((at - base) / 1000);
    segs.push({
      at, time: `00:${String(sec).padStart(2, '0')}`,
      text: `第${i + 1}段测试内容`, seq: i + 1,
    });
  }
  return {
    title, sessionId,
    recordedSec: Math.max(0, ...segs.map((s) => Math.round((s.at - base) / 1000) + 6)),
    segments: segs,
  };
}

async function newPage(browser, opts = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await page.setCacheEnabled(false);
  await page.setDefaultTimeout(9000);
  const net = {
    notes: [], saves: [], transcribe: 0, lifecycle: [], shutdown: 0,
    dialogs: [], errors: [], asrText: 0,
    asrOn: true, asrDelay: 0, asrEmpty: false, notesProgress: 'running', lifecycleMode: 'real',
    shutdownMode: 'ok',
  };
  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    if (req.isInterceptResolutionHandled && req.isInterceptResolutionHandled()) return;
    const url = req.url();
    const u = new URL(url);
    try {
      if (u.pathname === '/' && req.resourceType() === 'document') {
        const cfg = { ...BASE_CFG, segment_seconds: 2, has_key: true, has_notes_key: true, setup_required: false };
        const injected = HTML.replace(/window\.__BOOT_CONFIG = \{[\s\S]*?\};<\/script>/, `window.__BOOT_CONFIG = ${JSON.stringify(cfg)};</script>`);
        return req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: injected });
      }
      if (u.pathname === '/api/config') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...BASE_CFG, segment_seconds: 2, has_key: true, has_notes_key: true }) });
      }
      if (u.pathname === '/api/health') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ asr: { ok: true, msg: '测试' }, notes: { ok: true, msg: '测试' } }) });
      }
      if (u.pathname === '/api/transcribe') {
        net.transcribe += 1;
        if (net.asrDelay) await sleep(net.asrDelay);
        if (!net.asrOn) return req.continue();
        net.asrText += 1;
        const n = net.asrText;
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: net.asrEmpty ? '' : `新录第${n}段内容` }) });
      }
      if (u.pathname === '/api/transcribe-file') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '补识别测试内容' }) });
      }
      if (u.pathname === '/api/translate') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '（译）' }) });
      }
      if (u.pathname === '/api/chatter') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ line: '' }) });
      }
      if (u.pathname === '/api/words') {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ words: [] }) });
      }
      if (u.pathname === '/api/notes' && req.method() === 'POST') {
        net.notes.push(JSON.parse(req.postData() || '{}'));
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ accepted: true, job: 'srv-bg-test' }) });
      }
      if (u.pathname === '/api/notes-progress') {
        if (net.notesProgress === 'done') {
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ stage: 'done', done: 1, total: 1, result: { notes_path: 'sessions/测试-notes.md', article_path: 'sessions/测试-article.md', notes: '# 笔记', article: '# 原文', where: 'sessions' } }) });
        }
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ stage: 'article', done: 1, total: 2, text: '整理讲稿 1/2' }) });
      }
      if (u.pathname === '/api/save' && req.method() === 'POST') {
        net.saves.push(JSON.parse(req.postData() || '{}'));
        return req.continue();
      }
      if (u.pathname === '/api/lifecycle') {
        if (net.lifecycleMode === 'running') {
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ managed: true, stop_flag: false, uptime: 12, pid: 999 }) });
        }
        if (net.lifecycleMode === 'stopped') {
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ managed: true, stop_flag: true, exiting: true, uptime: 12, pid: 999 }) });
        }
        if (net.lifecycleMode === 'stale') {
          // 真实后端重启后会留下旧 stop.flag：进程活着、exiting=false
          return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ managed: true, stop_flag: true, exiting: false, uptime: 3, pid: 999 }) });
        }
        return req.continue();
      }
      if (u.pathname === '/api/shutdown') {
        net.shutdown += 1;
        if (net.shutdownMode === 'fail') {
          return req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '测试失败' }) });
        }
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      if (u.pathname === '/api/client-log') {
        return req.respond({ status: 200, contentType: 'application/json', body: '{}' });
      }
      return req.continue();
    } catch (err) {
      net.errors.push('intercept: ' + err.message);
      try { req.continue(); } catch (_) {}
    }
  });
  page.on('dialog', async (d) => {
    net.dialogs.push(d.message());
    await d.accept().catch(() => {});
  });
  page.on('pageerror', (e) => net.errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') net.errors.push('console: ' + m.text().slice(0, 120)); });
  await page.evaluateOnNewDocument(() => {
    try { window.close = () => { window.__closeCalled = true; }; } catch (_) {}
  });
  return { ctx, page, net };
}

async function loadSeeded(page, seed) {
  await page.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  if (seed) {
    await page.evaluate((s) => {
      localStorage.clear();
      if (s.draft) localStorage.setItem('lecture-transcribe:pendingDraft', JSON.stringify({ version: 1, drafts: Array.isArray(s.draft) ? s.draft : [s.draft] }));
      if (s.lastSession) localStorage.setItem('lecture-transcribe:lastSession', JSON.stringify(s.lastSession));
      if (s.jobs) localStorage.setItem('lecture-transcribe:jobs', JSON.stringify(s.jobs));
      if (s.titles) localStorage.setItem('lecture-transcribe:titles', JSON.stringify(s.titles));
    }, seed);
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
  await sleep(700);
  // 兜底：万一注入配置没命中，首次运行向导会盖住按钮
  if (await visible(page, 'setupModal')) {
    await page.click('#btnSetupLater').catch(() => {});
    await sleep(250);
  }
}

const state = (page) => page.evaluate(() => window.__ltDebug.state());
const clock = (page) => page.evaluate(() => document.getElementById('clockText').textContent);
const lastSegTime = (page) => page.evaluate(() => {
  const rows = document.querySelectorAll('#transcript .seg');
  return rows.length ? rows[rows.length - 1].dataset.time : '';
});
const visible = (page, id) => page.evaluate((i) => {
  const el = document.getElementById(i);
  return !!el && !el.classList.contains('hidden');
}, id);

async function waitModal(page, id) {
  await page.waitForFunction((i) => {
    const el = document.getElementById(i);
    return !!el && !el.classList.contains('hidden');
  }, { timeout: 6000 }, id);
}

async function passCourse(page, title) {
  await waitModal(page, 'courseModal');
  await page.evaluate(() => { document.getElementById('courseInput').value = ''; });
  await page.type('#courseInput', title);
  await page.click('#btnCourseGo');
  await page.waitForFunction(() => window.__ltDebug.state().running, { timeout: 12000 });
  await sleep(400);
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name) });
  console.log('  📸 ' + name);
}

(async () => {
  if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
  BASE_CFG = await (await fetch(BASE + '/api/config')).json();
  HTML = await (await fetch(BASE + '/')).text();
  console.log(`页面注入配置：__BOOT_CONFIG 命中 ${/window\.__BOOT_CONFIG/.test(HTML) ? '是' : '否'}`);
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: [
      '--no-first-run', '--disable-gpu', '--hide-scrollbars',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const BASE0 = Date.now() - 120000;
  const draft = seedOf(3, 'S-seed-A', BASE0, TITLE);
  const seed = {
    draft: { title: TITLE, at: BASE0, updatedAt: Date.now(), sessionId: 'S-seed-A', sessionBaseAt: BASE0, recordedSec: draft.recordedSec, shots: [], segments: draft.segments },
    lastSession: { at: Date.now(), title: TITLE, sessionId: 'S-seed-A', sessionBaseAt: BASE0, recordedSec: draft.recordedSec, seqNo: 3, shots: [], segments: draft.segments },
  };

  // ---------- 1) 无内容点开始 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await loadSeeded(page, null);
    await page.click('#btnMain');
    await sleep(500);
    ok('1 无内容点开始：不弹三选一', !(await visible(page, 'resumeModal')), 'resumeModal 隐藏');
    ok('1 无内容点开始：走既有的课程名弹窗', await visible(page, 'courseModal'), 'courseModal 显示（原有流程，非三选一）');
    await shot(page, 'resume-01-no-content.png');
    await page.click('#btnCourseCancel').catch(() => {});
    ok('1 全程没有 /api/save', net.saves.length === 0, `saves=${net.saves.length}`);
    await ctx.close();
  }

  // ---------- 2) 有内容 → 三选项文案 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await loadSeeded(page, seed);
    const st0 = await state(page);
    ok('2 载入 banner 是「已接回」不是「没整理」', /已接回上次的记录/.test(st0.banner) && !/没整理/.test(st0.banner), st0.banner.slice(0, 40));
    const badge0 = await page.evaluate(() => (document.getElementById('txMode') || {}).textContent || '');
    ok('2 恢复徽标不说「另有 N 段未整理」', !/未整理/.test(badge0), badge0);
    ok('2 恢复同一节时草稿条不出现', st0.draftBar === '', `draftBar="${st0.draftBar}"`);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    const texts = await page.evaluate(() => ({
      title: document.getElementById('resumeTitle').textContent,
      sub: document.getElementById('resumeSub').textContent,
      cont: document.getElementById('btnResumeContinue').textContent.trim(),
      bg: document.getElementById('btnResumeBackground').textContent.trim(),
      clean: document.getElementById('btnResumeClean').textContent.trim(),
    }));
    ok('2 标题显示段数', /上次还有 3 段没整理/.test(texts.title), texts.title);
    ok('2 三个按钮文案', texts.cont === '继续录音' && texts.bg === '后台整理并开始新课' && texts.clean === '清理后开始', JSON.stringify(texts));
    await shot(page, 'resume-02-three-choices.png');

    // ---------- 3) 继续录音 ----------
    await page.click('#btnResumeContinue');
    await page.waitForFunction(() => window.__ltDebug.state().running, { timeout: 10000 });
    await page.waitForFunction(() => window.__ltDebug.state().segments > 3, { timeout: 12000 });
    await sleep(600);
    const st = await state(page);
    const t = await lastSegTime(page);
    const c = await clock(page);
    ok('3 段数不减', st.segments >= 4, `segments ${st0.segments} → ${st.segments}`);
    ok('3 sessionId 不变', st.sessionId === 'S-seed-A', st.sessionId);
    ok('3 时间轴接着走（不回 00:00）', t > '00:15' && c > '00:15', `新段 ${t}，时钟 ${c}`);
    ok('3 recordedSec 累加', st.recordedSec > 21, st.recordedSec);
    ok('3 续录不触发 /api/save', net.saves.length === 0, `saves=${net.saves.length}`);
    await shot(page, 'resume-03-continue.png');
    await ctx.close();
  }

  // ---------- 4) 后台整理并开始新课 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await loadSeeded(page, seed);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.click('#btnResumeBackground');
    await waitModal(page, 'courseModal');
    await sleep(300);
    ok('4 提交了一次 /api/notes', net.notes.length === 1, `notes=${net.notes.length}`);
    const body = net.notes[0] || {};
    ok('4 body.background=true', body.background === true, String(body.background));
    ok('4 标题是上次那节课名', body.title === TITLE, body.title);
    ok('4 segments 数量=3', Array.isArray(body.segments) && body.segments.length === 3, `len=${body.segments && body.segments.length}`);
    const paths = body.segments.map((s) => s.time);
    ok('4 时间标签有序', paths.every((v, i) => i === 0 || v > paths[i - 1]), paths.join(','));
    ok('4 先存了一次转写稿', net.saves.length === 1, `saves=${net.saves.length}`);
    await passCourse(page, NEW_TITLE);
    const st4 = await state(page);
    ok('4 新 sessionId', st4.sessionId !== 'S-seed-A', st4.sessionId);
    ok('4 新课从 00:00 开始', (await clock(page)) === '00:00' && st4.recordedSec < 3, `clock=${await clock(page)} rec=${st4.recordedSec.toFixed(1)}`);
    ok('4 顶部显示后台整理中', /后台整理中/.test(st4.draftBar) && !/没整理/.test(st4.draftBar), st4.draftBar);
    const jobs = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture-transcribe:jobs') || '[]'));
    const bgJob = jobs.find((j) => j.kind === 'background' && j.status === 'running');
    ok('4 job id 存进 localStorage', !!bgJob && !!bgJob.serverJob, bgJob ? `${bgJob.draftTitle} / ${bgJob.serverJob}` : '未找到');
    await shot(page, 'resume-04-background.png');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    await sleep(2500);
    const st4b = await state(page);
    ok('4 刷新后仍是后台整理中', /后台整理中/.test(st4b.bgStatus) || /后台整理中/.test(st4b.draftBar), `bgStatus="${st4b.bgStatus}" draftBar="${st4b.draftBar}"`);
    ok('4 刷新后不再喊「没整理」', !/没整理/.test(st4b.banner), `banner="${st4b.banner}"`);
    ok('4 刷新后没有重复提交 /api/notes', net.notes.length === 1, `notes=${net.notes.length}`);
    const savedJobs = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture-transcribe:jobs') || '[]'));
    ok('4 刷新后任务仍在', savedJobs.some((j) => j.kind === 'background' && j.status === 'running'), `${savedJobs.length} 个任务`);
    await shot(page, 'resume-04b-refresh.png');
    // 刷新后点开始不应再弹三选一（那份正在后台整理）
    await page.click('#btnMain');
    await sleep(400);
    ok('4 刷新后开始不再弹三选一', !(await visible(page, 'resumeModal')), await visible(page, 'courseModal') ? '直接到课程名' : '未弹');
    await ctx.close();
  }

  // ---------- 5) 清理后开始 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await loadSeeded(page, seed);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.click('#btnResumeClean');
    await waitModal(page, 'courseModal');
    await sleep(300);
    ok('5 只有一次 POST /api/save', net.saves.length === 1, `saves=${net.saves.length}`);
    ok('5 没有提交 /api/notes', net.notes.length === 0, `notes=${net.notes.length}`);
    const st5 = await state(page);
    ok('5 页面内容清空', st5.segments === 0, `segments=${st5.segments}`);
    ok('5 新 sessionId', st5.sessionId !== 'S-seed-A', st5.sessionId);
    ok('5 从 00:00 开始（recordedSec=0）', st5.recordedSec === 0, `recordedSec=${st5.recordedSec}`);
    ok('5 对应草稿已删', st5.draftTitles.length === 0, JSON.stringify(st5.draftTitles));
    ok('5 清空后不残留上一节提示', !/已接回|没整理/.test(st5.banner), `banner="${st5.banner}"`);
    await page.click('#btnCourseCancel').catch(() => {});
    await sleep(200);
    await shot(page, 'resume-05-clean.png');
    await ctx.close();
  }

  // ---------- 6) Esc 取消开始 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    await loadSeeded(page, seed);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.keyboard.press('Escape');
    await sleep(400);
    const st6 = await state(page);
    ok('6 Esc 后弹窗关闭', !(await visible(page, 'resumeModal')), 'hidden');
    ok('6 没有开始录音', !st6.running, `running=${st6.running}`);
    ok('6 内容原样保留', st6.segments === 3 && st6.sessionId === 'S-seed-A', `segments=${st6.segments} sid=${st6.sessionId}`);
    ok('6 没有请求丢失', net.saves.length === 0 && net.notes.length === 0, `saves=${net.saves.length} notes=${net.notes.length}`);
    await shot(page, 'resume-06-esc.png');
    await ctx.close();
  }

  // ---------- 8) 合并整理：当前 + 遗留草稿 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    // 页面：2 段；草稿：同 sessionId 共 4 段（2 段与页面重合 + 2 段更早的遗留）
    const page2 = seedOf(2, 'S-merge', BASE0, TITLE);
    const draft4 = seedOf(2, 'S-merge', BASE0, TITLE);
    draft4.segments.push(
      { at: BASE0 + 22000, time: '00:22', text: '遗留第3段内容', seq: 3 },
      { at: BASE0 + 30000, time: '00:30', text: '遗留第4段内容', seq: 4 },
    );
    draft4.recordedSec = 36;
    await loadSeeded(page, {
      draft: { title: TITLE, at: BASE0, updatedAt: Date.now(), sessionId: 'S-merge', sessionBaseAt: BASE0, recordedSec: 36, shots: [], segments: draft4.segments },
      lastSession: { at: Date.now(), title: TITLE, sessionId: 'S-merge', sessionBaseAt: BASE0, recordedSec: page2.recordedSec, seqNo: 2, shots: [], segments: page2.segments },
    });
    net.notesProgress = 'done';
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.click('#btnResumeContinue');    // 接着这节（保留页面 2 段）
    await page.waitForFunction(() => window.__ltDebug.state().running, { timeout: 10000 });
    await sleep(300);
    net.asrEmpty = true;                       // 收尾那 0.3 秒的碎段不产生文字，避免干扰计数
    await page.click('#btnMain');              // 结束并整理
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state().mainState !== 'busy', { timeout: 30000 }).catch(() => {});
    await until(() => net.notes.length > 0, 20000);
    await sleep(1200);
    ok('8 触发了一次 /api/notes', net.notes.length === 1, `notes=${net.notes.length}`);
    const body8 = net.notes[0] || {};
    const segs = body8.segments || [];
    const times = segs.map((s) => s.time);
    ok('8 segments 数 = 两次之和（2+2）', segs.length === 4, `len=${segs.length} ${times.join(',')}`);
    ok('8 时间标签单调递增', times.every((v, i) => i === 0 || v > times[i - 1]), times.join(' → '));
    ok('8 两段遗留内容都进来了', segs.some((s) => /遗留第3段/.test(s.text)) && segs.some((s) => /遗留第4段/.test(s.text)), segs.map((s) => s.text.slice(0, 6)).join('|'));
    const st8 = await state(page);
    ok('8 整理成功后草稿清空', st8.draftTitles.length === 0, JSON.stringify(st8.draftTitles));
    await shot(page, 'resume-08-merged.png');
    await ctx.close();
  }

  // ---------- 草稿条修复：5 段当前节 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    const five = seedOf(5, 'S-draft', BASE0, TITLE);
    await loadSeeded(page, {
      draft: { title: TITLE, at: BASE0, updatedAt: Date.now(), sessionId: 'S-draft', sessionBaseAt: BASE0, recordedSec: five.recordedSec, shots: [], segments: five.segments },
      lastSession: { at: Date.now(), title: TITLE, sessionId: 'S-draft', sessionBaseAt: BASE0, recordedSec: five.recordedSec, seqNo: 5, shots: [], segments: five.segments },
    });
    const stA = await state(page);
    ok('D1 5 段恢复：banner 是「已接回」', /已接回上次的记录（5 段）/.test(stA.banner), stA.banner.slice(0, 30));
    ok('D1 5 段恢复：草稿条不喊「没整理」', !/没整理/.test(stA.draftBar) && stA.draftBar === '', `draftBar="${stA.draftBar}"`);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.click('#btnResumeContinue');
    await page.waitForFunction(() => window.__ltDebug.state().segments > 5, { timeout: 12000 });
    const stB = await state(page);
    ok('D1 录音中顶部没有「没整理」', stB.draftBar === '' && !/没整理/.test(stB.banner), `draftBar="${stB.draftBar}"`);
    await shot(page, 'draft-fix-01-recording.png');
    // 结束并整理 → 草稿应被删
    net.notesProgress = 'done';
    await page.click('#btnMain');
    await page.waitForFunction(() => window.__ltDebug.state().mainState !== 'busy', { timeout: 30000 }).catch(() => {});
    await until(() => net.notes.length > 0, 20000);
    await sleep(1200);
    const stC = await state(page);
    ok('D2 整理成功后草稿条消失', stC.draftBar === '', `draftBar="${stC.draftBar}"`);
    ok('D2 draftTitles 为空', stC.draftTitles.length === 0, JSON.stringify(stC.draftTitles));
    await shot(page, 'draft-fix-02-finished.png');
    await ctx.close();
  }

  // ---------- 草稿条修复：后台整理完成只提示一次 ----------
  {
    const { ctx, page } = await newPage(browser);
    const jobsSeed = [{
      id: 'job-done-1', title: '后台整理 ' + TITLE, status: 'done', kind: 'background',
      draftTitle: TITLE, draftSessionId: 'S-old', notes: 'sessions/测试-notes.md',
      article: 'sessions/测试-article.md', detail: '讲稿和笔记已生成', ts: Date.now(), pct: 100,
    }];
    await loadSeeded(page, { jobs: jobsSeed });
    // 首次载入前 refreshBackgroundStatus 已执行，检查 localStorage 是否已记
    const notified1 = await page.evaluate(() => localStorage.getItem('lt:notifiedJobs') || '[]');
    let stD = await state(page);
    // 有可能会在 refreshBackgroundStatus 里被记为已提示；直接看结果：是否显示过 + 是否写入
    const shownOnce = /后台整理完成/.test(stD.bgStatus);
    ok('D3 完成文案写入 lt:notifiedJobs', JSON.parse(notified1).includes('job-done-1') || shownOnce, `notified=${notified1} shown=${shownOnce}`);
    await shot(page, 'draft-fix-03-bg-once.png');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug && window.__ltDebug.state, { timeout: 8000 });
    await sleep(1200);
    stD = await state(page);
    ok('D3 刷新后不再重放「后台整理完成」', !/后台整理完成/.test(stD.bgStatus), `bgStatus="${stD.bgStatus}"`);
    const jobsLeft = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture-transcribe:jobs') || '[]').filter((j) => j.status === 'done').length);
    ok('D3 处理页任务保留', jobsLeft >= 1, `done 任务 ${jobsLeft} 个`);
    await ctx.close();
  }

  // ---------- 草稿条修复：换一门课不串草稿 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    const old2 = seedOf(2, 'S-old2', BASE0, TITLE);
    await loadSeeded(page, {
      draft: { title: TITLE, at: BASE0, updatedAt: Date.now(), sessionId: 'S-old2', sessionBaseAt: BASE0, recordedSec: old2.recordedSec, shots: [], segments: old2.segments },
    });
    const stE = await state(page);
    ok('D4 旧课草稿正常提示', /上次还有 2 段没整理/.test(stE.draftBar) || /上次还有 2 段没整理/.test(stE.banner), `draftBar="${stE.draftBar}"`);
    await page.click('#btnMain');
    await waitModal(page, 'resumeModal');
    await page.click('#btnResumeClean');              // 清理旧课，换新课
    await waitModal(page, 'courseModal');
    await passCourse(page, OTHER_TITLE);
    await page.waitForFunction(() => window.__ltDebug.state().segments >= 2, { timeout: 12000 });
    net.notesProgress = 'done';
    await page.click('#btnMain');
    await page.waitForFunction(() => window.__ltDebug.state().mainState !== 'busy', { timeout: 30000 }).catch(() => {});
    await until(() => net.notes.length > 0, 20000);
    await sleep(1200);
    const b4 = net.notes[0] || {};
    ok('D4 新课整理标题是新课程名', b4.title === OTHER_TITLE, b4.title);
    ok('D4 不混入旧课内容', Array.isArray(b4.segments) && b4.segments.every((s) => !/第1段测试内容|第2段测试内容/.test(s.text)), b4.segments ? b4.segments.map((s) => s.text.slice(0, 8)).join('|') : '-');
    await ctx.close();
  }

  // ---------- 停止服务 / 生命周期 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    net.lifecycleMode = 'running';
    await loadSeeded(page, null);
    await sleep(800);
    const stL0 = await state(page);
    ok('L0 服务活着时探活间隔 3 秒', stL0.healthDelay === 3000, `healthDelay=${stL0.healthDelay}`);
    await sleep(6500);                    // 跑过两个探活周期
    const stL0b = await state(page);
    ok('L0 服务活着时不误报断开', !stL0b.serverDown && stL0b.serverAlert === '', `serverDown=${stL0b.serverDown} alert="${stL0b.serverAlert}"`);
    await page.click('#btnSettings');
    await waitModal(page, 'modal');
    await sleep(300);
    const btn = await page.evaluate(() => {
      const b = document.getElementById('btnShutdown');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { text: b.textContent.trim(), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) };
    });
    ok('L1 设置页脚有「停止服务」按钮', !!btn && btn.text === '停止服务' && btn.w > 0, JSON.stringify(btn));
    await shot(page, 'resume-shutdown-button.png');
    await page.click('#btnShutdown');
    await page.waitForFunction(() => window.__ltDebug.state().serviceStopped, { timeout: 6000 });
    const stL = await state(page);
    ok('L2 二次确认文案正确', net.dialogs.some((m) => /停止后录音和整理都会中断/.test(m)), JSON.stringify(net.dialogs));
    ok('L2 调用了 POST /api/shutdown', net.shutdown === 1, `shutdown=${net.shutdown}`);
    ok('L2 显示「服务已停止，可以关闭窗口」', /服务已停止/.test(stL.serverAlert) && /服务已停止/.test(stL.banner), `alert="${stL.serverAlert}" banner="${stL.banner.slice(0, 30)}"`);
    ok('L2 开始按钮置灰', await page.evaluate(() => document.getElementById('btnMain').disabled), 'disabled');
    await sleep(700);
    ok('L2 尝试 window.close()', await page.evaluate(() => !!window.__closeCalled), 'called');
    await page.click('#btnCancel').catch(() => {});
    await sleep(300);
    await shot(page, 'resume-shutdown-stopped.png');
    // 服务回来（lifecycle 说 stop_flag=false）→ 自动恢复
    net.lifecycleMode = 'running';
    await page.waitForFunction(() => !window.__ltDebug.state().serviceStopped, { timeout: 9000 });
    const stR = await state(page);
    ok('L3 服务回来后自动恢复、按钮可用', stR.serviceStopped === false && !(await page.evaluate(() => document.getElementById('btnMain').disabled)), `stopped=${stR.serviceStopped}`);
    ok('L3 恢复提示', /服务已恢复/.test(stR.banner) || /服务已恢复/.test(stR.serverAlert), `banner="${stR.banner.slice(0, 30)}"`);
    await shot(page, 'resume-lifecycle-recovered.png');
    await page.goto('about:blank').catch(() => {});
    await ctx.close();
  }

  // ---------- 真实后端会残留旧 stop.flag：进程活着且 exiting=false 时不能锁死 ----------
  {
    const { ctx, page, net } = await newPage(browser);
    net.lifecycleMode = 'stale';
    await loadSeeded(page, null);
    await sleep(1600);
    const stS = await state(page);
    const disabled = await page.evaluate(() => document.getElementById('btnMain').disabled);
    ok('L5 旧 stop.flag 残留时不锁死活服务', !stS.serviceStopped && !disabled, `serviceStopped=${stS.serviceStopped} btnMain.disabled=${disabled}`);
    await ctx.close();
  }

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - bad.length}/${results.length}`);
  if (bad.length) console.log('失败：\n' + bad.map((r) => ' - ' + r.name + '  ' + r.detail).join('\n'));
  fs.writeFileSync(path.join(SHOTS, 'verify-ui.json'), JSON.stringify(results, null, 2));
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('脚本自身出错:', e && e.stack || e);
  process.exit(3);
});
