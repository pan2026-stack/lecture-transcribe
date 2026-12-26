const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const origin = 'http://127.0.0.1:8899';
const app = fs.readFileSync('app.js', 'utf8').replace(/\}\)\(\);\s*$/, `
  window.fixture = {
    open(sid) {
      clearPageForNewSession();
      sessionId = sid;
      sessionBaseAt = Number(sid.slice(1));
      pageTitle = 'FIXTURE-' + sid;
      mode = 'deferred';
      setView('log');
    },
    enqueue(seq) {
      seqNo = Math.max(seqNo, seq);
      storeSegment({
        seq, session: sessionId, title: pageTitle, sessionBaseAt, recordedSec: 2,
        at: sessionBaseAt + 1000, timeLabel: '00:01', node: addSegmentRow('00:01'),
        wav: new Blob([new Uint8Array([82,73,70,70,seq,0,0,0,87,65,86,69])]),
      });
    },
    retry() { window.dispatchEvent(new Event('online')); },
    tagShot(name) {
      shots = [{ sec: 1, name }];
      pageTitle = 'FIXTURE identical course title';
      if (name === 'next.png') {
        syncDraftFromSegments(pageTitle, [
          { seq: 1, at: sessionBaseAt + 2000, time: '00:02', text: 'FIXTURE next course only' },
        ], { sessionId, shots });
      }
    },
    finishOnly() { return stop(); },
    ready() { return typeof deferredUploadsReady === 'undefined' ? null : deferredUploadsReady; },
    failReceiptWrites(allWrites) {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (data) {
        if (data.acknowledged || allWrites) throw new DOMException('Fixture quota', 'QuotaExceededError');
        return put.call(this, data);
      };
      return () => { IDBObjectStore.prototype.put = put; };
    },
    async receipt(sid, seq) {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('lecture-transcribe:deferred-audio');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const req = db.transaction('pending').objectStore('pending').get(sid + ':' + seq);
          req.onsuccess = () => resolve(req.result ? {
            acknowledged: !!req.result.acknowledged,
            wavLength: req.result.wav?.size || 0,
          } : null);
          req.onerror = () => reject(req.error);
        });
      } finally {
        db.close();
      }
    },
    stop() {
      running = true;
      mode = 'deferred';
      chunks = [new Float32Array(16000)];
      buffered = 16000;
      recordedSec = 3;
      return stop();
    },
    rows: () => [...elTranscript.querySelectorAll('.seg .x')].map((el) => el.textContent),
  };
})();
`);
const assets = {
  '/': ['text/html', fs.readFileSync('index.html')],
  '/app.js': ['application/javascript', app],
  '/style.css': ['text/css', fs.readFileSync('style.css')],
};
const outcomes = new Map();
const requests = [];
const disk = new Map();
const recognized = [];
const saves = [];
const [a, b, c, d, e, audioOnly] = Array.from({ length: 6 }, (_, i) => 'S' + (1700000000001 + i));
const key = (sid, seq) => sid + ':' + seq;
const attempts = (sid, seq) => requests.filter((r) => r.key === key(sid, seq));
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  const asset = assets[url.pathname];
  if (asset) {
    res.writeHead(200, { 'Content-Type': asset[0] + '; charset=utf-8' });
    return res.end(asset[1]);
  }
  const reply = (data, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/api/health' || url.pathname === '/api/ping') return reply({ ok: true });
  if (url.pathname === '/api/config') return reply({});
  if (url.pathname === '/api/stats') return reply({ today: {}, week: [] });
  if (url.pathname === '/api/segment') {
    const k = key(url.searchParams.get('session'), url.searchParams.get('seq'));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const wav = Buffer.concat(chunks);
    requests.push({ key: k, wav });
    const outcome = outcomes.get(k);
    if (outcome === 'missing-path') return reply({});
    if (outcome !== 'ok') return reply({ error: 'FIXTURE 503' }, 503);
    disk.set(k, wav);
    return reply({ path: 'fixture/' + k + '.wav' });
  }
  if (url.pathname === '/api/transcribe-file' || url.pathname === '/api/save') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    if (url.pathname === '/api/save') {
      saves.push(data);
      return reply({ path: 'fixture/transcript.md' });
    }
    const k = key(data.session, data.seq);
    recognized.push(k);
    return disk.has(k) ? reply({ text: 'FIXTURE ' + k }) : reply({ error: 'No WAV' }, 404);
  }
  return reply({ error: 'Fixture endpoint unavailable' }, 404);
});

