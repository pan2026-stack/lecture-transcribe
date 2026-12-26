# 课堂转写 1.26.21 变更与验证记录（工作树，仅 Windows，未打包）

> 版本：**1.26.20 → 1.26.21（待 bump）**。当前 `VERSION` 仍是 `1.26.20`（9 B / 2026-11-02 21:27:16 / sha256 `ED352531E832808665452059F7F0CFB3D847AC9C424981A8062CF036F2E0C007`）；按约定**打包时才 bump**，本文编写期间不改版本号、不生成安装包。
> 平台：**仅 Windows**。不生成、不校验、不分发 mac 包，打包流程只走 Windows 分支。
> 主题：手机图片从「遮罩弹窗」改为**「拍板书式」浮动面板**——无遮罩、可拖动、位置记忆；面板内给本课缩略图（`mm:ss`）与单张删除（只移除本课记录，不删知识库原图）。
> 基线：2026-11-02 21:55:50 工作树（`app.js` 21:46:33、`index.html` 21:46:07、`style.css` 21:55:50；`server.py` 本轮未改，17:35:06）。四文件 size / mtime / SHA256 见第 5 节（核对时间 2026-11-02 22:0x，现场重算）。
> 台账：`VERIFY_LEDGER.md` 新增 **C35**，状态 **✅ 已由复核员 c328f842 独立复验 PASS**。
> 操作边界：本轮只写文档；不改代码、不打包、不重启或停止任何服务，未访问 8787；测试在副本 8897 + Edge 上完成（测试脚本产物见 `shots/phone-panel2-*`）。

## 1. 版本与基线

- 目标版本：**1.26.21**。
- 当前版本：`VERSION` = **1.26.20**（9 B，内容 `1.26.20` + CRLF）；打包时 bump 到 `1.26.21`。
- 本版范围：
  - 手机图片入口（左侧「手机图片」）不再打遮罩弹窗，改成右侧固定 320×420 的浮动面板；
  - 面板可拖头部移动，位置记在 `localStorage['lt:phonePanelPos']`，关掉再开恢复；
  - 面板内新增「本节课图片」竖排缩略图（带 `mm:ss`），点图看大图、每张可 × 移除；
  - 移除只改本课记录（`shots` + 页面图片行 + 本地草稿），不删知识库原图、不发 DELETE。
- 不改：拖拽 / 多选 / Ctrl+V 三个入口、压缩参数（最长边 1600 / JPEG 0.82）、`/api/shot` 协议与落盘位置、串行上传队列、进度与汇总文案、上传后的 `/api/shot/backfill` 回填链路。本轮 `server.py` 未改（hash 与 1.26.20 包内一致），仍随安装包同步。
- 流程状态：**✅ 已由复核员 c328f842 独立复验 PASS**。24/24 断言与 qa 两档 8/8 已由测试脚本落盘，但尚未经复核员签字，按约定不得 bump / 打包。

## 2. 变更

### 2.1 入口与开关

- 打开 / 关闭：左侧 rail 的 `#btnPhoneImage`（`index.html:51`，`<span class="ic">🖼</span>手机图片`）点一下打开，再点一下关闭（`app.js:7345-7349`）。
- × 关闭：面板右上 `#phoneClose`（`index.html:141`），绑 `closePhonePanel`（`app.js:7351-7352`）。
- Esc 关闭：只在面板可见时生效（`app.js:7419-7424`）。
- **点面板外不关闭**：面板没有遮罩层，也没有 document 级“点外关闭”处理；实测点转写区后 `visible:true`。
- 打开时先收掉截图 / 拍板书两个取画面板，避免叠在一起抢流（`app.js:7265-7270`）。
- 关闭只收起面板，不取消已入队的上传；传完也不自动关，可接着传（沿用 1.26.20 的队列语义）。

### 2.2 浮动面板：无遮罩、可拖动、位置记忆

