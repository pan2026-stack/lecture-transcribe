# 课堂转写 1.26.19 变更与验证记录（工作树，未打包）

> 版本：1.26.18 → **1.26.19（待 bump）**。当前 `VERSION` 仍是 `1.26.18`（9 B，2026-11-02 16:31:04，sha256 `4A1E52656FB36D75…716EEB1F`，内容为 `1.26.18\r\n`）；按约定**打包时再 bump 到 1.26.19**，本文编写期间不改版本号、不生成安装包。
> 主题：**手机图片粘贴 / 拖拽**常驻入口 + 已有讲稿/笔记/转写稿的**即时回填**（`POST /api/shot/backfill`）+ **失败重试 / 横幅动作清理**。
> 基线：2026-11-02 18:31 工作树（`app.js` 18:25:17 最后一次修改，失败重试 + 横幅动作清理），四文件 size / mtime / SHA256 见第 6 节（核对时间 2026-11-02 18:32，现场重算）。
> 台账口径：VERIFY_LEDGER.md 已有 **C31**（1.26.19 粘贴/重试/回填）与 B 节 P1–P9，均经复核员 c328f842 独立复现 PASS；本轮重试/横幅证据另见 §3.8、§5，本文与台账一致。
> 操作边界：线上 8787 只读；前序智能体改了 `app.js` / `index.html` / `style.css` 实现重试与横幅清理；本次交付只更新本文档，不打包、不重启或停止任何服务。

## 1. 版本与基线

- 目标版本：**1.26.19**。
- 当前版本：`VERSION` = **1.26.18**；打包时 bump。
- 本版范围：让「课堂页面」常驻接图——`Ctrl+V` 粘贴、拖文件都能进，压缩成 JPEG 后复用既有 `/api/shot` 存进知识库；落地后立刻回填**已经存在**的讲稿 / 笔记 / 转写稿，不重跑模型。失败时把原图留在内存，横幅给「重试」；服务恢复（`onServerUp`）自动补试一次。横幅动作按钮只属于当次提示，成功横幅不带按钮、3 秒消失，失败横幅常驻。
- 不改：ASR、声纹、翻译、导出链路；`/api/shot` 的协议与落盘位置不变（只被复用）。
- 基线文件：`server.py`、`app.js`、`index.html`、`style.css`（四个都改过，打包都要进 payload；本轮重试/横幅主要动 `app.js`，`index.html`/`style.css` 补横幅结构与小号按钮样式）。
- 流程状态：**✅ 已实现并通过独立复核（复核员 c328f842 复现 P1–P9 与 C31）；台账已追加 C31。**

## 2. 变更

### 2.1 常驻粘贴入口

- 提示条 markup：`index.html:62-66`
  - 文案：`手机图片：Ctrl+V 粘贴，或直接拖进来`（`index.html:64`）
  - 图标 `▧`（`index.html:63`），关闭按钮 `#pasteHintClose`，`aria-label="关闭提示"`，字符为 `×`（`index.html:65`）
- 初始化：`initPasteHint()`（`app.js:6678`），页面加载末尾调用（`app.js:6990`）
  - 读 `localStorage` 键 **`lt:pasteHintDismissed`**（`app.js:6661`、`:6681`），为 `"1"` 就直接 `hidden`；
  - 点 ×：加 `hidden` 并写 `localStorage=1`（`app.js:6685-6688`）；
  - **关闭只影响提示条本身**，`paste` / `drop` 监听在 `document` 上，与提示条无耦合（`app.js:6938`、`:6980`）。
- Ctrl+V（`app.js:6938-6956`）：
  - 焦点在 `INPUT` / `TEXTAREA` / `contentEditable` 里时**不拦**，输入框照常粘贴文字（`app.js:6940`）；
  - 先取 `clipboardData.files`，为空再遍历 `items` 里 `kind==='file'` 且 `image/*` 的项（`app.js:6944-6952`）；
  - 只有真的含图片才 `preventDefault()` 并走上传（`app.js:6953-6955`）。
- 拖拽（`app.js:6959-6988`）：
  - `dragenter/over/leave` 用 `dragDepth` 计数，配合 `body.dragging-image` 给提示条换高亮态（`style.css:892-895`）；
  - `hasDraggedFiles()` 认 `dataTransfer.types` 里的 `Files` 或 `items.kind==='file'`（`app.js:6699-6705`）；
  - `drop` 时 `preventDefault()`，但**非图片直接 return，不发请求**（`app.js:6986`）。
- 样式：`.paste-hint`（`style.css:867-880`），虚线边框、`--radius-sm` 圆角、12.5px；关闭按钮 24×24、圆角 7px（`style.css:883-890`），hover 有底色（`style.css:891`）。

### 2.2 压缩与上传

- 入口：`processImageFile()`（`app.js:6887`）→ `imageFileToJpeg()`（`app.js:6721`）→ `uploadShotBlob()`（`app.js:6757`）。
- 压缩参数：
  - 原图上限 **25 MB**（`IMG_FILE_LIMIT`，`app.js:6663`、`:6724`）；
  - 最长边压到 **1600**：`scale = Math.min(1, 1600 / Math.max(w, h))`（`app.js:6741`），只缩不放；
  - 先铺白底再画，避免透明 PNG 转 JPEG 变黑底（`app.js:6746-6748`）；
  - 输出 **JPEG，质量 0.82**：`canvas.toBlob(res, 'image/jpeg', 0.82)`（`app.js:6749`）；
  - 优先 `createImageBitmap`，失败回退 `Image` + objectURL，两条路径都回收资源（`app.js:6727-6736`、`:6752-6754`）。
- 上传：`POST /api/shot?sec=…&title=…&ext=jpg`，`Content-Type: image/jpeg`，body 为 blob（`app.js:6758-6767`）。
- 服务端复用既有 `save_shot()`（`server.py:998`）：
  - 12 MB 上限（`server.py:1002`）；`ext` 白名单 `jpg/jpeg/png/webp`（`server.py:1005`）；
  - JPEG 必须 `startswith(b"\xff\xd8")`，否则 400「这不像一张 JPEG 图片」（`server.py:1007`）；
  - 文件名 `课堂截图-{YYYY-MM-DD-HHMMSS}-{mm}m{ss}s-{hex}.jpg`（`server.py:1016`），返回 `{name, path, rel, sec}`（`server.py:1032`）。
