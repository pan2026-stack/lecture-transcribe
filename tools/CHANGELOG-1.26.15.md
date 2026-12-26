# 1.26.15 变更与验证记录（2026-11-01）

> 版本：1.26.14 → **1.26.15**。
> 本版内容：截图三处插入（转写稿 / 讲稿 / 笔记）、讲稿标题带时间锚点、补识别并发 + 临时失败保留 + 429 不误判、孤儿音频找回、卸载/停止脚本安全。
> 线上 8787 全程未重启，始终是 pid=3400（创建时间 2026-11-01 19:00:31），打包前后 `/api/ping` 均为 200。

## 1. 截图三处插入（转写稿 / 讲稿 / 笔记）

验证报告：`shots/camera-verify-report.md`（8897 副本，27/27 PASS）。

| 落点 | 证据原文 |
|---|---|
| 转写稿 | `[02:00] 第二段…` 之后、`[04:00]` 之前：`![[attachments/课堂截图-…-02m05s-0fe2cb.jpg]]` + `> 截图 02:05` |
| 讲稿 | `## 一、甲 [02:00]` 章节内、下一章之前：同一张图 + `> 截图 02:05` |
| 笔记 | `## 一、甲 [02:05]` 章节内、下一章之前：同一张图 + `> 截图 02:05` |
| 无锚点 | 图放文末 `## 课堂截图`；日志 `[shots] 讲稿 1 张无锚点，放文末附录` |

同时修复页面预览裂图：`GET /api/shot?name=attachments/<文件>` 原为 404，`shot_file()` 现在只放行安全的相对路径；`..`、绝对路径、盘符、非图片后缀仍 404，纯文件名行为不变（修复后 `HTTP 200 6923B`，穿越仍 `404`）。DOCX 导出内嵌图片（6401 B，`word/media/image10.jpg`）。

证据文件：`shots/camera-verify-result.png`、`camera-verify-article.md`、`camera-verify-notes.md`、`camera-verify-transcript-vault.md`、`camera-verify-transcript-novault.md`。

## 2. 讲稿标题带时间锚点

真实 DeepSeek 调用落盘：`shots/model-anchor-smoke.json`（`prompt 1271 / completion 2000 / total 3271`，第二次调用缓存命中 1024）。标题示例：

```
## 一、先看近三年顶会文章 [00:00]
## 二、题目一定要往小里缩 [00:40]
## 三、从综述的 future work 里找空白 [01:20]
## 四、选题前先确认数据拿得到 [02:10]
```

截图按 `[mm:ss]` 归入对应章节，是第 1 节三处插入的前提。

## 3. 补识别并发 + 临时失败保留 + 429 不误判

验证报告：`shots/queue-verify-report.md`、`shots/queue-verify-results.json`（8896 副本，stub 拦截 ASR）。

- **并发**：30 段 × 3 秒，串行 **90 520 ms** → 3 并发 **30 266 ms**（比值 **0.334 < 0.5**），30 请求，最大并行 1 → 3。
- **让路实时**：实时请求 843 → 4 843 ms；期间新补识别请求 **0** 个；实时结束后 **105 ms** 才发下一批。
- **修复真实 bug（失败段被静默丢弃）**：临时失败（500/超时/限流）累计 2 次会被当坏文件移出队列。
  - 修复前：`round2: {"done": 2, "skipped": 1, "left": 25}`，seq4 丢失，手动重试未命中；
  - 修复后：`round2: {"done": 1, "skipped": 0, "left": 27}`，手动重试命中 seq4；
  - 改动：`if (res.permanent || (item.failCount || 0) >= 2)` → `if (res.permanent)`（`app.js` 2663、2723 两处）。
- **429 不再当永久**：显式 HTTP 状态判定，`PERMANENT_HTTP = {400,401,403,404,413,415,422}`，`TRANSIENT_HTTP = {408,425,429}`，5xx/429 保留重试。
  - 429 + 空 JSON：`stored=4, skipped=0`，行文案「补识别失败：HTTP 429」，10 秒退避；重试后 `done=4, skipped=0, mode=live`。
