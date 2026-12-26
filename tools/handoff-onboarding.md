# 首次配置 / 「文件到底存哪」——后端交接给前端

> 面向正在改 `index.html` / `style.css` / `app.js`（首次配置弹窗）的同学。
> 后端改动只在 `server.py`，本文里列出的字段和接口都已经在临时拷贝（端口 8899）里跑通。
> 本文不要求你改 `server.py`，照着第 2、3、4 节接就行。

---

## 0. 一句话结论

**在可写目录里，KEY 是能存住的**（实测：保存 → 真的杀掉进程 → 重启 → `has_key` 还是 `true`）。
用户觉得「每次都要重输」，直接原因是这两条：

1. **首次向导的触发条件写错了**：现在是 `!cfg.has_key || !cfg.has_notes_key`。
   笔记 KEY 是可选的，学生只填了语音识别 KEY 时，`has_notes_key` 永远是 `false`，
   于是**每次刷新/重开页面都会再弹一次向导**，而向导里两个输入框本来就是空的，
   用户看到的就是「又要我输一遍，肯定没保存」。
   实测只填一个 KEY 时：`has_key: true`、`has_notes_key: false`、`setup_required: false`。
2. **程序目录可能根本写不进去**：同学把文件夹放在 `C:\Program Files`、只读共享盘、
   或者直接在压缩包里双击运行时，`config.json` 要么写不进去、要么每次运行都在新的临时目录。
   旧版这里的行为是：
   - 目录里没有 `config.json`：启动时 `CONFIG_PATH.write_text(...)` 直接抛
     `PermissionError`，进程崩掉（把报错藏在 bat 窗口里）；
   - 有 `config.json` 但写不进去：`POST /api/config` 返回 400，
     `error` 只有 `保存配置失败：[Errno 13] Permission denied: ...`，没有一句人话提示；
     用户关掉弹窗，下次打开照样空向导 → 再次「重输」。

这次后端把第 2 类问题兜住了（自动换可写目录 + 明确的 `hint` + 原子写）；
第 1 类必须前端改触发条件，后端已经把判断结果放在 `setup_required` 里。

---

## 1. 实测证据（临时拷贝，端口 8899）

| 场景 | 结果 |
| --- | --- |
| 新装，`GET /api/config` | `has_key: false`、`has_notes_key: false`、`setup_required: true` |
| `POST /api/config` 带两个 KEY（`saveConfig` 同款 body） | 200，`has_key: true`、`has_notes_key: true` |
| 杀掉 8899（ping 变 connection refused）再启动 | `has_key: true`、`has_notes_key: true`、`config.json` 里两个 KEY 都在 |
| 只填语音识别 KEY | `has_key: true`、`has_notes_key: false`、**`setup_required: false`** |
| `config.json` 设只读后保存 | 500，返回 `error` + `hint` + `config_path` + `data_dir` + `data_writable`（见 4.2） |
| 整个程序目录不可写（icacls 拒绝写入）启动 | 不再崩：自动落到 `%LOCALAPPDATA%\LectureTranscribe\data`，`data_fallback: true`，`config.json` 写在新目录 |
| 程序目录不可写但旧目录有 `config.json` | 启动时自动把旧配置复制到新目录，KEY 不用重填（两个方向都测了） |
| 程序目录和备用目录都不可写 | 服务照样起来，`data_writable: false`，保存时返回明确 `hint` |

> 说明：`config.json` 的只读测试用的是 `attrib +R`；目录不可写用的是对临时目录加
> `(W)` 拒绝 ACL，都在临时拷贝里做的。线上 8787 我只在开始时发过一个只读的 `/api/ping`，
> 没有写过配置、没有 kill、没有重启。

---

## 2. `GET /api/config` 新增字段（全部向后兼容）

原字段一个没改；新增：

