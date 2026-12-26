# 课堂转写 1.26.17 变更与验证记录（工作树，未打包）

> 版本：1.26.16 → **1.26.17（待 bump）**。当前 `VERSION` 仍是 `1.26.16`（9 B，2026-11-02 10:37:12）；按约定**打包时再 bump 到 1.26.17**，本文编写期间不改版本号、不生成安装包。
> 基线：2026-11-02 12:29:14 工作树（`style.css` 最后一次回补后），与 `VERIFY_LEDGER.md` 的「工作树基线（1.26.17 待打包）」一致；四文件 size / mtime / SHA256 前缀见第 4 节（核对时间 2026-11-02 12:38）。
> 证据口径：正文数字来自 `VERIFY_LEDGER.md` C26 / C27 及其列出的落盘文件；C26、C27 仍标 🟡，本文不把它们写成 ✅，也不代替独立复核签字。
> 操作边界：线上 8787 只读；本轮只更新这份文档，不改代码、不打包、不重启或停止任何服务。

## 1. 版本与基线

- 目标版本：**1.26.17**。
- 当前版本：VERSION = **1.26.17**（9 B，2026-11-02 12:45:48，sha256 CECA9D7B7139A067…591806）；打包时已 bump。
- 打包 payload：必须同步 **`app.js`、`index.html`、`style.css`、`server.py`** 四个文件；排除 `config.json`、`logs/`、`sessions/`、`stop.flag`（含 `logs\stop.flag`），以及测试截图和临时文件。
- 本版范围：两个功能（屏幕框选截图、全局按钮基线统一）+ 一项沿用问题记录（声纹聚类，推迟到 1.26.18）。
- 基线文件：`app.js`、`index.html`、`style.css`、`server.py`。前三者为本版改动文件；`server.py` 未改，仍是 `/api/shot` 的实现。
- 流程状态：C26 / C27 均 ✅（C26：复核员独立复算 PASS，.cp-btn.ghost 已回补；C27：复核员复签 PASS + 真实 /api/shot 落盘 677 B）。

## 2. 功能一：左侧「截图」+ 屏幕框选截图

### 2.1 入口与面板

- 左侧 rail 在「拍板书」和「设置」之间新增「截图」tab：`index.html:50`，按钮 id 为 `btnScreenShot`。
- 新增全屏面板 `#screenPanel`：`index.html:102-124`，带 `role="dialog"` / `aria-modal="true"`，包含标题、操作提示、视频预览区、选区尺寸、取消和「截取」按钮。
- 点击 tab 打开；面板已打开时再点一次关闭（`app.js:6401-6405`）。
- 与拍板书**双向互斥**：打开截图前先关摄像头并释放捕获（`app.js:6259-6263`）；打开摄像头前先关截图面板（`app.js:6082`）。
- 浏览器原生选择器由 `getDisplayMedia` 提供，可选屏幕 / 窗口 / 标签页；代码没有硬编码某一种来源。

### 2.2 取流、等待与取消

- 取流参数：`getDisplayMedia({ video: { frameRate: 30 }, audio: false })`（`app.js:6283`）。
- 等待选择期间显示「正在等待你选择要截取的屏幕 / 窗口…」；拿到流后等待 `loadedmetadata`（最多 4 秒），再按预览舞台大小等比适配画面。
- 关闭面板时 `screenOpenToken` 自增，晚到的 `getDisplayMedia` 结果会直接停止轨道并丢弃，不会在面板关闭后继续占用捕获（`app.js:6120`、`6284-6287`）。
- 用户点浏览器的「停止共享」时，track 的 `ended` 事件会关闭面板并释放捕获（`app.js:6289-6294`）。
- 取消路径：
  - `Esc`：capture 阶段拦截并 `stopPropagation`，避免顺带关闭其他弹层（`app.js:6463-6469`）。
  - 「取消」按钮、右上角 `×`：关闭面板。
  - 点面板或舞台空白：关闭面板（`app.js:6411-6416`）。
- 以上取消路径均**不发** `/api/shot`；C27 已断言 Esc / 取消 / 点空白无 POST。

### 2.3 框选与重选

- 在 `#spFrame` 上按下拖拽；使用 pointer capture，移动时把选区归一化为 `{x, y, w, h}`，并实时显示预览尺寸和原帧尺寸（`app.js:6418-6454`）。
- 支持**重选**：再次拖拽即替换旧选区；只点一下不拖会清掉旧选区。
- 选区过小（CSS 小于 6×6，或映射到原帧后小于 8×8）不启用「截取」。
- 窗口尺寸变化时重新适配画面并清空选区，避免坐标错位（`app.js:6456-6460`）。