- markup：页面内浮动的 `div.phone-panel`（`index.html:136-161`），**不在 `.modal-layer` 内**；页面里只剩 `#courseModal`（`index.html:309`）和 `#resumeModal`（`:338`）两个与本功能无关的 `.modal-layer`。
- 默认几何：`position:fixed; right:22px; top:96px; width:320px; height:420px`，`z-index:58`（`style.css:4340-4346`），`max-height: calc(100vh - 24px)`（`:4347`）。对比 1.26.20 的 460px 宽遮罩弹窗（`tools/CHANGELOG-1.26.20.md:54`），本版收窄成 320×420。
- 拖动：只认头部 `.pp-head`（`app.js:7143`）；按在按钮上不启动拖动（`:7150`）；`pointerdown` + `pointermove` + `pointerup/pointercancel`，拖起时 `setPointerCapture`（`:7149-7172`）；头部 `cursor:move; touch-action:none`（`style.css:4356-4360`）。
- 位置记忆：键名 `const PHONE_POS_KEY = 'lt:phonePanelPos';`（`app.js:7105`）；`pointerup` 时把夹取后的 `{left,top}` 写进 localStorage（`:7165-7170`、`:7128`）；每次打开 `restorePhonePos()` 恢复（`:7132-7138`、`:7273`）。
- 夹取：`clampPhonePos()` 按 8px 边距把面板夹在视口内（`:7108-7118`）；窗口 resize 时再次夹回（`:7174-7178`）。
- 视觉：圆角 16、半透明背景 + `backdrop-filter: blur(12px)`（`style.css:4350-4355`），暗色主题一套（`:4480-4495`）；没有 footer、没有“取消 / 关闭”按钮，关闭入口只有 tab、×、Esc。

### 2.3 面板内容：选图 / 拖入 / Ctrl+V + 本课缩略图

- 头部：标题「手机图片」、计数「N 张」（`index.html:140`；渲染 `app.js:7185`）、×。
- 虚线区 `#phoneDrop`：「点这里选图，或拖进来」+「JPG / PNG / HEIC，单张 25MB 内，可多选」（`index.html:144-148`）；整块是按钮语义（`role="button" tabindex="0"`），点击、Enter、Space 都拉起选图框（`app.js:7397-7406`）；hover / 拖入高亮与 dark 配色见 `style.css:4405-4412`、`:4485-4492`。
- 「选择图片」`#phonePick` + 多选隐藏 input `#phoneInput`（`index.html:149-152`；`app.js:7408-7417`）。
- Ctrl+V 提示「也可以 Ctrl+V 粘贴」（`index.html:153`）；实际粘贴仍走全局监听（`app.js:7029-7047`），面板开着也不影响；本轮只实测了关闭面板后的 Ctrl+V（见 3 节）。
- 进度行 `#phoneProgress`（`index.html:154`；`app.js:7249-7261`）：上传时「正在处理 1/2…」，全部结束后汇总「已上传 N 张，插入到 mm:ss」/「已上传 N 张，M 张没成功」，3 秒后清空（`:7286-7321`）。串行队列（`phoneQueue` / `pumpPhoneQueue`）沿用 1.26.20，未改。
- 本节课图片列表 `#phoneThumbs`（`index.html:155-159`）：竖排 `.pp-thumb`，缩略图 68×50（`style.css:4461-4467`）+ `mm:ss` 时间（`app.js:7214-7216`，`fmtMMSS` `:935`）+ 删除 ×（24×24，`style.css:4470-4478`）。
- 列表来源是本会话 `shots`（**含拍板书 / 截图 / 手机图片**，`app.js:7182`、`:7188-7190`），按 `sec` 升序；没有图时显示「这一节还没有图片」（`:7191-7197`）。
- 缩略图点击：`window.open('/api/shot?name=…', '_blank', 'noopener')` 看大图（`app.js:7209-7211`）；**本轮未实测这一条**。

### 2.4 删除：只移除本课记录

- 每张缩略图右下 ×（`app.js:7217-7226`）调用 `removeShotFromSession(name, sec)`（`:7236-7247`）：
  1. 先按 `name` + `sec` 找记录，找不到再按 `name`（`:7238-7240`）；
  2. `shots.splice` 移除（`:7241`）；
  3. `persistSession()`（`:7242`）→ 本地草稿的 `shots` 同步（`:764-781`，`:777`）；`saveDraftsNow` 只写 localStorage（`:578-580`）；
  4. `renderShotRows()`（`:7243`）→ 页面图片行按新数组重建（`:6890-6897`）；
  5. `updateCamCount()`（`:7244`）→ 计数与面板缩略图一起刷新（`:5865-5868`，内部调 `renderPhoneThumbs()`）；
  6. info 横幅「已移除 1 张（原图保留在知识库）」，3 秒自动消失（`:7245`）。
- 删除函数内没有 `fetch`：不删知识库原图、不调用任何后端删除 / 回填接口；实测 `deleteRequests=0`。
- 已经回填进讲稿 / 笔记里的图片引用**不会**因为这次移除而回滚删除（本版不做文档回滚，也不在范围）；下次保存转写稿时按当前 `shots` 生成，不含这张。
- 实测：`thumbs 2→1`、`rows 2→1`、`shots 2→1`、`savedShots=1`、横幅 `3044 ms` 后 hidden。

