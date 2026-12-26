# 1.26.14 变更与验证记录（2026-11-01）

> 本版只做两件事：修长稿分块 bug、重打安装包并做端到端安装演练。
> 线上 8787 全程未重启，始终是 pid=3400。

## 1. 长稿分块 bug（产品代码）

### 1.1 复现

```
python -m unittest tests.test_notes_recovery.RecoveryTests.test_long_transcript_completes_all_chunks -v
→ [notes] 转写稿 5 段 / 32044 字
  [notes] 分 3 段整理讲稿
  FAIL: 'error' != 'done'
```

进度接口里的真实错误：

```
stage= error error= 'str' object has no attribute 'get'
```

### 1.2 根因

`server.py` 的分块逻辑把 lines 装进 `chunks`：

```python
chunks, buf, used = [], [], 0
for seg in segments:
    line, spk_prev = _seg_line(seg, spk_prev)   # line 是字符串
    ...
    buf.append(line)
...
for idx, chunk in enumerate(chunks):
    ...
    if any(x.get("spk") for x in chunk) else ""   # ← chunk 是 list[str]
```

`chunk` 是字符串行列表，不是 segment dict。任何 >24000 字符的长转写都会走到这里，是**产品代码 bug**，不是测试夹具问题。

### 1.3 修复

```python
# 分块里存的是已排好版的字符串行，不是 segment dict；发言人信息要
# 从原始 segments 判断，不能对 chunk 里的字符串调 .get()。
has_spk = any(bool(seg.get("spk")) for seg in segments)
...
if has_spk else ""
```

改动位置：`server.py` 的 `_generate_notes()` 长稿分块分支。

### 1.4 修复前后同一段长稿

| 阶段 | 结果 |
|---|---|
| 修复前 | `stage=error`，`'str' object has no attribute 'get'` |
| 修复后 | `stage=done`，`calls=4`（3 块正文 + 1 次笔记），`article_exists=True`（287 字），`notes_exists=True`（177 字） |

### 1.5 新增行为断言

`tests/test_notes_recovery.py::test_two_hour_transcript_survives_multiple_chunks`：

- 8 段，时间跨度 `00:00` → `02:20:00`（>2 小时）；
- 51332 字，分 **4 块**；
- 断言 `stage=done`、`calls>=4`、`article_path`/`notes_path` 均存在且正文含“完整讲稿”。

全套测试：

```
python -m unittest discover -s tests -p "test_*.py" -v
→ Ran 7 tests in 6.763s
→ OK
```

（环境无 pytest，按项目现有 unittest 入口执行。）

## 2. 1.26.14 安装包

- `VERSION` = 1.26.14
- payload 同步 `server.py` / `app.js` / `index.html` / `style.css` / `课堂转写.bat` / `停止服务.bat` / `VERSION` / `app.ico` / `config.example.json`
- 第一版 1.26.14 打包后做安装演练，发现安装目录会多出 `payload.tar.gz`（C# 壳解压时留在临时目录，被 robocopy 带进目标），且 fresh install 会把 `config.example.json` 复制成空 `config.json`。
- 已修 `install-template.txt`：
  - `robocopy ... /XF config.json payload.tar.gz install.cmd`，并在升级时清掉旧的 `payload.tar.gz` / `install.cmd`；
  - 删除“没有 config.json 就复制 config.example.json”的逻辑，fresh install 只保留 `config.example.json`。
- 修完重新打包（最终 1.26.14）：

```
D:\DSH-Data\workspace\installer\课堂转写-安装包-v1.26.14.exe
size_bytes = 215,865,303
size_mb    = 205.87
mtime      = 2026-11-01 19:47:25
sha256     = 67D278D94FC23C9B593422F0CFC1F772D9E3A025CDCF966320C79FE01052C7D6
```

- 桌面副本：`C:\Users\92182\Desktop\课堂转写-安装包-v1.26.14.exe`（同 size/hash）
- 旧 1.26.13 包已从桌面和 installer 目录删除。
- 安装说明（installer + 桌面）已更新到 v1.26.14 / 206 MB。

## 3. 端到端安装演练（%LOCALAPPDATA%\课堂转写）

### 3.1 前置