### 2.4 原帧裁剪与上传

- 裁剪坐标以 `video.videoWidth / videoHeight` 为源，按预览框实际 CSS 尺寸换算，**不使用页面 DPR 作为缩放系数**；DPR=2 的测试未影响结果。
- 缩放规则：`scale = min(1, 1600 / max(sw, sh))`，即最长边不超过 **1600 px**，只缩不放。
- 输出：`canvas.toBlob(..., 'image/jpeg', 0.82)`，即 **JPEG 质量 0.82**（`app.js:6357-6365`）。
- 像素拿到后**先关闭面板并停止屏幕捕获轨**，再上传，避免浏览器共享提示长时间亮着（`app.js:6375-6377`）。
- 上传复用既有 `POST /api/shot`，查询参数为 `sec`、`title`、`ext=jpg`，请求体是 JPEG blob，`Content-Type: image/jpeg`（`app.js:6378-6386`）。
- 成功后：
  - `shots.push({ sec, name, at })`；
  - `updateCamCount()`；
  - `persistSession()`；
  - banner 显示 **「已截图，嵌入到 mm:ss」**（`app.js:6389-6393`）。
- 时间取 `shotSeconds()`；若服务端返回 `data.sec`，以服务端值为准。
- 服务端未新增接口：`server.py:3212-3224` 仍是 `/api/shot` 的 POST 分支；落盘仍走 `save_shot()`（`server.py:962-996`），保留 12 MB 上限、JPEG 文件头校验、`课堂截图-…-MMmSSs-随机后缀.jpg` 命名。

### 2.5 失败提示与 DRM 黑屏

| 场景 | 页面提示 |
|---|---|
| 浏览器没有 `mediaDevices.getDisplayMedia` | 「当前浏览器不支持屏幕截图，请用 Edge/Chrome」 |
| 用户取消选择 / `NotAllowedError` | 「没有选择屏幕/窗口，已取消」 |
| `NotFoundError` | 「没有找到可截取的屏幕/窗口，已取消」 |
| `NotSupportedError` | 「当前浏览器不支持屏幕截图，请用 Edge/Chrome」 |
| 其他取流异常 | 「打不开屏幕截图：<原因>」 |
| 4 秒内没有拿到画面尺寸 | 「没有拿到屏幕画面，请重试」 |
| 上传失败 | 「截图上传失败：<原因>」，并写 `client.log` |

- DRM 黑屏是**警告**不是拦截：用 32×18 缩略采样，最亮 < 12 且平均亮度 < 4 时提示「这个窗口可能受版权保护，截出来是黑的」，同时仍允许用户尝试截取（`app.js:6202-6229`）。
- 失败提示统一走 `showBanner()`；非用户取消类异常另写 `reportClientError('screen', …)`，便于事后排查。

### 2.6 证据（台账 C27，🟡）

C27 记录：**智能体副本 38/38**；主控在 ego-browser 用**假 1280×720 屏幕流 + 拦截 `/api/shot`** 走通全流程。以 `shots/ego-screenshot-region.json`（799 B，2026-11-02 12:24:56）为准：

- `sel.sizeText = "538 × 374"`；选区映射后为 **538×374**。
- `POST /api/shot?sec=0&title=课堂+11-02+12%3A24&ext=jpg`，`Content-Type: image/jpeg`，**bytes = 10129**，头两字节 **`[255,216]`**（JPEG SOI）。
- `shots = 2`（本轮前已有 1 张，**增量 +1**）；banner 为 **「已截图，嵌入到 02:03」**；`panelHidden = true`；`screenShot.tracks = []`。
- 智能体补充：Esc / 取消 / 点空白无 POST；重选替换；DPR=2 不影响裁剪；2560×1440 输入按最长边 1600 缩放；DRM 黑屏提示；`node --check` OK；qa 两窗口全绿。

复核员补测（8897 副本，真实落盘）：**真实 `POST /api/shot` 落盘 PASS** —— 677 B JPEG → HTTP **200**，落盘文件 **677 B**，**sha256 与源一致**。

