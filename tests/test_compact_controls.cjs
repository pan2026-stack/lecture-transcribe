const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium, expect } = require('playwright/test');

const base = 'http://127.0.0.1:8899';
const root = path.resolve(__dirname, '..');
const shots = path.join(root, 'shots');
const viewports = [
  { width: 900, height: 1000 },
  { width: 960, height: 720 },
  { width: 1440, height: 900 },
];
const railButtons = [
  '#railLog', '#railJobs', '#btnCamera', '#btnScreenShot',
  '#btnPhoneImage', '#btnSettings', '#btnTheme',
];
const transcriptControls = ['#btnAnnotation', '#btnCopy', '#chkFollow', '#connAsr', '#connNotes'];

async function fixture(context) {
  const notesRequests = [];
  let recoverAttempts = 0;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (/^(?:index\.html|app\.js|style\.css|app\.ico|emotion-ball\/js\/(?:rings|emotions|ball|engine)\.js)$/.test(file)) {
      return route.fulfill({ path: path.join(root, file) });
    }
    if (url.pathname === '/seed') return route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title>' });
    switch (url.pathname) {
      case '/api/config':
        return route.fulfill({ json: { has_key: true, has_notes_key: true, asr_mode: 'cloud', segment_seconds: 2 } });
      case '/api/health':
        return route.fulfill({ json: { asr: { ok: true }, notes: { ok: true } } });
      case '/api/history':
        return route.fulfill({ json: { items: [] } });
      case '/api/transcribe':
        return route.fulfill({ json: { text: '合成音频转写' } });
      case '/api/transcribe-file':
        recoverAttempts += 1;
        return recoverAttempts === 1
          ? route.fulfill({ status: 503, json: { error: '合成识别服务暂时不可用' } })
          : route.fulfill({ json: { text: '合成补识别转写' } });
      case '/api/save':
        return route.fulfill({ json: { path: 'synthetic-transcript.md' } });
      case '/api/notes':
        notesRequests.push(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true } });
      case '/api/notes-progress':
        return route.fulfill({ json: { stage: 'done', result: { notes: '# 合成课堂笔记', article: '# 合成讲稿' } } });
      default:
        return url.pathname.startsWith('/api/') ? route.fulfill({ json: {} }) : route.abort();
    }
  });
  return { notesRequests, recoverAttempts: () => recoverAttempts };
}

// Check viewport geometry before Playwright has a chance to scroll the control into view.
async function hitTarget(page, selector) {
  return page.locator(selector).evaluate(element => {
    const { top, right, bottom, left, width, height } = element.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return width > 0 && height > 0 && top >= 0 && left >= 0
      && bottom <= innerHeight && right <= innerWidth
      && getComputedStyle(element).opacity !== '0' && element.contains(hit);
  });
}

async function checkTargets(page, selectors, label) {
  const clipped = [];
  for (const selector of selectors) {
    if (!await hitTarget(page, selector)) clipped.push(selector);
  }
  assert.deepEqual(clipped, [], label);
}

async function checkIdle(browser, failures) {
  for (const viewport of viewports) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
    try {
      await fixture(context);
      const page = await context.newPage();
      await page.goto(base);
      await page.waitForFunction(() => window.__ltDebug);
      const size = viewport.width + 'x' + viewport.height;
      const compact = viewport.width <= 980;
      await page.screenshot({ path: path.join(shots, 'compact-' + size + '-idle.png') });
      for (const selector of ['#btnMain', '#btnNotes', '#lcdBox', ...railButtons, ...transcriptControls]) {
        if (!await hitTarget(page, selector)) failures.push(size + ' clipped or covered: ' + selector);
      }
      for (const selector of ['.stage', '#ballDock', '#kpiGrid', '#weekBars']) {
        const present = await page.locator(selector).isVisible();
        if (present === compact) failures.push(size + ' unexpected visibility: ' + selector);
      }
      if (await hitTarget(page, '#btnPause')) failures.push(size + ' idle pause responds to pointer');
      if (compact && !await page.locator('#btnPause').isHidden()) failures.push(size + ' idle pause occupies space');
      if (!await page.locator('#btnNotes').isDisabled()) failures.push(size + ' idle notes unexpectedly enabled');
      console.log(size + ' idle: ' + (failures.some(failure => failure.startsWith(size)) ? 'FAIL' : 'PASS'));
    } finally {
      await context.close();
    }
  }
}