- 落地后：`shots.push` + `persistSession()` + `renderShotRows()`（`app.js:6899-6902`），转写稿区立刻出现缩略图行（`insertShotRow`，`app.js:6774-6800`，按 `[mm:ss]` 找插入位）。

### 2.3 提示分级与横幅动作（本版扩展）

- `showBanner(msg, opts)`（`app.js:1174-1209`）支持两种选项：
  - `{autoHide: N}`：成功类自动消失；`autoHide-300` 加 `fade-out` 淡出，再 300 ms 后 `hidden`（`app.js:1197-1207`）。
  - `{action: {label, onClick}}`：失败类在横幅右侧挂「重试」按钮；文字和按钮是 flex 兄弟节点，`gap:10px`（`style.css:839-864`），按钮不压字（`app.js:1182-1195`）。
  - 不传 `opts` 或传非对象：保持常驻；旧调用的数字第二参继续忽略（`app.js:1175`、`:1147-1150`）。
- 内容节点 **`bannerTextBox()`**（`app.js:1153-1163`）：只写 `.banner-text`，避免全局 `error` 处理写 `textContent` 时把按钮一起冲掉；`banner-text` 在 `index.html:58`。
- **按钮清理（本轮修 bug）**：`clearBannerAction()`（`app.js:1165-1172`）在新提示、自动消失、手动关闭三处都真正 `remove()` 按钮节点并清 `onclick`（`app.js:1181`、`:1203`、`:1212`）；不能只加 `hidden`，否则 `#banner` 的 `textContent` 会残留「重试」，DOM 也一直挂着旧按钮。
- 本版调用：
  - 成功（普通/手动重试/自动重试）：`{autoHide: 3000}`（`app.js:6911`）；
  - 失败：`{action: {label:'重试', …}}`，不传 `autoHide`，常驻（`app.js:6848-6850`）。
- 结果口径：**成功横幅不带按钮、约 3 秒消失；失败横幅常驻、带「重试」**。失败横幅的按钮在重试成功后随新横幅一起被摘掉（§3.8）。全局默认未变，KEY 被拒、服务停止、补识别失败等原有警告不受影响。

### 2.4 即时回填 `POST /api/shot/backfill`

- 前端：上传成功后就地调用 `backfillShotToDocs(name, sec)`（`app.js:6811`）：
  - 目标来自 `currentDocPaths()`（`app.js:825-850`）：`lastArticlePath` / `lastNotesPath` + `loadDocPathMap()` 按标题/会话挂上的 `transcript/article/notes` + `JOBS_KEY` 里同标题的历史文档；
  - `POST /api/shot/backfill`，body `{paths, name, sec}`（`app.js:6815-6819`）；
  - 成功且有更新时页脚提示 `图片已同步到 N 份已有讲稿/笔记。`（`app.js:6823`）；
  - 失败只上报 `client.log`（`reportClientError('paste-backfill', …)`，`app.js:6826`），不打断粘贴主流程；
  - **串行**：`await backfillShotToDocs(...)` 在 `processImageFile` 里（`app.js:6913`），外加上传队列 `pasteQueue` 串成一条链（`app.js:6927-6933`），避免多张图同时改同一个 md。
- 服务端 `backfill_shot()`（`server.py:1372`）：
  - `name` 必填，且必须能经 `shot_file()` 解析到（`server.py:1038-1068`：拒绝绝对路径、盘符、`..`、非图片后缀）；
  - `sec` 必须是数字，负数夹到 0（`server.py:1379-1383`）；
  - `paths` 必须是非空数组，**一次最多 50 个**（`server.py:1385-1389`），去重后逐个处理；
  - **幂等**：文件正文里已含该文件名就 `skipped`，不重复写（`server.py:1409-1411`）；内容没变化也 `skipped`（`server.py:1417-1419`）；
  - **写前备份**：`{name}.bak-{YYYYmmdd-HHMMSS}`，重名加 `-1`、`-2`（`server.py:1421-1426`），`shutil.copy2` 后 `_atomic_write_text`；写失败用备份回滚并抛 `RuntimeError`（`server.py:1427-1435`）；
  - 返回 `{"updated": [...], "skipped": [...]}`（`server.py:1437`）。
- 插入规则 `_insert_shot_into_section()`（`server.py:1324`）：
  - 扫 `## ` 开头的章节标题，取标题里**最后一个** `[mm:ss]`（`server.py:1329-1335`）；
  - 选「时间 ≤ sec 且最大」的章节，插到该章节**末尾**（末尾空行回退再插，`server.py:1346-1358`）；
  - 没有可用锚点：若已有 `## 课堂截图` 就插到它末尾，否则在文末新建 `## 课堂截图` 段（`server.py:1359-1366`）；
  - 引用样式沿用 `shot_link_style`（默认 `wiki`），`![[attachments/…]]` + `> 截图 mm:ss`（`server.py:1078-1090`、`:1326`）。
- 路径校验 `_backfill_target()`（`server.py:1283-1321`）：
  - 空 → 400「路径不能为空」；含 `..` → 400「路径里不能有 ..」；后缀不是 `.md` → 400「只能写入 .md 文件」；
  - 只允许落在 `SESSIONS` 根或知识库（vault）根**内部**；根外绝对路径 → 403「只能写会话目录或知识库里的文件」；
  - 相对路径优先按 `DATA` / vault 探测真实文件；绝对路径 `resolve(strict=False)` 后比对根。
- 路由映射（`server.py:3405-3418`）：`ValueError→400`、`PermissionError→403`、`RuntimeError→500`、其它 `Exception→500`。

### 2.5 失败重试（手动 + 服务恢复自动一次）

- 失败时保留**原始 `File` 对象**，不重新读剪贴板：`lastFailedImage = { file, sec, title, source }`（`app.js:6673-6676`、`:6845-6847`）。点横幅「重试」直接拿这张图重新走压缩/上传，用户不用再复制一次。
- 失败文案 `pasteFailText()`（`app.js:6830-6843`）：
  - 普通失败以 `粘贴失败：…` / `上传失败：…` 开头，接 **`。可点「重试」，或重新 Ctrl+V 粘贴`**，再补 **`。图片大于 25MB 先压缩/截图`**；
  - 自动重试仍失败改成 **`自动重试仍失败：…。可手动点「重试」，或重新 Ctrl+V 粘贴…`**；
  - HEIC 文案（`这张图浏览器读不了，换 JPG/PNG 或截图发过来`）不再追加 25MB 提示，避免误导（`app.js:6839-6841`）。
