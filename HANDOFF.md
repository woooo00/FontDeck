# FontDeck — 接手者必读（HANDOFF）

> 这份文件是给**接手继续改写的人 / AI** 的第一入口。先读完这一页，再看 `README.md`（架构）、
> `docs/progress.md`（完整开发史）、`docs/update.md`（自动更新机制）。
>
> 交接快照：2026-12-05。当前线上版本 **v1.1.8**（GitHub Release 已发布，含一键安装器 `FontDeck-Setup.exe`）。

---

## 0. 一句话定位

FontDeck 是 **Windows 上 Illustrator 的字体管理 CEP 插件**：浏览/搜索/用户级安装本机字体，
以及把**已转曲的文字认回成可编辑文字**（识别字形 + 匹配原字体）。

技术栈：CEP 面板壳（ExtendScript）+ 本地 Node 服务（tsx）+ Python 常驻 OCR 进程（RapidOCR）。
之所以拆三层，是因为 CEP 是 Chromium 沙盒：写不了注册表、装不了系统字体、跑不动 OCR。

---

## 1. 🔴 必读铁律（违反会出事）

### 1.1 改代码 ≠ 发版

**默认只在本机改代码。** 用户说「上传更新」之前，一律：

- ❌ 不升版本号
- ❌ 不打包
- ❌ 不 push
- ❌ 不 commit
- ❌ 不发 Release

只有听到「上传更新」才执行整套发版流程（见 §6）。每次小改都发版会让同事机器不停弹更新。

### 1.2 更新日志只写用户能感知的事

更新弹窗的正文直接来自 Release 正文，用户真的会读。

- ✅ 写：功能优化、升级、行为改动、Bug 修复（**哪怕是隐蔽的 bug**，用户被烦过，
  看到「已修复」才觉得这版值得装）
- ❌ 不写：欢迎卡、诊断日志字段、内部重构、缓存头、类型告警、样式微调
- 没有可写的内容时，一句话打发：「更新修复了一些已知问题，优化调整了细节。」
- **发版前必须先把 release-notes 草稿给用户确认**，确认后才打包上传。这是流程的一部分。

### 1.3 发版相关固定事实

