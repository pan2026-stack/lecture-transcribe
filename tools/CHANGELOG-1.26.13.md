# 1.26.13 变更与验证记录（2026-11-01，副本 + 8899/8896/8897）

> 后续 1.26.14 修复了长稿分块 bug 并重打包，见 `tools/CHANGELOG-1.26.14.md`。

> 目标：回到稳定运行时行为，删掉今天加的「运行时机制」，修掉 `/api/diarize` 的 O(N³) 重算根因。
> 本文件记录 1.26.13 最终状态：VERSION 已 bump 到 1.26.13，已打包一次（2026-11-01 19:34）；线上 8787 按用户要求未再重启。

## 0. 当前线上状态（2026-11-01 19:40）

- 8787 仍是 19:00 启动的进程：pid=3400，`GET /api/ping` 200 `{"ok": true, "pid": 3400}`。
- `/api/config`：`version=1.26.13`（服务每次请求读 VERSION，不需要重启），`build=11-01 19:29:34`。
- `/api/client-closed` → 404；`/api/watchdog` 在**新代码**里已删除（8899 副本实测 404）；线上 pid=3400 是清理前启动的进程，仍会返回 200 直到下次自然重启（按要求没有重启）。
- `/api/lifecycle` 只剩 pid/uptime/stop_flag/exiting/notes_busy。
- 启动方式仍为用户原来的 `pythonw.exe server.py --port 8787`（工作目录=项目目录），没有启动项/守护。
- 页面需要刷新一次才会拿到新 app.js（服务端已 `no-store`，正常刷新即可）。

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `server.py` | diarize 缓存/单飞/后台单线程；30s + 20 条向量窗口；保存后清声纹；health 30s 缓存；删除 pagehide 自动退出整套；聚类时周期性让出 GIL；保留端口独占与手动 shutdown |
| `app.js` | ping 超时 8s/断线 12s、连续 3 次判死、失败 2.5s 重试、断线 2s→5s→10s 退避；health/lifecycle 在 serverDown 时跳过；diarize 单飞 + 30s 超时 + 20s 轮询；断线后 15s 才 abort 在飞上传；保存时带 session 以便清声纹 |
| `课堂转写.bat` | 不再启动后台守护，前台运行 server.py；移除守护/fallback/等待逻辑；保留 App 窗口打开、dry 模式 |
| `停止服务.bat` | 保留 stop.flag + POST /api/shutdown + 按端口/命令行清理；删除守护处理与 pid 文件 |
| `VERSION` | 改为 **1.26.13** |
| `watchdog.pyw` / `watchdog.pyw.disabled` / `tools/service/` | 已删除（备份在 `%TEMP%\lt-12613-backup\removed-12613`） |
| 服务端 `/api/watchdog` | 接口、`WATCHDOG`、`_watchdog_*`、`_touch`、相关配置键全部删除（代码层 404） |
| `tools/test-watchdog*.py` / `_wd_debug.py` / `probe-diag.js` | 已删除（依赖已删接口） |
| `install-template.txt`（installer 目录） | 安装后不再建开机启动项/守护；升级时按目录+端口清旧进程；直接启动 `课堂转写.bat`；旧服务在跑时提示先停止 |
| `安装说明.txt`（installer 目录 + 桌面） | 更新到 v1.26.13；去掉守护/开机自启描述，改成「关浏览器窗口不停服务；停止用停止服务.bat 或页面按钮」 |
| `tools/build-installer-final.py` | 删除旧守护清理片段；payload/install.cmd 由当前模板生成 |
| `installer/payload/watchdog.pyw` | 已删除（payload 不再包含） |
| `installer/课堂转写-安装包-v1.26.13.exe` | 唯一一次打包产物：205.86 MB，已复制桌面；旧 1.26.12 已删 |
| `tools/test-fold-regression.js` | 默认 8899，支持 `LT_BASE` 或第一个参数 |
| `tools/smoke.py` | 默认 8899 |
| `tools/verify-ui.js` | 删除已废弃的 `/api/client-closed` 拦截与 L4 断言 |
| `tools/verify-offline.js` | B4 改为断言断开后 healthDelay=2000 |
| `tools/test-bat-restart.py` | 重写为 1.26.13 bat 行为（前台/异常退出/正常退出） |
| `tools/test-diarize-perf.py` | 新增：100/300/700 段真实 HTTP 延迟断言 |
| `tools/test-diarize-window.py` | 新增：10 分钟「每 7 秒新增一段」重算计数 |
| `tools/soak.py` | 新增：20 分钟录音模拟 + ping/CPU/线程 |
| `tools/` 下 shot-/test-/selfcheck 等 53 个脚本 | 默认端口 8787 → 8899（避免误碰线上；部分仍支持 argv） |
| `index.html` / `style.css` | 未改（无 UI 改动） |