| 字段 | 类型 | 含义 / 前端怎么用 |
| --- | --- | --- |
| `data_dir` | string | **实际**在用的数据目录。正常就是程序目录；不可写时会变成 `%LOCALAPPDATA%\LectureTranscribe\data`。不要硬编码。 |
| `config_path` | string | `config.json` 的完整路径（展示「KEY 存在哪」）。 |
| `data_writable` | bool | 服务端**现场**写一个临时文件探测的结果。`false` = 现在保存也会失败，必须提醒用户。 |
| `data_fallback` | bool | 是否已经因为程序目录不可写而换了数据目录。 |
| `data_fallback_reason` | string | 换目录的原因（可直接展示）。没换时是空串。 |
| `program_dir` | string | 程序/安装目录（只读也可能）。 |
| `sessions_dir` | string | 转写稿、讲稿、断点音频、fallback 笔记的落点。 |
| `notes_dir` | string | **笔记此刻实际会写进哪**：收件箱配了且目录存在 → 收件箱；否则 → `sessions_dir`。 |
| `notes_dir_source` | string | `"obsidian"` 或 `"sessions"`，配合 `notes_dir` 解释。 |
| `notes_fallback_dir` | string | 收件箱没配 / 不存在时笔记的兜底目录（=`sessions_dir`）。 |
| `default_inbox` | string | **建议值**，不是当前落盘位置：`%USERPROFILE%\Documents\课堂转写`。用户点「用这个位置」时才写进 `obsidian_inbox`。 |
| `setup_required` | bool | **只有两个 KEY 都没有** 才是 `true`。首次向导只应在这个为 `true` 时自动弹（见 3.1）。 |
| `obsidian_inbox` / `obsidian_ok` | string / bool | 没变；`obsidian_ok` 现在用 `Path.expanduser()` 判断，相对路径/`~` 也能正确判断。 |

`version` 顺带修了 BOM：以前 VERSION 文件带 BOM 时页脚会显示成 `﻿1.26.10`，现在正常。

### 2.1 返回示例（节选）

```json
{
  "base_url": "https://api.siliconflow.cn/v1",
  "has_key": true,
  "key_hint": "****1111",
  "has_notes_key": false,
  "notes_key_hint": "",
  "obsidian_inbox": "",
  "obsidian_ok": false,
  "data_dir": "C:\\Users\\me\\AppData\\Local\\LectureTranscribe\\data",
  "config_path": "C:\\Users\\me\\AppData\\Local\\LectureTranscribe\\data\\config.json",
  "data_writable": true,
  "data_fallback": true,
  "data_fallback_reason": "程序目录没有写权限：C:\\Program Files\\课堂转写",
  "program_dir": "C:\\Program Files\\课堂转写",
  "sessions_dir": "C:\\Users\\me\\AppData\\Local\\LectureTranscribe\\data\\sessions",
  "notes_dir": "C:\\Users\\me\\AppData\\Local\\LectureTranscribe\\data\\sessions",
  "notes_dir_source": "sessions",
  "notes_fallback_dir": "C:\\Users\\me\\AppData\\Local\\LectureTranscribe\\data\\sessions",
  "default_inbox": "C:\\Users\\me\\Documents\\课堂转写",
  "setup_required": false,
  "version": "1.26.10",
  "build": "11-01 09:38:17"
}
```

示例是「程序装在 Program Files、已回退到用户目录」的场景（所以 `program_dir` 和 `data_dir` 不一样）；
正常绿色版运行时 `data_dir` 就是程序目录、`data_fallback: false`。

> `window.__BOOT_CONFIG` 注入的也是同一份 `public_config()`，所以页面首次渲染不用额外请求
> 就能拿到这些字段；`/api/config` 的返回值与它一致。

---

## 3. 前端要改的地方（照着做即可）

### 3.1 首次向导触发条件（必须改，这是「反复输入」的直接原因）

`app.js` 现在（`applyConfig()` 里，约 2521-2526 行）：

```js
const setupModal = $('setupModal');
if (setupModal && !setupHandled && (!cfg.has_key || !cfg.has_notes_key)) {
  ...
}
```

改成：

```js
const setupModal = $('setupModal');
// 后端算好的：only 两个 KEY 都没有 = true；只有一个时不要自动弹
const needSetup = (typeof cfg.setup_required === 'boolean')
  ? cfg.setup_required
  : (!cfg.has_key && !cfg.has_notes_key);   // 兼容老后端
if (setupModal && !setupHandled && needSetup) {
  $('setupSfKey').placeholder = cfg.has_key ? '已配置，留空表示不改' : 'sk-...';
  $('setupDsKey').placeholder = cfg.has_notes_key ? '已配置，留空表示不改' : 'sk-...';
  setupModal.classList.remove('hidden');
}
```

**不要再使用 `!has_key || !has_notes_key`。**
另外 `setupHandled` 只存在内存里，刷新就忘；建议「稍后」关闭时写
`sessionStorage.setItem('setupDismissed', '1')`，下次刷新同一次浏览器会话里不再弹，
但**不要写 localStorage 永久记住**——没配好的人需要下次还会被提醒。

### 3.2 只缺一个 KEY：顶部一行可点开的提示（不要弹窗）

在 `applyConfig()` 末尾补：