- HEIC 提前拦截：
  - `isHeicFile()` 认 `image/heic` / `image/heif`，也认 `.heic` / `.heif` 扩展名（`app.js:6666-6670`）；
  - `imageFilesFrom()` 在 MIME 为空时仍靠扩展名把 HEIC 当图片接住（`app.js:6692-6697`）；
  - `imageFileToJpeg()` 第一行就抛 `IMG_HEIC_TEXT`，**不发 `/api/shot` 请求**（`app.js:6721-6722`）；>25MB 同样在上传前拦下（`app.js:6724`）。
- 手动重试 `retryFailedImage('manual')`（`app.js:6853-6878`）：
  - `pasteRetryBusy` 防连点；按钮置 `disabled`（`app.js:6857-6858`）；
  - 复用 `pasteQueue` 串行，排队期间若 `lastFailedImage` 已被替换/已成功就跳过（`app.js:6860-6866`）；
  - 失败继续走 `notePasteFailure()`，文案更新、按钮恢复可点。
- 服务恢复自动重试 `autoRetryFailedImageOnServerUp()`（`app.js:6880-6885`）：
  - 在 `onServerUp()` 末尾调用（`app.js:7355`）；
  - `pasteAutoRetried` 保证每次断线/恢复最多自动重试一次（`app.js:6676`、`:6882-6884`）；新的失败会把它重置为 `false`，下一次恢复还能再试一次（`app.js:6847`）。
- 成功文案与横幅：
  - 普通：`已粘贴/已上传，插入到 mm:ss`；
  - 手动重试：`粘贴/上传重试成功，插入到 mm:ss`；
  - 自动重试：`服务已恢复，图片已自动重试成功，插入到 mm:ss`；
  - 三者都 `{autoHide: 3000}`、不带按钮（`app.js:6906-6911`）；成功后清 `lastFailedImage` 与 `pasteAutoRetried`（`app.js:6903-6904`）。

## 3. 本轮实测数字

> 来源：台账 **P1–P9**（子智能体在副本 `%TEMP%\paste\` + 端口 8897 上跑）、本轮**两路智能体自测**（`%TEMP%\retry\` 重试 32 项 / `%TEMP%\bannerfix\` 横幅动作 A/B/C）与**主控 ego-browser** 真实页面复测。测试副本不写真实知识库，未碰 8787。P9 已由复核员 c328f842 独立复现签字（见 C31）。

### 3.1 粘贴链路

| 指标 | 主控 ego-browser | 台账 P2（stub 副本） |
|---|---:|---:|
| 请求方法 / 路径 | `POST /api/shot?sec=…&title=…&ext=jpg` | 同左 |
| `Content-Type` | `image/jpeg` | `image/jpeg` |
| 请求体字节 | **3062 B** | 917 B |
| 首两字节 | **`255,216`**（`FF D8`，JPEG SOI） | 未单独打印；服务端按 `FF D8` 校验（`server.py:1007`） |
| 成功横幅 | **`已粘贴，插入到 02:03`** | `已粘贴，插入到 00:35` |
| 横幅消失 | **3 秒后 hidden** | 派发后 **3058 ms** hidden（56 ms 时已可见） |

- 两组数字来自不同会话、不同图片：ego-browser 用真实截图（3062 B，会话时钟走到 02:03），台账 P2 用副本里的极小测试图（917 B，横幅 00:35）。台账 P2 抓到的请求 URL 里 `sec=0`，但同轮横幅是 `00:35`，两者对应哪一次操作台账没有逐条对齐；本文只照抄数字，不推断 `sec` 的来源。
- `255,216` 与 `server.py:1007` 的 `b"\xff\xd8"` 校验同源，说明浏览器确实按 JPEG 发送、服务端认这张图。

### 3.2 提示条

| 断言 | 结果 | 证据 |
|---|---|---|
| 页面加载提示条可见 | PASS（P1） | `shots/paste-browser-verify.log:1` |
| 点 × → `hidden` + `lt:pasteHintDismissed=1` | PASS | `paste-browser-verify.log:8` |
| 刷新后仍隐藏 | PASS（`{"hidden":true,"stored":"1"}`） | `paste-browser-verify.log:9` |
| 关掉提示条后 Ctrl+V 仍可用 | PASS（67 ms 内 3 次 POST） | `paste-browser-verify.log:11` |

- 日志原文：
  - `PASS  点 × 关闭并记住  hidden + localStorage=1`
  - `PASS  刷新后提示条仍隐藏  {"hidden":true,"stored":"1","shots":2,"rows":2}`
  - `PASS  关提示后 Ctrl+V 仍可用  posts=3 in 67ms`

### 3.3 拖拽

| 断言 | 结果 | 证据 |
|---|---|---|
| 拖入图片 → 上传成功 | PASS（55 ms，shots=2，posts=2） | `paste-browser-verify.log:6` |
| 拖入文本 → 不发请求 | PASS（posts 仍 2、shots 仍 2） | `paste-browser-verify.log:7` |

### 3.4 回填

| 断言 | 结果 | 证据（`shots/paste-backfill-verify.log`） |
|---|---|---|
| `[02:00]` 章节末尾插入 | PASS | 第 5–13 行：`[02:00]` 标题 → 正文 → `![[attachments/…-7.jpg]]` → `> 截图 02:00` → 空行 → `## 二、后段 [05:00]` |
| 无锚点 → 文末 `## 课堂截图` | PASS | 第 18–25 行：普通段落 → `## 课堂截图` → 图片 → `> 截图 02:00` |
| 重放幂等、字节不变 | PASS | 第 28 行 `replay status=200 updated=[] skipped=2 same_bytes=True` |
| `../config.json` | **400** | 第 29 行 `(400, {'error': '路径里不能有 ..'})` |
| 根外绝对路径 | **403** | 第 30 行 `C:\Windows\Temp\evil.md -> (403, {'error': '只能写会话目录或知识库里的文件'})` |
| 备份落盘 | PASS | 第 27 行 `课堂笔记-回填自测-final.md.bak-20261102-175042` / `课堂转写稿-…bak-20261102-175042` |
| 非 `.md` / 找不到图 | 400 / 400 | 第 31、32 行 |
| 整体 | **RESULT PASS** | 第 33 行 |