- `%LOCALAPPDATA%\课堂转写` 原本 **不存在**（无需恢复用户旧目录）。
- 8787 由 pid=3400 占用，演练全程未停、未碰。
- 桌面 `课堂转写.lnk` 原指向项目目录，已先备份，演练后恢复。

### 3.2 安装

```
set KB_INSTALL_QUIET=1
"C:\Users\92182\Desktop\课堂转写-安装包-v1.26.14.exe"
→ installer_exit=0
→ 安装位置：C:\Users\92182\AppData\Local\课堂转写
→ 安装完成：桌面已生成「课堂转写」图标。
```

安装后（未启动服务前）：

```
config.json exists=False
config.example.json exists=True (633 B)
payload.tar.gz exists=False
install.cmd exists=False
VERSION = 1.26.14
python\pythonw.exe exists=True
课堂转写.bat / 停止服务.bat exists=True
```

桌面快捷方式：

```
target = C:\Users\92182\AppData\Local\课堂转写\课堂转写.bat
workdir = C:\Users\92182\AppData\Local\课堂转写
icon = C:\Users\92182\AppData\Local\课堂转写\app.ico,0
desc = 双击打开课堂转写；停止请用「停止服务.bat」或页面停止按钮
```

### 3.3 用安装目录的 python 起 8899

```
C:\Users\92182\AppData\Local\课堂转写\python\pythonw.exe server.py --port 8899
→ ping {"ok": true, "pid": 18924}
→ /api/config version=1.26.14
→ 页面 200，标题「课堂转写」，无 JS 错误
→ 截图 shots/install-e2e-8899.png（212,305 B）
→ 启动后服务会在安装目录生成 config.json（612 B）
```

停止测试实例：

```
POST /api/shutdown → 8899 down，无 pythonw 8899 残留
```

### 3.4 卸载演练（保护 8787 的说明）

安装目录的 `卸载.bat` 第 7 行原为：

```
for /f ... ('netstat -ano | findstr ":8787" | findstr "LISTENING"') do taskkill /PID %%p /F
```

它会无条件杀掉 8787 上的进程（即用户当前 pid=3400）。为遵守“绝不碰 8787”，演练前只删除了这一行，其余卸载逻辑原样执行（脚本特意保留 `config.json`）。

```
uninstall_exit=1（脚本删到自身时 cmd 报 "The batch file cannot be found."）
已卸载。课堂记录保留在 ...
```

卸载后实际状态：

```
程序文件：已清理（server.py/app.js/bat/python/models/vendor 等全部消失）
桌面快捷方式：已删除
注册表卸载项：已删除
剩余文件：config.json (612 B)、config.example.json (633 B)
目录：%LOCALAPPDATA%\课堂转写 仍存在（只含上述两个 json）
```

因为原本没有用户目录，演练后已把测试残留目录清掉，并恢复原桌面快捷方式；8787 仍 pid=3400 正常。

### 3.5 线上 8787 页面 QA（未重启）

```
node tools/qa.js "http://127.0.0.1:8787/?qa=1" shots
→ 1440×900 / 1120×780 各 8 项，全部通过
```

## 4. 未验证 / 风险

1. 卸载脚本无条件 `taskkill` 8787 的行为未改（为保护线上 pid=3400，演练时临时删掉该行）；如果用户机器上 8787 跑着别的服务，卸载会误杀。建议下一版改成按安装目录过滤。
2. 卸载脚本删到自身时返回 exit=1 并打印 "The batch file cannot be found."，但清理动作已完成。
3. `config.json` 按脚本行为保留（设计如此，避免卸载丢 KEY）；`config.example.json` 也保留，属于小残留。
4. 安装演练没有用“双击”图形方式，而是 `KB_INSTALL_QUIET=1` 命令行静默安装（默认路径），未走 `choice` 交互；安装逻辑与默认路径一致。
5. 线上 8787 仍运行清理前启动的 pid=3400：`/api/watchdog` 仍 200，代码层已 404；按要求未重启。
6. 1.26.13 的旧包已删；演练后 `installer` 目录只剩 1.26.14 安装包和构建中间文件（payload.tar / payload.tar.gz / stub.exe）。
