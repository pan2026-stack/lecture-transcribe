# 课堂转写 1.26.16 变更与验证记录（工作树，未打包）

> 版本：1.26.15 → **1.26.16（待 bump）**。当前 `VERSION` 仍是 `1.26.15`（9 B，2026-11-01 21:48:57）；按约定，**打包时再 bump**，本轮不生成安装包。
> 基线：2026-11-02 09:47:31 工作树（`server.py` 于 10:15:35 加入 7.1 录音守卫后为最新版），与 `VERIFY_LEDGER.md` 的「工作树基线」一致（逐项见第 10 节）。
> 线上 8787：本记录编写期间只读，不重启、不停止、不打包。
> 证据口径：正文数字来自 `VERIFY_LEDGER.md` C19–C24 及其列出的落盘文件（C24 证据在 `shots/sign16c/`）；台账仍标 🟡 的，本文不写成「已验证」。

## 1. 版本与基线

- 目标版本：**1.26.16**。
- 当前 `VERSION`：`1.26.15`。**本轮不 bump**；打包时统一改为 `1.26.16`，并同步 payload 与 mac 包。
- 工作树基线：`app.js`、`server.py`、`课堂转写.bat`、`停止服务.bat`、`watchdog.pyw` 五个文件，size / mtime / SHA256 前缀均与台账一致（见第 10 节）。
- 流程：按台账约定，1.26.16 **先独立复核签字，再 bump / 打包**；本文件只是变更记录，不是签字，也不代表安装包已生成。
- 本记录未改代码、未打包、未触碰 8787。

## 2. 错误日志：client.log / problem.log / tail / 设置提示

### 2.1 `logs/client.log`（浏览器侧）

- 页面通过 `POST /api/client-log` 上报；服务端 `_log_client()`（`server.py:1738-1773`）落一行。
- 覆盖：`window.onerror`、`unhandledrejection`、ping 失败、上传失败等；固定字段含 `kind / mode / stored / inflight / serverDown / recoverConcurrency / pingMs / running / view`，附带 `msg / ctx / stack`。
- **节流规则**（`app.js:6100-6116`）：
  - 同一 `kind + message[:120]` **30 秒最多 1 条**；
  - 所有事件合计 **每分钟最多 30 条**；
  - `ERR_SENT` 超过 80 条时清理 5 分钟前的键，避免无限增长。
- 不记录 KEY、请求体或页面内容；stack 只保留前 8 行，其余截断。

### 2.2 `logs/problem.log`（服务端非 2xx）

- 每个非 2xx 响应一行：`时间 方法 路由 状态码 耗时ms 错误摘要`（`server.py:1501-1511`）。
- 在 `send_response()` 里触发，仅 `code >= 300` 时记录；一次请求用 `_problem_logged` 去重，只记一行。
- 摘要优先取 JSON 的 `error` / `hint`，没有就写 `-`；路径与摘要都做去控制字符、折叠空白、截断。

### 2.3 `GET /api/logs/tail`

- 只允许本机（`_is_loopback`）；只暴露 `server` / `client` / `problem` 三个名字（`server.py:1484-1492`、`3034-3052`）。
- `n` 夹在 **1–500**；未知名字返回 **400**，非本机返回 **403**。
- `../config.json`、`requests` 这类名字一律 400，不做路径拼接。

### 2.4 设置底部提示

- `index.html:558` 的 `#cfgLogTip`；`app.js:4169-4176` 按 `data_dir` 拼出：
  `出问题可把 <data_dir>\logs\ 下的 server.log / client.log / problem.log 发我`。
- 截图证据：`shots/log-settings-tip.png`。

**证据（台账 C19，🟡 待独立复核）：**

- `shots/log-verify-ui.txt`：
  - `2026-11-01 22:19:01 | kind=error | mode=live | stored=0 | inflight=0 | serverDown=False | recoverConcurrency=3 | pingMs=5 | running=False | view=log | msg=副本验证：同步 JS 异常 1793542741750 | ctx=src=:1`
  - `同步异常落盘行数: 1 (期望 1，验证 30s 节流)`
  - `/api/logs/tail?name=client -> 200 n=5`
  - `/api/logs/tail?name=../config.json -> 400 (期望 400)`
- `shots/log-verify-problem.log`：
  - `2026-11-01 22:19:47 POST /api/words 500 1ms 分词失败：No module named 'jieba'`
- 线上抽查：`logs/problem.log` 记录了 2026-11-01 22:20:29 的两次探测（`GET /api/logs/tail` 400、`GET /api/record` 404），说明非 2xx 落盘生效。