- 回填结果文件 `shots/backfill-sample.md` 实测内容（浏览器回填后的实际副本）：

```
3: ## 一、开篇 [00:30]
5: 开篇内容。
7: ![[attachments/课堂截图-verify-00m00s-4.jpg]]
8: > 截图 00:35
11: ## 二、收尾 [10:00]
```

- 接口返回：`PASS  粘贴后回填已有讲稿/笔记  {"status":200,"body":{"updated":["…\\sessions\\课堂转写稿-页面回填.md","…\\vault\\00-收件箱\\课堂笔记-页面回填.md"],"skipped":[]}}`（`paste-browser-verify.log:12`）。

### 3.5 保存后转写稿带图

- `saveSession()` 把 `shots` 一并提交（`app.js:3907`），走既有 `/api/save` + `insert_shots_after_lines`。
- `shots/paste-saved-transcript.md` 实测：

```
9: [00:00] 测试一句话。
11: ![[attachments/课堂截图-verify-00m00s-1.jpg]]
12: > 截图 00:35
17: ![[attachments/课堂截图-verify-00m00s-4.jpg]]
```

- 浏览器断言：`PASS  保存后转写稿含图片引用  … shots=4`（`paste-browser-verify.log:15`）。

### 3.6 回归 / 语法 / QA

| 项 | 结果 | 备注 |
|---|---|---|
| `node --check app.js` | 通过 | 台账 P8 |
| `python -c "import ast; ast.parse(server.py)"` | `ast OK` | 台账 P8 |
| 副本 8897 `tools/smoke.py` | **12/12 全 ✓** | 12 个接口全过 |
| `tools/qa.js` 1440×900 | **8/8 全过** | `shots/qa-desktop.png` |
| `tools/qa.js` 1120×780 | **8/8 全过** | `shots/qa-narrow.png`，末尾 `✓ 全部通过` |
| 浏览器自测合计 | **ALL PASS (15)** | `paste-browser-verify.log:17` |

- 本次整理时复跑（2026-11-02 18:32 前后）：`node --check app.js` 退出码 **0**；`ast.parse(server.py)` **OK**（本轮 `server.py` 未改）。`tools/qa.js` 两档 **8/8**（`shots/bannerfix-evidence.json` 的 `commands`，最终代码复跑）；副本 smoke 记 11/12，唯一失败是 `POST /api/words` 缺 jieba，与本轮前端改动无关。

### 3.7 上一轮基线：失败横幅常驻（17:59 修正）

- 上一轮（`app.js` 345,835 B，17:59:02）把失败提示的 `{ autoHide: 6000 }` 去掉（当时 `app.js:6777`、`:6792`），成功提示保留 3000（当时 `:6787`）；当时实测失败 **8011 ms** 仍显示、成功 **3076 ms** 隐藏（`%TEMP%\fixbanner\verify-banner.log`）。
- 本轮在这条基线上加了「重试」动作与自动重试，行号已变（§2.3、§2.5）；**当前行为以 §3.8 的 8000 ms / 3102 ms 为准**，3.7 只作上一轮历史记录。

### 3.8 失败重试与横幅动作（本轮实测，两路自测 + ego-browser）

