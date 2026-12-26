const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const root = path.resolve(__dirname, '..');
const base = 'http://127.0.0.1:8899';
const file = (group, name) => 'C:\\模拟课堂\\' + group + '\\' + name + '.md';
const a = file('第一节', '20260101-010203-同名课课堂笔记讲稿-转写稿-2');
const legacy = file('旧稿', '20260101-010203-同名课');
const b = file('第二节', '20260101-010203-同名课课堂笔记讲稿-转写稿-2');
const note = file('笔记', '课堂笔记-同名课 & 一');
const article = file('讲稿', '20260101-010203-同名课-课堂原文');
const old = file('笔记', '课堂笔记-旧档');
const conflict = file('笔记', '课堂笔记-已覆盖');
const missing = file('笔记', '课堂笔记-无来源');
const noTime = file('笔记', '课堂笔记-没有时间');
const duplicate = file('笔记', '课堂笔记-时间重复');
const denied = file('笔记', '课堂笔记-后端歧义');
const moved = file('笔记', '课堂笔记-旧路径');
const gone = file('旧目录', '20260101-010203-同名课课堂笔记讲稿-转写稿-2');
const annotation = '> ~~~text lecture-annotation 42000 dGVzdA\n> [09:59] 批注字面时间\n> ## 批注假标题\n> ~~~';
const timeline = (label) => '# 同名课\n\n## 转写原文（带时间戳）\n\n' +
  Array.from({ length: 25 }, (_, i) => '[00:' + String(i).padStart(2, '0') + '] ' + label + ' ' + i).join('\n\n') +
  '\n\n' + annotation + '\n\n[00:42–00:49] ' + label + ' 缩并正文\n\n' +
  '[00:52] 重复一\n\n[00:52] 重复二\n\n[01:02:03] 小时正文\n\n## 纯文本（便于复制整理）\n\n[01:00] 纯文本';
const simple = (t) => '# 笔记\n\n## 摘要\n\n点这里 [' + t + ']';
const docs = new Map([
  [a, timeline('第一节')], [legacy, '# 同名课\n\n[01:02:03] 旧版小时正文'], [b, timeline('第二节')],
  [note, '# 同名课\n\n## 摘要\n\n正文 [00:45]，引用 [[00:10]]，代码 ' + String.fromCharCode(96) +
    '[00:44]' + String.fromCharCode(96) + '\n\n## 章节速览\n\n- [00:42] 章节\n\n## 原文\n\n正文\n\n## 相关\n\n正文' + '\n\n正文'.repeat(35)],
  [article, '# 同名课\n\n## 摘要\n\n摘要\n\n## 原文\n\n讲稿引用 [01:02:03]\n\n## 相关\n\n正文'],
  [old, simple('00:10')], [conflict, simple('00:10')], [missing, simple('00:10')],
  [noTime, simple('01:00')], [duplicate, simple('00:52')], [denied, simple('00:10')], [moved, simple('00:10')],
]);