```js
const missing = [];
if (!cfg.has_key) missing.push('语音识别 KEY');
if (!cfg.has_notes_key) missing.push('生成笔记 KEY');

const tip = $('keyTip');   // 建议在顶栏加一个 <button id="keyTip" class="key-tip hidden"></button>
if (tip) {
  if (!needSetup && missing.length) {
    tip.textContent = `还差${missing.join('、')}，点这里去设置`;
    tip.classList.remove('hidden');
    tip.onclick = () => { hideBanner(); $('modal').classList.remove('hidden'); };
  } else {
    tip.classList.add('hidden');
    tip.onclick = null;
  }
}
```

没有新 DOM 的话，最小改法是用 banner：

```js
if (!needSetup && missing.length) {
  showBanner(`还差${missing.join('、')}，点这里去设置`);
  elBanner.onclick = () => { hideBanner(); $('modal').classList.remove('hidden'); };
}
```

同时让 `hideBanner()` 里 `elBanner.onclick = null`，避免错误提示继承「点开设置」的行为。
注意 `loadConfig()` 里先 `hideBanner()` 再 `applyConfig()`，所以 banner 方案每次拉配置都会重新显示。

### 3.3 保存失败要把 `hint` 原样显示出来

`POST /api/config` 写失败时返回 **HTTP 500**，body：

```json
{
  "ok": false,
  "error": "配置没保存成功：拒绝访问。（D:\\课堂转写\\config.json）",
  "hint": "config.json 写不进去：文件可能是只读的、被杀毒软件锁住了，或当前用户对 D:\\课堂转写 没有写权限。请右键 config.json → 属性 → 取消「只读」；还不行就把整个程序文件夹移到「桌面 / 文档 / D 盘」这类可写位置再运行。",
  "config_path": "D:\\课堂转写\\config.json",
  "data_dir": "D:\\课堂转写",
  "data_writable": false
}
```

两个保存入口都要改（**先读 body，再看 `res.ok`**，否则 500 时会把 hint 吞掉）：

```js
const res = await fetch('/api/config', { method: 'POST', headers: {...}, body: JSON.stringify(body) });
const cfg = await res.json().catch(() => ({}));
if (!res.ok || cfg.error) {
  const msg = [cfg.error || ('HTTP ' + res.status), cfg.hint].filter(Boolean).join('\n');
  showBanner(msg);            // 设置弹窗
  // 向导里：setSetupHint(msg, true);
  return;
}
```

- 向导里用 `setSetupHint(msg, true)`，并在 CSS 给 `#setupHint { white-space: pre-line; }`，
  否则 `\n` 不会换行。
- 设置弹窗里如果 banner 不方便显示多行，也可以只显示 `cfg.hint`（它本身就是完整的一句话）。
- 不要在失败后 `loadConfig()` 或关弹窗——失败的保存不会写盘，关掉只会让用户以为成功了。

### 3.4 「落盘位置」区块（首次向导 + 设置弹窗都要有）

**要展示的字段（全部来自 `cfg`，不要自己拼路径）：**

```text
现在存到：{cfg.notes_dir}
· 笔记 / 讲稿：{cfg.notes_dir_source === 'obsidian' ? '上面的 Obsidian 收件箱' : '本地 sessions/（还没设置收件箱）'}
· 转写稿 / 断点音频：{cfg.sessions_dir}
· 配置和 KEY：{cfg.config_path}
```

- `cfg.obsidian_inbox` 非空但 `cfg.obsidian_ok === false` 时加一行警告：
  「这个收件箱路径不存在，笔记现在会存到 `cfg.notes_fallback_dir`」。
- `cfg.data_fallback === true` 时提示：
  「程序目录不能写，数据已自动改存到 `cfg.data_dir`」（可加「打开」按钮）。
- `cfg.data_writable === false` 时必须给红色提示：
  「当前目录写不进去，KEY 保存不了：`cfg.data_fallback_reason`」+ 让用户改路径/权限，
  保存失败时把后端 `hint` 原样贴出来。

**输入框和按钮：**

- 收件箱输入框：`value = cfg.obsidian_inbox`，`placeholder = cfg.default_inbox`（只是建议值）。
- 「保存位置」：
  ```js
  await fetch('/api/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ obsidian_inbox: input.value.trim() })   // 注意：空串 = 清空收件箱
  });
  // 成功返回的就是新的 public_config，直接用 cfg.notes_dir 更新文案
  ```