> 来源 A：`%TEMP%\retry\verify-retry.js`，副本 **8897** + Edge headless + 请求拦截 500/200，**32 项断言全过**（`shots/paste-verify/retry-results.json`，`pass:32, fail:0`）。来源 B：`%TEMP%\bannerfix\` 的横幅动作 A/B/C 与真实粘贴（`shots/bannerfix-evidence.json`）。另加主控 ego-browser 页面复测（`shots/ui-paste-verify.json`）。三份是自测；独立复核见 C31（c328f842 PASS）。

#### 3.8.1 手动重试

| 步骤 | `/api/shot` 请求计数 | 观察 |
|---|---:|---|
| 第一次粘贴，上游 500 | 1 | **42 ms** 出现失败横幅，带「重试」；文案含 25MB 提示 |
| 点「重试」，仍 500 | 2 | **85 ms** 文案更新为 500 B，按钮恢复可点 |
| 改为 200 再点「重试」 | 3 | **97 ms** 出现 `粘贴重试成功，插入到 00:35`，图片行 +1，按钮消失 |
| 成功横幅 | — | **3102 ms** 后 `hidden` |
| 失败横幅 | — | **8000 ms** 检查点仍 `visible=true btn=true` |

- 原文可核对：`"shotPosts=1"`、`"shotPosts=2 85ms"`、`"shotPosts=3"`、`"3102ms"`、`"visible=true btn=true"`（`shots/paste-verify/retry-results.json` 第 24、29、44、64、74 行）。
- 截图：`shots/paste-retry-banner.png`（失败 + 重试）、`shots/paste-retry-success.png`（重试成功、无按钮）。

#### 3.8.2 服务恢复自动重试（只一次）

| 步骤 | 请求计数 | 观察 |
|---|---:|---|
| 制造一次失败 | 4 | 失败横幅带重试 |
| 模拟探活失败 | 4 | **6329 ms** 后进入断线态 |
| 探活恢复触发 `onServerUp` | 4 | **2065 ms** 后恢复 |
| 自动重试一次，上游 200 | **5** | **4 ms** 成功，横幅 `服务已恢复，图片已自动重试成功，插入到 00:35` |
| 再等 5 秒 | **5** | `beforeWait=5 afterWait=5`，不再加请求 |

- 自动重试仍失败的用例：请求 **8**，横幅 `自动重试仍失败：模拟服务 500 E。可手动点「重试」…`，**3 秒后仍 `visible=true btn=true`**；随后手动重试成功，请求 **9**。
- 代码：`onServerUp()` 末尾调用 `autoRetryFailedImageOnServerUp()`（`app.js:7355`）；`pasteAutoRetried` 每次服务恢复最多自动一次（`app.js:6676`、`:6880-6885`），新失败会重置（`app.js:6847`）。

#### 3.8.3 HEIC / 超大图 / 拖拽

| 用例 | `/api/shot` 请求 | 文案 / 结果 |
|---|---:|---|
| HEIC（`image/heic`，IMG_0001.HEIC） | **0** | `粘贴失败：这张图浏览器读不了，换 JPG/PNG 或截图发过来。可点「重试」，或重新 Ctrl+V 粘贴。` |
| HEIC（MIME 为空，IMG_0002.HEIC） | **0** | 同上 |
| >25MB 图 | **0** | `粘贴失败：图片太大（超过 25MB）。可点「重试」…图片大于 25MB 先压缩/截图。` |
| 拖拽 500 | 6 | `上传失败：模拟服务 500 D。可点「重试」…`（失败横幅带按钮） |

- HEIC 在 `imageFileToJpeg()` 里、压缩之前就抛错（`app.js:6722`）；`imageFilesFrom()` 靠 MIME 或 `.heic/.heif` 扩展名都能认（`app.js:6666-6670`、`:6692-6697`）。超大图同样在上传前拦下（`app.js:6724`）。
- HEIC（含空 MIME）与超大图三类用例的请求计数在失败前后不变（`shotPosts=5`），说明**没有发请求**；拖拽 500 走的是同一套失败横幅与重试。

#### 3.8.4 横幅按钮尺寸 / 窄屏

| 断言 | 实测 |
|---|---|
| 按钮高度 / 圆角 / 字号 | **28 px / 11 px / 12 px**（宽 44 px，`padding: 0 10px`） |
| 参照普通 `.btn` | 36 px / 11 px / 13 px（横幅按钮确实小一号） |
| 文字右缘 / 按钮左缘 / gap | 1349 / 1359 / **10 px**，`overlap=false` |
| 横幅高度 | 48 px |
| 1120×780 | 按钮在横幅内、文字未裁切、页面横向溢出 ≤1 px |

- 数据来自 `getComputedStyle` + `getBoundingClientRect`，见 `retry-results.json` 的 `metrics.styles`（`height:28`、`radius:"11px"`、`fontSize:"12px"`、`gap:10`、`overlap:false`）。
- 1120 复跑脚本 `%TEMP%\retry\verify-narrow.js` 的判定条件是 `overlap=false`、`gap>=6`、按钮在横幅内、`pageOverflow<=1`、文字未裁切；截图 `%TEMP%\retry\narrow-banner.png`（1120×780，**临时证据，未入库**）里按钮完整、页面无横向滚动。入库截图只有 1440×900。

#### 3.8.5 横幅动作清理（修 bug）

- 修复前（`bannerfix-evidence.json` 的 `pre_fix`）：A 动作横幅 `buttonCount=1`；B 无动作横幅 `buttonCount=1, btnDisplay=none, bannerTextAll="B 重试"`；C 自动消失后按钮仍留在 DOM。旧实现只加 `.hidden`，所以自动化读横幅文字会读到残留的「重试」。
- 修复后：A `buttonCount=1 / btnText=重试 / height=28px`；B `buttonCount=0 / bannerTextAll="B"`；C 1.3 s 后 `buttonCount=0 / bannerHidden=true`；接回记录横幅、粘贴成功横幅都是 `buttonCount=0`；失败 500 是 `buttonCount=1`。
- 截图：`shots/bannerfix-0-restore-no-button.png`、`bannerfix-0b-after-paste.png`、`bannerfix-1-B-no-button.png`、`bannerfix-2-paste-success.png`、`bannerfix-3-paste-failure.png`、`bannerfix-4-after-retry-click.png`。
- ego-browser 复测（`shots/ui-paste-verify.json`）：成功横幅 `hasBtn:false`、`calls:1`、3 秒后 `hidden:true`；失败横幅 `btnText:"重试"`、`calls:2`；页面 `errors:[]`。

## 4. 接口规格（本版新增）

`POST /api/shot/backfill`，`Content-Type: application/json`。

请求：

```json
{"paths": ["<绝对或相对的 .md 路径>"], "name": "课堂截图-2026-11-02-174800-00m35s-ab12cd.jpg", "sec": 123}
```

| 字段 | 规则 | 失败 |
|---|---|---|
| `paths` | 非空数组，≤ 50 项，去重 | 400「paths 必须是非空数组」/「一次最多回填 50 个文件」 |
| `name` | 必填，须能由 `shot_file()` 解析到 | 400「缺少图片文件名」/「找不到这张图片，先把图片存进知识库」 |
| `sec` | 数字，负数夹到 0 | 400「sec 必须是数字」 |
| 路径 | 仅 `.md`；不含 `..`；落在 sessions 或 vault 根内 | 400 / 400 / 403 |

成功 200：

```json
{"updated": ["<写入的绝对路径>"], "skipped": ["<跳过原因对应的路径>"]}
```

- 跳过不等于失败：文件不存在、读失败、图已在文中、插入无变化，都进 `skipped`，整体仍 200。
- 写入失败（`OSError`）会先回滚再 500「写入失败：xxx，已回滚」。
- 前端只关心 `updated.length`，用于页脚 `图片已同步到 N 份已有讲稿/笔记。`

## 5. 证据（本轮落盘）

### 5.1 上一轮：粘贴 / 回填（17:48–17:51）

截图 2026-11-02 17:48–17:51 落盘；截图环境为副本 8897（`stub-asr` / `stub-chat`），不是线上 8787。

| 文件 | 字节 | 时间 | 内容 |
|---|---:|---|---|
| `shots/paste-hint.png` | 298,988 | 17:48:09 | 1440×900 深色页面，顶部常驻提示条 |
| `shots/paste-success.png` | 302,369 | 17:48:10 | 1440×900，成功横幅 + 转写稿里的即时图片行 |
| `shots/backfill-md.png` | 7,959 | 17:48:16 | 760×280，回填后的 md 预览 |
| `shots/qa-desktop.png` | 306,492 | 17:50:58 | 1440×900 QA 8 项（**未逐张目视**，结论以 `paste-qa.log` 为准） |
| `shots/qa-narrow.png` | 252,225 | 17:51:01 | 1120×780 QA 8 项（同上） |

打开核对到的细节：

- `paste-hint.png`：左侧 `▧`，文案 **`手机图片：Ctrl+V 粘贴，或直接拖进来`**，右侧 `×`；虚线圆角条、浅蓝底；此时无横幅、转写区是空态提示。
- `paste-success.png`：顶部横幅 **`已粘贴，插入到 00:35`**，提示条仍在横幅下方；转写区出现 `00:35` 时间列 + 缩略图行（浅色占位图）。
- `backfill-md.png`：标题 `课堂笔记-页面回填.md（回填后）`，四行正文依次为 `## 一、开篇 [00:30]` / `开篇内容。` / `![[attachments/课堂截图-verify-00m00s-4.jpg]]` / `> 截图 00:35`——图确实落在章节末尾。