## 2. 服务端关键 diff 摘要

### 2.1 diarize：请求只读缓存，后台单 worker

`server.py` 现在：

```python
# 无条件时间窗（OR）：30 秒内算过，或只新增 <20 条向量，直接返回缓存
if entry and (now - entry.get("at", 0) < _DIARIZE_MIN_INTERVAL
              or n - entry.get("n", 0) < _DIARIZE_MIN_NEW):
    return entry["res"]
```

- `_DIARIZE_MAX_WAIT` 已删除。
- `_DIARIZE_RUNNING` + `queue.Queue` + 一个 `diarize-worker` 线程；同会话单飞，跨会话也串行。
- 请求线程只做 `len(SPK_STORE[sid])` 和缓存读取，绝不在 handler 里聚类；首次返回 `pending: true`。
- 保存会话（`/api/save`）后 `clear_speakers(sid)`：清 `SPK_STORE[sid]`、`_DIARIZE_CACHE[sid]`，并把 `_DIARIZE_GEN[sid]` +1，迟到的旧结果不会写回。
- 会话 id 由前端 `POST /api/save` 新增的 `session` 字段传入（`saveTranscriptForInfo` 用草稿的 sessionId，主保存用 `meta.session`）。

### 2.2 聚类期间让出 GIL（额外发现，实测必需）

只做后台线程还不够：700 段随机向量聚类时，`/api/ping` 实测被拖到 **300~460ms**（`test-diarize-perf.py` 首轮 FAIL）。
在 `diarize()` 里临时包装 `speaker._cos`，每 256 次余弦 `time.sleep(0.0005)`，聚类耗时 1.9s → 2.9s，但 ping/`/api/diarize` 回到 **53ms 内**：

```python
orig_cos = getattr(spk, "_cos", None)
if orig_cos is not None:
    spk._cos = _yield_cos   # 每 256 次让出 0.5ms
    try:
        labels = spk.cluster(vec_list)
    finally:
        spk._cos = orig_cos
```

没有 `_cos` 的旧 speaker.py 自动走原路径，不报错。`speaker.py` 本身未改。

### 2.3 health 30 秒缓存

`_HEALTH_CACHE` + `_HEALTH_LOCK`，两个外网 `/models` 探测在同一把锁内做；30 秒内重复调用直接返回。

### 2.4 运行时机制清理（pagehide 自动退出 + 服务端 watchdog）

删除：`/api/client-closed`、`_grace_worker`、`begin_client_closed_grace`、`note_page_hit`、`AUTOSTOP`、`PAGE_HIT_ROUTES`、`WORK_ROUTES`、`_log_once`、`CLOSE_GRACE_SECONDS`、`ACTIVE_WORK_SECONDS`、`HEARTBEAT_SECONDS`、`LAST_WORK`、`LAST_PAGE`。
同时删除：`/api/watchdog` 路由、`WATCHDOG`、`_probe_outbound`、`_watchdog_tick`、`_watchdog_loop`、`start_watchdog`、`LAST_ACTIVITY`、`_touch`、`watchdog_restart`/`watchdog_strict` 配置键。
保留：`/api/lifecycle`（只读：pid/uptime/stop_flag/exiting/notes_busy）、`/api/shutdown`（手动）、`stop.flag` 与退回收尾。
保留 `SO_EXCLUSIVEADDRUSE` 端口独占（`_bind_exclusive` 未动）。

## 3. 前端关键 diff 摘要