- 「用默认位置」：`POST /api/config` body `{ "obsidian_inbox": "" }`，笔记回到 `sessions_dir`。
- 「打开这个文件夹」：
  ```js
  const res = await fetch('/api/open-folder', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: input.value.trim() || cfg.notes_dir, create: true })
  });
  const r = await res.json();
  if (r.error) showBanner(r.hint || r.error);
  ```
  不要用 `file://` 链接：Chromium 下点文件夹链接通常没反应，走后端接口最稳。

**重要语义变化（容易踩）：**

| 请求体里的 `obsidian_inbox` | 结果 |
| --- | --- |
| 不传这个字段 | **保持原值**（向导只存 KEY 时不要传，避免误清空） |
| `""` | **清空收件箱**，笔记回到 `sessions/`（旧版是「空 = 不改」，已改） |
| `"D:\\知识库\\00-收件箱"` | 设为收件箱 |

首次向导如果加了收件箱输入框：用户没动过就**不要传** `obsidian_inbox`；
只有用户真的填了/点了「用默认位置」才传。

### 3.5 生成笔记后显示真实路径

`POST /api/notes` 成功时已经返回：

```json
{
  "article_path": "D:\\知识库\\00-收件箱\\课堂原文-高数-2026-11-01-0952.md",
  "notes_path": "D:\\知识库\\00-收件箱\\课堂笔记-高数-2026-11-01-0952.md",
  "where": "obsidian"
}
```

建议在「完成」提示里显示 `notes_path`，并给一个「打开所在文件夹」按钮：

```js
const dir = (data.notes_path || '').replace(/[\\/][^\\/]+$/, '');
fetch('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ path: dir }) });
```

`where === 'sessions'` 时说明收件箱没配/不可写，已落到 `cfg.notes_fallback_dir`，
可以顺带提示「去设置里配一个收件箱」。

---

## 4. 接口清单

### 4.1 `GET /api/config`

- 方法/路径：`GET /api/config`
- 参数：无
- 200：见第 2 节示例（含所有新增字段）
- 说明：只读；每次调用会现场探测一次 `data_writable`（写一个临时探针文件再删掉，开销可忽略）。

### 4.2 `POST /api/config`

- 方法/路径：`POST /api/config`
- Body（与原来一致，字段均可选）：

```json
{
  "base_url": "https://api.siliconflow.cn/v1",
  "model": "XingChenAGI/XingChenASR-V3.2-Ultra",
  "api_key": "sk-...",
  "language": "zh",
  "prompt": "...",
  "segment_seconds": 15,
  "notes_base_url": "https://api.deepseek.com",
  "notes_model": "deepseek-flash",
  "notes_api_key": "sk-...",
  "obsidian_inbox": "D:\\知识库\\00-收件箱"
}
```

- 200 成功：返回**完整的 `public_config()`**（同 4.1），没有 `error` 字段。
- 500 写失败：

```json
{
  "ok": false,
  "error": "配置没保存成功：...（<config_path>）",
  "hint": "程序所在文件夹没有写权限（<data_dir>），config.json 存不下来。……",
  "config_path": "...\\config.json",
  "data_dir": "...",
  "data_writable": false
}
```

- 400 其它错误（JSON 坏了等）：`{"error": "保存配置失败：..."}`。
- `data_writable` 是**现场探测值**：如果只是 `config.json` 被设成只读、目录本身还能写，
  这里会是 `true`，但保存照样失败——判断“能不能存”要看 `res.ok`/`cfg.error`，不要只看这个字段。
- **前端处理约定**：`await res.json()` 之后先看 `cfg.error`，再决定是否看 `res.ok`；
  `cfg.hint` 直接展示，不要改写。

### 4.3 `POST /api/open-folder`（新增）

- 方法/路径：`POST /api/open-folder`
- Body：

```json
{ "path": "D:\\知识库\\00-收件箱", "create": true }
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 否 | 绝对路径；不传 = 打开 `notes_dir`（没有收件箱就是 `sessions_dir`），此时默认 `create=true`。`~`、`%USERPROFILE%` 会被展开。 |
| `create` | 否 | `true` = 目录不存在时先 `mkdir -p` 再打开；默认 `false`。 |

- 200：

```json
{ "ok": true, "path": "D:\\知识库\\00-收件箱", "created": false }
```

- 400 相对路径：

```json
{ "error": "请给绝对路径，例如 D:\\知识库\\00-收件箱",
  "hint": "路径要写成 D:\\知识库\\00-收件箱 这样的绝对路径。" }
```

- 404 目录不存在（且没带 `create`）：

```json
{ "error": "文件夹不存在：D:\\知识库\\00-收件箱",
  "hint": "先保存一份笔记会自动建；或带 \"create\": true 让服务端创建。" }