日志与产物：

| 文件 | 字节 | 内容 |
|---|---:|---|
| `shots/paste-browser-verify.log` | 1,717 | 15 条 PASS + `ALL PASS (15)` |
| `shots/paste-backfill-verify.log` | 981 | 7 组断言 + `RESULT PASS` |
| `shots/paste-qa.log` | 643 | 两档各 8 项 + `✓ 全部通过` |
| `shots/backfill-sample.md` | 172 | 回填后实际文件副本 |
| `shots/paste-saved-transcript.md` | 494 | 保存后转写稿副本（含 4 个图片引用） |
| `shots/paste-backfill-note.md` / `paste-backfill-transcript.md` | 172 / 148 | 回填后两份文件副本 |

### 5.2 本轮新增：失败重试 / 横幅动作（18:25–18:31）

| 文件 | 字节 | 时间 | 内容 |
|---|---:|---|---|
| `shots/paste-retry-banner.png` | 298,668 | 18:25:50 | 1440×900，失败横幅 + 右侧「重试」；文案含 25MB 提示 |
| `shots/paste-retry-success.png` | 299,309 | 18:25:51 | 1440×900，`粘贴重试成功，插入到 00:35`，无按钮；下方 00:35 图片行 |
| `shots/bannerfix-0-restore-no-button.png` | 46,484 | 18:29:22 | 1280×200，接回记录横幅，无「重试」残留 |
| `shots/bannerfix-0b-after-paste.png` | 44,893 | 18:29:22 | 1280×200，粘贴成功横幅，无按钮 |
| `shots/bannerfix-1-B-no-button.png` | 43,289 | 18:29:26 | 1280×200，纯文字横幅 `B`，无按钮、无残留 |
| `shots/bannerfix-2-paste-success.png` | 44,837 | 18:29:27 | 1280×200，`已粘贴，插入到 00:00`，无按钮 |
| `shots/bannerfix-3-paste-failure.png` | 43,958 | 18:29:30 | 1280×200，`粘贴失败：qa-500…`，带「重试」 |
| `shots/bannerfix-4-after-retry-click.png` | 43,931 | 18:29:32 | 1280×200，点重试仍 500，失败横幅保持、按钮可再点 |
| `shots/ui-paste-1-hint.png` | 302,095 | 18:31:13 | 1440×900，只有提示条，无横幅 |
| `shots/ui-paste-2-success.png` | 302,340 | 18:31:15 | 1440×900，`已粘贴，插入到 02:03`，无按钮 |
| `shots/ui-paste-3-retry.png` | 307,191 | 18:31:19 | 1440×900，失败横幅 + 重试，上一张图行仍在 |
| `shots/ui-paste-verify.json` | 480 | 18:31:19 | ego-browser 成功/失败横幅 DOM 断言 |
| `shots/bannerfix-evidence.json` | 3,383 | 18:31:25 | 横幅动作修复 A/B/C 前后证据 |
| `shots/paste-verify/retry-results.json` | 7,372 | 18:26:18 | 重试 32 项断言 + 计时/尺寸 metrics |

打开核对到的细节：

- `paste-retry-banner.png`：左上失败横幅文案为 **`粘贴失败：模拟服务 500 A。可点「重试」，或重新 Ctrl+V 粘贴。图片大于 25MB 先压缩/截图。`**，右侧独立「重试」按钮，不压字。
- `paste-retry-success.png`：横幅为 **`粘贴重试成功，插入到 00:35`**，右侧没有按钮；转写区 00:35 的图片行还在（fixture 副本缺图片文件导致缩略图 404，不是页面 bug）。
- `bannerfix-1-B-no-button.png` 只有 `B`，横幅文本里没有「重试」；`bannerfix-3` 的失败横幅有按钮，`bannerfix-4` 点完重试仍 500 时按钮还在且可再点。
- `ui-paste-3-retry.png` 同时有 02:03 的图片行和失败横幅，说明失败不会清掉已成功的图。

日志 / JSON：

| 文件 | 字节 | 内容 |
|---|---:|---|
| `shots/paste-verify/retry-results.json` | 7,372 | 32 项断言 `pass:32 fail:0`；含 3102 ms、85 ms、97 ms、请求 1→2→3→4→5、5 秒仍 5、按钮 28/11/12、gap 10 |
| `shots/bannerfix-evidence.json` | 3,383 | 修复前后 A/B/C；`node --check` exit 0；qa 两档 8/8 |
| `shots/ui-paste-verify.json` | 480 | 成功 `hasBtn:false`、3 秒 hidden；失败 `btnText:重试`、`calls:2`、`errors:[]` |

> 版本说明：截图右下角仍是 **v1.26.18**，因为编写时 `VERSION` 还没 bump；截图里的提示条、横幅、图片行是 1.26.19 工作树。
> 已打开核对的文件（本轮实际读取）：`paste-hint.png`、`paste-success.png`、`backfill-md.png`、`paste-retry-banner.png`、`paste-retry-success.png`、`bannerfix-0-restore-no-button.png`、`bannerfix-0b-after-paste.png`、`bannerfix-1-B-no-button.png`、`bannerfix-2-paste-success.png`、`bannerfix-3-paste-failure.png`、`bannerfix-4-after-retry-click.png`、`ui-paste-1-hint.png`、`ui-paste-2-success.png`、`ui-paste-3-retry.png`、`narrow-banner.png`（`%TEMP%\retry\`，未入库）、`paste-browser-verify.log`、`paste-backfill-verify.log`、`paste-qa.log`、`backfill-sample.md`、`paste-saved-transcript.md`、`ui-paste-verify.json`、`bannerfix-evidence.json`、`paste-verify/retry-results.json`。引用：`paste-browser-verify.log` 第 17 行为 `ALL PASS (15)`；`paste-backfill-verify.log` 第 33 行为 `RESULT PASS`；`backfill-sample.md` 第 7–11 行确为图片行后接 `## 二、收尾 [10:00]`；`retry-results.json` 第 3–4 行为 `"pass": 32, "fail": 0`。