- **stored=0 回 live**：不再显示「10 秒后自动重试」；全部跳过 / 部分跳过 banner 区分（A/C/D 三场景）。
- 代码位置：`app.js` 2627-2634、2771；`node --check app.js` 通过；独立复核副本 8893（见 `VERIFY_LEDGER.md` C15）。

证据截图：`queue-verify-concurrent-progress.png`、`queue-verify-concurrent-done.png`、`queue-verify-fail-backoff.png`、`queue-verify-fail-retained.png`、`queue-verify-realtime-yield.png`、`queue-verify-after-patch-429-retained.png`、`queue-verify-after-patch-429-recovered.png`、`queue-verify-after-patch-partial-skip.png`、`queue-verify-after-patch-all-skipped.png`。

## 4. 孤儿音频找回

- `/api/orphans`（造假会话 `S1793510419765`）：`seq 10/11/12`、`size 8044`、`mtime` 误差 **0.0000 s**、`offsetSec 10/20/30`；0 字节 `wav/.mp3/note.txt` 全部过滤；非法 session 返回 400。
- 页面「找回未识别音频」：请求顺序 `[10,11,12]`，插入行 `00:10/00:20/00:30` 单调，`/api/save` **1 次、3 段**，转写稿文件真实存在。
- 证据：`shots/queue-verify-report.md`、`shots/queue-verify-orphan-3rows.png`、`shots/queue-verify-results.json`。

## 5. 卸载 / 停止脚本安全（本版新增）

- **卸载**：先按「本安装目录 + `server.py`」扫 `python/pythonw`，`taskkill /PID` 精确结束；端口 8787 只作兜底，且必须再校验命令行；找不到输出「没有找到本程序的服务（可能已经退出），端口 8787 上的其它程序不会动。」并继续。
- **自删**：写 `%TEMP%\课堂转写-卸载清理.cmd`（延迟 2 秒删本目录 `*.bat`），`start "" /b cmd /c` 执行，主脚本 `exit /b 0`；不再出现 `The batch file cannot be found.`。
- **停止服务.bat（项目根 + payload）**：先只查找，找不到直接返回「没有找到本程序的服务」，不写 `stop.flag`、不发 `/api/shutdown`、不结束任何进程；找到后只 `taskkill /PID` 校验过的 PID。
- 演练（`%TEMP%\uninst-sim\课堂转写`，8894 实例；8787/pid 3400 全程只读）：
  - 3400 打包/演练前后：`pid 3400 存活`、`/api/ping -> 200, pid=3400`；
  - 8894：`已结束本目录的服务进程。`、`8894 已无监听`、`测试实例 pid=19636 已被结束`；
  - 卸载 `exit=0`、输出无 `The batch file cannot be found`、`卸载.bat 已被临时 del 脚本删除`；
  - 无服务分支：`没有找到本程序的服务（…），端口 8787 上的其它程序不会动。`、`exit=0`、3400 存活；
  - 兜底取证：`listeners='3400' validated=''`（看得到 3400，但命令行校验不通过 → 不杀）。
- 证据：`installer\_wdverify\uninst-safety-out.txt`、`uninst-safety-drill.py`、`uninstall-safety.diff.txt`、`stop-safety.diff.txt`；代码：`installer\install-template.txt` L54-L99、`lecture-transcribe\停止服务.bat`。

## 6. VERSION 与 1.26.15 安装包

- `VERSION`：`1.26.14` → **`1.26.15`**（项目根、payload、mac app 同步）。
- payload 同步：`server.py` / `app.js` / `index.html` / `style.css` / `课堂转写.bat` / `停止服务.bat` / `VERSION` / `app.ico` / `config.example.json` / `speaker.py` / `export.py` / `README.md` / `SKILL.md`。
- payload 审计：**8218 个文件 / 551,772,391 B**；无 `config.json`、`logs`、`sessions`、`watchdog.pyw`、`payload.tar.gz`；`config.example.json` 两把 KEY 为空。
- 构建（`tools/build-installer-final.py`，只跑一次）：tar 533 MB / tar.gz 206 MB / exe 206 MB。