## 3. 收音期间禁止休眠

### 3.1 页面侧

- 开始录音申请 Screen Wake Lock（`navigator.wakeLock.request('screen')`，`app.js:3092-3126`）。
- 暂停 / 停止释放；页面从后台回到前台且仍在录音时补申请；申请失败写 `client.log`（`kind=wakelock`），不阻塞录音。
- 每 **5 秒**发一次 `POST /api/record?on=1` 心跳；暂停 / 停止发 `on=0`；录音中 `pagehide` 用 `sendBeacon` 发 `on=0` 兜底（`app.js:3128-3156`）。

### 3.2 服务端

- `_RECORD` 状态 + 常驻守护线程 `system-wake`（`server.py:1522-1594`）。
- `SetThreadExecutionState` 是**线程级**状态，必须在同一个常驻线程里持有，所以由该线程循环调用 `ES_CONTINUOUS | ES_SYSTEM_REQUIRED`。
- 生产阈值：**15 秒内有过心跳 = 保持**；**on=0 或 30 秒没心跳 = 释放**；0.5 秒轮询。测试可用 `LT_RECORD_ACTIVE_SEC` / `LT_RECORD_LOST_SEC` / `LT_WAKE_POLL_SEC` 注入更短阈值。
- 录音中长时间静音、一个 `/api/segment` 都没有，也不会释放；开始 / 释放各写一行 `[awake]` 日志。

**证据（台账 C20，🟡 待独立复核）：**

- 线上 `logs/server.log`：
  - `2026-11-01 22:20:32 [awake] 开始保持系统唤醒（录音中）`
  - `2026-11-01 22:20:35 [awake] 已释放`
- `shots/log-verify-wake-hold.txt`：10 秒内 10 次心跳、**0 次 `/api/segment`**，始终持有；`on=0` 后 **0.07s** 释放。
- `shots/log-verify-wake-autorelease.txt`：只发一次 `on=1` 后停心跳（模拟页面崩溃/关闭），**3.15s** 后自动释放。
- `shots/log-verify-ui.txt`：页面侧 `wakeLock.request = 1`；暂停 `release = 1` / `on=0` 请求 1 次；恢复后 `wakeLock.request` 累计 2、`on=1` 累计 2。

**边界：** 真实待机（合盖 / 睡眠 / 休眠）尚未实测，见第 8 节；目前只验证了心跳、锁状态与日志。

## 4. 安全版守护 `watchdog.pyw`

### 4.1 规则

`watchdog.pyw`（21,208 B / 2026-11-01 22:51:08）是安全版守护，默认不写开机启动、不改 bat、不被 `server.py` 自动拉起；只有 `课堂转写.bat` 在服务 ping 通后才会启动它。

| 规则 | 行为 |
|---|---|
| 探活抗抖动 | 单次超时 **5s**、间隔 **1s**，**连续 3 次**失败才算疑似死；成功一次立即清零 |
| 拉起前查重 | 疑似死后先扫同端口、同目录的 `server.py` 命令行；已有进程只观察，不拉起；扫描失败也**不拉起**（fail-closed） |
| 单实例 | 命名互斥体 `Global\LectureTranscribeWatchdog`；第二个守护立即退出 |
| 退避 | 失败后 **10s → 30s → 60s**；一次只允许一个在途拉起，拉起后最多等 **15s** 应答 |
| 停止标记 | 启动时、每轮循环、等待拉起应答时都检查 `logs/stop.flag`；存在就退出，不再拉起 |
| 影子模式 | `--shadow` 只写 `[shadow] 本会拉起`，绝不执行拉起 |

### 4.2 演练结果

- 证据：`shots/watchdog-drill.log`。
- 结果：**7/7 项通过**；附加 2 项（PASS、PASS）；失败 0、跳过 0。
- 演练在 `%TEMP%\wd2` + 端口 **8898** 上进行；8787 只做只读观察（演练前后 `LISTEN_OWNERS=18688;SERVER_PIDS=18688` 不变）。
- 影子场景原文：`[shadow] 本会拉起（原因：连续 3 次探活失败且未发现 server.py 进程；影子模式不执行）`。

### 4.3 启动链路

- `课堂转写.bat:105-112`：`:guard` 先轮询 `/api/ping`，最多 **120 秒**（0.5 秒间隔、单次 2 秒超时）；只有返回 200 才执行：
  `start "" /min "%PYW%" "%~dp0watchdog.pyw" --port %PORT% --dir "%APP%"`。