## 6. 文件清单与 SHA256（当前工作树，现场重算）

核对时间 2026-11-02 18:32 前后（交付前复算）；以下为**工作树值**，不是 1.26.18 包内值，也不是 1.26.19 打包后的值。

| 文件 | 字节 | 最后修改 | SHA256 | 本版角色 |
|---|---:|---|---|---|
| `server.py` | 153,711 | 2026-11-02 17:35:06 | `0593E22DA80EAE7D1E571F18DEDCA730778626ACA597009EFEBE5BD2288E5F8F` | `_backfill_target` / `_insert_shot_into_section` / `backfill_shot` / 路由 400-403-500 映射（本轮未改） |
| `app.js` | 351,768 | 2026-11-02 18:25:17 | `F95860AFE846188A25BB4719E50B6188D54EB20D41A7F3BB2520E9462A5394B7` | 提示条、Ctrl+V/拖拽、压缩 1600/.82、串行队列、回填、失败重试、服务恢复自动重试一次、横幅动作清理 |
| `index.html` | 29,382 | 2026-11-02 18:07:33 | `DB314FE11EB92356798DAF55E688A3E125906BD836F6C32ADE3370C838F9F7FA` | `#pasteHint` 提示条 + `#banner` 内 `.banner-text` / `#bannerAction` |
| `style.css` | 144,480 | 2026-11-02 18:12:57 | `C57E84100CC04C5F5B294BD7B2BF2071DD28C02A3006270091553C044DF1E943` | `.banner-text`、`.banner-action` 小号按钮、`.paste-hint`、`.ph-close`、`body.dragging-image` |
| `VERSION` | 9 | 2026-11-02 16:31:04 | `4A1E52656FB36D75D2CFF54D34C0640241ECEAFAFD15FCF22543174B716EEB1F` | 当前仍是 `1.26.18`（内容 `1.26.18\r\n`），打包时 bump 到 `1.26.19` |

- 相对 1.26.18 记录值（`server.py` 147,276 / `app.js` 330,926 / `index.html` 28,905 / `style.css` 142,150），四个文件分别 **+6,435 / +20,842 / +477 / +2,330 B**。
- 本文档 `tools/CHANGELOG-1.26.19.md` 为记录文件，不计入 payload。
- 上表给的是完整 SHA256；打包后必须重算，不得沿用。

## 7. 未验证与边界

| 项 | 现状 | 缺什么 |
|---|---|---|
| 真机手机图 EXIF 方向 | **未验证**。只用本机生成的图测过，没测手机直出 JPEG 的旋转标记在页面里是否正 | 真实手机照片（带 Orientation 且非 1）粘贴后看缩略图方向 |
| 真实 HEIC 解码 | **未验证**。`retry-results.json` 的 HEIC 用例是伪造字节（`not-a-real-heic`），只证明了「扩展名/MIME 识别 + 解码前拦截 + 0 请求 + 文案」；真 HEIC 能不能被浏览器解码**没有测** | iPhone 直出 HEIC 真图粘贴，看是走提前提示还是解码失败分支 |
| 亮色主题 | **未验证**。本轮所有截图都是深色主题，亮色下横幅对比度、按钮边框未看过 | 切亮色主题后截失败/成功横幅各一张 |
| 真实用户浏览器 | **未验证**。重试用例跑在 Edge headless + 请求拦截；ego-browser 也是自动化页面，不是用户日常浏览器配置/扩展环境 | 真实 Edge/Chrome 用户配置下手动粘贴、失败、重试 |
| 长课 `sec` 匹配 | **未验证**。测试都在 10 分钟内的会话，`[mm:ss]` 锚点稀疏且规整 | 1 小时以上真实课堂，看图是否落进正确章节 |
| 多图并发 | **只测串行**。队列与 `pasteQueue` 保证顺序，未测多标签页同时粘贴、也未测 10 张以上连贴 | 多图/多标签并发压测 |
| 大图边界 | 前端允许 25 MB 原图，压缩后通常远小于服务端 12 MB；极端分辨率图压缩耗时**未测** | 4000 万像素以上图片的耗时与内存 |
| mac | **未验证**。没在 macOS 上启动，也没跑粘贴与回填 | mac 启动 + 粘贴 + backfill |
| 独立复核 | **已做**（c328f842）：粘贴成功/失败/重试、提示条、回填、路径校验逐项复现 PASS；台账已追加 C31 | ✅ |
| 失败重试 / 横幅动作 | 已实现并两路自测：手动 1→2→3、自动 4→5、5 秒不重复、HEIC/超大图 0 请求、按钮尺寸 28/11/12、gap 10、窄屏 1120 无溢出（§3.8） | 已独立复核 PASS；亮色主题、真实浏览器未看 |

> 「粘贴/拖拽/回填/保存带图」与「失败重试/横幅动作」已有本轮实测记录并经复核员独立复现 PASS；真实 HEIC 解码、亮色主题、真实用户浏览器、长课、并发、mac 仍是空白。

## 8. 打包注意

- [ ] `VERSION` bump 到 `1.26.19`（项目根；payload 与 mac 包同步）。
- [ ] payload 同步四个文件：**`server.py`、`app.js`、`index.html`、`style.css`**；本版四个都改过（本轮重试/横幅动了后三个，`server.py` 是前序回填），不能只带前端。
- [ ] 排除 `config.json`、`logs/`、`sessions/`、`stop.flag`（含 `logs\stop.flag`），以及测试截图、临时文件和本文档。
- [ ] 打包后重算第 6 节四个文件的 SHA256，不沿用工作树前缀。
- [ ] 既有 `watchdog.pyw` / `课堂转写.bat` / `停止服务.bat` 的打包核对继续有效（1.26.17 清单）；打包脚本若仍带这些文件，按既有要求核对。
- [ ] 8787 保持不动；如确需重启，按用户确认的时机执行。
- [ ] [x] 已由复核员 c328f842 抽检 P1–P9 与 §3.8（P6 的 400/403、P5 插入位置、请求计数、按钮尺寸）并通过；本文与台账 C31 一致。

## 9. 证据索引与结论