- `SERVER_PING_TIMEOUT_MS = 8000`（原 2500）；断线后 `SERVER_PING_TIMEOUT_DOWN_MS = 12000`。
- 失败重试 `2500ms`（原 1000）；连续 **3** 次失败才 `onServerLost`（原 2）。
- 断线后 `SERVER_DOWN_BACKOFF_MS = [2000, 5000, 10000]`；恢复成功即清零。
- `checkLifecycle()` / `checkHealthOnce()` / 90 秒 health 轮询在 `serverDown` 时直接返回，不再给慢接口叠请求。
- 声纹：`SPK_POLL_MS = 20000`、`SPK_TIMEOUT_MS = 30000`、`spkInFlight` 单飞；`scheduleSpeakers` 从「每段一次」改为 20 秒节流；新增 20 秒 `startSpeakerWatch`。
- `onServerLost` 不再立刻 `abortActiveUploads`：15 秒后仍 down 才清理；`onServerUp` 清掉定时器。
- 保存 payload 增加 `session`，让服务端能清对应声纹。
- 保留：开始前三选一、草稿条、自动补识别（实时识别不停）、页面「停止服务」按钮。

## 4. 验证（命令 + 实际输出）

### 4.1 语法

```
node --check app.js                      → app.js OK
python -c "ast.parse(server.py)"         → server.py OK
tools/*.js 全部 node --check             → 0 个语法错误
tools/*.py 全部 py_compile               → 0 个语法错误
```

### 4.2 页面 QA（线上 8787，只读）

```
node tools/qa.js "http://127.0.0.1:8787/?qa=1" shots
```

输出（1440×900 与 1120×780 各 8 项）：

```
✓ 主按钮尺寸 46×46   ✓ 次级按钮高度 ok   ✓ 气泡不遮机器人 重叠 0 px²
✓ 生成笔记常驻 常驻·禁用   ✓ 补识别在状态栏 ok   ✓ 主按钮文字对比度 4.80:1
✓ 无横向溢出 溢出 0 px   ✓ 文字未被裁切 ok
✓ 全部通过
```

截图：`shots/qa-desktop.png`、`shots/qa-narrow.png`（本轮覆盖）。

### 4.3 冒烟（副本 8899）

```
python tools/smoke.py http://127.0.0.1:8899
→ 通过 12/12
```

### 4.4 折叠回归

```
node tools/test-fold-regression.js http://127.0.0.1:8899
→ 正常折叠 ok / 脱离文档折叠 ok / 折叠块 1 条 / 页面错误 [] / 通过
node tools/test-fold-regression.js http://127.0.0.1:8787
→ 同上，通过
```

### 4.4b 完整 UI 回归（副本 8899）

```
node tools/verify-ui.js http://127.0.0.1:8899 <shots>
→ 通过 67/67
```

覆盖：三选一续录/后台整理/清理/Esc、草稿条修复、两道 D1~D4、停止服务三态、L4「关窗口不再上报 /api/client-closed」（client-closed=0）、L5 旧 stop.flag 不锁死活服务。

### 4.4c 自动补识别（副本 8899，真杀/重启）

```
node tools/verify-auto-heal.js http://127.0.0.1:8899 <shots>
→ 通过 16/16
```

关键数字：服务断开 **5923ms** 后被探测到（3 次失败，<12s）；重启后 **+13.0s** 自动发 `transcribe-file`；补完 6 段自动回 live、存盘清零；提示「已自动补识别 6 段」；失败退避 30s 内只 3 次请求，手动兜底可用。

### 4.5 diarize 延迟（副本代码，真实 speaker.cluster）

```
python tools/test-diarize-perf.py <lab> --port 8897 --n 100 --requests 30
python tools/test-diarize-perf.py <lab> --port 8897 --n 300 --requests 30
python tools/test-diarize-perf.py <lab> --port 8897 --n 700 --requests 30
```

| N | 30 次请求 max | p95 | median | 重算次数 | 结果 |
|---|---|---|---|---|---|
| 100 | 30.82ms | 30.71ms | 6.09ms | 1 | PASS |
| 300 | 30.54ms | 30.41ms | 7.39ms | 1 | PASS |
| 700 | **53.03ms** | 41.60ms | 15.04ms | 1 | PASS |