### 2.5 与 1.26.20 的差异

| 项 | 1.26.20（遮罩弹窗） | 1.26.21（浮动面板） |
|---|---|---|
| 容器 | `.modal-layer` 遮罩 + 弹窗 | 页面内浮动 `div.phone-panel`，无遮罩 |
| 宽度 / 高度 | 460px 宽（`tools/CHANGELOG-1.26.20.md:54`） | 320×420（`style.css:4345-4346`） |
| 点面板外 | 点遮罩空白关闭（`tools/CHANGELOG-1.26.20.md:53`） | **不关闭**（无遮罩、无点外处理） |
| 拖动 / 位置 | 无 | 拖头部；`lt:phonePanelPos` 记忆 |
| 列表 | 无（只有拖拽区 / 选择 / 进度 / 页脚） | 本课缩略图竖排 + `mm:ss` + 每张删除 × |
| 关闭入口 | × / 取消 / 关闭 / 遮罩 / Esc | tab 再点 / × / Esc |
| 保留 | 三入口、串行队列、进度与汇总、`/api/shot` 与回填 | 同左 |

- 旧面板 markup 为 `index.html:136-167`（含页脚「传完面板不用关，可以接着传」+ 取消 / 关闭，见 `tools/CHANGELOG-1.26.20.md:42-47`）；新版为 `index.html:136-161`，页脚与遮罩一并去掉。

## 3. 实测（副本 8897 + Edge，24/24 PASS）

> 来源：`shots/phone-panel2-verify.log`（26 行 / 2,328 B，末行 `ALL PASS (24)`）；测试在副本 8897、Edge、1440×900 上跑，未写真实知识库。

| 断言 | 实测值 |
|---|---|
| 初始不常驻（tab 未点） | `visible:false`、`layers:0` |
| 点 tab 打开 | `visible:true`、计数 `0 张` |
| 无遮罩 | 可见 `.modal-layer` = **0**；`isModalLayer:false`、`ancestor:false` |
| 浮动定位 | `position:fixed`；rect `1098,96,1418,516`（320×420，视口 1440×900） |
| 选择图片 / 虚线区点击 | 都能拉起选图框（`picker:true`、`dropZone:true`） |
| 拖动 | `1098,96 → 998,176`（拖头部 100px） |
| 位置记忆 | `localStorage lt:phonePanelPos = {left:998,top:176}`；关闭再开恢复 `998,176` |
| 上传 2 张 | `thumbs=2`、`times=["00:05","00:12"]`、`rows 0→2`、`shots 0→2`、`posts=2`（113 ms） |
| 上传后 | 面板保持打开（`visible:true`） |
| 删除 1 张 | `thumbs 2→1`、`rows 2→1`、`shots 2→1` |
| 删除横幅 | 文案「已移除 1 张（原图保留在知识库）」，`kind:info`；**3044 ms** 后 hidden |
| 删除持久化 | `savedShots=1`、`shots=1`；`deleteRequests=0`，请求方法只有 `GET` / `POST` |
| 点面板外（转写区） | 面板仍 `visible:true`（不关闭） |
| Esc / × | 均能关闭（`visible:false`） |
| 关闭后 Ctrl+V | `shots 1→2`（70 ms）、`posts=3`、`panel:false` |
| 再拖入图片 | `shots 2→3`、`thumbs=3`（57 ms）、`posts=4` |
| 脚本错误 | `pageerror=[]` |
| 语法 | `node --check app.js` → exit 0（本轮复跑） |
| qa 两档 | `1440×900` 8/8、`1120×780` 8/8，`✓ 全部通过`（`shots/phone-panel2-qa.log`） |

- 24 条断言明细都在 verify 日志里，逐条带实测 JSON；不是“智能体自述”。
- 面板状态截图的时间戳晚于 `style.css` 最后修改（21:55:50），测试跑的是最终样式。

## 4. 证据

### 4.1 截图（已打开核对，均为 1440×900）

