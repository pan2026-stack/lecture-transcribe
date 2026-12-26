/* 课堂实时转写 —— 前端逻辑
   采集：AudioContext + ScriptProcessor 取 PCM，按 segment_seconds 切段
   上传：每段转 16kHz 单声道 WAV，POST /api/transcribe，服务端代理到识别接口
   展示：先占位再回填，保证时间顺序不乱 */

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const elDot = $('statusDot'), elClock = $('clock'), elBanner = $('banner');
  const elTranscript = $('transcript'), elEmpty = $('emptyHint');
  const elSegInfo = $('segInfo'), elSpectrum = $('spectrum');
  const btnMain = $('btnMain'), btnPause = $('btnPause');
  let mainState = 'idle';
  let lastTextAt = 0;
  let silenceTimer = null;
  const MAIN_LABEL = { idle: '开始听课', recording: '结束并保存', busy: '正在收尾…' };


  function setMainState(state) {
    if (!btnMain) return;
    mainState = state;
    btnMain.dataset.state = state;
    btnMain.disabled = state === 'busy';
    const text = MAIN_LABEL[state];
    btnMain.setAttribute('aria-label', text);
    const label = btnMain.querySelector('.bm-label');
    if (label) label.textContent = text;
  }
  const btnCopy = $('btnCopy'), btnSettings = $('btnSettings'), btnNotes = $('btnNotes');
  const elModeChip = $('modeChip'), btnRecover = $('btnRecover'), btnBackfill = $('btnBackfill');
  const btnOrphans = $('btnOrphans');
  const elSaved = $('savedPath'), elFoot = $('footInfo');
  const elConnAsr = $('connAsr'), elConnNotes = $('connNotes');
  const notesModal = $('notesModal'), notesBody = $('notesBody'), notesPath = $('notesPath');
  const chkFollow = $('chkFollow'), btnJumpBottom = $('btnJumpBottom');
  const tabs = Array.from(document.querySelectorAll('.tab'));
  let lastNotes = '', lastArticle = '', currentTab = 'notes';
  let lastNotesPath = '', lastArticlePath = '', historyDocPath = '';
  let lastNotesDir = '';        // 笔记所在文件夹，「打开所在文件夹」用
  let docText = '', docTitle = '';
  let followTail = true, autoScrolling = false;

  const TARGET_RATE = 16000;
  const MAX_INFLIGHT = 1;   // 串行发送：并发容易触发接口限流
  const UPLOAD_TIMEOUT = 60000;
  const BACKLOG_LIMIT = 8;   // 排队超过这个数就降级，先存盘后处理
  // 静音判定改成自适应：先估出本机噪声底，再按噪声底的倍数判停顿
  const PAUSE_MS = 600;            // 停顿超过 0.6 秒才算一句话说完
  const MIN_SEGMENT_SEC = 2.0;     // 太短的片段不单独送识别

  let audioCtx = null, sourceNode = null, procNode = null, sinkNode = null, micStream = null;
  let analyser = null, freqData = null;   // 换成音量环后仍保留，避免 start() 里引用未声明变量
  let running = false, paused = false;
  let chunks = [], buffered = 0, segSeconds = 6;
  let segments = [], inflight = 0, fireQueue = [];
  let startedAt = 0, timerId = null, statsTimer = null;
  // 本轮录音的「虚拟时钟」：at = sessionBaseAt + 已录秒数。
  // 续录时沿用上次的 base 和 recordedSec，时间轴才不会从 00:00 重来，也不会因为中间隔了半小时跳一大段。
  let sessionBaseAt = 0;
  let pageTitle = '';          // 当前页面这节稿子的课程名（会话结束后 sessionTitle 会清空，但它不能丢）
  let pageCurated = false;     // 这一页的内容是否已经成功整理过
  let restoredSameSession = false;  // 页面内容是从 localStorage 接回来的同一节，草稿条别再喊「上次没整理」
  let uploadEpoch = 0;         // 服务断开时 +1，旧请求回来不许再改 inflight / 重复写结果
  let uploadUid = 0;
  let uploadRetryTimer = null;
  let recoveryBusy = false;
  let pendingFinish = null;    // 收尾时还差几段没传完：服务恢复后自动接着收尾
  const pendingUploadMap = new Map();
  let startPending = false;   // 防止「开始听课」被连点，起两套录音与计时器
  let serviceStopped = false; // 服务被「停止服务」关掉：界面置灰，等它重新起来
  let pingFailStreak = 0;     // 连续探活失败次数：一次失败先不报断开，避免误报
  // 提前声明：错误上报在页面初始化早期也要能读到这两个值
  let serverDown = false;     // 本地服务是否判定断开
  let lastPingMs = -1;        // 最近一次 /api/ping 耗时（ms），-1=还没测过
  let sessionTitle = '';      // 本节课程名，开始前填写，存稿和整理都用它
  const TITLES_KEY = 'lecture-transcribe:titles';

  const pad2 = (n) => String(n).padStart(2, '0');

  function defaultTitle() {
    const d = new Date();
    return `课堂 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function safeTitle(t) {
    return (t || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  }

  function recentTitles() {
    try {
      const raw = localStorage.getItem(TITLES_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, 5) : [];
    } catch (_) { return []; }
  }

  function rememberTitle(t) {
    if (!t) return;
    try {
      const list = recentTitles().filter((x) => x !== t);
      list.unshift(t);
      localStorage.setItem(TITLES_KEY, JSON.stringify(list.slice(0, 5)));
    } catch (_) {}
  }

  // 文件名预览
  function coursePreviewHtml(title) {
    const name = escHtml(safeTitle(title) || defaultTitle());
    const d = new Date();
    const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    const hm = `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
    const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    return ''
      + `<div><span class="np-k">笔记</span>课堂笔记-<b>${name}</b>-${date}-${hm}.md</div>`
      + `<div><span class="np-k">讲稿</span>课堂原文-<b>${name}</b>-${date}-${hm}.md</div>`
      + `<div><span class="np-k">转写稿</span>${ymd}-${hm}12-<b>${name}</b>-转写稿.md</div>`;
  }

  // ---------- 2) 弹窗 ----------
  const START_LINES = [
    '开始录啦，我坐好了。',
    '老师开讲吧，我记着呢。',
    '开录，我上线了。',
    '话筒开啦，别管我。',
    '记笔记模式，启动。',
    '我准备好啦，开始吧。',
  ];


  const DONE_LINES = [
    '整理完啦，笔记存好了。',
    '写完啦，讲稿和笔记都好了。',
    '搞定，去知识库看看。',
    '收工，俩文件都写好了。',
    '弄完了，点开翻翻？',
  ];

  function pickDoneLine() {
    return DONE_LINES[Math.floor(Math.random() * DONE_LINES.length)];
  }

  function pickStartLine() {
    return START_LINES[Math.floor(Math.random() * START_LINES.length)];
  }

  function openCourseModal() {
    const layer = $('courseModal');
    if (!layer) { sessionTitle = defaultTitle(); start(); return; }

    const input = $('courseInput');
    const chips = $('courseChips');
    const preview = $('coursePreview');

    const recents = recentTitles();
    input.value = recents[0] || '';
    chips.innerHTML = recents.map((t) => `<button type="button" class="title-chip">${escHtml(t)}</button>`).join('');
    Array.from(chips.querySelectorAll('.title-chip')).forEach((btn) => {
      btn.addEventListener('click', () => {
        input.value = btn.textContent;
        preview.innerHTML = coursePreviewHtml(input.value);
        input.focus();
      });
    });

    preview.innerHTML = coursePreviewHtml(input.value);
    input.oninput = () => { preview.innerHTML = coursePreviewHtml(input.value); };

    layer.classList.remove('hidden');
    setTimeout(() => input.focus(), 30);
  }

  function closeCourseModal() {
    const layer = $('courseModal');
    if (layer) layer.classList.add('hidden');
  }

  // 截图 / 自检用：不用真点「开始听课」也能把课程名弹窗摆出来
  window.__openCourse = openCourseModal;

  function confirmCourse() {
    const input = $('courseInput');
    const raw = input ? input.value : '';
    const title = safeTitle(raw) || defaultTitle();
    sessionTitle = title;
    rememberTitle(title);
    closeCourseModal();

    const t = $('txTitle');
    if (t) t.textContent = title;

    start();
  }

  // ------------------------------------------------------------ 开始前：有未整理内容时三选一
  let resumeInfo = null;
  let resumeBusy = false;

  function showResumeError(msg) {
    const el = $('resumeError');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  function setResumeBusy(text) {
    resumeBusy = !!text;
    const sub = $('resumeSub');
    if (sub && text) {
      if (!sub.dataset.old) sub.dataset.old = sub.textContent || '';
      sub.textContent = text;
    } else if (sub && !text && sub.dataset.old) {
      sub.textContent = sub.dataset.old;
      delete sub.dataset.old;
    }
    ['btnResumeContinue', 'btnResumeBackground', 'btnResumeClean'].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !!text;
    });
  }

  function fillResumeModal(info) {
    const titleEl = $('resumeTitle');
    const subEl = $('resumeSub');
    if (titleEl) titleEl.textContent = `上次还有 ${contentCountLabel(info.merged, info.annotations)}没整理（约 ${fmtClock((info.durationSec || 0) * 1000)}）`;
    if (subEl) {
      subEl.dataset.old = '';
      subEl.textContent = `上次那节是《${info.title}》。继续录音会接在后面；另外两个选项会先存一份转写稿。`;
    }
    showResumeError('');
  }

  function openResumeModal(info) {
    const layer = $('resumeModal');
    if (!layer) { start(); return; }
    resumeInfo = info;
    resumeBusy = false;
    setResumeBusy(false);
    fillResumeModal(info);
    layer.classList.remove('hidden');
    setTimeout(() => {
      const b = $('btnResumeContinue');
      if (b) b.focus();
    }, 40);
  }

  function closeResumeModal() {
    const layer = $('resumeModal');
    if (layer) layer.classList.add('hidden');
    resumeInfo = null;
    setResumeBusy(false);
    showResumeError('');
  }

  function ensureContinuity(info) {
    const d = info && info.draft;
    if (d) {
      sessionId = d.sessionId || sessionId || ('S' + Date.now());
      sessionBaseAt = Number(d.sessionBaseAt) || sessionBaseAt;
      recordedSec = Math.max(Number(recordedSec) || 0, Number(d.recordedSec) || 0);
      seqNo = Math.max(seqNo, ...(d.segments || []).map((s) => Number(s.seq) || 0));
    }
    if (!recordedSec) recordedSec = estimateRecordedSec();
    if (!sessionBaseAt) sessionBaseAt = Date.now() - recordedSec * 1000;
    if (!sessionId) sessionId = 'S' + Date.now();
    seqNo = Math.max(seqNo, ...segments.map((s) => Number(s.seq) || 0));
    segments.forEach((s) => {
      if (!s.at) {
        const sec = timeToSec(s.time);
        s.at = sessionBaseAt + (sec == null ? 0 : sec * 1000);
      }
    });
    pageTitle = info.title || pageTitle;
    sessionTitle = pageTitle;
    pageCurated = false;
    const t = $('txTitle');
    if (t) t.textContent = pageTitle;
    rememberTitle(pageTitle);
  }

  // 队列排空后重新合并一次：刚补传完的文字要进存稿/整理，不然会漏
  function refreshResumeInfo(info) {
    if (!info) return info;
    let fresh = null;
    try { fresh = collectUncurated(); } catch (_) { fresh = null; }
    if (!fresh || !fresh.count || fresh.session !== info.session) return info;
    return {
      ...info,
      merged: fresh.merged,
      count: fresh.count,
      durationSec: Math.max(Number(info.durationSec) || 0, Number(fresh.durationSec) || 0),
      draft: info.draft || fresh.draft,
      annotations: fresh.annotations,
      shots: (fresh.shots && fresh.shots.length) ? fresh.shots : info.shots,
    };
  }

  async function doResumeContinue() {
    if (resumeBusy || !resumeInfo) return;
    const info = resumeInfo;
    closeResumeModal();
    if (!info.hasPage && info.draft) {
      hydrateDraftToPage(info.draft);
    } else {
      ensureTranscriptRows();
    }
    ensureContinuity(info);
    sessionWasResumed = true;
    start({ resume: true, hint: `继续上次的录音（已 ${fmtClock(recordedSec * 1000)}），接着往后记。` });
  }

  async function saveTranscriptForInfo(info) {
    const segs = (info.merged || []).filter((s) => (s.text || '').trim()).map((s) => ({
      time: s.time, text: s.text, tr: s.tr || '', spk: Number(s.spk) || 0,
    }));
    if (!segs.length && !info.annotations.length) return { ok: false, error: '没有可保存的内容' };
    const res = await postJsonRetry('/api/save', {
      title: info.title || defaultTitle(),
      duration: fmtClock((info.durationSec || 0) * 1000),
      session: info.session,
      resume: true,
      basePath: knownTranscriptPath(info.session),
      segments: segs,
      annotations: info.annotations,
      shots: info.shots,
    }, 4, 1500);
    if (!res.ok) return { ok: false, error: (res.error && res.error.message) || '保存失败' };
    if (!res.data || !res.data.path) return { ok: false, error: '服务没有返回文件路径' };
    rememberDocPath('s:' + info.session, 'transcript', res.data.path);
    return { ok: true, path: res.data.path };
  }

  // 清空页面，准备从 00:00 开新一节；不动别的课程的草稿
  function clearPageForNewSession(opts = {}) {
    clearStored();
    hideBanner();               // 上一节的「已接回 / 没整理」提示别留到新一节
    segments = [];
    resetAnnotations();
    seqNo = 0;
    recordedSec = 0;
    sessionId = 'S' + Date.now();
    sessionBaseAt = 0;
    pageTitle = '';
    sessionTitle = '';
    pageCurated = true;
    dirty = false;
    restoredSameSession = false;
    sessionWasResumed = false;
    trQueue.length = 0;
    trBusy = false;
    stored.length = 0;
    recoverBusy = false;
    autoRecoverFails = 0;
    autoRecoverNextAt = 0;
    autoRecovering = false;
    lastRecoverErr = '';
    elTranscript.innerHTML = '<p class="empty" id="emptyHint">点右下角的「开始听课」，允许麦克风，讲到哪记到哪。</p>';
    resetShots();
    updateCamCount();
    const t = $('txTitle');
    if (t) t.textContent = '转写记录';
    const badge = $('txMode');
    if (badge) badge.classList.add('hidden');
    const wrap = document.querySelector('.transcript-wrap');
    if (wrap) wrap.classList.remove('restored');
    setStatus('idle');
    setStatsView('idle');
    setMainState('idle');
    btnPause.classList.add('is-collapsed');
    setClockText('00:00');
    elSegInfo.textContent = '今天';
    elFoot.textContent = opts.archivedPath
      ? '上一节转写稿已存：' + opts.archivedPath
      : '上一节转写稿已存，可以开始新的一节。';
    updateStats();
    syncNotesButton();
    updateModeChip();
    renderDraftBar();
  }

  async function doResumeBackground() {
    if (resumeBusy || !resumeInfo) return;
    let info = resumeInfo;
    setResumeBusy('等识别队列空闲…');
    showResumeError('');
    // 还有段在识别/排队时先不提交：等它们进页面，整理才不会漏字；等到超时也不硬等
    const idle = await waitForTranscribeIdle(45000, (n) => setResumeBusy(`等识别队列空闲（还有 ${n} 段）…`));
    if (!idle) {
      setResumeBusy(false);
      showResumeError('还有几段没识别完，先别开始；等它们传完再点一次。');
      return;
    }
    info = refreshResumeInfo(info);
    setResumeBusy('正在保存上次的转写稿…');
    const saved = await saveTranscriptForInfo(info);
    if (!saved.ok) {
      setResumeBusy(false);
      showResumeError('转写稿没存上，先别开始。检查本地服务后再试一次。');
      return;
    }
    if (!info.merged.length) {
      markSessionDone(info.session, info.title);
      closeResumeModal();
      clearPageForNewSession({ archivedPath: saved.path });
      openCourseModal();
      return;
    }
    setResumeBusy('正在提交后台整理…');
    const job = startJob(`后台整理 ${info.title}`);
    updateJob(job, {
      kind: 'background', draftTitle: info.title,
      draftSessionId: info.session,
      transcript: saved.path, detail: '提交后台整理…', pct: 1,
    });
    let serverJob = '';
    try {
      serverJob = await submitBackgroundNotes(info, job, saved.path);
    } catch (err) {
      updateJob(job, {
        status: 'error', detail: '提交失败：' + String(err.message || err).slice(0, 50),
        retryable: true, draftTitle: info.title, transcript: saved.path,
      });
      setResumeBusy(false);
      showResumeError('后台整理没提交上，先别开始；内容还在，可以稍后重试。');
      return;
    }
    updateJob(job, { serverJob, detail: '后台整理中…', pct: 2 });
    watchBackgroundJob(job, serverJob, info.title);
    setResumeBusy(false);
    closeResumeModal();
    clearPageForNewSession({ archivedPath: saved.path });
    openCourseModal();
  }

  async function doResumeClean() {
    if (resumeBusy || !resumeInfo) return;
    let info = resumeInfo;
    setResumeBusy('等识别队列空闲…');
    showResumeError('');
    // 清空前必须确认队列空了，否则刚录的文字还没回来就被清掉
    const idle = await waitForTranscribeIdle(45000, (n) => setResumeBusy(`等识别队列空闲（还有 ${n} 段）…`));
    if (!idle) {
      setResumeBusy(false);
      showResumeError('还有几段没识别完，先别清空；等它们传完再点一次。');
      return;
    }
    info = refreshResumeInfo(info);
    setResumeBusy('正在保存上次的转写稿…');
    const saved = await saveTranscriptForInfo(info);
    if (!saved.ok) {
      setResumeBusy(false);
      showResumeError('转写稿没存上，先别清空。检查本地服务后再试一次。');
      return;
    }
    markSessionDone(info.session, info.title);
    setResumeBusy(false);
    closeResumeModal();
    clearPageForNewSession({ archivedPath: saved.path });
    openCourseModal();
  }

  function requestStart() {
    if (running || startPending || mainState === 'busy') return;
    if (serviceStopped) {
      showBanner('服务已停止，先重新打开软件/启动脚本，等这页恢复后再开始。',
        { kind: 'error', sticky: true });
      return;
    }
    const info = collectUncurated();
    if (info.count > 0) openResumeModal(info);
    else start();
  }

  function resumeDraftFromBar() {
    const d = latestDraft();
    if (!d) return;
    const info = collectUncurated();
    if (info.count) openResumeModal(info);
  }

  function organizeDraftFromBar() {
    const d = latestDraft();
    if (!d) return;
    const hasPage = hasPageContent();
    if (hasPage && d.sessionId !== sessionId) {
      showBanner(`页面这节是《${pageTitle}》，和草稿《${d.title}》不是同一门课，先不合并。`,
        { kind: 'warning', sticky: true });
      return;
    }
    if (!hasPage) hydrateDraftToPage(d);
    generateNotes({ fromDraftBar: true });
  }


  let recordedSec = 0;
  let annotations = [];
  let annotationEdit = null;
  let annotationSessionClosed = false;
  let lastSampleRate = 44100;
  let silenceMs = 0;
  let noiseFloor = 0.02;    // 噪声底，只会往下收敛
  let speechSeen = false;   // 这段里出现过“明显高于噪声底”的声音       // 真实录到的秒数，时长以它为准（不受后台标签页节流影响）
  let currentLang = 'zh';

  // 会话与降级状态
  let dirty = false;                 // 当前页面上的内容有没有存过
  let sessionId = 'S' + Date.now();
  let mode = 'live';          // live=边听边识别，deferred=只存盘，结束后统一识别
  let failStreak = 0;
  let lastRecogErr = '';   // 最近一次识别失败的原因，降级时一并显示
  let seqNo = 0;
  const stored = [];          // 已存盘待识别的片段 {seq, timeLabel, node}
  const deferredUploads = new Map();
  const confirmedDeferred = new Map();
  let deferredUploadDb;
  let deferredUploadTimer;
  let recoverBusy = false;
  // 降级不是终点：服务连续正常 10 秒就自动补识别；失败 10s→30s 退避，不刷屏
  const AUTO_RECOVER_GRACE_MS = 10000;
  let serverOkSince = 0;       // 连续探活正常的起点（0=当前不正常）
  let autoRecoverFails = 0;
  let autoRecoverNextAt = 0;
  let autoRecovering = false;
  let autoRecoverTimer = null;
  let lastRecoverErr = '';     // 自动补识别失败原因，界面上要说清楚
  const recoverLog = [];       // 最近几轮补识别结果（调试/自检用）
  // 补识别并发：默认 3；任一失败立刻降到 1；连续 2 轮全成功升一级（最多 3）
  const RECOVER_MAX_CONCURRENCY = 3;
  let recoverConcurrency = RECOVER_MAX_CONCURRENCY;
  let recoverSuccessRounds = 0;
  let recoverInflight = 0;     // 正在飞的 /api/transcribe-file 数量
  let notesReady = false;     // 配了 DeepSeek KEY 才在结束时自动整理

  const STORE_KEY = 'lecture-transcribe:lastSession';
  const DRAFT_KEY = 'lecture-transcribe:pendingDraft';

  // ---------------- 未整理草稿（按课程名分开存，换课不覆盖） ----------------
  // { version:1, drafts:[{ title, at, updatedAt, sessionId, sessionBaseAt, recordedSec, shots, segments:[{at,time,text,tr,spk,seq}] }] }
  let draftStore = { version: 1, drafts: [] };
  let draftSaveTimer = null;
  let sessionWasResumed = false;

  // ---------------- 「这节已经整理完」的落盘标记 ----------------
  // 只放在内存里不够：关页/重开、后台整理在关页期间跑完，都会让用户又看到
  // 「上次还有 N 段没整理」，再点一次就把同一份稿子又存一份。
  const DONE_KEY = 'lt:doneSessions';      // { 's:<sessionId>' | 't:<标题>': 时间戳 }

  function loadDoneSessions() {
    try {
      const data = JSON.parse(localStorage.getItem(DONE_KEY) || '{}');
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (_) { return {}; }
  }

  function sessionIsDone(sid, title) {
    const map = loadDoneSessions();
    if (sid) return !!map['s:' + sid];
    return !!(title && map['t:' + title]);
  }

  // 把存档页标成「已整理」，重开时不再算未整理内容
  function markStoredCurated(sid) {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return;
      if (sid && data.sessionId && data.sessionId !== sid) return;
      data.curated = true;
      data.curatedAt = Date.now();
      localStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch (_) { /* 隐私模式忽略 */ }
  }

  // 整理完成（讲稿/笔记已生成）的统一收尾：清草稿 + 落盘完成标记
  function markSessionDone(sid, title, opts = {}) {
    const key = sid ? 's:' + sid : (title ? 't:' + title : '');
    if (key) {
      try {
        const map = loadDoneSessions();
        map[key] = Date.now();
        const keys = Object.keys(map).sort((a, b) => (Number(map[a]) || 0) - (Number(map[b]) || 0));
        keys.slice(0, Math.max(0, keys.length - 120)).forEach((k) => { delete map[k]; });
        localStorage.setItem(DONE_KEY, JSON.stringify(map));
      } catch (_) { /* 隐私模式忽略 */ }
    }
    // 就是当前这一页：立刻改成「已整理」，不用等下次重开
    const samePage = sid ? sid === sessionId : !!(title && title === (pageTitle || sessionTitle));
    if (samePage) {
      pageCurated = true;
      restoredSameSession = false;
    }
    if (opts.keepDraft !== true) removeDraft(title, sid);
    markStoredCurated(sid);
    if (samePage && typeof renderDraftBar === 'function') renderDraftBar();
  }

  // 这个 session 之前存过的转写稿路径（续录保存要写回同一份，不能新开一份）
  function knownTranscriptPath(sid) {
    if (!sid) return '';
    try {
      const entry = loadDocPathMap()['s:' + sid];
      return (entry && entry.transcript) || '';
    } catch (_) { return ''; }
  }

  function loadDrafts() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : (data && data.drafts);
      if (!Array.isArray(list)) return;
      draftStore = {
        version: 1,
        drafts: list
          .filter((d) => d && typeof d.title === 'string')
          .map((d) => ({
            title: d.title,
            at: Number(d.at) || 0,
            updatedAt: Number(d.updatedAt) || 0,
            sessionId: d.sessionId || '',
            sessionBaseAt: Number(d.sessionBaseAt) || 0,
            recordedSec: Number(d.recordedSec) || 0,
            annotations: copyAnnotations(d.annotations),
            shots: Array.isArray(d.shots) ? d.shots.filter((x) => x && x.name) : [],
            segments: Array.isArray(d.segments)
              ? d.segments.filter((s) => s && (s.text || '').trim()).map((s) => ({
                at: Number(s.at) || 0,
                time: s.time || '00:00',
                text: String(s.text || ''),
                tr: s.tr || '',
                spk: Number(s.spk) || 0,
                seq: Number(s.seq) || 0,
              }))
              : [],
          }))
          .filter((d) => draftCount(d))
          // 已经整理完的那一节，草稿就是残留：别再拿出来喊「上次没整理」
          .filter((d) => !sessionIsDone(d.sessionId, d.title)),
      };
    } catch (_) { draftStore = { version: 1, drafts: [] }; }
  }

  function saveDraftsNow() {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draftStore)); } catch (_) {}
  }

  function draftCount(d) {
    return d ? d.segments.filter((s) => (s.text || '').trim()).length + d.annotations.length : 0;
  }

  function contentCountLabel(subtitles, entries) {
    return [subtitles.length && `${subtitles.length} 段`, entries.length && `${entries.length} 条批注`]
      .filter(Boolean).join('、');
  }

  function draftFor(title, sid) {
    if (!title) return null;
    const list = draftStore.drafts.filter((d) => d.title === title);
    if (sid) return list.find((d) => d.sessionId === sid) || null;
    return list[0] || null;
  }

  function latestDraft() {
    return draftStore.drafts.filter((d) => draftCount(d) > 0)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
  }

  function ensureDraft(title, sid) {
    let d = sid ? draftFor(title, sid) : draftFor(title);
    if (!d) {
      d = {
        title, at: 0, updatedAt: Date.now(), sessionId: sid || '',
        sessionBaseAt: 0, recordedSec: 0, shots: [], segments: [], annotations: [],
      };
      draftStore.drafts.unshift(d);
    }
    return d;
  }

  function backgroundJobFor(draft) {
    return jobs.find((j) => (j.kind === 'background' || j.kind === 'finish') && j.status === 'running'
      && (draft.sessionId ? j.draftSessionId === draft.sessionId : j.draftTitle === draft.title)) || null;
  }

  // 两段列表合并去重：同一个 at 只留一条，后来者覆盖文字/译文；按 at 排序
  function mergeSegmentLists(base, extra) {
    const out = [];
    const byKey = new Map();
    const norm = (s, fromDraft) => ({
      at: Number(s.at) || 0,
      time: s.time || '00:00',
      text: String(s.text || ''),
      tr: s.tr || '',
      spk: Number(s.spk) || 0,
      seq: Number(s.seq) || 0,
      fromDraft,
    });
    const put = (s) => {
      if (!(s.text || '').trim()) return;
      const key = s.at ? `a${Math.round(s.at)}` : `s${s.seq}:${s.text.slice(0, 10)}`;
      if (byKey.has(key)) {
        const old = byKey.get(key);
        Object.assign(old, s, { fromDraft: old.fromDraft && s.fromDraft });
        return;
      }
      const item = norm(s, s.fromDraft);
      byKey.set(key, item);
      out.push(item);
    };
    (base || []).forEach((s) => put({ ...norm(s, true), fromDraft: true }));
    (extra || []).forEach((s) => put({ ...norm(s, false), fromDraft: false }));
    out.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
    return out;
  }

  function syncDraftFromSegments(title, list, meta = {}) {
    if (!title) return;
    const segs = (list || []).filter((s) => (s.text || '').trim());
    if (!segs.length && !meta.annotations?.length && !draftFor(title, meta.sessionId)) return;
    const d = ensureDraft(title, meta.sessionId || '');
    d.segments = mergeSegmentLists(d.segments, segs).map((s) => ({
      at: s.at, time: s.time, text: s.text, tr: s.tr || '', spk: Number(s.spk) || 0, seq: s.seq,
    }));
    d.updatedAt = Date.now();
    d.at = d.segments[0] ? d.segments[0].at : (d.at || Date.now());
    d.sessionId = meta.sessionId || d.sessionId || '';
    d.sessionBaseAt = Number(meta.sessionBaseAt) || d.sessionBaseAt || 0;
    d.recordedSec = Math.max(Number(d.recordedSec) || 0, Number(meta.recordedSec) || 0);
    if (Array.isArray(meta.shots)) d.shots = meta.shots;
    if (Array.isArray(meta.annotations)) d.annotations = copyAnnotations(meta.annotations);
    if (!draftCount(d)) {
      removeDraft(title, d.sessionId);
      return;
    }
    saveDraftsSoon();
    renderDraftBar();
  }

  function syncDraftFromPage() {
    if (pageCurated) return;
    const title = pageTitle || sessionTitle;
    if (!title) return;
    const segs = segments.map((s) => ({
      at: s.at, time: s.time, text: s.text, tr: s.tr || '',
      spk: spkLabels[String(s.seq)] || s.spk || 0, seq: s.seq,
    }));
    syncDraftFromSegments(title, segs, {
      sessionId,
      sessionBaseAt,
      recordedSec,
      annotations,
      shots: shots.map((x) => ({ sec: x.sec, name: x.name })),
    });
  }

  function saveDraftsSoon() {
    if (draftSaveTimer) return;
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      saveDraftsNow();
    }, 500);
  }

  function flushDraftSync() {
    if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
    syncDraftFromPage();
    saveDraftsNow();
  }

  function removeDraft(title, sid) {
    if (!title) return;
    const before = draftStore.drafts.length;
    // 没给 sid 就按标题全删；给了 sid 时，草稿自己没记 sid 的也算同一节（以前就是这样漏删的）
    draftStore.drafts = draftStore.drafts.filter((d) => {
      if (d.title !== title) return true;
      if (!sid) return false;
      if (!d.sessionId) return false;
      return d.sessionId !== sid;
    });
    if (draftStore.drafts.length !== before) {
      saveDraftsNow();
      renderDraftBar();
    }
  }

  // 这一节的草稿还在录/刚恢复，不算「上次没整理」
  function draftIsCurrent(d) {
    if (!d) return false;
    const title = pageTitle || sessionTitle;
    if (d.sessionId && d.sessionId === sessionId) {
      return running || restoredSameSession;
    }
    return !!(running && !d.sessionId && title && d.title === title);
  }

  function estimateRecordedSec() {
    let max = Number(recordedSec) || 0;
    segments.forEach((s) => {
      const sec = timeToSec(s.time);
      if (sec != null) max = Math.max(max, sec + segSeconds);
    });
    return max;
  }

  function draftBarInfo() {
    const runningBg = jobs.filter((j) => j.status === 'running' && j.kind === 'background');
    if (runningBg.length) {
      const names = runningBg.map((j) => `《${j.draftTitle || j.title}》`).slice(0, 2).join('');
      return {
        kind: 'job',
        text: `后台整理中：${names}${runningBg.length > 2 ? ` 等 ${runningBg.length} 个` : ''}`,
        count: 0,
      };
    }
    // 正在录的/刚接回来的这一节不算「上次」：否则录音时顶部一直挂着「还有 N 段没整理」
    const d = draftStore.drafts
      .filter((x) => draftCount(x) > 0 && !draftIsCurrent(x))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
    if (!d) return null;
    return {
      kind: 'draft',
      text: `上次还有 ${contentCountLabel(d.segments, d.annotations)}没整理（《${d.title}》，约 ${fmtClock((d.recordedSec || 0) * 1000)}）`,
      draft: d,
      count: draftCount(d),
    };
  }

  function renderDraftBar() {
    const el = $('draftBar');
    if (!el) return;
    const info = draftBarInfo();
    if (!info) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const textEl = $('draftBarText');
    if (textEl) textEl.textContent = info.text;
    const actions = $('draftBarActions');
    if (actions) actions.classList.toggle('hidden', info.kind !== 'draft');
    el.classList.toggle('is-job', info.kind === 'job');
  }

  function persistSession() {
    let saved = false;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        at: Date.now(),
        title: sessionTitle || pageTitle || '',
        sessionId,
        sessionBaseAt,
        recordedSec,
        seqNo,
        annotations,
        dirty,
        segments: segments.map((x) => ({
          seq: x.seq, at: x.at, time: x.time, text: x.text, tr: x.tr || '',
          spk: spkLabels[String(x.seq)] || 0,
        })),
        shots: shots.map((x) => ({ sec: x.sec, name: x.name })),
      }));
      saved = true;
    } catch (_) { /* 隐私模式等情况忽略 */ }
    scheduleDraftSync();
    return saved;
  }

  function scheduleDraftSync() {
    if (pageCurated) return;
    if (draftSaveTimer) return;
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      syncDraftFromPage();
      saveDraftsNow();
    }, 500);
  }

  // ------------------------------------------------------------ 已落盘文档清单
  // 粘贴 / 拖进来的图片要补进「已经存在」的转写稿、讲稿、笔记。路径存在本地，
  // 刷新页面或关掉再打开也能找到（服务端只接受知识库 / sessions 里的 .md）。
  const DOC_PATHS_KEY = 'lt:docPaths';

  function loadDocPathMap() {
    try {
      const raw = localStorage.getItem(DOC_PATHS_KEY);
      const map = raw ? JSON.parse(raw) : {};
      return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    } catch (_) { return {}; }
  }

  function rememberDocPath(key, kind, path) {
    if (!key || !path) return;
    try {
      const map = loadDocPathMap();
      const entry = map[key] && typeof map[key] === 'object' ? map[key] : {};
      entry[kind] = String(path);
      entry.at = Date.now();
      map[key] = entry;
      const keys = Object.keys(map);
      if (keys.length > 60) {
        keys.sort((a, b) => (Number(map[a].at) || 0) - (Number(map[b].at) || 0))
          .slice(0, keys.length - 60).forEach((k) => { delete map[k]; });
      }
      localStorage.setItem(DOC_PATHS_KEY, JSON.stringify(map));
    } catch (_) { /* 隐私模式忽略 */ }
  }

  function currentDocTitle() {
    return pageTitle || sessionTitle || (latestDraft() && latestDraft().title) || '';
  }

  function currentDocPaths() {
    const out = new Set();
    [lastArticlePath, lastNotesPath].forEach((p) => { if (p) out.add(p); });
    const map = loadDocPathMap();
    const keys = [];
    const title = currentDocTitle();
    if (title) keys.push('t:' + title);
    if (sessionId) keys.push('s:' + sessionId);
    keys.forEach((k) => {
      const entry = map[k];
      if (!entry) return;
      ['transcript', 'article', 'notes'].forEach((x) => { if (entry[x]) out.add(entry[x]); });
    });
    // 处理页里同一门课的历史文档（jobs 存在 localStorage，刷新后还在）
    try {
      const list = JSON.parse(localStorage.getItem(JOBS_KEY) || '[]');
      if (Array.isArray(list) && title) {
        list.forEach((j) => {
          const jt = String((j && (j.draftTitle || j.title)) || '');
          if (!jt || !(jt === title || jt.includes(title) || title.includes(jt))) return;
          [j.transcript, j.article, j.notes].forEach((p) => { if (p) out.add(p); });
        });
      }
    } catch (_) { /* 忽略坏数据 */ }
    return Array.from(out);
  }

  function restoreSession() {
    setTimeout(() => { if (!running) flashEmotion('05', '02', 1800); }, 400);   // 苏醒
    let data;
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return 0;
      data = JSON.parse(raw);
    } catch (_) { return 0; }
    if (!data) return 0;
    const list = data.segments || [];
    const storedDraft = data.sessionId && draftFor(data.title, data.sessionId);
    annotations = copyAnnotations(data.annotations ?? storedDraft?.annotations);
    // 这页已经整理过了（笔记/讲稿生成了）就别再接回成「未整理」：否则重开一次
    // 页面就又多一次「上次还有 N 段没整理」，点整理还会把整份稿子再存一遍。
    const pageDone = data.curated === true || sessionIsDone(data.sessionId, data.title);
    const count = list.length + annotations.length;
    restoredSameSession = count > 0 && !pageDone;
    if (Array.isArray(data && data.shots)) {
      shots = data.shots.filter((x) => x && x.name).map((x) => ({ sec: Number(x.sec) || 0, name: x.name }));
      updateCamCount();
      renderShotRows();       // 没有文字段时也要把图片显示回来
    }
    if (!count) return 0;

    pageTitle = data.title || '';
    sessionId = data.sessionId || sessionId;
    recordedSec = Number(data.recordedSec) || 0;
    const fallbackBase = Number(data.sessionBaseAt) || (Date.now() - recordedSec * 1000);
    sessionBaseAt = fallbackBase;
    if (!recordedSec) {
      list.forEach((item) => {
        const sec = timeToSec(item.time);
        if (sec != null) recordedSec = Math.max(recordedSec, sec + (Number(segSeconds) || 6));
      });
    }
    seqNo = Number(data.seqNo) || 0;

    elTranscript.innerHTML = '';
    segments = [];
    let maxSeq = 0;
    list.forEach((item, idx) => {
      const node = addSegmentRow(item.time || '00:00');
      node.x.classList.remove('pending');
      node.x.textContent = (item.text || '').trim() || '（（空））';
      if (item.tr) {
        node.tr.classList.remove('hidden');
        node.tr.textContent = item.tr;
      }
      // 老数据没有 at：用「当前时间 - 总时长 + 时间标签」兜底，保证顺序不丢
      const sec = timeToSec(item.time);
      const at = Number(item.at) || (sec != null
        ? fallbackBase + sec * 1000
        : Date.now() - (list.length - idx) * 1000);
      segments.push({
        seq: item.seq || 0, at, time: item.time, text: item.text || '', tr: item.tr || '',
        spk: Number(item.spk) || 0,
        trEl: node.tr, spkEl: node.spk, translated: !!item.tr, trDir: 'restored',
      });
      maxSeq = Math.max(maxSeq, item.seq || 0);
    });
    seqNo = Math.max(seqNo, maxSeq);
    pageCurated = pageDone;
    dirty = !pageDone && data.dirty === true;
    if (pageDone) removeDraft(pageTitle, sessionId);   // 已整理那节的残留草稿，就地清掉
    renderShotRows();          // 段落行建好后再把图片按时间插回去
    renderAnnotationRows();
    updateStats();
    syncNotesButton();
    const badge = $('txMode');
    if (badge) {
      const d = draftFor(pageTitle, sessionId);
      const pageKeys = new Set(list.map((s) => `a${Math.round(Number(s.at) || 0)}`));
      const extra = d ? d.segments.filter((s) => !pageKeys.has(`a${Math.round(Number(s.at) || 0)}`)).length : 0;
      badge.textContent = extra
        ? `上次的记录 ${contentCountLabel(list, annotations)} · 草稿里另有 ${extra} 段`
        : `上次的记录 ${contentCountLabel(list, annotations)}`;
      badge.classList.remove('hidden');
    }
    const wrap = document.querySelector('.transcript-wrap');
    if (wrap) wrap.classList.add('restored');
    if (!pageCurated) syncDraftFromPage();
    return count;
  }

  function clearStored() {
    try { localStorage.removeItem(STORE_KEY); } catch (_) {}
  }

  // ------------------------------------------------------------ 合并整理用

  function fmtMMSS(sec) {
    const total = Math.max(0, Math.floor(sec));
    return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
  }

  function normalizeSegAt(list, fallbackBase) {
    const base = Number(fallbackBase) || Date.now();
    return (list || []).filter((s) => (s.text || '').trim()).map((s, i) => ({
      ...s,
      at: Number(s.at) || (timeToSec(s.time) != null
        ? base + timeToSec(s.time) * 1000
        : base + i * 1000),
    }));
  }

  // 当前页 + 同课程名的未整理草稿合并；用最早一段做原点重排 mm:ss，保证单调递增
  function currentLessonScope() {
    return { session: sessionId, sessionBaseAt, recordedSec, shots, annotations };
  }

  function draftLessonScope(draft) {
    return { ...draft, session: draft.sessionId };
  }

  function mergeForNotes(pageList, title, forcedDraft, scope = currentLessonScope()) {
    const page = normalizeSegAt(pageList, scope.sessionBaseAt || Date.now());
    const d = forcedDraft || draftFor(title, scope.session);
    const lessonAnnotations = copyAnnotations(scope.annotations);
    const draft = d ? normalizeSegAt(d.segments, d.sessionBaseAt || scope.sessionBaseAt || Date.now()) : [];
    const pageKeys = new Set(page.map((s) => `a${Math.round(s.at)}`));
    const merged = mergeSegmentLists(draft, page).map((s) => ({
      at: s.at, time: s.time, text: s.text, tr: s.tr || '',
      spk: Number(s.spk) || 0, seq: Number(s.seq) || 0, fromDraft: s.fromDraft,
    }));
    merged.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
    const firstAt = merged[0]?.at || 0;
    const origin = (lessonAnnotations.length && scope.sessionBaseAt) || firstAt;
    let last = -1;
    merged.forEach((s) => {
      let sec = Math.max(0, Math.round((s.at - origin) / 1000));
      if (!lessonAnnotations.length && sec <= last) sec = last + 1;
      s.time = fmtMMSS(sec);
      last = sec;
    });
    const added = merged.filter((s) => s.fromDraft && !pageKeys.has(`a${Math.round(s.at)}`)).length;
    return {
      title,
      segments: merged,
      annotations: lessonAnnotations,
      added,
      durationSec: Math.max(last + 1, Number(scope.recordedSec) || 0, Number(d && d.recordedSec) || 0,
        ...lessonAnnotations.map((item) => item.offsetMs / 1000)),
      shots: (Array.isArray(d && d.shots) && d.shots.length ? d.shots : scope.shots.map((x) => ({ sec: x.sec, name: x.name }))),
    };
  }

  function otherDraftTitles(title) {
    return draftStore.drafts.filter((d) => d.title !== title && draftCount(d) > 0)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function renderSegmentsToTranscript() {
    elTranscript.innerHTML = '';
    segments.forEach((rec) => {
      const node = addSegmentRow(rec.time || '00:00');
      node.x.classList.remove('pending');
      if ((rec.text || '').trim()) node.x.textContent = rec.text;
      else { node.x.textContent = '（（空））'; }
      if (rec.tr) {
        node.tr.classList.remove('hidden');
        node.tr.textContent = rec.tr;
      }
      rec.trEl = node.tr;
      rec.spkEl = node.spk;
    });
    paintSpeakers();
    renderShotRows();
    renderAnnotationRows();
  }

  function ensureTranscriptRows() {
    const rows = elTranscript.querySelectorAll('.seg').length;
    const usable = segments.filter((s) => (s.text || '').trim()).length;
    if ((usable && rows < usable) ||
      (annotations.length && !elTranscript.querySelector('.annotation-row'))) renderSegmentsToTranscript();
  }

  function hydrateDraftToPage(d) {
    if (!d || !draftCount(d)) return false;
    resetAnnotations();
    annotations = copyAnnotations(d.annotations);
    pageTitle = d.title;
    sessionTitle = d.title;
    sessionId = d.sessionId || sessionId || ('S' + Date.now());   // 老草稿没记 sessionId 时沿用页面这一节
    recordedSec = Number(d.recordedSec) || 0;
    sessionBaseAt = Number(d.sessionBaseAt) || (Date.now() - recordedSec * 1000);
    shots = d.shots.map((x) => ({ sec: Number(x.sec) || 0, name: x.name }));
    updateCamCount();
    elTranscript.innerHTML = '';
    segments = [];
    let maxSeq = 0;
    const sorted = d.segments.slice().sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
    sorted.forEach((item) => {
      const node = addSegmentRow(item.time || '00:00');
      node.x.classList.remove('pending');
      node.x.textContent = (item.text || '').trim() || '（（空））';
      if (item.tr) {
        node.tr.classList.remove('hidden');
        node.tr.textContent = item.tr;
      }
      if (diarizeEnabled && item.spk) spkLabels[String(item.seq)] = item.spk;
      segments.push({
        seq: Number(item.seq) || 0,
        at: Number(item.at) || sessionBaseAt,
        time: item.time || '00:00',
        text: item.text || '',
        tr: item.tr || '',
        spk: Number(item.spk) || 0,
        trEl: node.tr,
        spkEl: node.spk,
        translated: !!item.tr,
        trDir: 'restored',
      });
      maxSeq = Math.max(maxSeq, Number(item.seq) || 0);
    });
    seqNo = maxSeq;
    recordedSec = Math.max(recordedSec, estimateRecordedSec());
    pageCurated = false;
    dirty = annotations.length > 0;
    const t = $('txTitle');
    if (t) t.textContent = pageTitle;
    const badge = $('txMode');
    if (badge) {
      badge.textContent = `上次的记录 ${contentCountLabel(segments, annotations)}`;
      badge.classList.remove('hidden');
    }
    const wrap = document.querySelector('.transcript-wrap');
    if (wrap) wrap.classList.add('restored');
    renderSegmentsToTranscript();
    updateStats();
    syncNotesButton();
    renderDraftBar();
    return true;
  }

  // 点「开始听课」前先看有没有还没整理的内容。返回值直接喂给三选一弹窗。
  function collectUncurated() {
    const pageSegs = segments.filter((s) => (s.text || '').trim());
    const hasPage = !pageCurated && !annotationSessionClosed && hasPageContent();
    const title = pageTitle || sessionTitle;
    const d = hasPage ? draftFor(title, sessionId) : latestDraft();
    if ((!hasPage && !d) || (d && backgroundJobFor(d))) return { count: 0 };
    const scope = hasPage ? currentLessonScope() : draftLessonScope(d);
    const mergedInfo = mergeForNotes(hasPage ? pageSegs : [], hasPage ? title : d.title, d, scope);
    const count = mergedInfo.segments.length + mergedInfo.annotations.length;
    const firstAt = mergedInfo.segments[0]?.at || scope.sessionBaseAt;
    const lastAt = mergedInfo.segments[mergedInfo.segments.length - 1]?.at;
    const durationSec = Math.max(mergedInfo.durationSec, hasPage ? estimateRecordedSec() : 0,
      lastAt ? Math.round((lastAt - firstAt) / 1000) + segSeconds : 0);
    return {
      count,
      title: mergedInfo.title || '上一节',
      session: scope.session,
      durationSec,
      draft: d,
      merged: mergedInfo.segments,
      annotations: mergedInfo.annotations,
      shots: mergedInfo.shots,
      hasPage,
      startedAt: firstAt ? new Date(firstAt) : null,
    };
  }

  // ------------------------------------------------------------ 工具

  const fmtClock = (ms) => {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
  };

  const durationMs = () => recordedSec * 1000;
  const durationText = () => fmtClock(durationMs());

  window.__lastError = '';
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason || {};
    window.__lastError = 'Promise: ' + (r.message || r) + ' @' + ((r.stack || '').split('\\n')[1] || '');
    paintScriptErrorBanner('脚本异常：' + (r.message || r));
  });
  // 自测钩子：确定性触发一次上报
  window.__errTest = (msg) => reportClientError('qa', new Error(msg || 'qa error'), 'hook');

  window.addEventListener('error', (e) => {
    window.__lastError = (e.message || '') + ' @' + (e.lineno || '?');
    paintScriptErrorBanner('脚本出错：' + (e.message || '未知') + '（行 ' + (e.lineno || '?') + '）');
  });

  // 横幅统一规则（所有调用同一套，2026-11 收口）：
  //   · 每个横幅都有 ×，点掉立即隐藏；
  //   · 默认 3 秒自动消失（info / success / 进度 / 取消类）；
  //   · 只有三类允许常驻，必须显式传 { sticky: true }：错误/失败、需要用户操作的警告；
  //     以及带 action 的重试横幅（带 action 且没显式给 autoHide 时自动常驻）；
  //   · opts: { autoHide, sticky, action: {label, onClick}, kind: 'info'|'success'|'warning'|'error' }
  //   · 文字、动作按钮、× 是横幅里的兄弟节点，按钮不压字；点按钮只跑 onClick，不关横幅。
  const BANNER_HIDE_MS = 3000;
  let bannerTimer = null;

  // 横幅内容可能在别处（全局 error 处理）被直接写 textContent 冲掉，这里按需补回文字节点
  function bannerTextBox() {
    let text = elBanner.querySelector('.banner-text');
    if (text) return text;
    elBanner.textContent = '';
    text = document.createElement('span');
    text.className = 'banner-text';
    text.id = 'bannerText';
    elBanner.appendChild(text);
    return text;
  }

  // 按钮只属于「这一次」的 action：换提示、自动消失、手动关闭都把它摘掉，
  // 不能只加 hidden——否则 textContent 里会残留「重试」，DOM 也一直挂着旧按钮。
  function clearBannerAction() {
    elBanner.querySelectorAll('.banner-action').forEach((btn) => {
      btn.onclick = null;
      btn.remove();
    });
  }

  // × 永远在（包括全局脚本异常横幅）：和动作按钮同体系，28px 高、方形，不占文字宽度。
  // 用函数声明（会提升），全局 error 处理在 showBanner 初始化前也能补出关闭键。
  function ensureBannerClose() {
    let btn = elBanner.querySelector('.banner-close');
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'bannerClose';
    btn.className = 'btn btn-outline banner-close';
    btn.setAttribute('aria-label', '关闭提示');
    btn.title = '关闭';
    btn.textContent = '×';
    btn.onclick = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      hideBanner();
    };
    elBanner.appendChild(btn);
    return btn;
  }

  // 全局脚本异常走同一套横幅：有文字节点、有 ×，并清掉正在倒计时的自动消失（错误必须常驻）。
  // 函数声明会提升，全局 error 处理在横幅模块初始化前也能用（极早期异常走 catch 的朴素写法）。
  function paintScriptErrorBanner(text) {
    const b = $('banner');
    if (!b) return;
    try {
      // 先摘掉上一条横幅的 action（例如「重试」），脚本异常横幅只留文字和 ×
      clearBannerAction();
      bannerTextBox().textContent = text;
      b.classList.remove('kind-info', 'kind-success', 'kind-warning');
      b.classList.add('kind-error');
      b.dataset.kind = 'error';
      b.classList.remove('hidden', 'fade-out');
      if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
      ensureBannerClose();
    } catch (_) {
      b.textContent = text;
      b.classList.remove('hidden');
      ensureBannerClose();
    }
  }

  const showBanner = (msg, opts = null) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    const action = o.action && typeof o.action.onClick === 'function' ? o.action : null;
    // action 默认常驻（除非显式给了 autoHide）；sticky 一律不自动消失
    const sticky = o.sticky === true || (!!action && o.autoHide == null);
    const autoHide = sticky ? 0 : (Number(o.autoHide) > 0 ? Number(o.autoHide) : BANNER_HIDE_MS);
    const kind = o.kind || 'info';
    // 健康轮询等会重复报同一条：已经显示着就不重建，避免闪、重置计时
    if (!elBanner.classList.contains('hidden')
        && !elBanner.classList.contains('fade-out')
        && bannerTimer === null
        && !action
        && bannerTextBox().textContent === msg) {
      return;
    }
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
    elBanner.classList.remove('fade-out');
    bannerTextBox().textContent = msg;
    elBanner.dataset.kind = kind;
    elBanner.classList.remove('kind-info', 'kind-success', 'kind-warning', 'kind-error');
    elBanner.classList.add('kind-' + kind);
    clearBannerAction();
    ensureBannerClose();
    if (action) {
      // 复用横幅按钮的既有样式（.banner-action 已定高 28 / 字号 12）
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'bannerAction';
      btn.className = 'btn btn-outline banner-action';
      btn.textContent = action.label || '重试';
      // 用 onclick 覆盖，不叠加监听；阻止冒泡，点按钮不算点了横幅
      btn.onclick = (e) => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        action.onClick();
      };
      elBanner.appendChild(btn);
    }
    elBanner.classList.remove('hidden');
    if (autoHide > 0) {
      bannerTimer = setTimeout(() => {
        bannerTimer = null;
        elBanner.classList.add('fade-out');
        bannerTimer = setTimeout(() => {
          bannerTimer = null;
          clearBannerAction();
          elBanner.classList.add('hidden');
          elBanner.classList.remove('fade-out');
        }, 300);
      }, Math.max(0, autoHide - 300));
    }
  };
  const hideBanner = () => {
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
    clearBannerAction();
    elBanner.classList.remove('fade-out');
    elBanner.classList.add('hidden');
  };

  // 自测钩子（和 __openCourse 同类，只走横幅本身，不碰业务流程）：
  // __bannerTest('文字', {kind:'error', sticky:true}) 用来验证 × / 自动消失 / 常驻
  window.__bannerTest = (msg, opts) => {
    showBanner(String(msg == null ? '' : msg), opts || {});
    return elBanner.classList.contains('hidden') ? 'hidden' : 'shown';
  };

  const setStatus = (state) => {
    elDot.className = 'dot';
    if (state === 'live') elDot.classList.add('live');
    if (state === 'paused') elDot.classList.add('paused');
  };

  // ------------------------------------------------------------ 表情球

  let ball = null;
  let toneFollow = true;      // 点小球可以暂停「跟着语气变」，工作状态仍照常
  let runToken = 0;           // 每开一节 +1；旧的收尾流程看到变化就自动退出
  const TONE_EMOTION = { '😮': '13', '🤔': '11', '😌': '19', '🙂': '02', '😴': '00' };

  let ballInited = false;

  function initBall() {
    const box = $('ball');
    if (!box || !window.EmotionBall || ballInited) return;
    ballInited = true;
    box.innerHTML = '';   // 清掉上一次失败留下的半成品，避免叠出两个球
    try {
      ball = EmotionBall.create(box, {
        emotion: '02', shape: 'blob', eyeScale: 1.45, lite: true,
      });
    } catch (err) {
      console.warn('表情球初始化失败：', err);
    }
  }


  // 短暂显示某个表情，然后回到常态
  let emotionBackTimer = null;
  function flashEmotion(id, backTo, ms) {
    setEmotion(id);
    clearTimeout(emotionBackTimer);
    if (backTo) emotionBackTimer = setTimeout(() => setEmotion(backTo), ms || 2200);
  }

  // 点小球：随机换一个表情 + 水球回弹
  const TAP_FACES = ['10', '11', '13', '14', '17', '20', '21', '03', '07', '31'];
  const FACE_NAME = {
    '10': '开心', '11': '疑惑', '13': '惊讶', '14': '害羞', '17': '慌张',
    '20': '困惑', '21': '生气', '03': '好奇', '07': '抖动唤醒', '31': '接收任务',
  };
  let tapCount = 0;
  let tapCountTimer = null;

  function tapBall() {
    const dock = $('ballDock');
    if (dock) {
      dock.classList.remove('is-tapped');
      void dock.offsetWidth;
      dock.classList.add('is-tapped');
      setTimeout(() => dock.classList.remove('is-tapped'), 500);
    }
    if (mainState === 'idle' && !running) setEmotion('07');   // 抖动唤醒
    tapCount += 1;
    clearTimeout(tapCountTimer);
    tapCountTimer = setTimeout(() => { tapCount = 0; }, 12000);
    if (tapCount >= 3) {
      setEmotion('14');                       // 害羞：被戳太多次
      elFoot.textContent = '别戳了，它害羞了。';
      clearTimeout(emotionBackTimer);
      emotionBackTimer = setTimeout(() => setEmotion(running ? '16' : '02'), 2200);
      return;
    }
    const face = TAP_FACES[Math.floor(Math.random() * TAP_FACES.length)];
    setEmotion(face);
    elFoot.textContent = `它换了个表情：${FACE_NAME[face]}。`;
    clearTimeout(emotionBackTimer);
    emotionBackTimer = setTimeout(() => setEmotion(running ? '16' : '02'), 2600);
  }

  function setEmotion(id) {
    if (!ball || !id) return;
    try { ball.setEmotion(id); } catch (_) {}
  }

  // 只有「语气」这条线受点击开关控制，录音/整理/出错这些状态不受影响
  function setToneEmotion(id) {
    if (!toneFollow) return;
    setEmotion(id);
  }

  setTimeout(() => { initBall(); initSpectrum(); initStage(); loadConfig(); }, 0);   // 尽早跑，不被后面的绑定拖累

  // ------------------------------------------------------------ 连接状态

  let connAsrOk = false, connNotesOk = false;
  let lastAsrMsg = '', lastNotesMsg = '';
  let connAsrBad = false, connNotesBad = false;   // 只有 KEY 被拒 / 本地模型缺失才算「确定坏」
  let connAsrLocal = true;                        // 最近一次 health 说识别走本地

  const CONN_CACHE = 'lecture-transcribe:conn';

  function cacheConn(kind, ok) {
    try {
      const c = JSON.parse(localStorage.getItem(CONN_CACHE) || '{}');
      c[kind] = ok ? Date.now() : 0;
      localStorage.setItem(CONN_CACHE, JSON.stringify(c));
    } catch (_) {}
  }

  function cachedConn(kind) {
    try {
      const c = JSON.parse(localStorage.getItem(CONN_CACHE) || '{}');
      return (c[kind] || 0) > 0;
    } catch (_) { return false; }
  }

  function paintConn(el, state, msg) {
    if (!el) return;
    el.classList.remove('ok', 'bad', 'checking', 'unknown');
    if (state) el.classList.add(state);
  }

  const HEALTH_INTERVAL = 90000;
  let healthTimer = null;

  function startHealthPolling() {
    if (healthTimer) return;
    healthTimer = setInterval(() => {
      if (!document.hidden && !serverDown) checkHealth();
    }, HEALTH_INTERVAL);
    document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      setEmotion('06');                       // 休眠
    } else if (!running) {
      flashEmotion('05', '02', 1500);         // 回来先苏醒
    }
      if (!document.hidden && !serverDown) checkHealth();
    });
  }

  let healthChecking = false;
  async function checkHealth() {
    if (healthChecking || serverDown) return;
    healthChecking = true;
    try {
      await checkHealthOnce();
    } finally {
      healthChecking = false;
    }
  }

  async function checkHealthOnce() {
    if (serverDown) return;
    setEmotion('36');                // 联网加载
    paintConn(elConnAsr, 'checking', '正在检测识别服务…');
    paintConn(elConnNotes, 'checking', '正在检测 DeepSeek…');

    let data;
    try {
      const res = await fetch('/api/health');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
    } catch (err) {
      // 拿不到检测结果（旧版服务、网络抖动）：沿用上次「连通过」的记忆，不判红
      const asrOk = cachedConn('asr');
      const notesOk = cachedConn('notes');
      connAsrOk = asrOk; connNotesOk = notesOk;
      connAsrBad = false; connNotesBad = false;
      paintConn(elConnAsr, asrOk ? 'ok' : '', asrOk ? '上次连接正常（本次没查成）' : '暂时查不到状态');
      paintConn(elConnNotes, notesOk ? 'ok' : '', notesOk ? '上次连接正常（本次没查成）' : '暂时查不到状态');
      applyGate();
      return;
    }

    const asr = data.asr || {};
    const notes = data.notes || {};
    connAsrLocal = (asr.mode || '') !== 'cloud';   // local / stream / youdao 的正式稿都在本机
    connAsrOk = !!asr.ok;
    connNotesOk = !!notes.ok;
    connAsrBad = !!asr.definitive && !asr.ok;
    connNotesBad = !!notes.definitive && !notes.ok;

    if (connAsrOk) cacheConn('asr', true);
    if (connNotesOk) cacheConn('notes', true);

    lastAsrMsg = asr.msg || '';
    lastNotesMsg = notes.msg || '';
    paintConn(elConnAsr, connAsrOk ? 'ok' : (connAsrBad ? 'bad' : ''),
      (connAsrLocal ? '本地识别（离线）' : '硅基流动 · 语音识别') + ' — ' + (asr.msg || '未知'));
    paintConn(elConnNotes, connNotesOk ? 'ok' : (connNotesBad ? 'bad' : ''),
      'DeepSeek · 整理笔记 — ' + (notes.msg || '未知'));
    // 设置面板里那行模型状态也跟着刷新（本地模式才有意义）
    if (lastCfg && Object.keys(lastCfg).length) renderAsrState(asr);

    applyGate();
    startHealthPolling();
  }

  // 只有 KEY 被明确拒绝才拦；查不到状态时放行，不耽误上课
  let gateBlocked = false;
  function applyGate() {
    if (serviceStopped) {
      if (btnMain) btnMain.disabled = true;
      return;
    }
    const blocked = connAsrBad || connNotesBad;
    if (btnMain) {
      btnMain.disabled = false;         // 永远可点：点了会告诉你为什么不能开始
      }
    if (blocked) setEmotion('20');   // 困惑：KEY 不对 / 本地模型缺失
    if (blocked) {
      const missing = [];
      if (connAsrBad) missing.push(connAsrLocal ? '本地识别模型' : '硅基流动（识别）');
      if (connNotesBad) missing.push('DeepSeek（整理）');
      const why = connNotesBad ? (lastNotesMsg || '') : (lastAsrMsg || '');
      // 本地模型缺失不是「KEY 被拒绝」，措辞要分开，别让人去翻 KEY
      const head = (connAsrBad && connAsrLocal && !connNotesBad)
        ? `${missing[0]}不可用。`
        : `${missing.join(' 和 ')} 的 KEY 被拒绝。`;
      showBanner(`${head}${why ? why + '。' : ''}`
        + '到「设置」核对后保存，或点右上角标签重测。', { kind: 'error', sticky: true });
    } else if (gateBlocked) {
      // 只清掉自己报的 KEY 提示，别把「已接回上次记录」这类提示顺手抹掉
      hideBanner();
    }
    gateBlocked = blocked;
  }

  // 「生成笔记」常驻：有内容才可点，没内容保持禁用
  // 液晶计时：七段数码管，用 SVG 画，不依赖字体
  const SEG_MAP = {
    '0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc',
    '5': 'afgcd', '6': 'afgedc', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg',
  };
  const SEG_RECT = {
    a: [4.6, 0.8, 16.8, 4.4], b: [20, 3.6, 4.4, 15.4], c: [20, 23, 4.4, 15.4], d: [4.6, 37.2, 16.8, 4.4],
    e: [1.6, 23, 4.4, 15.4], f: [1.6, 3.6, 4.4, 15.4], g: [4.6, 19, 16.8, 4.4],
  };
  function segDigit(ch) {
    const lit = SEG_MAP[ch] || '';
    let out = '';
    Object.keys(SEG_RECT).forEach((k) => {
      const r = SEG_RECT[k];
      const on = lit.indexOf(k) >= 0;
      out += '<rect x="' + r[0] + '" y="' + r[1] + '" width="' + r[2] + '" height="' + r[3]
        + '" rx="1.8" fill="' + (on ? 'currentColor' : 'rgba(37,48,60,.07)') + '"/>';
    });
    return '<svg width="21" height="34" viewBox="0 0 26 42" style="width:21px;height:34px;display:block">'
      + out + '</svg>';
  }
  function segColon() {
    return '<svg width="7" height="34" viewBox="0 0 9 42" style="width:7px;height:34px;display:block">'
      + '<rect x="3" y="12" width="4" height="4" rx="1.2" fill="currentColor"/>'
      + '<rect x="3" y="26" width="4" height="4" rx="1.2" fill="currentColor"/></svg>';
  }

  // 小时进度：本节累计，满 60 分钟长出一格，最多 24 格
  let hourDone = 0;

  // 满格瞬间：进度条先缩成一颗小方块，再落到下方累积区
  function flyHourChip(fill, target, to) {
    const from = fill.getBoundingClientRect();
    const chip = document.createElement('div');
    chip.className = 'hour-chip-fly';
    chip.style.left = from.left + 'px';
    chip.style.top = from.top + 'px';
    chip.style.width = from.width + 'px';
    chip.style.height = from.height + 'px';
    document.body.appendChild(chip);
    void chip.offsetWidth;

    // 用 transform 做位移和缩放：不触发布局，也不会被 width 过渡干扰
    const dx = to.left - from.left;
    const dy = to.top - from.top;
    const sx = Math.max(0.04, to.width / Math.max(1, from.width));
    const sy = Math.max(0.04, to.height / Math.max(1, from.height));
    chip.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')';
    chip.style.borderRadius = '4px';

    const k = document.body.classList.contains('hourslow') ? 4 : 1;
    fill.style.opacity = '0';
    setTimeout(() => {
      target.classList.add('landed');
      chip.classList.add('fade');
      setTimeout(() => chip.remove(), 240 * k);
    }, 470 * k);
  }

  function updateHourMeter(sec) {
    const box = $('hourSquares'), fill = $('hourFill');
    const cap = $('hourText'), next = $('hourNext');
    if (!box || !fill) return;
    const hours = Math.min(24, Math.floor(sec / 3600));
    const mins = Math.floor((sec % 3600) / 60);

    if (hours > hourDone) {
      // 把这一格补上（可能一次跨多格，逐格补动画）
      for (let i = box.children.length; i < hours; i += 1) {
        const sq = document.createElement('i');
        box.appendChild(sq);
        const r = sq.getBoundingClientRect();      // 先量真实位置
        if (i === hours - 1) {
          sq.className = 'pending';                // 最后一格藏着等飞落
          flyHourChip(fill, sq, {
            left: r.left, top: r.top, width: r.width, height: r.height,
          });
        } else {
          sq.className = 'landed';                 // 跨多格时，前面的直接落位
        }
      }
      hourDone = hours;
      setTimeout(() => {
        fill.style.opacity = '1';
        fill.style.width = '0%';
      }, 520);
    } else {
      fill.style.width = ((sec % 3600) / 3600 * 100).toFixed(2) + '%';
    }

    if (cap) cap.textContent = '本小节 · ' + mins + ' 分';
    if (next) next.textContent = hours >= 24 ? '已满 24 格' : '已攒 ' + hours + ' 格 · 满 60 分再攒一格';
  }

  // 测试钩子：?hourtest=1 时可用 console 驱动小时进度
  if (location.search.indexOf('hourslow') >= 0) document.body.classList.add('hourslow');
  if (location.search.indexOf('mdtest') >= 0) {
    window.__mdTest = (txt) => mdToHtml(txt);
  }

  if (location.search.indexOf('hourtest') >= 0) {
    window.__hourTest = (sec) => updateHourMeter(sec);
  }

  function resetHourMeter() {
    hourDone = 0;
    const box = $('hourSquares'), fill = $('hourFill');
    if (box) box.innerHTML = '';
    if (fill) { fill.style.width = '0%'; fill.style.opacity = '1'; }
    const cap = $('hourText'), next = $('hourNext');
    if (cap) cap.textContent = '本小节 · 0 分';
    if (next) next.textContent = '满 60 分攒一格';
  }

  function setClockText(str) {
    const box = $('lcdBox');
    const txt = $('clockText');
    if (txt) txt.textContent = str;
    if (!box) return;
    const clean = String(str).replace(/[^0-9:]/g, '');
    if (!clean) return;
    box.innerHTML = clean.split('').map((c) => (c === ':' ? segColon() : segDigit(c))).join('');
  }

  function setPauseLabel(text) {
    if (!btnPause) return;
    btnPause.setAttribute('aria-label', text);
    const el = $('pauseText');
    if (el) el.textContent = text;
  }

  function syncNotesButton() {
    if (!btnNotes) return;
    const hasTranscript = segments.some((s) => (s.text || '').trim());
    const has = hasTranscript || annotations.length > 0;
    const label = has && !hasTranscript ? '保存批注转写稿' : '生成笔记';
    btnNotes.setAttribute('aria-label', label);
    const text = btnNotes.querySelector('.notes-label');
    if (text) text.textContent = label;
    btnNotes.disabled = !has || serviceStopped;
    const wasReady = btnNotes.classList.contains('is-ready');
    btnNotes.classList.toggle('is-ready', has);
    // 从「还不能用」变成「能用」的瞬间，分裂一次
    if (hasTranscript && !wasReady) {
      btnNotes.classList.remove('is-budding');
      void btnNotes.offsetWidth;
      btnNotes.classList.add('is-budding');
      setTimeout(() => btnNotes.classList.remove('is-budding'), 620);
    }
  }

  function setModeText(text, cls) {
    const el = $('modeChip');
    if (!el) return;
    el.className = 'mode-chip' + (cls ? ' ' + cls : '');
    el.textContent = text;
  }


  // ------------------------------------------------------------ 统计卡
  let statsData = { today: {}, week: [] };
  let statsView = 'idle';

  function fmtInt(n) {
    const v = Number(n) || 0;
    return v.toLocaleString('zh-CN');
  }

  function fmtMinutes(n) {
    const m = Math.max(0, Math.round(Number(n) || 0));
    if (m < 60) return `${m}<small>分</small>`;
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r ? `${h}<small>小时</small>${r}<small>分</small>` : `${h}<small>小时</small>`;
  }

  function paintNum(el, html) {
    if (!el) return;
    el.innerHTML = html;
    el.classList.remove('num-in');
    void el.offsetWidth;
    el.classList.add('num-in');
  }

  function renderWeekBars() {
    const box = $('weekBars');
    if (!box) return;
    if (statsView === 'recording') {   // 录音时这块整个让位，连提示也不留
      box.innerHTML = '';
      box.classList.remove('is-empty');
      return;
    }
    const week = (statsData.week || []).slice(0, 7);
    if (!week.length) { box.innerHTML = ''; return; }
    const peaks = week.map((v) => Number(v) || 0);
    if (Math.max(...peaks) === 0) {
      box.classList.add('is-empty');
      box.innerHTML = '<span class="week-empty">这周还没有记录</span>';
      return;
    }
    box.classList.remove('is-empty');
    const max = Math.max(1, ...peaks);
    const todayIdx = (new Date().getDay() + 6) % 7;
    const names = ['一', '二', '三', '四', '五', '六', '日'];
    box.innerHTML = week.map((v, i) => {
      const h = Math.max(6, Math.round((Number(v) || 0) / max * 100));
      const on = i === todayIdx ? ' class="on"' : '';
      return `<i style="height:${h}%"${on}></i>`;
    }).join('');
  }

  // 文字换值：先淡出，换完再淡入；同一元素连续调用时只保留最后一次
  function swapText(el, text, delay = 0) {
    if (!el) return;
    if (el.textContent === String(text)) return;
    clearTimeout(el._swapTimer);
    el.classList.add('is-out');
    el._swapTimer = setTimeout(() => {
      el.textContent = text;
      el.classList.remove('is-out');
      el.classList.add('is-in');
      void el.offsetWidth;
      requestAnimationFrame(() => el.classList.remove('is-in'));
    }, 140 + delay);
  }

  // 数字滚动：从当前显示值补到目标值
  function animateNum(el, to, ms = 420, delay = 0) {
    if (!el) return;
    const target = Number(to) || 0;
    const raw = (el.textContent || '').replace(/[^\d.]/g, '');
    const from = Number(raw) || 0;
    if (from === target) { el.textContent = fmtInt(target); return; }
    clearTimeout(el._numTimer);
    el._numTimer = setTimeout(() => {
      const t0 = performance.now();
      const tick = (now) => {
        const k = Math.max(0, Math.min(1, (now - t0) / ms));
        const eased = 1 - Math.pow(1 - k, 3);
        el.textContent = fmtInt(Math.round(from + (target - from) * eased));
        if (k < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, delay);
  }

  function paintIdleStats() {
    const t = statsData.today || {};
    const mins = Math.max(0, Math.round(Number(t.minutes) || 0));
    setClockText(String(mins));
    const unit = $('clockUnit');
    if (unit) unit.textContent = '分';
    const txt = $('clockText');
    if (txt) txt.textContent = `${mins} 分`;
    swapText($('kpiBigLabel'), '时长');
    const grid = $('kpiGrid');
    if (!grid) return;
    const names = { sessions: '节课', segments: '段落', chars: '字数', notes: '笔记' };
    const vals = {
      sessions: fmtInt(t.sessions),
      segments: fmtInt(t.segments),
      chars: fmtInt(t.chars),
      notes: fmtInt(t.notes),
    };
    grid.querySelectorAll('.kpi').forEach((cell, i) => {
      const key = cell.dataset.key;
      cell.classList.remove('warn');
      const sp = cell.querySelector('span');
      if (sp) swapText(sp, names[key] || '', i * 40);
      const b = cell.querySelector('b');
      const t = statsData.today || {};
      const num = { sessions: t.sessions, segments: t.segments, chars: t.chars, notes: t.notes }[key];
      if (b) animateNum(b, num || 0, 420, i * 40);
    });
  }

  function paintRecordingStats() {
    const grid = $('kpiGrid');
    if (!grid) return;
    const names = ['段落', '字数', '译文', '待识别'];
    grid.querySelectorAll('.kpi').forEach((cell, i) => {
      const sp = cell.querySelector('span');
      if (sp) swapText(sp, names[i] || '', i * 40);
    });
    updateStats();
  }

  async function loadStats() {
    try {
      const res = await fetch('/api/stats');
      const data = await res.json();
      if (data && data.today) statsData = data;
    } catch (_) { /* 保底：沿用旧数据 */ }
    renderWeekBars();
    if (statsView === 'idle') paintIdleStats();
  }

  // 兜底：让按钮形态永远跟 running 对齐，避免某个分支漏调 setMainState
  function syncMainState() {
    if (!btnMain || mainState === 'busy') return;
    if (running && mainState !== 'recording') setMainState('recording');
    else if (!running && mainState === 'recording') setMainState('idle');
  }

  function setStatsView(mode) {
    statsView = mode === 'recording' ? 'recording' : 'idle';
    document.body.classList.toggle('is-idle', statsView === 'idle');
    const card = document.querySelector('.card.stats');
    if (card) card.dataset.view = statsView;
    const seg = $('segInfo');
    if (statsView === 'recording') {
      const nth = (Number((statsData.today || {}).sessions) || 0) + 1;
      swapText(seg, `正在录 · 今天第 ${nth} 节`);
      swapText($('kpiBigLabel'), '本节');
      setClockText('00:00');
      resetHourMeter();
      const unit = $('clockUnit');
      if (unit) unit.textContent = '';
      paintRecordingStats();
    } else {
      swapText(seg, '今天');
      paintIdleStats();
      loadStats();
    }
  }

  function updateStats() {
    const withText = segments.filter((s) => (s.text || '').trim());
    const chars = withText.reduce((n, s) => n + s.text.trim().length, 0);
    const translated = withText.filter((s) => s.tr).length;
    const pending = stored.length + inflight + fireQueue.length + deferredUploadCount();

    if (statsView === 'recording') {
      const grid = $('kpiGrid');
      if (grid) {
        const vals = [withText.length, chars, translated, pending];
        const cells = grid.querySelectorAll('.kpi');
        cells.forEach((cell, i) => {
          const b = cell.querySelector('b');
          if (b) animateNum(b, vals[i], 260, i * 30);
          cell.classList.toggle('warn', i === 3 && pending > 0);
        });
      }
    }

    const pct = withText.length ? Math.round((translated / withText.length) * 100) : 0;
    const ringPct = $('ringPct');
    if (ringPct) ringPct.textContent = `${pct}%`;
    const arc = $('ringArc');
    if (arc) arc.style.strokeDashoffset = String(314 - (314 * pct) / 100);
  }

  // ------------------------------------------------------------ 音量环

  let ring1 = null, ring2 = null, ring3 = null;

  function initSpectrum() {          // 名字保留，实际是音量环初始化
    ring1 = $('ring1'); ring2 = $('ring2'); ring3 = $('ring3');
    resetSpectrum();
  }

  function resetSpectrum() {
    [ring1, ring2, ring3].forEach((el, i) => {
      if (!el) return;
      const base = [152, 186, 224][i];
      el.style.width = `${base}px`;
      el.style.height = `${base}px`;
      el.style.opacity = String([0.45, 0.26, 0.14][i]);
      el.style.borderWidth = i === 0 ? '1.5px' : '1px';
    });
  }

  // rms 0..1 → 环的直径/线宽/透明度
  function pulseRing(rms) {
    if (!ring1) return;
    const k = Math.min(1, Math.max(0, rms * 6));     // 课堂音量一般在 0.02~0.12
    ring1.style.width = `${96 + k * 34}px`;
    ring1.style.height = `${96 + k * 34}px`;
    ring1.style.borderWidth = `${1.5 + k * 3}px`;
    ring1.style.opacity = String(0.35 + k * 0.55);

    ring2.style.width = `${128 + k * 52}px`;
    ring2.style.height = `${128 + k * 52}px`;
    ring2.style.opacity = String(0.16 + k * 0.32);

    ring3.style.width = `${168 + k * 74}px`;
    ring3.style.height = `${168 + k * 74}px`;
    ring3.style.opacity = String(0.08 + k * 0.18);
  }

  function startSpectrum() { resetSpectrum(); }
  function stopSpectrum() { resetSpectrum(); }

  // ------------------------------------------------------------ 舞台

  const WAVE_SAMPLES = 300;        // 100ms 一个点 → 30 秒（每根柱约 1px，视觉上是连续条带）
  const waveBuf = new Array(WAVE_SAMPLES).fill(0);
  let waveCanvas = null, waveCtx = null, glowEl = null;
  let lastWaveAt = 0;

  function initStage() {
    glowEl = $('glow');
    waveCanvas = $('waveCanvas');
    if (waveCanvas) waveCtx = waveCanvas.getContext('2d');
    drawWave();
  }

  function sizeCanvas() {
    if (!waveCanvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = waveCanvas.clientWidth || 260;
    const h = waveCanvas.clientHeight || 64;
    if (waveCanvas.width !== Math.floor(w * dpr) || waveCanvas.height !== Math.floor(h * dpr)) {
      waveCanvas.width = Math.floor(w * dpr);
      waveCanvas.height = Math.floor(h * dpr);
      waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function drawWave() {
    if (!waveCtx) return;
    sizeCanvas();
    const w = waveCanvas.clientWidth || 260;
    const h = waveCanvas.clientHeight || 90;
    waveCtx.clearRect(0, 0, w, h);
    const mid = h / 2;
    const step = w / WAVE_SAMPLES;
    const barW = Math.max(1.4, step * 0.62);

    // 中线
    waveCtx.strokeStyle = 'rgba(255, 255, 255, .07)';
    waveCtx.lineWidth = 1;
    waveCtx.beginPath();
    waveCtx.moveTo(0, mid + .5);
    waveCtx.lineTo(w, mid + .5);
    waveCtx.stroke();

    // 柱状波形：即使安静也有 2px 底高，整条区域看起来是「仪表」
    for (let i = 0; i < WAVE_SAMPLES; i++) {
      const amp = Math.max(1.6, Math.min(1, waveBuf[i] * 7) * (mid - 4));
      const x = i * step;
      const alpha = 0.20 + Math.min(0.55, waveBuf[i] * 5);
      waveCtx.fillStyle = `rgba(31, 127, 181, ${alpha.toFixed(3)})`;
      waveCtx.fillRect(x, mid - amp, barW, amp * 2);
    }
  }

  function pushWave(rms) {
    const now = performance.now();
    if (now - lastWaveAt < 100) return;      // 10Hz 采样
    lastWaveAt = now;
    waveBuf.shift();
    waveBuf.push(rms);
    drawWave();
  }

  function pulseGlow(rms) {
    if (!glowEl) return;
    const k = Math.min(1, Math.max(0, rms * 6));
    glowEl.style.opacity = String(0.28 + k * 0.55);
    glowEl.style.width = `${190 + k * 40}px`;
    glowEl.style.height = `${190 + k * 40}px`;
  }

  function clearWave() {
    waveBuf.fill(0);
    drawWave();
    if (glowEl) glowEl.style.opacity = '.28';
  }

  // ------------------------------------------------------------ 关键词

  const KW_STOP = new Set(['这个','那个','就是','其实','然后','所以','因为','但是','这样','那样','一个','可以','没有','不是','还是','如果','已经','什么','怎么','时候','问题','东西','大家','现在','这些','那些','以及','对于','关于','通过','进行','能够','需要','应该','可能','一定','非常','比较','特别','一直','不断','我们','你们','他们','对吧','是不是','的话','一下','这种','那种']);
  let lastTagsAt = 0;

  function extractKeywords(text) {
    const clean = text.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    const counts = new Map();
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= clean.length; i++) {
        const g = clean.slice(i, i + n);
        if (/^\d+$/.test(g) || KW_STOP.has(g)) continue;
        counts.set(g, (counts.get(g) || 0) + 1);
      }
    }
    const items = [...counts.entries()].filter(([w, c]) => c >= 3 && w.length >= 2);
    items.sort((a, b) => b[1] * b[0].length - a[1] * a[0].length);
    const picked = [];
    for (const entry of items) {
      if (picked.some(([pw]) => pw.includes(entry[0]) || entry[0].includes(pw))) continue;
      picked.push(entry);
      if (picked.length >= 8) break;
    }
    return picked;
  }

  async function renderTags() {
    const box = $('tags');
    if (!box) return;
    const now = performance.now();
    if (now - lastTagsAt < 3000) return;      // 3 秒最多算一次
    lastTagsAt = now;

    const text = segments.map((x) => x.text || '').join('');
    if (text.replace(/\s/g, '').length < 30) {
      box.innerHTML = '<span class="none">讲到十几句后，这里会出现本节的高频词</span>';
      return;
    }

    // 优先用服务端 jieba 分词
    try {
      const res = await fetch('/api/words', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, top: 8 }),
      });
      const data = await res.json();
      if (data.words && data.words.length) {
        box.innerHTML = data.words
          .map((x) => `<span class="kw${x.c >= 5 ? ' hot' : ''}">${x.w}</span>`)
          .join('');
        return;
      }
    } catch (_) { /* 走本地兜底 */ }

    const words = extractKeywords(text);
    box.innerHTML = words.length
      ? words.map(([w, c]) => `<span class="kw${c >= 6 ? ' hot' : ''}">${w}</span>`).join('')
      : '<span class="none">还没形成明显的高频词</span>';
  }

  // ------------------------------------------------------------ 音频处理

  function downsample(input, inRate, outRate) {
    if (outRate >= inRate) return input;
    const ratio = inRate / outRate;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(Math.floor((i + 1) * ratio), input.length);
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = sum / Math.max(1, end - start);
    }
    return out;
  }

  function encodeWav(samples, sampleRate) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);              // PCM
    view.setUint16(22, 1, true);              // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // byte rate
    view.setUint16(32, 2, true);              // block align
    view.setUint16(34, 16, true);             // bits
    writeStr(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    let off = 44;
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  // ------------------------------------------------------------ 片段上传

  function scrollToBottom() {
    autoScrolling = true;
    elTranscript.scrollTop = elTranscript.scrollHeight;
    setTimeout(() => { autoScrolling = false; }, 80);
  }

  function setFollow(on) {
    followTail = on;
    chkFollow.checked = on;
    btnJumpBottom.classList.toggle('hidden', on);
    if (on) scrollToBottom();
  }

  elTranscript.addEventListener('scroll', () => {
    if (autoScrolling) return;
    const gap = elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight;
    if (gap < 60 && !followTail) setFollow(true);
    else if (gap >= 60 && followTail) setFollow(false);
  });

  chkFollow.addEventListener('change', () => setFollow(chkFollow.checked));
  btnJumpBottom.addEventListener('click', () => setFollow(true));

  function addSegmentRow(time) {
    const row = document.createElement('div');
    row.className = 'seg';
    row.dataset.time = time;
    row.innerHTML = `<div class="t">${time}</div>`
      + '<div class="body"><span class="spk hidden"></span>'
      + '<div class="x pending">识别中…</div><div class="tr hidden"></div></div>';
    const offset = (timeToSec(time) ?? 0) * 1000;
    const next = Array.from(elTranscript.querySelectorAll('.annotation-row'))
      .find((item) => Number(item.dataset.offsetMs) >= offset);
    elTranscript.insertBefore(row, next || null);
    if (followTail) scrollToBottom();
    return { row, x: row.querySelector('.x'), tr: row.querySelector('.tr'), spk: row.querySelector('.spk') };
  }

  function copyAnnotations(list) {
    return (Array.isArray(list) ? list : []).filter((item) =>
      item && typeof item.id === 'string' && item.id.trim() && Number.isSafeInteger(item.offsetMs)
      && item.offsetMs >= 0 && typeof item.text === 'string' && item.text.trim()
    ).map(({ id, offsetMs, text }) => ({ id, offsetMs, text }));
  }

  function hasPageContent() {
    return annotations.length > 0 || segments.some((s) => (s.text || '').trim());
  }

  function closeAnnotationEditor(restoreFocus = false) {
    if (!annotationEdit) return;
    const { trigger } = annotationEdit;
    annotationEdit = null;
    $('annotationEditor').classList.add('hidden');
    $('annotationText').value = '';
    $('btnAnnotation').setAttribute('aria-expanded', 'false');
    if (restoreFocus) (trigger.isConnected ? trigger : $('btnAnnotation')).focus();
  }

  function resetAnnotations() {
    closeAnnotationEditor();
    annotations = [];
    annotationSessionClosed = false;
    $('btnAnnotation').disabled = false;
  }

  function openAnnotationEditor(item, trigger) {
    if (annotationSessionClosed || mainState === 'busy' || resumeBusy) return;
    const offsetMs = item ? item.offsetMs : Math.max(0, Math.round((Number(recordedSec) || 0) * 1000));
    const input = $('annotationText');
    input.value = item ? item.text : '';
    annotationEdit = { id: item ? item.id : crypto.randomUUID(), session: sessionId,
      offsetMs, trigger, originalText: item?.text, initialValue: input.value };
    $('annotationTime').textContent = fmtClock(offsetMs);
    $('annotationEditor').classList.remove('hidden');
    $('btnAnnotation').setAttribute('aria-expanded', 'true');
    input.focus();
  }

  function renderAnnotationRows(savedId) {
    elTranscript.querySelectorAll('.annotation-row').forEach((row) => row.remove());
    const timeline = Array.from(elTranscript.querySelectorAll('.seg, .shot-row'));
    annotations.slice().sort((a, b) => a.offsetMs - b.offsetMs).forEach((item) => {
      const row = document.createElement('div');
      row.className = 'annotation-row';
      if (item.id === savedId) row.classList.add('annotation-saved');
      row.dataset.offsetMs = item.offsetMs;
      const time = document.createElement('time');
      time.className = 't';
      time.textContent = fmtClock(item.offsetMs);
      const body = document.createElement('div');
      const caption = document.createElement('div');
      caption.className = 'annotation-caption';
      caption.textContent = '我的批注';
      const content = document.createElement('div');
      content.className = 'annotation-text';
      content.textContent = item.text;
      const actions = document.createElement('div');
      actions.className = 'annotation-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'ghost annotation-edit';
      edit.textContent = '编辑';
      edit.addEventListener('click', () => openAnnotationEditor(item, edit));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ghost annotation-delete';
      remove.textContent = '删除';
      remove.addEventListener('click', () => {
        if (mainState === 'busy' || resumeBusy || annotationSessionClosed) return;
        closeAnnotationEditor();
        updateAnnotations(annotations.filter((entry) => entry.id !== item.id));
        $('btnAnnotation').focus();
      });
      actions.append(edit, remove);
      body.append(caption, content, actions);
      row.append(time, body);
      const next = timeline.find((block) => (timeToSec(block.dataset.time) ?? 0) * 1000 > item.offsetMs);
      elTranscript.insertBefore(row, next || null);
    });
  }

  function updateAnnotations(next, savedId) {
    annotations = next;
    if (!pageTitle) pageTitle = sessionTitle || defaultTitle();
    if (pageCurated) {
      try {
        const done = loadDoneSessions();
        delete done['s:' + sessionId];
        localStorage.setItem(DONE_KEY, JSON.stringify(done));
      } catch (_) {}
    }
    pageCurated = false;
    dirty = true;
    persistSession();
    flushDraftSync();
    renderAnnotationRows(savedId);
    syncNotesButton();
  }

  // 连续的空段落折叠成一行，稿子不被「（本段没听到内容）」刷屏
  function foldSilence(rowEl, timeLabel) {
    // 注意：不能再只判断 rowEl.parentNode。转写区被清空后，行虽然脱离了文档，
    // 但它内部的 .x 仍然有 parentNode，旧写法会在 insertBefore 上抛 TypeError，
    // 还被误报成「连不上本地服务」。这里一律用 isConnected。
    if (!rowEl || !rowEl.isConnected) return;
    const seg = rowEl.closest('.seg') || rowEl;      // 整行（含时间列）一起藏
    if (!seg || !seg.isConnected || !seg.parentNode) return;
    seg.classList.add('is-silent');

    // 往前跳过所有已折叠的静音行，找到这条静音带的开头
    let prev = seg.previousElementSibling;
    while (prev && prev.classList.contains('is-silent')) prev = prev.previousElementSibling;
    let run = (prev && prev.classList.contains('silence-run')) ? prev : null;
    if (!run) {
      run = document.createElement('div');
      run.className = 'silence-run';
      run.dataset.first = timeLabel;
      run.dataset.n = '0';
      seg.parentNode.insertBefore(run, seg);
    }
    const n = (Number(run.dataset.n) || 0) + 1;
    run.dataset.n = String(n);
    const first = run.dataset.first || timeLabel;
    const span = n === 1 ? '' : `（${first}–${timeLabel}）`;
    run.innerHTML = `<div class="t">${first}</div>`
      + `<div class="x">${n} 段静音已跳过${span}</div>`;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 从隐藏变为显示时，给一个轻微的浮现动效，不要“突然蹦出来”
  function reveal(el) {
    if (!el || !el.classList.contains('hidden')) return;
    el.classList.remove('hidden');
    el.classList.add('reveal');
    el.addEventListener('animationend', () => el.classList.remove('reveal'), { once: true });
  }

  // 单次上传 + 60 秒硬超时：请求永远不会无限挂住，失败交给 pending 队列自动重传。
  // 重试不再压在这一次 fetch 里，否则断开时一条请求能堵好几分钟。
  async function postWav(blob, opts = {}) {
    const ctrl = opts.ctrl || new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, UPLOAD_TIMEOUT);
    try {
      const spkUrl = `/api/transcribe?lang=${encodeURIComponent(currentLang)}`
        + `&session=${encodeURIComponent(opts.session || sessionId || '')}`
        + `&seq=${encodeURIComponent(opts.seq == null ? seqNo : opts.seq)}`;
      const res = await fetch(spkUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({ error: '返回内容无法解析' }));
      if (!res.ok || data.error) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (err) {
      if (!err.status && err.name !== 'AbortError') err.network = true;
      if (err.name === 'AbortError') err.timeout = true;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------- 声纹：发言人一 / 二 / 三 ----------------
  const CN_NUM = '一二三四五六七八九十';
  // 以前每收一段就查一次 /api/diarize，段一多就把服务问死。现在：
  // 30 秒一次、上一发没回就跳过、单次最多等 30 秒（AbortController）。
  const SPK_POLL_MS = 20000;
  const SPK_TIMEOUT_MS = 30000;
  let spkLabels = {};
  let spkTimer = null;
  let spkPollTimer = null;
  let spkLastAt = 0;
  let spkInFlight = false;
  // 声纹总开关：配置默认 false。关闭时一个 /api/diarize 都不发，也不画标签。
  let diarizeEnabled = false;

  function spkName(n) {
    const i = Number(n);
    if (!i) return '';
    if (i <= 10) return '发言人' + CN_NUM[i - 1];
    return '发言人' + i;
  }

  function clearSpeakerMarks() {
    // 关掉开关/恢复旧会话时，把已经画上去的标签擦干净（DOM 里不留 .spk 文本）
    segments.forEach((rec) => {
      if (!rec.spkEl) return;
      rec.spkEl.textContent = '';
      rec.spkEl.classList.add('hidden');
      delete rec.spkEl.dataset.spk;
    });
    document.querySelectorAll('#transcript .spk').forEach((el) => {
      el.textContent = '';
      el.classList.add('hidden');
      delete el.dataset.spk;
    });
  }

  function setDiarizeEnabled(on) {
    diarizeEnabled = !!on;
    if (!diarizeEnabled) {
      // 立刻停掉轮询和排队中的刷新，别留着空转
      spkLabels = {};
      if (spkTimer) { clearTimeout(spkTimer); spkTimer = null; }
      if (spkPollTimer) { clearInterval(spkPollTimer); spkPollTimer = null; }
      clearSpeakerMarks();
      return;
    }
    startSpeakerWatch();
    scheduleSpeakers();          // 打开后马上算一次，下一段也会继续轮询
  }

  function paintSpeakers() {
    if (!diarizeEnabled) { clearSpeakerMarks(); return; }
    // 同一发言人连续说多段时只在第一段标一次，换人才再标
    let prev = 0;
    segments.forEach((rec) => {
      if (!rec.spkEl) return;
      const text = (rec.text || '').trim();
      const n = Number(spkLabels[String(rec.seq)]) || 0;
      if (!n || !text) {
        // 这段没有声纹或没文字：藏起来，但不打断上一位的连续性
        rec.spkEl.classList.add('hidden');
        return;
      }
      if (n === prev) {
        rec.spkEl.classList.add('hidden');
        return;
      }
      rec.spkEl.textContent = spkName(n);
      rec.spkEl.dataset.spk = String(Math.min(5, n));
      rec.spkEl.classList.remove('hidden');
      prev = n;
    });
  }

  async function refreshSpeakers() {
    if (!diarizeEnabled) return;              // 开关关着：不请求 /api/diarize
    if (!sessionId || spkInFlight || serverDown) return;
    spkInFlight = true;
    spkLastAt = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, SPK_TIMEOUT_MS);
    try {
      const res = await fetch('/api/diarize?session=' + encodeURIComponent(sessionId), {
        signal: ctrl.signal, cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      // 请求飞在路上时用户把开关关掉了：结果直接丢弃，别把旧标签又画回来
      if (!diarizeEnabled) return;
      // 只有一个人说话时标出来反而吵，两个人以上才显示
      if (!data || data.count < 2) return;
      spkLabels = data.labels || {};
      paintSpeakers();
    } catch (_) {
      // 超时/切走都正常：下一轮再试，不让请求叠着发
    } finally {
      clearTimeout(timer);
      spkInFlight = false;
    }
  }

  function scheduleSpeakers() {
    // 兼容原来的调用点（每段一次），但最多 20 秒查一次；已有一发在飞就跳过
    if (!diarizeEnabled) return;
    if (spkTimer || spkInFlight) return;
    const wait = Math.max(0, SPK_POLL_MS - (Date.now() - spkLastAt));
    spkTimer = setTimeout(() => { spkTimer = null; refreshSpeakers(); }, wait);
  }

  function startSpeakerWatch() {
    if (!diarizeEnabled) return;
    if (spkPollTimer) return;
    spkPollTimer = setInterval(() => {
      if (!document.hidden) refreshSpeakers();
    }, SPK_POLL_MS);
  }

  // 写文字时保住语气表情：直接 textContent= 会把 span.tone 一起冲掉
  function setRowText(rowEl, text) {
    if (!rowEl) return;
    const tone = rowEl.querySelector('.tone');
    rowEl.textContent = text;
    if (tone) rowEl.appendChild(tone);
  }

  function livePendingCount() {
    return fireQueue.filter((it) => it.state !== 'done' && it.state !== 'failed').length;
  }

  function failedPendingCount() {
    return fireQueue.filter((it) => it.state === 'failed').length;
  }

  function removeFromPending(item) {
    pendingUploadMap.delete(item.uid);
    const i = fireQueue.indexOf(item);
    if (i >= 0) fireQueue.splice(i, 1);
  }

  function scheduleUploadRetry() {
    if (uploadRetryTimer || serverDown) return;
    uploadRetryTimer = setTimeout(() => {
      uploadRetryTimer = null;
      if (serverDown) return;
      fireQueue.forEach((it) => { if (it.state === 'retry') it.state = 'queued'; });
      updateModeChip();
      pump();
    }, 2500);
  }

  function afterUploadSettled() {
    if (recoveryBusy && livePendingCount() === 0) {
      recoveryBusy = false;
      showServerAlert('服务已恢复，补传完成', 'recovered');
      showBanner('服务已恢复，刚才欠的音频补传完了。', { kind: 'success' });
      setTimeout(() => { if (!serverDown) hideServerAlert(); }, 2600);
    }
    if (pendingFinish && livePendingCount() === 0) {
      setTimeout(() => { if (pendingFinish && livePendingCount() === 0) resumePendingFinish(); }, 60);
    }
  }

  // 整理/存稿前先让实时转写队列排空：还有段在识别或排队时提交，会漏掉那几段文字。
  // 超过 maxMs 就不等了（整理最终必须能跑完），返回 false 让调用方决定怎么说。
  async function waitForTranscribeIdle(maxMs = 45000, onWait) {
    const t0 = Date.now();
    while (inflight > 0 || livePendingCount() > 0) {
      if (Date.now() - t0 >= maxMs) return false;
      if (onWait) onWait(Math.max(inflight, livePendingCount()));
      await sleep(250);
    }
    return true;
  }

  function handleUploadFailure(item, err) {
    const rowEl = item.node && item.node.x;
    const alive = () => !!(item.node && item.node.row && item.node.row.isConnected);
    const retryable = err.timeout || err.name === 'AbortError'
      || err.status === 429 || !err.status || err.status >= 500;
    failStreak += 1;
    lastRecogErr = String(err.message || err).slice(0, 140);
    if (retryable) {
      item.state = 'retry';
      item.lastError = String(err.message || err).slice(0, 120);
      if (alive()) {
        rowEl.classList.remove('pending', 'error');
        rowEl.classList.add('waiting');
        setRowText(rowEl, serverDown ? '服务断开，等恢复后补传' : '没传上去，稍后自动重传');
      }
      if (!item.reported) {
        item.reported = true;
        reportClientError('upload', err, `seq=${item.seq} time=${item.timeLabel}`);
      }
      if (!serverDown) scheduleUploadRetry();
      else setEmotion('34');
      if (!item.bannerShown) {
        item.bannerShown = true;
        showBanner('有一段没传上去，先存在页面里，等服务恢复后自动补传。',
          { kind: 'warning', sticky: true });
      }
    } else {
      item.state = 'failed';
      item.lastError = String(err.message || err).slice(0, 120);
      reportClientError('upload', err, `seq=${item.seq} time=${item.timeLabel}`);
      if (alive()) {
        rowEl.classList.remove('pending');
        rowEl.classList.add('error');
        if (err.status === 401 || err.status === 403 || /(KEY|api key|令牌|认证)/i.test(err.message)) {
          setRowText(rowEl, '识别失败：KEY 不对');
          showBanner('识别接口的 KEY 有问题。点右上角「设置」核对第一组 KEY 后保存。',
            { kind: 'error', sticky: true });
        } else {
          setRowText(rowEl, `识别失败：${err.message}`);
        }
      }
    }
  }

  async function uploadSegment(item) {
    if (!item || item.state === 'uploading' || item.state === 'done' || item.state === 'failed') return;
    // 去重：这段已经有文字（例如服务其实处理完、结果已经写进页面），不再重传
    if (item.rec && (item.rec.text || '').trim()) { item.state = 'done'; removeFromPending(item); return; }
    if (item.segList && item.segList.some((s) => s.seq === item.seq && (s.text || '').trim())) {
      item.state = 'done';
      removeFromPending(item);
      return;
    }
    const epoch = uploadEpoch;
    const node = item.node;
    const rowEl = node && node.x;
    const alive = () => !!(node && node.row && node.row.isConnected);
    item.state = 'uploading';
    item.attempts = (item.attempts || 0) + 1;
    item.ctrl = new AbortController();
    inflight += 1;
    if (alive()) {
      rowEl.classList.remove('error', 'waiting');
      rowEl.classList.add('pending');
      if (item.attempts > 1) setRowText(rowEl, '重传中…');
      else setRowText(rowEl, '识别中…');
    }
    const rec = {
      seq: item.seq, at: item.at, time: item.timeLabel, text: '', tr: '',
      trEl: node && node.tr, spkEl: node && node.spk, translated: false,
    };
    try {
      const data = await postWav(item.wav, {
        session: item.session, seq: item.seq, ctrl: item.ctrl,
      });
      if (epoch !== uploadEpoch) { item.state = 'queued'; return; }
      const text = (data.text || '').trim();
      rec.text = text;
      item.rec = rec;
      item.state = 'done';
      item.text = text;
      removeFromPending(item);
      if (alive()) {
        rowEl.classList.remove('pending', 'error', 'waiting');
      }
      lastTextAt = Date.now();
      const plain = text;
      if (plain.length > 80) flashEmotion('13', null, 1500);          // 惊讶：这段特别长
      else if (/[?？]$/.test(plain)) flashEmotion('11', null, 1400);  // 疑惑：问句
      if (alive()) {
        if (text) setRowText(rowEl, text);
        else foldSilence(rowEl, item.timeLabel);
        maybeTagTone(rowEl, item.tone, text, item.seq);
      }
      const target = item.segList || segments;
      target.push(rec);
      dirty = true;
      // 本地 15 秒：这一段已经定稿，交给实时纠错队列；成功后转写行和 rec.text 一起替换
      if (activeMode === 'local' && liveFixEnabled()) {
        liveFixEnqueue(rec.seq, text, { rec, rowEl: alive() ? rowEl : null });
      }
      scheduleSpeakers();
      if (running && Math.random() < 0.12) flashEmotion('10', '16', 1600);
      if (target === segments) persistSession();
      else syncDraftFromSegments(item.title || pageTitle, target, {
        sessionId: item.session, sessionBaseAt: item.sessionBaseAt, recordedSec: item.recordedSec,
      });
      syncNotesButton();
      renderTags();
      enqueueTranslate(rec);
      failStreak = 0;
    } catch (err) {
      if (epoch !== uploadEpoch) {
        if (item.state !== 'done') item.state = 'queued';
        return;
      }
      handleUploadFailure(item, err);
    } finally {
      if (epoch === uploadEpoch) {
        inflight = Math.max(0, inflight - 1);
      }
      elSegInfo.textContent = `已转写 ${segments.length} 段` + (livePendingCount() ? ` · 还有 ${livePendingCount()} 段待补传` : '');
      updateModeChip();
      updateStats();
      syncNotesButton();
      if (followTail) scrollToBottom();
      pump();
      afterUploadSettled();
      if (running && !serverDown) {
        // 单纯排队不再降级：新音频优先识别，积压交给后台补识别
        if (failStreak >= 3) { setEmotion('21'); degrade(`连续失败 ${failStreak} 次`); }
      }
    }
  }

  // ------------------------------------------------------------ 语气

  // 从这段音频里读语气：音量峰值=强调，尾音上扬=疑问，尾部渐弱=收尾，起伏大=轻快
  function toneTag(pcm, rate = TARGET_RATE) {
    const frame = Math.floor(rate * 0.02);   // 20ms 一帧
    if (pcm.length < frame * 8) return null;
    const energies = [];
    for (let i = 0; i + frame <= pcm.length; i += frame) {
      let sum = 0;
      for (let j = i; j < i + frame; j++) sum += pcm[j] * pcm[j];
      energies.push(Math.sqrt(sum / frame));
    }
    if (energies.length < 8) return null;

    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const mean = avg(energies);
    if (mean < 0.008) return { emoji: '😴', why: '这段基本没声音', calm: true };
    // 用 95 分位而不是最大值：单个 20ms 毛刺不该被当成强调
    const sortedE = [...energies].sort((a, b) => a - b);
    const peak = sortedE[Math.floor((sortedE.length - 1) * 0.95)];
    const strongFrames = energies.filter((e) => e > mean * 2.8).length;
    const third = Math.max(1, Math.floor(energies.length / 3));
    const head = avg(energies.slice(0, third));
    const tail = avg(energies.slice(-third));

    if (peak > mean * 2.8 && strongFrames >= 3) return { emoji: '😮', why: '有一段持续拔高，像在强调' };
    if (tail > head * 1.3) return { emoji: '🤔', why: '尾音往上走，像在提问' };
    if (tail < head * 0.6) return { emoji: '😌', why: '音量往回收，一句话收尾' };
    return { emoji: '🙂', why: '平稳叙述' };
  }

  let lastToneSeq = -99;      // 上一次标表情的位置
  let lastToneEmoji = '';
  const toneWindow = [];      // 最近若干段的“有没有表情”，用来控制频率

  // 十句里出现两三次、最多五次：语气明显时概率高，平稳时很低
  function shouldTagTone(strong) {
    const used = toneWindow.filter(Boolean).length;
    if (used >= 5) return false;                            // 硬上限
    if (toneWindow.length >= 8 && used >= 3) return Math.random() < 0.08;
    return Math.random() < (strong ? 0.50 : 0.22);
  }

  function rememberTone(shown) {
    toneWindow.push(shown);
    while (toneWindow.length > 10) toneWindow.shift();
  }

  // 内容线索优先于语气：问号→疑问，强调词→惊讶，短句收尾→满意
  function toneFromText(text) {
    const t = (text || '').trim();
    if (!t) return null;
    if (/[？?]\s*$/.test(t)) return { emoji: '🤔', why: '这句在提问', strong: true };
    if (/(注意|一定|必须|关键|核心|最重要|千万)/.test(t)) return { emoji: '😮', why: '这句在强调', strong: true };
    if (t.length <= 8 && /[。！!]$/.test(t)) return { emoji: '😌', why: '短句收尾', strong: false };
    return null;
  }

  // 识别出文字之后再决定这一行要不要挂表情
  function maybeTagTone(rowEl, tone, text, seq) {
    if (!rowEl) return;
    if (rowEl.querySelector('.tone')) return;      // 已经有表情，不重复
    if (seq - lastToneSeq < 2) { rememberTone(false); return; }

    const fromText = toneFromText(text);
    const cue = fromText || tone;
    if (!cue || cue.calm) { rememberTone(false); return; }
    if (!shouldTagTone(!!cue.strong)) { rememberTone(false); return; }

    const span = document.createElement('span');
    span.className = 'tone';
    span.textContent = cue.emoji;
    rowEl.appendChild(span);
    lastToneSeq = seq;
    lastToneEmoji = cue.emoji;
    rememberTone(true);
  }

  function applyTone(rowEl, tone, seq = 0) {
    // 只在“语气明显变化”时标一次：平静的不标、同类不重复、至少隔三段
    if (!tone || tone.calm || !rowEl) return;
    if (seq - lastToneSeq < 2) return;   // 至少隔两段，避免每条都挂表情
    const span = document.createElement('span');
    span.className = 'tone';
    span.textContent = tone.emoji;
    rowEl.appendChild(span);
    lastToneSeq = seq;
    lastToneEmoji = tone.emoji;
  }

  // ------------------------------------------------------------ 翻译

  let translateDir = 'off';
  const trQueue = [];
  let trBusy = false;

  // 「自动」档：看这句主要是中文还是英文，译成另一种
  function detectDir(text) {
    const cjk = (text.match(/[\u3400-\u9FFF]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (!cjk && !latin) return null;          // 纯数字、符号、公式，没必要翻
    // 中文夹英文术语很常见，把汉字权重放高：汉字占比 ≥20% 就当中文
    return cjk / (cjk + latin) >= 0.2 ? 'zh2en' : 'en2zh';
  }

  function enqueueTranslate(rec, front = true) {
    if (translateDir === 'off' || !rec || !rec.text) return;
    const dir = translateDir === 'auto' ? detectDir(rec.text) : translateDir;
    if (!dir) return;
    if (rec.translated && rec.trDir === dir) return;
    rec.translateDir = dir;
    rec.reqMode = translateDir;           // 记下当时的档位，切档后作废
    if (front) trQueue.unshift(rec);      // 新来的片段优先翻译，不排在补译后面
    else trQueue.push(rec);
    pumpTranslate();
  }

  async function pumpTranslate() {
    if (trBusy || !trQueue.length) return;
    const rec = trQueue.shift();
    if (!rec || rec.translated || rec.reqMode !== translateDir) { pumpTranslate(); return; }
    trBusy = true;
    rec.trEl.classList.remove('hidden');
    rec.trEl.textContent = '翻译中…';
    try {
      const res = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: rec.text, direction: rec.translateDir }),
      });
      const data = await res.json().catch(() => ({ error: '返回内容无法解析' }));
      if (!res.ok || data.error) {
        rec.trEl.textContent = `（未翻译：${data.error || res.status}）`;
      } else {
        rec.tr = (data.text || '').trim();
        rec.translated = true;
        rec.trDir = rec.translateDir;
        rec.trEl.textContent = rec.tr;
        persistSession();
      }
    } catch (err) {
      rec.trEl.textContent = `（未翻译：${err.message}）`;
    } finally {
      trBusy = false;
      updateStats();
      syncNotesButton();
      if (followTail) scrollToBottom();
      pumpTranslate();
    }
  }

  function setDir(dir) {
    translateDir = dir;
    document.querySelectorAll('.dir').forEach((b) => {
      b.classList.toggle('active', b.dataset.dir === dir);
    });
    if (dir === 'off') {
      segments.forEach((rec) => rec.trEl.classList.add('hidden'));
      btnBackfill.classList.add('hidden');
      elFoot.textContent = '已切回原文，译文暂时收起（没删）。';
      return;
    }

    // 显示已有译文：自动档全都显示，指定档只显示同向的
    segments.forEach((rec) => {
      // 只要选了非「原文」，有译文就常显；刷新恢复的历史译文也算
      const show = rec.tr && (dir === 'auto' || rec.trDir === dir || rec.trDir === 'restored');
      rec.trEl.classList.toggle('hidden', !show);
    });

    const pending = segments.filter((r) => {
      if (!(r.text || '').trim()) return false;
      return dir === 'auto' ? !r.tr : r.trDir !== dir;
    }).length;

    const label = dir === 'auto' ? '自动' : (dir === 'zh2en' ? '中 → 英' : '英 → 中');
    if (pending) {
      btnBackfill.textContent = `补译前面 ${pending} 段`;
      reveal(btnBackfill);
      elFoot.textContent = `已从此刻起按「${label}」翻译；前面 ${pending} 段不自动回译，要补可点「补译前面」。`;
    } else {
      btnBackfill.classList.add('hidden');
      elFoot.textContent = `已从此刻起按「${label}」翻译。`;
    }
  }

  function backfillTranslate() {
    const dir = translateDir;
    if (dir === 'off') return;
    btnBackfill.classList.add('hidden');
    segments.forEach((rec) => {
      if (!(rec.text || '').trim()) return;
      if (dir === 'auto' ? rec.tr : rec.trDir === dir) return;
      rec.translated = false;
      rec.trEl.classList.remove('hidden');
      enqueueTranslate(rec, false);   // 排队尾，不挡实时
    });
  }

  function pump() {
    if (serverDown) return;
    while (inflight < MAX_INFLIGHT) {
      const item = fireQueue.find((it) => it.state === 'queued');
      if (!item) return;
      uploadSegment(item);
    }
  }

  // 实时识别跟不上时，切到「只存盘」
  function degrade(reason) {
    if (mode === 'deferred' || serverDown) return;
    mode = 'deferred';
    // 服务本身可能是好的，只是识别接口挂了/限流：从这一刻起等 10 秒再自动补
    autoRecoverFails = 0;
    autoRecoverNextAt = Date.now() + AUTO_RECOVER_GRACE_MS;
    lastRecoverErr = lastRecogErr || '';

    setEmotion('32');
    updateModeChip();
    elModeChip.classList.add('deferred');
    const why = lastRecogErr ? `：\n${lastRecogErr}` : '';
    showBanner(`识别跟不上（${reason}${why}）\n已切成「先存盘」：继续录音，待上传的音频会自动重试，服务确认存盘后再补识别。`,
      { kind: 'warning', sticky: true });
    const backlog = fireQueue.filter((it) => it.state === 'queued' || it.state === 'retry');
    backlog.forEach((item) => { removeFromPending(item); storeSegment(item); });
    updateRecoverBtn();
  }

  // 草稿只存文字。音频先提交到 IndexedDB，再用原会话号/序号上传。
  async function deferredUploadTransaction(mode, operation) {
    if (!deferredUploadDb) {
      deferredUploadDb = new Promise((resolve, reject) => {
        const req = indexedDB.open('lecture-transcribe:deferred-audio', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('pending', { keyPath: 'key' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('浏览器音频暂存被阻塞'));
      }).catch((err) => {
        deferredUploadDb = null;
        throw err;
      });
    }
    const db = await deferredUploadDb;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pending', mode);
      const req = operation(tx.objectStore('pending'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error || new Error('浏览器音频暂存失败'));
    });
  }

  function deferredUploadCount() {
    return Array.from(deferredUploads.values())
      .filter(({item}) => item.session === sessionId && !item.finishQueue).length;
  }

  function enqueueDeferredUpload(key, item, persisted = false) {
    let confirm;
    const confirmed = new Promise((resolve) => { confirm = resolve; });
    const entry = { key, item, persisted, confirmed, confirm, busy: false };
    item.deferredKey = key;
    deferredUploads.set(key, entry);
    const rowEl = item.node && item.node.x;
    if (rowEl) {
      rowEl.classList.remove('error');
      rowEl.classList.add('pending');
      setRowText(rowEl, '待上传 · 等待存盘确认');
    }
    return entry;
  }

  function storeSegment(item) {
    const key = item.session + ':' + item.seq;
    if (deferredUploads.has(key) || confirmedDeferred.has(key)) {
      const existing = deferredUploads.get(key);
      if (!existing || existing.item.node !== item.node) item.node?.row.remove();
      return;
    }
    item.queuedAt = Date.now();
    const entry = enqueueDeferredUpload(key, item);
    updateModeChip();
    updateStats();
    uploadDeferredSegment(entry);
  }

  async function uploadDeferredSegment(entry) {
    if (entry.busy) return;
    entry.busy = true;
    const { key, item } = entry;
    const { session, seq, wav, at, timeLabel, title, sessionBaseAt, recordedSec, queuedAt } = item;
    const metadata = { key, session, seq, at, timeLabel, title, sessionBaseAt, recordedSec, queuedAt };
    const rowEl = item.node && item.node.x;
    try {
      if (!entry.persisted) {
        try {
          await deferredUploadTransaction('readwrite', (db) => db.put({
            ...metadata, wav,
          }));
          entry.persisted = true;
        } catch (_) { /* 仍尝试服务端存盘，失败时保留内存里的 WAV */ }
      }
      if (serverDown) {
        setRowText(rowEl, entry.persisted ? '待上传 · 已暂存在浏览器'
          : '待上传 · 浏览器暂存失败，请勿关闭页面');
        return;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), UPLOAD_TIMEOUT);
      try {
        const res = await fetch(`/api/segment?session=${encodeURIComponent(session)}&seq=${seq}`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: wav,
          signal: ctrl.signal,
        });
        const data = await res.json();
        if (!res.ok || !data || data.error || typeof data.path !== 'string' || !data.path.trim()) {
          throw new Error(data?.error || `HTTP ${res.status} · 未确认存盘`);
        }
      } finally {
        clearTimeout(timer);
      }
      // 用确认记录替换待传 WAV。索引写不进去时，服务端的确认仍然有效。
      try {
        await deferredUploadTransaction('readwrite', (db) => db.put({ ...metadata, acknowledged: true }));
      } catch (_) {
        showBanner('服务已确认存盘，浏览器未能保存补识别索引。请等本节保存完成后再刷新或关闭页面。',
          { kind: 'warning', sticky: true });
      }
    } catch (_) {
      setRowText(rowEl, entry.persisted ? '待上传 · 已暂存在浏览器，稍后重试'
        : '待上传 · 浏览器暂存失败，请勿关闭页面');
      if (!deferredUploadTimer) {
        deferredUploadTimer = setTimeout(retryDeferredUploads, 2500);
      }
      return;
    } finally {
      entry.busy = false;
    }

    confirmedDeferred.set(key, item);
    deferredUploads.delete(key);
    item.wav = null;
    if (item.finishQueue) {
      item.finishQueue.push(item);
      delete item.finishQueue;
    } else {
      attachConfirmedDeferred(item);
    }
    entry.confirm();
    updateRecoverBtn();
    updateModeChip();
    updateStats();
  }

  function retryDeferredUploads() {
    clearTimeout(deferredUploadTimer);
    deferredUploadTimer = null;
    deferredUploads.forEach(uploadDeferredSegment);
  }

  function attachConfirmedDeferred(item) {
    if (!item || item.session !== sessionId || item.finishing || stored.includes(item)) return;
    if (segments.some((seg) => Number(seg.seq) === item.seq)) {
      removeDeferredReceipt(item);
      return;
    }
    seqNo = Math.max(seqNo, item.seq);
    recordedSec = Math.max(recordedSec, item.recordedSec);
    if (!item.node?.row.isConnected) {
      item.node = addSegmentRow(item.timeLabel);
      placeRowByTime(item.node, item.timeLabel);
    }
    item.node.x.classList.add('pending');
    setRowText(item.node.x, '已存盘，待识别');
    stored.push(item);
    if (!autoRecoverNextAt) autoRecoverNextAt = Date.now() + AUTO_RECOVER_GRACE_MS;
  }

  async function removeDeferredReceipt(item) {
    const key = item.deferredKey;
    if (!key) return;
    try {
      await deferredUploadTransaction('readwrite', (db) => db.delete(key));
      confirmedDeferred.set(key, null);  // 本页面仍要拦截同段的重复入队
    } catch (_) { /* 索引清理失败不改变已经保存的结果 */ }
  }

  async function restoreDeferredUploads() {
    let items;
    try {
      items = await deferredUploadTransaction('readonly', (db) => db.getAll());
    } catch (_) {
      return;
    }
    if (!items.length) return;
    if (!segments.length && !pageTitle) {
      const latest = items.reduce((last, item) => item.queuedAt >= last.queuedAt ? item : last);
      sessionId = latest.session;
      sessionBaseAt = latest.sessionBaseAt;
      pageTitle = latest.title;
      pageCurated = false;
      const titleEl = $('txTitle');
      if (titleEl && pageTitle) titleEl.textContent = pageTitle;
    }
    items.sort((a, b) => a.seq - b.seq).forEach((item) => {
      if (item.acknowledged) {
        item.deferredKey = item.key;
        confirmedDeferred.set(item.key, item);
        attachConfirmedDeferred(item);
        if (item.session === sessionId && stored.length) mode = 'deferred';
        return;
      }
      if (item.session === sessionId) {
        seqNo = Math.max(seqNo, item.seq);
        recordedSec = Math.max(recordedSec, item.recordedSec);
        item.node = addSegmentRow(item.timeLabel);
        placeRowByTime(item.node, item.timeLabel);
        mode = 'deferred';
      }
      enqueueDeferredUpload(item.key, item, true);
    });
    updateModeChip();
    updateStats();
    retryDeferredUploads();
  }

  // 状态灯：实时识别 / 排队 / 先存盘 / 补识别中，一眼看出管道在哪一步
  function updateModeChip() {
    const el = $('modeChip');
    if (!el) return;
    const waiting = livePendingCount();
    el.className = 'mode-chip';

    if (recoverBusy) {
      el.classList.add('busy');
      el.textContent = autoRecovering
        ? `自动补识别中…（并发 ${recoverConcurrency}）`
        : `补识别中…（并发 ${recoverConcurrency}）`;
      return;
    }
    if (serverDown) {
      el.classList.add('warn');
      el.textContent = waiting ? `服务断开 · 待补传 ${waiting} 段` : '服务断开';
      return;
    }
    if (mode === 'deferred') {
      el.classList.add('warn');
      if (autoRecoverFails) el.classList.add('busy');
      const uploading = deferredUploadCount();
      el.textContent = stored.length
        ? `先存盘 · 待识别 ${stored.length}` + (autoRecoverFails ? ' · 自动重试中' : ' · 自动补识别中')
        : '先存盘';
      if (uploading) el.textContent += ` · 待上传 ${uploading}`;
      return;
    }
    if (running && paused) {
      el.classList.add('warn');
      el.textContent = '已暂停';
      return;
    }
    if (running) {
      if (waiting > 5) setEmotion('18');   // 无奈：堵太多了
      if (inflight > 0) {                   // 正在调识别接口
        el.classList.add('busy');
        el.textContent = waiting > 1 ? `解析中 · 待补 ${waiting - 1} 段` : '解析中…';
        return;
      }
      if (waiting > 0) {                    // 音频已切好，但还没送到识别接口 / 等重传
        el.classList.add('busy');
        el.textContent = `待补传 ${waiting} 段`;
        return;
      }
      el.classList.add('ok');
      el.textContent = '收音中';
      return;
    }
    if (waiting > 0) {
      el.classList.add('busy');
      el.textContent = `待补传 ${waiting} 段`;
      return;
    }
    el.textContent = '未开始';
  }

  function updateRecoverBtn() {
    if (!stored.length) {
      btnRecover.classList.add('hidden');
      return;
    }
    // 自动补识别还没失手时先把按钮收起来（用户不用点）；失手后才露出来当兜底
    if (!autoRecoverFails && !serverDown) {
      btnRecover.classList.add('hidden');
      return;
    }
    reveal(btnRecover);
    btnRecover.textContent = autoRecovering
      ? `自动补识别中…（并发 ${recoverConcurrency}）`
      : `补识别 ${stored.length} 段（并发 ${recoverConcurrency}）`;
    btnRecover.disabled = recoverBusy;
    if (btnOrphans) btnOrphans.disabled = recoverBusy;
  }

  function recoverFailureText(waitMs) {
    const why = lastRecoverErr ? `：${lastRecoverErr}` : '';
    const sec = Math.max(1, Math.round(waitMs / 1000));
    return `自动补识别失败${why}\n已存盘 ${stored.length} 段，${sec} 秒后自动重试；也可以点「补识别 ${stored.length} 段」手动重试。`;
  }

  function showRecoverFailure(waitMs) {
    showBanner(recoverFailureText(waitMs), { kind: 'warning', sticky: true });
    elSegInfo.textContent = `补识别失败，待识别 ${stored.length} 段`;
    setEmotion('34');
  }

  // 把补回来的记录按 at/seq 插到正确位置（并发乱序时也保持时间轴）
  function insertSegmentSorted(rec) {
    const at = Number(rec.at) || 0;
    const seq = Number(rec.seq) || 0;
    const idx = segments.findIndex((s) => {
      const sa = Number(s.at) || 0;
      if (sa !== at) return sa > at;
      return (Number(s.seq) || 0) > seq;
    });
    if (idx < 0) segments.push(rec);
    else segments.splice(idx, 0, rec);
  }

  // 实时优先：补识别在 inflight===0 且没有实时排队时才占并发位
  function waitForRealtimeIdle() {
    return new Promise((resolve) => {
      const check = () => {
        if (inflight === 0 && livePendingCount() === 0) resolve();
        else setTimeout(check, 120);
      };
      check();
    });
  }

  const PERMANENT_HTTP = new Set([400, 401, 403, 404, 413, 415, 422]);
  const TRANSIENT_HTTP = new Set([408, 425, 429]);

  // 只有明确的“坏文件/鉴权/不存在”才算永久；限流、超时、5xx、网络抖动一律可重试。
  // 默认也按临时处理：宁可多试一次，不静默丢段。
  function recoverErrIsPermanent(msg, status) {
    const code = Number(status) || 0;
    if (code >= 500 || TRANSIENT_HTTP.has(code)) return false;
    if (PERMANENT_HTTP.has(code)) return true;
    const s = String(msg || '');
    const hit = /HTTP\s*(\d{3})/i.exec(s) || /(?:状态码|status(?:\s*code)?)\D{0,4}(\d{3})/i.exec(s);
    if (hit) {
      const c = Number(hit[1]);
      if (c >= 500 || TRANSIENT_HTTP.has(c)) return false;
      if (PERMANENT_HTTP.has(c)) return true;
    }
    if (/timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network|fetch failed|网络|超时|重置|断开/i.test(s)) return false;
    if (/invalid|empty|corrupt|损坏|空音频/i.test(s)) return true;
    return false;
  }

  async function recoverOne(item) {
    const rowEl = item.node && item.node.x;
    if (!rowEl) return { ok: false, permanent: true, err: '缺少页面行' };
    recoverInflight += 1;
    setRowText(rowEl, '识别中…');
    try {
      const data = await localJson('/api/transcribe-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: item.session || sessionId, seq: item.seq, lang: currentLang }),
      }, 65000);
      const text = (data.text || '').trim();
      rowEl.classList.remove('pending', 'error');
      if (text) setRowText(rowEl, text);
      else foldSilence(rowEl, item.timeLabel);
      maybeTagTone(rowEl, null, text, item.seq);
      const rec = {
        seq: item.seq, at: item.at, time: item.timeLabel, text, tr: '',
        trEl: item.node.tr, spkEl: item.node.spk, translated: false,
      };
      insertSegmentSorted(rec);
      if (running && Math.random() < 0.12) flashEmotion('10', '16', 1600);
      enqueueTranslate(rec);
      if (persistSession()) await removeDeferredReceipt(item);
      return { ok: true, text };
    } catch (err) {
      const msg = String((err && err.message) || err).slice(0, 120);
      lastRecoverErr = msg;
      rowEl.classList.remove('pending');
      rowEl.classList.add('error');
      item.failCount = (item.failCount || 0) + 1;
      const permanent = recoverErrIsPermanent(msg, err && err.status);
      reportClientError('recover', err,
        `seq=${item.seq} time=${item.timeLabel} permanent=${permanent} fail=${item.failCount}`);
      if (permanent) {
        setRowText(rowEl, `识别失败（已跳过）：${msg}`);
      } else {
        setRowText(rowEl, `补识别失败：${msg}`);
      }
      return { ok: false, permanent, err: msg };
    } finally {
      recoverInflight = Math.max(0, recoverInflight - 1);
    }
  }

  // 并发补识别：返回 true=本轮没有失败（可能仍有新存进来的）
  async function recoverStored(opts = {}) {
    if (recoverBusy || !stored.length) return false;
    recoverBusy = true;
    autoRecovering = !!opts.auto;
    // 补识别只处理存盘积压；新录音必须立刻回到实时识别，否则越补越积
    if (mode === 'deferred' && !serverDown) {
      mode = 'live';
      failStreak = 0;
      lastRecogErr = '';
      updateModeChip();
    }
    btnRecover.disabled = true;
    const total = stored.length;      // 只吃这一轮开始时的数量，期间新存的下轮再补
    const batch = stored.splice(0, total);
    batch.forEach((it, i) => { it.__rIdx = i; });
    const remaining = new Map(batch.map((it) => [it, it]));
    let done = 0;
    let skipped = 0;
    let ok = true;
    let transient = null;
    let cursor = 0;
    const workers = Math.max(1, Math.min(recoverConcurrency, batch.length));
    const updateProgress = () => {
      const txt = `补识别中 ${done}/${total}（并发 ${recoverConcurrency}）`;
      btnRecover.textContent = txt;
      elSegInfo.textContent = txt;
    };
    setEmotion('40');
    updateModeChip();
    updateRecoverBtn();
    updateProgress();

    const lane = async () => {
      while (!transient && cursor < batch.length) {
        if (inflight > 0 || livePendingCount() > 0) {
          await waitForRealtimeIdle();
          continue;
        }
        const item = batch[cursor++];
        if (!remaining.has(item)) continue;
        updateProgress();
        const res = await recoverOne(item);
        if (res.ok) {
          remaining.delete(item);
          done += 1;
          updateStats();
          continue;
        }
        if (res.permanent) {
          // 坏文件/空音频：跳过，继续后面的，不卡住整批
          remaining.delete(item);
          skipped += 1;
          ok = false;
          continue;
        }
        // 超时/10054/429/400 等：本轮不再开新请求，立刻降到 1 并发
        if (!transient) {
          recoverConcurrency = 1;
          recoverSuccessRounds = 0;
          showBanner(`补识别失败，已降到 1 并发：${res.err}`, { kind: 'error', sticky: true });
        }
        transient = item;
        ok = false;
        break;
      }
    };

    await Promise.all(Array.from({ length: workers }, () => lane()));

    if (transient) {
      // 没做完的按原顺序放回队首（含失败那段），等下一轮
      const left = [...remaining.values()].sort((a, b) => a.__rIdx - b.__rIdx);
      stored.unshift(...left);
    }
    batch.forEach((it) => { delete it.__rIdx; });

    recoverBusy = false;
    autoRecovering = false;
    btnRecover.disabled = false;
    if (!stored.length) {
      // 这一批处理完了（即使跳过了坏段）：必须回实时，不能停在 deferred 假装还有积压
      mode = 'live';
      failStreak = 0;               // 旧的连续失败计数不能带到恢复后，否则一次抖动又降级
      lastRecogErr = '';
      autoRecoverFails = 0;
      autoRecoverNextAt = 0;
      setEmotion('19');
      if (skipped > 0) {
        showBanner(`已补识别 ${done} 段，跳过 ${skipped} 段坏音频（见对应行），实时识别恢复。`,
          { kind: 'warning', sticky: true });
      } else if (ok) {
        if (opts.auto) showBanner(`已自动补识别 ${done} 段，实时识别恢复。`, { kind: 'success' });
        else if (!opts.orphan) showBanner(`补识别完成（${done} 段），已回到实时识别。`, { kind: 'success' });
      }
    } else if (ok) {
      // 补识别期间又存了新片段：保持实时识别，过 1.5 秒再补下一轮
      mode = 'live';
      autoRecoverNextAt = Date.now() + 1500;
    } else {
      mode = 'deferred';              // 失败且还有积压：绝不假装回到 live
    }
    if (ok) {
      lastRecoverErr = '';
      // 连续 2 轮全成功再升一级；失败时上面已降回 1
      recoverSuccessRounds += 1;
      if (recoverSuccessRounds >= 2 && recoverConcurrency < RECOVER_MAX_CONCURRENCY) {
        recoverConcurrency += 1;
        recoverSuccessRounds = 0;
        showBanner(`补识别连续成功，并发升到 ${recoverConcurrency}。`, { kind: 'success' });
      }
    }
    updateModeChip();
    updateRecoverBtn();
    elSegInfo.textContent = stored.length
      ? `已转写 ${segments.length} 段 · 待补识别 ${stored.length}`
      : `已转写 ${segments.length} 段`;
    recoverLog.push({
      at: Date.now(), auto: !!opts.auto, before: total, done, skipped, ok,
      left: stored.length, concurrency: recoverConcurrency, err: lastRecoverErr,
    });
    if (recoverLog.length > 20) recoverLog.shift();
    updateStats();
    return ok;
  }

  // 自动补识别：服务连续正常 ≥10 秒、有存盘、空闲时才跑；同一时间只跑一个
  function autoRecoverReady() {
    if (autoRecovering || recoverBusy || serverDown) return false;
    if (!stored.length) return false;
    if (!serverOkSince || Date.now() - serverOkSince < AUTO_RECOVER_GRACE_MS) return false;
    return Date.now() >= autoRecoverNextAt;
  }

  async function autoRecoverTick() {
    if (!autoRecoverReady()) return;
    autoRecovering = true;
    updateModeChip();
    updateRecoverBtn();
    const ok = await recoverStored({ auto: true });
    autoRecovering = false;
    if (ok) {
      autoRecoverFails = 0;
      if (mode === 'live') autoRecoverNextAt = 0;
      else autoRecoverNextAt = Date.now() + 1500;   // 期间又存了新的，马上再补一轮
    } else if (stored.length) {
      autoRecoverFails += 1;
      const wait = autoRecoverFails <= 1 ? 10000 : 30000;
      autoRecoverNextAt = Date.now() + wait;
      showRecoverFailure(wait);
    } else {
      // 只剩永久坏段被跳过、队列已空：不要用“X 秒后重试”覆盖掉跳过提示
      autoRecoverFails = 0;
      autoRecoverNextAt = 0;
    }
    updateModeChip();
    updateRecoverBtn();
    updateStats();
  }

  function startAutoRecoverWatch() {
    if (autoRecoverTimer) return;
    autoRecoverTimer = setInterval(() => {
      if (document.hidden) return;
      autoRecoverTick();
    }, 2000);
  }

  // ------------------------------------------------------------ 孤儿音频找回
  function sidStartMs(sid) {
    const m = /^S(\d{10,})$/.exec(String(sid || ''));
    return m ? Number(m[1]) : 0;
  }

  function orphanTitle(startMs) {
    const d = new Date(startMs || Date.now());
    return `课堂记录 ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function placeRowByTime(node, timeLabel) {
    const row = node && node.row;
    const target = timeToSec(timeLabel);
    if (!row || target === null) return;
    let next = null;
    elTranscript.querySelectorAll('.seg, .annotation-row').forEach((el) => {
      if (next || el === row) return;
      const sec = el.dataset.offsetMs === undefined ? timeToSec(el.dataset.time || '') : Number(el.dataset.offsetMs) / 1000;
      if (sec !== null && sec > target) next = el;
    });
    if (next) elTranscript.insertBefore(row, next);
  }

  async function saveRecoveredTranscript(title) {
    const usable = segments.filter((s) => (s.text || '').trim())
      .slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)
        || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    if (!usable.length && !annotations.length) return '';
    const maxAt = Math.max(...usable.map((s) => Number(s.at) || 0), sessionBaseAt || 0);
    const duration = fmtClock(Math.max(0, maxAt - (sessionBaseAt || maxAt)));
    const res = await fetch('/api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        duration,
        session: sessionId,
        annotations,
        segments: usable.map((s) => ({
          time: s.time, text: s.text, tr: s.tr || '',
          spk: spkLabels[String(s.seq)] || Number(s.spk) || 0,
        })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.path) throw new Error(data.error || `HTTP ${res.status}`);
    dirty = false;
    elSaved.textContent = `已保存：${data.path}`;
    elSaved.classList.remove('hidden');
    elFoot.textContent = notesReady
      ? '转写稿已存好，接着整理讲稿和笔记…'
      : '转写稿已存到工作区。';
    syncNotesButton();
    updateStats();
    renderDraftBar();
    return data.path;
  }

  async function importOrphans(files, sid, startMs) {
    const title = orphanTitle(startMs);
    if ((segments.length || annotations.length) && String(sessionId) !== String(sid)) {
      showBanner('当前页面已经是另一节课了。先结束并保存这一节，再点「找回未识别的音频」。',
        { kind: 'warning', sticky: true });
      return;
    }
    if (!segments.length && !annotations.length) {
      resetAnnotations();
      sessionId = sid;
      sessionBaseAt = startMs || Date.now();
      recordedSec = 0;
      seqNo = 0;
      pageCurated = false;
      pageTitle = title;
      sessionTitle = title;
      const t = $('txTitle');
      if (t) t.textContent = title;
      elTranscript.innerHTML = '';
      const wrap = document.querySelector('.transcript-wrap');
      if (wrap) wrap.classList.add('restored');
    } else if (!sessionBaseAt) {
      sessionBaseAt = startMs || Date.now();
    }
    if (!pageTitle) {
      pageTitle = title;
      const t = $('txTitle');
      if (t) t.textContent = title;
    }
    const sorted = files.slice().sort((a, b) =>
      (Number(a.offsetSec) || 0) - (Number(b.offsetSec) || 0)
      || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const before = segments.length;
    const items = [];
    sorted.forEach((f) => {
      const off = Math.max(0, Number(f.offsetSec) || 0);
      const timeLabel = fmtClock(off * 1000);
      const at = (startMs || sessionBaseAt) + off * 1000;
      const node = addSegmentRow(timeLabel);
      placeRowByTime(node, timeLabel);
      items.push({ seq: Number(f.seq), at, timeLabel, node, session: sid, title });
    });
    stored.push(...items);
    recordedSec = Math.max(recordedSec, ...sorted.map((f) =>
      Math.max(0, Number(f.offsetSec) || 0) + 6));
    seqNo = Math.max(seqNo, ...items.map((it) => Number(it.seq) || 0));
    if (!sessionBaseAt) sessionBaseAt = startMs || Date.now();
    updateModeChip();
    updateRecoverBtn();
    updateStats();
    showBanner(`正在补 ${items.length} 段（来自之前刷新前的录音）…`, { kind: 'info' });
    setEmotion('40');
    const logBefore = recoverLog.length;
    const ok = await recoverStored({ orphan: true });
    const lastRound = recoverLog.length > logBefore ? recoverLog[recoverLog.length - 1] : {};
    const skippedN = Number(lastRound.skipped) || 0;
    if (!ok && stored.length) {
      // 孤儿找回失败也和自动补识别共用 10s→30s 退避，别立刻重打上游
      autoRecoverFails = Math.max(1, autoRecoverFails);
      const wait = autoRecoverFails <= 1 ? 10000 : 30000;
      autoRecoverNextAt = Date.now() + wait;
    }
    const added = segments.length - before;
    if (added > 0) {
      try {
        const path = await saveRecoveredTranscript(pageTitle || title);
        const skipNote = skippedN ? `，跳过 ${skippedN} 段坏音频（见对应行）` : '';
        showBanner(`已补回 ${added} 段（来自之前刷新前的录音）${skipNote}，转写稿已保存：${path}`,
          { kind: 'success' });
      } catch (err) {
        showBanner(`已补回 ${added} 段，但转写稿保存失败：${String(err.message || err).slice(0, 120)}`,
          { kind: 'error', sticky: true });
      }
    } else if (stored.length) {
      showBanner(`补识别没有成功，${stored.length} 段还在队列里，稍后会自动重试。`,
        { kind: 'warning', sticky: true });
    } else if (skippedN) {
      showBanner(`已跳过 ${skippedN} 段坏音频（见对应行），没有可补回的文字。`,
        { kind: 'warning', sticky: true });
    } else {
      showBanner('没有找到可补回的文字。', { kind: 'info' });
    }
    updateModeChip();
    updateRecoverBtn();
    updateStats();
    syncNotesButton();
    renderDraftBar();
    return added;
  }

  async function findOrphans() {
    if (recoverBusy) return;
    const sid = sessionId;
    let data;
    try {
      data = await localJson('/api/orphans?session=' + encodeURIComponent(sid), {}, 10000);
    } catch (err) {
      showBanner(`找不到未识别的音频：${String(err.message || err).slice(0, 120)}。`
        + '如果页面刚刷新过，请确认本地服务已是最新版本。', { kind: 'error', sticky: true });
      return;
    }
    const files = (data && Array.isArray(data.files) ? data.files : [])
      .filter((f) => f && Number(f.seq));
    if (!files.length) {
      showBanner('没有找到未识别的音频（下一段录音会再试）。', { kind: 'info' });
      return;
    }
    const startMs = Number(data.startMs) || sidStartMs(sid) || Date.now();
    const estSec = files.reduce((n, f) => n + (Number(f.size) || 0) / 32000, 0);
    const mins = Math.max(1, Math.round(estSec / 60));
    const ok = window.confirm(
      `找到 ${files.length} 段未识别的音频，预计 ${mins} 分钟。\n`
      + '现在补识别并按录音时间插回当前转写吗？');
    if (!ok) return;
    await importOrphans(files, sid, startMs);
  }

  function drain(timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const tick = () => {
        if (inflight === 0 && livePendingCount() === 0) return resolve();
        if (Date.now() > deadline) return resolve();
        setTimeout(tick, 150);
      };
      tick();
    });
  }

  function flushSegment(final) {
    if (!buffered) return;
    const captured = buffered;                 // 本段采样数（源采样率）
    const total = new Float32Array(buffered);
    let off = 0;
    for (const c of chunks) { total.set(c, off); off += c.length; }
    chunks = [];
    buffered = 0;

    // 剩余太少就别当一段（避免半句话）
    if (!final && total.length < TARGET_RATE * 0.6) return;

    // 片段时间戳用真实录到的采样数算，和「时长」同一个口径
    const srcRate = audioCtx ? audioCtx.sampleRate : lastSampleRate;
    const segStartSec = Math.max(0, recordedSec - captured / srcRate);
    const timeLabel = fmtClock(segStartSec * 1000);
    const node = addSegmentRow(timeLabel);
    const pcm = downsample(total, srcRate, TARGET_RATE);
    const wav = encodeWav(pcm, TARGET_RATE);
    const seqValue = ++seqNo;
    const tone = toneTag(pcm, TARGET_RATE);   // 只算不挂：等识别出文字后一起决定

    if (!sessionBaseAt) sessionBaseAt = Date.now() - recordedSec * 1000;
    pageCurated = false;      // 又录了新段落，这一页重新变成「未整理」
    const item = {
      uid: ++uploadUid,
      wav, timeLabel, node, seq: seqValue, tone,
      at: Math.round(sessionBaseAt + segStartSec * 1000),
      session: sessionId,
      title: pageTitle || sessionTitle,
      sessionBaseAt,
      recordedSec,
      segList: segments,
      state: 'queued',
      attempts: 0,
    };

    if (mode === 'deferred') {
      storeSegment(item);
    } else {
      pendingUploadMap.set(item.uid, item);
      fireQueue.push(item);
      pump();
    }
  }

  // ------------------------------------------------------------ 采集

  // 录音期间别让电脑待机：页面可见时申请 Screen Wake Lock，停止录音时释放。
  // 页面切后台时浏览器可能自动释放锁，回到前台再补申请；拿不到就静默降级
  // （服务端还会根据最近 60 秒有没有音频请求做 SetThreadExecutionState 兜底）。
  let wakeLock = null;
  let wakeLockWanted = false;

  async function acquireWakeLock(reason) {
    wakeLockWanted = true;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
      reportClientError('wakelock', new Error('浏览器不支持 Screen Wake Lock'), `reason=${reason}`);
      return;
    }
    if (wakeLock && !wakeLock.released) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!wakeLockWanted) {          // 等锁期间已经停止录音：立刻还回去
        try { lock.release(); } catch (_) {}
        return;
      }
      wakeLock = lock;
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = null;
      });
    } catch (err) {
      wakeLock = null;
      reportClientError('wakelock', err, `reason=${reason}`);
    }
  }

  function releaseWakeLock() {
    wakeLockWanted = false;
    const lock = wakeLock;
    wakeLock = null;
    try { lock && lock.release && lock.release(); } catch (_) {}
  }

  // 显式告诉服务端「正在录音」：服务端据此持有 SetThreadExecutionState，
  // 5 秒一次心跳；停止/暂停发 on=0，页面关闭用 sendBeacon 兜底。
  // 这样即使长时间静音、一个 /api/segment 都没有，服务端也不会放开系统待机。
  let recordHeartbeatTimer = null;

  function sendRecordState(on, beacon) {
    try {
      const url = '/api/record?on=' + (on ? '1' : '0');
      if (beacon && navigator.sendBeacon) {
        navigator.sendBeacon(url, '');
        return;
      }
      fetch(url, { method: 'POST', body: '1', keepalive: !!beacon }).catch(() => {});
    } catch (_) {}
  }

  function startRecordHeartbeat() {
    if (recordHeartbeatTimer) clearInterval(recordHeartbeatTimer);
    sendRecordState(true, false);
    recordHeartbeatTimer = setInterval(() => sendRecordState(true, false), 5000);
  }

  function stopRecordHeartbeat(beacon) {
    if (recordHeartbeatTimer) {
      clearInterval(recordHeartbeatTimer);
      recordHeartbeatTimer = null;
    }
    sendRecordState(false, !!beacon);
  }

  window.addEventListener('pagehide', (event) => {
    // 进 bfcache 不是关窗：页面可能原样回来，录音和服务都不该被当成结束。
    if (event.persisted !== false) return;
    if (running) {
      // 录音中关窗：beforeunload 提示可能被浏览器抑制，无法确认用户是否真要关，
      // 所以这里只让服务端释放「录音中」的持有，不发停止请求；
      // 录音本身随页面消失而中断，服务继续运行，可重新打开接着录。
      stopRecordHeartbeat(true);
      return;
    }
    // 确认不是 bfcache 的关页才通知服务端（服务端 1.5 秒宽限，刷新会被新页面请求撤销）。
    try {
      if (navigator.sendBeacon) navigator.sendBeacon('/api/client-closed', JSON.stringify({ intent: 'stop' }));
    } catch (_) {}
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakeLockWanted && running) {
      acquireWakeLock('visible');
    }
  });

  async function start(opts = {}) {
    await deferredUploadsReady;
    const resume = opts.resume === true;
    if (running || startPending) { return; }
    if (serviceStopped) {
      showBanner('服务已停止，等它重新起来（重新打开软件）后再开始。',
        { kind: 'error', sticky: true });
      return;
    }
    if (!sessionTitle) {
      if (!resume) { openCourseModal(); return; }
      sessionTitle = pageTitle;
    }
    if (!resume && !sessionTitle) { openCourseModal(); return; }

    // 新开一节：上一段还没保存就先把转写稿存下来，存不了就不清屏。
    // 续录时绝对不能走这里——内容要原样留着。
    if (!resume && !annotationSessionClosed && dirty && hasPageContent()) {
      setModeText('先保存上一段…', 'busy');
      const ok = await saveSession();
      if (!ok) {
        setModeText('上一段没保存', 'warn');
        showBanner('刚才那节课还没保存成功，先别开始新的；确认服务正常后点「生成」或在「处理」里重试。',
          { kind: 'warning', sticky: true });
        return;
      }
    }
    setView('log');
    setModeText('启动中…', 'busy');   // 一点下去就该看到变化，用来判断点击有没有被接住
    startPending = true;
    setTimeout(() => { startPending = false; }, 1500);

    hideBanner();
    elSaved.classList.add('hidden');
    if (btnMain) btnMain.disabled = false;   // 先解锁：即使麦克风失败，也能点「结束」

    if (connAsrBad || connNotesBad) {
      setModeText('KEY 被拒绝', 'warn');
      showBanner('KEY 被拒绝，先到「设置」核对。右上角的「识别」「整理」标签可以点一下重测。',
        { kind: 'error', sticky: true });
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setEmotion('38');               // 拒绝/受限
      setModeText('无麦克风接口', 'warn');
      showBanner('这个页面拿不到麦克风接口——请用 http://127.0.0.1:8787 打开（局域网 IP 或 https 才行）。',
        { kind: 'error', sticky: true });
      return;
    }
    try {
      setEmotion('31');                 // 接收任务：正在等权限
    micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      setModeText('麦克风被拒绝', 'warn');
      showBanner(`拿不到麦克风（${err.name}：${err.message}）。点地址栏左边的锁/麦克风图标，把权限改成「允许」，再点开始。`,
        { kind: 'error', sticky: true });
      return;
    }

    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    lastSampleRate = audioCtx.sampleRate;
    sourceNode = audioCtx.createMediaStreamSource(micStream);
    procNode = audioCtx.createScriptProcessor(4096, 1, 1);
    sinkNode = audioCtx.createGain();
    sinkNode.gain.value = 0; // 静音，只为让 ScriptProcessor 持续回调

    const segSamples = () => segSeconds * audioCtx.sampleRate;

    let cbCount = 0;
    procNode.onaudioprocess = (ev) => {
      if (paused) return;
      const data = ev.inputBuffer.getChannelData(0);
      chunks.push(new Float32Array(data));
      buffered += data.length;
      recordedSec += data.length / audioCtx.sampleRate;

      // 时长由音频回调驱动刷新，不依赖定时器（后台标签页定时器会被节流）
      if (++cbCount % 6 === 0) { setClockText(durationText()); updateHourMeter(recordedSec); }

      // 电平表
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);

      // 音量环、光晕、30 秒波形（必须在 rms 之后）
      if (cbCount % 3 === 0) { pulseRing(rms); pulseGlow(rms); }
      pushWave(rms);

      // 句子边界：宁可等一个停顿，也不要把句子从中间切断
      const chunkMs = (data.length / audioCtx.sampleRate) * 1000;
      const loud = rms > Math.max(noiseFloor * 2.2, 0.006);
      if (loud) {
        speechSeen = true;
        silenceMs = 0;
      } else {
        silenceMs += chunkMs;
        // 噪声底只下不上：只有更安静时才更新，避免把说话声吸收成“环境噪声”
        if (rms < noiseFloor) noiseFloor = noiseFloor * 0.9 + rms * 0.1;
      }

      const longEnough = buffered >= audioCtx.sampleRate * MIN_SEGMENT_SEC;
      const atPause = longEnough && speechSeen && silenceMs >= PAUSE_MS;
      const atCap = buffered >= segSamples();
      if (atPause || atCap) {
        flushSegment(false);
        silenceMs = 0;
        speechSeen = false;
      }

      // 实时字幕（本地·流式 / 有道）：同一路 PCM 再喂一份
      // （16k/16bit/单声道，100ms 一帧）。只是旁路，不影响上面的 15 秒切片和 flushSegment。
      if (ydLiveMode()) ydPush(data, audioCtx.sampleRate);
    };

    sourceNode.connect(procNode);
    procNode.connect(sinkNode);
    sinkNode.connect(audioCtx.destination);

    // 频谱：同一个音源再分一路给 AnalyserNode
    initSpectrum();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.72;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    sourceNode.connect(analyser);
    startSpectrum();

    modeSwitchSeq += 1;                 // 新一轮录音，作废旧模式检查
    activeMode = savedModeNow();        // 本次录音真正用的识别方式（设置里保存的值）
    runToken += 1;
    running = true;
    paused = false;
    ydSyncVisibility();                 // 记录页 + 录音中：允许窄条出现（有文字时才显示）
    renderLiveFixBadge();               // 实时纠错状态徽标：录音中且纠错开着才显示
    renderLiveFixConfigRow();
    // 实时字幕：麦克风已经通了再连，省得连上了却没有声音
    if (ydLiveMode()) ydStart();
    acquireWakeLock('start');
    startRecordHeartbeat();

    startedAt = Date.now() - (resume ? recordedSec * 1000 : 0);
    silenceMs = 0;
    speechSeen = false;
    lastToneSeq = -99;
    lastToneEmoji = '';
    noiseFloor = 0.02;
    trQueue.length = 0;
    trBusy = false;
    mode = 'live';
    failStreak = 0;
    recoverBusy = false;
    autoRecoverFails = 0;
    autoRecoverNextAt = 0;
    autoRecovering = false;
    lastRecoverErr = '';
    btnBackfill.classList.add('hidden');
    if (!resume) {
      resetAnnotations();
      recordedSec = 0;
      segments = [];
      seqNo = 0;
      sessionId = 'S' + Date.now();
      sessionBaseAt = Date.now();
      pageTitle = sessionTitle;
      pageCurated = false;
      restoredSameSession = false;
      sessionWasResumed = false;
      stored.length = 0;
      btnRecover.classList.add('hidden');
      elTranscript.innerHTML = '';
      dirty = false;
      clearStored();
      resetShots();                       // 新的一节课，截图重新计数
    } else {
      // 续录：保留 segments / seqNo / sessionId / sessionBaseAt / recordedSec / shots，
      // 新段落的时间标签从「已录时长」接着走。
      if (!sessionBaseAt) sessionBaseAt = Date.now() - recordedSec * 1000;
      if (!sessionId) sessionId = 'S' + Date.now();
      pageTitle = pageTitle || sessionTitle;
      sessionWasResumed = true;
      ensureTranscriptRows();
      confirmedDeferred.forEach(attachConfirmedDeferred);
      for (const {item} of deferredUploads.values()) {
        if (item.session === sessionId) seqNo = Math.max(seqNo, item.seq);
      }
    }
    const badge = $('txMode');
    if (badge) badge.classList.add('hidden');
    const wrap = document.querySelector('.transcript-wrap');
    if (wrap) wrap.classList.remove('restored');
    setStatus('live');
    setStatsView('recording');
    setMainState('recording');
    syncMainState();
    btnPause.classList.remove('is-collapsed');
    syncNotesButton();
    setPauseLabel('暂停');
    setFollow(true);

    clearInterval(timerId);
    clearInterval(statsTimer);
    // 45 秒没识别到新内容就转"等待输入"
    clearInterval(silenceTimer);
    silenceTimer = setInterval(() => {
      if (!running || paused) return;
      const quiet = Date.now() - (lastTextAt || Date.now());
      if (quiet > 45000) setEmotion('35');
    }, 5000);
    timerId = setInterval(() => {
      setClockText(durationText());
      syncMainState();
    }, 500);

    // 心跳：统计数字与页脚状态，不依赖每段识别是否成功
    clearInterval(statsTimer);
    statsTimer = setInterval(() => {
      updateStats();
      updateModeChip();      // 状态灯也走心跳，避免停在旧值
      syncNotesButton();     // 按钮可用性同样跟着心跳刷新
      const withText = segments.filter((x) => (x.text || '').trim()).length;
      const q = inflight + fireQueue.length;
      elFoot.textContent = `录音中 · 已收 ${withText} 段` + (q ? ` · 队列 ${q}` : '');
    }, 800);
    setClockText(resume ? durationText() : '00:00');
    elSegInfo.textContent = resume ? `继续录音 · 已 ${durationText()}` : '正在听……';
    updateModeChip();
    setEmotion('01');
    setTimeout(() => { if (running && !paused) setEmotion('16'); }, 700);
    updateStats();
    if (resume) {
      showBanner(opts.hint || `继续上次的录音（已 ${durationText()}），接着往后记。`, { kind: 'info' });
      persistSession();
    }
  }

  function togglePause() {
    if (!running) return;
    paused = !paused;
    setPauseLabel(paused ? '继续' : '暂停');
    setEmotion(paused ? '04' : '16');
    setStatus(paused ? 'paused' : 'live');
    elSegInfo.textContent = paused ? '已暂停' : '正在听……';
    ydSyncVisibility();                 // 暂停即隐藏；继续后等下一句再出现

    if (paused) {
      ydPanelReset();                   // 暂停即隐藏，恢复后从下一句开始
      releaseWakeLock();
      stopRecordHeartbeat(false);
      flushSegment(false);  // 把当前半段先送出去
      ydStop('已暂停');      // 暂停就没有音频帧了，别让有道那头干等
    } else {
      acquireWakeLock('resume');
      startRecordHeartbeat();
      if (ydLiveMode()) ydStart();
    }
  }

  async function stop() {
    if (!running && !segments.length && !annotations.length && !stored.length && !deferredUploadCount()) {
      flashEmotion('12', '02', 2600);   // 失落
      showBanner('现在既没在录音，也没有可保存的内容。先点「开始听课」；如果刚录完，稿子已经存好了。',
        { kind: 'info' });
      return;
    }
    const wasRunning = running;
    closeAnnotationEditor();
    annotationSessionClosed = true;
    $('btnAnnotation').disabled = true;
    modeSwitchSeq += 1;                // 解除了录音状态：之后保存只改配置，下次录音才切链路
    running = false;
    renderLiveFixBadge();              // 收尾时收起纠错徽标
    renderLiveFixConfigRow();
    ydPanelReset();                    // 收尾中不再显示实时字幕
    ydSyncVisibility();
    releaseWakeLock();
    stopRecordHeartbeat(false);
    setModeText('收尾中…', 'busy');

    setMainState('busy');
    // 收尾保护：万一收尾里某一步卡住，15 秒后把按钮放回来，不至于永远卡着
    const finishGuard = setTimeout(() => {
      if (mainState === 'busy') setMainState('recording');
    }, 15000);
    hideBanner();
    elSegInfo.textContent = '正在收尾…';
    clearInterval(timerId);
    timerId = null;
    clearInterval(statsTimer);
    statsTimer = null;
    if (wasRunning) setClockText(durationText());

    // 第一件事：立刻掐掉麦克风。按了结束就一定得停
    try {
      micStream && micStream.getTracks().forEach((t) => t.stop());
    } catch (err) {
      console.error('停止麦克风失败', err);
    }
    paused = true;
    // 实时字幕先收尾（发结束帧让有道吐最后一句）；正式稿仍然由下面这行 flushSegment 生成
    try {
      ydStop('已停止');
    } catch (err) {
      console.error('停止实时字幕失败', err);
    }
    try {
      flushSegment(true);
    } catch (err) {
      console.error('收尾 flush 失败', err);
    }

    stopSpectrum();
    clearWave();
    try { analyser && analyser.disconnect(); } catch (_) {}
    analyser = null;
    freqData = null;
    try { procNode && procNode.disconnect(); } catch (_) {}
    try { sourceNode && sourceNode.disconnect(); } catch (_) {}
    try { sinkNode && sinkNode.disconnect(); } catch (_) {}
    try { audioCtx && audioCtx.close(); } catch (_) {}
    try { micStream && micStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    procNode = sourceNode = sinkNode = audioCtx = micStream = null;

    setStatus('idle');
    setStatsView('idle');
    btnPause.classList.add('is-collapsed');
    clearTimeout(finishGuard);
    updateModeChip();
    elSegInfo.textContent = `共 ${segments.length} 段`;
    setEmotion('41');
    setTimeout(() => { if (!running) setEmotion('02'); }, 1200);

    // 收尾期间先停掉自动补识别，并等它手上那一段处理完，避免同一段被两边重复识别
    autoRecoverNextAt = Date.now() + 120000;
    const stopSession = sessionId;
    const snapshotSource = segments;
    const pending = [];
    const deferred = [];
    const meta = {
      title: sessionTitle || pageTitle || defaultTitle(),
      session: stopSession, sessionBaseAt, recordedSec, shots: shots.slice(),
      annotations: copyAnnotations(annotations),
      speakers: { ...spkLabels }, lang: currentLang, resume: sessionWasResumed, deferred,
    };
    for (const entry of deferredUploads.values()) {
      if (entry.item.session !== stopSession || entry.item.finishQueue) continue;
      entry.item.finishQueue = pending;
      entry.item.finishing = true;
      deferred.push(entry.confirmed);
    }
    const waitRecoverAt = Date.now();
    while (recoverBusy && Date.now() - waitRecoverAt < 15000) {
      await sleep(200);
    }
    // 存稿之后自动整理：完整讲稿 + 结构化笔记
    // 交给后台：把这一节的数组引用和待补识别音频一起打包，后台自己等、自己存
    if (stopSession === sessionId) pending.push(...stored.splice(0));
    pending.forEach((item) => { item.finishing = true; });
    updateStats();
    updateRecoverBtn();
    setView('jobs');

    persistSession();  // 保留恢复副本，直到服务端确认转写稿已经落盘
    flushDraftSync();  // 收尾这一刻就把草稿写实，后面异步整理失败也不会丢
    finishSession(snapshotSource, pending, meta);

    // 本节已交给后台；恢复副本由 finishSession 在保存成功后清除。
    elTranscript.innerHTML = '<p class="empty">本节已交给后台保存和整理，内容可在「历史」里查看。点「开始听课」录下一节。</p>';
    const badge2 = $('txMode');
    if (badge2) badge2.classList.add('hidden');
    const wrap2 = document.querySelector('.transcript-wrap');
    if (wrap2) wrap2.classList.remove('restored');

    sessionTitle = '';
    const titleEl = $('txTitle');
    if (titleEl) titleEl.textContent = '转写记录';
    syncNotesButton();   // 本节内容还在内存里，允许再整理一次
    setMainState('idle');
  }

  async function waitForLivePending(timeoutMs, onTick) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (livePendingCount() === 0) break;
      if (onTick) onTick(livePendingCount());
      await sleep(250);
    }
    return { remaining: livePendingCount(), failed: failedPendingCount() };
  }

  function resumePendingFinish() {
    if (!pendingFinish) return;
    const p = pendingFinish;
    pendingFinish = null;
    finishSession(p.source, p.pending, p.meta, p.job);
  }

  // 收尾：只吃「快照」，不碰全局状态，所以随时可以开下一节
  async function finishSession(source, pending, meta, existingJob) {
    meta = meta || {};
    meta.title = meta.title || pageTitle || sessionTitle || defaultTitle();
    meta.session = meta.session || sessionId;
    const job = existingJob || startJob(meta.title);
    updateJob(job, { status: 'running', detail: '等待最后几段识别…', draftTitle: meta.title,
      draftSessionId: meta.session, kind: job.kind || 'finish' });
    setView('jobs');
    setEmotion('37');                  // 复述回忆：开始保存并整理
    setTimeout(() => setEmotion('30'), 900);

    if (meta.deferred?.length) {
      updateJob(job, { detail: `正在等待 ${meta.deferred.length} 段音频存盘确认，失败会自动重传…` });
      await Promise.all(meta.deferred);
      meta.deferred = [];
    }

    // 0) 还没传完的音频先等；服务挂着时最多等 45 秒，期间健康探测会把它拉回来
    if (livePendingCount() > 0) {
      const waited = await waitForLivePending(45000, (left) => {
        updateJob(job, { detail: `还有 ${left} 段在补传，等本地服务…` });
        if (serverDown) showBanner(`还有 ${left} 段没传完，正在等本地服务回来；服务恢复后会自动补传。`,
          { kind: 'warning', sticky: true });
      });
      if (waited.remaining > 0) {
        pendingFinish = { source, pending, meta, job };
        updateJob(job, { detail: `还差 ${waited.remaining} 段没补传完，服务恢复后自动继续` });
        showBanner(`还差 ${waited.remaining} 段没补传完，先不整理。服务恢复后会自动接着整理，别关这个页面。`,
          { kind: 'warning', sticky: true });
        notice(`还差 ${waited.remaining} 段没补传完，先没整理；服务恢复后会自动继续。`, '', 20000);
        return;
      }
    }

    // 0b) 本地 15 秒的实时纠错是异步的：快照前等它收敛一小会儿，让存稿尽量拿到纠错后的文字；
    //     纠错失败/超时本来就保留原文，等到上限就先存当前文字，不卡住收尾。
    if (liveFixPendingCount('local') > 0) {
      updateJob(job, { detail: '等待实时纠错…' });
      const fixIdle = await waitForLiveFixIdle(9000, (left) => updateJob(job, {
        detail: `等待实时纠错（还有 ${left} 段）…`,
      }));
      if (!fixIdle) updateJob(job, { detail: '实时纠错还没回来，先存当前文字…' });
    }

    const snapshot = (source || [])
      .filter((x) => (x.text || '').trim())
      .map((x) => ({
        seq: x.seq, at: x.at, time: x.time, text: x.text, tr: x.tr || '',
        spk: (meta.session === sessionId ? spkLabels : meta.speakers)[String(x.seq)] || x.spk || 0,
      }));

    // 1) 后台补识别：把存盘的音频转成文字，结果写进快照，不碰界面
    let pendingFailed = 0;
    const recognizedDeferred = [];
    if (pending.length) {
      updateJob(job, { detail: `补识别 ${pending.length} 段…` });
      for (const item of pending) {
        // 用户可能已经开了下一节：实时识别在排队时先让路，最多等 15 秒就继续
        if (inflight > 0 || livePendingCount() > 0) {
          updateJob(job, { detail: '等实时识别空闲…' });
          await waitForTranscribeIdle(15000);
        }
        try {
          const data = await localJson('/api/transcribe-file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: meta.session, seq: item.seq, lang: meta.lang }),
          }, 65000);
          const text = (data.text || '').trim();
          if (item.deferredKey) recognizedDeferred.push(item);
          if (text) {
            snapshot.push({
              seq: item.seq, at: item.at, time: item.timeLabel, text, tr: '',
              spk: (meta.session === sessionId ? spkLabels : meta.speakers)[String(item.seq)] || 0,
            });
          }
        } catch (_) { pendingFailed += 1; /* 单段失败不影响整体，最后明确提示 */ }
      }
    }

    // 2) 当前页 + 未整理草稿合并，时间轴从最早一段重排
    const mergedInfo = mergeForNotes(snapshot, meta.title, null, meta);
    const finalSegments = mergedInfo.segments;
    if (!finalSegments.length && !mergedInfo.annotations.length) {
      updateJob(job, { status: 'error', detail: '这一节没有识别到内容' });
      notice('这节没听到内容，白录了。', '', 15000);
      return;
    }
    const added = mergedInfo.added;
    const duration = fmtClock((mergedInfo.durationSec || 0) * 1000);
    if (added > 0) updateJob(job, { detail: `合并上次未整理的 ${added} 段…` });

    // 3) 存转写稿（合并后的版本，连同截图清单一起存）
    updateJob(job, { detail: '保存转写稿…' });
    for (let guard = 0; guard < 40 && (pendingShot || pastePending > 0); guard += 1) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const shotList = mergedInfo.shots;
    let saved = false;
    const saveBody = {
      title: meta.title, duration, session: meta.session, segments: finalSegments, shots: shotList,
      annotations: mergedInfo.annotations,
      resume: meta.resume, basePath: knownTranscriptPath(meta.session),
    };
    let saveRes = await postJsonRetry('/api/save', saveBody, 4, 1500);
    if (!saveRes.ok && await waitForServer(45000)) {
      // 服务刚重启回来，再给一次机会
      saveRes = await postJsonRetry('/api/save', saveBody, 2, 1500);
    }
    if (saveRes.ok) saved = !!saveRes.data.path;
    if (saved && meta.session === sessionId) dirty = false;

    if (!saved) {
      updateJob(job, { status: 'error', detail: '转写稿没存成（服务未响应）', retryable: false });
      notice('稿子没存上，本地服务好像断了。刷新页面后这一节还在，重新点「结束并保存」即可。', '', 20000);
      return;
    }
    await Promise.all(recognizedDeferred.map(removeDeferredReceipt));
    const transcriptPath = saveRes.data.path;
    rememberDocPath('t:' + meta.title, 'transcript', transcriptPath);
    rememberDocPath('s:' + meta.session, 'transcript', transcriptPath);

    if (segments === source && !running) clearStored();
    if (meta.session === sessionId) flushDraftSync();

    if (!finalSegments.length) {
      markSessionDone(meta.session, meta.title);
      updateJob(job, { status: 'done', pct: 100, detail: '批注已存入转写稿', transcript: transcriptPath });
      notice('批注已保存。', transcriptPath, 18000);
      return;
    }
    if (!notesReady) {
      updateJob(job, {
        status: 'done', detail: '只存了转写稿（未配置 DeepSeek KEY）',
        transcript: transcriptPath, draftTitle: meta.title,
      });
      notice('稿子存好啦，但没配钥匙，整理不了。草稿先留着，配好 KEY 再整理。', transcriptPath, 18000);
      renderDraftBar();
      return;
    }

    // 4) 整理讲稿 + 笔记：下一节正在录音时先等它的识别队列空闲（最多 30 秒），
    //    等不到也照常整理，整理最终一定要跑完
    if (inflight > 0 || livePendingCount() > 0) {
      updateJob(job, { detail: '等实时识别空闲后再整理…', pct: 4 });
      const idle = await waitForTranscribeIdle(30000, (n) => updateJob(job, {
        detail: `等实时识别空闲（还有 ${n} 段）…`, pct: 4,
      }));
      if (!idle) updateJob(job, { detail: '实时识别还在排队，先整理已有内容…', pct: 5 });
    }
    updateJob(job, { detail: added > 0 ? `整理讲稿和笔记（含上次未整理 ${added} 段）…` : '整理讲稿和笔记…', pct: 6 });
    beginProgress('正在整理讲稿和笔记…');
    setEmotion('37');                  // 复述回忆：过一遍刚录的内容
    setTimeout(() => setEmotion('30'), 900);
    let out = null;
    try {
      out = await requestNotes({
        title: meta.title, duration, segments: finalSegments, shots: shotList,
        annotations: mergedInfo.annotations, transcriptSource: transcriptPath,
      }, (d) => {
        const text = progressText(d);
        const pct = progressPct(d);
        if (pct != null) updateProgress(pct, text || job.detail);
        if (text) updateJob(job, { detail: text, pct: pct == null ? job.pct : pct });
      }, job);
    } catch (err) {
      reportClientError('finish-notes', err, '');
    }

    if (out && out.notes_path) {
      finishProgress('整理完成');
      // 这节已经整理完：落盘「完成」标记，并清掉同 session / 同标题的残留草稿
      markSessionDone(meta.session, meta.title);
      rememberDocPath('t:' + meta.title, 'article', out.article_path);
      rememberDocPath('t:' + meta.title, 'notes', out.notes_path);
      rememberDocPath('s:' + meta.session, 'article', out.article_path);
      rememberDocPath('s:' + meta.session, 'notes', out.notes_path);
      updateJob(job, {
        status: 'done', pct: 100,
        detail: added > 0 ? `讲稿和笔记都已生成（含上次未整理 ${added} 段）` : '讲稿和笔记都已生成',
        article: out.article_path, notes: out.notes_path, transcript: transcriptPath,
      });
      setEmotion('33');
      const doneText = pickDoneLine() + (added > 0 ? ` 上次没整理的 ${added} 段也一起整理了。` : '');
      if (markJobNotified(job.id)) notice(doneText, out.notes_path, 25000);
      setTimeout(() => { if (!running) setEmotion('02'); }, 4000);
      elFoot.textContent = added > 0
        ? `已把上次未整理的 ${added} 段一起整理。点气泡，或到「处理」里看。`
        : '上一节处理完了：点气泡，或到「处理」里看。';
      const others = otherDraftTitles(meta.title);
      if (others.length) {
        setTimeout(() => showBanner(`另有《${others[0].title}》的 ${draftCount(others[0])} 段不是这门课，先留着没合并。`,
          { kind: 'warning', sticky: true }), 1200);
      }
      renderDraftBar();
    } else {
      clearGlobalProgress();
      if (meta.session === sessionId) restoredSameSession = false;
      updateJob(job, {
        status: 'error', pct: 100,
        detail: '整理没成，转写稿已保存，未整理草稿还在',
        transcript: transcriptPath, draftTitle: meta.title, retryable: true,
      });
      if (serverDown) {
        notice('本地服务重启中，稿子已经存好了；草稿也留着，服务恢复正常后到「处理」里点重试。', '', 25000);
      } else {
        notice('整理没成，但转写稿存了，未整理草稿也留着。到「处理」里点「重试整理」就能再来一次。', '', 25000);
      }
      setEmotion('34');
      renderDraftBar();
    }
    if (pendingFailed) {
      setTimeout(() => showBanner(`另外有 ${pendingFailed} 段补识别没成功，没进这份稿子。`,
        { kind: 'warning', sticky: true }), 800);
    }
    setTimeout(() => setEmotion('15'), 2400);
  }

  async function saveSession(snapshot) {
    const savingSession = sessionId;
    try { await refreshSpeakers(); } catch (_) {}
    if (savingSession !== sessionId) return false;
    const savingAnnotations = annotations;
    const keepTitle = pageTitle || sessionTitle || defaultTitle();
    const usable = snapshot ? snapshot.segments : segments.filter((s) => (s.text || '').trim())
      .slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    if (!usable.length && !annotations.length) {
      elFoot.textContent = '没有识别到内容，未保存。';
      return false;
    }
    try {
      const res = await fetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: keepTitle,
          duration: snapshot ? fmtClock((snapshot.durationSec || 0) * 1000) : durationText(),
          session: savingSession,
          resume: sessionWasResumed,
          basePath: knownTranscriptPath(savingSession),
          annotations: snapshot ? snapshot.annotations : savingAnnotations,
          segments: usable.map((s) => ({
            time: s.time, text: s.text, tr: s.tr || '',
            spk: (snapshot && Number(s.spk)) || spkLabels[String(s.seq)] || 0,
          })),
          shots: snapshot ? snapshot.shots : shots.map((x) => ({ sec: x.sec, name: x.name })),
        }),
      });
      const data = await res.json();
      if (data.path) {
        rememberDocPath('t:' + keepTitle, 'transcript', data.path);
        rememberDocPath('s:' + savingSession, 'transcript', data.path);
        if (savingSession !== sessionId) return data.path;
        if (savingAnnotations === annotations) dirty = false;
        elSaved.textContent = `已保存：${data.path}`;
        elSaved.classList.remove('hidden');
        elFoot.textContent = usable.length && notesReady ? '转写稿已存好，接着整理讲稿和笔记…' : '转写稿已存到工作区。';
        syncNotesButton();
        return data.path;
      }
      syncNotesButton();
      showBanner(`保存失败：${data.error || '未知原因'}。稿子还在页面里，可以先点「生成笔记」重试。`,
        { kind: 'error', sticky: true });
      return false;
    } catch (err) {
      reportClientError('save', err, `segments=${usable.length}`);
      syncNotesButton();
      showBanner(`保存失败：连不上本地服务（${err.message}）。桌面黑窗口可能被关了，重新启动后点「生成笔记」还能救回来。`,
        { kind: 'error', sticky: true });
      return false;
    }
  }

  // ------------------------------------------------------------ 复制

  async function copyAll() {
    const text = segments.filter((s) => (s.text || '').trim())
      .map((s) => (s.tr ? `[${s.time}] ${s.text}\n    ↳ ${s.tr}` : `[${s.time}] ${s.text}`))
      .join('\n');
    if (!text) { showBanner('还没有内容可复制。', { kind: 'info' }); return; }
    try {
      await navigator.clipboard.writeText(text);
      elFoot.textContent = '已复制到剪贴板。';
    } catch (err) {
      showBanner(`复制失败：${err.message}`, { kind: 'error', sticky: true });
    }
  }

  // ------------------------------------------------------------ 生成笔记


  // 点笔记里的 [03:12]：滚到转写区那一行
  // 时间戳换算成秒：支持 mm:ss 与 h:mm:ss
  function timeToSec(t) {
    const parts = String(t || '').trim().split(':').map(Number);
    if (parts.some((n) => Number.isNaN(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
  }

  function jumpToTime(t) {
    const target = timeToSec(t);
    const rows = Array.from(document.querySelectorAll('#transcript .seg, #transcript .row'));
    let best = null;
    let bestDiff = Infinity;
    rows.forEach((el) => {
      const sec = timeToSec(el.dataset.time || '');
      if (sec === null) return;
      const diff = Math.abs(sec - (target === null ? 0 : target));
      if (diff < bestDiff) { bestDiff = diff; best = el; }
    });
    if (!best || bestDiff > 180) {
      elFoot.textContent = `转写区找不到 ${t} 附近的段落。`;
      return;
    }
    best.scrollIntoView({ behavior: 'smooth', block: 'center' });
    best.classList.add('flash');
    setTimeout(() => best.classList.remove('flash'), 1600);
  }

  const TAG_CLASS = {
    '理论': 'theory', '现状': 'status', '方法': 'method',
    '案例': 'case', '对比': 'compare', '原则': 'principle', '风险': 'risk',
  };

  function escHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function mdToHtml(md, legacyTimeLinks = true) {
    const esc = (s) => String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const inline = (s) => s
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]]{1,40})\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      // [03:12] 这样的时间锚点：点一下跳到对应转写行
      // 课堂截图：Obsidian 的 ![[文件名]] 和标准 ![](路径) 都认
      .replace(/!\[\[([^\]|]+?\.(?:jpe?g|png|webp|gif))(?:\|[^\]]*)?\]\]/gi,
        (m, name) => `<img class="note-img" loading="lazy" alt="课堂截图" src="/api/shot?name=${encodeURIComponent(name)}">`)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
        (m, alt, src) => {
          // alt 来自 markdown，必须转义引号，否则能拼出 onerror 之类的属性
          const safeAlt = String(alt || '课堂截图').replace(/"/g, '&quot;').replace(/</g, '&lt;');
          const safeSrc = String(src).replace(/"/g, '%22').replace(/</g, '%3C');
          return `<img class="note-img" loading="lazy" alt="${safeAlt}" src="${safeSrc}">`;
        })
      .replace(/\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g, (match, time) => legacyTimeLinks ? `<a class="ts-jump" data-t="${time}">${time}</a>` : match)
      // （理论）（现状）（方法）（案例）（对比） -> 彩色胶囊
      .replace(/（(理论|现状|方法|案例|对比|原则|风险)）/g, (m, k) =>
        `<span class="note-tag t-${TAG_CLASS[k] || 'other'}">${k}</span>`);
    const lines = String(md).split(/\r\n|\r|\n/);
    const out = [];
    let list = null;
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const annotation = /^> (~{3,})text lecture-annotation [0-9]+ [A-Za-z0-9_-]+$/.exec(raw);
      if (annotation) {
        closeList();
        const literal = [];
        const fence = '> ' + annotation[1];
        while (i + 1 < lines.length && lines[i + 1].startsWith('> ')) {
          const quoted = lines[++i];
          if (quoted === fence) break;
          literal.push(quoted.slice(2));
        }
        out.push(`<pre style="white-space: pre-wrap"><span>${esc(literal.join('\n'))}</span></pre>`);
        continue;
      }
      const line = esc(raw).trim();
      if (!line) { closeList(); continue; }
      let m;
      if ((m = line.match(/^(#{1,5})\s+(.*)$/))) {
        closeList();
        const lvl = Math.min(4, m[1].length + 1);
        out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`);
      } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
        closeList();
        out.push('<hr/>');
      } else if ((m = line.match(/^[-*+]\s+(.*)$/))) {
        if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if ((m = line.match(/^\d+[.)、]\s*(.*)$/))) {
        if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
        out.push(`<li>${inline(m[1])}</li>`);
      } else {
        closeList();
        out.push(`<p>${inline(line)}</p>`);
      }
    }
    closeList();
    return out.join('\n');
  }

  const notesNav = $('notesNav'), notesRaw = $('notesRaw');

  // 从笔记里抽出「章节速览」，做成左侧导航
  function renderNotesNav() {
    if (!notesNav) return;
    const m = /##\s*章节速览\s*\n([\s\S]*?)(?=\n##\s|$)/.exec(lastNotes || '');
    const rows = [];
    if (m) {
      m[1].split(/\r?\n/).forEach((line) => {
        const hit = /^[-*]\s*\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*(.+)$/.exec(line.trim());
        if (hit) rows.push({ t: hit[1], title: hit[2] });
      });
    }
    if (!rows.length) {
      notesNav.innerHTML = '<h4>章节</h4><p class="nav-empty">这份笔记没有章节速览</p>';
      return;
    }
    notesNav.innerHTML = '<h4>章节速览</h4>'
      + rows.map((r) => `<a data-t="${escHtml(r.t)}"><b>${escHtml(r.t)}</b>${escHtml(r.title)}</a>`).join('');
  }

  // 右栏：完整原文（纯文本，跟着走）
  function renderNotesRaw() {
    if (!notesRaw) return;
    const txt = (lastArticle || '').trim();
    notesRaw.innerHTML = txt
      ? '<h4>完整原文</h4><div>' + txt.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</div>'
      : '<h4>完整原文</h4><p class="raw-empty">还没有整理出原文</p>';
  }


  // 导出：html / docx
  async function exportDoc(fmt, explicit) {
    const src = explicit || (currentTab === 'article' ? lastArticlePath : lastNotesPath)
      || lastNotesPath || lastArticlePath || historyDocPath;
    if (!src) {
      elFoot.textContent = '还没有可导出的文件。';
      return;
    }
    elFoot.textContent = `正在导出 ${fmt.toUpperCase()}…`;
    try {
      const res = await fetch(`/api/export?fmt=${fmt}&path=${encodeURIComponent(src)}`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(d.error || '导出失败');
      }
      const blob = await res.blob();
      const name = (src.split(/[\\/]/).pop() || '课堂记录').replace(/\.md$/i, '') + '.' + fmt;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      elFoot.textContent = `已导出 ${name}`;
    } catch (err) {
      elFoot.textContent = '导出失败：' + err.message;
    }
  }

  function showTab(name) {
    currentTab = name;
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    const md = name === 'article' ? lastArticle : lastNotes;
    notesBody.innerHTML = md ? mdToHtml(md) : '<p class="empty">（这一部分没有内容）</p>';
    notesBody.scrollTop = 0;
    renderNotesNav();
    renderNotesRaw();
  }

  async function generateNotes(opts = {}) {
    const notesTitle = pageTitle || sessionTitle || (latestDraft() && latestDraft().title) || defaultTitle();
    const notesSession = sessionId;
    const annotationSnapshot = annotations;
    const mergedInfo = mergeForNotes(segments, notesTitle);
    const usable = mergedInfo.segments;
    if (!usable.length && !mergedInfo.annotations.length) {
      showBanner('还没有转写内容。', { kind: 'info' });
      return;
    }
    if (!usable.length) {
      if (await saveSession() && notesSession === sessionId && annotationSnapshot === annotations) {
        markSessionDone(notesSession, notesTitle);
        showBanner('批注已存入转写稿。', { kind: 'success' });
      }
      return;
    }

    // 手动生成使用同一份时间轴保存与整理，避免稿件上的时间码落到别处。
    let transcriptPath = knownTranscriptPath(notesSession);
    if (dirty || !transcriptPath || mergedInfo.added || usable.some((seg, i) => seg.time !== segments[i]?.time)) {
      transcriptPath = await saveSession(mergedInfo);
      if (!transcriptPath && mergedInfo.annotations.length) return;
    }

    hideBanner();
    lastNotes = '';
    lastArticle = '';
    elSegInfo.textContent = '正在整理讲稿和笔记…';
    tabs.forEach((t) => { t.disabled = false; });
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === 'notes'));
    setEmotion('37');                 // 复述回忆
    setTimeout(() => setEmotion('30'), 900);
    const job = startJob(`手动整理 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`);
    updateJob(job, { detail: '整理讲稿和笔记…' });
    const silent = !!opts.auto;   // 自动整理一律不弹窗：结果去「历史」看
    notesBody.innerHTML = '<p class="empty">正在整理：先顺成一篇完整讲稿，再提取成笔记……长课可能要一两分钟。</p>';
    notesPath.textContent = '';
    setNotesFolder('');
    if (!silent) { notesModal.classList.remove('hidden'); flashEmotion('39', '02', 2400); }   // 输出回复

    btnNotes.disabled = true;
    const label = btnNotes.textContent;
    btnNotes.textContent = '整理中…';
    try {
      const data = await requestNotes({
        title: notesTitle,
        transcriptSource: transcriptPath || undefined,
        duration: fmtClock((mergedInfo.durationSec || 0) * 1000),
        annotations: mergedInfo.annotations,
        segments: usable.map((seg) => ({
          time: seg.time, text: seg.text, tr: seg.tr || '',
          spk: Number(seg.spk) || spkLabels[String(seg.seq)] || 0,
        })),
        shots: mergedInfo.shots || shots.map((x) => ({ sec: x.sec, name: x.name })),
      }, null, job);
      const res = { ok: true, status: 200 };
      if (!res.ok || data.error) {
        notesBody.innerHTML = '';
        notesModal.classList.add('hidden');
        setEmotion('34');
        updateJob(job, { status: 'error', detail: String(data.error || res.status).slice(0, 60) });
        setTimeout(() => setEmotion('15'), 2400);
        showBanner(`生成失败：${data.error || res.status}`, { kind: 'error', sticky: true });
        return;
      }
      lastNotes = data.notes || '';
    renderNotesNav();
    renderNotesRaw();
      lastArticle = data.article || '';
      lastNotesPath = data.notes_path || '';
      lastArticlePath = data.article_path || '';
      rememberDocPath('t:' + notesTitle, 'article', lastArticlePath);
      rememberDocPath('t:' + notesTitle, 'notes', lastNotesPath);
      rememberDocPath('s:' + notesSession, 'article', lastArticlePath);
      rememberDocPath('s:' + notesSession, 'notes', lastNotesPath);
      if (notesSession !== sessionId || annotationSnapshot === annotations) {
        markSessionDone(notesSession, notesTitle);
        if (notesSession === sessionId) dirty = false;
      }
      renderDraftBar();
      updateJob(job, {
        status: 'done',
        detail: mergedInfo.added > 0
          ? `讲稿和笔记已生成（含上次未整理 ${mergedInfo.added} 段）`
          : '讲稿和笔记已生成',
        article: data.article_path, notes: data.notes_path, transcript: transcriptPath,
      });
      const artTab = tabs.find((t) => t.dataset.tab === 'article');
      if (artTab) artTab.disabled = !lastArticle;
      showTab(lastNotes ? 'notes' : 'article');

      const lines = [];
      if (data.notes_path) lines.push(`笔记：${data.notes_path}`);
      if (data.article_path) lines.push(`原文：${data.article_path}`);
      notesPath.textContent = (data.where === 'obsidian' ? '' : '（Obsidian 路径不可写，已存本地）\n')
        + lines.join('\n');
      setNotesFolder(data.notes_path);
      setEmotion('33');
      setTimeout(() => { if (!running) setEmotion('02'); }, 4000);
      if (opts.auto) return data;              // 后台整理：不打断当前界面
      elFoot.textContent = mergedInfo.added > 0
        ? `已把上次未整理的 ${mergedInfo.added} 段一起整理，文件已落盘。`
        : (data.where === 'obsidian'
          ? '两份文件已进 Obsidian 收件箱，30 分钟内自动归档。'
          : '已存到本地 sessions/，检查设置里的收件箱路径。');
      elSegInfo.textContent = `共 ${segments.length} 段`;
    } catch (err) {
      updateJob(job, { status: 'error', detail: err.message.slice(0, 60) });
      notesModal.classList.add('hidden');
      showBanner(`生成失败：${err.message}`, { kind: 'error', sticky: true });
      return null;
    } finally {
      btnNotes.textContent = label;
      syncNotesButton();
    }
  }

  async function copyNotes() {
    const md = currentTab === 'article' ? lastArticle : lastNotes;
    if (!md) return;
    try {
      await navigator.clipboard.writeText(md);
      elFoot.textContent = currentTab === 'article' ? '原文已复制。' : '笔记已复制。';
    } catch (err) {
      showBanner(`复制失败：${err.message}`, { kind: 'error', sticky: true });
    }
  }

  // ------------------------------------------------------------ 配置

  // 首次配置向导：这次会话里填过或关过之后，就不再自动弹
  let setupHandled = false;

  // 落盘位置 / 缺 KEY 提示：都从最近一次配置里取
  let lastCfg = {};                        // 最近一次 public_config（页面注入也走 applyConfig）
  const SETUP_SESSION_KEY = 'lecture-transcribe:setupDismissed';
  let setupDismissed = false;              // 同一浏览器会话里关过向导，刷新后不再自动弹
  try { setupDismissed = sessionStorage.getItem(SETUP_SESSION_KEY) === '1'; } catch (_) {}

  function missingKeys(cfg) {
    const out = [];
    // 本地 / 有道实时同传都不需要云端 KEY：只有走云端接口时才提示「还差语音识别的 KEY」
    if (!cfg.has_key && cfg.asr_mode === 'cloud') out.push('语音识别');
    if (!cfg.has_notes_key) out.push('笔记整理');
    return out;
  }

  // 顶部一行「还差 … 的 KEY」：只缺一个（或向导已关）时出现，点一下去设置
  function refreshKeyTip() {
    const tip = $('keyTip');
    if (!tip) return;
    const cfg = lastCfg || {};
    const missing = missingKeys(cfg);
    const setupEl = $('setupModal');
    const setupOpen = !!setupEl && !setupEl.classList.contains('hidden');
    if (!missing.length || setupOpen) {
      tip.classList.add('hidden');
      tip.onclick = null;
      return;
    }
    tip.innerHTML = `<span class="kt-text">还差${missing.join('、')}的 KEY，点这里补上</span>`
      + '<span class="kt-go">去设置 →</span>';
    tip.classList.remove('hidden');
    tip.onclick = () => {
      hideBanner();
      // 本地模式下识别那格是收起来的：焦点永远落在「真的缺 KEY」的那个输入框
      const needAsrKey = !cfg.has_key && cfg.asr_mode === 'cloud';
      const target = needAsrKey ? 'cfgKey' : 'cfgNotesKey';
      $('modal').classList.remove('hidden');
      setTimeout(() => {
        const el = $(target);
        if (!el) return;
        el.focus({ preventScroll: true });
        if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      }, 70);
    };
  }

  // 落盘位置三行：笔记/讲稿、转写稿、KEY 分别在哪
  function fillSaveMap(prefix, cfg) {
    const put = (id, text) => { const el = $(id); if (el) el.textContent = text || '—'; };
    put(prefix + 'NotesDir', cfg.notes_dir);
    put(prefix + 'SessionsDir', cfg.sessions_dir);
    put(prefix + 'ConfigPath', cfg.config_path);
    const tag = $(prefix + 'NotesTag');
    if (tag) {
      const obsidian = cfg.notes_dir_source === 'obsidian';
      tag.textContent = obsidian ? 'Obsidian 收件箱' : '本地 sessions';
      tag.className = 'save-tag' + (obsidian ? '' : ' fallback');
    }
    setSaveWarn(prefix + 'DataWarn', cfg);
  }

  function setSaveWarn(id, cfg) {
    const el = $(id);
    if (!el) return;
    const lines = [];
    let level = '';
    if (cfg.data_writable === false) {
      level = 'err';
      lines.push(`当前目录写不进去，KEY 存不下来：${cfg.data_fallback_reason || cfg.data_dir || ''}`);
    } else if (cfg.data_fallback) {
      lines.push(`程序目录不可写，数据已自动存到 ${cfg.data_dir || ''}`);
    }
    if (cfg.obsidian_inbox && cfg.obsidian_ok === false) {
      if (!level) level = 'warn';
      lines.push(`这个收件箱路径不存在，笔记现在会存到 ${cfg.notes_fallback_dir || cfg.sessions_dir || ''}`);
    }
    if (!lines.length) {
      el.className = 'cfg-warn hidden';
      el.textContent = '';
      return;
    }
    el.className = 'cfg-warn' + (level ? ' ' + level : '');
    el.textContent = lines.join('\n');
  }

  // ------------------------------------------------------------ 识别方式
  // local  = 进程内本地模型 + 15 秒切片（正式稿，默认）
  // stream = 本地流式（选项②）：录音时实时字幕走 /api/asr-stream?mode=local，
  //          只出原文；正式稿仍由本地 15 秒切片生成
  // youdao = 有道云实时同传：只出录音时的实时字幕草稿，正式稿仍然走本地 15 秒管线
  // 保存后服务端每次请求现读配置，立即生效，不用重启。
  let asrMode = 'local';          // 设置里选中/保存的识别方式
  let activeMode = 'local';       // 当前录音实际使用的识别方式（录音中可即时切）
  let modeSwitchSeq = 0;          // 异步模型检查的代次：旧检查不许覆盖新保存
  let liveFixOn = false;         // 实时纠错：本地 15 秒正式段 + 本地流式实时字幕
  let streamModel = null;        // /api/asr-model/status 的最近一次结果
  let streamPollTimer = 0;

  function setAsrMode(mode, localState) {
    asrMode = (mode === 'cloud' || mode === 'youdao' || mode === 'stream') ? mode : 'local';
    const box = $('cfgAsrMode');
    if (box) {
      box.querySelectorAll('button[data-mode]').forEach((b) => {
        const on = b.dataset.mode === asrMode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    // 云端要接口地址 / KEY，有道要 appKey / appSecret，本地流式要模型：各占一块
    const cloud = asrMode === 'cloud';
    const yd = asrMode === 'youdao';
    const stream = asrMode === 'stream';
    ['cfgCloudFields', 'cfgCloudPrompt'].forEach((id) => {
      const el = $(id);
      if (el) el.classList.toggle('hidden', !cloud);
    });
    const ydBox = $('cfgYdFields');
    if (ydBox) ydBox.classList.toggle('hidden', !yd);
    const streamBox = $('cfgStreamFields');
    if (streamBox) streamBox.classList.toggle('hidden', !stream);
    // 实时纠错常驻在识别方式下：可用性跟当前真正跑的链路走（录音中 activeMode，空闲时当前选择）
    renderLiveFixConfigRow();
    // 实时字幕显示只看正在跑的链路；这里不能按设置里尚未保存的选择来显隐
    ydPanelMode(ydLiveMode());
    // 本地流式不翻译：「原文+译文」开关藏起来，字幕只留原文
    ydBiApply(ydBiMode);
    const note = $('cfgAsrNote');
    if (note) note.textContent = cloud ? '需要接口地址和 KEY'
      : (yd ? '实时字幕 · 正式稿仍在本机'
        : (stream ? '实时字幕 · 离线 · 正式稿仍在本机' : '本机离线 · 不上传'));
    renderAsrState(localState);
    renderLiveFixBadge();
  }

  // 设置里的实时纠错开关可用性：录音中跟 activeMode，空闲时跟当前选择
  function liveFixUiMode() {
    return running ? activeMode : asrMode;
  }

  function renderLiveFixConfigRow() {
    const mode = liveFixUiMode();
    const fixOk = mode === 'local' || mode === 'stream';
    const fixBox = $('optLiveFix');
    if (fixBox) fixBox.disabled = !fixOk;
    const fixLabel = $('cfgLiveFixLabel');
    if (fixLabel) fixLabel.classList.toggle('is-disabled', !fixOk);
    const fixTip = $('cfgLiveFixTip');
    if (fixTip) {
      fixTip.textContent = mode === 'youdao' ? '有道云模式不适用' : '当前识别方式不适用';
      fixTip.classList.toggle('hidden', fixOk);
    }
  }

  // 最近一次保存到服务端的识别方式：设置里未保存的点击预览不算
  function savedModeNow() {
    const raw = lastCfg && typeof lastCfg.asr_mode === 'string' ? lastCfg.asr_mode : '';
    if (raw === 'local' || raw === 'stream' || raw === 'youdao' || raw === 'cloud') return raw;
    return asrMode;
  }

  // 录音中保存识别方式：立即切当前链路（只动 WS/字幕，15 秒上传和录音不动）。
  // 返回需要给用户的提示 { text, kind, autoHide }；null 表示无需提示。
  async function applyRecordingModeChange() {
    const token = ++modeSwitchSeq;        // 任何一次保存都作废更早的异步检查
    if (!running) return null;            // 不在录音：只是保存设置，下次录音生效
    const target = asrMode;
    if (!target || target === activeMode) return null;
    const current = activeMode;
    if (target === 'youdao') {
      return { text: '录音中不支持切到有道云，请先结束录音', kind: 'warning', autoHide: 6000 };
    }
    if (current === 'youdao') {
      return { text: '录音中不支持切出有道云，请先结束录音', kind: 'warning', autoHide: 6000 };
    }
    if (current === 'local' && target === 'stream') {
      const st = await refreshStreamModel();      // 立即检查 /api/asr-model/status
      if (token !== modeSwitchSeq || !running || activeMode !== 'local' || asrMode !== 'stream') return null;
      if (!st || !st.installed) {
        return {
          text: '流式模型还没下载（约 340MB）：先在设置里下载；这次继续用本地 15 秒',
          kind: 'warning', autoHide: 7000,
        };
      }
      activeMode = 'stream';
      ydBiApply(ydBiMode);
      if (!paused) ydStart();
      else ydSyncVisibility();
      renderLiveFixBadge();
      renderLiveFixConfigRow();
      return null;
    }
    if (current === 'stream' && target === 'local') {
      activeMode = 'local';
      ydCloseForModeSwitch();
      ydBiApply(ydBiMode);
      renderLiveFixBadge();
      renderLiveFixConfigRow();
      return null;
    }
    // 老云端配置等未列出的组合：录音中不切
    return { text: '录音中不支持切换识别方式，请先结束录音', kind: 'warning', autoHide: 6000 };
  }

  // 状态一行：本地看模型，云端说有网就行，有道看 key 填没填
  function renderAsrState(st) {
    const el = $('cfgAsrState');
    if (!el) return;
    st = st || {};
    el.className = 'cfg-asrstate';
    if (asrMode === 'cloud') {
      el.textContent = '云端识别：每段音频会发到上面的接口地址，需要能上网。';
      return;
    }
    if (asrMode === 'youdao') {
      const keyIn = $('cfgYdKey') ? $('cfgYdKey').value.trim() : '';
      const secIn = $('cfgYdSecret') ? $('cfgYdSecret').value.trim() : '';
      const has = !!(lastCfg && lastCfg.has_yd) || !!(keyIn && secIn);
      // idle 只是「还没加载」，真正坏了才是 missing / error
      const localOk = st.state !== 'missing' && st.state !== 'error';
      const parts = [has ? '有道已配置' : '还没填 appKey / appSecret'];
      parts.push(localOk ? '正式稿在本机识别' : '正式稿要本地模型（当前不可用）');
      el.className = 'cfg-asrstate' + (has && localOk ? ' ok' : (has ? '' : ' err'));
      el.textContent = parts.join(' · ');
      return;
    }
    if (asrMode === 'stream') {
      // 流式模型只影响实时字幕；正式稿看 SenseVoice，两者分开说清楚
      const localOk = st.state !== 'missing' && st.state !== 'error';
      el.className = 'cfg-asrstate' + (localOk ? ' ok' : ' err');
      el.textContent = localOk
        ? '实时字幕用本地流式模型（离线）· 正式稿仍走本机 15 秒切片'
        : '正式稿要本地 SenseVoice 模型，当前不可用；实时字幕另需流式模型';
      return;
    }
    const state = st.state || '';
    let cls = '';
    let text = '';
    if (state === 'ready') {
      cls = 'ok';
      text = (st.msg || '本地模型就绪') + ' · 识别全程不出这台电脑';
    } else if (state === 'loading') {
      cls = 'busy';
      text = '本地模型加载中…（首次识别约 1~4 秒）';
    } else if (state === 'missing') {
      cls = 'err';
      text = (st.msg || '本地模型缺失') + '。可以切到上面的云端接口先用。';
    } else if (state === 'error') {
      cls = 'err';
      text = st.msg || '本地模型加载失败';
    } else {
      text = '本地模型未加载 · 首次识别时自动加载（约 1~4 秒），之后常驻';
    }
    el.className = 'cfg-asrstate' + (cls ? ' ' + cls : '');
    el.textContent = text;
  }

  // ------------------------------------------------ 本地·流式模型（下载/进度）
  // 模型不进安装包（约 340MB）：未安装时给「下载模型」按钮，下载中轮询 status
  // 显示进度条 + 百分比，失败可重试（服务端支持断点续传）。
  function fmtMb(n) { return (Number(n || 0) / 1048576).toFixed(1); }

  function renderStreamModel(st) {
    if (st) streamModel = st;
    const state = $('cfgStreamState');
    const btn = $('btnModelDownload');
    const prog = $('cfgModelProg');
    const fill = $('cfgModelProgFill');
    const pct = $('cfgModelProgText');
    if (!state) return;
    const cur = streamModel || {};
    const installed = !!cur.installed;
    const downloading = !!cur.downloading;
    const err = String(cur.error || '');
    const total = Number(cur.total) || 0;
    const done = Number(cur.downloaded) || 0;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 1000) / 10) : 0;

    state.className = 'cfg-ydnote' + (installed ? ' ok' : (err ? ' err' : (downloading ? ' busy' : '')));
    if (installed) {
      state.textContent = '模型就绪 · 实时字幕全程不出这台电脑';
    } else if (downloading) {
      state.textContent = `正在下载模型：${fmtMb(done)} / ${fmtMb(total)} MB（${percent.toFixed(1)}%）`;
    } else if (err) {
      state.textContent = '下载失败：' + err;
    } else {
      state.textContent = '还没有流式模型（约 340MB）：下载后才能用「本地·流式」的实时字幕。';
    }

    if (btn) {
      btn.classList.toggle('hidden', installed);
      btn.disabled = downloading;
      btn.textContent = downloading ? '下载中…'
        : (err ? '重试下载（约 340MB）' : '下载模型（约 340MB）');
    }
    if (prog) {
      const show = downloading || (!!err && done > 0);
      prog.classList.toggle('hidden', !show);
      prog.setAttribute('aria-valuenow', String(percent));
      if (fill) fill.style.width = percent + '%';
      if (pct) pct.textContent = percent.toFixed(1) + '%';
    }
    // 刷新页面时下载可能还在后台跑：看到 downloading 就继续轮询，进度不会停住
    if (downloading) startStreamPoll();
  }

  function stopStreamPoll() {
    clearInterval(streamPollTimer);
    streamPollTimer = 0;
  }

  function startStreamPoll() {
    if (streamPollTimer) return;
    streamPollTimer = setInterval(refreshStreamModel, 800);
  }

  async function refreshStreamModel() {
    try {
      const res = await fetch('/api/asr-model/status');
      const st = await res.json();
      renderStreamModel(st);
      if (!st.downloading) stopStreamPoll();
      return st;
    } catch (_) {
      stopStreamPoll();
      return null;
    }
  }

  async function downloadStreamModel() {
    const btn = $('btnModelDownload');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/asr-model/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const st = await res.json().catch(() => ({}));
      if (!res.ok || st.error) throw new Error(st.error || ('HTTP ' + res.status));
      renderStreamModel(st);
      if (st.downloading) startStreamPoll();
      if (st.installed) showBanner('本地流式模型已就绪。', { kind: 'success', autoHide: 4200 });
    } catch (err) {
      renderStreamModel(Object.assign({}, streamModel || {}, {
        downloading: false,
        error: String((err && err.message) || err),
      }));
      showBanner('模型下载失败：' + String((err && err.message) || err),
        { kind: 'error', sticky: true });
    }
  }

  (function initStreamModel() {
    const btn = $('btnModelDownload');
    if (btn) btn.addEventListener('click', downloadStreamModel);
  })();

  (function initAsrMode() {
    const box = $('cfgAsrMode');
    if (!box) return;
    box.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-mode]') : null;
      if (!btn || btn.disabled) return;
      setAsrMode(btn.dataset.mode, (lastCfg && lastCfg.asr_local) || {});
      if (btn.dataset.mode === 'stream') {
        // 首次选②：模型没装就明确提示去哪下载（设置里那块也会亮出按钮）
        refreshStreamModel().then((st) => {
          if (st && !st.installed && !st.downloading) {
            showBanner('「本地·流式」需要先下载模型（约 340MB）：点上面的「下载模型」开始，支持断点续传。',
              { kind: 'info', autoHide: 6000 });
          }
        });
      }
    });
  })();

  // ------------------------------------------------------------ 有道云实时同传
  // 录音时把 16k/16bit/单声道 PCM 按 100ms（3200 字节）一帧推到 /api/asr-stream，
  // 服务端转发给有道、解析成 {type,text,translation,segId} 回推。这条链路只出草稿；
  // 15 秒切片 → 本地识别的正式稿逻辑完全不受影响（断了也照样能存稿）。
  const YD_FRAME_SAMPLES = 1600;      // 100ms @ 16kHz
  let ydWs = null;
  let ydOpen = false;
  let ydPhase = 0;                    // 重采样跨块的相位，别每块都从 0 重新取
  let ydPcm = null;
  let ydFill = 0;
  let ydCurSeg = null;                // 当前字幕对应的 segId（新句直接替换，不累积历史）
  let ydSubTimer = 0;
  let ydSuppressed = false;           // 被设置/面板/处理页临时压住，关闭后恢复当前句
  let ydSilentClose = false;          // 静音超时关连接：别再补一条红色「已断开」
  const YD_HOLD_MS = 1800;            // final 后停留 1.8 秒再淡出
  let ydClosedByStop = false;
  let ydBiMode = true;                // true = 原文+译文；false = 仅原文（只切显示，不重连）

  function ydLiveMode() { return activeMode === 'youdao' || activeMode === 'stream'; }
  function ydLocalStream() { return activeMode === 'stream'; }

  // 实时字幕的显示方式：只切 DOM class，不重连、不清字幕。
  // 选择持久化到 config.yd_translate（仅原文=false / 原文+译文=true），刷新后由 applyConfig 恢复。
  // 本地·流式没有翻译：强制仅原文，并把「原文+译文」开关藏起来。
  function ydBiApply(on) {
    ydBiMode = on !== false;
    const localOnly = ydLocalStream();
    const box = $('ydLive');
    if (box) box.classList.toggle('is-src-only', localOnly || !ydBiMode);
    const seg = $('ydBiSeg');
    if (seg) seg.classList.toggle('hidden', localOnly);
    if (seg) {
      seg.querySelectorAll('button[data-bi]').forEach((b) => {
        const active = (b.dataset.bi === 'on') === ydBiMode;
        b.classList.toggle('on', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
    // 设置里那个老的「显示译文」开关跟着走，免得之后保存设置时被旧值拨回去
    const chk = $('optYdTranslate');
    if (chk) chk.checked = ydBiMode;
  }

  function ydBiPersist(on) {
    if (lastCfg) lastCfg.yd_translate = on;
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yd_translate: on }),
    }).then(async (res) => {
      const cfg = await res.json().catch(() => ({}));
      if (!res.ok || cfg.error) throw new Error(cfg.error || ('HTTP ' + res.status));
    }).catch((err) => {
      showBanner('实时字幕的显示方式没存下来：' + err.message, { kind: 'error', autoHide: 4000 });
    });
  }

  (function initYdBi() {
    const seg = $('ydBiSeg');
    if (!seg) return;
    seg.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-bi]') : null;
      if (!btn) return;
      const on = btn.dataset.bi === 'on';
      if (on === ydBiMode) return;
      ydBiApply(on);
      ydBiPersist(on);
    });
  })();

  function ydUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // 本地·流式：PCM 进本机流式模型（不联网、不翻译）；有道：mode=youdao
    const mode = ydLocalStream() ? 'local' : 'youdao';
    return proto + '//' + location.host + '/api/asr-stream?mode=' + mode;
  }

  function ydState(text, cls) {
    const el = $('ydLiveState');
    if (el) el.textContent = text;
    const box = $('ydLive');
    if (box) {
      box.classList.toggle('is-live', cls === 'live');
      box.classList.toggle('is-err', cls === 'err');
    }
  }

  // 识别方式切到本地 15 秒切片时整条实时字幕都不出现；切回流式立即恢复（不重连）
  // 显示条件集中在这里：记录页 + 正在录音 + 未暂停 + 流式模式 + 没有遮挡弹窗/面板。
  function ydOverlayOpen() {
    const ids = ['modal', 'setupModal', 'courseModal', 'resumeModal',
      'historyModal', 'notesModal', 'cameraPanel', 'screenPanel', 'phonePanel'];
    return ids.some((id) => {
      const el = $(id);
      return !!el && !el.classList.contains('hidden');
    });
  }

  function shouldShowLiveSub() {
    if (!ydLiveMode()) return false;          // 本地·15 秒切片：不显示
    if (!running || paused) return false;     // 未录音 / 暂停 / 收尾中
    if (currentView !== 'log') return false;  // 处理页（整理/翻译/笔记/历史）
    if (ydOverlayOpen()) return false;        // 设置 / 拍板书 / 截图 / 手机图片等遮挡
    return true;
  }

  function ydSyncVisibility() {
    const box = $('ydLive');
    if (!box) return;
    const on = shouldShowLiveSub();
    box.classList.toggle('hidden', !on);
    if (!on) {
      if (box.classList.contains('is-show')) ydSuppressed = true;
      clearTimeout(ydSubTimer);
      ydSubTimer = 0;
      box.classList.remove('is-show');
      return;
    }
    if (!ydSuppressed) return;
    ydSuppressed = false;
    const text = ($('ydSubSrc').textContent || '').trim();
    if (!text) return;
    box.classList.add('is-show');
    // 恢复的可能是暂停前/切页前那句：给它一个固定停留时间，避免旧句常驻
    ydSubTimer = setTimeout(() => {
      const b = $('ydLive');
      if (b) b.classList.remove('is-show');
    }, YD_HOLD_MS);
  }

  function ydPanelMode(on) {
    const box = $('ydLive');
    if (!box) return;
    if (!on) {
      box.classList.add('hidden');
      ydPanelReset();
      ydState('', '');
      return;
    }
    ydSyncVisibility();
  }

  function ydPanelReset() {
    clearTimeout(ydSubTimer);
    ydSubTimer = 0;
    ydCurSeg = null;
    ydSuppressed = false;
    const src = $('ydSubSrc');
    const tr = $('ydSubTr');
    const box = $('ydLive');
    if (src) src.textContent = '';
    if (tr) { tr.textContent = ''; tr.classList.add('hidden'); }
    if (box) box.classList.remove('is-show', 'is-final', 'is-partial', 'is-err', 'is-idle', 'is-dup');
  }

  // 窄条显示：holdMs=0 表示这一句还没定稿，先常驻；final 后按 1.8s 淡出
  function ydSubShow(holdMs) {
    if (!shouldShowLiveSub()) { ydSyncVisibility(); return; }
    const box = $('ydLive');
    if (!box) return;
    box.classList.remove('hidden');
    box.classList.add('is-show');
    clearTimeout(ydSubTimer);
    ydSubTimer = 0;
    if (holdMs) {
      ydSubTimer = setTimeout(() => {
        const b = $('ydLive');
        if (b) b.classList.remove('is-show');
      }, holdMs);
    }
  }

  function ydSubHideSoon(ms) {
    clearTimeout(ydSubTimer);
    ydSubTimer = setTimeout(() => {
      const b = $('ydLive');
      if (b) b.classList.remove('is-show');
    }, ms);
  }

  // 中文课上同传也是「中→中」：译文就是原文，两行完全一样，白占一行。
  // 归一化（去首尾空白、合并连续空白、去掉常见句末标点）后相同，就只留原文一行。
  const YD_TAIL_PUNCT = /[\s.,!?;:，。！？；：、…·"'“”‘’（）()\[\]【】《》<>～~—–-]+$/;
  function ydNormText(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().replace(YD_TAIL_PUNCT, '').trim();
  }
  function ydSameText(src, tr) {
    const a = ydNormText(src);
    const b = ydNormText(tr);
    return a === b;             // 只差首尾空白/连续空白/句末标点时也算同一句
  }

  // ------------------------------------------------------------ 实时纠错（本地 15 秒 / 本地流式）
  // 本地流式：final 句入队，只替换实时字幕显示；15 秒正式段仍走 ASR 原文。
  // 本地 15 秒：每段识别结果入同一串行队列，成功后同时改转写行和 segments 里的 text
  // （保存/转写稿跟着用纠错后的文字）。失败/超时保留原文，不重试、不弹窗、不挡后续段。
  // 两类队列各用各的代次，停止/暂停只作废实时字幕，不把 15 秒已定稿的纠错扔掉。
  const LIVE_FIX_TIMEOUT_MS = 4500;
  const liveFixQueue = [];
  const liveFixSeen = new Set();
  let liveFixBusy = false;
  let liveFixCurrent = null;
  let liveFixEpoch = 0;          // 本地·流式实时字幕代次
  let liveFixLocalEpoch = 0;     // 本地 15 秒正式段代次
  let liveFixFailUntil = 0;      // 失败提示展示截止时间（ms 时间戳）
  let liveFixFailTimer = 0;
  let liveFixBatchFail = false;  // 本轮队列里是否有句子纠错失败

  function liveFixModeOk() {
    return activeMode === 'local' || activeMode === 'stream';
  }

  function liveFixEnabled() {
    return liveFixModeOk() && liveFixOn;
  }

  function liveFixReset(kind) {
    const local = kind === 'local';
    if (local) liveFixLocalEpoch += 1;
    else liveFixEpoch += 1;
    for (let i = liveFixQueue.length - 1; i >= 0; i -= 1) {
      const item = liveFixQueue[i];
      if ((item.kind === 'local') === local) liveFixQueue.splice(i, 1);
    }
    const prefix = local ? 'local|' : 'stream|';
    for (const key of Array.from(liveFixSeen)) {
      if (key.startsWith(prefix)) liveFixSeen.delete(key);
    }
    renderLiveFixBadge();
  }

  function liveFixAlive(item) {
    if (!liveFixOn) return false;
    if (item.kind === 'local') return item.epoch === liveFixLocalEpoch;
    return activeMode === 'stream' && item.epoch === liveFixEpoch;
  }

  function liveFixEnqueue(seg, text, target) {
    if (!liveFixEnabled()) return;
    const raw = String(text || '').trim();
    if (!raw) return;
    const local = !!(target && target.rec);
    const kind = local ? 'local' : 'stream';
    const epoch = local ? liveFixLocalEpoch : liveFixEpoch;
    const id = local ? `t${target.rec.at || target.rec.seq || 0}` : `s${Number(seg) || 0}`;
    const key = `${kind}|${id}|${raw}`;
    if (liveFixSeen.has(key)) return;
    liveFixSeen.add(key);
    liveFixQueue.push({ kind, seg: Number(seg) || 0, raw, epoch, target: target || null });
    pumpLiveFix();
  }

  function liveFixPendingCount(kind = 'local') {
    let n = 0;
    for (const item of liveFixQueue) if (item.kind === kind) n += 1;
    if (liveFixBusy && liveFixCurrent && liveFixCurrent.kind === kind) n += 1;
    return n;
  }

  async function waitForLiveFixIdle(maxMs = 9000, onTick) {
    const t0 = Date.now();
    while (liveFixPendingCount('local') > 0) {
      if (Date.now() - t0 >= maxMs) return false;
      if (onTick) onTick(liveFixPendingCount('local'));
      await sleep(150);
    }
    return true;
  }

  // 录音中的纠错状态徽标（转写工具条里）：空闲 / 纠错中… / 失败短暂提示；关闭或非本地模式隐藏
  function liveFixClearFail() {
    liveFixFailUntil = 0;
    if (liveFixFailTimer) {
      clearTimeout(liveFixFailTimer);
      liveFixFailTimer = 0;
    }
  }

  function liveFixFailureBriefly() {
    liveFixFailUntil = Date.now() + 2000;
    if (liveFixFailTimer) clearTimeout(liveFixFailTimer);
    liveFixFailTimer = setTimeout(() => {
      liveFixFailTimer = 0;
      liveFixFailUntil = 0;
      renderLiveFixBadge();
    }, 2000);
    renderLiveFixBadge();
  }

  function liveFixBadgeInfo() {
    if (!running || !liveFixModeOk() || !liveFixOn) return { show: false, text: '', cls: '' };
    if (liveFixBusy || liveFixQueue.length) return { show: true, text: '纠错中…', cls: 'is-busy' };
    if (liveFixFailUntil > Date.now()) return { show: true, text: '纠错失败，已用原文', cls: 'is-fail' };
    return { show: true, text: 'DeepSeek 纠错：开', cls: '' };
  }

  function renderLiveFixBadge() {
    const el = $('liveFixBadge');
    const txt = $('liveFixBadgeText');
    if (!el || !txt) return;
    const info = liveFixBadgeInfo();
    el.classList.toggle('hidden', !info.show);
    el.classList.toggle('is-busy', info.cls === 'is-busy');
    el.classList.toggle('is-fail', info.cls === 'is-fail');
    txt.textContent = info.show ? info.text : '';
  }

  function liveFixDisplay(seg, raw, fixed) {
    if (!liveFixEnabled() || activeMode !== 'stream' || !fixed) return;
    if ((Number(seg) || 0) !== (Number(ydCurSeg) || 0)) return;
    const box = $('ydLive');
    const src = $('ydSubSrc');
    if (!box || !src) return;
    if (!box.classList.contains('is-final') || src.textContent !== raw) return;
    src.textContent = fixed;
    // 纠错可能比 final 慢；只要这句还是当前句，就给替换后的文字留足停留时间
    ydSubShow(YD_HOLD_MS);
  }

  function liveFixApplyLocal(item, fixed) {
    const target = item.target || {};
    const rec = target.rec;
    if (!rec) return;
    // 行和段数据一起改；这段文字已经被改过（不是原文）就别覆盖
    if (String(rec.text || '').trim() !== item.raw) return;
    rec.text = fixed;
    if (target.rowEl && target.rowEl.isConnected) setRowText(target.rowEl, fixed);
    // 草稿/恢复副本同步更新；保存仍走原有流程
    if (segments.includes(rec)) {
      persistSession();
      syncNotesButton();
      updateStats();
    }
  }

  async function pumpLiveFix() {
    if (liveFixBusy) return;
    liveFixBusy = true;
    liveFixBatchFail = false;
    liveFixClearFail();
    renderLiveFixBadge();
    try {
      while (liveFixQueue.length) {
        const item = liveFixQueue.shift();
        liveFixCurrent = item;
        if (!liveFixAlive(item)) { liveFixCurrent = null; continue; }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), LIVE_FIX_TIMEOUT_MS);
        let fixed = '';
        let ok = false;
        try {
          const res = await fetch('/api/live-fix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: item.raw }),
            signal: ctrl.signal,
            cache: 'no-store',
          });
          const data = await res.json().catch(() => null);
          if (res.ok && data && data.ok && typeof data.text === 'string') {
            fixed = data.text.trim();
            ok = true;
          }
        } catch (_) {
          fixed = '';         // 失败/超时：保留原文，不重试、不弹窗
        } finally {
          clearTimeout(timer);
        }
        if (!ok && liveFixAlive(item)) liveFixBatchFail = true;
        if (fixed && liveFixAlive(item)) {
          if (item.kind === 'local') liveFixApplyLocal(item, fixed);
          else liveFixDisplay(item.seg, item.raw, fixed);
        }
        liveFixCurrent = null;
      }
    } finally {
      liveFixCurrent = null;
      liveFixBusy = false;
      if (liveFixBatchFail) {
        liveFixBatchFail = false;
        liveFixFailureBriefly();
      } else {
        renderLiveFixBadge();
      }
    }
  }

  function ydRender(msg) {
    if (!msg || !msg.type || !ydLiveMode()) return;
    if (msg.type === 'started') { ydState('已连接', 'live'); return; }
    const box = $('ydLive');
    const src = $('ydSubSrc');
    const trEl = $('ydSubTr');
    const localOnly = ydLocalStream();
    if (localOnly && trEl) { trEl.textContent = ''; trEl.classList.add('hidden'); }
    if (msg.type === 'error') {
      const code = String(msg.errorCode || '').trim();
      const idle = code === '901210' || /空闲超时|静音超时/.test(String(msg.msg || ''));
      if (idle) {
        // 静音超时是「没声音」不是故障：不写红字，灰一档提示一下就收
        ydSilentClose = true;
        ydState('静音超时，已暂停', '');
        if (box) { box.classList.remove('is-err'); box.classList.add('is-idle'); }
        if (src) src.textContent = '静音超时，已暂停';
        if (trEl) { trEl.textContent = ''; trEl.classList.add('hidden'); }
        ydSubShow(2200);
        return;
      }
      ydState('已断开', 'err');
      if (box) { box.classList.add('is-err'); box.classList.remove('is-idle'); }
      if (src) {
        src.textContent = (msg.errorCode && msg.errorCode !== '0' ? `[${msg.errorCode}] ` : '')
          + (msg.msg || '实时字幕断了');
      }
      if (trEl) { trEl.textContent = ''; trEl.classList.add('hidden'); }
      ydSubShow(2600);
      return;
    }
    const text = String(msg.text || '').trim();
    const tr = String(msg.translation || '').trim();
    if (!text && !tr) return;
    const seg = Number(msg.segId) || 0;
    // 新的一句：直接替换旧内容，绝不往上堆历史
    if (seg !== ydCurSeg) {
      ydCurSeg = seg;
      if (trEl) { trEl.textContent = ''; trEl.classList.add('hidden'); }
      if (box) box.classList.remove('is-err', 'is-idle', 'is-dup');
    }
    if (src) src.textContent = text || '…';
    const trDupe = ydSameText(text, tr);
    if (trEl) {
      trEl.textContent = tr;
      trEl.classList.toggle('hidden', !tr || trDupe);
    }
    if (box) {
      box.classList.toggle('is-dup', trDupe);
      box.classList.toggle('is-final', msg.type === 'final');
      box.classList.toggle('is-partial', msg.type === 'partial');
    }
    ydSubShow(msg.type === 'final' ? YD_HOLD_MS : 0);
    // partial 不送；只有本地·流式的 final 才入纠错队列（停了/暂停后尾包不再花额度）
    if (msg.type === 'final' && localOnly && liveFixEnabled() && running && !paused) {
      liveFixEnqueue(seg, text);
    }
  }

  function ydStart() {
    if (!ydLiveMode() || ydWs) return;
    ydClosedByStop = false;
    ydSilentClose = false;
    liveFixReset('stream');
    ydPanelMode(true);
    ydPanelReset();
    ydPhase = 0;
    ydFill = 0;
    ydPcm = new Int16Array(YD_FRAME_SAMPLES);
    ydState('连接中…', '');
    let ws;
    try {
      ws = new WebSocket(ydUrl());
    } catch (err) {
      ydState('连不上本机服务', 'err');
      return;
    }
    ws.binaryType = 'arraybuffer';
    ydWs = ws;
    ydOpen = false;
    ws.onopen = () => { ydOpen = true; };
    ws.onmessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch (_) { msg = null; }
      ydRender(msg);
    };
    ws.onerror = () => { if (!ydClosedByStop) ydState('连接出错', 'err'); };
    ws.onclose = () => {
      const wasOpen = ydOpen;
      if (ydWs === ws) { ydWs = null; ydOpen = false; }
      if (ydClosedByStop || ydSilentClose || ws.__ltSilentClose || !wasOpen) return;
      // 录着录着断了才提示；正常停止由 ydStop() 负责
      if (running && !paused) ydState('已断开 · 正式稿不受影响', 'err');
    };
  }

  // 录音中「本地·流式 → 本地·15 秒」：立刻断开 WS、收起字幕；15 秒上传和录音不动
  function ydCloseForModeSwitch() {
    const ws = ydWs;
    ydWs = null;
    ydOpen = false;
    ydFill = 0;
    ydClosedByStop = true;
    if (ws) {
      ws.__ltSilentClose = true;
      try { ws.close(); } catch (_) {}
    }
    liveFixReset('stream');
    ydPanelMode(false);
  }

  function ydSendSample(s) {
    ydPcm[ydFill++] = s < -1 ? -32768 : (s > 1 ? 32767 : (s * 32767) | 0);
    if (ydFill < YD_FRAME_SAMPLES) return;
    ydFill = 0;
    if (!ydWs || ydWs.readyState !== 1) return;
    try { ydWs.send(ydPcm.buffer.slice(0)); } catch (_) {}
  }

  function ydPush(data, rate) {
    if (!ydLiveMode() || !ydOpen || !ydWs || !ydPcm) return;
    // 任意采样率 → 16k：线性插值；相位跨块保留，块与块之间不会每隔 85ms 抖一下
    const ratio = (Number(rate) || 48000) / 16000;
    let p = ydPhase;
    while (p < data.length - 1) {
      const i = p | 0;
      const f = p - i;
      ydSendSample(data[i] * (1 - f) + data[i + 1] * f);
      p += ratio;
    }
    ydPhase = Math.max(0, p - data.length);
  }

  function ydStop(note) {
    const ws = ydWs;
    const wasOpen = ydOpen;
    ydWs = null;
    ydOpen = false;
    ydClosedByStop = true;
    ydFill = 0;
    if (ws) {
      try {
        if (wasOpen) {
          ws.send(JSON.stringify({ end: 'true' }));   // 让有道吐最后一句
          setTimeout(() => { try { ws.close(); } catch (_) {} }, 1200);
        } else {
          ws.close();
        }
      } catch (_) {
        try { ws.close(); } catch (_) {}
      }
    }
    liveFixReset('stream');   // 实时字幕停了/暂停就别再为剩下的句子花额度；15 秒正式段不受影响
    if (!ydLiveMode()) return;
    if (note) ydState(note, '');
    ydSubHideSoon(1200);      // 收尾后让最后一句自然淡出，不留一条常驻
  }

  // 设置里的「测试连接」/ 显示隐藏 appSecret
  (function initYdUi() {
    const eye = $('btnYdEye');
    if (eye && $('cfgYdSecret')) {
      eye.addEventListener('click', () => {
        const inp = $('cfgYdSecret');
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        eye.textContent = show ? '隐藏' : '显示';
        eye.setAttribute('aria-label', show ? '隐藏 appSecret' : '显示 appSecret');
      });
    }
    const testBtn = $('btnYdTest');
    if (!testBtn) return;
    testBtn.addEventListener('click', async () => {
      const out = $('cfgYdTestState');
      const setOut = (text, cls) => {
        if (!out) return;
        out.className = 'cfg-ydnote' + (cls ? ' ' + cls : '');
        out.textContent = text;
      };
      const payload = {
        appkey: $('cfgYdKey') ? $('cfgYdKey').value.trim() : '',
        secret: $('cfgYdSecret') ? $('cfgYdSecret').value.trim() : '',
        translate: !!($('optYdTranslate') && $('optYdTranslate').checked),
        model: $('cfgYdModel') ? $('cfgYdModel').value : 'fast',
      };
      testBtn.disabled = true;
      setOut('正在连接有道…', '');
      try {
        const res = await fetch('/api/asr-test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          const label = data.model === 'multi-lang-stream-v1' ? '准确模型' : '快速模型';
          setOut(`连接成功（${label}）`, 'ok');
          showBanner(`连接成功（${label}）`, { kind: 'success', autoHide: 2600 });
        } else {
          // 错误码 + 中文文案一起给：108 应用ID无效 / 202 签名错误 / 401 欠费……
          const code = data.errorCode ? `错误码 ${data.errorCode}：` : '';
          setOut(code + (data.msg || data.error || ('HTTP ' + res.status)), 'err');
        }
      } catch (err) {
        setOut('测试失败：' + (err.message || err), 'err');
      } finally {
        testBtn.disabled = false;
      }
    });
  })();

  // 把服务端给的配置贴到界面上（页面注入和 /api/config 两条路共用）
  function applyConfig(cfg) {
    segSeconds = Number(cfg.segment_seconds) || 6;
    currentLang = cfg.language || 'zh';
    checkHealth();
    setAsrMode(cfg.asr_mode === 'cloud' ? 'cloud'
      : (cfg.asr_mode === 'youdao' ? 'youdao'
        : (cfg.asr_mode === 'stream' ? 'stream' : 'local')), cfg.asr_local || {});
    // 本地·流式模型状态：页面配置里已带一份，下载中的轮询后续刷新
    if (cfg.asr_stream) renderStreamModel(cfg.asr_stream);
    // 有道那三个字段：输入框永远留空，用 placeholder 显示掩码（secret 不出服务端）
    if ($('cfgYdKey')) {
      $('cfgYdKey').value = '';
      $('cfgYdKey').placeholder = cfg.has_yd
        ? `已设置 ${cfg.yd_appkey_hint || ''}（留空不改）` : '有道应用 ID';
    }
    if ($('cfgYdSecret')) {
      $('cfgYdSecret').value = '';
      $('cfgYdSecret').type = 'password';
      $('cfgYdSecret').placeholder = cfg.has_yd
        ? `已设置 ${cfg.yd_secret_hint || ''}（留空不改）` : '留空不改';
    }
    if ($('btnYdEye')) $('btnYdEye').textContent = '显示';
    if ($('cfgYdModel')) $('cfgYdModel').value = cfg.yd_model === 'accurate' ? 'accurate' : 'fast';
    ydBiApply(cfg.yd_translate !== false);
    $('cfgBaseUrl').value = cfg.base_url || '';
    $('cfgModel').value = cfg.model || '';
    $('cfgSeg').value = cfg.segment_seconds || 6;
    $('cfgLang').value = cfg.language || 'zh';
    $('cfgPrompt').value = cfg.prompt || '';
    $('cfgNotesUrl').value = cfg.notes_base_url || '';
    $('cfgNotesModel').value = cfg.notes_model || '';
    $('cfgInbox').value = cfg.obsidian_inbox || '';
    const ka = $('optKeepAudio');
    if (ka) ka.checked = !!cfg.keep_audio;
    const dz = $('optDiarize');
    if (dz) dz.checked = !!cfg.diarize;
    setDiarizeEnabled(!!cfg.diarize);
    liveFixOn = cfg.live_fix === true;
    const lf = $('optLiveFix');
    if (lf) lf.checked = liveFixOn;
    renderLiveFixBadge();
    notesReady = !!cfg.has_notes_key;
    window.__ver = cfg.version || '';
    window.__build = cfg.build || '';
    const verEl = $('appVer');
    if (verEl) verEl.textContent = 'v' + (cfg.version || '1.4.0');
    const stamp = cfg.build ? ' · 构建 ' + cfg.build : '';
    elFoot.textContent = ({
      local: '录音在本机切片后只在本机识别，不出这台电脑',
      cloud: '录音在本机切片后只发给识别接口',
      youdao: '实时字幕走有道云；正式稿仍在本机切片识别',
      stream: '实时字幕在本机流式识别（离线）；正式稿仍在本机 15 秒切片',
    }[asrMode] || '') + stamp;
    const inboxName = (cfg.obsidian_inbox || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const scopeEl = $('scopeText');
    if (scopeEl) scopeEl.textContent = inboxName ? `存入 ${inboxName}` : '存入本地 sessions';
    $('cfgNotesKey').placeholder = cfg.has_notes_key
      ? `已设置 ${cfg.notes_key_hint}（留空表示不修改）`
      : 'sk-...（留空表示不修改）';
    // 落盘位置 / 缺 KEY 提示都从这里取
    lastCfg = cfg;
    const logTip = $('cfgLogTip');
    if (logTip) {
      const dir = String(cfg.data_dir || '').replace(/[\\/]+$/, '');
      const sep = dir && dir.indexOf('/') >= 0 && dir.indexOf('\\') < 0 ? '/' : '\\';
      logTip.textContent = dir
        ? `出问题可把 ${dir}${sep}logs${sep} 下的 server.log / client.log / problem.log 发我`
        : '出问题可把 logs 下的 server.log / client.log / problem.log 发我';
    }
    fillSaveMap('setup', cfg);
    fillSaveMap('cfg', cfg);
    // 向导里的接口地址 / 收件箱：跟着配置走，用户改过就不覆盖
    const sfUrlEl = $('setupSfUrl');
    if (sfUrlEl && !sfUrlEl.value) sfUrlEl.value = cfg.base_url || '';
    const dsUrlEl = $('setupDsUrl');
    if (dsUrlEl && !dsUrlEl.value) dsUrlEl.value = cfg.notes_base_url || '';
    const setupInbox = $('setupInbox');
    if (setupInbox) {
      if (!setupInbox.dataset.touched) setupInbox.value = cfg.obsidian_inbox || '';
      setupInbox.placeholder = cfg.default_inbox
        ? '例如 ' + cfg.default_inbox
        : '留空就存本地 sessions/';
    }
    // 首次运行：用后端算好的 setup_required（只有两个 KEY 都没有才是 true）
    const setupModal = $('setupModal');
    const needSetup = (typeof cfg.setup_required === 'boolean')
      ? cfg.setup_required
      : (!cfg.has_key && !cfg.has_notes_key);
    if (setupModal && !setupHandled && !setupDismissed && needSetup) {
      $('setupSfKey').placeholder = cfg.has_key ? '已配置，留空表示不改' : 'sk-...';
      $('setupDsKey').placeholder = cfg.has_notes_key ? '已配置，留空表示不改' : 'sk-...';
      setupModal.classList.remove('hidden');
    }
    refreshKeyTip();
  }

  let configFailures = 0;
  let configLoaded = false;
  let configRetryTimer = null;

  // 配置加载时只清「连不上/配置」类提示，别把「已接回上次记录」「服务已恢复」顺手抹掉
  function clearStaleConfigBanner() {
    const box = elBanner.querySelector('.banner-text');
    const t = ((box && box.textContent) || '').trim();
    if (!t) return;
    if (/KEY|配置|连不上|没连上|本地服务|file:\/\/|服务没响应/.test(t)) hideBanner();
  }

  async function loadConfig() {
    if (window.__BOOT_CONFIG) {
      // 页面里已经带了配置：直接用，不发请求。
      // 只用一次：之后（比如保存设置后）再调必须去问服务端，别拿开机快照糊弄。
      const boot = window.__BOOT_CONFIG;
      window.__BOOT_CONFIG = null;
      configFailures = 0;
      configLoaded = true;
      clearInterval(configRetryTimer);
      clearStaleConfigBanner();
      applyConfig(boot);
      return;
    }
    if (location.protocol === 'file:') {
      showBanner('你是用「本地文件方式」打开的页面（地址栏以 file:// 开头），这种打开方式连不上本地服务。'
        + '请改成在浏览器输入 http://127.0.0.1:8787 打开。', { kind: 'error', sticky: true });
      setModeText('请用 http 打开', 'warn');
      return;
    }
    try {
      const res = await fetch('/api/config');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const cfg = await res.json();
      configFailures = 0;
      configLoaded = true;
      clearInterval(configRetryTimer);
      clearStaleConfigBanner();
      applyConfig(cfg);
    } catch (err) {
      console.error('[loadConfig] 失败：', err && (err.stack || err.message || err));
      window.__cfgErr = String((err && (err.stack || err.message)) || err);
      configFailures += 1;
      if (configFailures < 4) {
        // 服务刚启动/刚重启时会有几秒空窗，先自动重试，别把页面卡死在坏状态
        setModeText(`连接本地服务 ${configFailures}/3…`, 'busy');
        setTimeout(loadConfig, 700 * configFailures);
        return;
      }
      showBanner('读不到本地配置，服务端可能没启动。正在后台重连，服务起来后会自动恢复。',
        { kind: 'error', sticky: true });
      setModeText('等待本地服务', 'warn');
      clearInterval(configRetryTimer);
      configRetryTimer = setInterval(() => {
        if (configLoaded) { clearInterval(configRetryTimer); return; }
        loadConfig();
      }, 4000);
    }
  }

  // 让后端在资源管理器里打开一个文件夹（不要用 file:// 链接，Chromium 下点了没反应）
  async function openFolder(path) {
    try {
      const res = await fetch('/api/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: String(path || ''), create: true }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || r.error) return { ok: false, msg: r.hint || r.error || ('HTTP ' + res.status) };
      return { ok: true, path: r.path || path };
    } catch (err) {
      return { ok: false, msg: '打开文件夹失败：' + err.message };
    }
  }

  // 设置弹窗里的保存错误：贴在弹窗内、页脚上方，别让 banner 被弹层挡住
  function setCfgSaveErr(msg) {
    const el = $('cfgSaveErr');
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  // 笔记弹窗底部：记住所在文件夹，露出/收起「打开所在文件夹」
  function setNotesFolder(path) {
    const p = String(path || lastNotesPath || '');
    lastNotesDir = p.replace(/[\\/][^\\/]+$/, '');
    const btn = $('btnOpenNotesFolder');
    if (btn) btn.classList.toggle('hidden', !lastNotesDir);
    const err = $('notesOpenErr');
    if (err) {
      err.textContent = '';
      err.classList.add('hidden');
    }
  }

  function inboxHint(which, msg) {
    const el = $(which === 'setup' ? 'setupSaveNote' : 'cfgSaveNote');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  // 「用默认位置」= 把建议目录填进输入框（点保存才生效）；「打开这个文件夹」= POST /api/open-folder
  function bindInboxTools(which) {
    const setup = which === 'setup';
    const input = $(setup ? 'setupInbox' : 'cfgInbox');
    const btnDefault = $(setup ? 'btnSetupInboxDefault' : 'btnCfgInboxDefault');
    const btnOpen = $(setup ? 'btnSetupOpenFolder' : 'btnCfgOpenFolder');
    const saveLabel = setup ? '保存并开始' : '保存';

    if (input) {
      input.addEventListener('input', () => {
        input.dataset.touched = '1';
        inboxHint(which, '');
      });
    }

    if (btnDefault) {
      btnDefault.addEventListener('click', () => {
        const p = (lastCfg && lastCfg.default_inbox) || '';
        if (!input || !p) return;
        input.value = p;
        input.dataset.touched = '1';
        input.focus();
        inboxHint(which, `已填好建议位置，点「${saveLabel}」后生效`);
      });
    }

    if (btnOpen) {
      btnOpen.addEventListener('click', async () => {
        const p = input ? input.value.trim() : '';
        const r = await openFolder(p);
        if (r.ok) {
          inboxHint(which, `已打开 ${r.path}`);
          if (!setup) setCfgSaveErr('');
          return;
        }
        if (setup) setSetupHint(r.msg, true);
        else setCfgSaveErr(r.msg);
      });
    }
  }

  async function saveConfig() {
    const body = {
      asr_mode: asrMode,
      base_url: $('cfgBaseUrl').value,
      model: $('cfgModel').value,
      segment_seconds: Number($('cfgSeg').value) || 6,
      language: $('cfgLang').value || 'zh',
      prompt: $('cfgPrompt').value,
      notes_base_url: $('cfgNotesUrl').value,
      notes_model: $('cfgNotesModel').value,
      obsidian_inbox: $('cfgInbox').value.trim(),   // 空串 = 清空收件箱，笔记回到 sessions/
      diarize: !!($('optDiarize') && $('optDiarize').checked),
      // 有道：输入框留空 = 不修改（跟 KEY 一样的规则），别把已存的覆盖成空
      yd_translate: !!($('optYdTranslate') && $('optYdTranslate').checked),
      yd_model: $('cfgYdModel') ? ($('cfgYdModel').value || 'fast') : 'fast',
      live_fix: !!($('optLiveFix') && $('optLiveFix').checked),
    };
    const key = $('cfgKey').value.trim();
    if (key) body.api_key = key;
    const nkey = $('cfgNotesKey').value.trim();
    if (nkey) body.notes_api_key = nkey;
    if ($('cfgYdKey')) {
      const yk = $('cfgYdKey').value.trim();
      if (yk) body.yd_appkey = yk;
    }
    if ($('cfgYdSecret')) {
      const ys = $('cfgYdSecret').value.trim();
      if (ys) body.yd_secret = ys;
    }
    let res;
    try {
      res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      setCfgSaveErr('保存失败：' + err.message);
      return;
    }
    const cfg = await res.json().catch(() => ({}));
    if (!res.ok || cfg.error) {
      // 500 带 error + hint：先读 body 再看 res.ok，别让 hint 被吞掉
      setCfgSaveErr([cfg.error || ('HTTP ' + res.status), cfg.hint].filter(Boolean).join('\n'));
      return;                                   // 没写盘就别关窗口
    }
    setCfgSaveErr('');
    $('cfgKey').value = '';
    $('cfgNotesKey').value = '';
    $('modal').classList.add('hidden');
    hideBanner();
    // 用这次保存的回包刷新界面：loadConfig() 会命中页面里注入的 __BOOT_CONFIG（旧快照），
    // 保存完再读会显示成保存前的值（识别方式也会被拨回去），必须用回包。
    const wasLiveFix = liveFixOn;
    applyConfig(cfg);
    checkHealth();
    elFoot.textContent = '设置已保存。';
    // 录音中切换识别方式：要立刻生效；不需要提示时返回 null
    const modeNotice = await applyRecordingModeChange();
    const uiMode = liveFixUiMode();
    if (modeNotice) {
      showBanner(modeNotice.text, { kind: modeNotice.kind, autoHide: modeNotice.autoHide });
    } else if (!wasLiveFix && liveFixOn && (uiMode === 'local' || uiMode === 'stream')) {
      // 实时纠错开关变化给一条 info 横幅（3 秒自动收）
      showBanner('实时纠错已开启（DeepSeek）：本地识别的转写文字会自动校正', { kind: 'info', autoHide: 3000 });
    } else if (wasLiveFix && !liveFixOn) {
      showBanner('实时纠错已关闭', { kind: 'info', autoHide: 3000 });
    }
  }

  // ------------------------------------------------------------ 事件绑定

  $('btnAnnotation').addEventListener('click', (event) => {
    if (annotationEdit?.trigger === event.currentTarget) closeAnnotationEditor(true);
    else openAnnotationEditor(null, event.currentTarget);
  });
  $('btnAnnotationCancel').addEventListener('click', () => closeAnnotationEditor(true));
  $('annotationEditor').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeAnnotationEditor(true);
    }
  });
  $('annotationEditor').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!annotationEdit || annotationEdit.session !== sessionId || annotationSessionClosed
      || mainState === 'busy' || resumeBusy) return;
    const input = $('annotationText');
    const { id, offsetMs, originalText, initialValue } = annotationEdit;
    const text = originalText !== undefined && input.value === initialValue ? originalText : input.value;
    if (!text.trim()) { input.focus(); return; }
    const item = { id, offsetMs, text };
    const next = annotations.some((entry) => entry.id === id)
      ? annotations.map((entry) => entry.id === id ? item : entry)
      : [...annotations, item];
    closeAnnotationEditor();
    updateAnnotations(next, id);
    $('btnAnnotation').focus();
  });

  if (btnMain) {
    btnMain.addEventListener('click', () => {
      if (mainState === 'busy') return;
      if (mainState === 'recording') { stop(); return; }
      requestStart();
    });
  }

  // 开始前「继续 / 后台整理 / 清理」三选一
  (function initResumeModal() {
    const layer = $('resumeModal');
    const close = $('btnResumeClose');
    const cont = $('btnResumeContinue');
    const bg = $('btnResumeBackground');
    const clean = $('btnResumeClean');
    if (close) close.addEventListener('click', closeResumeModal);
    if (cont) cont.addEventListener('click', doResumeContinue);
    if (bg) bg.addEventListener('click', doResumeBackground);
    if (clean) clean.addEventListener('click', doResumeClean);
    if (layer) {
      layer.addEventListener('click', (e) => {
        if (e.target === layer) closeResumeModal();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !layer.classList.contains('hidden')) {
          e.preventDefault();
          if (!resumeBusy) closeResumeModal();
        }
      });
    }
  })();

  // 顶部草稿条：可直接整理，也可打开三选一继续录
  (function initDraftBar() {
    const org = $('btnDraftOrganize');
    const cont = $('btnDraftContinue');
    if (org) org.addEventListener('click', organizeDraftFromBar);
    if (cont) cont.addEventListener('click', resumeDraftFromBar);
  })();
  if (btnPause) btnPause.classList.add('is-collapsed');
  btnPause.addEventListener('click', togglePause);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && running) setClockText(durationText());
  });
  btnCopy.addEventListener('click', copyAll);
  btnNotes.addEventListener('click', generateNotes);
  // ------------------------------------------------------------ 下载

  async function downloadDoc(path) {
    if (!path) { showBanner('没有可下载的文件。', { kind: 'info' }); return; }
    try {
      const res = await fetch('/api/doc?path=' + encodeURIComponent(path));
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      const name = path.split(/[\\/]/).pop() || '课堂记录.md';
      const blob = new Blob([data.text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      elFoot.textContent = `已下载 ${name}`;
    } catch (err) {
      showBanner(`下载失败：${err.message}`, { kind: 'error', sticky: true });
    }
  }

  // ------------------------------------------------------------ 文件列表（原历史）

  let allFiles = [];
  let fileKind = 'all';
  let fileQuery = '';

  function fileDate(ts) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function updateJobsHeader() {
    const countEl = $('jobsCount');
    const dotEl = $('jobsDot');
    if (!countEl) return;
    const running = jobs.filter((j) => j.status === 'running').length;
    const files = allFiles.length;
    const head = running ? `正在处理 ${running} 个` : '没有正在处理的任务';
    countEl.textContent = files ? `${head} · 共 ${files} 个文件` : head;
    if (dotEl) dotEl.className = 'jp-dot' + (running ? ' live' : (files ? ' ok' : ''));
  }

  function renderFiles() {
    const box = $('histList');
    if (!box) return;
    const q = fileQuery.trim().toLowerCase();
    const rows = allFiles.filter((it) => {
      if (fileKind !== 'all' && it.kind !== fileKind) return false;
      if (q && !it.name.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!rows.length) {
      box.innerHTML = '<p class="hist-empty">没有匹配的文件。</p>';
      return;
    }

    box.innerHTML = rows.map((it) => {
      const regen = it.kind === '转写稿'
        ? `<span class="row-act" data-regen="${encodeURIComponent(it.path)}" role="button" tabindex="0">重新整理</span>`
        : '';
      return `<button class="file-row" data-path="${encodeURIComponent(it.path)}">`
        + `<span class="fmeta"><span class="ft">${fileDate(it.mtime)}</span>`
        + `<span class="fk k${it.kind}">${it.kind}</span></span>`
        + `<span class="fn">${it.name}</span>`
        + regen
        + '</button>';
    }).join('');
    syncSelectedFile();
    updateJobsHeader();
  }

  async function loadFiles() {
    const box = $('histList');
    if (box && !allFiles.length) box.innerHTML = '<p class="hist-empty">加载中…</p>';
    try {
      const res = await fetch('/api/history');
      const data = await res.json();
      allFiles = data.items || [];
      renderFiles();
    } catch (err) {
      if (box) box.innerHTML = `<p class="hist-empty">读不到文件列表：${err.message}</p>`;
    }
  }

  if ($('histChips')) {
    $('histChips').addEventListener('click', (e) => {
      const btn = e.target.closest('.hist-chip');
      if (!btn) return;
      fileKind = btn.dataset.kind;
      Array.from($('histChips').querySelectorAll('.hist-chip')).forEach((b) => {
        b.classList.toggle('on', b === btn);
      });
      renderFiles();
    });
  }

  if ($('histSearch')) {
    $('histSearch').addEventListener('input', (e) => {
      fileQuery = e.target.value || '';
      renderFiles();
    });
  }

  // ------------------------------------------------------------ 处理任务

  const jobsPanel = $('jobsPanel');
  const jobBadge = $('jobBadge');
  const botBubble = $('botBubble');
  const bubbleText = $('bubbleText');
  const sheetTabs = Array.from(document.querySelectorAll('.sheet-tab'));
  let jobs = [];
  const JOBS_KEY = 'lecture-transcribe:jobs';

  function saveJobs() {
    try { localStorage.setItem(JOBS_KEY, JSON.stringify(jobs.slice(0, 30))); } catch (_) {}
  }

  // 「后台整理完成」只提示一次：job id 写进 localStorage，刷新后不再重放
  const NOTIFIED_KEY = 'lt:notifiedJobs';
  function notifiedJobIds() {
    try {
      const list = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (_) { return []; }
  }
  function isJobNotified(id) {
    return id != null && notifiedJobIds().includes(id);
  }
  // 第一次提示返回 true；已经提示过返回 false
  function markJobNotified(id) {
    if (id == null) return true;
    const list = notifiedJobIds();
    if (list.includes(id)) return false;
    list.push(id);
    try { localStorage.setItem(NOTIFIED_KEY, JSON.stringify(list.slice(-60))); } catch (_) {}
    return true;
  }

  function loadJobs() {
    try {
      const raw = localStorage.getItem(JOBS_KEY);
      if (!raw) return;
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        // 上次没跑完的标记为中断，避免一直显示处理中
        jobs = list.map((j) => (j.status === 'running' && !j.serverJob
          ? { ...j, status: 'error', detail: '保存尚未完成，请检查转写稿后重试' } : j));
      }
    } catch (_) {}
  }
  let currentView = 'log';

  // 处理页自动刷新：有任务在跑时每 5 秒拉一次列表
  let jobsAutoRefresh = null;
  function startJobsAutoRefresh() {
    if (jobsAutoRefresh) return;
    jobsAutoRefresh = setInterval(() => {
      if (currentView !== 'jobs') return;
      if (!jobs.some((j) => j.status === 'running')) return;
      loadFiles();
    }, 5000);
  }

  function setView(view) {
    if (!jobsPanel) return;
    currentView = view;
    if (railLog) railLog.classList.toggle('on', view === 'log');
    if (railJobs) railJobs.classList.toggle('on', view === 'jobs');
    sheetTabs.forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    const showJobs = view === 'jobs';
    if (!showJobs) {
      docController?.abort();
      docStatus('');
    }
    if (showJobs) closeAnnotationEditor();
    jobsPanel.classList.toggle('hidden', !showJobs);
    elTranscript.classList.toggle('hidden', showJobs);
    const left = document.querySelector('.left');
    if (left) left.classList.toggle('view-jobs', showJobs);
    if (showJobs) loadFiles();
    ydSyncVisibility();                // 处理页隐藏；切回记录页且仍在录音时恢复
  }

  function renderJobs() {
    if (!jobsPanel) return;

    const running = jobs.filter((j) => j.status === 'running').length;
    if (jobBadge) {
      if (running) {
        jobBadge.textContent = String(running);
        jobBadge.classList.remove('hidden');
      } else {
        jobBadge.classList.add('hidden');
      }
    }

    const listEl = $('jobsList');
    const countEl = $('jobsCount');
    const dotEl = $('jobsDot');
    if (!listEl) return;

    saveJobs();

    updateJobsHeader();

    if (!jobs.length) {
      listEl.innerHTML = '';
      refreshBackgroundStatus();
      return;
    }

    // 只按“做到哪一步”给进度，不按时间猜
    function stageOf(job) {
      const d = (job.detail || '') + (job.title || '');
      if (job.status === 'done') return { pct: 100, indet: false, text: '完成' };
      if (job.status === 'error') return { pct: 100, indet: false, text: '失败' };
      // 有服务端真实进度就用它，别按文字猜
      if (job.status === 'running' && typeof job.pct === 'number') {
        return { pct: job.pct, indet: false, text: job.detail || '处理中' };
      }
      if (/等待最后几段/.test(d)) return { pct: 8, indet: false, text: '等最后几段' };
      if (/补识别/.test(d)) return { pct: 18, indet: false, text: '补识别' };
      if (/保存转写稿|存稿/.test(d)) return { pct: 34, indet: false, text: '保存转写稿' };
      if (/整理/.test(d)) return { pct: 0, indet: true, text: '整理讲稿和笔记' };
      return { pct: 6, indet: false, text: '准备中' };
    }

    listEl.innerHTML = jobs.slice(0, 6).map((j) => {
      const st = stageOf(j);
      const state = st.text;
      const cls = j.status === 'done' ? ' done' : (j.status === 'error' ? ' error' : '');
      const links = [];
      if (j.article) links.push(`<button data-doc="${encodeURIComponent(j.article)}">完整原文</button>`);
      if (j.notes) links.push(`<button data-doc="${encodeURIComponent(j.notes)}">AI 笔记</button>`);
      if (j.status === 'error' && j.draftTitle) {
        links.push(`<button class="retry-bg" data-retry="${j.id}">重试整理</button>`);
      }
      const target = j.notes || j.article || '';
      const docAttr = target ? ` data-doc="${encodeURIComponent(target)}"` : '';

      // 进行中：文字压在进度条里
      if (j.status === 'running') {
        const pct = st.indet ? 100 : st.pct;
        const inner = `<b>${j.title}</b><i>${state}</i>`;
        return `<div class="job-pill${st.indet ? ' indeterminate' : ''}" style="--p:${pct}%"${docAttr}>`
          + '<span class="fill"></span>'
          + `<span class="txt">${inner}</span>`
          + `<span class="txt on-fill" aria-hidden="true">${inner}</span>`
          + '</div>';
      }

      // 完成 / 失败：还是普通卡片
      const detail = (j.detail || '') + (links.length ? ' · ' + links.join(' · ') : '');
      return `<div class="job-card${cls}"${docAttr}>`
        + `<span class="jn">${j.title}</span>`
        + `<span class="js">${state}</span>`
        + `<span class="jd">${detail}</span>`
        + '</div>';
    }).join('');
    refreshBackgroundStatus();
  }

  function startJob(title) {
    const job = { id: Date.now(), title, status: 'running', detail: '准备中…', ts: Date.now() };
    jobs.unshift(job);
    renderJobs();
    return job;
  }

  function updateJob(job, patch) {
    Object.assign(job, patch);
    renderJobs();
    // 任务收尾（完成/失败）：文件已经落盘，正在看处理页就立刻刷
    if (patch.status === 'done' || patch.status === 'error') {
      if (currentView === 'jobs') loadFiles();
    }
  }

  // 底部状态行：后台任务不占录音界面，但要一直能看见
  let bgDoneShownThisLoad = false;
  function refreshBackgroundStatus() {
    const el = $('bgJobStatus');
    if (!el) return;
    const runningBg = jobs.filter((j) => j.status === 'running' && j.kind === 'background');
    if (runningBg.length) {
      el.textContent = '后台整理中：' + runningBg.slice(0, 2).map((j) => `《${j.draftTitle || j.title}》`).join('')
        + (runningBg.length > 2 ? ` 等 ${runningBg.length} 个` : '');
      el.classList.remove('hidden', 'ok');
      el.classList.add('busy');
      return;
    }
    const last = jobs.find((j) => j.kind === 'background' && j.status === 'done' && j.notes);
    // 完成文案只报一次：第一次显示就写进 lt:notifiedJobs；本次页面内保持可见，刷新后不再出现
    if (last && (bgDoneShownThisLoad || !isJobNotified(last.id)) && Date.now() - (last.ts || 0) < 6 * 3600 * 1000) {
      markJobNotified(last.id);
      bgDoneShownThisLoad = true;
      el.textContent = `后台整理完成：${last.draftTitle || last.title}，到「处理」里看`;
      el.classList.remove('hidden', 'busy');
      el.classList.add('ok');
      return;
    }
    el.classList.add('hidden');
    el.classList.remove('busy', 'ok');
  }

  async function submitBackgroundNotes(info, job, transcriptPath) {
    const id = 'j' + window.crypto.randomUUID();
    const payload = {
      title: info.title,
      transcriptSource: transcriptPath,
      duration: fmtClock((info.durationSec || 0) * 1000),
      segments: (info.merged || []).map((s) => ({
        time: s.time, text: s.text, tr: s.tr || '', spk: Number(s.spk) || 0,
      })),
      shots: info.shots || [],
      annotations: info.annotations,
      job: id,
      background: true,
    };
    updateJob(job, { detail: '提交后台整理…', pct: 1 });
    let lastErr = null;
    // 同一个 job id 重复提交是幂等的（服务端按内容指纹去重），断网重试不会生成两个任务
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const data = await localJson('/api/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }, 15000);
        if (data && (data.accepted || data.job)) return id;
        throw new Error(data && data.error ? data.error : '提交没有返回任务号');
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await sleep(1200);
      }
    }
    throw lastErr || new Error('提交后台整理失败');
  }

  async function watchBackgroundJob(job, serverJob, title) {
    try {
      const result = await pollNotesTask(serverJob, (d) => {
        const text = progressText(d);
        const pct = progressPct(d);
        if (text && pct != null) updateJob(job, { detail: text, pct });
        else if (text) updateJob(job, { detail: text });
      });
      markSessionDone(job.draftSessionId, title);
      updateJob(job, {
        status: 'done', pct: 100,
        detail: '讲稿和笔记已生成',
        article: result.article_path, notes: result.notes_path,
      });
      renderDraftBar();
      if (markJobNotified(job.id)) notice(`《${title}》整理好了。`, result.notes_path, 25000);
    } catch (err) {
      updateJob(job, {
        status: 'error', pct: 100,
        detail: '整理失败：' + String(err.message || err).slice(0, 50),
        retryable: true, draftTitle: title,
      });
      renderDraftBar();
      notice(`《${title}》整理失败，草稿还在；到「处理」里点「重试整理」。`, '', 22000);
    }
  }

  async function retryDraftJob(job) {
    if (!job || job.status === 'running') return;
    const title = job.draftTitle || job.title.replace(/^后台整理\s*/, '');
    const d = draftFor(title, job.draftSessionId);
    if (!d || !draftCount(d)) {
      showBanner('这份草稿已经不在了，到「处理」里用转写稿重新整理。', { kind: 'warning', sticky: true });
      return;
    }
    const merged = mergeForNotes([], title, d, draftLessonScope(d));
    const info = {
      title,
      draft: d,
      durationSec: Math.max(Number(d.recordedSec) || 0, merged.durationSec || 0),
      merged: merged.segments,
      annotations: merged.annotations,
      shots: merged.shots || d.shots || [],
    };
    job.status = 'running';
    job.detail = '重新提交后台整理…';
    job.serverJob = '';
    job.retryable = false;
    job.draftSessionId = job.draftSessionId || d.sessionId;
    renderJobs();
    try {
      const saved = await saveTranscriptForInfo({ ...info, session: d.sessionId });
      if (!saved.ok) throw new Error(saved.error);
      if (!info.merged.length) {
        markSessionDone(d.sessionId, title);
        updateJob(job, { status: 'done', pct: 100, detail: '批注已存入转写稿', transcript: saved.path });
        return;
      }
      const id = await submitBackgroundNotes(info, job, saved.path);
      updateJob(job, { serverJob: id, transcript: saved.path, detail: '后台整理中…', pct: 2 });
      watchBackgroundJob(job, id, title);
    } catch (err) {
      updateJob(job, {
        status: 'error', detail: '提交失败：' + String(err.message || err).slice(0, 50),
        retryable: true, draftTitle: title,
      });
      showBanner('后台整理没提交上，稍后再点「重试整理」。', { kind: 'error', sticky: true });
    }
  }

  // 台词池：8 个状态，DeepSeek 生成
  const CHATTER = {
  "还没开始": [
    "我先检查一下麦克风，今天录什么课啊",
    "笔记本摊开啦，老师进来我就开录",
    "今天要记重点，我笔帽都咬出牙印了",
    "没开始前我先坐好，三二一就开工",
    "老师还没到吗，我耳朵已经竖起来啦",
    "谁偷吃了饼干，我闻到味儿更饿了"
  ],
  "录音中": [
    "我耳朵竖好了，台上说重点我记着呢",
    "老师刚说的我记下了，笔速有点跟不上",
    "我在录音，眼睛走神耳朵没走",
    "这条重点画个星号，我回头再瞄一遍",
    "台上讲慢点，我手速和脑子在排队",
    "我正记笔记，黑板那题我算错两次啦"
  ],
  "沉默太久": [
    "怎么突然安静了，我麦克风没坏吧",
    "谁开个头啊，我数到三就假装咳嗽",
    "空气安静得能听见我肚子叫了",
    "不会都被静音了吧，我耳朵还在值班",
    "沉默是金的话，我已经捡到一麻袋",
    "来个人说句话，我快把橡皮抠出地图了"
  ],
  "识别排队": [
    "识别排队中，前面还有八个我在等转写",
    "转写堵车啦，我的声音在队列里转圈",
    "排队像食堂打饭，我口水先排上了",
    "识别系统在开派对吗，怎么还不叫我",
    "队列挪一格啦，我笔记跟着抖三抖",
    "再排下去，我都能把这段编成程序了"
  ],
  "讲得太久": [
    "台上讲好久啦，我腿坐得有点麻",
    "老师喝口水吧，我笔记都快写冒烟了",
    "这节好长啊，我屁股想请假五分钟",
    "我快记成火星文了，台上还不停",
    "老师讲得挺细，就是我脑子快满格了",
    "再讲下去，我坐功要练成书法了"
  ],
  "整理完成": [
    "笔记理好啦，重点圈了三个大圈",
    "整理完毕，我的脑子还冒着热气",
    "错别字抓到两只，笔记可以交差啦",
    "重点像二维码，我扫了半天才排好",
    "笔记整理完，我给自己鼓个掌吧",
    "这页排得真齐，比我羽毛球落点准"
  ],
  "出错了": [
    "我卡壳啦，识别好像听岔了一句",
    "麦克风闹脾气，我重启一下就好",
    "别慌，我先把这个小错误揪出来",
    "转写打偏了，像羽毛球飞出界",
    "错误像小怪兽，我一枪一个删掉",
    "给我十秒，我把这段重新捋一遍"
  ],
  "深夜还在讲": [
    "夜深啦，我眼皮开始打架了",
    "老师还不下课，月亮都听困了吧",
    "我偷偷打个哈欠，麦克风别告状啊",
    "这个点还在讲，我泡面都不敢泡",
    "我眼睛快闭上了，笔记还在硬撑",
    "深夜听课像打夜场，我快没蓝了"
  ]
};

  // 8 个槽位：球的上方 4 个（左/中/右 × 两档偏移）+ 下方 4 个
  const CHATTER_SLOTS = [
    { dx: -0.55, dy: -1 }, { dx: 0, dy: -1 }, { dx: 0.55, dy: -1 }, { dx: 1, dy: -1 },
    { dx: -1, dy: 1 }, { dx: -0.4, dy: 1 }, { dx: 0.4, dy: 1 }, { dx: 0.55, dy: 1 },
  ];

  let lastNoticeAt = 0;
  let lastChatterAt = 0;
  let chatterShown = 0;     // 上次冒话的时间，切回页面时判断要不要补一句
  let chatterTimer = null;
  let chatterSlot = -1;
  let chatterLine = '';
  let chatterHideTimer = null;

  function chatterState() {
    const hour = new Date().getHours();
    if (connAsrBad || connNotesBad) return '出错了';
    if (recoverBusy) return '识别排队';
    if (running && paused) return '沉默太久';
    if (running && fireQueue.length > 0) return '识别排队';
    if (running && recordedSec > 3000) return '讲得太久';
    if (running) {
      return (hour >= 23 || hour < 6) ? '深夜还在讲' : '录音中';
    }
    return '还没开始';
  }

  const chatterRecent = [];

  async function pickChatter() {
    const state = chatterState();
    try {
      const res = await fetch('/api/chatter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state, recent: chatterRecent }),
      });
      const data = await res.json();
      const line = (data.line || '').trim();
      if (line) {
        chatterRecent.unshift(line);
        if (chatterRecent.length > 6) chatterRecent.pop();
        return { line, state };
      }
    } catch (_) { /* 走本地兜底 */ }

    const lines = CHATTER[state] || CHATTER['录音中'];
    return { line: lines[Math.floor(Math.random() * lines.length)] || lines[0], state };
  }

  // 生成要几秒，期间状态可能已经变了（比如刚开录），那就作废这句
  // 明明在录音，却生成“老师还没到”这类，直接作废
  const IDLE_TALK = /(还没到|在路上|没来|还没开始|等你|开录|开讲|人到|空着|安静)/;

  function speakIfStateMatches(result) {
    if (!result || !result.line) return;
    const now = chatterState();
    if (result.state !== now) return;                 // 状态变了，作废
    if (now !== '还没开始' && IDLE_TALK.test(result.line)) return;  // 语义不符，作废
    showChatter(result.line);
  }

  let lastNoticeText = '';

  function notice(text, docPath, ms = 5000) {
    lastNoticeAt = Date.now();
    lastNoticeText = text;
    clearTimeout(chatterTimer);        // 聊天让位，别盖掉正式提示
    showBubble(text, docPath, ms);
    scheduleChatter();                 // 提示放完继续说话
  }

  function hideChatter() {
    if (!botBubble) return;
    botBubble.classList.remove('show');
    botBubble.classList.add('leaving');
    // 不要立刻把 opacity 写成 0，交给淡出动画；结束后再真正隐藏
    botBubble.style.opacity = '';
    clearTimeout(chatterHideTimer);
    chatterHideTimer = setTimeout(() => {
      botBubble.classList.add('hidden');
      botBubble.classList.remove('leaving');
    }, 380);
  }

  // ---------------------------------------------------------------- 气泡音效
  // 用 WebAudio 现合成一个很轻的「噗」，不引入音频文件
  let bubbleAudioCtx = null;
  let bubbleSoundOn = true;

  function ensureAudioCtx() {
    if (bubbleAudioCtx) return bubbleAudioCtx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      bubbleAudioCtx = new AC();
    } catch (_) {
      bubbleAudioCtx = null;
    }
    return bubbleAudioCtx;
  }

  function playBubblePop() {
    if (!bubbleSoundOn) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t0 = ctx.currentTime;

    // 一个短促的正弦音，频率从 620 滑到 980，再快速衰减
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(620, t0);
    osc.frequency.exponentialRampToValueAtTime(980, t0 + 0.055);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.055, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.13);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.14);

    // 再叠一层更低的「噗」，让它不那么像电子音
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(180, t0);
    osc2.frequency.exponentialRampToValueAtTime(120, t0 + 0.09);
    gain2.gain.setValueAtTime(0.0001, t0);
    gain2.gain.exponentialRampToValueAtTime(0.035, t0 + 0.01);
    gain2.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.11);
    osc2.connect(gain2).connect(ctx.destination);
    osc2.start(t0);
    osc2.stop(t0 + 0.12);
  }

  // 浏览器要求先有用户交互才允许出声，第一次点击时把上下文唤醒
  function unlockAudio() {
    const ctx = ensureAudioCtx();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  function initBubbleSound() {
    const box = $('optBubbleSound');
    let saved = null;
    try { saved = window.localStorage.getItem('bubbleSound'); } catch (_) {}
    bubbleSoundOn = saved !== '0';
    if (box) {
      box.checked = bubbleSoundOn;
      box.addEventListener('change', () => {
        bubbleSoundOn = box.checked;
        try { window.localStorage.setItem('bubbleSound', box.checked ? '1' : '0'); } catch (_) {}
        if (box.checked) playBubblePop();
      });
    }
    ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => {
      window.addEventListener(ev, unlockAudio, { once: true, passive: true });
    });
  }

  function showChatter(line) {
    if (!botBubble || !bubbleText) return;
    chatterLine = line;
    bubbleText.textContent = line;
    botBubble.dataset.doc = '';

    const go = botBubble.querySelector('.bubble-go');
    if (go) go.style.display = 'none';

    // 随机尺寸
    const maxW = [168, 186, 204, 224][Math.floor(Math.random() * 4)];
    const px = 13 + Math.floor(Math.random() * 4);
    const py = 8 + Math.floor(Math.random() * 3);

    botBubble.style.cssText = '';
    botBubble.style.maxWidth = maxW + 'px';
    botBubble.style.padding = py + 'px ' + px + 'px';
    botBubble.classList.remove('hidden');
    botBubble.style.opacity = '0';
    playBubblePop();
    if (bubbleText) bubbleText.style.opacity = '0';

    // 先摆出来量尺寸，再按球心方向定位
    const orb = $('orbArea');
    const dock = $('ballDock');
    if (orb && dock) {
      const area = orb.getBoundingClientRect();
      const ball = dock.getBoundingClientRect();
      const usable = usableCandidates(area, ball, botBubble.offsetWidth, botBubble.offsetHeight, 22);
      let pick = usable.length ? usable[Math.floor(Math.random() * usable.length)] : 0;
      if (pick === chatterSlot && usable.length > 1) {
        pick = usable[(usable.indexOf(pick) + 1) % usable.length];
      }
      chatterSlot = pick;
      placeBubble(pick);
    }

    // 从靠近球的那一端长出来（用实际渲染位置算，别引用局部变量）
    let ox = '50%', oy = '0%';
    if (orb && dock) {
      const ballRect = dock.getBoundingClientRect();
      const bubRect = botBubble.getBoundingClientRect();
      const ballCx = ballRect.left + ballRect.width / 2;
      const ballCy = ballRect.top + ballRect.height / 2;
      const bubCx = bubRect.left + bubRect.width / 2;
      const bubCy = bubRect.top + bubRect.height / 2;
      ox = bubCx < ballCx ? '100%' : '0%';
      oy = bubCy < ballCy ? '100%' : '0%';
    }
    botBubble.style.transformOrigin = `${ox} ${oy}`;

    restartBubbleAnim();
    requestAnimationFrame(() => botBubble.style.setProperty('opacity', '1', 'important'));
    clearTimeout(showChatter.textTimer);
    showChatter.textTimer = setTimeout(() => {
      if (bubbleText) bubbleText.style.opacity = '1';
    }, 160);

    lastChatterAt = Date.now();
    chatterShown += 1;
    clearTimeout(chatterHideTimer);
    chatterHideTimer = setTimeout(hideChatter, 7000);
  }

  // 切回页面：浏览器会节流后台定时器，回来时如果太久没说话就补一句
  function catchUpChatter() {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now - lastNoticeAt < 25000) return;                 // 刚有正式提示
    if (now - lastChatterAt < 30000) return;                // 30 秒内刚说过
    if (botBubble && !botBubble.classList.contains('hidden') && botBubble.dataset.doc) return;
    if (now - (catchUpChatter.last || 0) < 5000) return;     // focus 和 visibility 会连着来
    catchUpChatter.last = now;
    pickChatter().then(speakIfStateMatches);
    scheduleChatter();
  }


  document.addEventListener('visibilitychange', catchUpChatter);
  window.addEventListener('focus', catchUpChatter);

  function scheduleChatter() {
    clearTimeout(chatterTimer);
    const fast = location.search.includes('chatter=fast');
    const base = fast ? 3 : 20;
    const delay = (base * 0.7 + Math.random() * base * 0.6) * 1000;   // 默认 14–26 秒
    chatterTimer = setTimeout(() => {
      const cool = location.search.includes('chatter=fast') ? 0 : 8000;
      if (Date.now() - lastNoticeAt < cool) { scheduleChatter(); return; }
      // 正式气泡（任务完成提示）还在时先让位
      if (botBubble && !botBubble.classList.contains('hidden') && botBubble.dataset.doc) {
        scheduleChatter();
        return;
      }
      pickChatter().then(speakIfStateMatches);
      scheduleChatter();
    }, delay);
  }

  // 八个候选位：全部在球的包围盒之外，允许压住其他面板
  function bubbleCandidates(area, ball, bw, bh, gap) {
    const cx = ball.left - area.left + ball.width / 2;
    const cy = ball.top - area.top + ball.height / 2;
    const top = ball.top - area.top;
    const bottom = ball.bottom - area.top;
    const left = ball.left - area.left;
    const right = ball.right - area.left;
    return [
      { x: cx - bw / 2, y: top - bh - gap, tag: '上' },
      { x: cx - bw / 2, y: bottom + gap, tag: '下' },
      { x: right + gap, y: cy - bh / 2, tag: '右' },
      { x: left - bw - gap, y: cy - bh / 2, tag: '左' },
      { x: right + gap * 0.6, y: top - bh - gap * 0.6, tag: '右上' },
      { x: left - bw - gap * 0.6, y: top - bh - gap * 0.6, tag: '左上' },
      { x: right + gap * 0.6, y: bottom + gap * 0.6, tag: '右下' },
      { x: left - bw - gap * 0.6, y: bottom + gap * 0.6, tag: '左下' },
    ];
  }

  // 返回视野内可用的候选下标；给不出就返回空数组
  function usableCandidates(area, ball, bw, bh, gap) {
    const list = bubbleCandidates(area, ball, bw, bh, gap);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const out = [];
    list.forEach((c, i) => {
      const L = area.left + c.x;
      const T = area.top + c.y;
      if (L >= 6 && T >= 6 && L + bw <= vw - 6 && T + bh <= vh - 6) out.push(i);
    });
    return out;
  }

  function placeBubble(preferIndex = -1) {
    const orb = $('orbArea');
    const dock = $('ballDock');
    if (!orb || !dock) return;
    const area = orb.getBoundingClientRect();
    const ball = dock.getBoundingClientRect();
    const bw = botBubble.offsetWidth;
    const bh = botBubble.offsetHeight;
    const gap = 22;

    const usable = usableCandidates(area, ball, bw, bh, gap);
    const list = bubbleCandidates(area, ball, bw, bh, gap);
    let idx = preferIndex;
    if (!usable.includes(idx)) idx = usable.length ? usable[0] : 0;

    botBubble.style.left = list[idx].x + 'px';
    botBubble.style.top = list[idx].y + 'px';
    botBubble.style.right = 'auto';
    botBubble.style.bottom = 'auto';
    botBubble.style.maxWidth = '240px';
  }

  // 判断气泡在球的哪一侧：决定透视往哪边转
  function bubbleSideClass() {
    const orb = $('orbArea');
    const dock = $('ballDock');
    botBubble.classList.remove('side-left', 'side-right', 'side-top', 'side-bottom');
    if (!orb || !dock) return;
    const br = botBubble.getBoundingClientRect();
    const bb = dock.getBoundingClientRect();
    const dx = (br.left + br.width / 2) - (bb.left + bb.width / 2);
    const dy = (br.top + br.height / 2) - (bb.top + bb.height / 2);
    if (Math.abs(dx) > Math.abs(dy) * 0.6) {
      botBubble.classList.add(dx < 0 ? 'side-left' : 'side-right');
    } else {
      botBubble.classList.add(dy < 0 ? 'side-top' : 'side-bottom');
    }
    // 自测：强制某一侧，方便看透视
    if (location.search.includes('bubbleside=left')) {
      botBubble.classList.remove('side-right', 'side-top', 'side-bottom');
      botBubble.classList.add('side-left');
    } else if (location.search.includes('bubbleside=right')) {
      botBubble.classList.remove('side-left', 'side-top', 'side-bottom');
      botBubble.classList.add('side-right');
    }
  }

  // 箭头位置：在气泡自己的坐标系里算，跟随气泡一起透视
  function placeArrow() {
    const dock = $('ballDock');
    if (!dock || !botBubble) return;

    const bw = botBubble.offsetWidth;
    const bh = botBubble.offsetHeight;
    if (!bw || !bh) return;

    // 球心相对气泡中心的偏移（布局坐标，不含变换）
    const dx = (dock.offsetLeft + dock.offsetWidth / 2) - (botBubble.offsetLeft + bw / 2);
    const dy = (dock.offsetTop + dock.offsetHeight / 2) - (botBubble.offsetTop + bh / 2);
    const ang = Math.atan2(dy, dx);

    const cos = Math.abs(Math.cos(ang)) || 1e-6;
    const sin = Math.abs(Math.sin(ang)) || 1e-6;
    const t = Math.min((bw / 2) / cos, (bh / 2) / sin);   // 中心 → 边框

    // 根部压进气泡 3px，尾巴和胶囊之间不留缝
    const ex = bw / 2 + Math.cos(ang) * (t - 3);
    const ey = bh / 2 + Math.sin(ang) * (t - 3);

    botBubble.style.setProperty('--tail-x', ex + 'px');
    botBubble.style.setProperty('--tail-y', ey + 'px');
    botBubble.style.setProperty('--tail-rot', (ang + Math.PI / 2) + 'rad');
  }

  // 重播动画（先定侧边，再强制重排）
  function restartBubbleAnim() {
    bubbleSideClass();
    botBubble.classList.remove('leaving');
    botBubble.classList.remove('show');
    void botBubble.offsetWidth;
    botBubble.classList.add('show');
    placeArrow();
  }

  function showBubble(text, docPath, ms = 15000) {
    const go = botBubble.querySelector('.bubble-go');
    if (go) {
      go.style.display = docPath ? '' : 'none';
      go.style.opacity = '0';
    }
    if (bubbleText) bubbleText.style.opacity = '0';
    botBubble.style.opacity = '1';
    botBubble.classList.remove('leaving');
    botBubble.classList.remove('show');
    botBubble.classList.remove('hidden');
    bubbleText.textContent = text;
    placeBubble();
    restartBubbleAnim();
    clearTimeout(showBubble.textTimer);
    showBubble.textTimer = setTimeout(() => {
      if (bubbleText) bubbleText.style.opacity = '1';
      const btn = botBubble.querySelector('.bubble-go');
      if (btn && btn.style.display !== 'none') btn.style.opacity = '1';
    }, 160);
    botBubble.classList.remove('hidden');
    botBubble.dataset.doc = docPath ? encodeURIComponent(docPath) : '';
    clearTimeout(showBubble.timer);
    showBubble.timer = setTimeout(() => botBubble.classList.add('hidden'), ms);
  }

  // ------------------------------------------------------------ 历史记录

  const historyModal = $('historyModal');
  const historyBody = $('historyBody');
  const historyTitle = $('historyTitle');
  const btnHistoryBack = $('btnHistoryBack');

  let historyItems = [];
  let historyQuery = '';

  function historyTime(mtime) {
    const d = new Date(mtime * 1000);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }

  function historyRowHtml(it) {
    const kind = String(it.kind || '');
    return `<button class="hist-row" type="button" data-path="${encodeURIComponent(it.path)}">`
      + `<span class="hist-name">${escHtml(it.name)}</span>`
      + `<span class="hist-meta"><span class="hist-kind k${escHtml(kind)}">${escHtml(kind)}</span>`
      + `<span class="hist-time">${historyTime(it.mtime)}</span></span></button>`;
  }

  function renderHistory() {
    if (!historyBody) return;
    const q = historyQuery.trim().toLowerCase();
    const rows = historyItems.filter((it) => !q || String(it.name || '').toLowerCase().includes(q));
    const count = $('historyCount');
    if (count) {
      count.textContent = q
        ? `匹配 ${rows.length} / ${historyItems.length}`
        : (historyItems.length ? `共 ${historyItems.length} 个` : '');
    }
    if (!rows.length) {
      historyBody.innerHTML = historyItems.length
        ? '<div class="hist-empty"><span class="hist-empty-ic" aria-hidden="true">⌕</span>'
          + '<b>没有匹配的</b><span>换个词试试，或者清空搜索框</span></div>'
        : '<div class="hist-empty"><span class="hist-empty-ic" aria-hidden="true">▤</span>'
          + '<b>还没有记录</b><span>听完一节、点「结束并保存」后，转写稿、讲稿和笔记都会出现在这里</span></div>';
      return;
    }
    historyBody.innerHTML = rows.map(historyRowHtml).join('');
  }

  async function openHistory() {
    const dl = $('dlGroup');
    if (dl) dl.classList.add('hidden');
    historyModal.classList.remove('hidden');
    if (btnHistoryBack) btnHistoryBack.classList.add('hidden');
    if (historyTitle) historyTitle.textContent = '历史记录';
    historyQuery = '';
    const search = $('historySearch');
    if (search) search.value = '';
    historyBody.innerHTML = '<p class="empty">加载中…</p>';
    try {
      const res = await fetch('/api/history');
      const data = await res.json();
      historyItems = data.items || [];
      renderHistory();
    } catch (err) {
      const count = $('historyCount');
      if (count) count.textContent = '';
      historyBody.innerHTML = '<div class="hist-empty"><span class="hist-empty-ic" aria-hidden="true">!</span>'
        + `<b>读不到历史</b><span>${escHtml(err.message)}</span></div>`;
    }
  }

  // 截图 / 自检用：没有菜单入口时也能把历史弹窗打开
  window.__openHistory = openHistory;

  let regenSource = '';       // 'doc' = 当前文档就是转写稿；否则是转写稿路径

  // 用标题去历史里找对应的转写稿
  async function findTranscriptFor(title) {
    const t = String(title || '').trim();
    if (!t) return '';
    try {
      const res = await fetch('/api/history');
      const d = await res.json();
      const list = (d.items || []).filter((it) => it.kind === '转写稿' || /\.md$/.test(it.name || ''));
      const hits = (d.items || []).filter((it) => (it.kind === '转写稿')
        && String(it.name || '').includes(t));
      if (!hits.length) return '';
      return hits[0].path;
    } catch (_) {
      return '';
    }
  }

  // Submit once, then use short requests. A lost response must not generate a
  // second task, and a temporary disconnect must not discard a running task.
  async function localJson(url, options = {}, timeoutMs = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal, cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || data.error) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (err) {
      if (url.indexOf('/api/notes') === 0) {
        reportClientError('notes', err, `url=${url.split('?')[0]}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function pollNotesTask(id, onProgress) {
    for (;;) {
      let state;
      try {
        state = await localJson('/api/notes-progress?job=' + encodeURIComponent(id));
      } catch (err) {
        if (err.status && err.status < 500) throw err;
        await sleep(1200);
        continue;
      }
      if (state.stage === 'unknown') {
        throw new Error('整理任务已不存在（服务可能重启过），请从已保存的转写稿重新整理。');
      }
      if (state.stage === 'error') throw new Error(state.error || state.text || '整理失败');
      if (onProgress) onProgress(state);
      if (state.stage === 'done' && state.result) return state.result;
      await sleep(1200);
    }
  }

  async function requestNotes(payload, onProgress, uiJob) {
    const id = payload.job || ('j' + window.crypto.randomUUID());
    if (uiJob) updateJob(uiJob, { serverJob: id });
    const body = JSON.stringify({ ...payload, job: id, background: true });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await localJson('/api/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        break;
      } catch (err) {
        if ((err.status && err.status < 500) || attempt >= 3) throw err;
        await sleep(1500 * (attempt + 1));
      }
    }
    return pollNotesTask(id, onProgress);
  }

  async function resumeNotesJob(job) {
    try {
      const data = await pollNotesTask(job.serverJob, (d) => {
        const text = progressText(d);
        const pct = progressPct(d);
        if (text && pct != null) updateJob(job, { detail: text, pct });
        else if (text) updateJob(job, { detail: text });
      });
      if (job.draftTitle) markSessionDone(job.draftSessionId, job.draftTitle);
      updateJob(job, { status: 'done', detail: '讲稿和笔记都已生成', pct: 100,
        article: data.article_path, notes: data.notes_path });
      renderDraftBar();
      if (job.kind === 'background' && markJobNotified(job.id)) {
        notice(`《${job.draftTitle || job.title}》整理好了。`, data.notes_path, 25000);
      }
    } catch (err) {
      updateJob(job, {
        status: 'error',
        detail: '整理失败：' + String(err.message || err).slice(0, 50),
        retryable: !!job.draftTitle, draftTitle: job.draftTitle,
      });
      renderDraftBar();
      if (job.kind === 'background') {
        notice(`《${job.draftTitle || job.title}》整理失败，草稿还在；到「处理」里点「重试整理」。`, '', 22000);
      }
    }
  }

  function progressText(d) {
    if (!d) return '';
    if (d.stage === 'article' && d.total > 1) return `整理讲稿 ${d.done}/${d.total} 段…`;
    if (d.stage === 'notes') return '正在整理笔记…';
    if (d.stage === 'save') return '正在写入知识库…';
    if (d.stage === 'all') return '正在整理讲稿和笔记…';
    return d.text || '';
  }

  // 从一份转写稿重新整理笔记（处理页用）
  async function startRegen(path, btn) {
    if (!path) return;
    if (currentDocPath !== path || !docText) await selectFile(path);
    const header = currentDocPath === path ? docText.split(/\r?\n## /, 1)[0] : '';
    if (/^- 片段数：\s*0[ \t]*$/m.test(header)) {
      showBanner('这份稿子没有可整理的转写内容，批注已在转写稿中。', { kind: 'info' });
      return;
    }
    const h1 = currentDocPath === path && /^#\s+(.+)$/m.exec(docText);
    const title = h1 ? h1[1].trim() : '课堂记录';

    const label = btn ? btn.textContent : '';
    const job = 'r' + Date.now().toString(36);
    if (btn) { btn.disabled = true; btn.textContent = '整理中…'; }

    // 建一条任务记录：处理页能看到进度，刷新后也能接续
    const uiJob = startJob(`重新整理 ${String(title).slice(0, 16)}`);
    updateJob(uiJob, { detail: '整理讲稿和笔记…', pct: 4 });

    hideBanner();
    beginProgress('正在整理讲稿和笔记…');
    try {
      const data = await requestNotes({ job, source: path }, (d) => {
        const text = progressText(d);
        const pct = progressPct(d);
        if (pct != null) updateProgress(pct, text);
        if (text && btn) btn.textContent = text;
        if (pct != null || text) {
          updateJob(uiJob, { detail: text || uiJob.detail, pct: pct == null ? uiJob.pct : pct });
        }
      }, uiJob);
      const res = { ok: true, status: 200 };
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      finishProgress('整理完成');
      updateJob(uiJob, {
        status: 'done', detail: '已重新整理完成', pct: 100,
        article: data.article_path, notes: data.notes_path,
      });
      hideBanner();
      await loadFiles();
      await selectFile(data.notes_path);
      showBanner('已重新整理完成，同名旧文件已覆盖。', { kind: 'success' });
    } catch (err) {
      reportClientError('regen', err, `path=${path}`);
      updateJob(uiJob, { status: 'error', detail: String((err && err.message) || err).slice(0, 40), pct: 100 });
      clearGlobalProgress();
      const netErr = !err || /Failed to fetch|NetworkError|load failed/i.test(String(err.message || err));
      if (netErr) {
        showBanner('服务好像重启了，正在等它回来…', { kind: 'info' });
        if (await waitForServer(45000)) {
          showBanner('服务已恢复，请再点一次「重新整理」。', { kind: 'warning', sticky: true });
        } else {
          showBanner('服务没有恢复，请双击桌面「课堂转写」图标重启。', { kind: 'error', sticky: true });
        }
      } else {
        showBanner(`重新整理失败：${err.message}`, { kind: 'error', sticky: true });
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label || '重新整理成笔记'; }
    }
  }

  // 兼容旧入口（详情弹层里的按钮）
  async function regenNotes() {
    const path = currentDocPath || regenSource;
    await startRegen(path, $('btnRegenNotes'));
  }

  // ---------------------------------------------------------------- 拍板书
  const camPanel = $('cameraPanel');
  const camVideo = $('camVideo');
  const camHint = $('camHint');
  const camShotBtn = $('camShot');
  const camOpenBtn = $('camOpen');
  const camCloseBtn = $('camClose');
  const camCountEl = $('camCount');
  const camNote = $('camNote');

  let camStream = null;
  let camBusy = false;
  let shots = [];              // [{sec, name, at}]

  function shotSeconds() {
    // 录音中就用时长，没录音就是 0（生成时插到最前面那一章）
    return running ? Math.max(0, Math.round(recordedSec)) : 0;
  }

  function updateCamCount() {
    if (camCountEl) camCountEl.textContent = `${shots.length} 张`;
    renderPhoneThumbs();      // 手机图片面板的计数 / 缩略图跟着同一个 shots 数组走
  }

  function camSetEmpty(title, sub) {
    const box = $('camEmpty');
    if (!box) return;
    const b = box.querySelector('b');
    const sp = box.querySelector('.cp-empty-sub');
    if (b && title != null) b.textContent = title;
    if (sp && sub != null) sp.textContent = sub;
  }

  function showCamHint(text) {
    const empty = $('camEmpty');
    if (text) {
      if (camHint) {
        camHint.textContent = text;
        camHint.classList.remove('hidden');
      }
      if (empty) empty.classList.add('hidden');
    } else {
      if (camHint) {
        camHint.textContent = '';
        camHint.classList.add('hidden');
      }
      if (empty) empty.classList.toggle('hidden', !!camStream);
    }
  }

  // ---------------- 外观：深色 / 浅色 ----------------
  const THEME_KEY = 'lecture-transcribe:theme';

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function applyTheme(theme, remember) {
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    if (remember) {
      try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
    }
    const ic = $('themeIc');
    const label = $('themeLabel');
    // 按钮显示「点一下会变成什么」，一眼知道下一步
    if (ic) ic.textContent = currentTheme() === 'dark' ? '☀' : '☾';
    if (label) label.textContent = currentTheme() === 'dark' ? '浅色' : '深色';
  }

  function toggleTheme() {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', true);
  }

  if ($('btnTheme')) $('btnTheme').addEventListener('click', toggleTheme);
  applyTheme(currentTheme(), false);

  // 系统主题变了，且用户没手动选过，就跟着变
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', (e) => {
      let saved = null;
      try { saved = localStorage.getItem(THEME_KEY); } catch (_) {}
      if (!saved) applyTheme(e.matches ? 'dark' : 'light', false);
    });
  } catch (_) {}

  // ---------------- 拍板书：缩放 / 取景 ----------------
  const ZOOM_STEPS = [1, 1.5, 2, 3];          // 再大就糊了，最多 3 倍
  let camZoom = 1;          // 当前倍率
  let camCx = 0.5;          // 取景中心（相对原图 0..1）
  let camCy = 0.5;

  let camNoteTimer = null;

  function camFlashNote(text, ms = 2400) {
    if (!camNote) return;
    camNote.textContent = text;
    if (camNoteTimer) clearTimeout(camNoteTimer);
    camNoteTimer = setTimeout(() => {
      if (camNote) camNote.textContent = '截图会存进知识库附件，生成笔记时按时间插到对应章节';
    }, ms);
  }

  function camClampCenter() {
    const half = 0.5 / camZoom;
    camCx = Math.min(1 - half, Math.max(half, camCx));
    camCy = Math.min(1 - half, Math.max(half, camCy));
  }

  const CAM_VIEW_KEY = 'lecture-transcribe:cameraView';

  function camSaveView() {
    try {
      localStorage.setItem(CAM_VIEW_KEY, JSON.stringify({
        zoom: camZoom, cx: camCx, cy: camCy,
      }));
    } catch (_) {}
  }

  function camRestoreView() {
    try {
      const raw = localStorage.getItem(CAM_VIEW_KEY);
      if (!raw) return false;
      const v = JSON.parse(raw);
      const z = Number(v.zoom);
      if (!isFinite(z) || z <= 1.001) return false;
      camZoom = Math.min(3, Math.max(1, z));
      camCx = Math.min(1, Math.max(0, Number(v.cx) || 0.5));
      camCy = Math.min(1, Math.max(0, Number(v.cy) || 0.5));
      return true;
    } catch (_) {
      return false;
    }
  }

  function camApplyTransform() {
    if (!camVideo) return;
    camZoom = Math.min(3, Math.max(1, camZoom));
    camClampCenter();
    const tx = -(camCx * camZoom - 0.5) * 100;
    const ty = -(camCy * camZoom - 0.5) * 100;
    camVideo.style.transform = `translate(${tx}%, ${ty}%) scale(${camZoom})`;
    if ($('camZoomVal')) $('camZoomVal').textContent = Math.round(camZoom * 100) + '%';
    if (camStream) camSaveView();
  }

  function camSetZoom(next) {
    const steps = ZOOM_STEPS;
    const from = steps.reduce((best, v) => (Math.abs(v - camZoom) < Math.abs(best - camZoom) ? v : best), steps[0]);
    let idx = steps.indexOf(from);
    idx = Math.min(steps.length - 1, Math.max(0, idx + next));
    camZoom = steps[idx];
    camApplyTransform();
  }

  function camResetView(remember) {
    camZoom = 1;
    camCx = 0.5;
    camCy = 0.5;
    camApplyTransform();
    if (remember === false) {
      try { localStorage.removeItem(CAM_VIEW_KEY); } catch (_) {}
    }
  }

  // 在预览上拖一个框 → 只看这块（框按 16:9 约束，和画面同比例）
  (function initCamSelect() {
    const stage = $('camStage');
    const box = $('camSelect');
    if (!stage || !box) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;

    function stageRect() {
      return stage.getBoundingClientRect();
    }

    // 舞台坐标 → 视频像素坐标（预览是 object-fit: cover，会裁掉边）
    function stageToVideo(px, py, rect) {
      const vw = camVideo.videoWidth || 1920;
      const vh = camVideo.videoHeight || 1080;
      const videoAspect = vw / vh;
      const stageAspect = rect.width / rect.height;
      if (videoAspect > stageAspect) {
        // 以高度为准，左右被裁
        const shownW = rect.height * videoAspect;
        const offX = (rect.width - shownW) / 2;
        return {
          x: ((px - offX) / shownW) * vw,
          y: (py / rect.height) * vh,
        };
      }
      const shownH = rect.width / videoAspect;
      const offY = (rect.height - shownH) / 2;
      return {
        x: (px / rect.width) * vw,
        y: ((py - offY) / shownH) * vh,
      };
    }

    function drawBox(x1, y1, x2, y2) {
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      box.style.left = left + 'px';
      box.style.top = top + 'px';
      box.style.width = Math.abs(x2 - x1) + 'px';
      box.style.height = Math.abs(y2 - y1) + 'px';
      box.classList.remove('hidden');
    }

    function hideBox() {
      box.classList.add('hidden');
    }

    stage.addEventListener('pointerdown', (e) => {
      if (!camStream || !camVideo.videoWidth) return;
      const rect = stageRect();
      dragging = true;
      startX = e.clientX - rect.left;
      startY = e.clientY - rect.top;
      drawBox(startX, startY, startX, startY);
      stage.classList.add('dragging');
      try { stage.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });

    stage.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = stageRect();
      const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
      const y = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
      // 按 16:9 调整：先取宽，再按画面比例算高
      let w = Math.abs(x - startX);
      let h = Math.abs(y - startY);
      const ratio = 16 / 9;
      if (h * ratio < w) h = w / ratio;
      else w = h * ratio;
      const x2 = startX + Math.sign(x - startX || 1) * w;
      const y2 = startY + Math.sign(y - startY || 1) * h;
      drawBox(startX, startY, x2, y2);

      // 实时算一下这一框会放大到多少（换算到视频像素，和松手后的逻辑一致）
      const vwNow = camVideo.videoWidth || 1920;
      const a1 = stageToVideo(Math.min(startX, x2), Math.min(startY, y2), rect);
      const b1 = stageToVideo(Math.max(startX, x2), Math.max(startY, y2), rect);
      const wPx = Math.max(1, b1.x - a1.x);
      const predicted = Math.min(3, Math.max(1, vwNow / wPx));
      const badge = $('camSelectZoom');
      if (badge) badge.textContent = '×' + predicted.toFixed(1);
      if ($('camZoomVal')) $('camZoomVal').textContent = Math.round(predicted * 100) + '%';
    });

    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      stage.classList.remove('dragging');
      const rect = stageRect();
      const boxRect = box.getBoundingClientRect();
      hideBox();
      if (!rect.width || !boxRect.width || boxRect.width < rect.width * 0.06) {
        if ($('camZoomVal')) $('camZoomVal').textContent = Math.round(camZoom * 100) + '%';
        return;                       // 框太小，当作误触
      }
      const a = stageToVideo(boxRect.left - rect.left, boxRect.top - rect.top, rect);
      const b = stageToVideo(boxRect.right - rect.left, boxRect.bottom - rect.top, rect);
      const vw = camVideo.videoWidth;
      const vh = camVideo.videoHeight;
      const selW = Math.max(16, Math.min(vw, b.x - a.x));
      const selH = Math.max(9, Math.min(vh, b.y - a.y));
      // 最小框 = 画面 1/3 宽，对应最大 3 倍；再小就糊成一片
      const minSelW = vw / 3;
      if (selW < minSelW - 1) {
        if ($('camZoomVal')) $('camZoomVal').textContent = Math.round(camZoom * 100) + '%';
        camFlashNote('框太小了，至少圈到画面的三分之一');
        return;
      }
      camZoom = Math.min(3, Math.max(1, vw / selW));
      if (camNoteTimer) { clearTimeout(camNoteTimer); camNoteTimer = null; }
      if (camNote) camNote.textContent = '截图会存进知识库附件，生成笔记时按时间插到对应章节';
      camCx = Math.min(1, Math.max(0, (a.x + selW / 2) / vw));
      camCy = Math.min(1, Math.max(0, (a.y + selH / 2) / vh));
      camApplyTransform();
    };
    stage.addEventListener('pointerup', finish);
    stage.addEventListener('pointercancel', finish);

    stage.addEventListener('wheel', (e) => {
      if (!camStream) return;
      e.preventDefault();
      camSetZoom(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    stage.addEventListener('dblclick', () => camResetView(false));

    if ($('camZoomIn')) $('camZoomIn').addEventListener('click', () => camSetZoom(1));
    if ($('camZoomOut')) $('camZoomOut').addEventListener('click', () => camSetZoom(-1));
    if ($('camZoomReset')) $('camZoomReset').addEventListener('click', () => camResetView(false));
  })();

  function resetShots() {
    shots = [];
    updateCamCount();
    renderShotRows();
    if (camNote) camNote.textContent = '截图会存进知识库附件，生成笔记时按时间插到对应章节';
  }

  // 面板可拖动：拖标题栏，位置记在本地
  const CAM_POS_KEY = 'lecture-transcribe:cameraPos';

  function clampCamPos(left, top) {
    const pad = 8;
    const w = camPanel ? camPanel.offsetWidth : 320;
    const h = camPanel ? camPanel.offsetHeight : 240;
    const maxLeft = Math.max(pad, window.innerWidth - w - pad);
    const maxTop = Math.max(pad, window.innerHeight - h - pad);
    return {
      left: Math.min(Math.max(pad, left), maxLeft),
      top: Math.min(Math.max(pad, top), maxTop),
    };
  }

  function applyCamPos(left, top, remember) {
    if (!camPanel) return;
    const pos = clampCamPos(left, top);
    camPanel.style.left = pos.left + 'px';
    camPanel.style.top = pos.top + 'px';
    camPanel.style.right = 'auto';
    camPanel.style.bottom = 'auto';
    if (remember) {
      try { localStorage.setItem(CAM_POS_KEY, JSON.stringify(pos)); } catch (_) {}
    }
  }

  function restoreCamPos() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CAM_POS_KEY) || 'null'); } catch (_) {}
    if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
      applyCamPos(saved.left, saved.top, false);
    }
  }

  let camDragReady = false;

  function initCameraDrag() {
    if (!camPanel || camDragReady) return;
    camDragReady = true;
    const handle = camPanel.querySelector('.cp-head');
    if (!handle) return;
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = camPanel.getBoundingClientRect();
      dragging = true;
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      applyCamPos(rect.left, rect.top, false);
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });

    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyCamPos(e.clientX - offsetX, e.clientY - offsetY, false);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const rect = camPanel.getBoundingClientRect();
      applyCamPos(rect.left, rect.top, true);
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      const rect = camPanel.getBoundingClientRect();
      if (camPanel.style.left) applyCamPos(rect.left, rect.top, false);
    });

    restoreCamPos();
  }

  async function openCamera() {
    if (camStream) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showCamHint('这个浏览器拿不到摄像头');
      return;
    }
    camSetEmpty('正在打开摄像头…', '第一次会弹权限提示，允许一下就好');
    if ($('camEmpty')) $('camEmpty').classList.remove('hidden');
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        // 用 1080p 起，放大取景时才有像素余量
        video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
      if (camVideo) {
        camVideo.srcObject = camStream;
        camVideo.dataset.live = '1';
        await camVideo.play().catch(() => {});
      }
      if (camShotBtn) camShotBtn.disabled = false;
      if (camOpenBtn) camOpenBtn.textContent = '重连摄像头';
      camSetEmpty('摄像头还没打开', '点下面的「打开摄像头」，画面会出现在这里');
      showCamHint('');
      if (camRestoreView()) camApplyTransform();
      else camResetView();
    } catch (err) {
      camSetEmpty('摄像头还没打开', '点下面的「打开摄像头」，画面会出现在这里');
      const name = (err && err.name) || '';
      if (name === 'NotAllowedError') showCamHint('摄像头权限被拒绝，点地址栏左边的图标允许一下');
      else if (name === 'NotReadableError' || name === 'TrackStartError') {
        showCamHint('摄像头被别的程序占用了（会议软件？），关掉那边再试');
      } else if (name === 'NotFoundError') showCamHint('没找到摄像头，检查 USB 有没有插好');
      else showCamHint('打不开摄像头：' + (err.message || name));
      reportClientError('camera', err, 'open');
    }
  }

  function closeCamera() {
    if (camStream) {
      camStream.getTracks().forEach((t) => t.stop());
      camStream = null;
    }
    if (camVideo) {
      camVideo.srcObject = null;
      delete camVideo.dataset.live;
    }
    if (camShotBtn) camShotBtn.disabled = true;
    if (camOpenBtn) camOpenBtn.textContent = '打开摄像头';
    showCamHint('');
    camResetView();
  }

  let pendingShot = null;   // 正在上传的那一张，保存前要等它完成

  async function takeShot() {
    if (camBusy || !camStream || !camVideo) return;
    if (!camVideo || camVideo.readyState < 2 || !camVideo.videoWidth) {
      if (camNote) camNote.textContent = '画面还没准备好，等一秒再拍';
      return;
    }
    const w = camVideo.videoWidth;
    const h = camVideo.videoHeight;
    // 按当前取景裁剪：从原帧里切一块，而不是把预览画面放大
    const sw = w / camZoom;
    const sh = h / camZoom;
    const sx = Math.min(w - sw, Math.max(0, camCx * w - sw / 2));
    const sy = Math.min(h - sh, Math.max(0, camCy * h - sh / 2));
    camBusy = true;
    camShotBtn.disabled = true;
    const task = { at: Date.now() };
    pendingShot = task;
    try {
      const maxW = 1600;
      const scale = Math.min(1, maxW / sw);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(sw * scale);
      canvas.height = Math.round(sh * scale);
      canvas.getContext('2d').drawImage(
        camVideo, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
      if (!blob) throw new Error('画面还没准备好');
      const sec = shotSeconds();
      const url = '/api/shot?' + new URLSearchParams({
        sec: String(sec), title: sessionTitle || defaultTitle(), ext: 'jpg',
      }).toString();
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      const atSec = data.sec != null ? data.sec : sec;
      shots.push({ sec: atSec, name: data.name, at: Date.now() });
      updateCamCount();
      persistSession();
      renderShotRows();
      showBanner('已拍照，插入到 ' + fmtMMSS(atSec), { kind: 'success', autoHide: 3000 });
      if (pendingShot === task) pendingShot = null;
      if (camNote) {
        camNote.textContent = `已存：${data.name}`;
        setTimeout(() => {
          if (camNote) camNote.textContent = '截图会存进知识库附件，生成笔记时按时间插到对应章节';
        }, 2600);
      }
      flashEmotion('13', null, 1200);
    } catch (err) {
      reportClientError('camera', err, 'shot');
      if (camNote) camNote.textContent = '截图失败：' + (err.message || err);
      if (pendingShot === task) pendingShot = null;
    } finally {
      camBusy = false;
      camShotBtn.disabled = !camStream;
    }
  }

  if ($('btnCamera')) {
    $('btnCamera').addEventListener('click', () => {
      if (!camPanel) return;
      // 两个捕获面板互斥：开相机前先把屏幕截图关掉、释放捕获
      if (screenShotOpen()) closeScreenShot();
      const hiding = camPanel.classList.toggle('hidden');
      if (hiding) {
        closeCamera();
      } else {
        initCameraDrag();     // 首次打开时应用记住的位置
        openCamera();
      }
    });
  }
  if (camCloseBtn) {
    camCloseBtn.addEventListener('click', () => {
      if (camPanel) camPanel.classList.add('hidden');
      closeCamera();
    });
  }
  if (camOpenBtn) camOpenBtn.addEventListener('click', openCamera);
  if (camShotBtn) camShotBtn.addEventListener('click', takeShot);

  // ---------------------------------------------------------------- 手动框选截图
  // 网课 / 视频课：截屏幕上的某一块，而不是拿摄像头拍屏幕。
  const screenPanel = $('screenPanel');
  const screenVideo = $('screenVideo');
  const spStage = $('spStage');
  const spFrame = $('spFrame');
  const spSelect = $('spSelect');
  const spSize = $('spSize');
  const spHint = $('spHint');
  const spTip = $('spTip');
  const spDims = $('spDims');
  const spWait = $('spWait');
  const spCaptureBtn = $('spCapture');
  const spCancelBtn = $('spCancel');
  const spCloseBtn = $('spClose');
  const btnScreenShot = $('btnScreenShot');

  let screenStream = null;
  let screenShotBusy = false;
  let screenOpenToken = 0;      // 关掉面板时 +1，晚到的 getDisplayMedia 结果直接丢弃
  let spSel = null;             // 选区：相对预览画面左上角的 CSS 像素 {x, y, w, h}
  let spDrag = null;            // 正在拖拽：{x0, y0, pointerId}
  let lastScreenShotMeta = null;

  function screenShotOpen() {
    return !!screenPanel && !screenPanel.classList.contains('hidden');
  }

  function stopScreenStream() {
    if (screenStream) {
      const stream = screenStream;
      screenStream = null;
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
    }
    if (screenVideo) {
      screenVideo.srcObject = null;
      delete screenVideo.dataset.live;
    }
  }

  function spClearSelection() {
    spSel = null;
    spDrag = null;
    if (spSelect) spSelect.classList.add('hidden');
    if (spSize) spSize.textContent = '0 × 0';
    if (spDims) spDims.textContent = '';
    if (spCaptureBtn) {
      spCaptureBtn.disabled = true;
      spCaptureBtn.textContent = '截取';
    }
  }

  function spFitFrame() {
    if (!spFrame || !spStage || !screenVideo) return;
    const vw = screenVideo.videoWidth;
    const vh = screenVideo.videoHeight;
    if (!vw || !vh) return;
    const cs = getComputedStyle(spStage);
    const availW = Math.max(80, spStage.clientWidth
      - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
    const availH = Math.max(60, spStage.clientHeight
      - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0));
    const scale = Math.min(availW / vw, availH / vh);
    spFrame.style.width = Math.max(1, Math.floor(vw * scale)) + 'px';
    spFrame.style.height = Math.max(1, Math.floor(vh * scale)) + 'px';
  }

  function spUpdateSelection() {
    if (!spSelect) return;
    if (!spSel || !spFrame) {
      spSelect.classList.add('hidden');
      return;
    }
    spSelect.classList.remove('hidden');
    spSelect.style.left = spSel.x + 'px';
    spSelect.style.top = spSel.y + 'px';
    spSelect.style.width = spSel.w + 'px';
    spSelect.style.height = spSel.h + 'px';
    if (spSize) {
      // 尺寸标签贴近选区，但别跑出画面
      spSize.style.left = (spSel.x < 10 ? 4 : -1) + 'px';
      spSize.style.top = (spSel.y < 28 ? 4 : -24) + 'px';
    }
    const rect = spFrame.getBoundingClientRect();
    const vw = screenVideo ? screenVideo.videoWidth : 0;
    const vh = screenVideo ? screenVideo.videoHeight : 0;
    const pw = vw && rect.width ? Math.round(spSel.w / rect.width * vw) : 0;
    const ph = vh && rect.height ? Math.round(spSel.h / rect.height * vh) : 0;
    if (spSize) spSize.textContent = pw + ' × ' + ph;
    if (spDims) spDims.textContent = pw && ph ? '选区 ' + pw + ' × ' + ph + ' px' : '';
    if (spCaptureBtn) spCaptureBtn.disabled = pw < 8 || ph < 8;
  }

  function spFramePoint(e) {
    const rect = spFrame.getBoundingClientRect();
    return {
      x: Math.min(rect.width, Math.max(0, e.clientX - rect.left)),
      y: Math.min(rect.height, Math.max(0, e.clientY - rect.top)),
    };
  }

  function spCheckBlackFrame() {
    if (!screenShotOpen() || !screenVideo || !screenVideo.videoWidth) return;
    try {
      const c = document.createElement('canvas');
      c.width = 32;
      c.height = 18;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) return;
      g.drawImage(screenVideo, 0, 0, c.width, c.height);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let sum = 0;
      let max = 0;
      for (let i = 0; i < d.length; i += 4) {
        const lum = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
        sum += lum;
        if (lum > max) max = lum;
      }
      const avg = sum / (d.length / 4);
      // DRM 保护时整幅通常是纯黑；阈值压得很低，避免把深色课件误报成黑屏
      if (max < 12 && avg < 4) {
        if (spTip) {
          spTip.textContent = '这个窗口可能受版权保护，截出来是黑的';
          spTip.classList.add('warn');
        }
        if (spHint) spHint.textContent = '画面几乎是黑的（可能受 DRM 保护），仍可尝试截取';
      }
    } catch (_) {}
  }

  function closeScreenShot() {
    if (!screenPanel) return;
    screenOpenToken += 1;
    screenPanel.classList.add('hidden');
    document.body.classList.remove('screen-shot-on');
    stopScreenStream();
    screenShotBusy = false;
    spClearSelection();
    if (spTip) {
      spTip.textContent = '拖拽框选，可重选；Esc 取消';
      spTip.classList.remove('warn');
    }
    if (spHint) spHint.textContent = '在画面上拖拽框选需要嵌入的区域';
    if (spWait) spWait.classList.add('hidden');
    if (spFrame) {
      spFrame.style.width = '';
      spFrame.style.height = '';
    }
    if (btnScreenShot) btnScreenShot.classList.remove('on');
  }

  async function openScreenShot() {
    if (!screenPanel || screenShotOpen()) return;
    const md = navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') {
      showBanner('当前浏览器不支持屏幕截图，请用 Edge/Chrome', { kind: 'error', sticky: true });
      return;
    }
    // 和拍板书互斥：先关相机，别让摄像头一直占着
    if (camPanel && !camPanel.classList.contains('hidden')) {
      camPanel.classList.add('hidden');
      closeCamera();
    }
    const token = ++screenOpenToken;
    screenShotBusy = false;
    spClearSelection();
    if (spTip) {
      spTip.textContent = '拖拽框选，可重选；Esc 取消';
      spTip.classList.remove('warn');
    }
    if (spHint) spHint.textContent = '在画面上拖拽框选需要嵌入的区域';
    if (spWait) {
      spWait.textContent = '正在等待你选择要截取的屏幕 / 窗口…';
      spWait.classList.remove('hidden');
    }
    screenPanel.classList.remove('hidden');
    document.body.classList.add('screen-shot-on');
    if (btnScreenShot) btnScreenShot.classList.add('on');
    if (spCaptureBtn) spCaptureBtn.disabled = true;

    let stream = null;
    try {
      stream = await md.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      if (token !== screenOpenToken || !screenShotOpen()) {
        stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        return;
      }
      screenStream = stream;
      stream.getTracks().forEach((t) => {
        t.addEventListener('ended', () => {
          // 用户点浏览器的「停止共享」时也把面板收掉，不留常驻捕获
          if (screenShotOpen()) closeScreenShot();
        });
      });
      screenVideo.srcObject = stream;
      screenVideo.dataset.live = '1';
      await screenVideo.play().catch(() => {});
      if (token !== screenOpenToken || !screenShotOpen()) return;
      await new Promise((resolve) => {
        if (screenVideo.videoWidth) { resolve(); return; }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          screenVideo.removeEventListener('loadedmetadata', finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 4000);
        screenVideo.addEventListener('loadedmetadata', finish);
      });
      if (token !== screenOpenToken || !screenShotOpen()) return;
      if (!screenVideo.videoWidth || !screenVideo.videoHeight) {
        closeScreenShot();
        showBanner('没有拿到屏幕画面，请重试', { kind: 'error', sticky: true });
        return;
      }
      spFitFrame();
      if (spWait) spWait.classList.add('hidden');
      setTimeout(spCheckBlackFrame, 800);
    } catch (err) {
      if (token !== screenOpenToken) return;   // 面板已经关了，别抢提示
      closeScreenShot();
      const name = (err && err.name) || '';
      let msg;
      if (name === 'NotAllowedError') msg = '没有选择屏幕/窗口，已取消';
      else if (name === 'NotSupportedError') msg = '当前浏览器不支持屏幕截图，请用 Edge/Chrome';
      else if (name === 'NotFoundError') msg = '没有找到可截取的屏幕/窗口，已取消';
      else msg = '打不开屏幕截图：' + ((err && err.message) || name || '未知错误');
      // 取消类（用户自己关掉选择器）只算提示：3 秒自动消失；真正失败的常驻
      const canceled = name === 'NotAllowedError' || name === 'NotFoundError';
      showBanner(msg, canceled ? { kind: 'info' } : { kind: 'error', sticky: true });
      if (name !== 'NotAllowedError' && name !== 'NotFoundError') reportClientError('screen', err, 'open');
    }
  }

  async function captureScreenShot() {
    if (!screenShotOpen() || screenShotBusy || !screenVideo || !spSel) return;
    const vw = screenVideo.videoWidth;
    const vh = screenVideo.videoHeight;
    if (!vw || !vh) { showBanner('画面还没准备好，等一秒再截', { kind: 'info' }); return; }
    const rect = spFrame.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const sx = Math.min(vw - 1, Math.max(0, Math.round(spSel.x / rect.width * vw)));
    const sy = Math.min(vh - 1, Math.max(0, Math.round(spSel.y / rect.height * vh)));
    const sw = Math.max(1, Math.min(vw - sx, Math.round(spSel.w / rect.width * vw)));
    const sh = Math.max(1, Math.min(vh - sy, Math.round(spSel.h / rect.height * vh)));
    if (sw < 8 || sh < 8) return;

    screenShotBusy = true;
    if (spCaptureBtn) {
      spCaptureBtn.disabled = true;
      spCaptureBtn.textContent = '截取中…';
    }
    if (spHint) spHint.textContent = '正在截取选中的区域…';

    let blob = null;
    try {
      // 最长边压到 1600，和拍板书用同一档画质
      const scale = Math.min(1, 1600 / Math.max(sw, sh));
      const cw = Math.max(1, Math.round(sw * scale));
      const ch = Math.max(1, Math.round(sh * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      canvas.getContext('2d').drawImage(screenVideo, sx, sy, sw, sh, 0, 0, cw, ch);
      blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
      if (!blob) throw new Error('画面还没准备好');
      lastScreenShotMeta = { w: cw, h: ch, bytes: blob.size, at: Date.now() };
    } catch (err) {
      closeScreenShot();
      showBanner('截图失败：' + (err.message || err), { kind: 'error', sticky: true });
      reportClientError('screen', err, 'capture');
      return;
    }

    const sec = shotSeconds();
    // 像素已经拿到，立刻停止屏幕捕获并收起遮罩，别让浏览器一直亮着共享提示
    closeScreenShot();
    try {
      const url = '/api/shot?' + new URLSearchParams({
        sec: String(sec), title: sessionTitle || defaultTitle(), ext: 'jpg',
      }).toString();
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || 'HTTP ' + res.status);
      const atSec = data.sec != null ? data.sec : sec;
      shots.push({ sec: atSec, name: data.name, at: Date.now() });
      updateCamCount();
      persistSession();
      renderShotRows();
      showBanner('已截图，嵌入到 ' + fmtMMSS(atSec), { kind: 'success', autoHide: 3000 });
      flashEmotion('13', null, 1200);
    } catch (err) {
      reportClientError('screen', err, 'shot');
      showBanner('截图上传失败：' + (err.message || err), { kind: 'error', sticky: true });
    }
  }

  if (btnScreenShot) {
    btnScreenShot.addEventListener('click', () => {
      if (screenShotOpen()) closeScreenShot();
      else openScreenShot();
    });
  }
  if (spCancelBtn) spCancelBtn.addEventListener('click', closeScreenShot);
  if (spCloseBtn) spCloseBtn.addEventListener('click', closeScreenShot);
  if (spCaptureBtn) spCaptureBtn.addEventListener('click', captureScreenShot);

  // 点画面外的遮罩空白 = 取消
  if (screenPanel) {
    screenPanel.addEventListener('click', (e) => {
      if (e.target === screenPanel || e.target === spStage) closeScreenShot();
    });
  }

  // 拖拽框选（可重选；点一下不拖 = 清掉旧选区）
  if (spFrame) {
    spFrame.addEventListener('pointerdown', (e) => {
      if (!screenShotOpen() || screenShotBusy || !screenVideo || !screenVideo.videoWidth) return;
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      const p = spFramePoint(e);
      spDrag = { x0: p.x, y0: p.y, pointerId: e.pointerId };
      spSel = { x: p.x, y: p.y, w: 0, h: 0 };
      if (spSelect) spSelect.classList.add('hidden');
      if (spCaptureBtn) spCaptureBtn.disabled = true;
      try { spFrame.setPointerCapture(e.pointerId); } catch (_) {}
    });

    spFrame.addEventListener('pointermove', (e) => {
      if (!spDrag || e.pointerId !== spDrag.pointerId) return;
      const p = spFramePoint(e);
      spSel = {
        x: Math.min(spDrag.x0, p.x),
        y: Math.min(spDrag.y0, p.y),
        w: Math.abs(p.x - spDrag.x0),
        h: Math.abs(p.y - spDrag.y0),
      };
      spUpdateSelection();
    });

    const endDrag = (e) => {
      if (!spDrag || (e && e.pointerId !== spDrag.pointerId)) return;
      spDrag = null;
      if (!spSel || spSel.w < 6 || spSel.h < 6) {
        spClearSelection();
        return;
      }
      spUpdateSelection();
    };
    spFrame.addEventListener('pointerup', endDrag);
    spFrame.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      if (!screenShotOpen()) return;
      spFitFrame();
      spClearSelection();
    });
  }

  // Esc 取消；capture 阶段拦下，别顺带关掉别的弹层
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !screenShotOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    closeScreenShot();
  }, true);

  // ---------------------------------------------------------------- 手机图片：粘贴 / 拖拽
  // 课程页面一直能接图：Ctrl+V、拖文件都走同一条 shot 管线（压缩 → /api/shot），
  // 成功后就地插进转写稿，并回填已经落盘的讲稿 / 笔记（不重跑模型）。
  const PASTE_HINT_KEY = 'lt:pasteHintDismissed';
  const pasteHintEl = $('pasteHint');
  const IMG_FILE_LIMIT = 25 * 1024 * 1024;
  const IMG_TOO_BIG_TEXT = '图片太大（超过 25MB）';
  const IMG_HEIC_TEXT = '这张图浏览器读不了，换 JPG/PNG 或截图发过来';
  const isHeicFile = (file) => {
    const type = String((file && file.type) || '').toLowerCase();
    const name = String((file && file.name) || '').toLowerCase();
    return type === 'image/heic' || type === 'image/heif' || /\.(heic|heif)$/.test(name);
  };
  let pasteQueue = Promise.resolve();
  let pastePending = 0;          // 还有几张图在传：结束时等它们落盘
  // 失败补救：只记最后一张失败的图；横幅上给「重试」，服务恢复时自动再试一次
  let lastFailedImage = null;    // { file, sec, title, source }
  let pasteRetryBusy = false;
  let pasteAutoRetried = false;  // 每次服务恢复最多自动重试一次，避免风暴

  function initPasteHint() {
    if (!pasteHintEl) return;
    let dismissed = false;
    try { dismissed = localStorage.getItem(PASTE_HINT_KEY) === '1'; } catch (_) {}
    pasteHintEl.classList.toggle('hidden', dismissed);
    const close = $('pasteHintClose');
    if (close) {
      close.addEventListener('click', () => {
        pasteHintEl.classList.add('hidden');
        try { localStorage.setItem(PASTE_HINT_KEY, '1'); } catch (_) {}
      });
    }
  }

  function imageFilesFrom(list) {
    // iPhone 传来的 HEIC 有时 MIME 是空的，靠扩展名也认，交给 imageFileToJpeg 报人话
    return Array.from(list || []).filter((f) => f && (
      /^image\//i.test(f.type || '') || isHeicFile(f)
    ));
  }

  function hasDraggedFiles(dt) {
    if (!dt) return false;
    try {
      return Array.from(dt.types || []).includes('Files')
        || Array.from(dt.items || []).some((it) => it && it.kind === 'file');
    } catch (_) { return false; }
  }

  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.__objectUrl = url;
      img.onload = () => resolve(img);
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('这张图片读不出来'));
      };
      img.src = url;
    });
  }

  async function imageFileToJpeg(file) {
    if (isHeicFile(file)) throw new Error(IMG_HEIC_TEXT);
    if (!file || !/^image\//i.test(file.type || '')) throw new Error('不是图片');
    if (file.size > IMG_FILE_LIMIT) throw new Error(IMG_TOO_BIG_TEXT);
    let source = null;
    let release = () => {};
    if (window.createImageBitmap) {
      try {
        source = await createImageBitmap(file);
        release = () => { try { source.close(); } catch (_) {} };
      } catch (_) { source = null; }
    }
    if (!source) {
      source = await loadImageElement(file);
      release = () => { try { URL.revokeObjectURL(source.__objectUrl); } catch (_) {} };
    }
    try {
      const w = source.width || source.naturalWidth || 0;
      const h = source.height || source.naturalHeight || 0;
      if (!w || !h) throw new Error('这张图片读不出来');
      const scale = Math.min(1, 1600 / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';                 // 透明 PNG 转 JPEG 别变黑底
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
      if (!blob) throw new Error('图片转换失败');
      return blob;
    } finally {
      release();
    }
  }

  async function uploadShotBlob(blob, sec, title) {
    const url = '/api/shot?' + new URLSearchParams({
      sec: String(Math.max(0, Math.round(Number(sec) || 0))),
      title: title || defaultTitle(),
      ext: 'jpg',
    }).toString();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    if (!data.name) throw new Error('服务没有返回文件名');
    return data;
  }

  function insertShotRow(sec, name) {
    if (!elTranscript || !name) return;
    const secNum = Number(sec) || 0;
    const row = document.createElement('div');
    row.className = 'shot-row';
    row.dataset.time = fmtMMSS(secNum);
    const src = '/api/shot?name=' + encodeURIComponent(name);
    row.innerHTML = '<div class="t">' + row.dataset.time + '</div>'
      + '<div class="shot-body"><img class="shot-thumb" loading="lazy" alt="课堂图片"'
      + ' title="点开看大图" src="' + src.replace(/"/g, '%22') + '"></div>';
    const thumb = row.querySelector('img');
    if (thumb) {
      thumb.addEventListener('click', () => {
        try { window.open(src, '_blank', 'noopener'); } catch (_) {}
      });
    }
    const blocks = Array.from(elTranscript.children)
      .filter((el) => el.classList && (el.classList.contains('seg') || el.classList.contains('shot-row')));
    let after = null;
    blocks.forEach((el) => {
      const t = timeToSec(el.dataset.time || '');
      if (t !== null && t <= secNum) after = el;
    });
    if (after && after.parentNode === elTranscript) elTranscript.insertBefore(row, after.nextSibling);
    else if (blocks.length) elTranscript.insertBefore(row, elTranscript.firstChild || null);
    else elTranscript.appendChild(row);      // 还没开始录音：放在提示文字下面
  }

  function renderShotRows() {
    if (!elTranscript) return;
    elTranscript.querySelectorAll('.shot-row').forEach((el) => el.remove());
    shots.filter((x) => x && x.name)
      .slice()
      .sort((a, b) => (Number(a.sec) || 0) - (Number(b.sec) || 0))
      .forEach((x) => insertShotRow(x.sec, x.name));
  }

  async function backfillShotToDocs(name, sec) {
    const paths = currentDocPaths();
    if (!name || !paths.length) return;
    try {
      const res = await fetch('/api/shot/backfill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths, name, sec: Number(sec) || 0 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      if (Array.isArray(data.updated) && data.updated.length) {
        elFoot.textContent = `图片已同步到 ${data.updated.length} 份已有讲稿/笔记。`;
      }
    } catch (err) {
      reportClientError('paste-backfill', err, '');
    }
  }

  // 失败文案：普通错误也补一句体积提示；HEIC 单独给人话
  function pasteFailText(err, source, fromAutoRetry) {
    const verb = source === 'paste' ? '粘贴' : '上传';
    const raw = String((err && err.message) || err || '未知原因').trim();
    let reason = raw;
    if (/25MB|太大|too large/i.test(raw)) reason = IMG_TOO_BIG_TEXT;
    const lead = fromAutoRetry ? '自动重试仍失败' : `${verb}失败`;
    const how = fromAutoRetry ? '可手动点「重试」' : '可点「重试」';
    let text = `${lead}：${reason}。${how}，或重新 Ctrl+V 粘贴`;
    if (reason !== IMG_HEIC_TEXT) {
      text += '。图片大于 25MB 先压缩/截图';
    }
    return text + '。';
  }

  function notePasteFailure(file, sec, title, source, err, fromAutoRetry) {
    lastFailedImage = { file, sec, title, source };
    pasteAutoRetried = false;      // 换了新的失败，下一次服务恢复还能再自动试一次
    showBanner(pasteFailText(err, source, fromAutoRetry), {
      kind: 'error', sticky: true,
      action: { label: '重试', onClick: () => { retryFailedImage('manual'); } },
    });
  }

  function retryFailedImage(trigger = 'manual') {
    if (pasteRetryBusy || !lastFailedImage) return Promise.resolve(false);
    const item = lastFailedImage;
    pasteRetryBusy = true;
    const btn = $('bannerAction');
    if (btn && !btn.classList.contains('hidden')) btn.disabled = true;   // 防连点
    pastePending += 1;
    const job = pasteQueue
      .then(() => {
        // 排队期间别的情况已经成功/换成新的失败图：这张就别再补传了
        if (lastFailedImage !== item) return false;
        return processImageFile(item.file, item.sec, item.title, item.source,
          { retry: trigger });
      })
      .catch((err) => {
        reportClientError('paste', err, 'retry-' + trigger);
        notePasteFailure(item.file, item.sec, item.title, item.source, err, trigger === 'auto');
        return false;
      })
      .finally(() => {
        pasteRetryBusy = false;
        pastePending = Math.max(0, pastePending - 1);
      });
    pasteQueue = job;
    return job;
  }

  // 服务恢复（onServerUp）时调用：有失败图就自动补试一次，失败后仍可手动点「重试」
  function autoRetryFailedImageOnServerUp() {
    if (!lastFailedImage || pasteRetryBusy || pasteAutoRetried) return;
    pasteAutoRetried = true;
    retryFailedImage('auto');
  }

  async function processImageFile(file, sec, title, source, opts = {}) {
    const retry = opts && opts.retry ? opts.retry : '';
    const quiet = !!(opts && opts.quiet);   // 面板批量上传：成功提示由面板汇总，避免一串横幅
    let blob;
    try {
      blob = await imageFileToJpeg(file);
    } catch (err) {
      notePasteFailure(file, sec, title, source, err, retry === 'auto');
      return false;
    }
    try {
      const data = await uploadShotBlob(blob, sec, title);
      const atSec = data.sec != null ? Number(data.sec) : sec;
      shots.push({ sec: atSec, name: data.name, at: Date.now() });
      updateCamCount();
      persistSession();
      renderShotRows();
      lastFailedImage = null;       // 成功：清掉失败态，横幅重建时按钮自然消失
      pasteAutoRetried = false;
      const isUpload = source !== 'paste';
      const verb = isUpload ? '上传' : '粘贴';
      const okText = retry === 'auto'
        ? `服务已恢复，图片已自动重试成功，插入到 ${fmtMMSS(atSec)}`
        : retry === 'manual'
          ? `${verb}重试成功，插入到 ${fmtMMSS(atSec)}`
          : `${isUpload ? '已上传' : '已粘贴'}，插入到 ${fmtMMSS(atSec)}`;
      if (!quiet) showBanner(okText, { kind: 'success', autoHide: 3000 });
      flashEmotion('13', null, 1200);
      await backfillShotToDocs(data.name, atSec);   // 串行回填，避免多张图同时改同一个 md
      return true;
    } catch (err) {
      reportClientError('paste', err, retry ? 'retry-' + retry : 'shot');
      notePasteFailure(file, sec, title, source, err, retry === 'auto');
      return false;
    }
  }

  function handleImageFiles(files, source) {
    const imgs = imageFilesFrom(files);
    if (!imgs.length) return false;
    const sec = shotSeconds();
    const title = sessionTitle || defaultTitle();
    imgs.forEach((file) => {
      pastePending += 1;
      pasteQueue = pasteQueue
        .then(() => processImageFile(file, sec, title, source))
        .catch((err) => { reportClientError('paste', err, 'queue'); })
        .finally(() => { pastePending = Math.max(0, pastePending - 1); });
    });
    return true;
  }

  // Ctrl+V：输入框里照常粘贴文字，其它地方接图片
  document.addEventListener('paste', (e) => {
    const target = e.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const files = [];
    Array.from(dt.files || []).forEach((f) => files.push(f));
    if (!files.length) {
      Array.from(dt.items || []).forEach((it) => {
        if (it && it.kind === 'file' && /^image\//i.test(it.type || '')) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      });
    }
    if (!imageFilesFrom(files).length) return;
    e.preventDefault();
    handleImageFiles(files, 'paste');
  });

  // 拖进来：图片逐张处理；非图片不拦、也不发请求
  let dragDepth = 0;
  function dragHold(on) {
    if (on) document.body.classList.add('dragging-image');
    else document.body.classList.remove('dragging-image');
  }
  document.addEventListener('dragenter', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepth += 1;
    dragHold(true);
  });
  document.addEventListener('dragover', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'copy'; } catch (_) {}
    dragHold(true);
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dragHold(false);
  });
  document.addEventListener('drop', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth = 0;
    dragHold(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (!imageFilesFrom(files).length) return;   // 拖的不是图片：忽略
    handleImageFiles(files, 'drop');
  });

  initPasteHint();

  // ---------------------------------------------------------------- 手机图片面板（左侧 tab）
  // 三个入口（拖拽 / 选择图片 / Ctrl+V）都走 processImageFile：压缩 → /api/shot → 插入行。
  // 面板里的上传单独排队（串行），和粘贴队列互不干扰；面板开着也能继续 Ctrl+V。
  const btnPhoneImage = $('btnPhoneImage');
  const phonePanel = $('phonePanel');
  const phoneDrop = $('phoneDrop');
  const phoneInput = $('phoneInput');
  const phoneProgress = $('phoneProgress');
  const phoneProgressFill = $('phoneProgressFill');
  const phoneProgressText = $('phoneProgressText');
  const phoneQueue = [];
  let phoneRunning = false;
  let phoneTotal = 0;
  let phoneDone = 0;
  let phoneOk = 0;
  let phoneLastSec = 0;
  let phoneProgressTimer = null;

  function phonePanelOpen() {
    return !!phonePanel && !phonePanel.classList.contains('hidden');
  }

  // 面板可拖动：拖标题栏，位置记在本地（和拍书面板同一套手感）
  const PHONE_POS_KEY = 'lt:phonePanelPos';
  let phoneDragReady = false;

  function clampPhonePos(left, top) {
    const pad = 8;
    const w = phonePanel ? phonePanel.offsetWidth : 360;
    const h = phonePanel ? phonePanel.offsetHeight : 480;
    const maxLeft = Math.max(pad, window.innerWidth - w - pad);
    const maxTop = Math.max(pad, window.innerHeight - h - pad);
    return {
      left: Math.min(Math.max(pad, left), maxLeft),
      top: Math.min(Math.max(pad, top), maxTop),
    };
  }

  function applyPhonePos(left, top, remember) {
    if (!phonePanel) return;
    const pos = clampPhonePos(left, top);
    phonePanel.style.left = pos.left + 'px';
    phonePanel.style.top = pos.top + 'px';
    phonePanel.style.right = 'auto';
    phonePanel.style.bottom = 'auto';
    if (remember) {
      try { localStorage.setItem(PHONE_POS_KEY, JSON.stringify(pos)); } catch (_) {}
    }
  }

  function restorePhonePos() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(PHONE_POS_KEY) || 'null'); } catch (_) {}
    if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
      applyPhonePos(saved.left, saved.top, false);
    }
  }

  function initPhoneDrag() {
    if (!phonePanel || phoneDragReady) return;
    phoneDragReady = true;
    const handle = phonePanel.querySelector('.pp-head');
    if (!handle) return;
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = phonePanel.getBoundingClientRect();
      dragging = true;
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      applyPhonePos(rect.left, rect.top, false);
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });

    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyPhonePos(e.clientX - offsetX, e.clientY - offsetY, false);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const rect = phonePanel.getBoundingClientRect();
      applyPhonePos(rect.left, rect.top, true);
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      if (!phonePanel || phonePanel.classList.contains('hidden') || !phonePanel.style.left) return;
      const rect = phonePanel.getBoundingClientRect();
      applyPhonePos(rect.left, rect.top, false);
    });
  }

  // 缩略图网格：本会话的 shots（含拍板书 / 截图 / 手机图片），每张带 mm:ss 角标
  function renderPhoneThumbs() {
    const list = $('phoneThumbs');
    const count = $('phoneCount');
    if (count) count.textContent = `${shots.length} 张`;
    if (!list) return;
    list.innerHTML = '';
    const sorted = shots.filter((x) => x && x.name)
      .slice()
      .sort((a, b) => (Number(a.sec) || 0) - (Number(b.sec) || 0));
    list.classList.toggle('is-empty', !sorted.length);
    if (!sorted.length) {
      const empty = document.createElement('p');
      empty.className = 'pp-empty';
      empty.textContent = '还没有图片，传一张试试';
      list.appendChild(empty);
      return;
    }
    sorted.forEach((shot) => {
      const item = document.createElement('div');
      item.className = 'pp-thumb';
      item.dataset.name = shot.name;
      item.dataset.sec = String(shot.sec);
      const img = document.createElement('img');
      img.className = 'pp-thumb-img';
      img.loading = 'lazy';
      img.alt = `图片 ${fmtMMSS(Number(shot.sec) || 0)}`;
      img.title = '点开看大图';
      img.src = '/api/shot?name=' + encodeURIComponent(shot.name);
      img.addEventListener('click', () => {
        try { window.open(img.src, '_blank', 'noopener'); } catch (_) {}
      });
      const time = document.createElement('span');
      time.className = 'pp-thumb-time';
      time.textContent = fmtMMSS(Number(shot.sec) || 0);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'pp-thumb-del';
      del.title = '从本节课移除（原图保留在知识库）';
      del.setAttribute('aria-label', '从本节课移除这张图片');
      del.textContent = '×';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeShotFromSession(shot.name, shot.sec);
      });
      item.appendChild(img);
      item.appendChild(time);
      item.appendChild(del);
      list.appendChild(item);
    });
  }

  // 只从本节课的记录里移除：不删知识库原图，也不调后端的回填 / 删除接口
  function removeShotFromSession(name, sec) {
    if (!name) return false;
    let at = shots.findIndex((x) => x && x.name === name && Number(x.sec) === Number(sec));
    if (at < 0) at = shots.findIndex((x) => x && x.name === name);
    if (at < 0) return false;
    shots.splice(at, 1);
    persistSession();          // 下次保存转写稿自然不含这张
    renderShotRows();          // 页面上的图片行同步减一
    updateCamCount();          // 计数 + 缩略图列表一起刷新
    showBanner('已移除 1 张（原图保留在知识库）', { kind: 'info', autoHide: 3000 });
    return true;
  }

  // 上传进度：在拖拽区底部显示进度条 + 文案；ratio 省略时只显示文案
  function setPhoneProgress(text, isErr, ratio) {
    if (!phoneProgress) return;
    if (phoneProgressTimer) { clearTimeout(phoneProgressTimer); phoneProgressTimer = null; }
    if (phoneDrop) phoneDrop.classList.toggle('uploading', !!text);
    if (!text) {
      if (phoneProgressText) phoneProgressText.textContent = '';
      if (phoneProgressFill) phoneProgressFill.style.width = '0%';
      phoneProgress.classList.add('hidden');
      phoneProgress.classList.remove('err');
      return;
    }
    if (phoneProgressText) phoneProgressText.textContent = text;
    phoneProgress.classList.toggle('err', !!isErr);
    phoneProgress.classList.remove('hidden');
    if (phoneProgressFill) {
      const pct = typeof ratio === 'number' && isFinite(ratio)
        ? Math.round(Math.max(0, Math.min(1, ratio)) * 100)
        : 0;
      phoneProgressFill.style.width = pct + '%';
    }
  }

  function openPhonePanel() {
    if (!phonePanel) return;
    // 两个取画面的面板互斥：先把截图 / 拍板书收掉，避免叠在一起抢流
    if (screenShotOpen()) closeScreenShot();
    if (camPanel && !camPanel.classList.contains('hidden')) {
      camPanel.classList.add('hidden');
      closeCamera();
    }
    phonePanel.classList.remove('hidden');
    initPhoneDrag();
    restorePhonePos();        // 每次打开都回到上次的位置（视口变小会被夹回）
    renderPhoneThumbs();
    if (btnPhoneImage) btnPhoneImage.classList.add('on');
    if (!phoneRunning && !phoneQueue.length) setPhoneProgress('');
  }

  function closePhonePanel() {
    if (!phonePanel) return;
    phonePanel.classList.add('hidden');
    if (btnPhoneImage) btnPhoneImage.classList.remove('on');
    if (phoneDrop) phoneDrop.classList.remove('over');
  }

  async function pumpPhoneQueue() {
    if (phoneRunning) return;
    phoneRunning = true;
    try {
      while (phoneQueue.length) {
        const job = phoneQueue.shift();
        phoneDone += 1;
        phoneLastSec = job.sec;
        setPhoneProgress(`正在处理 ${phoneDone}/${phoneTotal}…`, false,
          phoneTotal ? (phoneDone - 1) / phoneTotal : 0);
        let ok = false;
        try {
          ok = await processImageFile(job.file, job.sec, job.title, 'phone', { quiet: true });
        } catch (err) {
          reportClientError('phone', err, 'queue');
        }
        if (ok) phoneOk += 1;
      }
      const failed = phoneTotal - phoneOk;
      const summary = failed
        ? `已上传 ${phoneOk} 张，${failed} 张没成功`
        : `已上传 ${phoneOk} 张，插入到 ${fmtMMSS(phoneLastSec)}`;
      setPhoneProgress(summary, failed > 0, 1);
      showBanner(`手机图片：${summary}`,
        failed && !phoneOk ? { kind: 'warning', sticky: true } : { kind: failed ? 'warning' : 'success' });
      // 面板内保留 3 秒结果，随后回到干净状态；下一批会重新覆盖
      phoneProgressTimer = setTimeout(() => {
        phoneProgressTimer = null;
        if (!phoneRunning && !phoneQueue.length) setPhoneProgress('');
      }, 3000);
    } finally {
      phoneRunning = false;
      phoneTotal = 0;
      phoneDone = 0;
      phoneOk = 0;
    }
  }

  function enqueuePhoneFiles(list) {
    const imgs = imageFilesFrom(list);
    if (!imgs.length) {
      if (list && list.length) setPhoneProgress('只支持图片文件（JPG / PNG / HEIC）', true);
      return 0;
    }
    if (!phoneRunning && !phoneQueue.length) {
      phoneTotal = 0;
      phoneDone = 0;
      phoneOk = 0;
    }
    const sec = shotSeconds();
    const title = sessionTitle || defaultTitle();
    imgs.forEach((file) => {
      phoneQueue.push({ file, sec, title });
      phoneTotal += 1;
    });
    setPhoneProgress(`准备上传 ${phoneTotal} 张…`, false, 0);
    pumpPhoneQueue();
    return imgs.length;
  }

  if (btnPhoneImage) {
    btnPhoneImage.addEventListener('click', () => {
      if (phonePanelOpen()) closePhonePanel();
      else openPhonePanel();
    });
  }
  const phoneCloseBtn = $('phoneClose');
  if (phoneCloseBtn) phoneCloseBtn.addEventListener('click', closePhonePanel);
  if (phonePanel) {
    // 面板内拦下拖拽，不让它冒到 document（全局拖拽是给主页面用的）
    phonePanel.addEventListener('dragenter', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
    });
    phonePanel.addEventListener('dragover', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      try { e.dataTransfer.dropEffect = 'copy'; } catch (_) {}
    });
    phonePanel.addEventListener('dragleave', (e) => { e.stopPropagation(); });
    phonePanel.addEventListener('drop', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (phoneDrop) phoneDrop.classList.remove('over');
      enqueuePhoneFiles(Array.from(e.dataTransfer.files || []));
    });
  }
  if (phoneDrop) {
    phoneDrop.addEventListener('dragenter', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      phoneDrop.classList.add('over');
    });
    phoneDrop.addEventListener('dragover', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      phoneDrop.classList.add('over');
    });
    phoneDrop.addEventListener('dragleave', () => phoneDrop.classList.remove('over'));
    phoneDrop.addEventListener('drop', (e) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      phoneDrop.classList.remove('over');
      enqueuePhoneFiles(Array.from(e.dataTransfer.files || []));
    });
    // 虚线区本身就是选图按钮：点一下弹文件选择
    phoneDrop.addEventListener('click', () => {
      if (!phoneInput) return;
      try { phoneInput.value = ''; } catch (_) {}
      phoneInput.click();
    });
    phoneDrop.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (phoneInput) phoneInput.click();
    });
  }
  if (phoneInput) {
    phoneInput.addEventListener('change', () => {
      const files = Array.from(phoneInput.files || []);
      enqueuePhoneFiles(files);
      try { phoneInput.value = ''; } catch (_) {}
    });
  }
  // Esc 关面板；不影响其它弹层（它们各自判断自己是否可见）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !phonePanelOpen()) return;
    e.preventDefault();
    closePhonePanel();
  });

  // ---------------------------------------------------------------- 往期笔记浮窗
  // 听课页左侧「旧笔记」：只读浏览 sessions/知识库里的往期笔记、讲稿、转写稿。
  // 列表和读取复用处理页的 /api/history、/api/doc；不提供编辑/保存/删除。
  const btnPastNotes = $('btnPastNotes');
  const pastNotesPanel = $('pastNotesPanel');
  const pastNotesList = $('pastNotesList');
  const pastNotesPreview = $('pastNotesPreview');
  const pastNotesPreviewBody = $('pastNotesPreviewBody');
  const pastNotesPreviewTitle = $('pastNotesPreviewTitle');
  const pastNotesSearch = $('pastNotesSearch');
  const pastNotesTabs = $('pastNotesTabs');
  const PAST_NOTES_KINDS = ['笔记', '讲稿', '转写稿'];
  let pastItems = [];
  let pastKind = '笔记';
  let pastQuery = '';
  let pastListToken = 0;
  let pastDocToken = 0;
  let pastPreviewPath = '';

  function pastPanelOpen() {
    return !!pastNotesPanel && !pastNotesPanel.classList.contains('hidden');
  }

  // 文件名 → 课程名：兼容 sessions 的「时间戳-课程-类型」和知识库的「类型-课程-日期-时间」
  function pastCourseName(item) {
    let name = String((item && item.name) || '').replace(/\.md$/i, '');
    name = name.replace(/^(?:课堂笔记|课堂原文|讲稿|转写稿)[-－]\s*/, '');
    name = name.replace(/^\d{8}-\d{6}-/, '');
    name = name.replace(/-(?:续录-)?(?:转写稿|课堂笔记|课堂原文|讲稿)$/, '');
    name = name.replace(/-\d{4}-\d{2}-\d{2}(?:-\d{2,4})?$/, '');
    name = name.replace(/-\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, '');
    name = name.replace(/\s+\d{8}$/, '');
    name = name.trim();
    return name || String((item && item.name) || '');
  }

  function pastDateText(mtime) {
    const d = new Date((Number(mtime) || 0) * 1000);
    if (isNaN(d.getTime())) return '';
    const p2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }

  function pastRowHtml(it) {
    return `<button class="past-row" type="button" data-path="${encodeURIComponent(it.path || '')}"`
      + ` data-kind="${escHtml(it.kind || '')}" data-where="${escHtml(it.where || '')}">`
      + `<span class="past-row-name">${escHtml(pastCourseName(it))}</span>`
      + `<span class="past-row-date">${escHtml(pastDateText(it.mtime))}</span></button>`;
  }

  function markPastRowOn() {
    if (!pastNotesList) return;
    pastNotesList.querySelectorAll('.past-row').forEach((row) => {
      const path = decodeURIComponent(row.dataset.path || '');
      row.classList.toggle('on', !!pastPreviewPath && path === pastPreviewPath);
    });
  }

  function renderPastList() {
    if (!pastNotesList) return;
    if (pastNotesTabs) {
      pastNotesTabs.querySelectorAll('button[data-kind]').forEach((b) => {
        const on = b.dataset.kind === pastKind;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    const q = pastQuery.trim().toLowerCase();
    const kindItems = pastItems.filter((it) => it && it.kind === pastKind);
    const rows = kindItems.filter((it) => !q || pastCourseName(it).toLowerCase().includes(q));
    if ($('pastNotesCount')) $('pastNotesCount').textContent = rows.length ? `${rows.length} 条` : '';
    if (!rows.length) {
      pastNotesList.innerHTML = kindItems.length
        ? '<p class="past-empty">没有匹配的课程</p>'
        : `<p class="past-empty">还没有往期的${escHtml(pastKind)}</p>`;
      return;
    }
    pastNotesList.innerHTML = rows.map(pastRowHtml).join('');
    markPastRowOn();
  }

  function showPastListView() {
    pastDocToken += 1;
    if (pastNotesList) pastNotesList.classList.remove('hidden');
    if (pastNotesPreview) pastNotesPreview.classList.add('hidden');
    markPastRowOn();
  }

  async function loadPastItems() {
    const token = ++pastListToken;
    if (pastNotesList) pastNotesList.innerHTML = '<p class="past-empty">加载中…</p>';
    if ($('pastNotesCount')) $('pastNotesCount').textContent = '';
    try {
      const res = await fetch('/api/history', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (token !== pastListToken) return;
      pastItems = (Array.isArray(data.items) ? data.items : [])
        .filter((it) => it && PAST_NOTES_KINDS.includes(it.kind))
        .sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0));
      renderPastList();
    } catch (err) {
      if (token !== pastListToken) return;
      if (pastNotesList) {
        pastNotesList.innerHTML = `<p class="past-empty">读不到往期文件：${escHtml(err.message || err)}</p>`;
      }
    }
  }

  async function openPastPreview(item) {
    if (!item || !item.path) return;
    const token = ++pastDocToken;
    pastPreviewPath = item.path;
    if (pastNotesList) pastNotesList.classList.add('hidden');
    if (pastNotesPreview) pastNotesPreview.classList.remove('hidden');
    if (pastNotesPreviewTitle) {
      pastNotesPreviewTitle.textContent = pastCourseName(item) + ' · ' + pastDateText(item.mtime);
    }
    if (pastNotesPreviewBody) pastNotesPreviewBody.innerHTML = '<p class="past-empty">加载中…</p>';
    try {
      const text = await readProcessDoc(item.path);
      if (token !== pastDocToken) return;
      const body = String(text || '').replace(/^\s*#\s+[^\n]+\r?\n/, '');
      if (pastNotesPreviewBody) {
        pastNotesPreviewBody.innerHTML = body.trim()
          ? mdToHtml(body, false)
          : '<p class="past-empty">（这份文件是空的）</p>';
        pastNotesPreviewBody.scrollTop = 0;
      }
    } catch (err) {
      if (token !== pastDocToken) return;
      if (pastNotesPreviewBody) {
        pastNotesPreviewBody.innerHTML = `<p class="past-empty">打不开：${escHtml(err.message || err)}</p>`;
      }
    }
  }

  async function openPastPanel() {
    if (!pastNotesPanel) return;
    pastNotesPanel.classList.remove('hidden');
    initPastNotesDrag();
    restorePastNotesPos();
    if (btnPastNotes) btnPastNotes.classList.add('on');
    pastQuery = '';
    if (pastNotesSearch) pastNotesSearch.value = '';
    pastPreviewPath = '';
    showPastListView();
    await loadPastItems();
  }

  function closePastPanel() {
    if (!pastNotesPanel) return;
    pastNotesPanel.classList.add('hidden');
    if (btnPastNotes) btnPastNotes.classList.remove('on');
    pastDocToken += 1;
  }

  // 拖头部移动 + localStorage 记住位置（和手机图片/拍板书面板同一套手感）
  const PAST_NOTES_POS_KEY = 'lt:pastNotesPanelPos';
  let pastDragReady = false;

  function clampPastNotesPos(left, top) {
    const pad = 8;
    const w = pastNotesPanel ? pastNotesPanel.offsetWidth : 380;
    const h = pastNotesPanel ? pastNotesPanel.offsetHeight : 520;
    const maxLeft = Math.max(pad, window.innerWidth - w - pad);
    const maxTop = Math.max(pad, window.innerHeight - h - pad);
    return {
      left: Math.min(Math.max(pad, left), maxLeft),
      top: Math.min(Math.max(pad, top), maxTop),
    };
  }

  function applyPastNotesPos(left, top, remember) {
    if (!pastNotesPanel) return;
    const pos = clampPastNotesPos(left, top);
    pastNotesPanel.style.left = pos.left + 'px';
    pastNotesPanel.style.top = pos.top + 'px';
    pastNotesPanel.style.right = 'auto';
    pastNotesPanel.style.bottom = 'auto';
    if (remember) {
      try { localStorage.setItem(PAST_NOTES_POS_KEY, JSON.stringify(pos)); } catch (_) {}
    }
  }

  function restorePastNotesPos() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(PAST_NOTES_POS_KEY) || 'null'); } catch (_) {}
    if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
      applyPastNotesPos(saved.left, saved.top, false);
    }
  }

  function initPastNotesDrag() {
    if (!pastNotesPanel || pastDragReady) return;
    pastDragReady = true;
    const handle = pastNotesPanel.querySelector('.pp-head');
    if (!handle) return;
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = pastNotesPanel.getBoundingClientRect();
      dragging = true;
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      applyPastNotesPos(rect.left, rect.top, false);
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });

    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyPastNotesPos(e.clientX - offsetX, e.clientY - offsetY, false);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const rect = pastNotesPanel.getBoundingClientRect();
      applyPastNotesPos(rect.left, rect.top, true);
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      if (!pastNotesPanel || pastNotesPanel.classList.contains('hidden') || !pastNotesPanel.style.left) return;
      const rect = pastNotesPanel.getBoundingClientRect();
      applyPastNotesPos(rect.left, rect.top, false);
    });
  }

  if (btnPastNotes) {
    btnPastNotes.addEventListener('click', () => {
      if (pastPanelOpen()) closePastPanel();
      else openPastPanel();
    });
  }
  if ($('pastNotesClose')) $('pastNotesClose').addEventListener('click', closePastPanel);
  if ($('pastNotesBack')) {
    $('pastNotesBack').addEventListener('click', () => {
      showPastListView();
      if (pastNotesList) pastNotesList.classList.remove('hidden');
    });
  }
  if (pastNotesTabs) {
    pastNotesTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-kind]');
      if (!btn) return;
      const kind = btn.dataset.kind;
      if (!PAST_NOTES_KINDS.includes(kind) || kind === pastKind) return;
      pastKind = kind;
      showPastListView();
      renderPastList();
    });
  }
  if (pastNotesSearch) {
    pastNotesSearch.addEventListener('input', () => {
      pastQuery = pastNotesSearch.value || '';
      showPastListView();
      renderPastList();
    });
  }
  if (pastNotesList) {
    pastNotesList.addEventListener('click', (e) => {
      const row = e.target.closest('.past-row');
      if (!row) return;
      const path = decodeURIComponent(row.dataset.path || '');
      const item = pastItems.find((it) => it && it.path === path) || { path, name: '', mtime: 0 };
      openPastPreview(item);
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !pastPanelOpen()) return;
    e.preventDefault();
    closePastPanel();
  });

  // ---------------------------------------------------------------- 错误上报
  // 浏览器里的异常直接写到服务端 logs/client.log，事后不用再靠截图。
  // 节流：同类事件 30 秒最多 1 条；所有事件合计每分钟最多 30 条。
  const ERR_SENT = new Map();
  const CLIENT_LOG_WINDOW_MS = 60000;
  const CLIENT_LOG_MAX_PER_MIN = 30;
  const CLIENT_LOG_SAME_MS = 30000;
  let clientLogTimes = [];

  function reportClientError(kind, err, ctx) {
    try {
      const now = Date.now();
      clientLogTimes = clientLogTimes.filter((t) => now - t < CLIENT_LOG_WINDOW_MS);
      if (clientLogTimes.length >= CLIENT_LOG_MAX_PER_MIN) return;
      const msg = String((err && err.message) || err || '').slice(0, 300);
      if (!msg) return;
      const key = kind + '|' + msg.slice(0, 120);
      if (now - (ERR_SENT.get(key) || 0) < CLIENT_LOG_SAME_MS) return;
      ERR_SENT.set(key, now);
      if (ERR_SENT.size > 80) {
        for (const [k, t] of ERR_SENT) {
          if (now - t > 300000) ERR_SENT.delete(k);
        }
      }
      clientLogTimes.push(now);
      const body = JSON.stringify({
        kind,
        message: msg,
        stack: String((err && err.stack) || '').slice(0, 2000),
        mode,
        stored: stored.length,
        inflight,
        serverDown: !!serverDown,
        recoverConcurrency,
        pingMs: lastPingMs,
        view: typeof currentView === 'string' ? currentView : '-',
        running: !!running,
        segments: segments.length,
        url: location.href,
        ua: navigator.userAgent.slice(0, 120),
        ctx: ctx || '',
      });
      fetch('/api/client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    } catch (_) { /* 上报本身不能出事 */ }
  }

  window.addEventListener('error', (e) => {
    reportClientError('error', e.error || e.message, `src=${(e.filename || '').split('/').pop()}:${e.lineno}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportClientError('rejection', e.reason, '');
  });

  // ---------------------------------------------------------------- 进度与连接状态
  const gpBox = $('globalProgress');
  const gpFill = $('globalProgressFill');
  const gpLabel = $('globalProgressLabel');
  const gpTime = $('globalProgressTime');
  const serverAlert = $('serverAlert');
  const serverAlertText = $('serverAlertText');
  const btnServerReload = $('btnServerReload');

  const SERVER_PING_OK_MS = 3000;      // 服务正常：3 秒一次
  const SERVER_PING_DOWN_MS = 2500;    // 一次失败后先等 2.5 秒再试，别一秒一打
  const SERVER_PING_TIMEOUT_MS = 8000; // 单次探活最多等 8 秒（原来 2.5 秒，是误判大户）
  const SERVER_PING_TIMEOUT_DOWN_MS = 12000; // 已判定断开：放宽到 12 秒
  const SERVER_DOWN_BACKOFF_MS = [2000, 5000, 10000]; // 断线后 2s → 5s → 10s 封顶
  let serverDownAt = 0;
  let serverDownLong = false;
  let serverPingTimer = null;
  let serverPingBusy = false;
  let healthDelay = SERVER_PING_OK_MS;
  let downBackoffStep = 0;
  let serverLostAbortTimer = null;

  // 进度条状态：不确定进度（0-100 未知）+ 已用时间，让人看得出还在动
  const gpState = { pct: null, text: '', indet: true, t0: 0, ticker: null };

  function renderProgress() {
    if (!gpBox) return;
    const sec = gpState.t0 ? Math.round((Date.now() - gpState.t0) / 1000) : 0;
    if (gpLabel) gpLabel.textContent = gpState.text || '正在整理';
    if (gpTime) gpTime.textContent = sec >= 2 ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : '';
    gpBox.classList.toggle('indeterminate', gpState.indet);
    if (gpTime && !gpState.indet) gpTime.textContent = `${Math.round(gpState.pct)}% · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    if (!gpState.indet && gpFill) gpFill.style.width = Math.max(2, Math.min(100, gpState.pct)) + '%';
  }

  function tickProgress() {
    if (gpState.ticker) return;
    gpState.ticker = setInterval(renderProgress, 1000);
  }

  function stopProgressTicker() {
    if (gpState.ticker) {
      clearInterval(gpState.ticker);
      gpState.ticker = null;
    }
  }

  function beginProgress(text) {
    gpState.text = text || '正在整理';
    gpState.pct = null;
    gpState.indet = true;
    gpState.t0 = Date.now();
    if (gpBox) gpBox.classList.remove('hidden');
    tickProgress();
    renderProgress();
  }

  function updateProgress(pct, text) {
    if (text) gpState.text = text;
    if (pct != null) {
      gpState.pct = pct;
      gpState.indet = false;
    }
    if (!gpState.t0) gpState.t0 = Date.now();
    if (gpBox) gpBox.classList.remove('hidden');
    tickProgress();
    renderProgress();
  }

  function finishProgress(text) {
    if (gpBox) gpBox.classList.remove('hidden');
    gpState.text = text || '整理完成';
    gpState.pct = 100;
    gpState.indet = false;
    renderProgress();
    stopProgressTicker();
    setTimeout(() => { if (gpBox) gpBox.classList.add('hidden'); }, 1600);
  }

  function clearGlobalProgress() {
    stopProgressTicker();
    gpState.t0 = 0;
    gpState.pct = null;
    if (gpBox) {
      gpBox.classList.add('hidden');
      gpBox.classList.remove('indeterminate');
    }
  }

  function showServerAlert(text, kind) {
    if (!serverAlert) return;
    serverAlert.classList.remove('hidden', 'recovered', 'failed');
    if (kind) serverAlert.classList.add(kind);
    if (serverAlertText) serverAlertText.textContent = text;
    if (btnServerReload) btnServerReload.classList.toggle('hidden', kind !== 'failed');
  }

  function hideServerAlert() {
    if (serverAlert) serverAlert.classList.add('hidden');
  }

  // ---------------------------------------------------------------- 生命周期
  // 「打开软件 = 起服务，点停止/关窗口 = 全停」：前端只管按钮、状态和关窗通知

  function setServiceStopped(on, msg) {
    serviceStopped = !!on;
    document.body.classList.toggle('service-stopped', serviceStopped);
    ['btnMain', 'btnPause', 'btnNotes', 'btnCopy',
      'btnDraftOrganize', 'btnDraftContinue', 'btnBackfill', 'btnRecover', 'btnOrphans'].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = serviceStopped;
    });
    if (serviceStopped) {
      showServerAlert(msg || '服务已停止，可以关闭窗口', 'failed');
      showBanner(msg || '服务已停止，可以关闭窗口', { kind: 'error', sticky: true });
      if (btnServerReload) btnServerReload.classList.add('hidden');   // 服务回来会自己恢复，不用手动刷新
    } else {
      hideServerAlert();
      if (msg) showBanner(msg, { kind: 'success' });
      syncNotesButton();
    }
  }

  let lifecycleTimer = null;
  let lifecycleUnsupported = false;

  async function checkLifecycle() {
    if (lifecycleUnsupported || serverDown) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch('/api/lifecycle', { signal: ctrl.signal, cache: 'no-store' });
      if (res.status === 404 || res.status === 501) { lifecycleUnsupported = true; return null; }
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || data.managed === false) return null;
      // 后端可能在重启后残留旧的 stop.flag：只要进程还活着且没在退出（exiting=false），
      // 就说明这是上一轮的停止标记，按「服务可用」处理，避免把活服务锁死。
      const staleFlag = !!data.stop_flag && data.exiting === false;
      const stopping = !!data.stop_flag && !staleFlag;
      if (stopping) {
        if (!serviceStopped) setServiceStopped(true, '服务已停止，可以关闭窗口');
      } else if (serviceStopped) {
        setServiceStopped(false, '服务已恢复，可以继续使用。');
      }
      return data;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function startLifecycleWatch() {
    if (lifecycleTimer) return;
    lifecycleTimer = setInterval(() => { if (!document.hidden) checkLifecycle(); }, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkLifecycle(); });
    checkLifecycle();
  }

  // 关窗通知在 pagehide 里处理：录音中只发 record on=0，不录音且非 bfcache 才发 /api/client-closed。
  // 这里只负责从 bfcache 回来/正常加载后重新查一次生命周期，刷新页面状态。
  window.addEventListener('pageshow', () => {
    checkLifecycle();
  });

  async function shutdownService() {
    if (!window.confirm('停止后录音和整理都会中断，确定吗？')) return;
    const btn = $('btnShutdown');
    if (btn) btn.disabled = true;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      let res;
      try {
        res = await fetch('/api/shutdown', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      let data = {};
      try { data = await res.json(); } catch (_) {}
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || (res.status === 404 ? '这台服务还不支持停止（接口没上线）' : `HTTP ${res.status}`));
      }
      setServiceStopped(true, '服务已停止，可以关闭窗口');
      setTimeout(() => { try { window.close(); } catch (_) {} }, 300);
    } catch (err) {
      if (btn) btn.disabled = false;
      const why = err && err.name === 'AbortError' ? '服务没有响应' : String((err && err.message) || err);
      showBanner(`停止服务失败：${why}。可以关掉窗口或结束进程再重开。`, { kind: 'error', sticky: true });
      notice(`停止服务失败：${why}`, '', 12000);
    }
  }

  // 轻量探活：只看本地服务，不调用外部接口
  async function pingServer(timeoutMs = SERVER_PING_TIMEOUT_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = Date.now();
    try {
      const res = await fetch('/api/ping', { signal: ctrl.signal, cache: 'no-store' });
      lastPingMs = Date.now() - t0;
      if (!res.ok) reportClientError('ping', new Error(`HTTP ${res.status}`), `ping ${timeoutMs}ms`);
      return res.ok;
    } catch (err) {
      lastPingMs = Date.now() - t0;
      reportClientError('ping', err, `ping ${timeoutMs}ms`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForServer(maxMs = 60000) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (await pingServer()) return true;
      await new Promise((r) => setTimeout(r, 1200));
    }
    return false;
  }

  // 服务断开时把正在飞的请求全部掐掉：它们已经不可能成功，留着只会堵队列
  function abortActiveUploads() {
    uploadEpoch += 1;
    inflight = 0;
    fireQueue.forEach((it) => {
      if (it.state === 'uploading') {
        it.state = 'queued';
        try { it.ctrl && it.ctrl.abort(); } catch (_) {}
      }
    });
    updateModeChip();
  }

  function onServerLost() {
    serverDown = true;
    serverOkSince = 0;
    serverDownAt = Date.now();
    serverDownLong = false;
    downBackoffStep = 0;
    healthDelay = SERVER_DOWN_BACKOFF_MS[0];
    showServerAlert(serviceStopped ? '服务已停止，可以关闭窗口' : '暂时无法连接本地服务，正在自动重连…',
      serviceStopped ? 'failed' : '');
    if (serviceStopped && btnServerReload) btnServerReload.classList.add('hidden');
    // 不立刻掐在飞的上传：服务可能只是卡一下，立刻 abort 会逼同一段重传。
    // 等 15 秒还没恢复再清理；这期间已经传完的段会正常落页。
    if (serverLostAbortTimer) clearTimeout(serverLostAbortTimer);
    serverLostAbortTimer = setTimeout(() => {
      serverLostAbortTimer = null;
      if (serverDown) abortActiveUploads();
    }, 15000);
    if (pendingFinish) {
      updateJob(pendingFinish.job, { detail: '服务断开，等恢复后继续收尾…' });
    }
    reportClientError('server-down', new Error('本地服务已断开'), `streak=${pingFailStreak} pingMs=${lastPingMs}`);
  }

  function onServerUp() {
    const wasDown = serverDown;
    serverDown = false;
    serverDownLong = false;
    downBackoffStep = 0;
    pingFailStreak = 0;
    healthDelay = SERVER_PING_OK_MS;
    if (serverLostAbortTimer) {
      clearTimeout(serverLostAbortTimer);
      serverLostAbortTimer = null;
    }
    serverOkSince = Date.now();
    failStreak = 0;               // 服务回来了，旧的失败计数清零，避免一次抖动就再次降级
    // 服务刚回来：deferred 的存盘从这一刻起算「连续正常 10 秒」再自动补
    autoRecoverFails = 0;
    autoRecoverNextAt = Date.now() + AUTO_RECOVER_GRACE_MS;
    if (serviceStopped) setServiceStopped(false, '服务已恢复，可以继续使用。');
    retryDeferredUploads();
    if (!wasDown) { checkLifecycle(); return; }
    reportClientError('server-up', new Error('本地服务已恢复'),
      `downMs=${serverDownAt ? Date.now() - serverDownAt : 0}`);
    // 重置卡住的 inflight；旧请求的 finally 会因为 epoch 对不上而自动跳过
    uploadEpoch += 1;
    inflight = 0;
    const waiting = fireQueue.filter((it) => it.state !== 'done' && it.state !== 'failed');
    waiting.forEach((it) => { if (it.state !== 'done') it.state = 'queued'; });
    waiting.sort((a, b) => (a.seq - b.seq) || (a.uid - b.uid));
    if (waiting.length) {
      recoveryBusy = true;
      showServerAlert(`服务已恢复，正在补传 ${waiting.length} 段`, 'recovered');
      showBanner(`服务已恢复，正在补传 ${waiting.length} 段…`, { kind: 'success' });
    } else if (mode === 'deferred' && stored.length) {
      showServerAlert('服务已恢复', 'recovered');
      showBanner(`服务已恢复，10 秒后自动补识别 ${stored.length} 段…`, { kind: 'info' });
    } else {
      showServerAlert('服务已恢复', 'recovered');
      showBanner('服务已恢复，可以继续使用。', { kind: 'success' });
    }
    updateModeChip();
    updateRecoverBtn();
    pump();
    setTimeout(() => { if (!serverDown && !serviceStopped) hideServerAlert(); }, waiting.length ? 6000 : 2600);
    afterUploadSettled();
    autoRetryFailedImageOnServerUp();   // 服务回来：上次没传上去的图自动补试一次
    checkLifecycle();
  }

  function startServerWatch() {
    if (serverPingTimer) return;
    healthDelay = SERVER_PING_OK_MS;
    const tick = async () => {
      if (serverPingBusy) {
        serverPingTimer = setTimeout(tick, healthDelay);
        return;
      }
      serverPingBusy = true;
      let ok = false;
      const timeout = serverDown ? SERVER_PING_TIMEOUT_DOWN_MS : SERVER_PING_TIMEOUT_MS;
      try { ok = await pingServer(timeout); } finally { serverPingBusy = false; }
      if (ok) {
        pingFailStreak = 0;
        downBackoffStep = 0;
        if (!serverOkSince) serverOkSince = Date.now();
        if (serverDown) onServerUp();
        else healthDelay = SERVER_PING_OK_MS;
      } else {
        pingFailStreak += 1;
        serverOkSince = 0;
        if (!serverDown) {
          healthDelay = SERVER_PING_DOWN_MS;
          // 连续三次探活失败才报断开：单次抖动、页面刚醒过来不算
          if (pingFailStreak >= 3) onServerLost();
        } else {
          downBackoffStep = Math.min(downBackoffStep + 1, SERVER_DOWN_BACKOFF_MS.length - 1);
          healthDelay = SERVER_DOWN_BACKOFF_MS[downBackoffStep];
          if (!serverDownLong && Date.now() - serverDownAt > 45000) {
            serverDownLong = true;
            showServerAlert(serviceStopped
              ? '服务已停止，可以关闭窗口'
              : '本地服务仍未响应，正在重连；若窗口已退出，请重新启动程序', 'failed');
            if (serviceStopped && btnServerReload) btnServerReload.classList.add('hidden');
          }
        }
      }
      serverPingTimer = setTimeout(tick, healthDelay);
    };
    serverPingTimer = setTimeout(tick, 500);
  }

  if (btnServerReload) {
    btnServerReload.addEventListener('click', () => location.reload());
  }

  // 把服务端阶段换算成 0-100，用于进度条
  function progressPct(d) {
    if (!d) return null;
    if (d.stage === 'done') return 100;
    if (d.stage === 'error') return null;
    if (d.stage === 'save') return 96;
    if (d.stage === 'notes') return 90;
    if (d.stage === 'article') {
      const total = Number(d.total) || 0;
      const done = Number(d.done) || 0;
      // 分块整理才算得出百分比，单次调用就保持不确定进度
      return total > 1 ? 8 + (done / total) * 78 : null;
    }
    return null;
  }

  // 带重试的 POST：服务重启/网络抖动时多试几次，别一次失败就判死
  async function postJsonRetry(url, payload, tries = 3, gap = 2000) {
    let lastErr = null;
    for (let i = 0; i < tries; i += 1) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && !data.error) return { ok: true, data };
        lastErr = new Error(data.error || `HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500) return { ok: false, error: lastErr };
      } catch (err) {
        lastErr = err;
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, gap * (i + 1)));
    }
    return { ok: false, error: lastErr };
  }

  // ---------------------------------------------------------------- 处理页
  // 三栏：左边选文件，中间读，右边章节导航

  let currentDocPath = '';

  const KIND_CLASS = { '笔记': 'k笔记', '讲稿': 'k讲稿', '转写稿': 'k转写稿' };

  function docKindOf(path, name) {
    const n = (name || String(path || '').split(/[\\/]/).pop() || '').replace(/\.md$/i, '');
    if (/-转写稿(?:-\d+)?$/.test(n)) return '转写稿';
    if (/课堂笔记/.test(n)) return '笔记';
    if (/课堂原文|讲稿/.test(n)) return '讲稿';
    if (/转写稿|^\d{8}-\d{6}-/.test(n)) return '转写稿';
    return '笔记';
  }

  const DOC_CLOCK = String.raw`\d{1,3}:[0-5]\d(?::[0-5]\d)?`;
  const DOC_RANGE = String.raw`\s*[-–—~～至]\s*`;
  const DOC_STAMP = new RegExp(String.raw`(?<!\[)\[(${DOC_CLOCK})(?:${DOC_RANGE}(${DOC_CLOCK}|[0-5]\d))?\](?:${DOC_RANGE}\[(${DOC_CLOCK})\])?(?!\])`, 'g');
  const DOC_STAMP_START = new RegExp('^' + DOC_STAMP.source);
  let docController;
  let docHighlightTimer;

  function createDocBody(text, kind) {
    const body = document.createElement('div');
    body.className = 'jp-doc-body';
    body.innerHTML = mdToHtml(text.replace(/^\s*#\s+[^\n]+\r?\n/, ''), false);

    if (kind === '转写稿') {
      const timeline = [...body.children].find((el) =>
        el.tagName === 'H3' && /^转写原文(?:\s|[（(]|$)/.test(el.textContent.trim()));
      let inTimeline = !timeline;
      for (const el of body.children) {
        if (/^H[23]$/.test(el.tagName)) {
          if (el === timeline) inTimeline = true;
          else if (timeline || /^纯文本(?:\s|[（(]|$)/.test(el.textContent.trim())) inTimeline = false;
        }
        const stamp = inTimeline && el.tagName === 'P' && DOC_STAMP_START.exec(el.textContent);
        if (!stamp) continue;
        const start = timeToSec(stamp[1]);
        const endCode = stamp[2] || stamp[3] || stamp[1];
        const end = timeToSec(endCode.includes(':') ? endCode : stamp[1].replace(/\d{2}$/, endCode));
        el.dataset.docStart = start;
        el.dataset.docEnd = Math.max(start, end);
      }
    }

    // 只处理渲染后的可见文字，保留批注、代码、链接和图片属性。
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest('pre, code, a, button')) continue;
      if (kind === '转写稿' && !node.parentElement.closest('[data-doc-start]')) continue;
      nodes.push(node);
    }
    for (const node of nodes) {
      const fragment = document.createDocumentFragment();
      let at = 0;
      for (const stamp of node.data.matchAll(DOC_STAMP)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ts-jump';
        button.dataset.t = stamp[1];
        button.textContent = stamp[0].slice(1, -1);
        if (stamp.index > at) fragment.append(node.data.slice(at, stamp.index));
        fragment.append(button);
        at = stamp.index + stamp[0].length;
      }
      if (!at) continue;
      if (at < node.length) fragment.append(node.data.slice(at));
      node.replaceWith(fragment);
    }
    return body;
  }

  function renderRightNav(body, kind) {
    const box = $('jpRight');
    if (!box) return;
    const heads = [...body.querySelectorAll('h3')];
    const overview = heads.find((el) => el.textContent.trim() === '章节速览');
    const timeButton = (el, label = '', row = '') =>
      `<button type="button" data-t="${el.dataset.t}" ${row}><b>${escHtml(el.textContent)}</b>${escHtml(label)}</button>`;
    let times = [];
    if (kind === '转写稿') {
      const rows = [...body.querySelectorAll('[data-doc-start]')].map((row, index) => ({
        anchor: row.firstChild,
        index,
      })).filter(({ anchor }) => anchor?.classList?.contains('ts-jump'));
      const count = Math.min(12, rows.length);
      times = Array.from({ length: count }, (_, i) => {
        const { anchor, index } = rows[count === 1 ? 0 : Math.round(i * (rows.length - 1) / (count - 1))];
        return timeButton(anchor, '', `data-doc-row="${index}"`);
      });
    } else if (overview) {
      for (let el = overview.nextElementSibling; el && !el.matches('h2, h3'); el = el.nextElementSibling) {
        for (const item of el.querySelectorAll('li')) {
          const anchor = item.firstChild;
          if (anchor?.classList?.contains('ts-jump')) {
            times.push(timeButton(anchor, item.textContent.slice(anchor.textContent.length).trim()));
          }
        }
      }
    } else if (kind === '讲稿') {
      times = [...body.querySelectorAll('h3 .ts-jump, p > .ts-jump:first-child')]
        .slice(0, 12).map((anchor) => timeButton(anchor));
    }

    const headings = kind === '转写稿' ? [] : heads.map((head, i) => {
      const title = head.textContent.trim();
      return /^(章节速览|摘要)$/.test(title) ? '' :
        `<button type="button" data-head="${i}">${escHtml(title)}</button>`;
    }).filter(Boolean);
    box.innerHTML = (times.length ? `<h4>${overview ? '章节速览' : '时间锚点'}</h4>` + times.join('') : '')
      + (headings.length ? '<h4>小标题</h4>' + headings.join('') : '');
    if (!times.length && !headings.length) {
      box.innerHTML = '<div class="nav-empty">暂无可定位的时间或小标题</div>';
    }
  }

  function highlightDocTarget(el, block) {
    const pane = $('jpMain');
    pane.querySelector('.flash')?.classList.remove('flash');
    clearTimeout(docHighlightTimer);
    el.tabIndex = -1;
    el.classList.add('flash');
    el.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const rect = el.getBoundingClientRect();
    const headerBottom = pane.querySelector('.jp-doc-head').getBoundingClientRect().bottom;
    const visibleHeight = pane.getBoundingClientRect().bottom - headerBottom;
    const offset = block === 'center' ? Math.max(12, (visibleHeight - rect.height) / 2) : 12;
    pane.scrollTo({ top: pane.scrollTop + rect.top - headerBottom - offset,
      behavior: reducedMotion ? 'instant' : 'smooth' });
    docHighlightTimer = setTimeout(() => el.classList.remove('flash'), 1800);
  }

  function docStatus(message) {
    const status = $('jpMain')?.querySelector('.jp-doc-status');
    if (status) status.textContent = message;
  }

  function findTranscriptRow(body, time) {
    const target = timeToSec(time);
    const rows = [...body.querySelectorAll('[data-doc-start]')];
    const exact = rows.filter((row) => Number(row.dataset.docStart) === target);
    const matches = exact.length ? exact : rows.filter((row) =>
      target > Number(row.dataset.docStart) && target <= Number(row.dataset.docEnd));
    if (matches.length === 1) return matches[0];
    throw new Error(matches.length ? `转写稿有多个 ${time} 对应段落，请在转写稿里确认。` :
      `转写稿里找不到 ${time} 对应的段落。`);
  }

  const NO_TRANSCRIPT_SOURCE = '找不到对应的转写稿，请先打开相应转写稿。';
  const AMBIGUOUS_TRANSCRIPT_SOURCE = '有多个可能的转写稿，请先打开相应转写稿。';

  async function resolveTranscriptSource(path, signal) {
    const res = await fetch('/api/transcript-source?path=' + encodeURIComponent(path), { signal });
    if (res.status === 409) throw new Error(AMBIGUOUS_TRANSCRIPT_SOURCE);
    if (res.ok) {
      const data = await res.json();
      if (typeof data.path === 'string' && data.path && data.path !== path) return data.path;
      throw new Error(NO_TRANSCRIPT_SOURCE);
    }
    if (res.status !== 404) throw new Error('暂时无法确认转写稿来源，请先打开相应转写稿。');
    const missing = await res.json().catch(() => ({}));
    if (missing?.error === '找不到指定的 Markdown 文件') throw new Error(NO_TRANSCRIPT_SOURCE);

    // 老版本用会话和已完成任务按完整路径反查。
    const candidates = new Set();
    const records = Object.entries(loadDocPathMap()).filter(([key]) => key.startsWith('s:'))
      .map(([, entry]) => entry).concat(jobs.filter((job) => job?.status === 'done'));
    for (const entry of records) {
      if (entry && (entry.notes === path || entry.article === path) && typeof entry.transcript === 'string'
          && entry.transcript && entry.transcript !== path) {
        candidates.add(entry.transcript);
      }
    }
    if (candidates.size > 1) throw new Error(AMBIGUOUS_TRANSCRIPT_SOURCE);
    const [source] = candidates;
    if (!source) throw new Error(NO_TRANSCRIPT_SOURCE);
    // /api/doc 会按文件名回退。旧路径须先出现在服务端当前文件列表中。
    const history = await fetch('/api/history', { signal });
    if (!history.ok) throw new Error(NO_TRANSCRIPT_SOURCE);
    const { items } = await history.json();
    if (!Array.isArray(items) || !items.some((item) => item.path === source && item.kind === '转写稿')) {
      throw new Error(NO_TRANSCRIPT_SOURCE);
    }
    return source;
  }

  async function readProcessDoc(path, signal) {
    const res = await fetch('/api/doc?path=' + encodeURIComponent(path), { signal });
    const data = await res.json();
    if (!res.ok || data.error || typeof data.text !== 'string') throw new Error(data.error || `HTTP ${res.status}`);
    return data.text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  }

  function startDocRequest() {
    docController?.abort();
    docController = new AbortController();
    return docController.signal;
  }

  async function jumpToDocTime(button) {
    const path = currentDocPath;
    const body = $('jpMain')?.querySelector('.jp-doc-body');
    if (!path || !body || currentView !== 'jobs') return;
    const signal = startDocRequest();
    const time = button.dataset.t;
    docStatus('');
    try {
      if (docKindOf(path) === '转写稿') {
        const row = (button === button.closest('[data-doc-start]')?.firstChild && button.parentElement)
          || (button.dataset.docRow !== undefined && body.querySelectorAll('[data-doc-start]')[Number(button.dataset.docRow)])
          || findTranscriptRow(body, time);
        highlightDocTarget(row, 'center');
        return;
      }

      docStatus('正在查找对应的转写稿…');
      const source = await resolveTranscriptSource(path, signal);
      if (signal.aborted) return;
      if (docKindOf(source) !== '转写稿') throw new Error(NO_TRANSCRIPT_SOURCE);
      const text = await readProcessDoc(source, signal).catch(() => { throw new Error(NO_TRANSCRIPT_SOURCE); });
      if (signal.aborted) return;
      const nextBody = createDocBody(text, '转写稿');
      const target = findTranscriptRow(nextBody, time);
      showProcessDoc(source, text, '转写稿', nextBody);
      highlightDocTarget(target, 'center');
    } catch (err) {
      if (!signal.aborted) docStatus(err.message || NO_TRANSCRIPT_SOURCE);
    }
  }

  function renderDocPane(path, text, kind, body) {
    const pane = $('jpMain');
    if (!pane) return;
    const name = String(path || '').split(/[\\/]/).pop() || '';
    const rawTitle = (/^#\s+(.+)$/m.exec(text) || [])[1] || name.replace(/\.md$/i, '');
    const title = rawTitle
      .replace(/^课堂(笔记|原文)-/, '')
      .replace(/-\d{4}-\d{2}-\d{2}-\d{4}$/, '')
      .trim() || rawTitle;
    const chars = text.replace(/\s/g, '').length;
    const isTranscript = kind === '转写稿';

    pane.innerHTML = '<div class="jp-doc-head">'
      + `<h2 class="jp-doc-title">${escHtml(title)}</h2>`
      + '<div class="jp-doc-meta">'
      + `<span class="fk ${KIND_CLASS[kind] || ''}">${kind}</span>`
      + `<span>${chars.toLocaleString('zh-CN')} 字</span>`
      + `<span>${escHtml(name)}</span>`
      + '</div>'
      + '<div class="jp-doc-actions">'
      + (isTranscript ? '<button class="primary" id="jpRegen">重新整理成笔记</button>' : '')
      + '<button data-dl="docx">Word</button><button data-dl="html">HTML</button>'
      + '</div>'
      + '<div class="jp-doc-status" role="status"></div>'
      + '</div>';
    pane.append(body);

    const regen = $('jpRegen');
    if (regen) regen.addEventListener('click', () => startRegen(path, regen));
    pane.querySelectorAll('[data-dl]').forEach((btn) => {
      btn.addEventListener('click', () => exportDoc(btn.dataset.dl, path));
    });
    pane.scrollTop = 0;
  }

  function syncSelectedFile() {
    const active = encodeURIComponent(currentDocPath);
    document.querySelectorAll('#histList .file-row').forEach((row) => {
      row.classList.toggle('is-on', row.dataset.path === active);
    });
  }

  function showProcessDoc(path, text, kind, body) {
    currentDocPath = path;
    docText = text;
    regenSource = kind === '转写稿' ? 'doc' : '';
    renderDocPane(path, text, kind, body);
    renderRightNav(body, kind);
    syncSelectedFile();
  }

  for (const pane of [$('jpMain'), $('jpRight')]) {
    pane?.addEventListener('click', (e) => {
      const head = e.target.closest('button[data-head]');
      if (head) {
        const heading = $('jpMain').querySelectorAll('.jp-doc-body h3')[Number(head.dataset.head)];
        if (heading) {
          startDocRequest();
          docStatus('');
          highlightDocTarget(heading, 'start');
        }
        return;
      }
      const stamp = e.target.closest('button[data-t]');
      if (stamp) jumpToDocTime(stamp);
    });
  }

  async function selectFile(path) {
    const kind = docKindOf(path);
    const pane = $('jpMain');
    const signal = startDocRequest();
    if (currentDocPath) docStatus('加载中…');
    else if (pane) pane.innerHTML = '<div class="jp-empty"><p>加载中…</p></div>';
    try {
      const text = await readProcessDoc(path, signal);
      if (signal.aborted) return;
      showProcessDoc(path, text, kind, createDocBody(text, kind));
    } catch (err) {
      if (signal.aborted) return;
      if (currentDocPath) docStatus('打不开：' + err.message);
      else if (pane) pane.innerHTML = `<div class="jp-empty"><p>打不开：${escHtml(err.message)}</p></div>`;
    }
  }

  // 从列表/气泡/任务卡片打开文档：统一切到处理页
  function openDoc(path) {
    const panel = $('jobsPanel');
    if (!panel || panel.classList.contains('hidden')) setView('jobs');
    return selectFile(path);
  }

  if (elConnAsr) elConnAsr.addEventListener('click', checkHealth);
  if (elConnNotes) elConnNotes.addEventListener('click', checkHealth);

  // ---------------- 首次配置向导 ----------------
  const SETUP_HINT = 'KEY 和存储位置之后都能在「设置」里改。';

  function fieldValue(id) {
    const el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function setSetupHint(msg, isError) {
    const hint = $('setupHint');
    if (!hint) return;
    hint.textContent = msg;
    hint.classList.toggle('err', !!isError);
  }

  function dismissSetup() {
    setupHandled = true;          // 关过一次就不再自动弹，别挡住主界面
    setupDismissed = true;        // 同一浏览器会话里记住（刷新不再弹，但没配好的人下次还会被提醒）
    try { sessionStorage.setItem(SETUP_SESSION_KEY, '1'); } catch (_) {}
    const box = $('setupModal');
    if (box) box.classList.add('hidden');
    setSetupHint(SETUP_HINT, false);
    refreshKeyTip();              // 关掉向导后，顶部补一行「还差 … 的 KEY」
  }

  const setupSave = $('btnSetupSave');
  if (setupSave) {
    setupSave.addEventListener('click', async () => {
      const sf = fieldValue('setupSfKey');
      const ds = fieldValue('setupDsKey');
      if (!sf && !ds) { setSetupHint('两个都空着，先至少填一个吧。', true); return; }
      const body = {};
      if (sf) body.api_key = sf;
      if (ds) body.notes_api_key = ds;
      const sfUrl = fieldValue('setupSfUrl');
      const dsUrl = fieldValue('setupDsUrl');
      if (sfUrl) body.base_url = sfUrl;
      if (dsUrl) body.notes_base_url = dsUrl;
      // 收件箱：只有用户真动过才传（空串 = 清空收件箱，别误清）
      const inboxEl = $('setupInbox');
      if (inboxEl && inboxEl.dataset.touched) body.obsidian_inbox = inboxEl.value.trim();
      try {
        const res = await fetch('/api/config', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const cfg = await res.json().catch(() => ({}));
        if (!res.ok || cfg.error) {
          // 500 的 body 里有 error + hint，两段都原样贴出来
          setSetupHint([cfg.error || ('HTTP ' + res.status), cfg.hint].filter(Boolean).join('\n'), true);
          return;
        }
        $('setupSfKey').value = '';
        $('setupDsKey').value = '';
        if (inboxEl) inboxEl.dataset.touched = '';
        setupHandled = true;      // 只填了一个也别再把窗口弹回来
        $('setupModal').classList.add('hidden');
        setSetupHint(SETUP_HINT, false);
        await loadConfig();
        checkHealth();
        hideBanner();
        elFoot.textContent = 'KEY 已保存，正在检测连接…';
      } catch (err) {
        setSetupHint('保存失败：' + err.message, true);
      }
    });
  }
  const setupLater = $('btnSetupLater');
  if (setupLater) setupLater.addEventListener('click', dismissSetup);
  const setupClose = $('btnSetupClose');
  if (setupClose) setupClose.addEventListener('click', dismissSetup);
  // 两个落盘位置区块（向导 + 设置）的「用默认位置 / 打开这个文件夹」
  bindInboxTools('setup');
  bindInboxTools('cfg');
  // 笔记弹窗：打开笔记所在文件夹
  const openNotesFolderBtn = $('btnOpenNotesFolder');
  if (openNotesFolderBtn) {
    openNotesFolderBtn.addEventListener('click', async () => {
      const r = await openFolder(lastNotesDir);
      const err = $('notesOpenErr');
      if (!err) return;
      err.textContent = r.ok ? '' : r.msg;
      err.classList.toggle('hidden', !!r.ok);
    });
  }

  btnSettings.addEventListener('click', () => {
    setCfgSaveErr('');
    inboxHint('cfg', '');
    $('modal').classList.remove('hidden');
    // 打开设置就刷一次流式模型状态：可能刚在别处下载完 / 手工放进了模型
    if (asrMode === 'stream') refreshStreamModel();
  });
  $('btnCancel').addEventListener('click', () => $('modal').classList.add('hidden'));
  if ($('btnCfgClose')) $('btnCfgClose').addEventListener('click', () => $('modal').classList.add('hidden'));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modal').classList.contains('hidden')) $('modal').classList.add('hidden');
  });
  $('btnSaveCfg').addEventListener('click', saveConfig);
  const shutdownBtn = $('btnShutdown');
  if (shutdownBtn) shutdownBtn.addEventListener('click', shutdownService);
  $('btnCopyNotes').addEventListener('click', copyNotes);
  // 笔记弹窗：Word / HTML
  ['btnDownloadNotes', 'btnDownloadHtml'].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.addEventListener('click', () => exportDoc(btn.dataset.fmt || 'docx'));
  });

  // 历史记录：打开任意一份文档后，同样给两种格式
  const regenBtn = $('btnRegenNotes');
  if (regenBtn) regenBtn.addEventListener('click', regenNotes);
  const dlGroup = $('dlGroup');
  if (dlGroup) {
    dlGroup.addEventListener('click', (e) => {
      const hit = e.target.closest('button[data-dl]');
      if (hit) exportDoc(hit.dataset.dl, historyDocPath);
    });
  }
  btnRecover.addEventListener('click', async () => {
    if (recoverBusy) return;
    const ok = await recoverStored({ manual: true });
    if (!ok && stored.length) {
      // 手动也没成：保持 deferred，按自动退避继续，并明确说原因
      autoRecoverFails = Math.max(1, autoRecoverFails);
      const wait = autoRecoverFails <= 1 ? 10000 : 30000;
      autoRecoverNextAt = Date.now() + wait;
      showRecoverFailure(wait);
      updateModeChip();
      updateRecoverBtn();
    } else if (mode === 'deferred' && stored.length) {
      autoRecoverNextAt = Date.now() + 1000;
    }
  });

  if (btnOrphans) btnOrphans.addEventListener('click', findOrphans);

  const ballDock = $('ballDock');
  if (ballDock) {
    ballDock.setAttribute('aria-label', '课堂机器人');
    ballDock.addEventListener('click', tapBall);
    ballDock.addEventListener('mouseenter', () => {
      if (!running && mainState === 'idle') flashEmotion('03', '02', 1400);   // 好奇
    });
  }
  if (notesNav) {
    notesNav.addEventListener('click', (e) => {
      const hit = e.target.closest('a[data-t]');
      if (hit) jumpToTime(hit.dataset.t);
    });
  }

  if (notesBody) {
    notesBody.addEventListener('click', (e) => {
      const hit = e.target.closest('.ts-jump');
      if (hit) jumpToTime(hit.dataset.t);
    });
  }
  btnBackfill.addEventListener('click', backfillTranslate);
  document.querySelectorAll('.dir').forEach((b) => {
    b.addEventListener('click', () => setDir(b.dataset.dir));
  });
  tabs.forEach((t) => t.addEventListener('click', () => {
    if (!t.disabled) showTab(t.dataset.tab);
  }));
  const railLog = $('railLog'), railJobs = $('railJobs'), railHistory = $('railHistory');
  if (railLog) railLog.addEventListener('click', () => setView('log'));
  if (railJobs) railJobs.addEventListener('click', () => setView('jobs'));
  if (railHistory) railHistory.addEventListener('click', () => openHistory());
  if (jobsPanel) {
    jobsPanel.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-doc]');
      if (btn) openDoc(decodeURIComponent(btn.dataset.doc));
    });
  }
  if (botBubble) {
    botBubble.addEventListener('click', (e) => {
      if (e.target && e.target.id === 'btnBubbleOpen') return;
      hideChatter();
    });
  }

  const courseGo = $('btnCourseGo');
  if (courseGo) courseGo.addEventListener('click', confirmCourse);
  const courseCancel = $('btnCourseCancel');
  if (courseCancel) courseCancel.addEventListener('click', closeCourseModal);
  const courseInput = $('courseInput');
  if (courseInput) {
    courseInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmCourse(); }
      if (e.key === 'Escape') { e.preventDefault(); closeCourseModal(); }
    });
  }

  const jobsListEl = $('jobsList');
  if (jobsListEl) {
    jobsListEl.addEventListener('click', (e) => {
      const retry = e.target.closest('button[data-retry]');
      if (retry) {
        e.preventDefault();
        e.stopPropagation();
        const job = jobs.find((j) => String(j.id) === String(retry.dataset.retry));
        if (job) retryDraftJob(job);
        return;
      }
      const btn = e.target.closest('button[data-doc]');
      if (btn) { openDoc(decodeURIComponent(btn.dataset.doc)); return; }
      const card = e.target.closest('.job-card[data-doc]');
      if (card) openDoc(decodeURIComponent(card.dataset.doc));
    });
  }

  const bubbleBtn = $('btnBubbleOpen');
  if (bubbleBtn) bubbleBtn.addEventListener('click', () => {
    const doc = botBubble.dataset.doc;
    botBubble.classList.add('hidden');
    if (doc) openDoc(decodeURIComponent(doc));
  });
  const histList = $('histList');
  if (histList) {
    histList.addEventListener('click', async (e) => {
      const act = e.target.closest('.row-act');
      if (act && act.dataset.regen) {
        e.preventDefault();
        e.stopPropagation();
        await startRegen(decodeURIComponent(act.dataset.regen), act);
        return;
      }
      const row = e.target.closest('.file-row');
      if (row && row.dataset.path) selectFile(decodeURIComponent(row.dataset.path));
    });
  }

  flashEmotion('05', '02', 1600);   // 加载苏醒

  // 5 分钟没人动就睡了，一动就醒
  let sleepTimer = null;
  function resetIdleSleep() {
    clearTimeout(sleepTimer);
    sleepTimer = setTimeout(() => {
      if (!running && mainState === 'idle') setEmotion('00');   // 睡眠
    }, 5 * 60 * 1000);
  }
  ['pointerdown', 'keydown', 'wheel'].forEach((ev) => {
    document.addEventListener(ev, () => { if (!running) resetIdleSleep(); }, { passive: true });
  });
  resetIdleSleep();
  loadStats();
  initBubbleSound();
  startServerWatch();
  startSpeakerWatch();
  startAutoRecoverWatch();
  startLifecycleWatch();
  loadJobs();
  jobs.filter((job) => job.status === 'running' && job.serverJob).forEach(resumeNotesJob);
  renderJobs();
  startJobsAutoRefresh();
  window.addEventListener('focus', () => {
    if (currentView === 'jobs') loadFiles();
  });

  // 按钮水波：从鼠标落点扩散
  document.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.btn');
    if (!btn || btn.disabled) return;
    const r = btn.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const ink = document.createElement('span');
    ink.className = 'btn-ripple';
    ink.style.width = ink.style.height = size + 'px';
    ink.style.left = (e.clientX - r.left - size / 2) + 'px';
    ink.style.top = (e.clientY - r.top - size / 2) + 'px';
    btn.appendChild(ink);
    setTimeout(() => ink.remove(), 600);
  }, { passive: true });

  scheduleChatter();

  const histBtn = $('btnHistory');
  if (histBtn) histBtn.addEventListener('click', openHistory);
  const histClose = $('btnCloseHistory');
  if (histClose) histClose.addEventListener('click', () => historyModal.classList.add('hidden'));
  const histCloseX = $('btnHistClose');
  if (histCloseX) histCloseX.addEventListener('click', () => historyModal.classList.add('hidden'));
  if (btnHistoryBack) btnHistoryBack.addEventListener('click', openHistory);
  const jobsHistBtn = $('btnJobsHistory');
  if (jobsHistBtn) jobsHistBtn.addEventListener('click', () => openHistory());
  const histSearch = $('historySearch');
  if (histSearch) {
    histSearch.addEventListener('input', () => {
      historyQuery = histSearch.value;
      renderHistory();
    });
  }
  historyBody.addEventListener('click', (e) => {
    const row = e.target.closest('.hist-row');
    if (!row) return;
    historyModal.classList.add('hidden');      // 文档在处理页里打开，弹窗让开
    openDoc(decodeURIComponent(row.dataset.path));
  });
  historyModal.addEventListener('click', (e) => { if (e.target === historyModal) historyModal.classList.add('hidden'); });

  // 课程名弹窗的 × 和 Esc，等于「取消」
  const courseCloseX = $('btnCourseClose');
  if (courseCloseX) courseCloseX.addEventListener('click', closeCourseModal);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const c = $('courseModal');
    if (c && !c.classList.contains('hidden')) closeCourseModal();
    const s = $('setupModal');
    if (s && !s.classList.contains('hidden')) dismissSetup();
    const h = $('historyModal');
    if (h && !h.classList.contains('hidden')) h.classList.add('hidden');
  });

  $('btnCloseNotes').addEventListener('click', () => notesModal.classList.add('hidden'));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !notesModal.classList.contains('hidden')) notesModal.classList.add('hidden');
  });
  notesModal.addEventListener('click', (e) => {
    if (e.target === notesModal) notesModal.classList.add('hidden');
  });
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal')) $('modal').classList.add('hidden');
  });

  window.addEventListener('beforeunload', (e) => {
    if (!running) return;
    // 只提示；不靠“用户是否确认”决定发不发停止请求（弹窗可能被浏览器抑制）。
    const msg = '正在录音，关闭会停止本次录音（服务会继续运行，可重新打开接着录）';
    e.preventDefault();
    e.returnValue = msg;
    return msg;
  });

  const heroDate = $('heroDate');
  if (heroDate) heroDate.textContent = new Date().toLocaleDateString('zh-CN');
  // 演示：?spkdemo=1 造三段不同说话人的内容，用来检查标签样式
  if (location.search.includes('spkdemo=1')) {
    setTimeout(() => {
      const demo = [
        ['00:00', '好，我们上课。今天讲二叉树的中序遍历。', 1],
        ['00:07', '老师，中序遍历和层序遍历有什么区别？', 2],
        ['00:14', '中序遍历是按左、根、右的顺序走，层序是按层走。', 1],
        ['00:22', '那二叉搜索树的中序遍历是不是一定递增？', 2],
      ];
      demo.forEach(([t, x, n], i) => {
        const node = addSegmentRow(t);
        node.x.classList.remove('pending');
        node.x.textContent = x;
        segments.push({
          seq: i + 1, time: t, text: x, tr: '', trEl: node.tr, spkEl: node.spk, translated: false,
        });
      });
      spkLabels = { 1: 1, 2: 1, 3: 2, 4: 2 };
      dirty = true;                     // 演示内容当作“还没存过”
      paintSpeakers();
      updateStats();
      syncNotesButton();
    }, 500);
  }

  // 自测：?selftest=stop 直接造几段内容并跑完「结束」全流程
  if (location.search.includes('selftest=race')) {
    setTimeout(() => {
      running = true;
      [['00:00', '第一节的第一句话。'], ['00:06', '第一节的第二句话。']].forEach(([t, x], i) => {
        const node = addSegmentRow(t);
        node.x.classList.remove('pending');
        node.x.textContent = x;
        segments.push({ seq: i + 1, time: t, text: x, tr: '', trEl: node.tr, translated: false });
      });
      stop();
      setTimeout(() => { start(); }, 900);
    }, 300);
  }

  if (location.search.includes('selftest=stop')) {
    setTimeout(() => {
      running = true;
      startedAt = Date.now();
      [['00:00', '好，我们上课。今天讲二叉树的中序遍历。'],
       ['00:07', '中序遍历就是先左子树，然后根节点，最后右子树。'],
       ['00:14', '二叉搜索树的中序遍历一定递增，这个经常考。']].forEach(([t, x], i) => {
        const node = addSegmentRow(t);
        node.x.classList.remove('pending');
        node.x.textContent = x;
        segments.push({ seq: i + 1, time: t, text: x, tr: '', trEl: node.tr, translated: false });
      });
      updateStats();
      stop();
    }, 300);
  }

  // 自测：?selftest=click 模拟真实点击「开始听课」，看完再点「结束并保存」
  if (location.search.includes('selftest=nomic')) {
    setTimeout(() => {
      try { Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true }); } catch (_) {}
      document.getElementById('btnMain').click();
    }, 600);
  }

  // 自测：用合成音频流替换麦克风，跑通「录音 → 断句 → 识别」整条链路
  // 自测：伪造 AudioContext 与麦克风，驱动真实的录音/状态灯代码
  // 自测：把真实 TTS 语音喂进假音频管线，跑通「录音 → 识别 → 存稿 → 笔记」
  // 自测：把主要交互全跑一遍，任何未声明变量都会立即报出来
  if (location.search.includes('slomo=1')) document.body.classList.add('slow-anim');
  if (location.search.includes('stats=rec')) {
    setTimeout(() => {
      setStatsView('recording');
      segments.push({ seq: 1, time: '00:12', text: '这是演示用的识别内容，用来把实时指标填起来。', tr: '', translated: false });
      segments.push({ seq: 2, time: '00:26', text: '第二段也写点东西，让字数看起来正常。', tr: 'demo translation', translated: true });
      updateStats();
    }, 900);
  }

  if (location.search.includes('morph=rec')) {
    // 录制用：可反复切换按钮状态
    window.__demo = {
      stats() {
        segments.push({ seq: 1, time: '00:12', text: '这是演示用的识别内容，用来把实时指标填起来。', tr: '', translated: false });
        segments.push({ seq: 2, time: '00:26', text: '第二段也写点东西，让字数看起来正常。', tr: 'demo translation', translated: true });
        setStatsView('recording');
      },
      backToIdle() { setStatsView('idle'); },
      idle() { setMainState('idle'); const p = btnPause; if (p) p.classList.add('is-collapsed'); },
      split() {
        setMainState('recording');
        const p = btnPause; if (p) p.classList.remove('is-collapsed');
        const n = btnNotes; if (n) { n.classList.remove('is-ghost'); n.classList.add('is-ready'); }
      },
    };
    setTimeout(() => {
      setMainState('recording');
      if (btnPause) btnPause.classList.remove('is-collapsed');
      if (btnNotes) {
        btnNotes.disabled = false;
        btnNotes.classList.remove('is-ghost');
        btnNotes.classList.add('is-ready', 'is-budding');
        setTimeout(() => btnNotes.classList.remove('is-budding'), 4000);
      }
    }, 500);
  }

  if (location.search.includes('selftest=jobstages')) {
    setTimeout(() => {
      const now = Date.now();
      jobs.unshift(
        { id: now + 3, title: '示例课程 A', status: 'running', detail: '整理讲稿和笔记…', ts: now },
        { id: now + 2, title: '示例课程 A', status: 'running', detail: '保存转写稿…', ts: now },
        { id: now + 1, title: '示例课程 B', status: 'running', detail: '补识别 3 段…', ts: now },
      );
      renderJobs();
      const b = document.getElementById('railJobs');
      if (b) b.click();
    }, 500);
  }

  if (location.search.includes('selftest=jobclick')) {
    setTimeout(() => {
      const f = 'D:\\Obsidian\\02-笔记\\课堂笔记-示例课程-2026-01-01-1200.md';
      jobs.unshift({ id: Date.now(), title: '自测 任务卡点击', status: 'done',
        detail: '讲稿和笔记都已生成', ts: Date.now(), notes: f });
      renderJobs();
      const b = document.getElementById('railJobs');
      if (b) b.click();
      setTimeout(() => {
        const card = document.querySelector('.job-card[data-doc]');
        if (card) card.click();
      }, 400);
    }, 500);
  }

  if (location.search.includes('selftest=jobs')) {
    setTimeout(() => { const b = document.getElementById('railJobs'); if (b) b.click(); }, 500);
  }

  if (location.search.includes('selftest=done')) {
    setTimeout(() => notice(pickDoneLine(), 'D:\\\\Obsidian\\\\00-收件箱\\\\_收件箱说明.md', 25000), 600);
  }

  if (location.search.includes('selftest=fallback')) {
    setTimeout(() => {
      const orig = window.fetch;
      window.fetch = (url, opts) => String(url).includes('/api/chatter')
        ? Promise.reject(new Error('forced failure'))
        : orig(url, opts);
      pickChatter().then((r) => { showChatter(r.line); document.title = r.line; });
    }, 600);
  }


  // ------------------------------------------------------------ 视觉自检（qa=1）
  // 把几何与对比度数据写进 #qa-json，供 tools 里的 qa.py 用 --dump-dom 读取
  window.runQa = function runQa() {
    const out = { url: location.href, at: new Date().toISOString(), checks: [] };
    const add = (name, ok, detail, skipped) => out.checks.push({ name, ok: !!ok, detail, skipped: !!skipped });
    const px = (v) => Math.round(v * 10) / 10;
    const rectOf = (el) => (el ? el.getBoundingClientRect() : null);
    const visible = (el) => !!el && el.offsetWidth > 0 && el.offsetHeight > 0
      && getComputedStyle(el).visibility !== 'hidden';

    const overlapArea = (a, b) => {
      if (!a || !b) return 0;
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return w > 0 && h > 0 ? w * h : 0;
    };

    const lum = (rgb) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    const parseRgb = (str) => {
      const m = (str || '').match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const q = m[1].split(/[,/ ]+/).map(Number);
      return { rgb: q.slice(0, 3), a: q.length > 3 ? q[3] : 1 };
    };
    const blend = (fg, bg) => fg.rgb.map((c, i) => c * fg.a + bg.rgb[i] * (1 - fg.a));
    const contrast = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // 1. 主按钮：至少 44×44（触摸友好）
    if (visible(btnMain)) {
      add('主按钮尺寸', btnMain.offsetHeight >= 44 && btnMain.offsetWidth >= 44,
        btnMain.offsetWidth + '×' + btnMain.offsetHeight);
    } else {
      add('主按钮尺寸', true, '不可见，跳过', true);
    }

    // 2. 其他按钮高度不低于 32（shadcn 的标准是 36）
    const small = [];
    document.querySelectorAll('.actions .btn, .actions-row .btn').forEach((el) => {
      if (visible(el) && el.offsetHeight < 32) small.push(el.id || el.className);
    });
    add('次级按钮高度', small.length === 0, small.join(',') || 'ok');

    // 3. 气泡不遮机器人
    const bb = rectOf(botBubble);
    const ball = rectOf($('ballDock'));
    if (visible(botBubble)) {
      add('气泡不遮机器人', overlapArea(bb, ball) === 0, '重叠 ' + px(overlapArea(bb, ball)) + ' px²');
    } else {
      add('气泡不遮机器人', true, '气泡未显示，跳过', true);
    }

    // 4. 生成笔记常驻：始终可见，没有内容时禁用
    if (btnNotes) {
      const style = getComputedStyle(btnNotes);
      const shown = parseFloat(style.opacity) > 0.9
        && style.display !== 'none'
        && btnNotes.getBoundingClientRect().height > 20;
      const state = btnNotes.disabled ? '常驻·禁用' : '常驻·可点';
      add('生成笔记常驻', shown, shown ? state : '不可见');
    }

    // 4b. 补识别必须在状态栏，不在动作区
    const backfill = btnRecover;
    const inHead = backfill && backfill.closest('.stats-head');
    add('补识别在状态栏', !!inHead, inHead ? 'ok' : '位置不对');

    // 5. 主按钮文字对比度（半透明背景先叠到页面上）
    if (visible(btnMain)) {
      const cs = getComputedStyle(btnMain);
      const fg = parseRgb(cs.color);
      const bg = parseRgb(cs.backgroundColor);
      const pageBg = parseRgb(getComputedStyle(document.body).backgroundColor)
        || { rgb: [249, 250, 251], a: 1 };
      if (fg && bg) {
        const solid = blend(bg, pageBg);
        const ratio = contrast(blend(fg, { rgb: solid, a: 1 }), solid);
        add('主按钮文字对比度', ratio >= 4.5, ratio.toFixed(2) + ':1');
      }
    }

    // 6. 横向没有溢出
    const over = document.documentElement.scrollWidth - window.innerWidth;
    add('无横向溢出', over <= 1, '溢出 ' + over + ' px');

    // 7. 文字没有被裁
    const clipped = [];
    document.querySelectorAll('.btn, .seg-info, .kpi-big b').forEach((el) => {
      if (visible(el) && el.scrollWidth > el.clientWidth + 2) clipped.push(el.id || el.className.split(' ')[0]);
    });
    const bmLabel = document.querySelector('.btn-main .bm-label');
    if (bmLabel && bmLabel.scrollWidth > bmLabel.clientWidth + 2) clipped.push('btnMain-label');
    add('文字未被裁切', clipped.length === 0, clipped.join(',') || 'ok');

    const pre = document.createElement('pre');
    pre.id = 'qa-json';
    pre.style.cssText = 'position:fixed;left:-9999px;top:0;';
    pre.textContent = JSON.stringify(out);
    document.body.appendChild(pre);
    return out;
  };

  // 回归测试钩子：验证「转写区被清空后，静音折叠不能再抛 insertBefore 错误」
  window.__foldTest = (detach) => {
    const node = addSegmentRow('00:99');
    if (detach) node.row.remove();
    try {
      foldSilence(node.x, '00:99');
      return 'ok';
    } catch (e) {
      return 'throw:' + e.message;
    }
  };

  if (location.search.includes('qa=1')) {
    // 把气泡摆出来，几何检查才有东西可量
    setTimeout(() => {
      try { showBubble('视觉自检用的气泡', '', 60000); } catch (_) { /* 忽略 */ }
    }, 800);
  }

  // ------------------------------------------------------------ 自检
  // 一次跑完五项，输出一张结果面板，改动前后对照用
  async function runSelfCheck() {
    const results = [];
    const add = (name, ok, extra) => results.push({ name, ok: !!ok, extra: extra || '' });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    await wait(1200);
    add('脚本错误', !window.__lastError, window.__lastError || '无');

    const ids = ['railLog', 'railJobs', 'jobsPanel', 'histList', 'btnMain', 'ball', 'waveCanvas'];
    const missing = ids.filter((id) => !document.getElementById(id));
    add('关键元素', missing.length === 0, missing.length ? '缺: ' + missing.join(',') : ids.length + '/' + ids.length);

    try {
      notice('自检：气泡显示正常', '', 3000);
      await wait(400);
      // 用布局尺寸，不受动画缩放影响
      const w = botBubble.offsetWidth, h = botBubble.offsetHeight;
      add('气泡显示', w > 60 && h > 20, w + '×' + h);
      hideChatter();
    } catch (e) {
      add('气泡显示', false, e.message);
    }

    try {
      const r1 = botBubble.getBoundingClientRect();
      const ballEl = document.getElementById('ballDock');
      const r2 = ballEl.getBoundingClientRect();
      const overlap = Math.max(0, Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left))
                    * Math.max(0, Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top));
      add('不遮机器人', overlap === 0, overlap ? '重叠 ' + Math.round(overlap) + ' px²' : '无重叠');
    } catch (e) {
      add('不遮机器人', false, e.message);
    }

    try {
      const jb = document.getElementById('railJobs');
      if (jb) jb.click();
      await wait(1400);
      const rows = document.querySelectorAll('#histList .file-row').length;
      add('处理页', rows > 0, '文件 ' + rows + ' 行');
    } catch (e) {
      add('处理页', false, e.message);
    }

    try {
      const first = document.querySelector('#histList .file-row');
      if (!first) throw new Error('列表为空');
      first.click();
      await wait(1200);
      const body = document.getElementById('historyBody');
      const len = ((body && body.textContent) || '').trim().length;
      add('打开文档', len > 50, '正文 ' + len + ' 字');
      const close = document.getElementById('btnCloseHistory');
      if (close) close.click();
    } catch (e) {
      add('打开文档', false, e.message);
    }

    const bad = results.filter((r) => !r.ok).length;
    const box = document.createElement('pre');
    box.style.cssText = 'position:fixed;left:12px;top:12px;z-index:9999;margin:0;padding:12px 14px;'
      + 'background:#111;color:#7ee787;font:12px/1.7 ui-monospace,Consolas,monospace;'
      + 'border-radius:10px;max-width:560px;white-space:pre-wrap;box-shadow:0 10px 30px rgba(0,0,0,.4)';
    box.textContent = '自检结果  v' + (window.__ver || '?') + '\n'
      + results.map((r) => (r.ok ? '✓ ' : '✗ ') + r.name + '  ' + r.extra).join('\n')
      + '\n' + (bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过');
    document.body.appendChild(box);
    document.title = bad ? '自检 ' + bad + ' 项失败' : '自检全部通过';
    return results;
  }

  if (location.search.includes('notesdemo=1')) {
    setTimeout(() => {
      lastNotes = [
        '- 主题：人工智能法律治理', '- 主讲：老师', '- 时长：44:45', '- 章节：2 段', '',
        '## 摘要', '本节讨论 AI 治理从要素规制转向内容安全与权利平衡。', '',
        '## 章节速览', '- [00:00] 探讨人工智能在法律治理中的应用', '- [05:25] 人工智能的发展路径与挑战', '- [11:12] 人工智能与人的科学范畴', '',
        '## 一、哲学定位与人机关系重构 [00:00]',
        '- **定义演变**（理论）：从模仿人类思维转向理性思考与行动。',
        '- **交互形态**（现状）：坚持人在环路，AI 只作辅助。',
        '', '## 待办', '- [ ] 读第三章', '', '## 术语', '- **嵌入性**：智能体与环境的耦合程度。',
      ].join('\n');
      lastArticle = '（示例原文）具身智能是不是？家里会不会出现所谓人形形态……';
      // 演示态也给一个真实文件，这样两个导出按钮能真跑通
      fetch('/api/history').then((r) => r.json()).then((d) => {
        const first = (d.items || [])[0];
        if (first) { lastNotesPath = first.path; lastArticlePath = first.path; }
      }).catch(() => {});
      notesModal.classList.remove('hidden');
      showTab('notes');
    }, 700);
  }

  if (location.search.includes('selftest=check')) {
    setTimeout(() => runSelfCheck(), 600);
  }

  if (location.search.includes('selftest=focus')) {
    setTimeout(() => { window.dispatchEvent(new Event('focus')); }, 800);
  }

  if (location.search.includes('selftest=course')) {
    setTimeout(() => { const b = document.getElementById('btnStart'); if (b) b.click(); }, 600);
  }

  if (location.search.includes('selftest=chatter')) {
    setTimeout(() => pickChatter().then(speakIfStateMatches), 700);
    setTimeout(() => pickChatter().then(speakIfStateMatches), 2600);
  }

  if (location.search.includes('selftest=smoke')) {
    setTimeout(async () => {
      const steps = [];
      const step = async (name, fn) => {
        try { await fn(); steps.push('✓ ' + name); }
        catch (e) { steps.push('✗ ' + name + ' → ' + (e && e.message)); }
      };
      await step('切处理页', () => setView('jobs'));
      await step('切历史页', () => setView('history'));
      await step('切记录页', () => setView('log'));
      await step('打开历史', () => openHistory());
      await step('关闭历史', () => $('btnCloseHistory').click());
      await step('打开设置', () => $('btnSettings').click());
      await step('关闭设置', () => $('btnCloseSettings').click());
      await step('切换翻译方向', () => $('dirEn') && $('dirEn').click());
      await step('切回原文', () => $('dirSrc') && $('dirSrc').click());
      await step('暂停跟随', () => $('chkFollow').click());
      await step('恢复跟随', () => $('chkFollow').click());
      await step('恢复会话', () => restoreSession());
      await step('统计刷新', () => updateStats());
      await step('状态灯刷新', () => updateModeChip());
      await step('关键词', () => renderTags());
      await step('处理列表', () => renderJobs());
      await step('保存会话', () => persistSession());
      const box = document.createElement('pre');
      box.style.cssText = 'position:fixed;left:8px;top:70px;z-index:9999;background:#000;color:#4ade80;'
        + 'font:12px/1.6 monospace;padding:10px;border-radius:8px;margin:0;max-height:70vh;overflow:auto';
      box.textContent = steps.join('\n') + '\n\nlastError: ' + (window.__lastError || '-');
      document.body.appendChild(box);
    }, 900);
  }

  if (location.search.includes('selftest=speech')) {
    class FakeCtx2 {
      constructor() {
        this.sampleRate = 16000;
        this.destination = { connect() {}, disconnect() {} };
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        const proc = { _cb: null, connect() {}, disconnect() {},
          set onaudioprocess(fn) { this._cb = fn; },
          get onaudioprocess() { return this._cb; } };
        window.__proc = proc;
        return proc;
      }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      createAnalyser() {
        return { fftSize: 1024, smoothingTimeConstant: 0, frequencyBinCount: 512,
          connect() {}, disconnect() {}, getByteFrequencyData() {} };
      }
      close() {}
    }
    window.AudioContext = FakeCtx2;
    window.webkitAudioContext = FakeCtx2;
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] });

    (async () => {
      const res = await fetch('/samples.wav');
      const buf = await res.arrayBuffer();
      const dv = new DataView(buf);
      // 找到 data 块
      let off = 12, dataOff = 0, dataLen = 0;
      while (off + 8 <= dv.byteLength) {
        const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
        const size = dv.getUint32(off + 4, true);
        if (id === 'data') { dataOff = off + 8; dataLen = size; break; }
        off += 8 + size + (size % 2);
      }
      const n = Math.floor(dataLen / 2);
      const pcm = new Float32Array(n);
      for (let i = 0; i < n; i++) pcm[i] = dv.getInt16(dataOff + i * 2, true) / 32768;

      setTimeout(() => {
        document.getElementById('btnMain').click();
        let pos = 0;
        const silence = new Float32Array(4096);
        setInterval(() => {
          const proc = window.__proc;
          if (!proc || !proc.onaudioprocess) return;
          let chunk;
          if (pos < pcm.length) {
            chunk = pcm.subarray(pos, Math.min(pos + 4096, pcm.length));
            pos += 4096;
            if (chunk.length < 4096) {
              const padded = new Float32Array(4096);
              padded.set(chunk);
              chunk = padded;
            }
          } else {
            chunk = silence;      // 语音喂完后给静音，触发断句
          }
          proc.onaudioprocess({ inputBuffer: { getChannelData: () => chunk } });
        }, 60);
        // 语音约 8 秒 + 3 秒尾巴，然后收尾
        setTimeout(() => document.getElementById('btnStop').click(), 14000);
      }, 500);
    })();
  }

  if (location.search.includes('selftest=full')) {
    setTimeout(() => { document.getElementById('btnMain').click(); }, 500);
    setTimeout(() => { document.getElementById('btnStop').click(); }, 9000);
  }

  if (location.search.includes('selftest=fakeaudio') || location.search.includes('selftest=full')) {
    class FakeCtx {
      constructor() {
        this.sampleRate = 48000;
        this.state = 'running';
        this.currentTime = 0;
        this.destination = { connect() {}, disconnect() {} };
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        const proc = { _cb: null, connect() {}, disconnect() {},
          set onaudioprocess(fn) { this._cb = fn; },
          get onaudioprocess() { return this._cb; } };
        window.__proc = proc;
        return proc;
      }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      createAnalyser() {
        return { fftSize: 1024, smoothingTimeConstant: 0, frequencyBinCount: 512,
          connect() {}, disconnect() {}, getByteFrequencyData() {} };
      }
      close() {}
    }
    window.AudioContext = FakeCtx;
    window.webkitAudioContext = FakeCtx;
    const fakeStream = { getTracks: () => [{ stop() {} }] };
    navigator.mediaDevices.getUserMedia = async () => fakeStream;

    setTimeout(() => {
      sessionTitle = '自测课';
      document.getElementById('btnMain').click();
      const buf = new Float32Array(4096);
      let tick = 0;
      setInterval(() => {
        const proc = window.__proc;
        if (!proc || !proc.onaudioprocess) return;
        tick++;
        // 2 秒说话、1 秒静音，循环；用不同频率的正弦模拟人声能量
        const speaking = (tick % 35) < 24;
        for (let i = 0; i < buf.length; i++) {
          buf[i] = speaking ? 0.05 * Math.sin((tick * 4096 + i) * 0.05) : 0.0004;
        }
        proc.onaudioprocess({ inputBuffer: { getChannelData: () => buf } });
      }, 85);
    }, 500);
  }

  if (location.search.includes('selftest=mockmic')) {
    setTimeout(() => {
      try {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const dest = ctx.createMediaStreamDestination();
        osc.frequency.value = 220;
        gain.gain.value = 0.35;
        osc.connect(gain); gain.connect(dest); osc.start();
        // 周期性静音，制造「停顿」，让断句逻辑真的触发
        setInterval(() => {
          const t = ctx.currentTime;
          gain.gain.setValueAtTime(0.35, t);
          gain.gain.setValueAtTime(0.0001, t + 2.2);
          gain.gain.setValueAtTime(0.35, t + 3.0);
        }, 3000);
        navigator.mediaDevices.getUserMedia = async () => dest.stream;
        document.getElementById('btnMain').click();
      } catch (e) {
        document.title = 'mockmic failed: ' + e.message;
      }
    }, 600);
  }

  if (location.search.includes('selftest=click')) {
    setTimeout(() => {
      document.getElementById('btnStop').click();
      setTimeout(() => document.getElementById('btnStart').click(), 100);
    }, 500);
  }

  // 诊断面板：地址加 ?diag=1 打开，直接看内部状态，不用猜
  if (location.search.includes('measure=1')) {
    setTimeout(() => {
      const items = [
        ['自动跟随', document.querySelector('.tools-right .switch')],
        ['复制', document.getElementById('btnCopy')],
        ['生成笔记', document.getElementById('btnNotes')],
      ];
      const lines = [];
      items.forEach(([name, el]) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        const line = document.createElement('div');
        line.style.cssText = 'position:fixed;height:1px;background:#ff3b30;z-index:9999;'
          + 'left:' + r.left + 'px;width:' + r.width + 'px;top:' + (r.top + r.height / 2) + 'px';
        document.body.appendChild(line);
        lines.push(name + ' top=' + r.top.toFixed(1) + ' h=' + r.height.toFixed(1)
          + ' center=' + (r.top + r.height / 2).toFixed(1));
      });
      const box = document.createElement('pre');
      box.style.cssText = 'position:fixed;right:10px;top:70px;z-index:9999;background:#000;color:#4ade80;'
        + 'font:11px/1.5 monospace;padding:8px;border-radius:6px;margin:0';
      box.textContent = lines.join('\\n');
      document.body.appendChild(box);
    }, 900);
  }

  if (location.search.includes('diag=1')) {
    const box = document.createElement('pre');
    box.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;margin:0;padding:8px 10px;'
      + 'background:rgba(0,0,0,.82);color:#9fe3b0;font:11px/1.6 ui-monospace,Consolas,monospace;'
      + 'border-radius:8px;max-width:520px;white-space:pre-wrap;pointer-events:none';
    document.body.appendChild(box);
    setInterval(() => {
      const rows = document.querySelectorAll('#transcript .seg').length;
      const withText = segments.filter((x) => (x.text || '').trim()).length;
      box.textContent = [
        '按钮        ' + mainState + ' / running=' + running + ' paused=' + paused + ' / ' + (btnMain ? btnMain.dataset.state : '?'),
        '版本       ' + (window.__ver || '?') + ' / 构建 ' + (window.__build || '?'),
        'running    ' + running,
        'segments   ' + segments.length + '（有文字 ' + withText + '）',
        'DOM 行数   ' + rows,
        'inflight   ' + inflight + ' / 队列 ' + fireQueue.length,
        'mode       ' + mode + ' / stored ' + stored.length,
        'notesReady ' + notesReady + ' / toneFollow ' + toneFollow,
        'clock      ' + elClock.textContent + ' / recordedSec ' + recordedSec.toFixed(1),
        'lastErr    ' + (lastRecogErr || '-'),
        '脚本错误   ' + (window.__lastError || '-'),
        '最近提示   ' + (lastNoticeText || '-'),
        '箭头       ' + (function(){ const a = document.getElementById('bubbleArrow'); if (!a) return '无元素'; const r = a.getBoundingClientRect(); return (a.classList.contains('hidden') ? 'hidden ' : 'shown ') + 'x=' + Math.round(r.left) + ' y=' + Math.round(r.top) + ' w=' + Math.round(r.width) + ' h=' + Math.round(r.height); })(),
        '变换       ' + (botBubble ? getComputedStyle(botBubble).transform.slice(0, 90) : '无'),
        '气泡       ' + (botBubble ? ['x='+Math.round(botBubble.offsetLeft),'y='+Math.round(botBubble.offsetTop),'w='+botBubble.offsetWidth,'h='+botBubble.offsetHeight,'cls='+botBubble.className].join(' ') : '无'),
        '闲聊       ' + chatterShown + ' 次 / 上次 ' + (lastChatterAt ? Math.round((Date.now()-lastChatterAt)/1000) + 's 前' : '未说过'),
        'localStore ' + (localStorage.getItem(STORE_KEY) ? '有存档' : '无'),
        '笔记按钮   ' + (btnNotes ? (btnNotes.disabled ? '禁用' : '可用') : '无'),
        '球节点     ' + document.querySelectorAll('#ball svg').length + ' 个 svg / ' + document.querySelectorAll('.ball-dock').length + ' 个 dock',
      ].join('\n');
    }, 500);
  }

  if (location.search.includes('bubbleanim=slow')) document.body.classList.add('slow-bubble');
  if (location.search.includes('bubbleanim=off')) document.body.classList.add('no-anim');
  if (location.search.includes('persp=near')) document.body.classList.add('persp-near-tail');

  loadDrafts();
  const restored = restoreSession();
  const deferredUploadsReady = restoreDeferredUploads();
  window.addEventListener('online', retryDeferredUploads);
  updateStats();
  if (!ball) initBall();
  loadConfig();
  renderDraftBar();
  refreshBackgroundStatus();
  if (restored) {
    // 这是同一节被接回来，不是「上次没整理的另一节」：别吓人
    const d = draftFor(pageTitle, sessionId);
    const extraN = d ? draftCount(d) : 0;
    const extra = extraN > restored ? `（含草稿共 ${extraN} 段）` : '';
    const doneTip = pageCurated ? '，这节已经整理过了' : '，可以接着录或直接生成笔记';
    showBanner(`已接回上次的记录（${contentCountLabel(segments, annotations)}）${extra}${doneTip}。`, { kind: 'info' });
    syncNotesButton();
  } else {
    const ld = draftStore.drafts
      .filter((x) => draftCount(x) > 0 && !draftIsCurrent(x))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
    // 这份已经在后台整理：底部有「后台整理中」，别再喊一次「没整理」
    if (ld && !backgroundJobFor(ld)) {
      showBanner(`上次还有 ${contentCountLabel(ld.segments, ld.annotations)}没整理（《${ld.title}》），点上面的提示可以直接整理，或点「开始听课」接着录。`,
        { kind: 'warning', sticky: true });
    }
  }

  // 自测 / 自动化检查用：只读的状态，不改变任何业务流程
  window.__ltDebug = {
    state: () => ({
      running, paused, mainState, serverDown, healthDelay, serviceStopped,
      restoredSameSession, inflight, pending: livePendingCount(), failed: failedPendingCount(),
      pendingFinish: !!pendingFinish, recoveryBusy,
      sessionId, sessionBaseAt, seqNo, recordedSec,
      asrMode, activeMode, hasWs: !!ydWs, wsOpen: !!ydOpen,
      pageTitle, pageCurated, segments: segments.length,
      mode, storedCount: stored.length, autoRecovering,
      autoRecoverFails, autoRecoverNextIn: autoRecoverNextAt ? Math.max(0, autoRecoverNextAt - Date.now()) : 0,
      serverOkFor: serverOkSince ? Date.now() - serverOkSince : -1,
      lastRecoverErr, recoverBusy,
      recoverConcurrency, recoverInflight, recoverSuccessRounds,
      wakeLock: {
        wanted: wakeLockWanted,
        held: !!(wakeLock && !wakeLock.released),
        supported: !!(navigator.wakeLock && navigator.wakeLock.request),
        visibility: document.visibilityState,
        heartbeat: !!recordHeartbeatTimer,
      },
      recoverLog: recoverLog.map((x) => ({ ...x })),
      draftBar: ($('draftBar') && !$('draftBar').classList.contains('hidden')) ? ($('draftBarText') || {}).textContent : '',
      banner: ($('banner') && !$('banner').classList.contains('hidden'))
        ? (($('bannerText') || $('banner') || {}).textContent || '') : '',
      bannerKind: ($('banner') && $('banner').dataset.kind) || '',
      bannerClose: !!($('banner') && $('banner').querySelector('.banner-close')),
      bannerAction: !!($('banner') && $('banner').querySelector('.banner-action')),
      phonePanel: phonePanelOpen(),
      phoneProgress: ($('phoneProgress') && !$('phoneProgress').classList.contains('hidden'))
        ? ($('phoneProgress').textContent || '') : '',
      serverAlert: ($('serverAlert') && !$('serverAlert').classList.contains('hidden')) ? ($('serverAlertText') || {}).textContent : '',
      bgStatus: ($('bgJobStatus') && !$('bgJobStatus').classList.contains('hidden')) ? $('bgJobStatus').textContent : '',
      shots: shots.length,
      shotList: shots.map((x) => ({ sec: x.sec, name: x.name })),
      pastePending,
      docPaths: currentDocPaths(),
      screenShot: {
        open: screenShotOpen(),
        tracks: screenStream ? screenStream.getTracks().map((t) => t.readyState) : [],
        last: lastScreenShotMeta ? { ...lastScreenShotMeta } : null,
      },
      draftTitles: draftStore.drafts.map((d) => ({ title: d.title, count: draftCount(d), sessionId: d.sessionId })),
    }),
    pending: () => fireQueue.map((it) => ({
      seq: it.seq, state: it.state, attempts: it.attempts, at: it.at,
      hasText: !!(it.rec && (it.rec.text || '').trim()),
    })),
    drafts: () => draftStore.drafts.map((d) => ({
      title: d.title, count: draftCount(d), sessionId: d.sessionId,
      recordedSec: d.recordedSec, firstAt: d.segments[0] && d.segments[0].at,
      segments: d.segments.map((s) => ({ at: s.at, time: s.time, text: s.text })),
    })),
    // 自测：模拟一条实时请求占住 inflight，用来验证补识别让路
    holdRealtime: (ms = 1000) => {
      inflight += 1;
      return fetch('/api/transcribe?lang=zh&session=' + encodeURIComponent(sessionId) + '&seq=999999', {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' },
        body: new Uint8Array([0]),
      }).catch(() => {}).finally(() => {
        inflight = Math.max(0, inflight - 1);
        pump();
      });
    },
  };

  const _recoverParam = Number(new URLSearchParams(location.search).get('recoverConcurrency') || 0);
  if (_recoverParam >= 1 && _recoverParam <= 3) recoverConcurrency = _recoverParam;

  // 设置 / 拍板书 / 截图 / 手机图片等遮挡层开关时，实时字幕立即跟着收敛；
  // 关掉后如果还在录音、还在记录页，再由 shouldShowLiveSub() 恢复当前句。
  (function initYdOverlayWatch() {
    const ids = ['modal', 'setupModal', 'courseModal', 'resumeModal',
      'historyModal', 'notesModal', 'cameraPanel', 'screenPanel', 'phonePanel'];
    const mo = new MutationObserver(() => ydSyncVisibility());
    ids.forEach((id) => {
      const el = $(id);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
  })();

  // ------------------------------------------------------------ 实时字幕让位
  // 实时字幕是浮在转写区底部的窄条（.yd-live: position:absolute; bottom:18px）。
  // 它悬在滚动容器底边之上，滚到底时最后一行正文正好被压住，所以要给它让出空间：
  // padding-bottom = 条高 + 18（窄条自身的 bottom 偏移）+ 12（间距），淡出后立即收回。
  // 高度动态量（ResizeObserver）：字号变、英文长句折成两行都跟着重算，不写死像素。
  const LIVE_SUB_GAP_PX = 12;       // 最后一行正文底边到窄条顶边至少留这么宽
  const LIVE_SUB_OFFSET_PX = 18;    // style.css 里 .yd-live 的 bottom
  function liveSubReservePx() {
    const box = $('ydLive');
    if (!box || box.classList.contains('hidden') || !box.classList.contains('is-show')) return 0;
    const h = Math.ceil((box.querySelector('.yd-sub') || box).getBoundingClientRect().height);
    return h > 0 ? h + LIVE_SUB_OFFSET_PX + LIVE_SUB_GAP_PX : 0;
  }
  let livePadApplied = 0;
  function syncLiveSubPad() {
    if (!elTranscript) return;
    const reserve = liveSubReservePx();
    if (reserve === livePadApplied) return;
    livePadApplied = reserve;
    if (!reserve) elTranscript.style.removeProperty('--lt-live-pad');
    else elTranscript.style.setProperty('--lt-live-pad', reserve + 'px');
    // 让位后重新贴底：padding 会撑高 scrollHeight，原来「到底」的位置会露到窄条下面
    if (followTail) scrollToBottom();
  }
  (function initLiveSubPadWatch() {
    if (!elTranscript) return;
    const box = $('ydLive');
    if (box) {
      // is-show / hidden 的每一次变化（含 1.8 秒淡出定时器）都会走这条
      new MutationObserver(() => syncLiveSubPad())
        .observe(box, { attributes: true, attributeFilter: ['class'] });
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => syncLiveSubPad());
      if (box) ro.observe(box);
      const bar = box && box.querySelector('.yd-sub');
      if (bar) ro.observe(bar);      // 一行 ↔ 两行：条高变了立刻重算
    }
    window.addEventListener('resize', syncLiveSubPad);
    syncLiveSubPad();
  })();

  // 自测用：浏览器带假麦克风时，?selftest=1 直接开录，用来回归验证界面
  if (location.search.includes('selftest=1')) {
    setTimeout(() => { start(); }, 400);
  }
})();