> 首轮未加 GIL 让出时：700 段 max 462.88ms / p95 453.07ms（FAIL）；加让出后复测 53.03ms（PASS）。
> 每次请求都 <200ms，首次返回 `pending:true`，后台只重算 1 次。

### 4.6 10 分钟节流（每 7 秒新增一段）

```
python tools/test-diarize-window.py <lab> --port 8896 --minutes 10
```

日志（`logs/server.log`）：

```
18:58:27 开始重算 n=680    18:58:28 完成 0.3s
19:00:48 开始重算 n=700    19:00:48 完成 0.3s
19:03:09 开始重算 n=720    19:03:09 完成 0.3s
...
```

结果：`requests=299`，`max=34.93ms`，`p95=27.05ms`，`recompute_count=5`，重算间隔 `138.7 / 140.7 / 138.7 / 140.8s`（最小 138.7s，≥30s；允许最多 21 次）→ **PASS**。向量从 680 增到 765。

### 4.7 客户端误判（假后端延迟）

复用 `%TEMP%\dsh-dbg-b\stub_server.py` + `harness2.js`（harness 静态文件为本轮 app.js/index.html/style.css）：

```
scenario 2600@0（延迟 2600ms）
→ events: [], pingReqCount: 6, pingFailCount: 0, finalVisible: false
```

```
scenario 9000@0,0@40000（延迟 9000ms，40s 时恢复）
→ SHOW  t=29810ms  「暂时无法连接本地服务，正在自动重连…」
   pingFailCount: 3        （恰好连续 3 次才显示）
   set-delay 0 at 40021ms
   HIDE  t=43387ms  「服务已恢复」（恢复后 3.37s，1~2 个 ping 周期内）
   finalVisible: false
```

截图：`%TEMP%\dsh-dbg-b\banner-9000.png`（本轮已复制为 `shots/12613-banner-9000.png`）。

### 4.8 health 30 秒缓存

进程内把 `_probe` 换成 sleep(1s) 的假探测，真实 HTTP 打 3 次：

```
health_ms [2005.5, 18.8, 5.1]   probe_calls 2   PASS
```

线上 8787（真实 Key，网络正常）：

```
first=489ms  body={"asr":{"ok":true,"msg":"已连接（98 个模型）"}...}
second=40ms  同一 body
```

### 4.9 保存清声纹

```
save_session({title:"测试-清理", session:"S-clear-test", segments:[...]})
→ saved 20261101-185857-...-转写稿.md
→ SPK after False   cache after False   gen 1
```

### 4.10 启动 / 停止链路（副本 8899，无 watchdog）

```
cmd /c "set LT_PORT=8899 && call 课堂转写.bat noopen"
→ ping ok after 0.25s {"ok": true, "pid": 16212}
→ python.exe 直接是 cmd 的子进程；python 进程里 watchdog.pyw = 0 个
cmd /c "set LT_PORT=8899 && call 停止服务.bat < nul"
→ stop exit=0；8899 closed；leftover server procs: 0
```

### 4.10b 端口独占

```
python server.py --port 8787（第二个实例）→ exit=2
[fatal] 端口 8787 已被占用，第二个实例不能同时跑：[WinError 10048] ...
原服务仍 ping 200 {"ok": true, "pid": 3400}
```

### 4.11 删除干净

```
# 项目源码全局 grep（排除 vendor/models/portable/retired/archive/shots/sessions/logs/node_modules，排除本 CHANGELOG 历史）
watchdog            → 0
WATCHDOG            → 0
/api/client-closed  → 0
AUTOSTOP            → 0
PAGE_HIT            → 0

GET  http://127.0.0.1:8899/api/watchdog      → 404（新代码副本）
POST http://127.0.0.1:8899/api/client-closed → 404（新代码副本）
POST http://127.0.0.1:8787/api/client-closed → 404
线上 pid=3400 的 /api/watchdog → 200（清理前启动的进程；按要求未重启，下次自然重启后 404）
installer/payload 与 payload.tar.gz 内 watchdog.pyw / config.json / logs/ / sessions/ → 0
```

### 4.13 打包（唯一一次）