async function until(read, check, description) {
  const deadline = Date.now() + 6000;
  let last;
  do {
    last = await read();
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  assert.fail(description + '，最后状态 ' + JSON.stringify(last));
}

async function main() {
  const visualQa = process.argv.includes('--visual-qa');
  if (!visualQa) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(8899, '127.0.0.1', resolve);
    });
  }
  const profile = fs.mkdtempSync(path.join(process.cwd(), '.chrome-'));
  const chrome = process.env.LECTURE_TEST_CHROME ||
    'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const child = spawn(chrome, [
    '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const calls = new Map();
  let serial = 0;
  let buffer = '';
  let session;
  function send(method, params = {}) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, 10000);
      calls.set(id, (response) => {
        clearTimeout(timer);
        if (response.error) reject(new Error(JSON.stringify(response.error)));
        else resolve(response.result);
      });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId: session }) + '\0');
    });
  }
  child.on('error', console.error);
  child.stdio[3].on('error', () => {});
  child.stdio[4].setEncoding('utf8').on('data', (data) => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const response = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      calls.get(response.id)?.(response);
      calls.delete(response.id);
    }
  });
  async function page(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.result.description);
    return result.result.value;
  }
  const ready = async () => {
    await until(() => page('Boolean(window.fixture && window.__ltDebug)'), Boolean, '隔离前端完成初始化');
    await page('window.fixture.ready()');
  };
  const state = () => page('window.__ltDebug.state()');
  const rows = () => page('window.fixture.rows()');
  const open = (sid) => page(`window.fixture.open(${JSON.stringify(sid)})`);
  const retry = () => page('window.fixture.retry()');
  const receipt = (sid, seq) => page(`window.fixture.receipt(${JSON.stringify(sid)}, ${seq})`);
  const pending = () => until(rows, (r) => r.some((s) => s.includes('待上传')), '失败后保持待上传');
  const screenshot = async (name) => {
    fs.mkdirSync('shots', { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join('shots', name + '.png'), Buffer.from(data, 'base64'));
  };
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    ({ sessionId: session } = await send('Target.attachToTarget', { targetId, flatten: true }));
    if (visualQa) {
      for (const [width, height] of [[1440, 900], [1120, 780]]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await send('Page.navigate', { url: origin + '/?qa=1&width=' + width });
        await until(() => page('typeof runQa === "function"'), Boolean, '页面 QA 初始化');
        await new Promise((resolve) => setTimeout(resolve, 2200));
        const qa = await page('runQa()');
        await screenshot('deferred-audio-qa-' + width);
        for (const check of qa.checks) console.log(width, check.ok ? 'PASS' : 'FAIL', check.name, check.detail);
        if (qa.checks.some((check) => !check.ok)) process.exitCode = 1;
      }
      return;
    }
    await send('Page.navigate', { url: origin + '/' });
    await ready();

    await open(audioOnly);
    outcomes.set(key(audioOnly, 4), 'ok');
    await page('window.fixture.enqueue(4)');
    await until(state, (s) => s.storedCount === 1 && s.segments === 0, '仅音频收到确认，首次补识别前');
    assert.deepEqual(await receipt(audioOnly, 4), { acknowledged: true, wavLength: 0 });
    await send('Page.navigate', { url: origin + '/?ack-before-recognition=1' });
    await ready();
    await until(state, (s) => s.sessionId === audioOnly && s.seqNo === 4 && s.storedCount === 1,
      '刷新恢复已确认的纯音频会话及待识别段');
    assert.equal(attempts(audioOnly, 4).length, 1, '已确认纯音频不重传 WAV');
    await page('window.fixture.finishOnly()');
    await until(() => saves.find((s) => s.session === audioOnly), Boolean, '刷新后可完成纯音频会话');
    await until(() => receipt(audioOnly, 4), (r) => r === null, '存稿后清除确认元数据');
    assert.equal(recognized.filter((k) => k === key(audioOnly, 4)).length, 1);
    await send('Page.navigate', { url: origin + '/?after-save=1' });
    await ready();
    assert.equal((await state()).storedCount, 0, '存稿后清除确认元数据');
    console.log('PASS 纯音频 ACK 后刷新仍可补识别和存稿，WAV 不重传，保存后清除索引');

    await open(a);
    outcomes.set(key(a, 1), 'missing-path');
    const immediate = await page('window.fixture.enqueue(1); window.fixture.rows()');
    assert.ok(immediate.every((s) => !s.includes('已存盘')), JSON.stringify(immediate));
    await until(() => attempts(a, 1).length, Boolean, '收到无 path 的 200');
    await pending();
    assert.equal((await state()).storedCount, 0);
    await screenshot('deferred-audio-pending');
    console.log('PASS 无 path 的 200 保持待上传，已存盘为 0');

    await open(b);
    await page('window.fixture.enqueue(1); window.fixture.enqueue(1)');
    await until(() => attempts(b, 1).length, Boolean, '收到首次 503');
    await pending();
    assert.equal(attempts(b, 1).length, 1, '并发同段只发送一次');
    outcomes.set(key(b, 1), 'ok');
    await retry();
    await until(state, (s) => s.storedCount === 1, '服务恢复后确认一段');
    await page('window.fixture.enqueue(1); window.fixture.retry()');
    assert.equal((await state()).storedCount, 1, '同段重复入队不重复计数');
    assert.equal(attempts(b, 1).length, 2);
    assert.deepEqual(attempts(b, 1)[0].wav, attempts(b, 1)[1].wav);
    await until(rows, (r) => r.some((s) => s.includes('已存盘')), '确认后显示已存盘');
    await screenshot('deferred-audio-confirmed');
    console.log('PASS 503 后恢复，同段两次发送为首次+重试，WAV 相同，确认只计 1 次');

    await open(c);
    await page('window.fixture.enqueue(7)');
    await until(() => attempts(c, 7).length, Boolean, '跨课前收到 503');
    await pending();
    assert.deepEqual(await receipt(c, 7), { acknowledged: false, wavLength: 12 });
    await open(b);
    await page('window.fixture.enqueue(2)');
    await until(() => attempts(b, 2).length, Boolean, '新课收到 503');
    const before = attempts(c, 7).length;
    const beforeB = attempts(b, 2).length;
    const acked = attempts(b, 1).length;
    outcomes.set(key(c, 7), 'ok');
    outcomes.set(key(b, 2), 'ok');
    outcomes.set(key(a, 1), 'ok');
    await send('Page.navigate', { url: origin + '/?fresh=1' });
    await ready();
    await until(() => attempts(c, 7).length, (n) => n > before, '刷新后重传旧课');
    await until(() => attempts(b, 2).length, (n) => n > beforeB, '刷新后重传新课');
    assert.deepEqual(attempts(c, 7)[0].wav, disk.get(key(c, 7)));
    await until(state, (s) => s.sessionId === b && s.seqNo >= 2 && s.storedCount === 2,
      '旧课确认不混入新课，新课序号保留');
    assert.equal(attempts(b, 1).length, acked, '已确认段刷新后不重传');
    await until(() => receipt(c, 7), (r) => r?.acknowledged && r.wavLength === 0,
      '后台旧课保留确认索引，无 WAV 副本');
    console.log('PASS 刷新重传两节课的未确认 WAV，保留 session/seq，不重传已确认段');

    await open(d);
    await page("window.fixture.tagShot('stopping.png')");
    await page('window.fixture.stop()');
    await until(() => attempts(d, 1).length, Boolean, '停止时 flush 最后片段');
    assert.ok(!saves.some((s) => s.session === d), '未确认时禁止提前保存');
    outcomes.set(key(d, 1), 'ok');
    await open(e);
    await page("window.fixture.tagShot('next.png')");
    await retry();
    const stopped = await until(() => saves.find((s) => s.session === d), Boolean, '确认后原课完成收尾');
    assert.equal(recognized.filter((k) => k === key(d, 1)).length, 1);
    assert.deepEqual(stopped.segments.map((seg) => seg.text), ['FIXTURE ' + key(d, 1)]);
    assert.deepEqual(stopped.shots, [{ sec: 1, name: 'stopping.png' }]);
    assert.equal((await state()).storedCount, 0, '原课收尾确认不进入当前页队列');
    console.log('PASS 停止尾段未确认时暂停收尾，换课后仍按原课识别一次并保存');

    for (const allWrites of [false, true]) {
      const sid = allWrites ? 'S1700000000008' : 'S1700000000007';
      await open(sid);
      await page(`window.restorePut = window.fixture.failReceiptWrites(${allWrites})`);
      outcomes.set(key(sid, 1), 'ok');
      await page('window.fixture.stop()');
      await until(state, (s) => s.banner.includes('补识别索引'), '索引写入失败时显示降级警告');
      await until(() => saves.find((s) => s.session === sid), Boolean, '索引写入失败仍允许收尾存稿');
      assert.equal(attempts(sid, 1).length, 1, '服务器已确认，不重复上传');
      assert.equal(recognized.filter((k) => k === key(sid, 1)).length, 1);
      await page('window.restorePut()');
      console.log(`PASS ${allWrites ? '全部 IDB 写入失败' : '仅 ACK 索引写入失败'}时仍告警并收尾`);
    }
  } finally {
    if (session) {
      session = undefined;
      await send('Browser.close').catch(() => {});
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    server.closeAllConnections();
    server.close();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', resolve);
    });
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