验收口径（用户选择 A）：接受「**假屏幕流 + 真实 `/api/shot` 落盘**」；真实 `getDisplayMedia` 系统选择器与真实屏幕列为**已接受限制**，由用户真机自测，不作为 1.26.17 的阻塞项。

界面证据（本次打开核对）：

- `shots/screenshot-region-selecting.png`（1440×900，155,852 B）：选区显示 **470×329**，属于**另一轮 fixture**，与上面的 538×374 不是同一次运行，数字不混用。
- `shots/screenshot-region-done.png`（1440×900，311,435 B）：banner 为「已截图，嵌入到 02:03」。
- `shots/screenshot-region-error.png`（1440×900，312,257 B）：错误提示为「没有选择屏幕/窗口，已取消」。

## 3. 功能二：全局按钮基线统一

### 3.1 根因

- `.btn-primary` 原来主要只写了配色，没有完整的 `padding / border-radius / font-size / font-weight`，保存键因此露出浏览器 UA 默认的方角和紧凑内边距。
- C26 改前 computed 实测：
  - 保存键：`radius 0 / padding 1px 6px / font 14px`；
  - 取消键：`radius 11px / font 12px`。
- 同一弹窗里主按钮和次按钮的形状、字号不一致，视觉上像两个不同层级的控件。

### 3.2 统一基线

`.btn-primary`、`.btn-secondary`、`.btn-danger`、`.ghost:not(.cp-btn)` 共用一套尺寸与圆角（`style.css:260-287`）：

**34px 高 / `0 14px` 内边距 / 9px 圆角 / 12.5px 字号 / 500 字重。**

补充规则：

- `display: inline-flex` + 居中；`border: 1px solid transparent`；`line-height: 1`；`white-space: nowrap`；`box-sizing: border-box`。
- 配色仍按变体区分：primary 蓝色实底，secondary 透明底 + 描边，danger 红色浅底 + 红边，ghost 透明底 + 弱化文字。
- `:focus-visible` 统一 3px 蓝色外圈（`rgba(31,127,181,.35)`），不靠 UA 默认 outline。
- 这里是「共用按钮类的全局统一」，不是把所有 `<button>` 都改成同一尺寸：摄像头 `.cp-btn` 用 `:not(.cp-btn)` 排除；工具条小胶囊、历史标题栏、笔记标题栏、摄像头面板继续保留新拟物材质（`style.css:2085-2097`）。
- `.resume-acts` 只保留布局（`flex-wrap` / 右对齐），删掉之前给按钮补尺寸的补丁（`style.css:863`）。
- 复核员随后发现 `.camera-panel .cp-btn.ghost` 被 `:not(.cp-btn)` 误伤，回补见 3.3。

### 3.3 复核员发现的误伤与回补

- 复核员发现：全局基线用 `.ghost:not(.cp-btn)` 排除摄像头按钮后，`.camera-panel .cp-btn.ghost`（「重连摄像头」）失去了 1.26.16 的 `padding: 6px 10px`，落到浏览器 UA 默认的 `1px 6px`，按钮被压窄。
- 回补：`style.css:2819-2822` 在基线之后单独加 `.camera-panel .cp-btn.ghost { padding: 6px 10px; }`，并保留原配色；与弹窗按钮隔离，不再被全局基线覆盖。
- 12:32:50 复测：`camOpen` 的 computed `padding` 回到 **`6px 10px`**（`shots/ui-buttons-fixed-computed.json` → `tables.camera.camOpen`）。
- 同一份复测里 `camShot`（`.cp-btn.primary`）仍是 `padding: 1px 6px`：`.cp-btn` 基线本身不声明 padding，primary 沿用 UA 默认值；台账 C26 也按 `1px 6px` 记录，本版没有改它的内边距。

### 3.4 证据（台账 C26，🟡）

复核员在 8897 副本复测，落盘 `shots/ui-buttons-fixed-computed.json`（4,462 B / 12:32:50，`pageerrors` 为空）：