- 完整包约 150MB（含 node + 便携 Python），增量包约 17MB（只含 app + panel）
- 只给「没装过的机器」发完整包；增量包只能升级已装机器
- 已装机器升级不冲突：装到 `app\<新版本>\`，旧目录保留，`current` 指针切换，
  `current.previous` 用于回滚；runtime 已存在会跳过
- 升级会重置「常用字体」统计并重扫字体索引（data 存在 `app\<版本>\data`，跟版本走）

---

## 2. 开发环境

### 2.1 依赖

- **Node 22**（开发机：`C:\Users\6\.workbuddy\binaries\node\versions\22.22.2-6`）
- **Python 3.13**（开发机：`C:\Users\6\.workbuddy\binaries\python\versions\3.13.12`），
  需装 `rapidocr-onnxruntime`、`opencv-python`、`fonttools`、`pillow`、`numpy`
  （开发机隔离环境：`C:\Users\6\.workbuddy\binaries\python\envs\default\Scripts\python.exe`）
- **Illustrator**（CEP 扩展容器）
- 用户级方案即可：Windows 账户是普通用户，**没有管理员权限**，`C:\Windows\Fonts` 不可写

### 2.2 跑起来

```bash
npm ci                                    # 恢复依赖（交接包里不含 node_modules）
npx tsx apps/service/src/main.ts          # 起服务，监听 127.0.0.1:47615
```

面板壳安装（一次性）：把 `apps/cep` 整个目录复制到
`%APPDATA%\Adobe\CEP\extensions\com.fontdeck.panel`，并打开 CEP 的 `PlayerDebugMode`
（未签名扩展必需）。装完后完全退出并重开 Illustrator，在「窗口 → 扩展 → FontDeck」打开。

> `launcher.pyw` 和 `apps/cep/js/boot.js` 里有写死的绝对路径，换机器要改。

### 2.3 三种改动的生效方式（踩过大坑）

| 改了什么 | 怎么生效 |
|---|---|
| `apps/web/*`（UI） | 服务实时读静态文件，刷新面板即可；但要 bump `index.html` 里的资源版本号破缓存 |
| `packages/ocr/worker.py`（Python） | **重启 Node 服务**（Python 常驻子进程随服务重启） |
| `apps/cep/host/host.jsx`（ExtendScript） | **必须在改动之后完全退出 AI 再重开**——host.jsx 只在 AI 启动时加载一次 |

⚠️ 历史教训：用户曾在改动前重启过 AI，随后测试仍跑旧脚本，白测了好几轮。
**改完 host.jsx 一定要明确提醒"这次改动之后请再重启一次 AI"，并用 trace 里的特征字段
（如 `size` 值、`appjs=N` 标记）核对加载的是新版。**

---

## 3. 架构速览

```
apps/
  cep/          CEP 面板壳（manifest / boot.js / bridge.js / host.jsx）
  service/      本地 HTTP 服务（src/main.ts），127.0.0.1:47615
  web/          面板 UI，由服务托管（index.html / app.js / update.js / style.css）
packages/
  font-core/    字体扫描、解析、预览、相似度
  ocr/          RapidOCR 常驻进程 + 字体比对（worker.py / client.ts）
  recover/      转曲识别编排：聚类成字 → 逐字/整行 OCR → 恢复管线
  win-font/     用户级字体安装/卸载（koffi 调 Win32）
scripts/
  build-release.py   打包脚本（完整包 + 增量包）
  release/           安装器 install.cmd / set-debug.py
docs/
  progress.md        完整开发史（按 Bug 逐条记录根因和修法，非常有参考价值）
  update.md          自动更新机制设计
  engineering-review-2026-11-17.md
  unverified.md
```

关键链路：

1. **面板壳只是壳**：`%APPDATA%\...\com.fontdeck.panel` 里的 index/boot/bridge 负责探活、
   拉起服务、把 iframe 的请求转给顶层页。真正的界面由服务托管，`frame.src = BASE + "/?t=" + Date.now()`。
2. **服务由 pythonw 静默拉起**：`launcher.pyw` 用 GUI 子系统进程起 Node，全链路不产生控制台窗口；
   服务脱离父进程的 Job 对象，Illustrator 关掉也不会带走它。
3. **OCR 走 Python 常驻进程**：中文准确率比 tesseract.js 高一个代差（实测「永和九年岁在癸丑」
   → tesseract 认成「水和九年岁在奖丑」，RapidOCR 逐字 97.7%）。模型只加载一次，每字约 6ms。
4. **转曲识别不导出图片**：让 Illustrator 导出 PNG 会卡住 UI 线程、evalScript 回调不返回。
   改成回传路径几何，服务端自己渲染。

### 3.1 静态资源缓存（重要）

服务对静态资源返回 `Cache-Control: no-store` + Pragma/Expires；boot.js 里 iframe 首次加载也带时间戳。
**这是根治 CEP 的 Chromium 99 缓存旧脚本的坑**——之前多次出现"改了没生效"，
原因是 iframe 缓存了 index.html/app.js。不要退回 `no-cache`。

### 3.2 滚动吸顶（重要）

`style.css` 的 `html, body` **刻意不设 `overflow-x`**。原因：

- 抽屉是 `position: fixed`，用 transform 移出视口**不会**撑宽文档（实测 `scrollWidth == clientWidth`）
- 以前写过 `overflow-x: hidden; overflow-x: clip;`，其中 `hidden` 会把 overflow-y 计算值变成 auto，
  让 body 成为滚动容器 → `position: sticky` 失去参考系 → 顶栏/页签/筛选条跟着卡片一起滚
- 老版 Illustrator 的 CEP 内核不认识 `clip`、只吃到 `hidden`，所以只有老机器中招
- 结论：两行都删掉，sticky 在所有内核正常

---

## 4. 转曲识别的几个核心修复（别重复踩）

这些都是 2026-11-20 修的，细节在 `docs/progress.md` 和当天工作日志里。摘要：

| 问题 | 根因 | 修法 |
|---|---|---|
| 竖排文字认错字（滚→濠） | 整列图旋转 90° 送 OCR，端正字变躺倒，认成形近字；逐字框没转反而全对 | 竖排时用逐字结果覆盖整列文本（`correctVerticalLineText`） |
| 竖排字体推荐不准 | ①字体比对的切片被多余旋转 90°；②前端 `if(!payload.lines)` 导致逐字切片不下发 | ①切片不再旋转；②逐字切片始终下发 |
| 横排恢复位置偏上 | 拿 AI 的 `visibleBounds[3]`（含 0.5em 行框留白）当墨迹底，跟字体度量的 descent 混用 | 改用**基线锚点**定位：`墨迹底 = 基线 + inkBottom×字号`（`fdAnchorY`） |
| 竖排字号偏小/字挤 | 用整列高反推字号，把字间距摊进每字；且 tracking 用 item 数判断，整列 n=1 恒为 0 | 新增 `inkHeight` 度量，竖排按单字墨迹高闭环；tracking 按字符数算 |
| 竖排位置偏右 | 竖排文本框 visibleBounds 左右围绕锚点对称，框左边缘对齐列左边导致右移半字宽 | 改用**列中心**对齐（`colCx = first.x + first.w/2`）— 用户最后说还有点偏但接受，未继续调 |

诊断入口：面板反馈会落到 `data/feedback/*.json` 和 `data/feedback/*.txt`，
包含几何、识别、字体、恢复各阶段的完整中间数据，排障时先看这个。
apply 定位明细在 `%LOCALAPPDATA%\FontDeck\recover\apply-trace.log`（追加写、带时间戳）。
match 请求参数在 `%LOCALAPPDATA%\FontDeck\recover\match-request.log`（含 `appjs=N` 标记）。

---

## 5. 当前状态与已知问题

- 线上版本 **v1.1.8**，2026-12-05 发布（`gh release view v1.1.8 -R woooo00/FontDeck`）；
  资产含 `FontDeck-Setup.exe` 一键安装器（源码 `tools/installer/`，`build.cmd` 重编译）
- **竖排文字恢复整体仍偏右约 1pt**：已用列中心对齐改善，但没彻底修。用户明确说「算了就这样吧」，
  所以**不要主动再动**，除非用户重新提出
- 未知：其他 AI 版本（老 CEP 内核）的实际兼容性只在推理+无头浏览器层面验证过，
  没有在老机器上真机跑过（修复逻辑是对的，但值得实机确认）
- 技术债：`launcher.pyw` / `boot.js` 有硬编码绝对路径；`docs/hkcu-fonts.json` 等本机快照已按
  .gitignore 排除，不需要带

---

## 6. 发版 SOP（仅当用户说「上传更新」才执行）

### 6.1 发版前

1. **先写 release-notes 草稿给用户确认**（只写用户可感知的事，见 §1.2）
2. 确认后升版本号：`package.json` 的 `version` + `apps/cep/CSXS/manifest.xml` 三处
   （`ExtensionBundleVersion` / `<Extension Id=... Version>` / `<ExtensionData><Version>` 带第四位如 `1.1.6.0`）

### 6.2 打包

```bash
cp -r build/stage/FontDeck-<旧版本> build/stage/FontDeck-<新版本>   # 复用 runtime
python scripts/build-release.py --reuse-runtime --skip-npm
```

产物：`build/dist/FontDeck-<ver>.zip`（150MB）+ `FontDeck-<ver>-update.zip`（17MB）。
打包后自检：stage 里 `VERSION`、manifest 版本号、关键改动标记是否都打进去了。

### 6.3 创建 Release + 上传

**本机没有 `gh` CLI，也没有 `GITHUB_TOKEN` 环境变量**。用 git 里存的凭据调 GitHub REST API：

```python
# 取 token（不要打印）
out = subprocess.run(["git","credential","fill"],
    input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
tok = dict(l.split("=",1) for l in out.strip().splitlines() if "=" in l)["password"]
# POST /repos/woooo00/FontDeck/releases  {tag_name, name, body, draft:false, prerelease:false}
# POST <upload_url>?name=<filename>  上传两个 zip（Content-Type: application/zip）
```

### 6.4 推送代码

```bash
git add -A && git commit -m "v<ver>: ..."
git push origin main
```

⚠️ 在 WorkBuddy 的沙箱环境里，`git push`/`fetch` 直连 github.com 会被拦，
必须用 `dangerouslyDisableSandbox: true` 且 `unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy`
走直连。**不要改用 API 造提交**——那会让本地和远程产生 sha 分叉，事后还要 fetch/reset 收拾。

### 6.5 同步本机面板

把源码里的 `manifest.xml` / `boot.js` / `host.jsx` 复制到
`%APPDATA%\Adobe\CEP\extensions\com.fontdeck.panel` 对应位置。

---

## 7. 文档索引

| 文件 | 内容 |
|---|---|
| `README.md` | 目录结构、架构要点、开发环境搭建 |
| `docs/progress.md` | **完整开发史**（117KB），逐个 Bug 的根因分析，排障时优先查 |
| `docs/update.md` | 自动更新机制（检测→提醒→下载→安装→重开）的设计与踩坑 |
| `docs/engineering-review-2026-11-17.md` | 工程评审记录 |
| `docs/unverified.md` | 尚未验证的假设/待办 |
| `docs/release-notes-v1.1.6.md` | 上一次发版的正文（发版时原在 build/，交接包里挪到 docs/） |

---

## 8. 给接手者的建议

1. 先跑通 `npm ci` + `npx tsx apps/service/src/main.ts`，打开面板看一眼界面
2. 改任何东西前，先确认 §1.1 的铁律：**用户没说「上传更新」就别发版**
3. 遇到识别/恢复类问题，先看 `docs/progress.md` 有没有同款根因，再看 `data/feedback/` 的诊断数据
4. 改 UI 记得 bump 资源版本号；改 host.jsx 记得让用户**改完之后重启 AI**；改 Python 记得重启服务
5. 发版流程严格按 §6，尤其是 release notes 草稿要先给用户确认