```
python tools/build-installer-final.py
→ === 版本 1.26.13 ===
  install.cmd 已更新
  tar 533 MB，83s
  tar.gz 206 MB，20s
  Installer.cs 已重写
  csc: 0
  启动器: OK
生成成功：D:\DSH-Data\workspace\installer\课堂转写-安装包-v1.26.13.exe（206 MB）
已复制到桌面
```

产物：
```
size_bytes = 215,865,004
size_mb    = 205.86
mtime      = 2026-11-01 19:34:59
sha256     = 8667BEBA0656BFE52CAB0E0B4FE234B4BF0FA40ABEC2C600D67BC7AFAAE72407
桌面路径    = C:\Users\92182\Desktop\课堂转写-安装包-v1.26.13.exe
```

payload 清单（顶层）：
```
emotion-ball/  models/  python/  vendor/
app.ico  app.js  config.example.json  export.py  index.html  install.cmd
README.md  server.py  SKILL.md  speaker.py  style.css  VERSION
停止服务.bat  课堂转写.bat
```
共 8218 个文件 / 526.2 MB；`config.json`、`logs/`、`sessions/`、`watchdog.pyw` 均不存在；打包后的 `payload.tar.gz` 9168 个条目，违规 0。

### 4.12 soak（副本 8899，20 分钟）

```
python tools/soak.py http://127.0.0.1:8899 --minutes 20 --session S-soak-12613
```

```
wall_s 1200.2   audio_posts 159   ping_count 396
ping_p50 6.4ms  ping_p90 24.2ms   ping_max 33.1ms
cpu_pct_of_one_core 0.3%   cpu_seconds 3.1
threads_start 5 → threads_max 7 → threads_end 3
mem_max 35.3MB   pid 3848
→ PASS
```

判定：p90 24.2ms（<50）、CPU 0.3%（<20）、线程数 5→3（未增长，max 7 只是临时请求线程）。

## 5. 已知风险 / 未验证

1. **安装包已生成，但没有跑完整安装流程**：安装模板只做了静态检查；`install.cmd` 已由新模板生成，payload 已核对，但没有在这台机器上双击安装到 `%LOCALAPPDATA%` 做端到端演练。
2. **线上 pid=3400 仍是清理前启动的进程**：`/api/watchdog` 仍 200，直到下次自然重启；按要求没有重启。VERSION 不重启即可读到 1.26.13。
3. **19:00 的首轮重启**让用户内存里的 500+ 段旧会话丢失（页面 localStorage 草稿仍在）。
4. **GIL 让出依赖 `speaker._cos`**：若以后重写 speaker.py 去掉 `_cos`，自动退化，700 段时 ping 可能回到几百毫秒（请求仍不会阻塞）。
5. **聚类算法本身未改**：700 段随机向量 ~2.9s；同说话人很多、频繁合并的极端会话可能更慢。
6. **声纹缓存窗口**：连续每 7 秒来一段时，按「新增 <20 条不重算」执行，实际约 140 秒才重算一次（10 分钟 5 次）。
7. **20 分钟 soak** 用 `/api/segment` 静音 WAV，不触发真实 ASR/ONNX 声纹推理。
8. **旧单测 1 项失败（既有问题）**：`tests/test_notes_recovery.py::test_long_transcript_completes_all_chunks` 报 `'str' object has no attribute 'get'`；1.26.12 备份的 server.py 同一行也存在（`any(x.get("spk") for x in chunk)`，chunk 实际是字符串行）。为遵守「只打包一次」，打包后未改产品代码；其余 5 项单测通过。
9. 测试副本、soak 音频、window 测试进程产物已清理；`%TEMP%\dsh-dbg-b` harness/stub 保留供复用；原文件与删除项备份在 `%TEMP%\lt-12613-backup`；`shots/12613-banner-9000.png` 保留为证据。

## 6. 需要主控决定

- 是否在下次自然重启后确认线上 `/api/watchdog` 变 404（代码已是 404，当前进程未重启）。
- 是否修复第 5.8 条的旧长稿分块 bug（会再改 server.py，需要第二次打包）。
- 安装目录还留着 `课堂转写-安装包-v1.26.11.exe`，是否一并删除。
