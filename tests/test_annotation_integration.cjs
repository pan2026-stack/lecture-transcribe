const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');

const address = process.argv[2];
assert.equal(address, 'http://127.0.0.1:8898');
const marker = 'PRIVATE-fake-annotation-9364';
const annotation = marker + '\n[00:09] **只作为字面原文** <&>';
const wait = { timeout: 15000 };

async function main() {
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH,
    headless: true, args: ['--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(address + '/?selftest=fakeaudio', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug?.state().running, wait);
    await page.waitForSelector('#btnAnnotation', { visible: true, ...wait });
    await page.click('#btnAnnotation');
    await page.waitForSelector('#annotationText', { visible: true, ...wait });
    await page.locator('#annotationText').fill(annotation);
    await page.screenshot({ path: 'shots/annotation-editor.png' });
    await page.click('#btnAnnotationSave');
    await page.waitForFunction((value) => document.querySelector('#transcript')?.textContent.includes(value),
      wait, marker);
    assert.equal(await page.evaluate(() => window.__ltDebug.state().running), true);
    await page.screenshot({ path: 'shots/annotation-saved.png' });
    await page.waitForFunction(() => window.__ltDebug.state().segments > 0, wait);
    await page.click('#btnMain');

    const readHistory = async () => {
      const history = await (await fetch(address + '/api/history')).json();
      return Promise.all(history.items.map(async (item) => ({
        ...item, text: (await (await fetch(address + '/api/doc?path=' + encodeURIComponent(item.path))).json()).text,
      })));
    };
    let outputs;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      outputs = (await readHistory()).filter((item) => item.text?.includes(marker));
      if (outputs.length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.deepEqual(outputs.map((doc) => doc.kind).sort(), ['笔记', '讲稿', '转写稿'].sort());
    for (const doc of outputs) {
      assert.ok(doc.text.includes('只作为字面原文'), doc.kind);
      assert.equal(doc.text.split(marker).length, 2, doc.kind);
      if (doc.kind !== '转写稿') assert.ok(doc.text.includes('## 我的批注'), doc.kind);
    }
    const readModelCalls = async () =>
      (await (await fetch(address + '/__annotation_test/requests')).json()).requests;
    const initialModelCalls = await readModelCalls();
    assert.ok(initialModelCalls.length > 0);
    const transcript = outputs.find((doc) => doc.kind === '转写稿');
    await page.click('#railJobs');
    await page.waitForFunction((path) => [...document.querySelectorAll('[data-regen]')]
      .some((button) => decodeURIComponent(button.dataset.regen) === path), wait, transcript.path);
    await page.evaluate((path) => [...document.querySelectorAll('[data-regen]')]
      .find((button) => decodeURIComponent(button.dataset.regen) === path).click(), transcript.path);
    await page.waitForFunction(async (count) =>
      (await (await fetch('/__annotation_test/requests')).json()).requests.length > count,
    wait, initialModelCalls.length);
    const modelCalls = await readModelCalls();
    assert.ok(!JSON.stringify(modelCalls).includes(marker));
    assert.ok(!JSON.stringify(modelCalls).includes('只作为字面原文'));
    assert.deepEqual(pageErrors, []);
    console.log('PASS fake recording stayed active; three documents contain the annotation; stop and history model messages do not');
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
