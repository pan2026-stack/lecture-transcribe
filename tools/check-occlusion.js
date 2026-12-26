// 浮层遮挡断言：实时字幕窄条（position:absolute, bottom:18px）不得压住转写区最后一行正文。
//
// 用法（在项目 tools/ 下跑，puppeteer-core 就在 tools/node_modules）：
//   node check-occlusion.js "http://127.0.0.1:8897/?selftest=1" [--out shots] [--label fixed]
//                            [--expect-overlap 0] [--min-rows 30]
//   修复前对照：--label before --expect-overlap 1
//
// 输出：每个场景一行 JSON（lastRowBottom / subTop / overlap / paddingBottom …），
//       末尾 SUMMARY + PASS/FAIL；同时把 <label>-occlusion.json 写进 --out。
// 退出码：0 = 全部断言通过，1 = 有断言不通过。
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function argOf(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const URL_ARG = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '';
const OUT = argOf('out', path.join(process.cwd(), 'shots'));
const LABEL = argOf('label', 'fixed');
const EXPECT_OVERLAP = Number(argOf('expect-overlap', '0'));
const MIN_ROWS = Number(argOf('min-rows', '30'));
const SUB_BOTTOM_OFFSET = 18;          // style.css .yd-live { bottom: 18px }
const SUB_GAP = 12;                    // 正文最后一行的底边到字幕条顶边至少留的间距
const BASE_PAD = 14;                   // .transcript 原有的 padding-bottom

if (!URL_ARG) {
  console.error('用法: node check-occlusion.js <url> [--out dir] [--label fixed|before] [--expect-overlap 0|1]');
  process.exit(2);
}
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const PAYLOAD = {
  zh1: { text: '我们先看链表和数组在插入性能上的差别。', translation: '', type: 'partial' },
  en2: { text: 'The tribal chieftain called for the boy and presented him with fifty pieces of gold, and the whole village watched in silence as the sun went down.', translation: '', type: 'partial' },
  bi: { text: '这是原文一行，下面还有一行译文。', translation: 'One source line above, one translation line below.', type: 'partial' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const measureFn = () => {
  const round = (v) => Math.round(v * 10) / 10;
  const tx = document.getElementById('transcript');
  const box = document.getElementById('ydLive');
  const bar = box && box.querySelector('.yd-sub');
  const shown = !!(box && !box.classList.contains('hidden') && box.classList.contains('is-show') && bar);
  const bRect = shown ? bar.getBoundingClientRect() : null;
  const cs = getComputedStyle(tx);
  const rows = Array.from(tx.querySelectorAll('.seg .x'))
    .filter((el) => el.textContent.trim() && el.getClientRects().length);
  const last = rows[rows.length - 1];
  let lastLine = null;
  let lastRowRect = null;
  if (last) {
    lastRowRect = last.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(last);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    lastLine = rects[rects.length - 1] || lastRowRect;
  }
  const tb = tx.getBoundingClientRect();
  const src = document.getElementById('ydSubSrc');
  const tr = document.getElementById('ydSubTr');
  const lineRects = (el) => {
    if (!el || !el.getClientRects().length) return 0;
    const r = document.createRange();
    r.selectNodeContents(el);
    return Array.from(r.getClientRects()).filter((x) => x.width > 0 && x.height > 0).length;
  };
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  const barCs = bar ? getComputedStyle(bar) : null;
  const srcCs = src ? getComputedStyle(src) : null;
  // line-clamp 撑开的第 3 行虽然还在 layout 里（Range 数得到），但被 overflow 裁掉；
  // 「看得见几行」按 clientHeight / line-height 算才准。
  const srcVisibleLines = src && srcCs
    ? Math.round(src.clientHeight / (parseFloat(srcCs.lineHeight) || 1)) : 0;
  return {
    atBottom: Math.abs(tx.scrollHeight - tx.scrollTop - tx.clientHeight) <= 1,
    scrollGap: round(tx.scrollHeight - tx.scrollTop - tx.clientHeight),
    rowsWithText: rows.length,
    lastRowText: last ? last.textContent.trim().slice(0, 34) : '',
    // 视口坐标（top-left 原点）
    lastRowBottom: lastLine ? round(lastLine.bottom) : null,
    lastRowRectBottom: lastRowRect ? round(lastRowRect.bottom) : null,
    subTop: bRect ? round(bRect.top) : null,
    subBottom: bRect ? round(bRect.bottom) : null,
    subH: bRect ? round(bRect.height) : 0,
    overlap: bRect && lastLine ? (lastLine.bottom > bRect.top + 0.5 ? 1 : 0) : 0,
    overlapPx: bRect && lastLine ? round(Math.max(0, lastLine.bottom - bRect.top)) : 0,
    gapPx: bRect && lastLine ? round(bRect.top - lastLine.bottom) : null,
    paddingBottom: round(padBottom),
    padReserve: round(padBottom - 14),                 // 比改动前的 14px 多出来的部分
    // 字幕条「占位高度」= 自身 bottom 偏移 18 + 条高。padding 减去它应 = 12px 间距。
    // （measureFn 是被序列化进页面的，只能用字面量，不能引用 Node 侧常量）
    barBandH: round(18 + (bRect ? bRect.height : 0)),
    padMinusBand: round(padBottom - (18 + (bRect ? bRect.height : 0))),
    padVar: tx.style.getPropertyValue('--lt-live-pad') || '',
    cardBottom: round(tb.bottom),
    subBottomToCardBottom: bRect ? round(tb.bottom - bRect.bottom) : null,   // 应 = 18
    srcLines: lineRects(src),
    srcVisibleLines,
    trLines: lineRects(tr),
    bar: barCs ? {
      radius: barCs.borderRadius,
      padding: barCs.padding,
      fontSize: getComputedStyle(src).fontSize,
      clamp: getComputedStyle(src).webkitLineClamp,
      bg: barCs.backgroundImage.slice(0, 46),
      shadow: barCs.boxShadow.slice(0, 60),
    } : null,
  };
};

const waitFn = async (page, fnStr, timeoutMs, what) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await page.evaluate(fnStr);
    if (ok) return true;
    await sleep(120);
  }
  throw new Error('等待超时：' + what);
};

(async () => {
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: [
      '--no-first-run', '--disable-gpu', '--mute-audio',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 140)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 140)); });

  const out = { url: URL_ARG, label: LABEL, at: new Date().toISOString(), cases: [], shots: [], errors };
  let failed = 0;
  const add = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail });
    if (!ok) failed += 1;
    console.log(`  ${ok ? '✓' : '✗'} ${name}  ${detail}`);
  };

  const setSub = async (preset) => {
    const payload = Object.assign({}, PAYLOAD[preset]);
    await page.evaluate((body) => fetch('/__test/subtitle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()), payload);
    // 等字幕条真的显示出来、高度稳定
    await waitFn(page, `(() => { const b = document.getElementById('ydLive');
      return !!b && !b.classList.contains('hidden') && b.classList.contains('is-show'); })()`, 5000, '字幕显示');
    let prev = -1;
    for (let i = 0; i < 25; i += 1) {
      const h = await page.evaluate(() => {
        const bar = document.querySelector('#ydLive .yd-sub');
        return bar ? Math.round(bar.getBoundingClientRect().height * 10) / 10 : 0;
      });
      if (h > 0 && h === prev) break;
      prev = h;
      await sleep(100);
    }
    await sleep(260);          // 让自动跟随重新贴底
  };

  const shot = async (name) => {
    const file = path.join(OUT, name);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  };

  const measure = () => page.evaluate(measureFn);

  try {
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(URL_ARG, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // ?selftest=1 会替你点「开始听课」：走真实的课程名弹窗 → 填测试课程名 → 开录
    await waitFn(page, `(() => { const m = document.getElementById('courseModal');
      return !!m && !m.classList.contains('hidden'); })()`, 15000, '课程名弹窗');
    await page.evaluate(() => {
      const input = document.getElementById('courseInput');
      input.value = '示例课程 遮挡验证';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnCourseGo').click();
    });

    await waitFn(page, `typeof window.__ltDebug === 'object' && window.__ltDebug.state().running === true`, 30000, '进入录音态');
    add('页面进入录音态', true, 'running=true');

    // 真长稿：≥30 行带正文的行由真实 flushSegment + /api/transcribe 回填
    await waitFn(page, `Array.from(document.querySelectorAll('#transcript .seg .x'))
      .filter((el) => el.textContent.trim() && !el.classList.contains('pending')).length >= ${MIN_ROWS}`,
    180000, `转写行数 ≥ ${MIN_ROWS}`);
    const rowsNow = await page.evaluate(() => Array.from(document.querySelectorAll('#transcript .seg .x'))
      .filter((el) => el.textContent.trim() && !el.classList.contains('pending')).length);
    add('真实长转写稿', rowsNow >= MIN_ROWS, rowsNow + ' 行带正文的行（要求 ≥' + MIN_ROWS + '）');

    // 打开「自动跟随」并滚到底
    await page.evaluate(() => {
      const chk = document.getElementById('chkFollow');
      if (chk && !chk.checked) chk.click();
    });
    await sleep(400);

    const runCase = async (vpName, preset, shotName) => {
      await setSub(preset);
      const m = await measure();
      const file = await shot(shotName);
      out.shots.push(file);
      const expectPad = m.subH + SUB_BOTTOM_OFFSET + SUB_GAP;
      const padOk = Math.abs(m.paddingBottom - expectPad) <= 2;
      const lineOk = preset === 'en2' ? m.srcVisibleLines === 2 : true;
      console.log(`\n=== ${vpName} / ${preset} / ${shotName} ===`);
      console.log('  MEASURE ' + JSON.stringify(m));
      if (EXPECT_OVERLAP === 0) {
        add(`[${vpName}/${preset}] 不遮挡：lastRowBottom ≤ subTop`,
          m.overlap === 0 && m.lastRowBottom <= m.subTop,
          `lastRowBottom=${m.lastRowBottom} subTop=${m.subTop} overlap=${m.overlap} 相交=${m.overlapPx}px 间距=${m.gapPx}px`);
        add(`[${vpName}/${preset}] 滚到底（自动跟随）`, m.atBottom, `scrollGap=${m.scrollGap}`);
        add(`[${vpName}/${preset}] padding-bottom = 条高+18+12（±2）`, padOk,
          `paddingBottom=${m.paddingBottom} 条高=${m.subH} 期望=${expectPad}`);
        add(`[${vpName}/${preset}] padding − 字幕条占位(18+条高) = 12px（±2）`,
          Math.abs(m.padMinusBand - SUB_GAP) <= 2,
          `padding=${m.paddingBottom} 条占位=${m.barBandH} 差=${m.padMinusBand}`);
        add(`[${vpName}/${preset}] 字幕条底边距卡片底 = 18px（视觉未改）`,
          Math.abs(m.subBottomToCardBottom - SUB_BOTTOM_OFFSET) <= 0.6, `实测 ${m.subBottomToCardBottom}`);
        if (preset !== 'zh1') add(`[${vpName}/${preset}] 字幕可见行数`, lineOk, `可见行数=${m.srcVisibleLines} 译文行=${m.trLines}`);
      } else {
        add(`[${vpName}/${preset}] 修复前复现遮挡`, m.overlap === 1,
          `lastRowBottom=${m.lastRowBottom} subTop=${m.subTop} overlap=${m.overlap} 相交=${m.overlapPx}px`);
        add(`[${vpName}/${preset}] 修复前 padding-bottom 仍是 14`, m.paddingBottom === BASE_PAD, `paddingBottom=${m.paddingBottom}`);
      }
      return { vpName, preset, shot: file, m };
    };

    // ---- 1440×900 ----
    const c1 = await runCase('1440x900', 'zh1', `occlusion-1line-1440x900${LABEL === 'before' ? '-before' : ''}.png`);
    const c2 = await runCase('1440x900', 'en2', `occlusion-${LABEL}-1440x900.png`);
    if (EXPECT_OVERLAP === 0) {
      add('[1440x900] 一行 → 两行：预留空间跟着长高',
        c2.m.paddingBottom > c1.m.paddingBottom + 8,
        `1行 pad=${c1.m.paddingBottom} → 2行 pad=${c2.m.paddingBottom}（Δ=${Math.round((c2.m.paddingBottom - c1.m.paddingBottom) * 10) / 10}）`);
    }
    // 两行高度上限：英文长句仍是 2 行（line-clamp 生效，没有被撑成 3 行）
    if (EXPECT_OVERLAP === 0) add('[1440x900/en2] 英文长句可见 2 行', c2.m.srcVisibleLines === 2, `可见行数=${c2.m.srcVisibleLines} 条高=${c2.m.subH}`);

    // ---- 淡出后 padding 归位 ----
    await page.evaluate((body) => fetch('/__test/subtitle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()), Object.assign({}, PAYLOAD.zh1, { type: 'final' }));
    await waitFn(page, `document.getElementById('ydLive').classList.contains('is-show')`, 3000, 'final 字幕显示');
    await sleep(2800);         // YD_HOLD_MS 1800 + 淡出 360 + 余量
    const mFade = await measure();
    console.log('\n=== 淡出后 ===');
    console.log('  MEASURE ' + JSON.stringify(mFade));
    add('字幕淡出后 padding 恢复到基线（预留=0）',
      mFade.paddingBottom === BASE_PAD && mFade.padReserve === 0 && mFade.overlap === 0,
      `paddingBottom=${mFade.paddingBottom} 预留=${mFade.padReserve} is-show 已移除=${mFade.subTop === null}`);
    add('淡出后字幕条已不可见', mFade.subTop === null, `subTop=${mFade.subTop}`);

    // ---- 1120×780（窄屏） ----
    await page.setViewport({ width: 1120, height: 780, deviceScaleFactor: 1 });
    await sleep(700);
    await page.evaluate(() => {
      const chk = document.getElementById('chkFollow');
      if (chk && !chk.checked) chk.click();
    });
    await sleep(300);
    const c3 = await runCase('1120x780', 'zh1', `occlusion-1line-1120x780${LABEL === 'before' ? '-before' : ''}.png`);
    const c4 = await runCase('1120x780', 'en2', `occlusion-${LABEL}-1120x780.png`);
    if (EXPECT_OVERLAP === 0) {
      add('[1120x780] 一行 → 两行：预留空间跟着长高',
        c4.m.paddingBottom > c3.m.paddingBottom + 8,
        `1行 pad=${c3.m.paddingBottom} → 2行 pad=${c4.m.paddingBottom}`);
    }

    // ---- 双语两行（原文 1 行 + 译文 1 行） ----
    await page.evaluate(() => { document.getElementById('ydBiSeg').querySelector('button[data-bi="on"]').click(); });
    await sleep(200);
    const c5 = await runCase('1120x780', 'bi', 'occlusion-bi-1120x780.png');
    if (EXPECT_OVERLAP === 0) {
      add('[1120x780/bi] 原文+译文两行', c5.m.srcVisibleLines === 1 && c5.m.trLines === 1,
        `原文行=${c5.m.srcVisibleLines} 译文行=${c5.m.trLines} 条高=${c5.m.subH}`);
    }

    // ---- 字号变化：条高变了，预留空间要跟着重算（ResizeObserver） ----
    if (EXPECT_OVERLAP === 0) {
      await page.evaluate(() => { document.getElementById('ydSubSrc').style.fontSize = '20px'; });
      await setSub('zh1');
      await sleep(360);
      const mFont = await measure();
      out.shots.push(await shot('occlusion-font20-1120x780.png'));
      console.log('\n=== 1120x780 / 字号 20px ===');
      console.log('  MEASURE ' + JSON.stringify(mFont));
      add('[字号 20px] 条变高后预留跟着重算',
        Math.abs(mFont.padMinusBand - SUB_GAP) <= 2 && mFont.overlap === 0 && mFont.subH > 42,
        `条高=${mFont.subH} padding=${mFont.paddingBottom} 差=${mFont.padMinusBand} lastRowBottom=${mFont.lastRowBottom} subTop=${mFont.subTop}`);
      await page.evaluate(() => { document.getElementById('ydSubSrc').style.fontSize = ''; });
      await sleep(300);
    }

    // ---- 字幕条自身视觉未变（拟物材质 / 字号 / 两行 clamp） ----
    if (EXPECT_OVERLAP === 0) {
      const b = c2.m.bar || {};
      add('[视觉] 字幕条材质与排版未变',
        /rgba\(255, 255, 255/.test(String(b.bg)) && String(b.shadow) !== 'none' && b.radius === '14px'
          && b.fontSize === '16px' && String(b.clamp) === '2',
        `radius=${b.radius} padding=${b.padding} font=${b.fontSize} clamp=${b.clamp} bg=${String(b.bg).slice(0, 32)}`);
    }
  } catch (err) {
    add('脚本执行', false, err.message);
  }

  out.failed = failed;
  fs.writeFileSync(path.join(OUT, `${LABEL}-occlusion.json`), JSON.stringify(out, null, 2));
  if (errors.length) console.log('\n页面脚本错误: ' + JSON.stringify(errors));
  console.log(`\nSUMMARY ${LABEL}: ${failed === 0 ? 'PASS' : 'FAIL'}（${out.cases.filter((c) => c.ok).length}/${out.cases.length} 项通过）`);
  await browser.close();
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('脚本自身出错:', e && e.stack || e);
  process.exit(3);
});