- 服务没起来（ping 超时）就放弃，什么都不拉起；找不到 `pythonw.exe` 时提示「本次不启动守护（服务照常运行）」。
- `--dir "%APP%"` 使用去掉尾部反斜杠的目录，避免 `%~dp0` 结尾 `\` 把引号转义掉。

### 4.4 `stop.flag` 语义

- 路径 `logs/stop.flag`；内容为 `YYYY-MM-DD HH:MM:SS pid=<pid> source=<来源> reason=<原因>`（`server.py:2702-2710`）。
- 写入方：`/api/shutdown`、`/api/client-closed` 宽限期到点、`停止服务.bat`。
- 消费方：守护在启动时、每轮循环、等待拉起应答时检查；一旦存在就退出，**不再拉起**。
- `课堂转写.bat:44-45` 在启动前删除上次留下的 `stop.flag`，避免「上次停止 → 这次起不来」。
- 找不到服务时 `停止服务.bat` 也会写 flag；这是有意的，防止守护在查找/退出的几秒窗口里把服务拉回来。

> **打包注意：** `VERIFY_LEDGER.md` C17 记录 1.26.15 的 payload **不含 `watchdog.pyw`**。1.26.16 打包时必须把 `watchdog.pyw` 与新版 `课堂转写.bat` 一起纳入 payload，否则安装版 bat 的 `%~dp0watchdog.pyw` 找不到脚本，守护不会启动。

## 5. 关窗停止（修正版）

**一句话规则：不录音时关页 = 停服务；录音中关页 = 只停页面，不停服务。**

### 5.1 前端判定

`app.js:3158-3172`：

- `pagehide` 里先看 `event.persisted`：`persisted !== false` 直接返回，**进 bfcache 不算关窗**。
- **录音中**（`running`）：只调用 `stopRecordHeartbeat(true)`，用 beacon 发 `/api/record?on=0`；**不发** `/api/client-closed`。录音随页面消失而中断，服务继续运行，可重新打开页面接着录。
- **不录音**：确认不是 bfcache 的关页，才 `navigator.sendBeacon('/api/client-closed', JSON.stringify({ intent: 'stop' }))`。
- `app.js:6317` 的旧注释已改写为与行为一致。

### 5.2 服务端宽限

`POST /api/client-closed`（`server.py:3181-3210`，含 3201–3207 的录音守卫）：

- 只允许本机；`intent` 必须是 `stop`（body 优先，其次 query），否则 400。
- 收到后**不立刻写 `stop.flag`**，只在内存挂 **1.5 秒**倒计时（`server.py:2713-2763`）。
- 宽限期内**只有 `GET /` 能撤销**；`/api/*` 一律不算，尤其是守护每 1 秒一次的 `/api/ping`，否则关窗退出会被探活永久抵消。注意：`/index.html` 也不算，因为撤销判断是 `route == "/"`。
- 到点后调用 `_begin_exit("client-closed", "页面关闭，主动停止（client-closed）")`，与 `/api/shutdown` 走同一条优雅退出路径。
- **7.1 多窗口误停守卫（新增，台账 C24）：** `server.py:3201–3207` 在 `intent` 校验通过后、`_schedule_client_close()` 之前检查 `_RECORD`——录音心跳在 `WAKE_ACTIVE_SEC`（默认 15 秒）内新鲜时，直接返回 `{"ok":true,"ignored":"recording"}` 并写一行 `[lifecycle] 关窗停止请求被忽略（正在录音，另一个页面可能还开着）`，不挂倒计时；这样关掉另一个空闲窗口不会把正在录音的服务停掉。录音停止（`on=0`）或心跳过期后，关窗仍按上面的 1.5 秒宽限走。

### 5.3 优雅退出

`_begin_exit()`（`server.py:2807-2834`）：

1. 先写 `logs/stop.flag`（时间、pid、source、reason）；
2. `_LIFE["exiting"]` 保护，重复触发只生效一次；
3. 默认 0.5 秒后开始收尾；
4. `_wait_notes_finish(120)`：还有后台整理任务就最多等 **120 秒**，跑完提前结束；
5. flush 日志后 `os._exit(0)`。

### 5.4 台账 C22 实测（副本 8893，含真实 `watchdog --shadow`，37/37）

| 场景 | 结果 |
|---|---|
| 刷新 / 重开（宽限内 `GET /`） | POST 后 0.3s 发 `GET /` → 3.0s 无 `stop.flag`、ping 200；日志 `[lifecycle] 页面关闭倒计时被页面首屏请求取消（client-closed）` |
| 真关窗（不撤销） | `stop.flag` 写入 `t=1.508s`、进程退出 `t=2.030s`；flag 原文 `2026-11-02 09:49:52 pid=3736 source=client-closed reason=页面关闭，主动停止（client-closed）` |
| ping 不撤销 | POST 后 1s 内 5 次 `/api/ping` 全 200，flag 仍 `t=1.536s`、退出 `t=2.050s` |
| 守护兼容 | 刷新后 watchdog 仍 alive、无「发现 stop.flag」；提交后 **2.39s** 守护退出 |
| 后台整理等待 | 伪造 `NOTES_TASKS` 验证等待逻辑；`ast.parse` OK；副本 smoke 12/12 |

### 5.5 台账 C23 实测（副本 8892）

- 不录音关页：beacon 到达 `{"intent":"stop"}`。
- 录音中关页：**0 次** `client-closed`，只发 `on=0`。
- `停止服务.bat` 的 flag 首次出现：**194 / 204 / 245ms**（多次运行）。
- 启动链路：ping 790ms → watchdog 1010ms。
- watchdog 看到 flag 后 **5.9s** 退出。

**状态：** C22、C23 均标 🟡（智能体副本验证，待复核员复签）；C23 记录时前端回归仍在跑。本文不把副本结果写成线上已验证。

## 6. 停止服务.bat 与安装目录精确匹配

### 6.1 先写 flag

- `停止服务.bat:13-17`：脚本开头、**任何查找 / 通知 / 杀进程之前**，先 `mkdir logs` 并写：
  `> "%FLAG%" echo %DATE% %TIME% source=stop-bat reason=port=%PORT%`。
- 找不到本程序的服务时也照写（走到 `:nothing` 也不删）；下次 `课堂转写.bat` 启动时统一清理。
- 后面的第二处写入只在 flag 缺失时补写，保留最早的时间戳。

### 6.2 精确匹配，不误杀

- 只认 `python.exe` / `pythonw.exe`，且命令行同时包含**本安装目录**与 `server.py`（`停止服务.bat:24-29`）。
- 端口 8787 只作兜底：监听者必须也能查到同目录、同 `server.py` 的命令行，才承认是本程序的服务。
- 结束进程只用 `taskkill /PID`，绝不按镜像名或端口批量杀。

### 6.3 卸载脚本

- 安装包里的 `install.cmd` 同样按「安装目录 + `server.py`」匹配；端口兜底也再校验一次命令行（C17：`install.cmd:65`、`:68`）。
- 找不到时输出「没有找到本程序的服务（可能已经退出），端口 8787 上的其它程序不会动。」并继续卸载。
- 自删用 `%TEMP%\课堂转写-卸载清理.cmd` 延迟删除本目录 `*.bat`，不再出现 `The batch file cannot be found.`。

**证据：** 台账 C10 / C17 / C18 / C23；`installer\_wdverify\uninst-safety-out.txt`。演练中 8787 的 pid 3400 全程存活、`/api/ping` 200；8894 测试实例被精确结束；无服务分支不动任何进程。

## 7. 上一批修复的延续

以下内容在 1.26.15 / 1.26.14 已交付，1.26.16 继续沿用；本版不重复其专项验证，细节与证据指向原记录。

| 项 | 要点 | 证据 / 去向 |
|---|---|---|
| 截图三处插入 | 转写稿、讲稿、笔记按 `[mm:ss]` 落到对应章节；无锚点放文末 `## 课堂截图` | C1–C3；`tools/CHANGELOG-1.26.15.md` 第 1 节 |
| 讲稿时间锚点 | 讲稿标题带 `[mm:ss]`，为截图归章提供锚点 | C5；同上第 2 节 |
| 补识别并发 | 30 段 × 3 秒：串行 90,520ms → 3 并发 30,266ms；实时优先，实时结束后 105ms 才发下一批 | C13；同上第 3 节 |
| 临时失败保留 | 不再把累计 2 次临时失败的段当坏文件丢弃；只有 `permanent` 才跳过 | C15；同上第 3 节 |
| 429 不误判 | `PERMANENT_HTTP={400,401,403,404,413,415,422}`，`TRANSIENT_HTTP={408,425,429}`；5xx/429 保留重试 | C15；同上第 3 节 |
| `stored=0` 回 live | 不再显示「10 秒后自动重试」；全部跳过 / 部分跳过 banner 区分 | C15；同上第 3 节 |
| 孤儿音频找回 | `seq 10/11/12`、`offsetSec 10/20/30`；0 字节与非音频文件过滤；非法 session 400 | C14；同上第 4 节 |
| 卸载 / 停止安全 | 安装目录 + `server.py` 精确匹配；端口兜底再校验；只 `taskkill /PID` | C10 / C17 / C18；同上第 5 节 |
| 长稿分块 bug | `chunk` 是字符串行列表，不能对元素调 `.get()`；改为从原始 `segments` 判断 `has_spk` | C8；`tools/CHANGELOG-1.26.14.md` 第 1 节 |

> 说明：上表是「本版仍包含的能力」，不是「本轮重新验证过」。除本文件明确列出的 C19–C23 外，其余证据仍以原台账为准。

## 8. 边界与未验证项

| 项 | 现状 | 缺什么 |
|---|---|---|
| 真实待机 | **未实测**。只验证了 `/api/record` 心跳、Wake Lock 状态、`[awake]` 日志；没有真的让机器合盖/睡眠后看录音是否继续 | 真机录音中睡眠 5–10 分钟，检查服务、录音、日志 |
| 真实麦克风确认框 | **未实测**。现有验证用 fake mic / 自动化；没有人工点过浏览器原生「允许/拒绝麦克风」弹窗 | 真机首次录音，分别点允许与拒绝，检查页面状态与 `client.log` |
| 非 Chromium 浏览器 | **未验证**。只在 Edge / Chrome 上跑；Firefox、Safari 的 Wake Lock、bfcache、`sendBeacon` 行为未知 | 至少各跑一次录音、关页、刷新链路 |
| mac 包 | **未验证**。只做了文件同步、zip 结构与 SHA256 校验，没有在 macOS 上启动 | 在 mac 上解压、启动、录音、关页 |
| 守护真实 8787 长跑 | **未验证**。演练在 8898 副本；8787 只做只读观察 | 在真实安装环境跑一段时间，观察误判/拉起 |
| 关窗前端的完整回归 | 台账 C23 记录时仍在跑 | 等前端回归跑完并由复核员复签 |

以上各项都**不得**写成「已验证」；1.26.16 没有改变这些结论。

## 9. 已知问题：声纹聚类 O(n³)，长课末尾落后（1.26.17）

- 位置：`speaker.py:207-224` 的层次聚类。每轮合并都扫描所有组对，每组对取 6×6 余弦相似度；整体是 **O(n³)** 量级。
- 2 小时 soak（`shots/soak-2h.md`，模拟 1197 段）：
  - 重算启动 **26 次**，完成 **25 次**，未完成 **1 次**；
  - 最长一次 **1545.2s**（n=484）；
  - 最后一次 n=841 于 00:46:01 启动，到 01:21:31 服务退出仍未完成（≥2130s，约 **35.5 分钟**）；
  - 期间有 **2 次 ping > 1s**（1119.04ms、1001.49ms），落在 n=841 重算窗口内（时间相关，非严格因果）。
- 影响：长课末尾聚类排队不收敛，CPU 占用升高、说话人结果迟到；soak 中 1197 段转写仅 1 次失败，主要代价是 CPU 与页面延迟（2 次 ping > 1s）。
- 注意：soak 用 1s 数字静音，声纹向量几乎相同、聚类退化成单说话人，是**最坏情况上界**；真实课堂分布不同、数值会变，但算法仍是 O(n³) 量级。
- 处置：**列为 1.26.17 优化项**，本版不改聚类算法。候选方向（降候选对、增量更新、限制窗口）待定，本文不承诺具体方案。

## 10. 变更文件与工作树 SHA256

以下均为**当前工作树值**（2026-11-02 09:47:31 基线；`server.py` 已在 10:15:35 加入 7.1 录音守卫，其余四项仍为 09:47:31 基线），**不是** 1.26.15 安装包内值，也不是 1.26.16 打包后的值；打包后必须重算。

| 文件 | 字节 | 最后修改 | SHA256 前缀（台账） | 本版角色 |
|---|---:|---|---|---|
| `app.js` | 314,252 | 2026-11-02 09:47:31 | `76C3D6A6F7DD3DCE…` | 错误日志节流、关窗判定、Wake Lock、心跳 |
| `server.py` | **145,121** | **2026-11-02 10:15:35** | **`DC16BB902B65E1AC…`** | 日志接口、唤醒线程、关窗宽限、优雅退出、**7.1 录音守卫**（`server.py:3201–3207`，见 5.2） |
| `课堂转写.bat` | 4,472 | 2026-11-02 09:25:33 | `CFECF7A3A04A3EE4…` | ping 成功后启动守护、启动清理 flag |
| `停止服务.bat` | 5,662 | 2026-11-02 09:19:56 | `20A4F0AD379E443C…` | 先写 flag、按安装目录精确匹配 |
| `watchdog.pyw` | 21,208 | 2026-11-01 22:51:08 | `8A5C653ED6321E35…` | 安全版守护（1.26.15 包后新增） |

本轮 `Get-FileHash` 全值（与上表前缀一致，供打包后比对）：

```text
app.js          76C3D6A6F7DD3DCEFCDCDD4DDB0420F570A9FA9F7CBD357494C7B61761792BC2
server.py       DC16BB902B65E1AC6AF3D4D884199AC19738A3FAF4EE622C6CEF1FEAC25028A8
课堂转写.bat    CFECF7A3A04A3EE4F69D9C345E9DB2E3A328A3103A2CC411395057E65F8130C3
停止服务.bat    20A4F0AD379E443CA1BDB115BFF595EC745644FC81F33DB65AEF127DF3C09B6D
watchdog.pyw    8A5C653ED6321E35C5579E9202C8EC1E6388AF2CE186088E1059342B72F5D284
```

- `VERSION`：当前 `1.26.15`（9 B，2026-11-01 21:48:57）；打包时改 `1.26.16`。
- `watchdog.pyw` 未出现在 1.26.15 的 payload 文件清单里（C17），打包前需确认纳入。
- 本记录文档本身不计入 payload。

## 11. 证据索引（C19–C24）

| 台账 | 主题 | 关键证据 | 台账状态 |
|---|---|---|---|
| C19 | 错误日志 / tail / 设置提示 | `shots/log-verify-client.log`、`log-verify-problem.log`、`log-verify-ui.txt`、`log-settings-tip.png` | 🟡 副本实测 + 线上抽查；待复核 |
| C20 | 收音期间禁止休眠 | `shots/log-verify-wake-hold.txt`、`log-verify-wake-autorelease.txt`、`log-verify-wake-8s.log`、`log-verify-ui.txt` | 🟡 副本实测 + 线上心跳；真实待机未测 |
| C21 | 2 小时 soak（1197 段） | `shots/soak-2h.md`、`soak-2h.jsonl`、`soak-2h-artifacts/` | 🟡 智能体实测；用于第 9 节已知问题 |
| C22 | 关窗停止（修正版） | 副本 8893（含真实 `watchdog --shadow`，37/37） | 🟡 待复核员复签 |
| C23 | 录音中关页只停页面 + 脚本 | 副本 8892；`app.js` / bat 行号见第 5、6 节 | 🟡 记录时前端回归仍在跑 |
| C24 | 录音守卫：多窗口关空闲窗口不停服务（7.1） | `shots/sign16c/audit-output.txt`（A/B/C/D 四场景，复核员 c328f842 副本复现） | ✅ 签代码 |

> 🟡 = 有落盘证据但尚未独立复核；本文不把 🟡 升级为 ✅。C1–C18 的细节见 `VERIFY_LEDGER.md` 原文。

## 12. 打包前检查

> **payload 清单（必须逐项核对）：** 必须纳入 `watchdog.pyw` + 新版 `课堂转写.bat` / `停止服务.bat`；排除 `config.json`、`logs/`、`sessions/`、`stop.flag`（含 `logs\stop.flag`）。1.26.15 的 payload 漏了 `watchdog.pyw`（C17），安装版 bat 的 `%~dp0watchdog.pyw` 会找不到脚本，守护起不来。

- [ ] `VERSION` bump 到 `1.26.16`（项目根、payload、mac 包同步）。
- [ ] payload 纳入 `watchdog.pyw` 与新 `课堂转写.bat`、`停止服务.bat`。
- [ ] 打包后重算第 10 节五个文件的 SHA256，不沿用工作树值。
- [ ] 确认 payload 不含 `config.json`、`logs`、`sessions`、`stop.flag` 等运行数据。
- [ ] 独立复核签字后再 bump / 打包；本文件不能代替签字。
- [ ] 8787 保持不动；如需重启，另按用户确认的时机执行。

---

**编写说明：** 本文只记录 1.26.16 工作树的变更与证据，不修改代码、不生成安装包、不触碰 8787。台账标注 🟡 的条目仍待独立复核；第 8 节列出的边界在 1.26.16 中仍是未验证状态。