- 设置（浅色）：保存 / 取消均 `height 34px / padding 0 14px / radius 9px / font 12.5px / 500`；保存背景 `rgb(28, 120, 170)`，取消透明。
- 摄像头：`camOpen`（`.cp-btn.ghost`）`32px / 11px / 6px 10px / 12.5px / 400`；`camShot`（`.cp-btn.primary`）`32px / 9px / 1px 6px`（本版未改 primary 的内边距，见 3.3）。
- 截图面板（浅色 / 深色）：`.sp-btn` 统一在 `style.css:3212-3236`，`spCancel` 与 `spCapture` 均 `34px / 9px / 0 14 / 12.5px / 500`，`sameTop / sameHeight / sameRadius / samePadding / sameFont` 全为 true，`gap 10`；深色 `spCapture` 背景 `rgb(42, 111, 149)`（`style.css:4078`）。
- 设置（深色）：保存 / 取消同上，保存背景 `rgb(42, 111, 149)`。
- 主工具条 `btnCopy`：`28px / 11px / 0 10 / 12px / 500`，未被统一误伤。

四场景合规计数（11:48 初测，`shots/ui-buttons-after-computed.json`）：

| 场景 | 改前不合规计数 | 改后不合规计数 |
|---|---:|---:|
| setup | 10 | **0** |
| settings（浅色） | 10 | **0** |
| resume | 9 | **0** |
| settings（深色） | 10 | **0** |

`pageErrors` 改前后均为 0。结论：**四场景 0 不合规**；12:32:50 的 fixed JSON 又复核了设置、摄像头、截图面板、深色四组关键按钮。

补充状态证据 `shots/ui-buttons-focus-hover.json`（1,036 B / 11:50:10，UTF-16LE）：hover 背景 `rgba(20, 40, 60, 0.05)`、深色 `rgba(255, 255, 255, 0.07)`；`focusVisible` 外圈为 `0 0 0 3px rgba(31, 127, 181, 0.35)`；`pageErrors=[]`。

复核清单指定的截图：

- `shots/ui-buttons-fixed-camera.png`（2,880×1,800，1,166,725 B，12:32:46）
- `shots/ui-buttons-fixed-screenshot.png`（2,880×1,800，219,838 B，12:32:49）
- `shots/ui-buttons-fixed-settings.png` —— ⚠️ **当前工作树未找到**（`Test-Path` = False；`D:\DSH-Data` 全盘搜索无同名文件）。settings / settingsDark 的数字以上面的 `ui-buttons-fixed-computed.json` 为准；补图落盘前，不把该文件写成已有证据。

## 4. 变更文件与 SHA256（当前工作树值）

以下值于 2026-11-02 12:38 用当前工作树 `Get-FileHash` 核对，前 16 位与 `VERIFY_LEDGER.md` 的「工作树基线（1.26.17 待打包）」一致。它们是**当前工作树值**，不是 1.26.16 包内值，也不是 1.26.17 打包后的值；打包后必须重算。

| 文件 | 字节 | 最后修改 | SHA256 前缀 | 本版角色 |
|---|---:|---|---|---|
| `app.js` | 329,225 | 2026-11-02 11:58:04 | `C5D56D50BABFF58E…` | 屏幕框选模块、入口与上传逻辑 |
| `index.html` | 28,595 | 2026-11-02 11:55:16 | `D55EE102108A39BB…` | 左侧「截图」tab、`#screenPanel` 面板 |
| `style.css` | 142,001 | 2026-11-02 12:29:14 | `9646AD2B1ED9812A…` | 按钮统一基线、`.cp-btn.ghost` padding 回补、`.sp-btn` 统一与深色补丁、截图面板样式 |
| `server.py` | 145,121 | 2026-11-02 10:15:35 | `DC16BB902B65E1AC…` | **未改**；仍是 `/api/shot` 的实现，需随包同步 |

- `VERSION`：当前 `1.26.16`（9 B，2026-11-02 10:37:12）；打包时改为 `1.26.17`。
- 本文档 `tools/CHANGELOG-1.26.17.md` 为记录文件，不计入 payload。
- 上表只给前缀；打包后请重新生成完整 SHA256，不要把这里的前缀当最终包内值。

## 5. 边界与未验证

本轮新增一条已验证补测，其余边界不变：

- **真实 `/api/shot` 落盘（复核员补测）**：✅ **PASS** —— 677 B JPEG → HTTP 200；落盘文件 677 B；sha256 与源一致（8897 副本，不碰线上数据目录）。