| 文件 | 字节 | sha256 | 内容 |
|---|---:|---|---|
| `shots/phone-panel2-open.png` | 292,887 | `4DE823DC09E95881966A9DF1AB48AEF21728AB467E8B49B89E43234529F595FD` | 面板刚打开，0 张，空态 |
| `shots/phone-panel2-thumbs.png` | 297,953 | `C50E58F7857D0CC46806A70608E3B3F7507BDBEB469F1CE2B5960929D3634FA7` | 传 2 张后，缩略图 `00:05` / `00:12` |
| `shots/phone-panel2-delete.png` | 299,517 | `CDDC6ADA94299557F01D4E064D06CE8D8227883B95B07EC2D04A96AE8B2C2688` | 删除 1 张后，剩 `00:12` + 横幅 |

截图内可见文字（原样）：

- `手机图片` / `0 张` / `点这里选图，或拖进来` / `JPG / PNG / HEIC，单张 25MB 内，可多选`（open）
- `选择图片` / `也可以 Ctrl+V 粘贴` / `本节课图片` / `点图看大图 · × 只移除记录` / `这一节还没有图片`（open）
- `已上传 2 张，插入到 00:00`（thumbs 顶部成功横幅）、面板内 `2 张`、`00:05`、`00:12`
- `已移除 1 张（原图保留在知识库）`（delete 顶部信息横幅）、面板内 `1 张`
- 左侧 rail 的 `手机图片` tab 与右下角版本角标 `v1.26.20`（说明测试跑在 bump 前的工作树）
- 三张图里面板都在视口右侧浮动：open 在 `1098,96`，thumbs/delete 在拖动后的 `998,176`

### 4.2 日志

- `shots/phone-panel2-verify.log`：2,328 B / 26 行 / sha256 `8AC2A3403C4E22BD714360800923433E0E170BCCFB4B8A65E8FCD91098E95E63`，末行 `ALL PASS (24)`。
- `shots/phone-panel2-qa.log`：768 B / 22 行 / sha256 `C075D57C29D16F133B2C03182F9B4E1684F76E30A229E39AC19A7181D62D5C06`，两档各 8 项全 `✓`，末行 `✓ 全部通过`。
- 日志原文（三行）：

  - `PASS  不是 .modal-layer、无遮罩  {"isModalLayer":false,"ancestor":false,"visibleLayers":0}`
  - `PASS  删除 1 条 → 缩略图 1 / rows -1 / shots -1  {"thumbs":"2→1","rows":"2→1","shots":"2→1"}`
  - `PASS  没有 DELETE 请求（原图未被删除）  {"deleteRequests":0,"methods":["GET","POST"]}`

### 4.3 代码位置

- 面板 markup：`index.html:136-161`（`:136` 注释「无遮罩、可拖动、位置记忆」、`:137` 容器、`:140` 计数、`:141` ×、`:144-148` 虚线区、`:149-152` 选择图片、`:153` Ctrl+V 提示、`:154` 进度、`:155-159` 列表）。
- 开关与拖动：`app.js:7105`（位置键）、`:7108-7118`（夹取）、`:7120-7130`（应用 + 记忆）、`:7132-7138`（恢复）、`:7140-7179`（拖动）、`:7263-7284`（打开 / 关闭）、`:7345-7349`（tab 切换）、`:7351-7352`（×）、`:7397-7406`（虚线区点击）、`:7419-7424`（Esc）。
- 列表与删除：`app.js:7182-7233`（缩略图）、`:7236-7247`（只移除本课记录）、`:7245`（横幅）、`:5865-5868`（计数联动）、`:6890-6897`（页面行重建）、`:764-781`（本地草稿）。
- 样式：`style.css:4337-4495`（面板 / 头部 / 虚线区 / 进度 / 列表 / 缩略图 / 删除键 / dark）。

## 5. 文件清单与当前 hash（2026-11-02 22:0x 现查）

| 文件 | 字节 | mtime | sha256 |
|---|---:|---|---|
| `app.js` | 370,945 | 2026-11-02 21:46:33 | `310AD4A68FD4B88E56C6F92C08B8C815CFAF1EE65E8B6069FA0A3CB2977FDF3B` |
| `index.html` | 30,879 | 2026-11-02 21:46:07 | `545C303287012FF08DC3D3E3FA9B03D0E1C83CC2EE0AC9EEEDB32901DF1C0442` |
| `style.css` | 150,803 | 2026-11-02 21:55:50 | `31E3759ACF2F2F8FCFB3C7841BB68B6B341235F230AF89492411ACAF7DC13ED3` |
| `server.py` | 153,711 | 2026-11-02 17:35:06 | `0593E22DA80EAE7D1E571F18DEDCA730778626ACA597009EFEBE5BD2288E5F8F` |
| `VERSION` | 9 | 2026-11-02 21:27:16 | `ED352531E832808665452059F7F0CFB3D847AC9C424981A8062CF036F2E0C007` |