```

- 500 打不开（例如系统没有资源管理器关联）：

```json
{ "error": "打开文件夹失败：...", "hint": "可以直接复制 path 到资源管理器地址栏打开。" }
```

- 行为：Windows 用 `os.startfile` 打开资源管理器；macOS 用 `open`；Linux 用 `xdg-open`。
- 安全：只打开已存在/可创建的**目录**，不读文件内容；沿用原有的 `Origin` 同源校验。
- 验证情况：路径解析、创建、400/404/500 分支都实测过；真正弹出资源管理器这一步没有在桌面点
  （避免打扰当前使用者），而是用桩替换 `os.startfile` 验证了传进去的路径是对的。
  前端联调时点一次按钮确认即可。

> 本次没有做 `GET` 版（打开目录有副作用，用 POST）。

---

## 5. 边界与注意事项（请一并转告用户/验收）

1. **必须先把压缩包解压再运行**。如果直接在压缩软件里双击/在临时解包目录里跑，
   即使后端回退到 `%LOCALAPPDATA%`，不同次运行也可能落在不同临时目录，KEY 依然会“丢”。
   这一点后端无法完全兜住，前端文案里可以写一句「请先解压到文件夹再运行」。
2. 程序目录不可写时，旧版本留下的 `sessions/` 里的历史记录**不会自动搬**到新数据目录；
   新目录里暂时看不到旧文件。需要的话让用户手动把整个 `sessions/` 拷到 `cfg.sessions_dir`。
3. 备用目录 `%LOCALAPPDATA%\LectureTranscribe\data` 是这台机器上所有「课堂转写」拷贝共用的；
   启动时如果当前目录没有 `config.json`、备用目录有，会自动复制过来（反之亦然，只在新位置没有配置时做一次）。
4. `data_writable` 是现场探测；如果探测为 `false`，保存一定会失败，前端应提前拦一下并给 `hint`。
5. `notes_fallback_dir` 和 `sessions_dir` 现在是同一个目录（历史原因保留两个名字）。
6. 后端没有自动创建 `default_inbox`，也没有自动把 `obsidian_inbox` 设成默认值；
   落盘位置仍以用户在设置里保存的 `obsidian_inbox` 为准，避免升级后文件突然换地方。
7. 只改了 `server.py`；`index.html` / `style.css` / `app.js` 没有动过。

---

## 6. 后端自测记录（临时拷贝 `lt-repro`，端口 8899）

```text
GET /api/config（全新）        -> has_key:false, has_notes_key:false, setup_required:true
POST /api/config（两个 KEY）   -> has_key:true, has_notes_key:true
杀掉进程 -> ping 拒绝连接 -> 重新启动
GET /api/config               -> has_key:true, has_notes_key:true, config_path 不变
config.json 设只读 + POST      -> 500 + error/hint/config_path/data_dir/data_writable
icacls 拒绝写整个目录 + 启动    -> 不崩，data_dir=%LOCALAPPDATA%\LectureTranscribe\data,
                                 data_fallback:true, config.json 写在新目录
旧目录有 config.json + 新目录空 -> 启动时自动迁移，has_key 仍为 true
两个目录都不可写 + POST        -> 500，hint=「程序所在文件夹没有写权限……移到桌面/文档/D盘」
```

线上 8787 我全程只发过一个只读的 `/api/ping`，没有对它写入、kill 或重启；
所有测试都在 8899/8898 的临时拷贝里做的。（注：本次收尾时观察到 8787 已经不在监听，
不是我停的；如果需要继续联调，请让维护 8787 的人重新拉起。）

---

## 7. 验收清单（前端改完自己过一遍）

- [ ] 两个 KEY 都没有 → 打开页面自动弹向导。
- [ ] 只填语音识别 KEY → 保存后刷新页面**不弹**向导，顶部出现「还差生成笔记 KEY」可点提示。
- [ ] 设置里补上笔记 KEY → 提示消失。
- [ ] 保存时 `config.json` 只读 → 向导/设置里能看到后端 `hint` 的完整中文提示（不是 `HTTP 500`）。
- [ ] 设置里把收件箱改成 `D:\某目录`（先建好目录）→ 文案里的「现在存到」变成该目录；
     清空收件箱 → 文案变回 `sessions_dir`。
- [ ] 点「打开这个文件夹」→ 资源管理器打开对应目录（不存在的默认目录会被创建）。
- [ ] 生成笔记成功后显示 `notes_path`，点「打开所在文件夹」能打开。
- [ ] `data_fallback: true` 时能看到「程序目录不可写，数据已改存 …」的提示。