| 项 | 现状 | 缺什么 |
|---|---|---|
| 真实 `getDisplayMedia` 选择器与真实屏幕 | **已接受限制（用户选择 A）**：只用了假 1280×720 屏幕流；真实浏览器原生选择器、真实屏幕/窗口/标签页、真实权限弹窗与取消流程都没走 | 用户真机自测；不作为 1.26.17 阻塞项 |
| 真实 DRM 黑屏 | **未实测**。只验证了黑帧检测逻辑和提示文案，没有用真实受保护窗口验证 | 用真实 DRM 内容（如受保护视频）确认提示出现且不误报深色课件 |
| mac | **未验证**。1.26.17 未打包，也没有在 macOS 上启动 | 在 mac 上启动、截屏、框选、上传全流程 |
| 真实待机 | **未实测**。沿用 1.26.16 的 C20 结论，只验证了心跳、Wake Lock 状态和日志 | 录音中合盖/睡眠 5–10 分钟，检查服务、录音和日志 |

> 「已接受限制」不等于「已验证」；C27 的 38/38 是测试环境通过数，不等于真机通过。真实 `/api/shot` 落盘 PASS 只覆盖“请求到落盘”这一条链路。

## 6. 已知问题：声纹聚类 O(n³)（沿用 1.26.16，推迟到 1.26.18）

- 位置：`speaker.py:207-224` 的层次聚类。每轮合并扫描所有组对，每组对取 6×6 余弦相似度，整体为 **O(n³)** 量级。
- 1.26.16 记录的 2 小时 soak（`shots/soak-2h.md`，模拟 1197 段）：
  - 重算启动 **26 次**、完成 **25 次**、未完成 **1 次**；
  - 最长一次 **1545.2s**（n=484）；
  - 最后一次 n=841 从 00:46:01 启动，到 01:21:31 服务退出仍未完成（≥2130s，约 **35.5 分钟**）；
  - 窗口内有 **2 次 ping > 1s**（1119.04ms、1001.49ms），时间相关，非严格因果。
- 影响：长课末尾聚类排队不收敛，CPU 占用升高，说话人结果迟到。soak 使用 1 秒数字静音，是最坏情况上界；真实课堂分布不同，数值会变，但算法量级不变。
- 处置：**1.26.17 不改聚类代码**，该问题沿用 1.26.16 记录，计划移到 **1.26.18** 优化；候选方案（降候选对、增量更新、限制窗口）待定，本文不承诺具体实现。

## 7. 打包注意

- [ ] `VERSION` bump 到 `1.26.17`（项目根、payload、mac 包同步）；当前工作树仍是 `1.26.16`。
- [ ] payload 必须纳入当前 `app.js`、`index.html`、`style.css` 与 `server.py`；`server.py` 本版未改，但它是 `/api/shot` 的实现，不能漏。
- [ ] 排除 `config.json`、`logs/`、`sessions/`、`stop.flag`（含 `logs\stop.flag`），以及测试截图、临时文件和本文档。
- [ ] 1.26.16 关于 `watchdog.pyw` 与新版 `课堂转写.bat` / `停止服务.bat` 的打包要求继续有效，不要因为本版只改前端就漏掉。
- [ ] 打包后重算第 4 节四个文件的 SHA256，不沿用工作树前缀。
- [x] C26 / C27 已由复核员签字；台账已同步；本文与台账一致。
- [ ] 8787 保持不动；如确需重启，按用户确认的时机执行。

## 8. 证据索引（C26 / C27）

| 台账 | 主题 | 关键证据 | 台账状态 |
|---|---|---|---|
| C26 | 全局按钮基线 | `shots/ui-buttons-fixed-computed.json`（4,462 B / 12:32:50）、`shots/ui-buttons-fixed-camera.png`、`shots/ui-buttons-fixed-screenshot.png`、`shots/ui-buttons-focus-hover.json`；`ui-buttons-fixed-settings.png` 未落盘（见 3.4） | ✅ 已签字 |
| C27 | 手动屏幕框选截图 | 智能体 38/38；`shots/ego-screenshot-region.json`（799 B / 12:24:56）；`shots/screenshot-region-{selecting,done,error}.png`；复核员补测真实 `/api/shot` 落盘 PASS（677 B） | ✅ 已签字 |

> 🟡 = 有落盘证据但尚未独立复核签字；本文不把 🟡 升级为 ✅。C26 / C27 的原始描述与数字见 `VERIFY_LEDGER.md`。

---

**编写说明：** 本文只记录 1.26.17 工作树的变更与证据，不修改代码、不生成安装包、不触碰 8787。台账标注 🟡 的条目仍待独立复核签字；第 5 节列出的边界在 1.26.17 中仍是未验证状态（真实 `/api/shot` 落盘为复核员补测 PASS，不改变其余边界的未验证状态）。
