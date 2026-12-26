// Run against the local synthetic fixture with puppeteer-core on NODE_PATH.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const base = process.argv[2] || 'http://127.0.0.1:8899';
assert.match(base, /^http:\/\/127\.0\.0\.1:889[89]$/);
const screenshotDir = process.argv[3] || path.resolve(__dirname, '../shots');
const sessionKey = 'lecture-transcribe:lastSession';
const draftKey = 'lecture-transcribe:pendingDraft';
const origin = Date.now() - 12000;
const lesson = {
  title: '假课程 A', sessionId: 'synthetic-a', sessionBaseAt: origin, recordedSec: 9.375, seqNo: 2,
  segments: [
    { seq: 1, at: origin + 2000, time: '00:02', text: '假字幕一' },
    { seq: 2, at: origin + 10000, time: '00:10', text: '假字幕二' },
  ],
};
const literal = '  <img src=x onerror="window.annotationInjected=true">\n[00:09] 假装成字幕\n  最后一行  ';
const annotation = { id: 'synthetic-annotation', offsetMs: 9375, text: literal };
const draft = { ...lesson, segments: [], annotations: [annotation], updatedAt: Date.now() };
const restored = { ...lesson, annotations: [annotation] };

async function main() {
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true,
    args: ['--no-first-run', '--disable-gpu', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  let failures = 0;
  const test = async (name, seed, run) => {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewport({ width: 1440, height: 900 });
    await page.evaluateOnNewDocument((data, sessionKey, draftKey) => {
      if (!sessionStorage.getItem('synthetic-seeded')) {
        if (data.session) localStorage.setItem(sessionKey, JSON.stringify(data.session));
        if (data.drafts) localStorage.setItem(draftKey, JSON.stringify({ version: 1, drafts: data.drafts }));
        sessionStorage.setItem('synthetic-seeded', '1');
      }
      const original = window.fetch.bind(window);
      window.annotationRequests = [];
      window.fetch = async (input, options) => {
        const url = String(input);
        if (data.silent && url.startsWith('/api/transcribe?')) return Response.json({ text: '' });
        if (['/api/save', '/api/notes'].includes(url) && options?.method === 'POST') {
          window.annotationRequests.push({ url, ...JSON.parse(options.body) });
        }
        const response = await original(input, options);
        if (url === '/api/save' && window.holdAnnotationSave) {
          await new Promise((resolve) => { window.releaseAnnotationSave = resolve; });
        }
        return response;
      };
    }, seed, sessionKey, draftKey);
    try {
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      await run(page);
      assert.deepEqual(errors, []);
      console.log('PASS ' + name);
    } catch (error) {
      failures += 1;
      console.error('FAIL ' + name + '\n' + error.stack);
      console.error('Browser state:', await page.evaluate(() => window.__ltDebug?.state()), errors);
    } finally {
      await context.close();
    }
  };
  const visible = (page, selector) => page.waitForSelector(selector, { visible: true, timeout: 4000 });
  const stored = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), sessionKey);
  const setText = (page, text) => page.$eval('#annotationText', (node, value) => {
    node.value = value;
    node.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
  const requests = (page, url) => page.evaluate((endpoint) => window.annotationRequests.filter((item) => item.url === endpoint), url);
  const waitRequest = (page, url, n = 1) => page.waitForFunction((endpoint, count) =>
    window.annotationRequests.filter((item) => item.url === endpoint).length >= count, { timeout: 10000 }, url, n);
  const waitJob = (page) => page.waitForFunction(() =>
    JSON.parse(localStorage.getItem('lecture-transcribe:jobs') || '[]')[0]?.status === 'done', { timeout: 20000 });
  const provider = async (page) => {
    const calls = await page.evaluate(async () => (await (await fetch('/__annotation_test/requests')).json()).requests);
    assert.ok(Array.isArray(calls), 'synthetic provider request log must be available');
    return calls;
  };

  try {
    await test('nonmodal CRUD, literal text, millisecond position and refresh', { session: lesson }, async (page) => {
      await visible(page, '#btnAnnotation');
      await page.focus('#btnAnnotation');
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'annotationText');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'btnAnnotation');
      await page.click('#btnAnnotation');
      await setText(page, literal);
      await page.screenshot({ path: path.join(screenshotDir, 'annotations-editor.png') });
      await page.click('#btnAnnotationSave');
      const rows = await page.$$eval('#transcript > .seg, #transcript > .annotation-row', (nodes) =>
        nodes.map((node) => node.querySelector('.annotation-text, .x').textContent));
      assert.deepEqual(rows, ['假字幕一', literal, '假字幕二']);
      assert.equal(await page.$('.annotation-row img'), null);
      const saved = (await stored(page)).annotations[0];
      assert.deepEqual(saved, { id: saved.id, offsetMs: 9375, text: literal });
      assert.ok(saved.id);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await visible(page, '.annotation-row');
      await page.click('.annotation-edit');
      await setText(page, '  修改后  ');
      await page.click('#btnAnnotationSave');
      assert.deepEqual((await stored(page)).annotations, [{ ...saved, text: '  修改后  ' }]);
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await page.click('#btnTheme');
      await page.click('.annotation-edit');
      assert.equal(await page.$eval('#annotationEditor', (node) => getComputedStyle(node).animationName), 'none');
      await page.keyboard.press('Escape');
      await page.screenshot({ path: path.join(screenshotDir, 'annotations-timeline-dark.png') });
      await page.click('.annotation-delete');
      assert.deepEqual((await stored(page)).annotations, []);
      await page.reload({ waitUntil: 'domcontentloaded' });
      assert.equal(await page.$('.annotation-row'), null);
    });

    await test('annotation-only draft resumes and saves on stop without cloud', { drafts: [draft], silent: true }, async (page) => {
      const callsBefore = (await provider(page)).length;
      await (await visible(page, '#btnDraftContinue')).click();
      await page.click('#btnResumeContinue');
      await page.waitForFunction(() => document.querySelector('#btnMain').dataset.state === 'recording');
      assert.equal(await page.$eval('.annotation-text', (node) => node.textContent), literal);
      await page.$eval('#btnMain', (node) => node.click());
      await waitRequest(page, '/api/save');
      const [save] = await requests(page, '/api/save');
      assert.equal(save.session, lesson.sessionId);
      assert.deepEqual(save.annotations, [annotation]);
      await waitJob(page);
      assert.deepEqual(await requests(page, '/api/notes'), []);
      assert.equal((await provider(page)).length, callsBefore);
      const source = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture-transcribe:jobs'))[0].transcript);
      const action = '[data-regen="' + encodeURIComponent(source) + '"]';
      await visible(page, action);
      await page.evaluate((selector) => document.querySelector(selector).click(), action);
      await page.waitForFunction(() => document.querySelector('#bannerText').textContent.includes('没有可整理的转写内容'),
        { timeout: 3000 });
      assert.deepEqual(await requests(page, '/api/notes'), []);
    });

    await test('draft-only manual notes forwards the recovered annotation', {
      drafts: [{ ...draft, segments: lesson.segments }],
    }, async (page) => {
      await (await visible(page, '#btnDraftOrganize')).click();
      await waitRequest(page, '/api/notes');
      const [notes] = await requests(page, '/api/notes');
      assert.deepEqual(notes.segments.map(({ text }) => text), ['假字幕一', '假字幕二']);
      assert.deepEqual(notes.annotations, [annotation]);
      await waitJob(page);
    });

    await test('annotation-only draft saves locally from both recovery actions', { drafts: [draft] }, async (page) => {
      await (await visible(page, '#btnDraftOrganize')).click();
      await waitRequest(page, '/api/save');
      await page.waitForFunction(() => document.querySelector('#bannerText').textContent.includes('批注已存入转写稿'));
      assert.deepEqual((await requests(page, '/api/save'))[0].annotations, [annotation]);
      assert.deepEqual(await requests(page, '/api/notes'), []);
      await page.click('.annotation-edit');
      await setText(page, '纯批注修改');
      await page.click('#btnAnnotationSave');
      await page.click('#btnMain');
      await page.click('#btnResumeBackground');
      await visible(page, '#btnCourseGo');
      assert.deepEqual((await requests(page, '/api/save'))[1].annotations, [{ ...annotation, text: '纯批注修改' }]);
      assert.deepEqual(await requests(page, '/api/notes'), []);
    });

    await test('switching lessons keeps the old snapshot out of the new lesson', { session: restored }, async (page) => {
      await page.click('#btnMain');
      await page.click('#btnResumeBackground');
      await waitRequest(page, '/api/notes');
      assert.deepEqual((await requests(page, '/api/save'))[0].annotations, [annotation]);
      assert.deepEqual((await requests(page, '/api/notes'))[0].annotations, [annotation]);
      await (await visible(page, '#btnCourseGo')).click();
      await page.waitForFunction(() => document.querySelector('#btnMain').dataset.state === 'recording');
      assert.equal(await page.$('.annotation-row'), null);
      await page.click('#btnAnnotation');
      await setText(page, '假课程 B 批注');
      await page.click('#btnAnnotationSave');
      assert.deepEqual((await stored(page)).annotations.map(({ text }) => text), ['假课程 B 批注']);
      await waitJob(page);
    });

    await test('late stop acknowledgement preserves the next lesson and the opening timestamp', {
      drafts: [{ ...draft, segments: lesson.segments }], silent: true,
    }, async (page) => {
      await (await visible(page, '#btnDraftContinue')).click();
      await page.click('#btnResumeContinue');
      await page.waitForFunction(() => window.__ltDebug.state().running);
      const resumedAt = await page.evaluate(() => window.__ltDebug.state().recordedSec);
      await page.waitForFunction((t) => window.__ltDebug.state().recordedSec > t + 1.6, {}, resumedAt);
      await page.evaluate(() => { window.holdAnnotationSave = true; });
      await page.$eval('#btnMain', (node) => node.click());
      await page.waitForFunction(() => typeof window.releaseAnnotationSave === 'function');
      await page.$eval('#btnMain', (node) => node.click());
      await (await visible(page, '#btnCourseGo')).click();
      await page.waitForFunction(() => window.__ltDebug.state().running);
      const before = await page.evaluate(() => window.__ltDebug.state().recordedSec);
      await page.click('#btnAnnotation');
      const after = await page.evaluate(() => window.__ltDebug.state().recordedSec);
      await page.waitForFunction((t) => window.__ltDebug.state().recordedSec > t + 0.5, {}, after);
      await setText(page, '新一节的独立批注');
      await page.click('#btnAnnotationSave');
      const next = await stored(page);
      assert.notEqual(next.sessionId, lesson.sessionId);
      assert.equal(next.annotations.length, 1);
      assert.ok(next.annotations[0].offsetMs >= Math.round(before * 1000));
      assert.ok(next.annotations[0].offsetMs <= Math.round(after * 1000));
      await page.evaluate(() => window.releaseAnnotationSave());
      await waitRequest(page, '/api/notes');
      await waitJob(page);
      assert.deepEqual((await requests(page, '/api/save'))[0].annotations, [annotation]);
      assert.deepEqual((await requests(page, '/api/notes'))[0].annotations, [annotation]);
      assert.deepEqual((await stored(page)).annotations, next.annotations);
      assert.equal(await page.evaluate(() => window.__ltDebug.state().pageCurated), false);
    });

    await test('repeated history regeneration excludes timecode-shaped annotation text from cloud', {
      session: { ...restored, title: '假课程历史伪装', sessionId: 'synthetic-history' },
    }, async (page) => {
      const callsBefore = (await provider(page)).length;
      await page.click('#btnMain');
      await page.click('#btnResumeClean');
      await (await visible(page, '#btnCourseCancel')).click();
      const saved = (await requests(page, '/api/save'))[0];
      assert.deepEqual(saved.annotations, [annotation]);
      await page.click('#railJobs');
      await visible(page, '[data-regen]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-regen]')].some((node) =>
        decodeURIComponent(node.dataset.regen).includes('假课程历史伪装')));
      const encodedPath = await page.$$eval('[data-regen]', (nodes) => nodes.find((node) =>
        decodeURIComponent(node.dataset.regen).includes('假课程历史伪装')).dataset.regen);
      const regenerate = () => page.evaluate((encoded) => {
        document.querySelector('[data-regen="' + encoded + '"]').click();
      }, encodedPath);
      const waitRegenComplete = () => page.waitForFunction(() =>
        document.querySelector('#bannerText').textContent.includes('已重新整理完成'));
      await regenerate();
      await waitRequest(page, '/api/notes');
      await waitRegenComplete();
      await regenerate();
      await waitRequest(page, '/api/notes', 2);
      await waitRegenComplete();
      for (const { url, ...payload } of await requests(page, '/api/notes')) {
        assert.deepEqual(Object.keys(payload).sort(), ['background', 'job', 'source']);
        assert.equal(payload.source, decodeURIComponent(encodedPath));
      }
      const calls = (await provider(page)).slice(callsBefore);
      assert.equal(calls.length, 2);
      for (const call of calls) {
        const prompt = JSON.stringify(call);
        assert.match(prompt, /假字幕一/);
        assert.doesNotMatch(prompt, /假装成字幕|annotationInjected|最后一行/);
      }
    });
  } finally {
    await browser.close();
  }
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