- `VERSION` 内容 `1.26.20\r\n`，本轮未改；打包时 bump 到 `1.26.21`。
- `server.py` 本轮未改，hash 与 1.26.20 包内一致；因 payload 需要完整服务端，仍同步。
- 语法：`node --check app.js` → exit 0（本轮复跑）；`server.py` 未改，未重跑 `ast.parse`。
- 打包时以实际重算的 hash 为准；若打包前还有改动，上表需重算。

## 6. 未验证 / 已知风险

### 6.1 未验证（不得写成已验证）

- **真机触屏拖动**：本轮只有 Edge + 鼠标，未在手机 / 触屏 Windows 上验证 `pointer` 拖动与 `touch-action:none`。
- **真实 `/api/shot` 落盘 / 真图**：上传路径只验证到请求发出、页面行与缩略图增加；未在真实知识库核对 JPEG 落盘、文件名、返回 `name`。
- **缩略图大图**：`window.open('/api/shot?name=…')` 未实际点开验证。
- **浅色主题截图**：三张图都是深色主题；浅色配色只核对了 CSS，没有截图。
- **删除后真实 `/api/save` 往返**：只验证 localStorage 的 `shots` 已减一（`savedShots=1`），未真的保存一次转写稿核对文档里图片行确实消失。
- **窄屏面板位置**：qa 跑到 1120×780，但面板位置 / 夹取只在 1440×900 实测；窄屏下默认右侧是否压住内容、拖到边缘的夹取效果未验证。
- 面板位置只验证了“关掉再开”的恢复，未验证整页刷新 / 换浏览器后的恢复（代码每次打开都读 localStorage，但未实测）。

### 6.2 已知风险 / 设计边界

- **删除不回滚已回填文档**：图片上传后会 `backfillShotToDocs` 写进已有讲稿 / 笔记；本版删除只改本课记录，文档里已写入的图片引用不会删。若用户理解成“从知识库彻底删掉”，需要另行说明。
- **缩略图列的是本课全部 shots**：拍板书、截图、手机图片都会出现在列表里；删除同样只影响本课记录，不影响原图。
- **位置记忆是本机浏览器级**：清缓存 / 换浏览器后回到默认右侧位置；窄屏首次打开由 CSS `right:22px` 定位，超出时靠 `clampPhonePos` 夹回（打开时未保存过位置则不会主动夹取）。
- **面板 320×420 固定**：内容多时列表内部滚动（`overflow-y:auto`），不会自动长高。
- 面板上传走自己的串行队列（`phoneQueue` / `pumpPhoneQueue`），`quiet` 只压掉逐张**成功**横幅；单张失败仍按既有规则弹 sticky 错误 + 「重试」，面板汇总另给一条 warning。失败分支本轮未测。

## 7. 打包（仅 Windows）

- **平台：仅 Windows**。不生成 mac 包，不把 mac 产物列为交付项；已有 mac 包（1.26.19）不随 1.26.21 分发。
- 前置：**C35 独立复核签字后**才允许 bump / 打包；签字前 `VERSION` 保持 1.26.20，安装包不产出。
- 版本：`VERSION` 改为 `1.26.21`（9 B，`1.26.21` + CRLF）。
- payload：从工作树同步 `app.js` / `index.html` / `style.css` / `server.py` 四文件 + `VERSION`；`server.py` 虽未改也一并核对 hash。
- 排除：`config` / `logs` / `sessions` / `stop.flag`；不得带入密钥、日志、会话、停止标记和测试产物（`shots/` 不进包）。
- 构建：只运行一次 Windows 安装包构建；构建后核对包内 `VERSION`、四文件 hash、payload 文件数、`forbidden=none`，再按既有 E2E 流程装 / 卸一次。
- 产物：`installer/课堂转写-安装包-v1.26.21.exe`（构建前不存在）；**不生成、不校验、不分发 mac zip**。

## 8. 复核状态

- **✅ 已由复核员 c328f842 独立复验 PASS**：C35 已写入台账，状态与本文一致；复核需抽查 3 条以上断言（建议：无遮罩 `visibleLayers=0`、删除 `thumbs/rows/shots 2→1` 且 `deleteRequests=0`、位置记忆 `998,176`），并自行复现关键一条。
- 复核签字前，本版只能称“已改并实测”，不能称“已交付 / 可交付”。