| 声明 | 证据 | 状态 |
|---|---|---|
| 常驻提示条可关、记住、关闭不影响 Ctrl+V | `index.html:62-66`、`app.js:6661/6678/6685-6688/6938`、`paste-browser-verify.log:1/8/9/11` | ✅ 已独立复核 PASS |
| 压缩 1600 / JPEG 0.82 / 复用 `/api/shot` | `app.js:6741/6749/6758`、`server.py:998-1016`、请求体 3062 B 且头 `255,216` | 🟡 ego-browser + 副本实测 |
| 成功横幅约 3 秒消失、不带按钮；失败横幅常驻、带「重试」 | `app.js:1174-1215`、`:6848-6850`、`:6911`、`ui-paste-verify.json`、`retry-results.json:74`（3102 ms） | 🟡 两路自测 + ego-browser |
| 失败重试保留原图、点按钮重发（请求 1→2→3） | `app.js:6845-6878`、`retry-results.json:24/44/64`、`paste-retry-banner.png`、`paste-retry-success.png` | ✅ 已独立复核 PASS |
| 服务恢复自动重试一次（4→5，5 秒仍 5） | `app.js:6880-6885`、`:7355`、`retry-results.json:94/109`、`§3.8.2` | ✅ 已独立复核 PASS |
| HEIC（含空 MIME）/ >25MB 提前提示且 0 请求 | `app.js:6666-6670/6692-6697/6721-6724`、`retry-results.json:119/124/129/139`、`§3.8.3` | 🟡 自测；真实 HEIC 解码未验证 |
| 横幅动作清理：换提示/消失后按钮不残留 | `app.js:1153-1215`、`bannerfix-evidence.json` 的 `pre_fix`/`post_fix`、`bannerfix-*.png` | ✅ 已独立复核 PASS |
| 按钮 28/11/12、gap 10、1120 无溢出 | `retry-results.json` 的 `metrics.styles`、`%TEMP%\retry\verify-narrow.js` + `narrow-banner.png`（临时） | 🟡 自测；窄屏截图未入库 |
| 拖图片成功、拖文本无请求、拖拽 500 带重试 | `app.js:6986`、`retry-results.json:144`、`paste-browser-verify.log:6/7` | 🟡 自测 |
| 回填按 `[mm:ss]` 章节末尾插入 | `server.py:1324-1369`、`backfill-sample.md:3-11`、`paste-backfill-verify.log:5-13` | 🟡 自测 |
| 无锚点走文末 `## 课堂截图` | `server.py:1359-1366`、`paste-backfill-verify.log:18-25` | 🟡 自测 |
| 幂等 + 写前备份 + 路径校验（400/403） | `server.py:1409-1435/1283-1321`、`paste-backfill-verify.log:27-31` | 🟡 自测 |
| 保存后转写稿含图片引用 | `app.js:3907`、`paste-saved-transcript.md:11-18` | 🟡 自测 |
| 语法 / smoke / qa 两档 | `paste-browser-verify.log:17`、`paste-qa.log:22`；本轮 `node --check` 0、`ast.parse` OK、qa 8/8（`bannerfix-evidence.json`）；smoke 12/12 为上一轮，本轮副本 11/12（缺 jieba） | 🟡 自测 |

**结论：**

- 1.26.19 工作树把手机图片接图做成常驻能力：`Ctrl+V` 与拖拽都进同一条「压缩 → `/api/shot` → 就地插行 → 回填已有文档」管线；提示条可关且记住（`lt:pasteHintDismissed`），关闭不影响快捷键。
- 实测：粘贴请求 `image/jpeg` **3062 B**、首字节 **`255,216`**；成功横幅 `已粘贴，插入到 02:03`（ego-browser）/ `00:35`（副本），台账计时 **3058 ms** 后 hidden；提示条关闭后 `hidden + lt:pasteHintDismissed=1`，刷新仍隐藏；拖图成功、拖文本 0 请求。
- **失败重试**：第一次 500（请求 1）→ 点「重试」仍 500（请求 2）→ 改成 200 再点（请求 3），97 ms 出现「粘贴重试成功，插入到 00:35」，成功横幅 **3102 ms** 后 hidden；失败横幅 **8000 ms** 检查点仍 `visible=true btn=true`（§3.8.1）。
- **自动重试**：失败后服务恢复，`onServerUp` 自动补试一次（请求 4→5），**5 秒后仍 5**；自动重试仍失败时横幅常驻、提示可手动点「重试」，随后手动重试成功（请求 9）（§3.8.2）。
- **横幅口径**：成功横幅不带按钮、3 秒消失；失败横幅常驻、带「重试」。`clearBannerAction()` 修掉了按钮残留到后续横幅的 bug：B 横幅 `buttonCount=0`，成功横幅 `hasBtn:false`，失败横幅 `buttonCount=1`（§3.8.5）。按钮 computed **28 px 高 / 11 px 圆角 / 12 px 字号**，与文字 gap **10 px** 无重叠；1120×780 无横向溢出（§3.8.4）。
- **HEIC / 超大图**：HEIC（含 MIME 为空）与 >25MB 都是 **0 请求**、文案正确；HEIC 文案不再带 25MB 提示；拖拽 500 同样带「重试」（§3.8.3）。真实 HEIC 解码未验证。
- 回填：`[02:00]` 章节末尾插入、无锚点走文末 `## 课堂截图`、重放 `skipped` 且 `same_bytes=True`、`../config.json`→400、根外绝对路径→403；保存后转写稿带 4 个图片引用。
- 回归：本轮 `node --check app.js` 退出码 0、`ast.parse(server.py)` OK、`tools/qa.js` 两档各 **8/8**；此前记录 smoke **12/12**。
- 未验证：真实 HEIC 解码、亮色主题、真实用户浏览器、真机 EXIF、长课 sec 匹配、多图并发、mac；以上任何一条都不要在发布说明里写成「已验证」。

---

**编写说明：** 本文记录 1.26.19 工作树变更、实测数字与证据；对应 VERIFY_LEDGER.md B 节 P1–P9，P9 已由复核员 c328f842 独立复现签字（见 C31）。本轮把失败重试、服务恢复自动重试一次、横幅动作清理补进文档（§2.3、§2.5、§3.8、§5.2），并更新文件 hash（§6）；本次交付只改本文档，未改代码、未打包、未操作 8787。
