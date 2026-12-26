const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');
const url = process.argv[2];
assert.equal(url, 'http://127.0.0.1:8898');

async function run() {
  const browser = await puppeteer.launch({
    executablePath: process.env.EDGE_PATH, headless: true, args: ['--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    const styles = () => page.$eval('#btnMain', button => {
      const bounds = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      return {
        width: Math.round(bounds.width), height: Math.round(bounds.height),
        radius: parseFloat(style.borderTopLeftRadius),
        names: [style.animationName, getComputedStyle(button, '::before').animationName,
          getComputedStyle(button, '::after').animationName],
        activeEffects: button.getAnimations({ subtree: true }).length,
        labelVisible: button.querySelector('.bm-label').getBoundingClientRect().width > 0,
      };
    });
    const assertPill = shape => {
      assert.ok(shape.width > shape.height && shape.height >= 44, JSON.stringify(shape));
      assert.ok(shape.radius >= shape.height / 2 && shape.labelVisible, JSON.stringify(shape));
      assert.deepEqual(shape.names, ['none', 'none', 'none']);
      assert.equal(shape.activeEffects, 0);
    };
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    assertPill(await styles());
    await page.hover('#btnMain');
    await page.mouse.down();
    assertPill(await styles());
    await page.mouse.move(1, 1);
    await page.mouse.up();
    await page.setViewport({ width: 959, height: 720 });
    await page.goto(url + '/?selftest=fakeaudio', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ltDebug?.state().running);
    assertPill(await styles());
    await page.waitForFunction(() => window.__ltDebug.state().segments > 0);
    await page.screenshot({ path: 'shots/compact-static-pill.png' });
    await page.click('#btnPause');
    await page.waitForFunction(() => window.__ltDebug.state().paused);
    await page.click('#btnMain');
    await page.waitForFunction(() => !window.__ltDebug.state().running);
    console.log('PASS static capsule in idle, pressed and active states; mock recording pauses and ends');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