async function main() {
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true, args: ['--no-first-run', '--disable-gpu'],
  });
  try {
    console.log('Browser:', await browser.version());
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await page.setCacheEnabled(false);
    await page.setRequestInterception(true);
    await page.evaluateOnNewDocument(({ a, b, note, old, conflict, missing, denied, moved, gone }) => {
      // Allow delayed mock responses to arrive even after the app aborts their signal.
      const fetchWithSignal = window.fetch.bind(window);
      window.fetch = (url, options) => {
        if (typeof url === 'string' && /^\/api\/(doc|transcript-source)\?/.test(url)) {
          return fetchWithSignal(url, { ...options, signal: undefined });
        }
        return fetchWithSignal(url, options);
      };
      localStorage.setItem('lecture-transcribe:jobs', JSON.stringify([
        { id: 'stale', status: 'done', notes: note, transcript: b },
        { id: 'duplicate', status: 'done', notes: conflict, transcript: b },
        { id: 'denied', status: 'done', notes: denied, transcript: a },
        { id: 'moved', status: 'done', notes: moved, transcript: gone },
      ]));
      localStorage.setItem('lt:docPaths', JSON.stringify({
        's:first': { notes: conflict, transcript: a },
        's:old': { notes: old, transcript: a },
        't:同名课': { notes: missing, transcript: b },
      }));
    }, { a, b, note, old, conflict, missing, denied, moved, gone });

    const errors = [];
    const api = [];
    const delays = new Map();
    const saved = [];
    const generated = [];
    const respond = (req, data, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', async (req) => {
      const url = new URL(req.url());
      if (url.origin !== base) return req.abort();
      const p = url.searchParams.get('path');
      if (url.pathname.startsWith('/api/')) api.push([req.method(), url.pathname, p, url.search]);
      const delay = delays.get(url.pathname + p);
      if (delay) {
        delay.started();
        await delay.response;
      }
      switch (url.pathname) {
        case '/api/config': return respond(req, { has_key: true, has_notes_key: true, asr_mode: 'local', asr_local: {} });
        case '/api/history':
          return respond(req, { items: [...docs.keys()].map((p) => ({
            path: p, name: p.split('\\').pop(),
            kind: (p === legacy || p.includes('转写稿')) ? '转写稿' : p.includes('课堂原文') ? '讲稿' : '笔记',
            mtime: 1, size: 100,
          })) });
        case '/api/transcript-source':
          if (p === article) return respond(req, { path: legacy });
          if ([note, noTime, duplicate].includes(p)) return respond(req, { path: a });
          if (p === denied) return respond(req, { error: '多个来源' }, 409);
          return respond(req, { error: '没有来源' }, 404);
        case '/api/doc':
          return docs.has(p) ? respond(req, { text: docs.get(p) }) : respond(req, { error: '不存在' }, 404);
        case '/api/save': {
          saved.push(JSON.parse(req.postData()));
          return respond(req, { path: a });
        }
        case '/api/notes':
          generated.push(JSON.parse(req.postData()));
          return respond(req, { accepted: true });
        case '/api/notes-progress':
          return respond(req, { stage: 'done', result: { notes_path: note, article_path: article } });
        case '/api/health': return respond(req, { asr: { ok: true }, notes: { ok: true } });
        case '/api/stats': return respond(req, { week: [], today: {} });
      }
      if (url.pathname.startsWith('/api/')) return respond(req, {});
      const asset = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!asset.startsWith(root + path.sep) || !fs.existsSync(asset)) return req.respond({ status: 404 });
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript',
        '.css': 'text/css', '.ico': 'image/x-icon' };
      const isApp = asset === path.join(root, 'app.js');
      let body = fs.readFileSync(asset, isApp ? 'utf8' : undefined);
      if (isApp) {
        // Drive generation entry points with a synthetic session, without touching the microphone.
        const hook = (firstPath, stalePath) => {
          window.runSyntheticGeneration = async (mode) => {
            const title = '同名生成课程';
            const session = 'fixture-' + mode;
            const at = Date.now();
            const line = { seq: 1, at, time: '01:17', text: '模拟生成内容' };
            rememberDocPath('t:' + title, 'transcript', stalePath);
            notesReady = true;
            if (mode === '结束') {
              await finishSession([line], [], {
                title, session, speakers: {}, sessionBaseAt: at, annotations: [], shots: [],
              });
            } else if (mode === '手动') {
              sessionId = session;
              pageTitle = title;
              segments = [line];
              dirty = true;
              await generateNotes({ auto: true });
            } else {
              resumeInfo = { title, session, merged: [line], annotations: [], shots: [] };
              await doResumeBackground();
            }
            return knownTranscriptPath(session) === firstPath;
          };
        };
        body = body.replace(/\}\)\(\);\s*$/, '(' + hook + ')(' + JSON.stringify(a) + ',' +
          JSON.stringify(b) + ');\n})();');
      }
      return req.respond({ status: 200, contentType: types[path.extname(asset)], body });
    });

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => document.querySelector('#railJobs').click());
    const wait = (fn, ...args) => page.waitForFunction(fn, { timeout: 1600 }, ...args);
    const selected = (p) => wait((encodedPath) =>
      document.querySelector('#histList .is-on')?.dataset.path === encodedPath &&
      !!document.querySelector('#jpMain .jp-doc-meta'), encodeURIComponent(p));
    const pick = async (p) => {
      await wait((encodedPath) => [...document.querySelectorAll('#histList [data-path]')]
        .some((row) => row.dataset.path === encodedPath), encodeURIComponent(p));
      await page.evaluate((encodedPath) => [...document.querySelectorAll('#histList [data-path]')]
        .find((row) => row.dataset.path === encodedPath).click(), encodeURIComponent(p));
    };
    const open = async (p) => { await pick(p); await selected(p); };
    const key = async (selector, name = 'Enter') => {
      await page.focus(selector);
      await page.keyboard.press(name);
    };
    const highlight = (text) => wait((expected) => {
      const el = document.querySelector('#jpMain .flash');
      if (!el?.textContent.includes(expected) || document.activeElement !== el) return false;
      const pane = document.querySelector('#jpMain').getBoundingClientRect();
      const header = document.querySelector('#jpMain .jp-doc-head').getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return row.top >= header.bottom && row.bottom <= pane.bottom;
    }, text);
    const status = (message) => wait((value) =>
      document.querySelector('#jpMain [role="status"]')?.textContent.includes(value), message);
    const failures = [];
    const check = async (name, fn) => {
      try { await fn(); console.log('PASS', name); }
      catch (error) { failures.push(name); console.error('FAIL', name, error.message); }
    };

    await check('转写稿正文及右栏定位，覆盖缩并、小时及批注', async () => {
      await open(a);
      const count = api.length;
      await page.click('#jpMain [data-t^="00:42"]');
      await highlight('第一节 缩并正文');
      assert.equal(await page.$('#jpMain pre [data-t], #jpMain [data-t="01:00"]'), null);
      const times = await page.$$eval('#jpRight [data-t]', (items) => items.map((el) => el.dataset.t));
      assert.ok(times.length <= 12 && times.includes('01:02:03') && !times.includes('09:59'));
      await key('#jpRight [data-t="01:02:03"]', 'Space');
      await highlight('小时正文');
      assert.ok(!api.slice(count).some((r) => ['/api/transcript-source', '/api/doc'].includes(r[1])));
    });
    await check('笔记按 URL 编码请求，后端精确映射优先，定位同名课程第一节', async () => {
      await open(note);
      await key('#jpMain [data-t="00:45"]');
      await selected(a);
      await highlight('第一节 缩并正文');
      assert.ok(api.some((r) => r[0] === 'GET' && r[1] === '/api/transcript-source' &&
        r[2] === note && r[3] === '?path=' + encodeURIComponent(note)));
      if (process.env.TIME_ANCHOR_SCREENSHOT) await page.screenshot({ path: process.env.TIME_ANCHOR_SCREENSHOT });
    });
    await check('右栏速览、原文和相关，讲稿正文键盘跳转', async () => {
      await open(note);
      const links = await page.$$('#jpRight [data-head]');
      assert.deepEqual(await Promise.all(links.map((el) => el.evaluate((node) => node.textContent.trim()))),
        ['原文', '相关']);
      await links[0].focus();
      await page.keyboard.press('Space');
      await highlight('原文');
      await links[1].focus();
      await page.keyboard.press('Enter');
      await highlight('相关');
      assert.equal(await page.$('#jpMain code [data-t], #jpMain [data-t="00:10"]'), null);
      await key('#jpRight [data-t="00:42"]');
      await selected(a);
      await highlight('第一节 缩并正文');
      await open(article);
      await key('#jpMain [data-t="01:02:03"]');
      await selected(legacy);
      await highlight('旧版小时正文');
      await open(legacy);
      await key('#jpMain [data-t="01:02:03"]');
      await highlight('旧版小时正文');
    });
    await check('旧档精确反查，歧义、失效和缺失留在当前文档', async () => {
      await open(old);
      await page.click('#jpMain .ts-jump');
      await selected(a);
      await highlight('第一节 10');
      for (const [p, message, loadsSource] of [[conflict, '多个'], [missing, '请先打开'], [moved, '请先打开'],
        [denied, '多个'], [noTime, '找不到', true], [duplicate, '多个', true]]) {
        await open(p);
        const count = api.length;
        await page.click('#jpMain .ts-jump');
        await status(message);
        await selected(p);
        assert.equal(api.slice(count).some((r) => r[1] === '/api/doc'), Boolean(loadsSource));
      }
      assert.equal(await page.$eval('#jobsPanel', (el) => el.classList.contains('hidden')), false);
    });
    await check('并发：旧来源和旧正文响应不会盖掉新选择', async () => {
      for (const [route, p, trigger] of [
        ['/api/transcript-source', note, () => page.click('#jpMain [data-t="00:45"]')],
        ['/api/doc', a, () => pick(a)],
        ['/api/doc', a, () => page.click('#jpMain [data-t="00:45"]')],
      ]) {
        await open(note);
        let release;
        let started;
        const seen = new Promise((resolve) => { started = resolve; });
        const response = new Promise((resolve) => { release = resolve; });
        delays.set(route + p, { started, response });
        const matches = (entry) => {
          const url = new URL(entry.url());
          return url.pathname === route && url.searchParams.get('path') === p;
        };
        const completed = page.waitForResponse(matches, { timeout: 3000 });
        completed.catch(() => {});
        try {
          await trigger();
          await Promise.race([seen, completed]).catch(() => assert.fail('未发出延迟请求 ' + route));
          await open(b);
        } finally {
          delays.delete(route + p);
          release();
        }
        await completed.catch(() => assert.fail('未收到延迟响应 ' + route));
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await selected(b);
        assert.equal(await page.$('#jpMain .flash'), null);
      }
    });
    await check('三条生成入口都提交本次保存的 transcriptSource', async () => {
      for (const mode of ['结束', '手动', '后台']) {
        const count = generated.length;
        assert.equal(await page.evaluate((name) => window.runSyntheticGeneration(name), mode), true);
        const submission = generated[count];
        assert.ok(submission, mode);
        console.log('  POST /api/notes', mode, submission.transcriptSource ?? '(未提交)');
        assert.equal(submission.transcriptSource, a, mode);
        assert.equal(saved.at(-1).session, 'fixture-' + mode);
        assert.equal(submission.segments[0].time, saved.at(-1).segments[0].time);
      }
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, []);
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