async function recordingFlow(browser, viewport) {
  const context = await browser.newContext({
    viewport, reducedMotion: 'reduce', permissions: ['microphone'], serviceWorkers: 'block',
  });
  try {
    const { notesRequests } = await fixture(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await checkTargets(page, ['#btnMain'], 'start button is reachable without scrolling');
    await page.locator('#btnMain').click();
    await expect(page.locator('#courseModal')).toBeVisible();
    await page.locator('#courseInput').fill('合成测试课');
    await page.locator('#btnCourseGo').click();
    await expect(page.locator('#btnMain')).toHaveAttribute('data-state', 'recording');
    await page.waitForFunction(() => window.__ltDebug.state().segments > 0);
    await expect(page.locator('#transcript')).toContainText('合成音频转写');
    await checkTargets(page, ['#btnMain', '#btnPause', '#btnNotes', ...railButtons, ...transcriptControls], 'recording controls are reachable');
    await page.locator('#btnPause').click();
    await expect(page.locator('#btnPause')).toHaveAttribute('aria-label', '继续');
    await expect(page.locator('#statusDot')).toHaveClass(/\bpaused\b/);
    assert.equal(await page.evaluate(() => window.__ltDebug.state().paused), true);
    await page.locator('#btnAnnotation').click();
    await checkTargets(page, ['#annotationText', '#btnAnnotationSave', '#btnMain', '#btnPause', '#btnNotes'], 'annotation editor and recording controls coexist');
    const transcript = await page.locator('#transcript').boundingBox();
    assert.ok(transcript.height >= 140, 'annotation editor leaves room for transcript');
    await page.locator('#annotationText').fill('合成测试批注');
    await page.screenshot({ path: path.join(shots, 'compact-' + viewport.width + 'x' + viewport.height + '-paused.png') });
    await page.locator('#btnAnnotationSave').click();
    await expect(page.locator('#transcript')).toContainText('合成测试批注');
    await page.locator('#btnPause').click();
    await expect(page.locator('#btnPause')).toHaveAttribute('aria-label', '暂停');
    assert.equal(await page.evaluate(() => window.__ltDebug.state().paused), false);
    await expect(page.locator('#btnNotes')).toBeEnabled();
    await checkTargets(page, ['#btnNotes'], 'enabled notes button is reachable');
    await page.locator('#btnNotes').click();
    await expect(page.locator('#notesModal')).toBeVisible();
    await expect(page.locator('#notesBody')).toContainText('合成课堂笔记');
    assert.ok(notesRequests[0]?.segments.some(segment => segment.text === '合成音频转写'));
    assert.ok(notesRequests[0]?.annotations.some(annotation => annotation.text === '合成测试批注'));
    assert.deepEqual(errors, []);
    console.log(viewport.width + 'x' + viewport.height + ' PASS start → record → pause → annotation → resume → notes');
  } finally {
    await context.close();
  }
}

async function recoveryFlow(browser) {
  const context = await browser.newContext({
    viewport: viewports[1], reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  try {
    const { recoverAttempts } = await fixture(context);
    const page = await context.newPage();
    await page.goto(base + '/seed');
    await page.evaluate(async () => {
      const now = Date.now();
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('lecture-transcribe:deferred-audio', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('pending', { keyPath: 'key' });
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('pending', 'readwrite');
        transaction.objectStore('pending').put({
          key: 'synthetic:1', session: 'synthetic', seq: 1, title: '合成补识别测试',
          timeLabel: '00:00', sessionBaseAt: now, at: now, queuedAt: now, recordedSec: 2, acknowledged: true,
        });
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
      db.close();
    });
    await page.goto(base);
    await page.waitForFunction(() => window.__ltDebug.state().autoRecoverFails === 1, null, { timeout: 20000 });
    await checkTargets(page, ['#btnRecover', '#btnMain', '#btnNotes', ...transcriptControls], 'recovery and control bar are reachable');
    await page.screenshot({ path: path.join(shots, 'compact-960x720-recovery.png') });
    await page.locator('#btnRecover').click();
    await expect(page.locator('#transcript')).toContainText('合成补识别转写');
    await expect(page.locator('#btnRecover')).toBeHidden();
    assert.equal(recoverAttempts(), 2);
    console.log('960x720 PASS automatic recovery failure → visible manual recovery → transcript');
  } finally {
    await context.close();
  }
}

async function main() {
  await fs.mkdir(shots, { recursive: true });
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    const failures = [];
    await checkIdle(browser, failures);
    assert.deepEqual(failures, [], 'idle layout');
    for (const viewport of viewports) await recordingFlow(browser, viewport);
    await recoveryFlow(browser);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