```
D:\DSH-Data\workspace\installer\课堂转写-安装包-v1.26.15.exe
size_bytes = 215,881,379
size_mb    = 205.88
mtime      = 2026-11-01 21:49:47
sha256     = 1EA3F1CD6E25BCC314BF3782D88619EBBD28FD4AA9BCF347D5FE16B72C3F3311
```

- 桌面副本：`C:\Users\92182\Desktop\课堂转写-安装包-v1.26.15.exe`（同 size/hash）；旧 1.26.14 已从 installer 目录删除（桌面本来没有）。
- 包内校验（从 exe 尾部抽内置 payload）：嵌入字节与 `payload.tar.gz` 完全一致（215,874,710 B）；`tar_files=8218`；`VERSION=1.26.15`；无违规文件；`server.py` / `app.js` / `index.html` / `style.css` / `停止服务.bat` / `课堂转写.bat` / `app.ico` 的 SHA256 与源文件一致。
- `install.cmd` 关键行（包内）：

```bat
rem 只结束「本安装目录的 server.py 进程」…端口只作兜底，且必须再校验一次命令行。
set "APP=%TARGET%"
... $p=@(Get-CimInstance Win32_Process).Where({ ... $_.CommandLine.Contains($d) -and $_.CommandLine.Contains('server.py') }); $p.ProcessId -join ','
... $c=@(Get-NetTCPConnection -LocalPort 8787 ...); ... if($q ... Contains($d) -and ... Contains('server.py')){ $ok += $x.OwningProcess }
echo   没有找到本程序的服务（可能已经退出），端口 8787 上的其它程序不会动。
set "DEL=%TEMP%\课堂转写-卸载清理.cmd"
start "" /b cmd /c ""%DEL%""
taskkill /PID %~1 /F >nul 2>&1
```

- 安装说明：`installer\安装说明.txt` 与桌面 `安装说明.txt` 均已更新到 v1.26.15 / 205.9 MB（CRLF）。

## 7. macOS 包

- 同步进 `installer\mac\课堂转写-mac\app\`：`server.py` / `app.js` / `index.html` / `style.css` / `VERSION`（BOM 格式保持不变，内容 `1.26.15`）。
- `使用说明.txt` 标题更新为 v1.26.15。
- 重打：

```
D:\DSH-Data\workspace\installer\mac\课堂转写-mac-v1.26.15.zip
size_bytes = 36,382,942
size_mb    = 34.70
entries    = 19
sha256     = 908BA7F5C62A028C7850003D244F611B442964089859477C5C6280592C825592
```

- zip 内 5 个同步文件的 SHA256 与源一致；旧 `课堂转写-mac-v1.26.11.zip` 已删除。

## 8. 线上 8787

- 打包前后 `/api/ping` 均 200，`pid=3400`；进程创建时间 2026-11-01 19:00:31，未重启、未停止。
- 本版改动全部是静态文件与脚本，8787 不需要重启；已打开的页面需刷新（Ctrl+F5）加载新 `app.js`。

## 9. 未验证 / 风险

1. 真实摄像头取流（权限、画面、连拍）需真机；本轮只验证服务端 `/api/shot` 接收与文档插入，前端未改。
2. 真实 ASR / 网络错误（真实 429、超时、连接重置、非 JSON 错误体）未打真实接口，用 stub 注入验证。
3. 录音 → `degrade()` → `stored` 路径没有用假麦克风真实录 30 段；并发/让路使用“孤儿导入”注入同一 `recoverStored()` 队列。
4. macOS 包未在 macOS 上实际启动验证；只做了文件同步、zip 结构与 hash 校验。
5. `shot_link_style=md` 的页面预览未改、未验证。
6. `VERIFY_LEDGER.md` 仍有 🟡 项（真实 ASR、摄像头等），独立复核签字状态以台账为准。
