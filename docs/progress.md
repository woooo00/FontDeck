# FontDeck 进度

## 开机后停在「服务没能自动启动」：node 目录被工具链换掉（2026-12-05）

今天开机，面板一直停在错误页：Node 运行时可用、启动器就绪、**已静默调用但服务没响应**。

### 根因

工具链当天 09:07 把 node 从 `versions\22.22.2-6` 升到 `versions\22.23.4-6`，旧目录整个被删。
`launcher.pyw` 里的 `DEV_NODE` 写死了 `22.22.2-6\...\node.exe`，于是：

```
find_node() → 三个候选全部不存在 → 返回 "node"
main()      → shutil.which("node") 在 CEP 的 PATH 里也是 None
            → note("missing node runtime: node") → return 1
```

启动器 0.1 秒就退出，面板只能反复轮询到超时。

**为什么一开始查不出来**：面板用 `stdio: "ignore"` 拉起启动器，pythonw 又没有 stderr，
这句 `missing node runtime` 扔进黑洞 —— `service.log` 零增长，面板只报「没响应」。
最后靠 CDP 在顶层页面手动 spawn 一次、把 stdout/stderr 接成 pipe 才拿到原文
（`data/spawn-stderr.log`）。`data/boot-diag.json` 里的 `spawned: true / reachable: false`
只能说明「调用过」，不能说明「为什么没起来」。

### 修复

- `launcher.pyw`：`DEV_NODE` 常量改成 `dev_node()`，扫 `~/.workbuddy/binaries/node/versions/*`
  按 mtime 取最新那个；版本号不再出现在代码里。
- `launcher.pyw`：新增 `note()`，失败原因同时写 `service.log`（带 `[launcher]` 前缀）。
  实测 `[launcher] missing node runtime: ...` 能落盘。
- `scripts/build-release.py`：`NODE_DIR` / `PY_BASE` 是同一类硬编码，一并改成 `_latest_dir()`
  扫最新。不改的话下次打包会直接挂（打包脚本正是靠这两个路径取 node / python 运行时）。

### 连带发现：三个 Arial 字重成了孤儿

`service.log` 里留着 12-04 17:44 的三条失败：

```
[uninstall] ...arialbd-a3f5a9f57339.ttf 失败：这个字体正被别的程序占用...
（同样 ariali-4ea08a3797eb.ttf、arial-eec8b634e59c.ttf）
```

旧逻辑是「先摘登记 → 再删文件」，文件被 Illustrator 占用时删除失败，
登记却已经没了 —— 文件还在字体目录里，系统不认识它，重启后这三个字重直接从 AI 里消失。
实测 HKCU 登记 310 → 307，正好三条。

修了两件事：

1. **顺序反过来**：先 `removeFontResource` → `rename` 到备份 → 成功后才摘登记。
   rename 失败（EBUSY/EPERM/EACCES）时把会话挂载补回去，返回「什么都没改」。
   `scripts/probe-uninstall-adopt.ts` 7 项断言仍全过。
2. `scripts/fix-orphan-font-registry.ts`（新）补回登记：`Arial Bold` / `Arial Italic` 两条成功，
   HKCU 回到 309。第三条 `arial-eec8b634e59c.ttf` 是 Arial Regular 的副本，
   注册名 `Arial (TrueType)` 与 HKLM 的系统 Arial 冲突，写进去会被系统清掉 ——
   这个文件本来就不生效，不需要补。

### 验证

- CEP 里 spawn 启动器：`EXIT code=0`，端口 47615 起来，`face=780`
- 面板刷新后正常显示 v1.1.7 字体列表（截图 `data/after-bootfix.png`）
- `python -m py_compile launcher.pyw` 通过；`tsc --noEmit` 0 错

### 后续

这两处改动已随 1.1.8 打包发布（见下一节）。

---

## 发版 1.1.8 + 一键安装器（2026-12-05）

用户要求「修复这些问题，然后做一个安装器 .exe，一键装、自动下最新版」。

### 发版

- `package.json` 1.1.7 → **1.1.8**，`apps/cep/CSXS/manifest.xml` 三处同步。
- `scripts/build-release.py` 跑通（顺带证明动态 node/python 路径有效）：完整包 150 MB、增量包 17 MB。
- Release：https://github.com/woooo00/FontDeck/releases/tag/v1.1.8
- 资产三个：`FontDeck-1.1.8.zip`、`FontDeck-1.1.8-update.zip`、**`FontDeck-Setup.exe`**（23 KB）。

### 安装器

`tools/installer/FontDeckSetup.cs`，用系统自带 `csc.exe`（.NET Framework 4.8）编译成单文件
winexe，机器上不需要 Node / Python / 任何 SDK —— 装完之后才由包里的 runtime 干活。
`tools/installer/build.cmd` 一键重编译。

做的事：GitHub API 取 latest → 下载 → sha256 校验 → 解压 → 铺 runtime / app / panel →
写 `current` 指针 → 写 CEP `PlayerDebugMode`（CSXS 9-13）→ 停掉占用 47615 的旧服务。
命令行支持 `--zip <路径>`（离线）和 `--version x.y.z`。

**两个自己踩出来的坑：**

1. `--zip` 离线安装时报「值不能为 null」，`%LOCALAPPDATA%\FontDeck\app` 都没建出来。
   原因是版本号只从 Release 信息里取，离线时是空串，一路传进 `Path.Combine` 变 null。
   改成**一律以包内 `VERSION` 为准**。
2. 覆盖安装时旧服务正跑在 `app\<版本>\` 里，文件被锁。原来是「原地递归删旧目录 → 铺新版」，
   删到锁文件就抛异常 —— 旧版本被删掉一半，`current` 还指着这个空壳，面板直接废。
   改成：**先停服务并等端口释放 → 旧目录改名为 `.old-HHmmss` → 铺新版 → 成功后才删 `.old`**；
   铺失败就把旧目录挪回来。删不动时给一句人话（让用户完全退出 Illustrator）。

**下载提速**：直连 GitHub Releases 实测只有 78 KB/s，150 MB 要下四十分钟。改成先探测几个源、
从快的那里用 4 线程分段下（Range）：`gh-proxy.com` / `ghfast.top` / 直连兜底，
探测 1.5 秒低于 120 KB/s 就换下一个。实测 ghfast.top 4 线程约 **2.5 MB/s，150 MB 约 1 分钟**。
镜像内容不可信，所以下载完必须过 sha256 校验。

安装器日志同时写 `%TEMP%\FontDeckSetup\setup.log`，失败时界面直接告诉用户这个路径。

### 验证

- `--zip` 离线装：失败 → 修 → 成功，`app\1.1.8` 893 文件、`panel` 7 文件、`current` 指针正确。
- 无参数真链路：取到 v1.1.8 → 镜像分段下载 150 MB（约 1 分钟）→ 校验通过 → 解压 → 装完。
- 覆盖安装（旧服务在跑）：先停 pid 29832，`app` 目录改名后重铺，893 文件，全程 1 秒。
- 装完起服务：47615 pid 32492，`face=780 / 316 家族`；面板 CDP 截图正常显示 v1.1.8 列表
  （`data/panel-after-setup.png`）。

### 未验证

- 干净机器（没有 runtime、没有 Node）的首次安装：本机 runtime 已存在，走的是「跳过」分支。
  首次铺设 400 MB runtime 的路径只靠代码走查，没实机跑过。
- 镜像在别人网络上是否都通、速度如何：只在本机测过。

---

## 发版 1.1.7（2026-12-04 17:33）

用户确认更新日志后发版，把 11-20 之后积压的四轮改动一次性发出去（第三轮卡片改版、第四轮任意字体卸载、
第五轮系统字体提权卸载、第五轮补卸载粒度，外加实机验收两轮修复）。

- `package.json` 1.1.6 → **1.1.7**；`apps/cep/CSXS/manifest.xml` 三处同步（`ExtensionBundleVersion` /
  `Extension` 的 `Version` / `ExtensionData` 的 `Version` 走 `1.1.7.0` 四段）。
- 发版前 `tsc --noEmit` 0 错，`npm run verify` 四套全 PASS。
- `python scripts/build-release.py`：完整包 150 MB、增量包 17 MB，解压后 390 MB。
  包内 `VERSION`、`app/package.json`、`panel/CSXS/manifest.xml` 三处版本一致为 1.1.7，
  `app/apps/service/src/elevate.ts` 已带进包（提权脚本是运行时读源码跑的，漏了会 500）。
- `gh release create v1.1.7` 已发布，两个资产都带 `digest`（sha256），
  面板更新校验会用上：update 包 `d963f79a…`、完整包 `203c96d7…`。
- 线上：https://github.com/woooo00/FontDeck/releases/tag/v1.1.7
- 本机服务重启后 `/api/update/info` 返回 `current: "1.1.7"`；`autoUpdate: false`（源码目录跑，不是安装版）。

**这版仍然存在的未验证项**：系统字体卸载的真实 UAC 提权链路没有跑通过一次成功案例 ——
本机唯一一次尝试（16:57）是用户取消或授权框未通过，`STSONG.TTF` 未删。脚本逻辑与结果回传
只在临时目录用普通权限验过（`scripts/probe-system-uninstall.ts`，7 项 PASS）。

---

## 第五轮补：卸载的粒度说清楚（2026-12-04 17:25，FD-20261204-172500）

用户问：「我卸载一个字体下面的其中一个字重，会把整个字体卸载吗」。

答案是**不会删整个家族，但会删掉整个文件** —— 而一个 `.ttc` / `.otc` 文件里能装十几个字重。
实测这台机器：

```
781 个 face / 745 个文件
含多个字重的文件：18 个（全是 ttc/otc）
最多的：h-avenir-2.ttc → 12 个字重（Book / Black / Heavy / Light / Medium / Oblique …）
330 个家族里，124 个家族跨多个文件（平均 2.32 个文件）
```

所以点 Avenir 的「Heavy」卸载，删的是 `h-avenir-2.ttc` 整个文件 —— 里面 12 个字重一起没。
家族里另外 6 个在别的文件里的字重不受影响。

原来的界面只有一个「卸载这个字体」，用户没法判断自己删的是什么粒度。改：

- `apps/service/src/main.ts` 详情接口新增 `fileFaces` / `fileFaceCount`（同一 filePath 下的所有 face）。
- 详情页按钮文案：单 face 文件仍是「卸载这个字体」，多 face 文件改成「卸载整个文件」；
  第一次点击时进一步变成「确认卸载 12 个字重」。
- 详情页多一段提示，列出同文件里的其他字重：「这个文件是字体集合，里面还装着 11 个字重：
  Book、Book Oblique、… 想只去掉其中一个字重是做不到的」。
- 卸载成功的 toast 也带上「（连同另外 11 个字重）」。

验证：`/api/fonts/<Avenir-Heavy>` 返回 `fileFaceCount=12`，`fileFaces` 列出 12 个字重；
面板实测按钮文案与提示正确。`tsc` 0 错，`verify` 四套全过。截图 `data/ui-pack-uninstall.png`。

---

## 第五轮：系统字体也能卸（按需提权）（2026-12-04 17:05，FD-20261204-170500）

版本号仍 **1.1.6**，资源串 `style.css?v=74` / `app.js?v=72` / `update.js?v=6`。

### 先把权限摸清楚（这决定了方案）

用户要求「直接卸载系统字体」。实测这台机器：

```
系统字体文件   427 个
所有者         197 个 NT AUTHORITY\SYSTEM / 165 个 TrustedInstaller / 65 个 Administrators
Administrators 在 ACL 里的权限：ReadAndExecute (0x1200a9)，带 DELETE 位的：0 个
```

结论很硬：**「管理员直接删」这条路不存在**。必须
`拿所有权 → 授 FullControl → 再删`，也就是微软自己在「设置 → 字体」里干的那一套。
而拿所有权本身就要管理员令牌 + SeTakeOwnership 特权。

### 架构选择：不做常驻提权

考虑过「整个服务用管理员启动」，否掉了：

- 那等于开机常驻一个提权进程，还监听 127.0.0.1 的 HTTP 端口；
- 本机任何进程都能调它的接口，就是一个提权后门。

改成**按需提权**：用户点卸载时，起一个一次性 PowerShell（`Start-Process -Verb RunAs`），
干完就退。代价是每次要过一次 UAC，这是 Windows 的硬规则，绕不过去。

### 实现

`apps/service/src/elevate.ts`（新）
- 内嵌提权脚本 `ELEVATED_SCRIPT`，运行时写到 `%TEMP%\fd-elev-*`，执行完连目录一起删掉
  （脚本里带着完整字体路径，不该留在临时目录）。
- 参数全走**环境变量**：`FD_FONT_PATHS`（换行分隔）、`FD_BACKUP_DIR`、`FD_RESULT_FILE`。
  不走命令行 —— 字体路径里有中文、空格、括号，拼引号迟早出事。
- 结果通过 `result.json` 回传；UAC 被拒时识别 `canceled/cancelled/被用户取消`，
  翻译成「你在 UAC 授权框里点了否」，而不是一句 Failed。
- `FD_WIN_FONTS` / `FD_NO_ACL_FIX` 两个开关只服务自动化测试。

提权脚本三步：
1. **先备份**到 `%LOCALAPPDATA%\FontDeck\backup\<时间戳>_sys_<文件名>`
2. 摘注册表（HKLM + HKCU 都扫；系统字体的值常常是裸文件名，要拼回 `%WINDIR%\Fonts` 再比）
3. `RemoveFontResource` → `takeown /f ... /a` → `icacls ... /grant *S-1-5-32-544:(F)` → `Remove-Item`
   最后广播 `WM_FONTCHANGE`。

`packages/win-font/src/installer.ts`
- 新增 `fontBackupDir()`、`recordSystemUninstall()`（只留痕，卸载动作在提权进程里做）。

`apps/service/src/main.ts`
- 新增 `isSystemFontPath()`、`uninstallSystemFonts()`。
- `/api/uninstall` 的 family 分支现在两头都处理：用户级走普通权限，系统级走一次提权批量删
  （整族七八个文件只弹一次 UAC）；`skipped` 从此恒为 0。

前端
- 卡片有 `userFiles` 或 `systemFiles` 都出 ×；确认层分行说明「用户级 N 个（直接删）」和
  「系统级 N 个（要 UAC 授权）」，并加一句界面字体的风险提示。
- 详情页系统字体给「卸载（需管理员权限）」，点击后按钮显示「等 UAC 授权…」。
- 确认态卡片高度 156 → 186px（多了风险提示那一段），底色收到 0.985 免得透出下一张卡。

### 三个坑

1. **UTF-8 BOM**：PS 5.1 读无 BOM 的 `.ps1` 按 ANSI 解码，脚本里的中文把引号一起崩掉，
   报「表达式缺少右 )」。写文件时加 `\uFEFF`。
2. **不要用 JSON 传路径**：`@($env:X | ConvertFrom-Json)` 里那个数组不会被 `@()` 展开，
   `foreach` 拿到的是一整个 `Object[]`，`GetFullPath` 直接报「不支持给定路径的格式」。
   改换行分隔。
3. **takeown/icacls 的 stderr**：`2>&1 | Out-Null` 会把外部 exe 的错误行变成 ErrorRecord，
   配 `EAP=Stop` 直接抛异常、整个文件判失败。这几步必须临时 `Continue` + try/finally。

### 验证

- `scripts/probe-system-uninstall.ts`（保留）：用 `FD_WIN_FONTS` 把「系统字体目录」指到临时目录、
  `FD_NO_ACL_FIX` 跳过 ACL 那步，不提权跑完整流程 —— 7 项断言全 PASS（备份大小一致、原文件消失、
  不存在的路径报错不崩、结果 JSON 格式正确）。
- 面板实测：搜「宋体」，华文宋体卡片的确认层正确列出 `华文宋体.ttf、STSONG.TTF` 并区分用户级/系统级；
  详情页按钮是「卸载（需管理员权限）」，说明文案完整。
- `tsc --noEmit` 0 错；`npm run verify` 四套全 PASS。
- 截图：`data/ui-uninstall-sys.png`。

### 未验证（必须在真机上点一次）

**真实 UAC 提权那一步没有跑过。** 脚本逻辑、参数传递、结果回传都是在临时目录里用普通权限验的；
`Start-Process -Verb RunAs` 能不能从这个后台服务正确弹出授权框、点「是」之后 takeown/icacls 是否
真的把文件删掉，只能由用户在面板里实际点一次才知道。第一次试建议拿一个确实不用的第三方字体。

---

## 第四轮：卸载不再只认台账（2026-12-04 16:45，FD-20261204-164500）

版本号仍是 **1.1.6**，资源串 `style.css?v=72` / `app.js?v=71` / `update.js?v=6`。

### 为什么原来的卸载按钮永远不出现

台账 `installed.json` 里 0 条记录 —— 用户从来没通过 FontDeck 装过字体，那 320 个
用户级字体全是自己在 Windows 设置里拖进去的。而 `uninstallFont()` 只认台账：

```
if (!record) return { ok:false, error:"台账里没有这条记录（只允许卸载本工具装过的字体）" }
```

所以详情页那句 `if (f.installedRecordId)` 恒为假，按钮一次都没渲染过。

### 能力边界（这轮定下来的）

- **用户级**（`%LOCALAPPDATA%\Microsoft\Windows\Fonts`）：完全可控。删文件不需要
  管理员权限，注册表在 HKCU，`removeFontResource` 只影响当前会话。
- **系统级**（`C:\Windows\Fonts`）：做不到，也不该做。要管理员权限改 HKLM + 系统目录，
  FontDeck 是以普通用户权限跑的常驻进程。

所以系统字体**不给按钮**，详情页给一行说明引导到「设置 → 个性化 → 字体」。

### 改了什么

`packages/win-font/src/win32.ts`
- 新增 `RegEnumValueW` 绑定、`listFontRegistryValues()`、`deleteFontRegistryValuesByPath()`。
- 按路径删登记，只认**值里带完整路径且等于目标**的条目。Windows 给系统字体存的是裸
  文件名（`msyh.ttc`），这批一律不碰 —— 宁可留一条删不掉的登记（界面显示「文件丢失」），
  也绝不误伤系统字体。

`packages/win-font/src/installer.ts`
- `uninstallFont()` 拆出 `doUninstall(ledger, record)`。
- 新增 `uninstallFontByPath(filePath)`：台账里没有就**现场收养**一条记录（只构造对象、
  先不落盘），走同一套卸载流程。失败就当没发生，成功时随状态变更一起写台账，之后照样能还原。
- 删登记改成「按路径优先，一条都没删到才退回按注册名删」。
- rename 撞上 `EBUSY/EPERM/EACCES` 时说人话：「正被别的程序占用（多半是 Illustrator 或
  Office）……登记已经从系统里摘掉了，重启后会重新出现」。

`apps/service/src/main.ts`
- `/api/uninstall` 支持 `{ family }`（整族）、`{ path }`、`{ id }` 三种入参。
- 整族卸载只动 `scope === "user"` 的 face，返回 `done` / `failed` / `skipped`。
- `slimFamily()` 新增 `userFiles`（用户级文件名去重）和 `userFaceCount`。

前端
- 卡片右上角 `×`，**悬停才浮出来**；点击弹出覆盖整卡的确认层，写明「会删除这 N 个文件：
  文件名、文件名」，红色「卸载」+ 灰色「取消」。
- 卡片是否显示 `×` 看的是 `userFiles.length`，不是 `g.scope` —— Arial 这类家族 scope 是
  system，但底下挂着 7 个用户自己装的副本，清重复副本时同样需要入口。
- 详情页 `f.scope === "user"` 也给卸载按钮（不再依赖 `installedRecordId`）；系统级显示说明条。
- 确认态卡片强制撑到 156px（`.card.is-ask`），不然鼠标一离开就缩回 74px，文件名被裁掉。

### 一次真实事故（已完整还原）

测「系统字体必须被拒」时拿了「华文宋体」当靶子，结果它返回
`{ok:true, done:["华文宋体.ttf"], skipped:1}` —— 这个家族里混着**系统级正本 STSONG.TTF**
和**用户级副本 华文宋体.ttf**（11,690,820 字节），我按整族卸载把用户那份移走了。

处理：先调 `/api/restore` 被拒（系统里已有同名的 `STSong (TrueType)` 登记），改用一次性
脚本把备份文件复制回原位 + 补写 HKCU 登记 + `AddFontResource`，核对字节数一致、备份清空、
台账清零。字体目录仍是 320 个文件，无损失。

这件事直接改掉了设计：确认层必须列出**具体文件名**，不能只说「卸载这个字体」。

### 验证

- `scripts/probe-uninstall-adopt.ts`（保留）：造一个「不是本工具装的」用户级字体 →
  按路径卸载 → 7 项断言全 PASS（原文件移走、备份存在、台账写了 uninstalled + backupPath、
  注册表登记清掉、系统字体被拒）。
- 面板实测：48 张卡里 19 张有 `×`；点开确认层文案正确；取消能收回；
  Arial MT Pro 详情页有「卸载这个字体」，来源显示「用户级」。
- `npx tsc --noEmit` 0 错；`npm run verify` 四套全 PASS。
- 截图：`data/ui-uninstall-v2.png`（确认层）、`data/ui-uninstall-detail.png`（详情页按钮）。

### 没做的

- 系统级字体卸载（需要提权，当前架构不做）。
- 已卸载列表的「还原」在界面上仍然没有入口，`/api/installed` 返回的 `uninstalled` 没人消费。

---

## 第三轮：样张主导的卡片 + 跟随 AI 选区（2026-12-04 16:10，FD-20261204-161000）

版本号仍是 **1.1.6**（按约定只有"上传更新"才升版本），前端资源串走到 `style.css?v=70` / `app.js?v=68`。

### 卡片布局反转

用户给了一张用绿框标出"大号字体名 + 小号样张"的旧卡片，要求反过来：样张当主视觉，字体名用通用黑体缩小放下方。

`buildCard()` 的结构从「名字(SVG) → 样张」改成：

```
.card-sample   样张，34px / maxWidth 360
.card-foot     字体名（黑体 12.5px/600，纯文本）+ 元信息 + 角标
.card-more     悬停展开：44px 大样张 + 详情
```

`.slot` 58→74px，`OPEN_H` 126→156px，删掉 `.card-main` / `.card-sub` / `.name-fallback` / 旧的 15px 样张规则。

### 样张跟着选区走

- `host.jsx` 新增 `fdSelectionText()`：`app.selection` 里找 `TextFrame`（取 `textRange.contents`）或 `TextRange`（取 `contents`），压掉换行和连续空格，截 40 字符。
- `app.js`：`liveSample` 存 localStorage（`fd.sample`），`clipSample()` 按中文 10 字 / 西文 20 字符截断，`sampleFor()` → `makeSample()` 生成 URL，筛选区下方出现 `#sampleBar` 提示条（`样张 xxx ×`），× 回默认样张。
- `pollSelection()` 每秒一次 `evalJsx("fdSelectionText()", 3000)`，`samplePollBusy` 防堆积；非 CEP 环境不跑，「恢复转曲」页不跑。
- **只在取到非空文字时才换样张** —— 在 AI 里取消选区（点空白）时面板保持上次的文字，不跳回「永和九年」。想回默认走 ×。

### 只渲染看得见的

不用 `img loading="lazy"`（CEP 12.1 里不可靠），自己用 `getBoundingClientRect` 算：`scheduleFlush()` 排队，`flushSamples()` 在滚动/重绘时把进入视口的 `[data-src]` 换成真 `src`。

实测：96 张卡首屏只渲 21 张，滚到 50% 后累计 57 张，其中视口内 26 张全部有图。

### 几个踩过的坑

- `repaintSamples()` 一开始只查 `#grid`，常用区（`#favGrid`）不跟随 → 改成查所有 `.sample-img`。
- 字体名被压成「阿里妈妈方圆体 …」→ `flex: 0 0 auto` + `max-width: 62%`，让元信息去省略。
- 样张截断后补「…」，在空心字体（华文彩云）里变成三个空圈，很扎眼 → 截断不再补省略号。
- 中文样张在卡片里最大只能显示到 `卡片宽 / 字数 ≈ 24px`（autoFit 上限），要更大只能减字数。目前中文取 10 字、画布 360，实测显示 24px。

### 已知现象（属设计内）

`HarmonyOS Sans` 的 `hasCJK=false`，选中中文时预览接口返回 404（`filterSupportedChars` 把中文字形全滤掉），于是按兜底显示它自己的英文样张 `Aa Bb Cc 0123`。截图里那张卡就是这个情况。

### 待验证

`fdSelectionText()` 需要**完全退出 Illustrator 再重开**才会被加载。当前 AI 进程启动于 12:24:55，`host.jsx` 改于 15:37:17，用 `__adobe_cep__.evalScript("(typeof fdSelectionText)")` 探到 `undefined`（而 `fdPing` 是 `function`），确认跑的还是旧 JSX。轮询链路（选区 → 样张）尚未在真机端到端跑通。

---

## 实机验收第二轮：拖拽安装的真凶是 File 内容读不到（2026-12-04 15:15，FD-20261204-151500）

### 现象

用户拖入 `Arial-Bld.ttf`，卡片显示「预览失败：Failed to fetch」。上一轮已经把
失败原因救回来了（从「—」变成这句话），但这句仍然是浏览器层面的黑话。

### 定位

`data/client.log` 记到了请求原貌：

```
{"tag":"inspect-catch","payload":{"name":"Arial-Bld.ttf","mode":"file",
 "path":"","size":0,"hasFile":true,"error":"预览失败：Failed to fetch"}}
```

`size: 0`，同时 `data/api.log` 里**一条 `/api/inspect-raw` 都没有**，而同一时刻的
`POST /api/debug/log` 是 200。结论很清楚：请求根本没离开浏览器，跟服务、跟网络、
跟 CSRF 都无关 —— Chromium 在发送前就把一个 0 字节的 body 拒了，只抛 `Failed to fetch`。

为什么是 0 字节：`C:\Windows\Fonts` 是受 ACL 保护的目录，从那里拖出来的 `File`
对象拿不到内容。用户拖的正是系统字体。

### 关键发现：CEP 里 File 带真实路径

在面板里查 `File.prototype`：

```
["name","lastModified","path","lastModifiedDate","webkitRelativePath","constructor"]
UA: Chrome/99.0.4844.84 AdobeCEP/12.1.0
```

`path` 在原型上（get/set 都有），`DataTransferItem.webkitEntries` 为 false。
也就是说 CEP 12.1 虽然内核是 Chromium 99（Chrome 87 之后正经浏览器里已经删了
`File.path`），但 Adobe 还留着这个非标属性。

### 修复（`apps/web/app.js`）

1. **拖拽优先拿 `file.path` 走本地路径**（`/api/inspect` → `/api/install`）。
   既不复制几十 MB 的字体，也彻底绕开「浏览器读不到文件内容」。拿不到 path
   才退回二进制上传。
2. 0 字节且没路径时**不发请求**，直接给一句人话：「这个文件读进来是空的
   （0 字节），浏览器没拿到内容。点右上角「+」从文件对话框选一次，或者先把
   文件复制到桌面再拖。」`+` 走的是 `cep.fs.showOpenDialog`，拿到的是真路径，
   已经实测 200。
3. 新增 `insFail()`：已经是给用户看的话就不再套「预览失败：」前缀。

### 实测（面板里派发真实 drop 事件）

| 场景 | 结果 |
|---|---|
| File 0 字节 + `path=C:\Windows\Fonts\arial.ttf` | `POST /api/inspect 200`，卡片「Arial · 1021 KB」+「同名已存在：Arial (TrueType)」 |
| File 0 字节 + 无 path | 「这个文件读进来是空的（0 字节）…」，不再出现 Failed to fetch |

**待用户确认**：真实从资源管理器拖拽时 CEF 是否真的把 `path` 填上。填上就走路径、
一次成功；没填会看到上面那句空文件提示，那就改用 `+` 按钮，两条路都是通的。

## 实机验收第一轮：安装预览的失败原因看不见（2026-12-04 15:05，FD-20261204-150500）

### 现象

用户拖入 `MiSanS-Normal.ttf`，安装卡片显示「共 1 个文件 · 失败 1」，行里
文件名正常、失败原因那行只有一个「—」，右侧「未安装」。等于什么都没说。

### 定位（不是猜的，连进面板看的）

`.debug` 里配了远程调试端口 8866，`/json/list` 能拿到面板 iframe 的
`webSocketDebuggerUrl`。写了个标准库的最小 CDP 客户端（`scripts/cdp-eval.py`，
本机没装 websocket-client / ws，为看一眼报错装依赖不值当），在 iframe 里直接执行：

| 探测 | 结果 |
|---|---|
| `typeof window.cep` / `cep.fs` | `object` / `true` |
| `GET /api/health` | 200 |
| `POST /api/inspect`（JSON，+ 按钮那条） | 200，返回完整 face 信息 |
| `POST /api/inspect-raw`（octet-stream + File，拖拽那条） | 200，返回 `不是有效的字体文件` |
| 页面里的 script | `app.js?v=59`（说明热更新生效） |

**结论：通道全是通的，那条「—」不是网络问题。** 真正的缺陷在前端：

`insMeta(row)` 原来写的是 `if (!info) return esc(fmtSize(row.size))`，而
`insInspectAll` 的 `.catch`（请求本身失败：服务正在重启、连接被拒、响应不是
JSON）只设了 `row.error`、没设 `row.info`。于是这条唯一的信息被扔掉，
UI 退化成一个「—」，用户和排查的人都没有任何线索。

### 修复（`apps/web/app.js`、`apps/service/src/main.ts`、`apps/web/style.css`）

1. `insMeta` 先读 `row.error`，再读 `info`，任何情况下都不再出现空的「—」。
2. 新增 `insFetchJson()`：非 JSON 响应也要说出 HTTP 状态（原来只会抛
   `Unexpected token`，比「—」好一点但依然没用）。
3. 失败分两种，状态列分开写：`failKind=inspect` → 「不可安装」，
   `failKind=install` → 「安装失败」。以前一律「未安装」，会让人以为是安装环节的事。
4. **失败行加「重试」按钮**（`.ins-retry`，事件委托，行是重绘重建的，不能逐行绑）。
   服务刚好在重启、U 盘刚插上，重来一次就好，不必取消再整批重选。
   抽了 `insApplyInspect` / `insApplyInspectError`，首次解析和重试共用一份判断。
5. 后端错误话术：fontkit 对「像字体但结构坏了」的文件抛的是
   `TypeError: Cannot read properties of null (reading 'typeList')` 而不是
   `Unknown font format`，原来落到「读不出字体信息」这种没信息量的话上。
   正则补上 `typeerror|cannot read propert`，归到「不是有效的字体文件」；
   前端对「读不出字体信息」这种说不清的，附 60 字底层原文。
6. **新增接口访问日志 `data/api.log`**（2MB 轮转一份，只记 `/api/`）。
   以前本地只有启停记录，出问题只能靠用户复述一句两秒后就被覆盖的提示。
   这轮就是被这件事卡住的，加这行以后「请求没发出去」和「发出去回了什么」
   一眼分得清。`res.on("finish")` 记状态码和耗时，`close` 且未 finish 时记 `aborted`。

### 实测

在真面板里（CDP）派发 `drop` 事件拖入一个 4096 字节的假 ttf：

```
name : MiSanS-Normal.ttf
meta : 不是有效的字体文件（可能损坏、被截断，或者后缀和实际格式不符）
state: 不可安装 | 重试
```

点「重试」→ `api.log` 里确实多出一条 `POST /api/inspect-raw 200`，
行状态正常回落为失败（假文件 3ms 就解析完，采样时已经是终态）。

### 顺手记一笔（未改）

`api.log` 里 `/api/fonts/1ff8fb19ca49/preview.svg` 三次都是 404。这是设计内的
（渲染不出就 404，让前端 `img.onerror` 换成 HTML 文字兜底），但同一款字体每次
刷新都重试一遍渲染（37~121ms），说明渲染失败的结果没被缓存。量级很小，先不动。

## 审核项集中修复（2026-12-04 11:20，FD-20261204-112000）

上一节列的审核问题，除「装完字体要给重启提示」按实际行为另说之外全部落地。**未提交、未升版本号**。

### 一、台账原子写（`packages/win-font/src/installer.ts`）

- `writeLedger`：写 `.tmp` → `fsync` → 把旧文件复制成 `.bak` → `rename` 原子替换。
  以前是 `writeFileSync` 直接覆盖，写一半被杀就留下半截 JSON，`readLedger` 返回空，
  已装字体全部变成「面板看不见、也卸不掉」的孤儿。
- `readLedger`：主文件解析失败时回退 `.bak` 并打日志；两个都坏才返回空台账（不抛）。
- 安装路径补回滚：注册表写成功但台账写失败 → 摘掉刚写的注册值、删掉复制过去的文件。
- 卸载路径：字体已经从系统摘掉了，如果台账写失败，返回 `ok:true + warning`，
  不再谎报成「卸载失败」；前端把 warning 显示在提示里。
- `uniqueTargetPath` → `copyToUniqueTarget`：用 `COPYFILE_EXCL` 复制，重名时自动
  `-fd1` 后缀。原来的「先 existsSync 再 copy」在并发安装同一文件时会互相覆盖。

### 二、写接口只认同源（`apps/service/src/main.ts`）

`originAllowed` 以前放行 `null`（给 file:// 面板留的）和**任意** `127.0.0.1:*`。
现在的规则：

| Origin | 结果 |
|---|---|
| 无（curl / launcher / 原生客户端） | 放行 |
| `http://127.0.0.1:<本端口>` 或 `http://localhost:<本端口>` | 放行 |
| `null`（sandbox iframe）、跨站域名、别的本地端口 | 403 |

浏览器对 POST 一定会带 Origin 且页面伪造不了，所以这一条就够挡 CSRF。
没有再引入 token，是因为面板 UI 本身就是服务同源的 iframe（`boot.js` 用 iframe 加载
`http://127.0.0.1:47615/`），同源请求带的就是本端口 Origin —— 多层令牌只会多一条会坏的链路。

实测（47616 隔离实例）：跨站 403、`null` 403、别的本地端口 403、同源 200、无 Origin 200；
preflight `null` 403、跨站 403、同源 204。

### 三、更新包完整性（`apps/service/src/updater.ts`）

- **下载域名白名单**：默认只放行 github.com / api.github.com / codeload /
  objects.githubusercontent.com / release-assets.githubusercontent.com / raw；
  镜像必须写进 `data/update.json` 的 `updateHosts`。**每一跳重定向都重新校验**
  （白名单地址 302 到别处同样拦）。
- 地址还必须是 https、不带账号密码、端口为空或 443。
- **sha256 校验**：`/api/update/install` 接受 `sha256`，前端从 GitHub Release 的
  `asset.digest` 取（`update.js` 新增 `sha256Of()`），下载完服务端自己算一遍比对，
  不符就报错并删包。没有 digest 的旧发布退化为「只做域名 + 结构校验」，状态里
  `verified: "none"` 如实反映。
- `applyPackage` 增加交叉校验：zip 里 `VERSION` 与 `app/package.json` 的 version 必须一致。

### 四、装卸载互斥

`withFontLock()`：install / install-raw / uninstall / restore 全部排进同一条 promise 链。
以前两个请求交错跑会「各自读同一份台账、各写一次」，注册表/文件/台账三者对不上。

### 五、其余健壮性

- `registry.ts` 的 `ERROR_MORE_DATA`：按系统回报的长度扩容后**重新枚举同一个索引**
  （上限 name 16K 字符 / data 1MB），不再静默跳过超大值。
- 缓存：`ScanCache.dirty`，没有新解析也没有剪枝就不重写 520KB 的缓存文件。
  热启动日志现在会多一句「缓存无需重写」。
- `restoreFont` 增加查重：还原前比对当前注册名，同名字体已被重新装过就拒绝，
  并回滚已写入的注册值与复制过去的文件（以前会直接把别人的字体顶掉）。

### 六、前端与 JSX

- `fdApplyFont` / `fdApplyToGroup` 逐项 try/catch，返回 `changed` + `failed` + `firstError`；
  面板显示「已应用到 N 处，M 处失败」。以前一处失败就整批中断，表现为「点了一半」。
- 装完字体的提示补一句「字体菜单里还没出现的话，完全退出 Illustrator 再打开」。
- `style.css?v=66`（未改）/ `app.js?v=57` / `update.js?v=6`。

### 七、新增自检

- `scripts/verify-ledger-atomic.ts`（13 项）：卸载后台账仍完整、`.bak` 是写前快照、
  无 `.tmp` 残留、主台账损坏回退备份、双坏不抛、还原冲突被拒且不落文件、正常还原可回滚。
- `scripts/verify-update-guard.ts`（9 项）：协议 / 账号密码 / 端口 / 域名白名单 /
  后缀伪装 / `updateHosts` 增量放行。
- `scripts/verify-web-refs.ts` 加一条：所有本地 js/css 都必须带 `?v=N`（`update.js` 以前漏了）。
- `npm run verify` 串起四个自检。

### 八、踩坑记录（重要）

**自检脚本第一次跑把假注册表值写进了真实 HKCU**：`restoreFont` 那一步是真实调用，
会写 `LedgerTest (TrueType)` → 临时目录里一个随后被删掉的文件。结果面板里多出一个
「字体文件已丢失」的僵尸项（face 783 → 784）。已清理，并在脚本收尾加了
`deleteFontRegistryValue` + 复查断言。

同时暴露一个真实设计瑕疵：**缓存文件在仓库 `data/`，但有效性依赖字体目录**。
我用隔离的 `LOCALAPPDATA` 起测试实例时，它把真实缓存覆盖成了「临时目录 + 451 face」
的版本，之后正式服务启动只能全量重扫（命中 0 / 解析 747）。生产上单实例无影响，
但以后跑测试实例要连 `data/` 一起隔离（或给 `indexCachePath()` 加环境变量覆盖）。

## 索引落盘 / 未分类收尾 / 安装预览（2026-12-04 11:00，FD-20261204-110056）

`docs/progress.md` 末尾「下一步」清单里的前三项，一轮做完。**未提交、未升版本号**（等指示再发版）。

### 一、索引落盘 + 增量刷新（`packages/font-core/src/scanCache.ts`，新）

缓存键 = 规范化路径，失效判据 = `size` 相同且 `|mtime 差| < 1s`；产物 `data/font-cache.json`；
先写 `.tmp` 再 `rename`，保证原子（这个项目以前被非原子写坑过，见下面审核项）。
`version` 不符、字体目录列表变了、JSON 坏掉 —— 一律作废重扫，不当缓存用。

`scan.ts` 加 `options.cache`；命中时**拷贝** face 再套当前注册状态（注册状态绝不缓存，
否则改了注册表还得等缓存过期），扫描结束清理已消失文件的条目，计数按单次扫描重置。

| | 耗时 | 命中 | 解析 |
|---|---|---|---|
| 冷启动 | 1645ms | 0 | 747 |
| 热启动 | 27~30ms | 747 | 0 |

缓存文件 520KB，face / 家族数与全量扫描完全一致（783 / 316）。
自检 `scripts/verify-index-cache.ts` 7 项：冷启全解析、热启 0 解析且结果逐字节一致、
替换一个文件只重解析 1 个、删文件条目被清、坏 JSON / 版本不符 / 目录变更均作废。

**注意**：`CACHE_VERSION` 是给「解析产物结构变化」用的。以后动 `parse.ts` 的分类逻辑
（比如再加词表、调阈值），**必须同时把 CACHE_VERSION +1**，否则老缓存会把旧分类继续喂出来。

### 二、「未分类」212 → 11 face（27% → 1.4%）

先量了一遍：未分类 212 个 face 里**西文 200、中文只有 12** —— 和直觉相反，中文不是主因。
这 212 个的 `sFamilyClass` 全是 0，`panose.bFamilyType` 里 149 个是 0、62 个是 2 但
`bSerifStyle=0`，元数据这条路是死的。

于是走**字形几何**：取字形 `I`，比较「上端 7% 墨迹宽 / 中段 10% 墨迹宽」——无衬线 ≈1.00，
衬线 ≥1.7（实测衬线 p50 = 2.42）。阈值 ≤1.3 判无衬线、1.7~4.5 判衬线，中间留空不猜。

自造过两个 bug，都值得记：
- `pts.length < 8` 把四点矩形的 `I` 直接跳过了 —— 四点矩形是合法字形，不能按点数判。
- 只采样曲线段、没采样直线段和 `closePath` 收边，中段宽度恒为 0，全部退化到不可靠的 `H` 判据。

同时把中文 / 日韩本地名并进名称匹配，词表重排（衬线在书写体**之前**，否则「书宋」被判成书法），
新增宋 / 明 / 仿宋 / 黑 / 雅黑 / 圆 / 幼圆 / 等线 / 隶 / 魏 / 篆 / 行书 / 行楷 / 草 / 舒体 / 书体 /
瑶 / 笔 / 彩云 / 琥珀 / 少女 / 卡通 / 综艺 / 装饰 / 海报 / 标题字 + 拼音名
（simsun / simhei / simkai / fangsong / songti / heiti / kaiti / kaku / kozmin / pingfang / 普惠 / 方圆 / 冬青 / 兰亭）；
细字重门槛 0.02em → 0.01em。

结果：face 212→11（1.4%），家族全未分类 65→9（2.8%），中文 12→0。
剩 11 个：Lato 拼音子集、Allura / Benedict（书法，比值 >4.5，**故意不猜**）、
NamKhone / Nazanin / Thabit / Aldhabi（阿拉伯 / 泰文）、Marlett、Candara Light、Manison、Safira March。
代价：全量扫描 1446 → 1518ms（几何判据只在名称 / OS2 / panose 全判不出时跑，约 212 个 face；
命中缓存时完全不跑）。

### 三、安装界面拖入预览 + 批量进度

后端 `inspectFontFile()`：只解析、不落盘、不写注册表；校验存在性 / 是否文件 / 后缀白名单
（与安装器同一份）、解析失败翻成人话并保留 detail、用 `readFontRegistry()` + `makeRegName()`
判同名冲突。两个路由：`POST /api/inspect-raw`（二进制上传，写 `data/uploads/probe_*` 临时文件，
finally 删）、`POST /api/inspect`（本地路径）。

前端删掉 `afterInstall` / `installByPath` / `installByFile` 和「1.5s 延时串行 + 每次装完清搜索 +
整页重载」的旧逻辑，改成 `insOpen → insInspectAll（串行解析）→ insRun（串行安装、逐条状态、
进度条、结束只刷一次 load(true) 且不清搜索）`。新增底部玻璃卡片 `.ins-*`，沿用 `--glass` /
`--r-` / `--accent` / warn 变量与 CEP99 写法，进度条复用 `rec-progress-flow` 动画。
CEP 多选对话框改 `showOpenDialog(true, ...)`，走 `insOpenWithPaths`。

**验证时挖出两个真 bug，其中一个不是这轮引入的：**

1. 安装卡片被我插在 `<script>` 之后 → `app.js` 顶层 `insGo` 拿到 null 直接抛错，
   面板后半截全废。挪到脚本前。
2. `#toast` 和 `#dropHint` **原本就声明在脚本之后** —— 也就是说 `toast()` 一直在静默抛
   `TypeError`，提示从来没弹出来过，拖拽高亮也从没生效过。一并挪到脚本前。

新增静态自检 `scripts/verify-web-refs.ts`（id 引用完整性、静态节点必须在 app.js 之前、
安装卡片节点 / 样式类齐全、资源带 `?v=N`），把这类「JS 先于 DOM」的错误挡在提交前。

浏览器实测（内置浏览器，47616）：模拟 drop 两个文件 → 卡片弹出、显示
「共 2 个文件 · 失败 1 · 同名跳过 1」、冲突行橙色「同名已存在：Georgia (TrueType)」、
坏文件行「未安装」+ 可读原因、安装按钮禁用。

`style.css?v=66` / `app.js?v=56`（只改前端，**不用重启 AI**，关掉面板再打开即可；
服务已用 launcher 重启加载新代码）。

### 四、审核发现的其它问题（本轮**只报告未修**，按严重度）

1. **`installer.writeLedger` 非原子**：`writeFileSync` 直接覆盖 `installed.json`，写一半崩 →
   台账坏 → `readLedger` 返回空 → 已装字体成孤儿，面板再也卸不掉。建议 tmp + rename。
2. **`Origin: null` 被放行**：CEP 是 `file://`，所以必须放 null，但 `<iframe sandbox>` 也能造
   null Origin，配合 content-type 白名单可越过 preflight 打写接口。
   建议服务把一次性 token 写进 `port.json`，boot.js 读出后前端带 `X-FontDeck-Token` 头。
3. **更新包无完整性校验**：`/api/update/install` 接受前端传来的任意 `url` + `version`，
   `applyPackage` 只校验 VERSION 和目录结构，不算 hash 不验签 —— 和 ② 串起来就是任意代码执行。
4. **安装 / 卸载无互斥**：两个请求同时装同一文件，可能都写注册表、台账两条记录
   （`uniqueTargetPath` 有竞态窗口）。
5. `readHive` 遇 `ERROR_MORE_DATA` 直接 `continue`，超大注册表值会被静默跳过（罕见）。
6. `loadIndex` 无并发保护，首次启动并发请求会重复全量扫描（有缓存后代价低）。
7. 缓存每次启动全量重写 520KB（可改成「只有 miss 或删除时才写」）。
8. `fdApplyFont`（host.jsx）逐项赋值没有单条 try/catch，一个对象失败就中断整批。
9. 装完字体后 Illustrator 字体菜单不会立刻出现新字体，UI 里没有「重开 AI 才可见」的提示。

## 单行被劈成两段 + 字体比对全库被门槛淘汰（2026-11-19 09:26，FD-20261119-092620）

用户报「少字或多字、字体不对」，备注「识别多字，字体识别没成功，特殊符号识别错误」。

### 一、一行文字被切成两段（`_bands_by_cores` 碎片 core）

渲染图 2988×164，图上**只有一行**文字，但 bands 是 `[[0,55],[55,164]]`：

```
行1 [0.521] ".........oooo."          ← 多出来的垃圾行
行2 [0.906] ": Initial state after startup: The screen defaults to 190'C ..."
```

y 投影（proj）从 y=32 起就 > 0，全程连续**没有空白**，所以第一级（严格墨迹段）
正确地只切出 1 段 —— 但单段会走 `_bands_by_cores` 兜底，而兜底用的是 15% 峰值阈值：

```
全局峰值 1189 → 阈值 178
y=41~43 的 proj 是 201~224，刚过阈值 → 单独成为一条 core [40,43]（高 4px）
y=60+ 是 x-height 主体 → 另一条 core
med = median([4, 60]) = 31 → min_gap = 15.5，而两段间距 17px > 15.5 → 不合并
分界落在 (43+60)/2 → 55，把一行从腰上劈开
```

**修法**：兜底里过滤掉 `frag_h` 以下的碎片 core（阈值与第一级一致，
`max(4, min(8, H*0.03))`）。过滤后只剩 1 条 core → 返回单段。

结果：`bands=[[0,164]]`，单行识别 **0.933**：

```
: Initial state after startup: The screen defaults to 190°C (temperature
```

**顺带修好了 `190'C`**：分段正确后 `°` 被读对（旧结果是 `190'C`）。
整行上下文完整，OCR 对特殊符号的判断也跟着变准。

### 二、字体比对返回空数组（slant 硬门槛把 729 个候选全杀了）

`font` 上下文里 `candidates: []`、`samples: []`、`durationMs: 8169` ——
跑了 8 秒，一个候选都没产出，面板显示「字体识别没成功」。

根因：精排阶段有一条斜体硬门槛

```python
if abs(stats["slant"] - cstats["slant"]) > 0.035: keep = False; break
```

而这一行的源端 `slant = 0.173`（注释里记录的正体是 -0.013~0、斜体是 0.062~0.090，
0.173 超出斜体上限一倍）。没有任何字体的 slant 能和 0.173 对上，
**729 个候选逐个被这条门槛淘汰，`refined` 为空 → 返回 `[]`**。

为什么 slant 会被拉偏：它是逐字符统计，71 个字符的长行里混进括号、破折号、
开头的 `·`，中位数就被带跑了。

**两层修法**：

1. **源端不可信时停用门槛**：先检查源 slant 是否落在已知区间
   （正体/斜体两段合并 = -0.05~0.12），不在区间内就判定「这个量测坏了」，
   本轮跳过 slant 门槛，其他判据照常。
2. **最终兜底不允许返回空**：`refined` 仍为空时，退回粗筛的老分（整行余弦，
   不含任何门槛）给 12 个候选并标 `fallback: true`。
   面板宁可显示「相似度低」，也不能显示「识别失败」—— 用户拿到 60 分的
   候选列表还能自己挑，拿到空列表什么也做不了。

### 修复后

```
返回 124 个
HarmonyOS_Sans_Light     score=0.8783  slice=0.9153  wfit=0.956  wratio=1.005
MiSans-Light             score=0.8511  slice=0.8960  wfit=0.945  wratio=1.027
MalgunGothic-Semilight   score=0.8332  ...
```

前 8 名**全是 Light / Book 字重** —— 字重判对了（图上确实是细体）。

### 回归

| 案例 | 结果 |
|---|---|
| FD-20261118-145147 | 2 段不变，真身 HarmonyOS_Sans_Medium **仍第 1**（0.9579） |
| FD-20261118-102207 | 1 段不变，华文琥珀 **仍第 1**（0.9671） |
| FD-20261118-174711 | 2 段不变，两行文本不变 |
| FD-20261117-142024 | 4 段，文本 .921/.933/.928/.878 不变 |
| FD-20261119-092620 | 1 段（修复），0.933 |

工具：`data/_analysis/font-regress.py`（按 feedback id 跑分段+识别+字体比对，
带真身排名）、`bands-regress.py`、`exp-lines.py`、`exp-api-geom.py`。

## 行分段：全局阈值把短行整行吃掉（2026-11-18 17:47，FD-20261118-174711）

### 现象：四个症状其实是同一个根因

用户一次报了「少字 / 文字认错 / 字体不对 / 字号字距不对」。诊断日志里：

```
bands = [[0, 55], [55, 256]]
行1 [0.558] "....oo.oooo...."
行2 [0.858] "2mPature adjustment range: 15UCto 210C maximum operating temperature:"
字体最高 0.2276（Eras Medium ITC），并提示「推荐不可信」
```

但渲染图上明明是两行完整文字：

```
Temperature adjustment range: 150°C to 210°C; maximum operating temperature:
210±10°C.
```

### 根因：15% 峰值阈值是全局唯一的

`find_row_bands` 原本只有一套策略 —— 用 `proj.max() * 0.15` 找每行的核心带。
这隐含假设「所有行的墨量在同一量级」，这份稿直接推翻了它：

| 行 | y 范围 | 投影峰值 |
|---|---|---|
| 第一行（60+ 字符） | 32–135 | **1337** |
| 第二行（`210±10°C.`） | 144–223 | **133** |

阈值 `1337 × 0.15 = 200.5`，第二行峰值只有它的 10%，**整行一个像素都没进 strong**。
同时第一行内部被切成 `[41,45] [48,50] [60,112]` 三片碎片，`median` 被拉到 **4**、
`min_gap` 只剩 5，于是 9px 的间隔就过了关 → 分界落在 55。

连锁后果：
1. 上带（0–55）只剩字的顶部弧线 → OCR 读成 `....oo.oooo....`
2. 下带（55–256）是「第一行下半截 + 第二行」叠字 → `Temperature` 被横切读成
   `2mPature`，`150°C` 读成 `15UCto`，第二行**整行丢失**
3. 这两行垃圾文本被送进字体比对 → 余弦 0.2276 → 字体全错
4. 行框高度错成 201（真实 105）→ 字号 / 字距跟着错

### 修法：两级分段，墨迹段优先、核心带兜底

```
第一级  严格连续墨迹段（proj > 0）
        · 行与行之间哪怕行距再紧也总有一段近乎全白的间隔
        · 一行内部从大写上伸 → x-height → 下伸，投影始终 > 0
        · 所以连续段天然就是行，且不受各行墨量差异影响
        · 1~2px 抗锯齿断裂并回去；< frag_h 的碎片段并到邻段
第二级  只在「第一级只切出一段」时启用 = 原核心带算法
        · 那代表行距紧到墨迹真的粘连（超粗字 / 紧行距）
        · 历史稿走的正是这条路径，行为保持原样
```

碎片阈值 `frag_h = max(4, min(8, H*0.03))`：正常 4x 渲染下 0.5pt = 2px，
真实文字连上伸下伸也不低于 8px。误差方向是安全的 —— 误判只会把两段并成
一条更宽的带，不会把一行劈开。

### 实测

渲染图 3528×256，同一份 png：

| | bands | 行文本 | 字体最高分 |
|---|---|---|---|
| 旧 | `[0-55, 55-256]` | `....oo.oooo....` / `2mPature ... 15UCto 210C` | 0.2276 |
| 新 | `[0-139, 139-256]` | `Temperature adjustment range: 150°C to 210°C; maximum operating temperature:` 0.938<br>`210±10℃.` 0.813 | **0.9067** |

字体第一名变成 **HarmonyOS Sans Light**（base 0.9318、字重吻合 0.972、字宽比 1.026），
与目视的细体无衬线一致；第二名是它的 SC 版（西文字形相同），第三名 Condensed Light
0.8047，区分度 0.10。行耗时 1057ms → 450ms（不再读叠字）。

### 回归（6 个有渲染图的历史案例）

段数全部不变，仅边界微调（中点由墨迹段而非核心带计算，更居中）：

| 案例 | 段数 | 行 OCR 变化 |
|---|---|---|
| FD-20261112-100814 | 2→2 | 0.307/0.255 → 0.311/0.300 |
| FD-20261117-142024 | 4→4 | 0.900/0.943/0.912/0.864 → **0.921**/0.933/**0.928**/**0.878** |
| FD-20261117-142243（单行） | 1→1 | 0.920 不变 |
| FD-20261118-102207（中文） | 1→1 | 0.829 不变 |
| FD-20261118-145147（URL） | 1→1 | 0.921 不变 |
| FD-20261118-174711（本例） | 2→2 | 修复 |

端到端（`/api/recover/geometry` + 原始 74 条轮廓）确认线上同样产出
`[[0, 139], [139, 256]]` 与正确行文本。

### 工具

- `data/_analysis/bands-regress.py` — 全部历史案例的新旧分段对比
- `data/_analysis/exp-lines.py` — 指定案例跑「新旧 bands → 行 OCR」看文本差异
- `data/_analysis/exp-api-geom.py` — 用原始轮廓打服务端几何接口，端到端验分段

## 板块间隙回归 + 恢复页间距重排（2026-11-18 17:10，`style.css?v=54` `app.js?v=50`）

### 一、间隙要留，但里面不能透内容

上一版把顶栏和页签之间的缝合掉了（0px），用户明确否掉：**那个间隙是用来
区分板块的，必须留着**，只是不能让滚动内容从里面透出来。

于是改成：留 8px（`--sticky-gap`），并且给间隙垫一层实底。

```css
.topbar::after,
.tabs::after {
  position: absolute;
  top: calc(100% - var(--r-lg));
  height: calc(var(--r-lg) + var(--sticky-gap) + 1px);
  background: var(--bg);   /* 实色，不是玻璃 */
  z-index: -1;             /* 待在自身背景之下，圆角才是圆的 */
}
```

三个细节，缺一个都会漏：

1. **向上多盖一个圆角半径**：`border-radius` 是裁剪，被裁掉的三角同样露卡片，
   只盖「下方 8px」是不够的。
2. **`z-index: -1`**：垫层压在自身背景之下，圆角保持圆的；如果放上面，角会被
   切成直角。
3. **`+1px`**：`top: 100%` 的百分比基于 padding box，不含底部 1px 边框，
   不补的话垫层末端正好差一条，滚动时露一行字（实测覆盖到 94.5，间隙却到 95.5）。

顺带删掉了上一版的 `body.is-scrolling`（滚动时圆角收成直角）—— 垫层已经解决
漏内容，圆角可以常驻，不会随滚动闪。**JS 里那段 scroll 监听也一并删除。**

`filters` 单独一条：它下方没有间隙（紧接常用区），所以 `::after` 只填自己的
圆角缺口（高 12px+1），不往下延伸，否则会盖住下面内容的顶部。

### 二、吸顶偏移只允许在一个地方定义

`.filters` 的 `top` 又在窄屏 `@media` 里重复了一遍（老坑复发，滚动后 filters
压在页签上 8px）。彻底抽成变量：

```css
:root {
  --sticky-tabs-top: calc(var(--topbar-h, 88px) + var(--sticky-gap, 8px));
  --sticky-filters-top: calc(var(--sticky-tabs-top) + var(--tabs-h, 37px) + var(--sticky-gap, 8px));
}
```

媒体查询里**只改 padding，不再碰 top**。实测（未滚动 / 滚动 700 后一致）：
`topbar.bottom=87.5 → tabs.top=95.5`（缝 8.0）、`tabs.bottom=132.5 → filters.top=140.5`
（缝 8.0），三块全部正常吸顶。

### 三、恢复页纵向节奏重排

上一版把 `#recStatus` / `.rec-result` / `.rec-sep` 的空态都隐藏了，间距的基础
（`<p>` 默认 1em 外边距 + 空的 status/result 撑高）跟着一起消失，整页挤成一团。

而且 `.rec-intro` / `.rec-hint` 本来**没有任何样式规则**，全靠 `<p>` 的默认
margin —— 这就是"间隔乱来"的根源。

现在每一段都是显式数值（4/8 的倍数）：

| 位置 | 值 |
|---|---|
| `.rec` 顶部留白 | 20 |
| 说明两行之间 | 4 |
| 说明 → 主按钮 | 16 |
| 主按钮 → 分区块 | 22 |
| 分隔线 → 「排版整理」 | 16 |
| 「排版整理」→ 按钮行 | 12 |

同时把 `<div class="rec-sep">` 删除，改成 `.rec-sect` 包住「排版整理 + 两个按钮
+ 状态行」，分隔线用 `.rec-sect` 的 `border-top` —— **跟着区块走，不再依赖
"上面有没有识别结果"**，空态和有结果时节奏完全一致。

## 吸顶块的缝 / 恢复页空气泡 / tabs 圆角（2026-11-18 16:35，`style.css?v=49` `app.js?v=49`）

用户一次提了四个视觉问题，其中第一个是**真 bug**，而且是两个原因叠加。

### 一、滚动时顶栏底下漏内容 —— 不是圆角，是 4.5px 的缝

实测：

```
topbar: h=87.5  bottom=87.5
tabs  : top=92   ← 写死的
filters: top=131 ← 也是写死的
```

顶栏实际高 **87.5px**，而 tabs 的 `top` 写的是 92px —— 中间一条 **4.5px 的缝**，
滚动时卡片正好从缝里整条穿过去（截图里"Microsoft JhengHei"能认出来）。
filters 的 131 比真实值多 6.5px，同理。

为什么会有小数：顶栏高度由 brand 行 + 搜索行的行高算出，不是整数。
写死整数必然对不上，而且窄屏 media query 里还有一条 `.filters { top: 127px }`
独立写死，宽屏改了窄屏不动。

修法：不再写死，运行时实测回写 CSS 变量。

```js
function syncStickyTops() {
  var h1 = tb.getBoundingClientRect().height;   // 87.5，不能用 offsetHeight（取整成 88）
  var h2 = tabBox.getBoundingClientRect().height;
  root.setProperty("--topbar-h", h1 + "px");
  root.setProperty("--tabs-h", h2 + "px");
}
```

配合 ResizeObserver + `document.fonts.ready + resize` 重测（字体加载前后 tab 行高
实测从 39.5 变 37）。结果：`tabs.top = 87.5 = topbar.bottom`、`filters.top = 124.5
= tabs.bottom`，两条缝归零。

**圆角真的会露内容**（这是另一半）：`border-radius` 是裁剪，被裁掉的三角会露出
下面滚过去的卡片，物理上无解 —— 遮住缺口就等于取消圆角。所以加 `body.is-scrolling`，
滚动期间把三个吸顶块的下圆角收成 0，停 180ms 再还回来（0.16s 过渡）。
真实浏览器实测 `SEE=YES | 圆角 min=0.0 max=12.0`，收放都对。

同时把三个吸顶块的背景提实：topbar 0.72→0.9、tabs 0.66→0.88、filters 0.6→0.88。
半透明吸顶块滚动时整条都在透内容，不只是缺口处。

### 二、恢复页两处空容器占位

| 元素 | 空着时的样子 | 修法 |
|---|---|---|
| `#recStatus` | `margin-top:14` + `min-height:18` = 32px 空档 | `:empty { margin-top:0; min-height:0 }` |
| `.rec-result` | `margin-top:16` 的外边距 | `:empty { display:none }` |
| `.rec-sep` | `margin:22` + 1px 线 = 一条悬空的横线 | `.rec-result:empty ~ .rec-sep { display:none }` |
| `#recLayoutStatus` | 有背景/边框/8px 内边距/16px 最小高度 = **一个空胶囊** | `:empty { display:none }` |

合计在「识别」按钮下方凭空多出约 70px。实测改后 `recStatus h=0 / recResult h=0 /
recLayoutStatus h=0 / sep显示=none`。

### 三、恢复页 tabs 下圆角

`body[data-pane="recover"] .tabs` —— 恢复页下方没有筛选条，tabs 就是这一块的收口。
字体库页不加（它紧贴 filters，两个圆角叠着会形成平行弧线）。`switchPane` 里
顺带写 `body[data-pane]`。

### 验证方法的坑（第二次踩）

1. **`offsetHeight` 会取整**：87.5 变 88，留下 0.5px 缝 = 2x 屏上一整条物理像素。
   要精确值必须用 `getBoundingClientRect().height`。
2. **`@media` 里的同名规则会盖掉主规则**：`.filters { top: 127px }` 在窄屏媒体查询里
   躺了很久，改主规则完全无效，还以为是变量没生效。
3. **headless 的 `--virtual-time-budget` 不推进 CSS transition**：`border-radius`
   从 0 过渡到 12px，读出来永远是起始值 0px，看起来像"规则没生效"。
   真实浏览器一读就是 12px。**涉及 transition 的计算值，一律用内置浏览器验。**
4. 探针里读 `style.borderRadius` 对含 `var()` 的简写会返回空串，导致"0 条规则"的假结论。

## 托盘只跟最后一张常用卡展开（2026-11-18 16:15，`app.js?v=45`）

上一版给 `.fav-grid` 补 padding-bottom 撑托盘，条件是「在常用区 + 向下展开」。
用户把常用区展开成多张后发现：**展开中间任意一张，托盘也会跟着拉长**，
这不对——中间的卡展开后下半截本来就压着下面那张卡，托盘底下不会露空档。

改成三段判定 `top >= 0 && isLastFavCard(card)`：

```js
function isLastFavCard(card) {
  var g = document.getElementById("favGrid");
  if (!g || !g.contains(card)) return false;
  var kids = g.querySelectorAll(".card");
  var last = null;
  for (var i = 0; i < kids.length; i++) {
    if (kids[i].offsetParent) last = kids[i];   // .is-extra 是 display:none
  }
  return last === card;
}
```

折叠时多出来的卡挂在 `.is-extra`（`display:none`）上，`offsetParent` 为 null，
据此得出「当前可见的最后一张」。另外 rAF 里改成**两个分支都写**
`setFavRoom(...)`，不满足条件时显式清 0，否则从「末卡」切到「中间卡」时
上一张留下的 padding 会残留。

实测（4 张常用卡全部展开，探针读 DOM）：

| 状态 | paddingBottom | 托盘高度 | 末卡底 / 托盘底 |
|---|---|---|---|
| 初始 | `""` | 275 | 488 / 499 |
| 中间卡（第 2 张）展开 | `""` | **275（不变）** | 488 / 499 |
| 末卡展开 | `"80px"` | **344** | 556 / 568 |

### 验证方法上的一个坑

headless + `--virtual-time-budget` 下 `requestAnimationFrame` **不可靠**：
同一个探针跑两次，一次中间卡展开成功、一次连 `is-big` 都没加上，
结论完全相反。改用内置浏览器（browser_id=1）打开探针页、真实等待后
用 `dom_cua_get_visible_dom` + 小区域截图读日志，两次结果才稳定。
**凡是依赖 rAF 的状态验证，别信 virtual-time 截图。**

## 去掉常用区顶部白线 + 托盘跟随卡片展开（2026-11-18 16:00，`?v=45`）

### 一、那根白线是两条叠出来的

用户指出筛选条下方有一条扎眼的白杠。查下来不是一条：

```css
.fav {
  border-top: 1px solid rgba(255, 255, 255, 0.9);   /* 第一条 */
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85), ...  /* 第二条 */
}
```

边框 + 顶部内高光，两条 0.9/0.85 的白线紧挨着叠成一根亮杠。
**只删其中一条的话，白线还在**，很容易误判成「没改对」。

两条都去掉，层次改由底色差（筛选条 0.6 白 / 常用区淡紫）承担。
底部那条 `inset 0 -1px` 保留 —— 它在托盘下沿，是托盘的立体感来源，不碍事。

### 二、托盘不跟卡片走，是因为卡片绝对定位

`.card` 是 `position: absolute` 放在固定高度 58px 的 `.slot` 里，展开时
**只改自己的 height**，占位格纹丝不动 —— 这是当初为了「相邻行不重排」
刻意做的（`app.js` 顶部注释有写）。代价就是：卡片长出 68px 之后，
托盘背景还停在原位，预览等于「悬」在板块外面。

修法：`expandCard` 里判断卡片在不在 `#fav` 内、且是向下展开，给
`.fav-grid` 补一段等高的 `padding-bottom`，托盘自然被撑高；收起时清空。
`.fav-grid` 加了 `padding-bottom` 过渡，和卡片 height 动画同为 0.2s，
否则容器先跳、卡片后长，看着像两件事。

**只对常用区做**：列表区几百张卡，撑高会导致滚动位置跳动，而且列表里
本来就没有「底板」这个概念，卡片直接盖在背景上是对的。

向上展开（`top < 0`）不补 —— 那要补的是顶部空间，而常用区只有一张卡、
位置靠上，不会触发。

---

## 吸顶失效（真 bug）+ 常用区收到 1 个（2026-11-18 15:52，`?v=44`）

### 一、顶栏 / tab / 筛选条根本没吸顶

用户要求「滚动时这块不动」，一查发现它**一直是坏的**，只是没人报。

根因在 `html, body { overflow-x: hidden }`：
按 CSS 规范，一个方向设成 `hidden` 会把另一个方向的计算值从 `visible`
变成 `auto` —— 于是 **body 变成了滚动容器**，而真正的滚动发生在 `html` 上。
`position: sticky` 的参考系是最近的滚动祖先（body，它自己不动），
所以三个 sticky 块全都跟着页面滚走了。

**实测**（`data/_analysis/probe-sticky.html`，滚 500px 后读
`getBoundingClientRect().top`）：

| | topbar | tabs | filters |
|---|---|---|---|
| `overflow-x: hidden` | **-500** | -408 | -373 |
| `overflow-x: clip` | **0** | 92 | 127 |

**修法**：`overflow-x: clip`。`clip` 只裁剪、不创建滚动容器，
所以横向溢出照样裁掉（抽屉 `translateX(100%)` 那个问题仍然解决），
sticky 又能相对视口工作。Chromium 90+ 支持，CEP 99 够用。
保留一行 `overflow-x: hidden` 作老引擎兜底（那种引擎上 sticky 本来就是坏的）。

横向裁剪这个原始需求不能丢：抽屉默认藏在右边界外，不裁的话
顶栏右侧按钮会被推出视口。

### 二、常用区只常显 1 个

`app.js` 的 `FAV_SHOW` 3 → 1。「其余 N 个」按钮和展开逻辑都是按这个变量
算的，改一处即可（现在显示「其余 3 个」）。

常用区在下滑之前不该占掉半屏 —— 原来 3 张卡 + 标题就吃掉 200px。

### 已知副作用（吸顶修好后才会显现）

筛选条底部圆角处，滚动经过的卡片会从左右两个 12px 的圆弧缺口露出一点。
因为那层有 `backdrop-filter: blur(18px)`，透出来是柔和的色块而不是硬切口，
实测看着可以接受。如果觉得碍眼，可以给 `.filters` 提高背景不透明度
或者去掉它的下圆角。

---

## 板块底部圆角（15:42，`?v=43`）

用户指定三处：**顶栏、筛选条、常用区**的下边两角，与卡片同半径（12px）。
`tabs` 不加 —— 用户圈的位置就是顶栏底和筛选条底，说明它把 tabs 和筛选条
看成一组，只有最下面那块的底边需要收口。

先做了三版渲染给用户确认（A 现状 / B 四块各自圆 / C 顶部合并 + 顶栏直角），
用户选了「B 的位置 + C 的顶部处理」，即三处圆、tabs 不圆。

```
.topbar  { border-radius: 0 0 var(--r-lg) var(--r-lg); }
.filters { border-radius: 0 0 var(--r-lg) var(--r-lg); }
.fav     { border-radius: 0 0 var(--r-lg) var(--r-lg); }
```

**两条约束记在这里，以后改半径时要连带确认**：

1. `.fav` 半径 12 < 左右内边距 14，切不到里面卡片的边缘。半径调大到 14 以上
   就会切到卡片角落。
2. `.fav` **不能加 `overflow: hidden`** 来「让圆角更干净」—— 那会把
   `.card.is-big` 展开时的溢出裁掉，展开预览直接没了一半。

**没验证到的部分**：这三块里 topbar / filters 是 `position: sticky`，
理论上滚动时下方卡片会从左右两个 12px 的圆弧缺口露出一点。但本机
headless iframe 里 sticky **本身就不工作**（左右对照实验：去掉圆角也照样
不吸顶），所以这个现象截不出来。按层级推导：topbar 圆角下方紧贴着 tabs
（也 sticky、紧贴），tabs 会把缺口填住；真正露内容的是 filters 的下圆角，
而且会经过 `backdrop-filter` 模糊，看起来像「卡片滑进圆角卡片下面」，
不是硬切口。真机上要留意这一处。

---

## 阶段 2-④ 圆角统一（2026-11-18 15:25，`style.css?v=41`）

46 处 `border-radius` 散落在 **九种值** 上：2/3/4/5/6/7/8/9/10px + 999px。
5、6、7、8、9 相邻差 1px，肉眼分辨不出，只会在「外框 8px 里套一个 7px
的块」时露出对不齐的缝 —— 单看每处都不错，整体就是「没设计过」。

### 归成四档 + 胶囊

```
--r-xs: 4px      14px 的小方块（勾选框、badge），再大就成圆了
--r-sm: 6px      小控件：logo、字形缩略图、关闭按钮、小按钮
--r-md: 9px      输入框、按钮、提示块、列表项 —— 46 处里 21 处在这档
--r-lg: 12px     字体卡片、抽屉里的预览大块
--r-pill: 999px  胶囊：chip、toggle、进度条、细长条
```

删掉了 `--radius: 10px`（原本只被 `.card` 引用），避免留下第二个「通用圆角」入口。

### 两条规则

1. **嵌套递减**。这不是审美偏好，是几何：外层 12 的卡片里放 9，
   9 的段容器里放 6。内外同值会让内层显得「外紧内松」。
   `.rec-raw`（9）里的 textarea 因此从 9 降到 6，`.rec-seg`（9）里的
   两个输入框同样降到 6。

2. **同一档内的元素尺寸要接近**。徽标高 18px 一开始被我放进 6px 档，
   看着像枚胶囊 —— 按「高度 < 24px 用 4px」的规则改回 4px。

### 实际变化较大的几处

| 元素 | 旧 | 新 |
|---|---|---|
| 字体卡片 | 10 | **12**（最大的容器，且会展开到 132px）|
| 抽屉预览大块 | 8 | **12** |
| 徽标 badge | 3 | **胶囊 999**（见下）|
| 按钮 / 输入框 / 提示块 | 5~9 混用 | **9** |
| 小按钮 | 6 / 7 混用 | **6** |

### 徽标改胶囊（15:32，`?v=42`）

用户指定「系统 / 用 1 次 / 可变」这类小标签直接做胶囊。改 `.badge` 一处，
五个变体（weight / var / warn / sys / dup）全部继承。

**内边距必须跟着改**：`1px 5px` → `1px 8px`。徽标高 17.7px
（9.5 × 1.65 + 1×2），胶囊半径 8.8px —— 左右内边距小于半径时，
文字会压在圆头弧线上。原来的 5px 是配合 4px 方角写的，
只改 `border-radius` 不动 padding 会出这个问题。

320px 窄面板复验：胶囊完整、字体名不换行、右侧属性文字按 `.card-meta`
既有的省略号规则收尾。加宽 6px 会让截断提前一点，属于可接受代价。

### 没动的地方

`.rec-progress-track` 这类 3~5px 高的细长条本来就写 2px（≈ 圆头），
改成语义化的 `--r-pill` 而不是硬塞进 4px 档 —— 细条配方角会露出两个尖角。

---

## 字体匹配：整行 → 切片级（2026-11-18，FD-20261118-145147）

用户报「候选字体 100% 是错的，下面 98% 的才对」。
一行 URL `https://www.ukliss.co/`，旧结果 JhengHei Bold 0.888 压住
真身 HarmonyOS Sans Medium 0.8676（用户确认 98% 那个才是对的）。

### 根因一：整行比对在长文本上分辨率不够

`compare_line_fonts` 把整行归一化到 **1024 列 × 96 行**的网格。
19 个字符摊到 64 个网格列里，**每个字母只有 3 个格子** ——
「这个 a 的碗是圆是方」「s 的收笔往哪弯」全被平均掉了，
剩下的主要是「整体墨迹分布」，而几何黑体在这一层几乎一样。
于是前四名挤在 0.868~0.888（差 2%）的窄带里，排序基本由笔画粗细决定。

**修法**：改用 OCR 的「粘连切片」当样本。OCR 常把 2~3 个字母并成一格
（`ht` / `tp` / `uk` / `lis` / `co`），框里本来就是多个字母，
所以**整串一起渲染**再比（拿 `ht` 去比单字 `h` 必然全错 ——
这正是旧代码只敢用 `length===1` 的切片、最后退化到只剩 `w` 和 `1`
两个样本的原因）。2~3 个字母铺满 64 列，每个字母 5~7 个格子，
分辨率高一个量级。

实测同一组数据：

| 样本 | 真身 | JhengHei Bold | 逐片一致性 |
|---|---|---|---|
| 整行（旧） | 0.888 | **0.888**（错排第一） | — |
| 切片（新） | **0.989** | 0.966 | 真身五片 0.987~0.992（极差 0.005）；JhengHei 0.933~0.980（极差 0.047） |

合并权重：切片 0.8 / 整行 0.2。整行不是没用，它带字距、词距、
整行宽高比，这些切片丢了。

### 根因二：字重测量被渲染尺寸带偏

`stroke_weight` 会把墨迹缩放到 `NORM_H=96` 再数面积，所以候选字体
渲染在 64px 时**要先放大**到 96 —— 插值 + 阈值化让笔画系统性变细。
原稿是 236px（缩小 0.4），两边缩放方向相反。

实测原稿 `stroke_weight = 228.9`：

| 渲染尺寸 | HarmonyOS Medium | JhengHei Bold |
|---|---|---|
| 64px（旧） | 211.4 → wfit 0.923 | 228.2 → wfit **0.997** |
| 96px（新） | 229.5 → wfit 0.998 | 222.5 → wfit 0.972 |

旧配置下真身被判成「比原稿细 7.6%」，而 Bold 恰好落在 228，
于是 `score = base × (0.5 + 0.5×geo)` 里那 50% 的几何修正
把形状证据已经判对的排序整个翻过来。改成 96px（1:1，几乎不缩放）后真身命中。

### 结果

| | 旧 | 新 |
|---|---|---|
| Top1 | Microsoft JhengHei Bold 0.888 | **HarmonyOS Sans Medium 0.9579** |
| Top3 | HarmonyOS Medium 0.8676 | JhengHei Bold 0.9340 |
| 耗时（729 候选） | 2052ms | 2.7~3.3s |

### 切片的过滤规则（每条都有代价）

1. **含标点一律丢** —— 句点在所有字体里就是个小圆，不携带特征；
   `W.` / `S.` / `$:I.` 这类还多是切分噪声。
2. **宽/高 < 0.32 的极窄字丢** —— `l`、`i`、`1` 在几百款字体里长一个样。
3. **必须在行文本里找得到** —— OCR 会给幻觉字符，对不上直接丢。
4. **置信度门槛只设 0.25，不作主判据**。汉字单字没有上下文，
   OCR 置信度天然只有 0.3~0.5（实测「滚滚长江东逝水」全部 0.29~0.50）。
   一开始按英文的 0.6 去卡，中文切片被全部误杀，只剩整行比对。
   真正把关的是第 3 条；文本认错的切片会在 Python 侧因为余弦掉到
   0.5 以下被剔除，不会污染排序。

**同一个字出现两次只留一个**（「滚滚长江」）—— 重复切片等于给这个字投两票。

### 回归验证

| 案例 | 类型 | 旧 Top1 | 新 Top1 |
|---|---|---|---|
| FD-20261118-102207 | 中文，华文琥珀 | STHupo 0.9661 | STHupo 0.9671 ✓ |
| FD-20261118-145147 | 英文 URL | JhengHei Bold | HarmonyOS Medium ✓ |
| FD-20261111-114755 | 英文说明书 | Aptos 0.8574 | HarmonyOS Medium 0.8555（Aptos 掉出前五）|

### 附带改动

- `render_line` 渲染尺寸 64 → 96（见根因二），同时加了 `_pil_font`
  对象缓存：原来每次渲染都 `ImageFont.truetype` 重新读整个字体文件
  （中文字体 10~30MB，单次 8~10ms），切片比对要把渲染次数放大 5 倍，
  不缓存会到 10 秒以上。
- 诊断日志新增 `sliceFit`（形状吻合度），以后「字体不对」能一眼看出
  是形状判错、还是被字重/字宽修正翻盘。

### 没解决的部分

**相对百分比的显示仍然会让用户误判。** 0.9579 显示成 100%、
0.9340 显示成 97.5% —— 用户在两个都接近 100% 的情况下依然没有依据
判断该信哪个。这是展示层问题（相对归一化 vs 绝对相似度），
本次只修了排序，没动 UI。

---

## 阶段 2-③ 背景回归柔和、分类精简（2026-11-18 14:43，`style.css?v=40`）

两条反馈：**底部彩色背景太突兀**、**分类只留第一组**。

### 一、背景：只换形态，不还明度差

上一版为了让「静止时磨砂也成立」，把背景改成 118° 的**硬边斜向色带**
（每段过渡只有 0.8%），被 blur 后确实能看出「糊开了」，但相机视角看就是几道条纹，
太抢眼 —— 在一个看字体的工具里，背景本来就不该有存在感。

改回四团柔和的径向光斑 + 162° 淡渐变。**但基色没有一起回到 `#eceeff`**：
一旦和卡片同亮，玻璃立刻退回「白框」（这是 2-① 踩过的坑）。现在基色 `#e3e7fd` 左右，
比玻璃暗一档，柔和度和层次都保住。

结论：**玻璃的「透光」和「模糊」是两件事**。透光靠明度差 + 半透明，跟背景是否有
锐利边缘无关；模糊才是靠高频细节。砍掉色带等于只砍了模糊的可见度，透光不受影响。

### 二、分类：删掉筛选组

`index.html` 里 `.filters` 原本两组：分类（全部/中文/西文/衬线/无衬线/等宽/手写）
+ 筛选（用户级/系统级/未注册/残片/同名重复/内容重复）。筛选用得少、占两行、
在 380px 面板里挤压明显，按用户要求整组删除（含 `.filter-divider` 死规则）。

**JS 不用改**：`app.js` 的 chip 逻辑是 `querySelectorAll(".chip")` 通用遍历，
没有对 `data-key="scope|health|dup"` 的单独引用；`state.scope/health/dup` 恒为空，
请求里就不带这几个参数。卡片的「系统 / 未注册 / 残片 / 重复」badge 是**信息展示**，
不属于筛选入口，保留。

`.filter-group` 的 `flex: 0 0 100%` 保留 —— 7 个胶囊在 380px 下装不下，
「手写」仍然换到第二排（与设计稿一致），只是不再有第三、四排。

---

## 阶段 2-② 玻璃材质返工 + 常用区展开层级修复（2026-11-18 下午）

用户反馈两条：**常用区最后一张卡展开时被下面列表卡压住**、**卡片还是白底框没实现磨砂**。
两条都不是「微调参数」能解决的，各自有具体原因。版本 `style.css?v=39`。

### 一、展开卡被压住：两个叠在一起的原因

**原因 1：`.fav` 加了 `backdrop-filter` 就变成了堆叠上下文。**
`backdrop-filter` / `transform` / `filter` / `opacity<1` 都会创建堆叠上下文。
`.card.is-big` 的 `z-index: 18` 只在这个上下文**内部**比较，整个 `.fav` 的绘制顺序
又早于后面的主列表 → 展开的常用卡直接被列表卡盖住。修法：`.fav` 去掉 backdrop-filter，
要模糊由里面的卡片自己负责。

**原因 2：去掉之后还不够 —— 两层 z-index 撞在同一个数值上。**
常用区和主列表是独立容器，展开卡都是 18，浏览器退回**按 DOM 顺序**决胜，
主列表在后 → 还是它赢。修法：`#favGrid .card.is-big { z-index: 18 }`、
`#grid .card.is-big { z-index: 17 }`，错开一档，两级都仍然低于吸顶栏（19/20）。

两个原因必须**都**修，只改第一个的话现象几乎不变，很容易误判成「没改对」。

### 二、磨砂玻璃：磨砂感 = 背后有东西被糊掉

第一版失败在三处，缺一处就不成立：

| 问题 | 第一版 | 现在 |
|---|---|---|
| 背后没东西可模糊 | 平滑灰底，模糊前后一模一样 | 背景改成**边界略硬的斜向色带**（118°，0.8% 过渡），被 blur 掉后能看出「糊开了」 |
| 没明度差 | 背景 `#eceeff` 和卡片几乎同亮，半透明白叠上去没有任何对比 | 基色压到 `#dfe4ff`（暗一档），玻璃才浮得起来 |
| 砍掉了真模糊 | 为了滚动性能只在悬停时开，静止时靠半透明硬撑 | 卡片本身 `blur(16px) saturate(160%)`，回到真磨砂 |

另外 `--sheen` 的白色从 0.34 压到 0.24、卡片白度 0.56→0.40，否则白光把透色盖死。
`saturate` 给到 200% 会变成「彩色塑料」，160% 才像玻璃。

**诚实说明**：静止时「模糊」这条特征**肉眼不明显**，因为背景是平滑色带、没有字形这种
高频细节。最能看出磨砂的时刻是**悬停展开盖住相邻卡片**时 —— 下面那张卡的字被糊开、
只剩柔和色块。这是场景的物理限制（一个看字体的工具，背景不能放干扰内容），
不是没做。

`.fav` 底色同时从 0.5 压到 0.28：原来是「在背景上又铺一层白」，导致常用区的卡
永远比列表区白，看着还是白框。

### 三、验证方式的一个坑

`data/_analysis/preview-380.html` 用 `file://` 打开时，iframe 指向 `http://127.0.0.1:PORT`
是**跨源**，`contentDocument` 读不到，`#big` / `#bigfav` / `#detail` 这些模拟交互会静默失败
（表现为「脚本没执行，但也不报错」）。要验证交互必须把它复制到 `apps/web/` 下同源打开。
纯看图（不带 hash）用 `file://` 没问题。

Edge headless 如果复用同一个默认 profile，第二次截图会输出空白小图（8KB 左右）。
每次加独立 `--user-data-dir` 即可。

## 阶段 2-① 玻璃材质 + 悬浮（2026-11-18）

纯视觉改版第一步：全站卡片换成半透明磨砂玻璃，加悬浮感。版本 `style.css?v=33`。

### 三个必须写下来的判断

**1. 磨砂玻璃必须先有「可被模糊的东西」。**
原来背景是纯色 `#f6f6f7`，玻璃卡在上面只会显示成「白一点的方块」。
所以 `body::before` 加了一层 `position: fixed` 的彩色光斑（四团 radial-gradient，
透明度 0.11~0.26，紫/蓝/粉/青）。固定而不是随滚动，是为了让卡片滑过时光斑
相对移动 —— 透出的色温会变，「活」的玻璃感就来自这一点。

**2. 列表卡**不开**真 `backdrop-filter`。**
`backdrop-filter` 每个元素都要单独合成一层，字体列表是无限滚动的（PAGE=48，
能累积到几百张）。几十上百层同时模糊，在 CEP 的 Chromium 99 里滚动必然掉帧。
所以改成「伪玻璃」四件套：
半透明白（`--glass-2` 0.56）+ 斜向光泽（`--sheen`）+ 上沿 1px 高光（`--inset-hi`）
+ 负 spread 分层阴影（`--lift-1/2/3`，阴影只往外扩、不会在卡内发灰）。
卡片背后只有极淡的光斑、没有锐利内容，模糊与否肉眼分辨不出。

真模糊只给**数量可控**的元素：topbar / tabs / filters / 常用区 / 抽屉 / toast，
以及**悬停展开的那一张**（同一时刻只有 1 个，开销可忽略）。

**3. 看字形的地方不能透光。**
`.detail-preview`（字体详情大样张）、`.sim-glyph`（相似字体缩略图）、各种输入框
（`#search` / `.rec-line-input` / `.rec-paste-input`）用 `--glass-4`（0.93）或 0.82~0.86：
彩色光斑透上来会给笔画边缘染色、看着变粗，判断字体会失准。
玻璃质感靠亮边 + 内高光保留，只把「透光」这一项拿掉。

### 变量体系（改之前先看这段）

| 变量 | 用法 |
|---|---|
| `--glass-1..4` | 四级白，1 最透（大面积容器）、4 近实底（看字形、输入框） |
| `--glass-line` / `-2` | 亮边（主边框）/ 分隔线 |
| `--sheen` | 148° 斜向光泽，白不能超过 0.34 —— 第一版给 0.58 直接把光斑盖死 |
| `--inset-hi` | 上沿亮线 + 下沿反光，玻璃「厚度」的来源 |
| `--lift-1/2/3` | 三级悬浮阴影（负 spread） |
| `--blur-s/m/l` | 三档模糊，留给数量可控的元素 |

`--panel` 保留但指向 0.68 白 —— 它被 14 处当底色引用，改一处全站跟着玻璃化。

### 配套的布局调整

- `.grid` gap 6 → 10px（窄屏 5 → 8）：阴影需要缝才显形，贴着排会糊成一片
- 语义色块（低置信黄 / 倒置橙 / 重复米色 / 状态绿红）**只改透明度不换色相**，
  否则用户要重新学一遍颜色含义
- 顺手修：`.card-meta` 原本 `flex: none`，窄面板里「400 · 未分类 · 3 字重 · TTF」
  会顶穿卡片右边缘被硬切，改成可压缩 + 省略号

### 验证方法（这台机器上唯一可行的路子）

浏览器截图通道受 10 MiB 限制，屏幕是 3840×2160，怎么裁都超；用户当时还在
Illustrator 里干活，也不能去动他桌面。改用 **headless Edge + iframe 定宽**：

```
msedge.exe --headless=new --hide-scrollbars --force-device-scale-factor=2 \
  --window-size=420,900 --screenshot=out.png --virtual-time-budget=8000 \
  http://127.0.0.1:PORT/data/_analysis/preview-380.html#recover
```

`preview-380.html` 里 iframe 固定 380×860（CEP 侧边栏真实尺寸），hash 控制点哪个界面
（`#recover` / `#detail` / `#big` / `#favpick`）。注意 `--window-size` 在 `--headless=new`
下**不保证**就是截图视口 —— 直接截页面会出现右侧被切的假象，必须走 iframe。
排查横向溢出用 `probe-overflow.html`，它把 `scrollWidth` 和越界元素打在同一张图上。

## 阶段 1 定版备份（2026-11-18 14:22）

进入第 2 阶段 UI 升级前打的定版快照，**任何一步改坏了都从这里退**。

- 版本：`app.js?v=42` / `style.css?v=29` / 服务 2026-11-18T01:33
- 位置：`C:\Users\6\WorkBuddy\2026-11-09-14-23-57\fontdeck-backups\20261118-1420-phase1-final\`
- 内容：`fontdeck/` 源码快照（414 文件，不含 node_modules）、`com.fontdeck.panel/` CEP 扩展快照、
  `fontdeck-full.zip` 全量包（2246 条目 / 82.2 MB，含依赖与字体索引）、`RESTORE.md` 还原说明
- 已验证：六个关键文件 sha256 与项目一致；CEP 的 `host.jsx` / `index.html` / `boot.js` / `bridge.js`
  与 `apps/cep/` 完全一致；zip 通过 `testzip`，解压后 `app.js` 与 `host.jsx` 语法检查通过。
- 阶段 2 期间约定：改 UI 只碰 `apps/web/` 三个文件（升 `?v=` 后重开面板即生效），
  **不要同时改 `host.jsx`**，否则出问题分不清是前端还是 ExtendScript；不要动 `data/usage.json`。

## 行内分段：一行里多套样式分开识别与还原（2026-11-17）

用户要：同一句文本里字体/字号不同时，要分开识别、分开还原。

### 为什么不做「自动检测行内样式」

三条路都实测过，区分度不足，硬切必然误伤：

| 信号 | 单一样式稿的噪声 | 真实混合稿的信号 | 结论 |
|---|---|---|---|
| 字框高度（局部最大） | 最高 **22.6%** 跳变 | 1.5× 字号才 20~30% | 与噪声重叠 |
| 上下缘包络（分段中位数差） | 0.17~0.24×行高 | 基线变化 0.33 | 只能测基线 |
| 笔画宽度（平台比值） | 最高 **1.60** | Regular→Bold 1.67 | 与噪声重叠 |

根因是信息量：这批稿最小字号只有 3.7pt，笔画宽 **2px**，字重差异就是
±1px，与栅格化噪声同量级；整行渲染比对又会因字距漂移整体对不齐
（实测单一样式稿也出现大片"低分区"，其实是对齐失败）。

### 改成「按墨迹空隙拆分」（可控，100% 不切断笔画）

- `packages/ocr/worker.py` 新增 `split_line_gaps()`：给定行框和段数 n，
  在接近等分处找**真实空白列**下刀。切点选择用「**宽度主导 + 距离为辅**」——
  只按距离会切进单词（字母间也是全零列，实测把 `Welltop` 切成 `Wellt|op`），
  只按宽度会切到离目标很远的大空档。
- `packages/ocr/src/client.ts` 加 `splitLine()`；`cmd: "splitline"`。
- 新接口 `/api/recover/split-line`（png + box + n → 段框）与
  `/api/recover/ocr-lines`（png + boxes → 每段文本，直接走整行识别器）。
- 面板 v28 / CSS v17：单行识别结果下出现「2 段 / 3 段」按钮。拆开后每段
  一行：文本可改、字体可单独选、可点「取消分段」回到整行。
- 恢复：每段一个 item（自带 doc 和字体），复用 `fdRecoverApply`，**JSX 没改**。
- 诊断日志新增「行内分段：N 段 / 段i 文本 字体 置信度」。

### 实测

| 场景 | 结果 |
|---|---|
| 混合稿（Regular 56px + Bold 96px 拼接） | 段1 `Weight:` → Arial **Regular** 0.9465；段2 `BOLD MIXED` → Arial **Bold** 0.9778 |
| 三行英文稿行1 拆 2 段 | `Manufacturer: Guangzhou Welltop` / `Intelligent Appliance Co., Ltd`，两段字体都仍是 HarmonyOS/MiSans 一族 |
| 同稿拆 3 段 | `Manufacturer:` / `Guangzhou Welltop` / `Intelligent Appliance Co., Ltd`，全是完整词 |

### 边界

- **只支持单行**：多行稿请先用现有的「按行拆分」变成单行再拆段。
- 段数由用户给，系统不猜；拆开只是给了「按段独立比对字体」的能力，
  段内字体/文本仍可手动改。
- 倾斜稿（skew）下段的 doc 是线性换算的，未做逆旋转变换，这类稿暂不建议拆段。

## 180° 倒转稿：低置信度自检 + 失败显式告警（2026-11-12）

日志 `FD-20261112-100814` 一次报五个问题（少字 / 认错 / 字体不对 /
字号字距不对 / 位置不对）。看渲染图确认：**整块文字被旋转了 180°**，
翻正后是 `Forbidden to be used by children` / `Please keep away from water`。

| | OCR 平均 | 文字 |
|---|---|---|
| 原图（倒着） | 0.281 | `arem oy Kee daay asead` / `a an  airo` |
| 180° 翻正 | 0.933 | 两句完整英文 |

字体最高分只有 0.4398（正常稿 0.84~0.99）、字号自检 1.40、宽度闭环
`100.2 → 153.6pt`（差 -34.8%）—— 全是乱码文本的连带结果，不是四个独立 bug。
字号被 `墨迹高 × 1.4` 的上限卡住，整行模式 `n=1` 又不会用 tracking 补残差，
于是这个失败以前是**静默**的。

**按用户决定，旋转识别保持冻结，不做自动摆正。** 本轮做的是「识别失败要看得见」：

- `packages/ocr/worker.py` 新增 `cmd:"flipcheck"`：只在原图 OCR 平均 < 0.5 时，
  把渲染图 rot180、行框做中心对称逆变换 `[W-r, H-b, W-l, H-t]`、按 y 重排
  行序，重跑一次整行 OCR。翻正分 > 0.75 且高出 0.3 才判定 `likelyFlipped180`。
  `packages/ocr/src/client.ts` 加对应 `flipCheck()`。
- `/api/recover/geometry` 返回 `ocrAvg / flipAvg / likelyFlipped180 / flipText`，
  **不改动主链路任何识别结果**。正常稿（实测 0.93 / 0.925）不触发，零开销。
- 面板 v27 / CSS v16：倒转稿弹醒目提示，写明「先在 AI 里转正再重新识别」，
  并直接给出翻正读到的原文 + 一键填入（只保证文字内容，字体仍需转正后重识别）。
- 字体最高分 < 0.6 时标注「这批推荐不可信」，不再让相对百分比的 100% 骗人。
- 宽度闭环偏差 > 10% 从静默改成显式告警：恢复后状态栏一行 + 诊断日志一行。
- 诊断日志新增四段：`疑似整块旋转 180°`、`翻正后原文`、`最高相似度仅 …`、
  `宽度闭环未收敛 …`。
- 新增 `scripts/probe-flip180.py`（纯探针，留档）；回归脚本加第 6 个案例，
  断言倒转检出 + 翻正文本 + 正常稿不误判 + 字体分数确实低到该标不可信。

回归 **10/10 全绿**（4 基础接口 + 6 稿件）。历史 5 稿 Top1 全部保持：
MiSans Normal / Open Sans Medium / MiSans Regular / 华文琥珀 / HarmonyOS Sans。
俄语热态 2.7~5.2s，冷启动首次约 49s（ONNX 模型加载），不是性能回退。

**边界**：自动摆正仍不做。倒转稿的正解是「用户在 AI 里把稿子转正 →
重新识别」，这样恢复出来的文字方向和位置才与原稿一致；自动翻正反而会造成
「原稿倒着、恢复文字正着」的方向不一致。离散 180° 的自动翻正技术上可稳做，
但按用户「旋转识别不再扩展」的决定不做。

## OCR 错字污染字体比对：三个症状同一个根因（2026-11-11 12:10）

日志 `FD-20261111-114755`：用户同时报「字体不对 / 字号或字距不对 / 恢复后位置不对」。
一行 3.7pt 的英文 `Manufacturer: Guangzhou Welltop Intelligent Appliance Co., Ltd`，
推荐 Aptos Regular，识别置信度只有 **0.837**。

### 结论：三个症状同源

OCR 读错了三处（`Welltop→Weltop`、`Intelligent→Intlligent`、`Co., Ltd→Co, Ltd`）。
整行字体比对是**拿识别出的这句话去渲染每个候选字体**的，错字一改，
整行宽度和字形全变，排名跟着歪；字号又靠整行宽度闭环，字体一错，
字号/位置在视觉上就跟着偏。实测：

| 比对用的文本 | Top1 | Aptos 名次 |
|---|---|---|
| OCR 结果（含 3 处错字） | Aptos Regular 0.8574 | 1 |
| 用户原文（正确） | DM Sans 9pt Regular 0.9022 | 掉出前 8 |

而字号 / 位置 / 坐标换算**本身是对的**：墨迹高 3.31pt、字号 3.71pt，
`字号/墨迹高 = 1.12`（西文正常 0.9~1.3）；`originY = topY - ph` 是选区左下角，
`boxToDocPoint` 用 `originY + (pngH-box.b)/scale` 算墨迹底边，坐标系自洽。
所以不要去改 `fdRecoverApply` —— 改了会把正确的换算弄坏。

### 本轮改动

- **面板主动提示**（`app.js` v26 / `style.css` v15）：任一整行置信度 < 90% 时，
  显示醒目警示条「错字会把字体、字号、位置一起带偏，把原文粘到下面会自动重算」，
  置信度标签变色、粘贴框高亮。回填本来就调 `doMatchFont()` 重跑比对，
  只是这个入口太隐蔽、用户不知道为什么要用。
- **诊断日志加两条自检**（`apps/service/src/main.ts`）：
  `--- 字体 ---` 段新增「比对文本」，能分清推荐基于 OCR 还是用户原文；
  `--- 恢复 ---` 段新增「字号自检：墨迹高 X pt，字号/墨迹高 Y（正常 0.9~1.3）」，
  一眼分清是几何换算错还是字体选错连带。
- **修回归退化**：`stroke_weight` 曾被改成 `area×NORM_H/h²` 的 O(1) 近似，
  但插值 + 阈值化让缩放后的面积非线性变化，而原稿（4 倍几何）与候选
  （PIL 64px）缩放方向相反，字重误差被系统性带偏，三行英文稿的
  HarmonyOS Sans 被 Myriad Pro 顶掉。已恢复 resize 版；性能靠漏斗解决，
  不差这一次 resize。漏斗粗筛从 2 行改回 3 行（2 行会把正确答案筛掉）。
- **性能**：粗筛只渲染最长 3 行、只在精排算昂贵的字符级统计。
  俄语 18 行识别 43s → 11s，字体比对 24s → 9.5s；接口超时 30s → 180s。
- 回归脚本补齐字体断言（此前 121909 / 144316 / 145847 三例只验了行数和文本，
  漏掉过「MiSans → PT Sans Italic」的退化），并把斜体改成硬门槛：
  逐字符斜度 `slant`（正体 -0.013~0、斜体 0.062~0.090，阈值 0.035），
  因为整行重心拟合测不出逐字符倾斜。

### 已知边界（不是待修 bug）

- **3~4pt 的小字无法精确鉴定字体**：字形信息量不够。叠加图、整行比对、
  首词 IoU 三种手段给出的答案不收敛（DM Sans / Helvetica CE / HarmonyOS Sans
  都进过前列）。这类稿子的正解是「粘贴原文 + 手动指定字体」。
- 字体候选去重：同一款字体装两份（用户目录 + 系统目录）时按 PostScript 名
  只留 canonical 那份，避免占掉前 12 名里的两格。

## 字体比对重做：细体窄身稿推成粗斜体（2026-11-11）

用户报「字体不对」，日志 `FD-20261111-091907`：细体、窄身、正体的英文说明文字，推荐结果却是 **Franklin Gothic Heavy Italic**（粗斜体）。

### 根因（三层）

1. **渲染分辨率太低**：几何按 1pt = 1px 回传，一行 12pt 的说明文字只有 **12 像素高**，字形糊成黑块。OCR 因此出现 `outiook`（应为 outlook）、`reaa?` 这类幻觉，字体比对更是只能比「墨迹密度」。
2. **特征把字宽字重抹平**：`line_feature` 把整行**同时**拉到 1024×96（宽高各自拉伸）→ 候选字体的窄/宽被抹掉；再用**余弦**比密度向量 → 余弦对整体缩放不敏感 → 粗/细几乎不体现。结果所有候选挤在 0.84 附近，Top1 与 Top2 只差 **0.4%**，等于随机。
3. **粗筛漏掉正确答案**：只用「老分前 24」进精排，而正确答案（Arial，字宽比与原稿几乎一致）老分只有 0.8833，被直接滤掉 —— 用户在前六名里根本看不到它。

### 改了什么

| 改动 | 效果 |
|---|---|
| 几何渲染按面积自适应放大（≤20 万像素 → 4 倍，≤50 万 → 2 倍，更大 → 1 倍） | OCR 幻觉消失：`outiook`→`outlook`、`reaa?`→`?`；坐标同步放大，`scan.scale` 同步放大，文档坐标换算不用改 |
| 渲染改为**按轮廓包围盒局部绘制** | 4 倍分辨率下不再为每条轮廓分配整幅画布（18 行俄语稿原本要累计分配几十 GB）；**顺带把俄语长文识别从 46s 降到 4.6s** |
| 候选排序加**字宽 / 字重 / 倾斜一致性**核对 | 把「像不像」拆成三个可核对的量；**只做 15% 修正，形状证据（余弦）仍是主项** |
| 粗筛改三路并集：老分前 40 ∪ 字宽最近 60 ∪ 密度最近 60 | 正确答案不再被提前滤掉 |
| 推荐候选 6 → **12** 个 | 真身常排第 7~10 位，只给 6 个用户看不到 |
| 面板新增**「手动指定字体」搜索框** | 推荐只是「最相似」不是鉴定；输名字直接从本机 781 个 face 里挑（存显示名，AI 侧 `getByName` 能命中） |
| 诊断日志增加**行级几何**（字宽比 / 密度 / 倾角） | 下次报「字体不对」，一眼看出是字族、字重还是斜体的问题 |

### 踩过的坑（都留档了）

- **字宽特征一开始是错的**：切出来的「字符块」是列区间，高度仍是整行高，直接拿来算宽高比等于「块宽/行高」，精度全废（每块高度都等于行高）。必须再取一次**紧致 bbox**。
- **一致性权重不能高**：乘积会让「衬线斜体」这种形状明显不对、字宽却接近的候选顶掉正确答案；50% 权重会让 Sans Serif Collection 顶掉 HarmonyOS Sans。**叠图核对**（`scripts/compare-glyphs.py`）两次都证明老答案是对的，所以最终定成 15%。
- **整行 IoU 不可行**：字距差异会沿行累积错位，分数全掉到 0.2 且没有区分度；字符级 DP 对齐能救，但目前不作为主分。

### 结论（写给用户也写给自己）

这份稿子的**真身是 Arial**（叠图里红黑几乎完全重合）。字体识别本质是「最相似推荐」，不是鉴定；推荐永远可能偏，但**手动指定入口保证能选到正确的那个**。

### 工具

- `scripts/verify-release.py` — 5 份历史稿 + 4 个基础接口的回归，现在覆盖本案例（断言 `outlook.com` 必须在、不许有 `outiook`/`reaa`、Top1 不能是斜体或超粗）
- `scripts/compare-glyphs.py` — 生成「原稿 vs 候选字体」叠图（黑=原稿，红=候选），**判断真身最快的办法**
- `scripts/probe-hires.py` / `probe-weighted.py` / `probe-char.py` / `probe-alignmatch.py` / `probe-charmatch.py` — 分辨率与打分方案的对照实验留档

## 稳定版收尾：冻结旋转识别 + 全量回归（2026-11-10 18:30）

用户决定**不再继续做旋转 / 倾斜转曲文字识别**，现有能力够用，本轮只做完善，不扩新功能。

### 冻结项：倾斜摆正

- `worker.py::estimate_skew` / `rotate_geometry` 这套自动摆正**代码保留、不再投入研发**。它是上一轮的实验：PCA 估角 + 严格角度守卫（`|角|>=5°` 且轴比 `>=4` 且轮廓 `>=8`），合成旋转稿 0/±8/15/30/-20° 测过 3/3。
- **不按用户日常稿去调它，也不再补角度/竖排/实机坐标**。真实 Illustrator 旋转稿、`unrotateBox` 回写文档坐标都没实机验过，属于「不可依赖」的实验能力。
- 水平稿零影响已用回归证明：4 份历史原始轮廓全部判定 `skew=null`（不摆正）。
- 实验脚本 `scripts/probe-skew.py` / `verify-skew.py` 同步标注冻结；实验图归档到 `data/_archive/`。

### 一键回归（新增，最有用的收尾资产）

`python scripts/verify-release.py`，用 `data/feedback/FD-*.json` 里保存的**原始路径轮廓**回放，不需要 Illustrator、不动用户文档：

| 检查 | 基线 |
|---|---|
| 服务健康 / 字体索引 / 已安装台账 / 诊断日志 | 4 项全过 |
| 两行英文 `FD-121909` | 2 段行带、行首幻觉点已裁、文本逐行一致、MiSans Medium 0.9447 |
| 18 行俄语 `FD-144316` | 18 段、西里尔文本 + `engine=ru`、MiSans Regular 0.9821 |
| 装饰字 `FD-144828` | 2 段（不再粘成 1 行）、华文琥珀 0.9962 |
| 三行英文 `FD-145847` | 3 段、文本逐行一致、HarmonyOS Sans 0.9725 |

实测 **4/4 稿件 + 4/4 基础接口全部通过**。另外跑了 `scripts/test-jsx-split.js`（拆分 / 版本守卫，全部通过）与 `scripts/test-jsx-rebuild.js`（合并 / 恢复 / 字体名回退，全部通过），确认上一轮修好的拆分闪退防呆没被带坏。

注意前两份日志是「修好之前」存下来的（16 段 / 1 段、拉丁乱码），脚本按**修复后**的正确结果断言，别照抄日志里的旧数字当基线。长文耗时参考：俄语 18 行识别约 57s + 字体比对约 15s。

### 本轮改了什么

- **进度条不再干等**（`app.js?v=22` / `style.css?v=13`）：服务端「渲染 + 识别」是单次长请求，以前数字钉在 62% 不动，18 行俄语要等近一分钟，容易被当成卡死。现在等待期间按耗时渐近推进到 92%，文案显示「已用时 Ns（长文较慢）」，完成/失败都会收掉心跳；窄面板放不下时文字省略号，百分比始终可见。
- **启动器不再重复拉服务**（`launcher.pyw`）：启动前先直接探 `127.0.0.1:47615/api/health`，已有健康服务就静默跳过。以前每次开 AI 都会多起一个 Node、重扫 781 个字体再因 `EADDRINUSE` 退出，`service.log` 里一堆重复启动噪音。
- **调试图自动清理**：启动器在确认要起服务时，清掉超过 7 天且排在前 120 张之外的 `recover-debug-*` / `geom-*` / `scan-*` / `skew-*` 等临时图；诊断日志 `FD-*`、字体索引一律不碰。
- **实验图归档**：32 张 `skew-*` / `ui-*` / `crop-*` 等移到 `data/_archive/`，`data/feedback/` 13 份诊断日志原样保留。
- **未改 JSX**：不用重启 Illustrator，关掉面板再打开即可拿到新版前端；服务也没重启。

### 当前边界（详见 `docs/unverified.md`）

装饰字/艺术字的**文字内容** OCR 仍读不准（面板有「粘贴整句」回填兜底，字体推荐在文本正确后才可信）；日语/韩语/希腊语/阿拉伯语没有对应识别模型；拆分暂不保留颜色、字距、水平缩放；竖排、旋转稿不承诺。这些是已知边界，不是待修的 bug。

## 按行拆分导致 Illustrator 原生闪退（2026-11-10 17:55）

用户反馈「点击后整个软件直接闪退」。**这次不是 JS 报错** —— Windows 事件日志给了硬证据：

```
17:39:01  Application Error / 1000
出错应用程序：Illustrator.exe  29.6.0.207
出错模块：    ExtendScript.dll 4.5.6.1
异常代码：    0xc0000005   错误偏移 0x64c88   （随后 WER 报 BEX64）
```

`0xc0000005` 是原生内存访问违例。**JS 的 try/catch 完全挡不住，也不会留 JS 堆栈**，所以「加容错」没用，只能把可疑的宿主调用全部换掉。

### 为什么上一轮的"修复"会崩

上一版 `fdSplitTextLines` 读 `Line.visibleBounds` 必抛错，被内层 catch 吞掉 —— 也就是说**属性复制、建文本框、translate 这些代码从来没在真实 AI 里执行过**。修好第一行之后，整条路径第一次真正跑起来，里面全是没验证过的宿主调用：

| 调用 | 判断 |
|---|---|
| `a2[keys[k]] = a1[keys[k]]`（CharacterAttributes 上用**动态属性名**赋值） | 首要嫌疑，ExtendScript 宿主对象的属性分派最容易被这样打穿 |
| `merged.note = ...` / `src.note`（PageItem 宿主属性读写） | 未验证 |
| `src.textRange.paragraphAttributes`、`src.lines[q].contents` | 未验证 |
| `a1.fillColor` / `horizontalScale` 读出来直接赋给新框（可能取到无效值） | 未验证 |

### 处理

**保守重写**，只保留在真实 AI 里反复验证过的调用：`textFrames.add` / `kind` / `contents` / `characterAttributes.size` / `textFont = app.textFonts.getByName(...)` / `visibleBounds` / `translate` / `hidden`。字体改成「读字体名 → 按名字重新查」，不跨文本框传递宿主对象引用；颜色、字距、水平缩放**这轮不复制**（稳定优先）。区域文字自动折行的 `lines` fallback 也暂撤。

**精确位置改用纯 JS 全局变量** `fdMergeRowPositions` + `fdMergeFrameRef`，不碰 `note`；只有「当前对象正是上次合并产物且行数一致」才用，用完即清空 —— 顺带修掉「另一个恰好也是 3 行的文本框被套用上次坐标」的隐患。

**分步 trace**：`fdSplitTrace()` 每步同步写 `recover/split-trace.log`（open/write/close），原生崩溃时最后一行就是崩溃点。这段日志也已附进诊断报告，用户贴一份文本即可。

**版本防呆**：新增 `fdLayoutVersion()` 返回 `{"v":2}`；前端点「按行拆分」前先探一次，旧脚本直接拒绝并提示「请完全退出 AI 再重开（旧版会让 AI 闪退）」，避免用户没重开就再点一次再崩。

### 验证与遗留

JSX mock 测试 15 项全过（含版本守卫、独立框不误用合并坐标）、重建测试全过、端到端几何 3/3、诊断报告 trace 段生效。前端 `v21`，JSX 已同步扩展目录，**必须重开 AI**。

**如实说明**：为换稳定，拆出来的文本框这轮**不保留颜色、字距、水平缩放**，区域文字自动折行也暂不支持；精确位置只在「合并后立刻拆分」时生效，其余按行距推算。这些等确认不崩了再逐项加回 —— 每加一项都要用户实机验一次，别再一次性堆上去。

## 超粗装饰字 + 按行拆分没反应（2026-11-10 15:25）

两份日志一起复盘：`FD-20261110-144828`（备注「比较特殊的文字就很难识别」）、`FD-20261110-145847`（备注「合成段落之后，再按行拆分没反应」）。

### 1｜装饰字其实不是 OCR 不认识，是两行被粘成一行

日志 1 的渲染图是**两行超粗综艺体中文**（墨迹占比 0.4131，普通文字约 0.09），但 `bands：[[0,119]]` 只切出 1 段。y 投影里两行之间有 **12px 全白**（y=54~65），证据非常明确；核心带算法却按 `min_gap = med*0.5 = 22.5px` 把间距仅 13px 的两个核心带合并了。两行叠字喂给行识别器 → `奥斯吃疑控镜王柔袜*可能三十` 0.503；拿这个乱码去渲染候选字体 → Gabriola / Javanese / PT Sans 挤在 0.77~0.79 的噪声里。

**修法（`find_row_bands`）**：在合并判据里加一条硬约束 —— 相邻两段都够高（`>= med*0.6`，排除单行英文大写上伸部那种矮带），且中间有 `>= 4px` 连续全白，就**禁止合并**。全零行是「真的有行界」的硬证据，不该被启发式阈值盖掉。

实测 52 张历史渲染图：**只有超粗这一张从 1 段变 2 段**，其余 51 张（含俄语 18 行、三行英文、两行英文、单行中英）分段完全不变。用日志里保存的 30 条原始轮廓重放：

| | 修之前 | 修之后 |
|---|---|---|
| bands | 1 段 119px | 2 段 60+59px |
| 行1 | `奥斯吃疑控镜王柔袜*可能三十` 0.503 | `奥斯卡奖按错了开了拿出来可能三十` **0.883** |
| 行2 | —（被吞） | `多年吃现在拿出来卡死你两三次` **0.894** |
| 字体 | Gabriola 0.7892 | **华文琥珀 0.9962**，其后 HarmonyOS Black / MiSans Heavy / Bold |

对照实验也精确复现了日志：把日志里的乱码文本喂给现有比对函数，第一名就是 `Gabriola Regular 0.7892`。**字体不对又是识别错字的连带结果**，不是比对算法坏了。

### 2｜「按行拆分没反应」是 JSX 读了一个不存在的属性

`fdSplitTextLines` 旧版读 `TextFrame.lines[i].visibleBounds`。但 Illustrator 的 `Line` 是 **TextRange，不是 PageItem，没有 `visibleBounds`**。读它必抛错，被内层 `catch (e3)` 吞掉，`total` 保持 0，最终返回 `{"ok":false,"error":"没有拆出任何行"}` —— 一行灰字状态提示，用户自然觉得点了没反应。

新建 `scripts/test-jsx-split.js` 用 mock（故意不给 `Line` 几何）精确复现了这个返回，改完后 13 项断言全过。

**修法**：
- 主路径改为按 `src.contents` 的 `\r` 切行（合并按钮正是用 `\r` 拼的），不再碰 `Line` 几何
- 区域文字无硬换行但 `lines.length > 1` 时，退回 `lines[].contents`（try 包住，不影响主路径）
- 属性从 `src.textRange.characterAttributes` 取，**逐项独立 try**，一个属性失败不连累其余
- `fdMergeTexts` 把每行原始左下角写进 `merged.note`（`FDM|x,y;x,y;...`），拆分时优先精确还原；读不到或行数对不上就按整体框 + 行距推算。返回里带 `mode` 说明用了哪条路
- 前端 `runLayout` 加按钮 loading/禁用、状态栏改成功绿/失败红色块、AI 侧 `errors` 完整展示

### 3｜一个查证后没改的「问题」

无头截图里「按行拆分」按钮右侧看着被裁。注入测量脚本实测视口 **492px**（Edge headless 的 `--window-size=420` 与 DPR 换算不一致），超视口元素只有本来就 `translateX(100%)` 藏在屏外的详情抽屉；`.rec-actions` 用 `flex:1` 没有溢出。**是截图宽度小于视口造成的假象，产品 CSS 未动**。已在 `scripts/shot-ui.py` 加 `ui-layout-status.png` 便于以后核对色块。

**新增工具**：`scripts/verify-feedback.py`（传日志 ID，用 JSON 里的原始轮廓重放「渲染 → 分行 → OCR → 字体比对」全链路）、`scripts/test-jsx-split.js`、`shot-ui.py` 第三张图。

**版本**：前端 `app.js?v=20` / `style.css?v=12`；`host.jsx` 已同步到扩展目录，**这轮改了 JSX，需要完全退出 Illustrator 重开**。服务已用新 `worker.py` 重启。

## 俄语长文：换识别模型 + 修行分界 + 长文提速（2026-11-10 15:05）

日志 `FD-20261110-144316`：18 行俄语说明书，勾「字体不对、字号或字距不对、恢复后位置不对」，备注「俄语识别率有点低」。

**四个根因**
1. 默认 `ch_PP-OCRv3_rec` 字典只有中文+拉丁，西里尔字母根本不在表里 → 按字形凑成 `nPEAynPEAEHE！`，平均 0.72 却还挺「自信」。
2. 两处 64px 行带是两行叠字：短行（只有 `распыления.`）的 y 投影被 15% 阈值切成 1~2px 碎片，旧合并逻辑里 `(b-a) < med*0.4` 的**矮带无条件合并不看间距**，把隔了一整行的碎片吞进上一行。
3. 字体比对拿错误文本去渲染候选字体，于是一水儿 Black/Heavy（Alibaba Sans Black 0.7214），字号闭环跟着偏。
4. 16 行 × 779 字体 = 28.3s；344 个逐字框 OCR = 54.7s，而逐字校对区上一轮已隐藏。

**修法**
- 下载东斯拉夫语识别模型（`monkt/paddleocr-onnx` 的 `languages/eslav`，PP-OCRv5，7.9MB + 517 字符字典含 76 个西里尔字符），放 `packages/ocr/models/`，Apache-2.0，经 hf-mirror 落地。
- `rapidocr_onnxruntime 1.2.3` 不把 `rec_keys_path` 映射成识别器读的 `keys_path`（直接传会报 `character_dict_path should not be None`）；改成构造 `TextRecognizer` 替换 `engine.text_recognizer`。
- **自动语种切换**：整行平均分 < 0.86 时用俄语引擎重跑整篇，按「整篇平均分 + 西里尔占比」双门槛投票，不逐行挑选。实测中英文稿 0.909 / 0.934 仍是 `engine=zh`，没被接管。
- `find_row_bands` 去掉矮带无条件合并，只按间距合并。俄语稿 16→18 段全 29~37px；6 张历史图分段完全不变（含单行英文不被误切）。
- 长文（>=8 行）跳过逐字 OCR，位置框仍保留并标 `charOcrSkipped`；字体比对前后端都只取文字最长的 5~6 行。
- 诊断日志新增「识别引擎」「逐字 OCR 已跳过」，`lines[].engine` 随结果回传。

**实测重放**（用日志里保存的原始 678 条轮廓）
- 18 行全部读出俄语，平均置信度 **0.72 → 0.92**；仅 `аспыления` 少首字母 `р`、`100-230 С` 少度符号
- 字体 **MiSans Regular 0.9822**（原 Alibaba Sans Black 0.7214）
- 识别内部 **54.7s → 2.4s**（外层含渲染 13.8s），字体比对 **28.3s → 7.7s**
- 位置：x≈1239.2~1239.7 对齐，y 每行 -8pt 均匀；MiSans 反推最长行字号约 6.5pt
- 回归：端到端 3/3、三行英文 3/3、JSX 全过、中英文不被误判为俄语

新增 `scripts/verify-ru.py` 可一键重放这份日志。前端 `app.js?v=19`，**未改 JSX，不用重启 AI**。

## 界面精简三处 + 识别进度条（2026-11-10 14:20）

用户按三张截图提的：隐藏恢复页四块红框说明、识别时加进度条、分类栏改两排、详情「应用到选中的文字」上移。

- **隐藏红框内容**：`rec-line-hint` / `rec-font-label`（成功态）/ `rec-font-hint` / `rec-raw`（逐字校对折叠）/ `rec-note` 统一 `display:none !important`。**保留 DOM** —— `doRecoverApply` 与 `fillFromPastedText` 仍要读 `.rec-char input`。两个例外：字体比对进行中的 `.is-busy` 提示、`#recPasteHint`；比对失败改用 `.rec-font-error`，仍能报错。恢复成功不再往 `#recStatus` 写长文本，改用按钮「已恢复」2.4s 反馈，字体/字号/字距/行宽仍完整写进诊断日志。
- **进度条**：`#recProgress` 四个里程碑（8 连接 / 32 读路径 / 62 渲染识别 / 100 完成），条上叠流动光带 —— 服务端识别可能 10s+，静止数字会让人以为卡死；失败立即收起。**百分比紧跟阶段文字**，不用 `space-between`（窄面板会被裁到视口外）。
- **分类栏**：`.filters` 去掉 `overflow-x:auto` 改 `flex-wrap`，两组 `.filter-group` 各 `flex:0 0 100%`、组内自动换行，竖分隔线隐藏。无头 Edge 在 420px 与约 280px 两种 CSS 视口实测：都是两排，13 个标签全部可见、无裁切。
- **详情按钮**：`detail-actions` 从抽屉最底部移到字重列表之后（卸载按钮一起上移）；事件在 `innerHTML` 之后按 id 绑定，移位不影响。

前端 `style.css?v=11` / `app.js?v=18`。**本轮没改 JSX，不用重启 Illustrator**，关掉面板再打开即可。新增 `scripts/shot-ui.py`：无头 Edge 按窄面板宽度截图复验（临时把进度条显示成 62%，截完自动还原 index.html）。

## 诊断日志第一案：字体不对 + 字号不对（2026-11-10 12:30）

用户贴回 `FD-20261110-121909`（两行英文说明书，勾「字体不对、字号或字距不对」）。
日志功能第一次实战：不用截图、不用来回问，直接从 `data/feedback/*.json`
取出保存的原始 77 条轮廓重放现场。

**两个独立根因**

1. **字体塌成噪声**：整行 OCR 在第一行左侧 185px 空白上幻觉出 `"..."`，面板又
   只把第一行送去比对。多三个点让整行渲染整体错位，余弦从 0.95 掉到 0.83，
   Baloo 2 / Wide Latin / DIN Bold 混作一团（实验 A 精确复现日志）。
   去掉 `...` → 0.9478；第二行单独比 → MiSans 0.9790；**两行加权 → MiSans
   包揽前六 0.9447**。
2. **字号虚胖 2 倍**：`pipeline.ts` 把「给 OCR 用的全宽行带」直接当成行的墨迹框，
   `lines[].doc.w` 恒等于画布宽 248.7pt。真实第一行 200.75pt、第二行 131.5pt，
   第二行被放大 1.89 倍 → 15.99pt。用 MiSans 反推两行真实字号 **7.38 / 7.58pt**，
   与用户之前截图的 7.5pt 一致。

**修法**
- `pipeline.ts::inkBoxInBand()`：从每个轮廓的像素框按行带取并集，得到真实墨迹框；
  OCR 仍用全宽带（白边利于断句），`lines[].box/doc` 改用紧框。
- `trimHallucinatedDots()`：行首连续点 + 该行墨迹明显靠右时才删，顺带修掉 UI 里
  多出来的 `...`（用户没勾「文字识别错误」，但实际存在）。
- 字体比对改**多行加权**：`worker.py::compare_line_fonts` 收 `targets[]`，每行单独
  渲染比对、按墨迹面积加权；`client.ts` / match 路由 / 前端同步改，旧
  `lineText/lineBox` 格式保留兼容。
- `host.jsx` 字号上限从 `medW/0.75`（整行模式下等于没约束）改成 `medH*1.4`。
- 诊断日志新增「行墨迹框 [l,t,r,b] px」一行，下次字号不对一眼看得出。

**验证**（重放日志里的原始轮廓）
- 行1 `"When using the steam function, do not place your fingers"`（无 `...`），行2 完整
- 行宽 200.75 / 131.5pt，行高 8pt；字体 MiSans 包揽前六，耗时 2.5s
- 端到端 3/3、JSX mock 全过、三行英文 3/3、旧格式 match 兼容（华文新魏 0.9906）
- 前端 v17，JSX 已同步扩展目录，服务已重启

## 多行识别彻底失败 → 位图行分界；新增一键诊断日志（2026-11-10 12:15）

用户拿三行英文说明书实测：识别只出「行 1 / 10 个单元」，字体推荐变成「华文琥珀」、参比字「1 a 3 实 8」，整行结果区完全没出现。

**根因（两层）**：
1. `cluster.ts::groupRows` 用「行内所有框的并集」判重叠，行距紧时会**链式合并** —— 三行并成一行，切出 10 条贯穿上下的竖条框（debug 图直接可见）
2. 英文行距更紧时，上一行下伸字母（g/p/y）与下一行上伸字母在 y 投影上接起来，全零间隙只有 2~3px，**按像素找零带同样分不开**（实测返回 1 行）

**修法：让渲染端用位图直接算行分界**
- `worker.py::find_row_bands`：取 y 投影峰值 15% 以上的「核心墨迹带」，合并太矮/太近的带（单行英文的大写上伸部会单独成矮带，不合并就会误切两行），相邻核心带的中点即行分界，首尾补到画布边界
- 实测所有历史图：三行英文 → `[[0,40],[40,74],[74,114]]`，两行 → 2 段，单行中英文 → 1 段
- `bands` 随 `renderGeometry` 回传，geometry 路由塞进 `scan`；`clusterShapes` 新增 `rowBands` 强制分行，`pipeline` 用 bands 取整行图，不再靠字框合并猜行
- 三行整行识别：**3/3 全对**（0.903 / 0.940 / 0.899），`stats.rows` 也正确显示 3

**顺带修**：`assignRows` 保留空行使 `stats.rows` 等于行带数，但 `clusterShapes` 里 `row.reduce` 对空数组会抛错 —— 加 `if (row.length === 0) continue`。

**新增一键诊断日志**（用户主动提的需求：「选了问题就自动记录，我直接复制日志给你」）
- 面板结果区底部常驻入口；**识别彻底失败时 catch 里也会渲染一个最小结果区**，保证最需要反馈的时候有按钮
- 可多选问题类型（识别不出 / 少字多字 / 文字认错 / 字体不对 / 字号字距 / 恢复位置 / 其他）+ 可选备注
- 点「生成并复制日志」→ `POST /api/feedback/report` 落盘 `data/feedback/FD-*.json`（完整上下文）+ `FD-*.txt`（可读报告），并自动 `execCommand("copy")` 到剪贴板；失败则显示文本框手动复制
- 报告含：AI 版本 / 面板版本 / 服务版本、问题与备注、几何统计与 bands、聚类与逐字识别、每行整行识别文本与分数、字体候选、恢复后的字体/字号/字距/行宽、面板当前编辑内容、渲染图与标注图路径。约 37 行
- 上下文中转靠前端 `reportCtx`，在探活 / 取几何 / 识别 / 字体 / 恢复各阶段增量记录

**验证**：`scripts/verify-multiline-report.py` 一条龙通过（多行 3/3 + 日志 37 行）；端到端几何测试 3/3；JSX mock 19 项全过。

## 西文支持：整行识别 + 整行恢复 + 整行字体比对（2026-11-10 11:45）

用户拿英文稿实测：原文 `3. Fold the cord in the same way as it was first delivered in its packaging.`（MiSans Regular 7.5pt），恢复出来是 `3.FoldthieCOIrdinth.esameWw:...`（Gilroy Medium 7.3pt）—— 字母被并框、**空格全丢**、字体也不对。

**根因**：整套流程是按中文等宽网格设计的。西文 i/l/. 极窄、W/M 极宽，而且**空格转曲后没有任何轮廓**，按「一个字宽」贪心分组必然把 2~3 个字母塞进一个框，逐字 OCR 只能给出乱码；字体匹配的参比样本又依赖这些单字框，于是连带算错。

**决定性实验**：把整行图直接丢给 RapidOCR 的行识别器（不做方形补白，那会破坏宽高比、实测掉到 0.645 且乱码）：

| 稿子 | 整行识别 | 置信度 | 逐字识别 |
|---|---|---|---|
| 英文整句 | 100% 正确，含空格标点 | 0.925 | 乱码 |
| 「是的好吃你俩是你都爱喝的」 | 100% 正确 | 0.862 | 0.4~0.5 |
| 「滚滚长江东逝水」 | 100% 正确 | 0.817 | 0.4~0.5 |

**改动**：
1. `worker.py::recognize_lines` + `cmd:"line"`：按行取图直接整行识别，只做必要的深底反相与按高度缩放，取最高分
2. `pipeline.ts`：从聚类结果合并出「行框」，并行跑整行识别，结果带 `box` 和文档坐标一起返回
3. 面板：整行结果放主位（可直接编辑的 textarea），逐字框折叠成「逐字校对（英文不适用）」；粘贴原文时直接替换整行文本
4. 恢复：整行模式下每行一个 item（带 `row` 行号，`fdRecoverApply` 直接按行号分组，不再靠 y 容差猜），`n=1` 使字号走整行宽度闭环、tracking 不参与，英文词距完全交给字体本身
5. **字体匹配换成整行轮廓比对**：拿 OCR 认出的整句，用每个候选字体（PIL）渲染一遍，两边都按墨迹包围盒归一化成 64×12 分块密度向量再算余弦。整行形状包含字宽分布、词距、笔画粗细，区分度远高于单字。全库 681 face 约 0.75s（英文长句 2.5s，异步不挡 UI）
   - 实测英文：MiSans Normal 0.9569 / Regular 0.9547 / Light 0.9494 包揽前三，**Gilroy 掉出前十五**
   - 实测中文：华文新魏 0.9906，第二名 0.9013
   - 没有整行文本时仍回退到原来的单字密度向量匹配

**验证**：英文 12/12 无误、中文 12/12 与 7/7；端到端 `test-recover-geom.ts` 3/3；`test-jsx-rebuild.js` 19 项断言全过（新增整行英文用例：整句含空格完整保留、字体应用成功、整行宽度闭环命中）。

**遗留**：同族字重区分度低（Normal 0.9569 略高于 Regular 0.9547），下拉可换；旋转文字仍不支持。

## 第二次真实实测：识别多字 + 字号字距对不上（2026-11-10 11:20）

用户用「是的好吃你俩是你都爱喝的」（华文新魏 STXinwei）实测：字体推荐正确（华文新魏 100%），但恢复出来**多一个「唱」**，且**又小又松、笔画显细**。

**量测证据**（用户截图 + 本机渲染比对）：
- 原文墨迹高 76px / 墨迹密度 0.242；恢复结果 59px / 0.189 → **字号只有 78%**，但整行总宽几乎相同（957 vs 952px）
- 几何渲染图密度 0.239，本机 `STXINWEI.TTF` 用 PIL 渲染同句密度 0.226 → **轮廓渲染是忠实的，没有丢描边**；粗细差异是字号变小 + tracking 拉松的连带视觉，不是字体没应用

**1) 多字根因：上一轮「多策略取最高分」引入的回归**
写了 `scripts/probe-multichar.py` 把每个字四种视图的结果全打出来，实测「喝」框：
`standard=喝(0.42) / pad55=唱(0.30) / scale2x=喝(0.43) / raw=喝(0.40)`。
框一旦偏大 10~35%，还会冒出 `唱`、`':喝'`、`'i爱·'` 这类**多字符结果且分数更高（0.55~0.59）** —— 取最高分等于主动把错字选进来。多出来的「唱」就是这么来的。

**修法**：`worker.py::pick_best`
- **单字优先**：一个框就是一个字，只要有单字候选，多字符一律不参与竞争
- **按字投票**：四视图多数决，票数相同再比分数和。「喝」3:1 胜「唱」，比谁分高听谁的稳
- 全是多字符时提取**第一个汉字**（`':喝'`→`喝`、`'i爱·'`→`爱`），纯拉丁串保留并标 `multi` 交前端标黄

**2) 字号/字距根因：拿两个不对等的量相除**
旧代码 `attr.size *= medH / visibleBounds高`：`medH` 是墨迹高，`visibleBounds` 是含 ascender/descender 的行框高，字号必然系统性偏小；接着 tracking 又把整行硬拉回原宽，字距被撑松。

**修法**：改用**整行宽度闭环** —— 目标行宽来自真实轮廓（精确真值），让 AI 自己先渲染一次、量 `visibleBounds` 宽，按比例缩放字号；tracking 只补二次残差，正常情况下接近 0。用单字墨迹宽中位数做字号上界，避免原稿字距被手动拉大时字号虚胖。不依赖任何字体的经验系数。

**3) 附带**：字体名回退（PostScript 名查不到时试中文显示名，静默失败会悄悄退回默认字体）；`fdRecoverApply` 回传 `appliedFont` + `calib{size, tracking, targetW, actualW}`，前端状态栏直接显示「实际用上的字体 / 字号 / 字距」，下次对不上一眼能定位。

**验证**：
- 真实图「是的好吃你俩是你都爱喝的」12/12 全对、无多字；「滚滚长江东逝水」7/7
- `scripts/test-recover-geom.ts` 3/3，耗时 296–339ms（与改前持平）
- `scripts/test-jsx-rebuild.js` 15 项断言全过，新增字体名回退用例；校准结果 `size=35.14 / tracking=0 / 行宽 246→246`（旧算法是 `size=34.09 / tracking=36`）
- **真实 AI 里的字号闭环仍需用户重开后实测**：mock 的 `visibleBounds` 是理想模型，AI 实际返回值可能有偏差，已用 `calib.actualW` 留了诊断口

## 转曲恢复首次实测反馈：四个问题一次性修（2026-11-10 10:50）

桥通之后用户第一次真正跑通，反馈四件事：少字、字体推荐全是 0%、恢复出来是单字、合并后横排变竖排。逐个定位与修复：

**1) 字体推荐全 0% —— 确凿 bug**
`worker.py::encode_vector` 把 0–1 的浮点密度向量直接 `astype(np.uint8)`，小数全部截断成 0，返回 Node 的是 256 个零。`cosine(0, x)` 必然为 0。`fontMatch.ts` 本来就是按 `buf[i] / 255` 解码的，所以只需在 Python 侧先 ×255。小字图里个别块恰好是 1.0，让这个 bug 一直没暴露；真实转曲图字高 120px+ 就彻底归零。
修复后实测：原始分 0.85 / 相对 100%，端到端测试里黑体、宋体均精确命中第一名。

**2) 少字 / 错字**
原来的重试只在「识别返回空」时触发。实测「滚滚长江东逝水」七字**全都有结果**，分数只有 0.27–0.50 —— 低置信度的错字一个都不会被重试。改成多策略取最优：标准预处理 + 大留白(0.55) + 放大 2x + 不反相原图，低于 0.62 就全跑一遍并取最高分。修复后 7/7 全对，「水」0.27→0.48、「逝」0.37→0.50。
另在面板加了**整句粘贴**入口：OCR 再怎么调也可能漏字，粘贴原文一键回填各框（位置不变），字数与框数不符时明确告知差多少、提示可能是聚类把两字并成一框。

**3) 恢复出来是一堆单字**
`fdRecoverApply` 改为按 y 分组、每行建一个点文本框，行内直接拼接，用 `tracking` 把整行宽度拉回原稿宽度；字号按墨迹高一次校准。

**4) 合并后横排变竖排**
`fdMergeTexts` 原来把每个框的内容都用 `\r` 连接 —— 一行 7 个字变成 7 段，点文本每段从同一起点排，就成了竖列。改为先按 y 分组，行内直接拼接、只在行间用 `\r`。

**5) 顺带：服务会话结束就被杀**
`launcher.pyw` 只用了 `CREATE_NO_WINDOW`，子进程仍留在父进程的 Windows Job 里，宿主命令一结束就被连带清理（日志完全没有错误，只是探活突然不通）。补 `CREATE_BREAKAWAY_FROM_JOB`，失败则退回原标志。实测跨命令会话稳定驻留。

**6) 顺带：字体比对样本去重**
`pickSamples` 原来按面积取前 3，结果是「水 / 滚 / 滚」—— 同一个字投两票，实际只有 2 个独立样本。改为按字去重、样本数提到 5；候选从 5 个扩到 6 个。

**验证**（真实转曲图 + 合成字体轮廓）：
- `scripts/test-recover-geom.ts`：3/3 完全正确（订单编号/黑体、设计改变生活/雅黑、永和九年岁在癸丑/宋体）
- `scripts/test-jsx-rebuild.js`（新增）：mock Illustrator 对象在 Node 里真跑 host.jsx，13 项断言全过 —— 7 字合成 1 行、行宽 246 精确对齐、横排合并不产生换行、多行合并产生 2 行
- 真实图「滚滚长江东逝水」：7/7 全对

**重要流程坑**：`host.jsx` 改完后**忘了同步到扩展目录**，用户重开 AI 跑的仍是旧版。以后凡改 `apps/cep/` 下任何文件，必须 `cp` 到 `%APPDATA%/Adobe/CEP/extensions/com.fontdeck.panel/` 并 `cmp` 校验。

## 真正的根因：iframe 里的 CEP 桥不回话（2026-11-10 10:15）

上一轮改成几何回传后，界面还是卡。加了超时之后终于拿到确定结论：**`fdPingLite()` 这种只读 `app.version` 的函数，15 秒都不返回**。函数本身毫秒级，所以不是慢，是调用根本没到 Host。

**架构问题**：面板 UI 跑在 iframe 里（页面由本地服务 `http://127.0.0.1:47615` 提供，好处是改界面不用重装扩展）。而 CEP 的 `window.__adobe_cep__` 只在**顶层扩展页**真正绑定到 Host —— 在跨源 iframe 里这个对象**存在**（所以 `typeof !== "undefined"` 判断为真）、调用**也不抛错**，但回调永远不回来。

这解释了两个现象：

- 最早 `fdRecoverScan` 点了没反应 —— 当时以为是 `doc.exportFile` 卡住，其实连 JSX 都没执行
- 现在 `fdPingLite` 15 秒超时 —— 同上

**修法**：加一层 postMessage 桥。

```
iframe (app.js)  --postMessage--> 顶层 (bridge.js)  --evalScript--> Illustrator
                 <--postMessage--                    <--回调-------
```

- `apps/cep/js/bridge.js`：顶层页执行 JSX，把结果发回 `e.source`
- 来源校验用 `e.source === frame.contentWindow` 而不是 `event.origin`
  —— CEP 的 CEF 在 file:// 顶层页面下 origin 可能是 `file://` 也可能是空串，按 origin 过滤会把自己的消息挡掉
- `app.js` 的 `evalJsx` 分两条路：`window.parent === window` 直调，否则转交父窗口
- 「应用到选中的文字」原来也是直接摸 `__adobe_cep__`，同样一直是坏的，一并改走 `evalJsx`

**教训：CEP 里只要 UI 在 iframe 里，`__adobe_cep__` 的存在不等于能用。** 判断"桥通不通"只能靠一次真实的 evalScript 往返，不能靠 `typeof`。

## 转曲恢复改为「几何回传」（2026-11-10 09:30）

**症状**：面板点「识别选中的转曲文字」后，永久停在「正在读取选区、导出图片…」，按钮一直是灰的，没有任何报错。

**根因**：`fdRecoverScan` 里用 `doc.artboards.add()` + `doc.exportFile()` 临时加画板导出 PNG。导出期间 Illustrator 的 UI 线程被占住（大选区更久，也可能被模态状态挡住），CEP 的 `evalScript` 回调要等 JSX 执行完才回来 —— 于是一等不回。表现就是「完全没反应」，既不是慢、也不是报错。

**改法**：AI 侧不再导图片，只回传路径坐标，服务端自己画。

```
fdRecoverGeometry  遍历选区 → 每个轮廓的子路径 → 「每点 6 个数」的扁平点串
                   （锚点 + 进控制柄 + 出控制柄，已换算成像素、y 翻成向下）
        ↓ POST /api/recover/geometry
worker.py cmd:"render"   numpy + cv2.fillPoly 自己画，3 倍超采样再缩回做抗锯齿
                   → 顺手算出每个轮廓的**精确像素包围盒**（聚类要的真值）
        ↓
原来的 聚类 → 逐字裁剪 → RapidOCR 流程完全复用
```

顺带解决的三件事：

1. **不动用户文档**。原来的方案增删画板，虽然可撤销，但会在面板操作里改用户的画板列表；现在完全不碰。
2. **位置更准**。包围盒由矢量直接算，不再靠导出图反推。
3. **不写临时 PNG 也就没有白底/透明度设置的问题**（`ExportOptionsPNG24` 根本没有 `matte`/`matteColor` 属性，之前那两行是指给 GIF/JPEG 用的）。

**同时给 `evalJsx` 加了超时**（探活 6s / 取几何 30s）。以后再有类似卡死，界面会直接说明「Illustrator 没有在 N 秒内响应」，而不是干等。另外把 `EvalScript error`（脚本没加载）单独识别成「请完全退出 Illustrator 后重开」。

**踩坑**：超时加上之后第一次就误报了 —— 探活用的 `fdPing()` 里读了 `app.textFonts.length`。这个属性会为每个已安装字体实例化对象，本机 1104 个 face，光枚举就要好几秒，于是 6 秒超时被吃掉，界面报「AI 没有响应」，把「慢」当成了「死」。改用 `fdPingLite()`：只读 `app.version` 和 `app.documents.length`，毫秒级；顺带回传 `hasGeom` 用来判断面板加载的是不是新版脚本（旧版直接提示重开 AI，不用猜）。**教训：CEP 的探活函数绝不能碰 `app.textFonts`。**

**验证**：`scripts/test-recover-geom.ts` 用 fontkit 把真实字体轮廓合成成与 AI 回传同格式的数据，走完整 HTTP 链路 —— **3/3 句完全正确**（SimHei「订单编号」、MicrosoftYaHei「设计改变生活」、SimSun「永和九年岁在癸丑」），渲染出的位图笔画完整、闭合字空洞正确。

## 转曲文字恢复（2026-11-09 19:10）

把已经转曲的文字变回可编辑文本。和字醒同功能，但实现路径不同。

**核心判断：不做整行 OCR。**

字醒的做法是「整块区域 OCR（带检测框）→ 按识别结果对齐位置」。实测这条路在转曲场景不成立：

| 引擎 | 结果 |
|---|---|
| tesseract.js（纯 npm） | 「永和九年岁在癸丑」→「水和九年岁在奖丑」，逐字 53% |
| RapidOCR 整行（默认检测） | 短句全对，长句被切成重叠块，拼出「永和九年**九年**岁在癸丑」 |

调 `unclip_ratio` 1.6→4.0 只会更糟（「订单**丁单编单编**号编号2号2024」）。PaddleOCR 的 DB 检测器面对「单行、无上下文、字距均匀」的图会过度分割。

**但转曲文字根本不需要检测** —— 每个字本来就是独立矢量轮廓，位置是精确真值。所以改成：

```
AI 读每个轮廓的包围盒 → 服务端按字宽聚成字 → 每个字单独裁剪识别 → 位置用真值
```

逐字识别（关掉 `use_text_det` 直接用 `text_recognizer`）：**9/9 案例全对，6ms/字**。

技术栈：Node 服务 + 常驻 Python 子进程（RapidOCR，PaddleOCR 的 ONNX 版）。模型加载 0.88s，之后每字 6ms。协议是 stdin/stdout 一行一个 JSON。

**聚类是最容易错的一环。** 转曲后一个字可能是 1 个复合路径，也可能散成好几个独立路径（「三」= 三条线）。踩过的坑：

1. 一开始用「间隙阈值」判同字 → 失败。中文紧排字间距只有 0.1em，比「川」「三」字内的笔画间隙（0.15em）还小，按原理分不开。
2. 改用「一个字宽作上限贪心合并」→ 成立。中文等宽，一个字宽 ≈ 字高，加上下一块会不会超一个字宽就能判。
3. 字高不能按单框估 → 一个字被拆成上下两半时只有半个字高。必须用**行高（该行竖直并集高度）**。
4. 分行要留容差（0.15 倍粗估字高）→ 否则上下相接的两半会被分成两行。

**图像增强**（Python 侧）：
- 深底白字反相 —— 判据不能用边缘像素（裁剪框就是墨迹框，四条边必然压在笔画上，会全判成深底导致整段识别为空）。改用 Otsu 双峰 + 暗像素占比 > 62%。
- 补到接近方形 —— 「一」「丨」宽高比太极端，识别器 resize 后几乎没信息。
- 识别为空时加大留白重试 —— 救回了「价格：128.00元」里的全角冒号。

**坐标换算**：图片 y 向下、AI 文档 y 向上。`x = originX + px/scale`，`y = originY + (pngH - py)/scale`。这块极易出错 —— 我在测试脚本里把基线偏移写成 `descent` 而不是 `ascent`，整排框偏上、只套住字的上半截，表现是识别结果大面积为空。

## 字体匹配（同 19:10）

反推原稿用的字体，接的是完整闭环。

和「相似度推荐」共用一套 256 维密度向量，方向相反：相似度是「已知字体找像它的」，匹配是「已知字形找是哪个字体渲染的」。

**只比 2-3 个代表字**，不是每个字都比。打开一个中文字体要 20-40ms，101 个中文字体全比一轮 1.5-2.5 秒。同一段文字字体必然相同，取墨迹面积最大的几个字投票就够。

**归一化必须两边完全一致**：Python 侧和 Node 侧都要「按墨迹包围盒缩放到 60×60、居中放进 64×64」。一开始 Python 铺满 64×64、Node 留 2px 边距，2px 的错位让余弦分数被系统性压低，排序还会被噪声带偏。

实测（5 个案例，101 个中文字体）：
- 家族命中 **4/5**：宋体✓ 黑体✓ 等线✓ 华文楷体✓
- 微软雅黑被阿里巴巴普惠体以 4% 之差排到第 3 —— 两款本来就是极像的现代黑体，这属于本质困难不是 bug
- 归一化后前端显示 100% / 96% / 92%，原始余弦只有 25-50%（抗锯齿渲染 vs 直接栅格化的固有差异）

## 合并 / 拆分（同 19:10）

`fdMergeTexts` / `fdSplitTextLines`，纯 ExtendScript，不涉及 OCR。
合并按阅读顺序排序后用换行连接；拆分逐行建 pointText 并复制字号/字体/颜色/字距/横向缩放。
两者都把原对象隐藏保留，随时可撤销。

## 当前状态（2026-11-09 17:10）

**字体预览、搜索筛选、安装、卸载、AI 内换字体、字形相似度、家族归一化都能用了。**

| 项 | 数值 |
|---|---|
| 扫描文件 / 解析 face | 745 / **781** |
| 家族 | **315**（归键归一化前是 327） |
| 进列表的 face | 774（781 − 2 无 PostScript 名 − 5 折叠的重复副本） |
| 参与相似度计算 | 497（CJK 99 / 西文 398） |
| 内容重复（逐字节相同） | 5 组 / 10 个 face |
| 索引构建耗时 | 扫描 1.5s · 相似度 28s · 邻居表 0.5s |

**唯一成熟度短板**：分类准确度。「未分类」占比仍高（Raleway 这种典型的几何无衬线也判不出来），中文字体里 `等线` 被判成手写体。这是 `OS/2.sFamilyClass` 不可靠 + 名称关键词覆盖不足导致的，属于可改进项，不影响主流程。

**启动方式已做成"像纯插件一样"**：AI 启动 → 面板自动出现（`AutoVisible`）→ 面板发现服务没在 → 用 CEP 内置 Node 静默拉起启动器 → 用户看不到任何窗口。服务空闲 30 分钟自动退出，不常驻占内存。

**自动弹窗路径已彻底删除**。早期版本在静默启动失败时会自动调用 `start-service.cmd`，那条路会用 `start /min` 在任务栏留一个 node 控制台窗口——而那个窗口就是服务本体，不会自己退，用户会以为卡住了。

**根因（2026-11-09 16:00 定位）**：直接从 CEP Node `spawn(node.exe, {detached:true, windowsHide:true})` **仍会出窗口**。libuv 里 `DETACHED_PROCESS` 与 `CREATE_NO_WINDOW` 冲突，`detached` 生效后 node 作为控制台程序被 Windows Terminal 接管，窗口留下且不会自己关。

**解法**：加一层 GUI 子系统启动器 `launcher.pyw`，由 `pythonw.exe` 运行（它本身没有控制台），内部用 `CREATE_NO_WINDOW` 拉起 node，随即退出。全链路不产生任何窗口。面板、bat、ExtendScript 三条入口全部改为走这个启动器。

**实测证据**：新服务进程 `MainWindowHandle = 0`（无窗口），`/api/health` 正常返回。

**加了自愈**：面板每 60 秒探活，服务中途掉了就悄悄重拉并刷新界面（最多 5 次，防死循环）。

之前"必须双击 bat"的设计缺陷已修掉。Electron 打包（约 100MB）也因此不再必要。

## 字形相似度引擎（P0，2026-11-09 16:45）

从「字醒」那套 AIP 方案里借思路做的能力：给字体找「长得像」的邻居。

**算法演进（三次调整，每次都有实测数据支撑）**

| 版本 | 做法 | 结果 | 结论 |
|---|---|---|---|
| 1 | 32×32 位图 IoU | 同款不同字重只有 0.574，异款反而 0.826 | 字重敏感度盖过设计差异，废弃 |
| 2 | 膨胀/腐蚀归一化笔画后 IoU | 32×32 上形态学操作破坏字形，分数更低 | 分辨率不够，废弃 |
| 3 | 64×64 位图 → 16×16 密度向量 → 余弦 | 同族/跨族间隔 +0.198 | **采用** |

余弦相似度对整体线性缩放天然不敏感（B = k·A 时 cos = 1），笔画粗细变化几乎不影响分数，而字形结构差异保留在密度分布里。

**性能坑**：`@resvg/resvg-js` 每次渲染 746ms（每次重建渲染上下文），781 字体 × 4 字要 39 分钟。改成自写扫描线填充（even-odd），单字形约 0.1ms，全量构建 28 秒。反正最后要二值化，不需要抗锯齿。

**重复检测换判据**：字形指纹会误报——微软那批 `LeelawadeeUI / NirmalaUI / SegoeUI` 共享拉丁字形，被判成同款。改用**文件 SHA-256**，「同一份数据」的严格定义，不会错。字形指纹降为辅助参考。

**能力边界（实测）**
- 能判断「是不是同类字体」：同族 vs 跨族间隔 +0.198
- 判断不了「同一款字体的不同字重」：间隔只有 0.014。Regular 和 Bold 的笔画粗细差一倍，结构差异比两款不同黑体还大，这是本质困难
- 「重复检测」用文件哈希解决，不靠相似度

**输出**
- `data/similarity.json` 960 KB：497 个字体的密度向量（base64）+ top-8 邻居 + 文件哈希
- `data/similarity-demo.html`：可视化验证页
- 实测推荐质量：宋体→新宋体 1.000 / 思源宋体 0.895 / 华文宋体 0.887；楷体→华文楷体 0.941；等线→等线粗体 0.944 / 华文细黑 0.913

**数据发现**：781 个 face 里只有 101 个含常用汉字（53 个家族）。`SimSun-ExtB`、`Malgun Gothic` 这类没有「永国人"的不参与，属于正确排除。参与相似度计算的 497 个中，CJK 99 / 西文 398。

## 接进 UI（A，2026-11-09 17:05）

相似度不再只是验证页，已经进产品：

- **详情抽屉「看起来相近的字体」**：每个字体列出 6 个不同家族里最像的，带自己的字形预览 + 进度条 + 百分比，点一下跳过去
- **「内容重复」筛选**：`dup=hash`，只列文件逐字节相同的；原来的 `dup=1` 改名「同名重复」
- **详情页重复提示**：黄色块写明「磁盘上有 N 份一模一样的文件」，列出另一份的文件名和层级（用户级/系统级），可点击跳转
- **字重行徽章区分**：「同名」（PostScript 名撞车）vs「双份」（磁盘上有相同的另一份文件）
- **深链 `#font=<id>`**：详情可刷新、可分享

**关键修正**：邻居必须排除同家族并去重到家族级。Montserrat 一款有 29 个 face，不排除的话它的 top-8 全是自己的字重，而自己的字重已经在详情页的「字重列表」里，再推荐一遍毫无意义。改成「另外 8 个家族里最像的」之后，宋体→新宋体/思源宋体/华文宋体，雅黑→雅黑UI/普惠体/MiSans，全部正确。

**服务端零计算**：`scripts/build-neighbors.ts` 产出 `data/neighbors.json`（195 KB），只有 top-8 邻居 + 文件哈希 + 重复分组。服务端读到内存后查表，不碰 1MB 的密度向量。

**副作用处理**：同一款字体同时装在系统目录和用户目录时，字重列表会多出一倍且两行显示完全相同。加载重复表后把每组只留一个代表（字形多的优先），多余的从列表里略去但仍在「内容重复」提示里可达。781 → 774 进列表（另 2 个是没有 PostScript 名的残片）。

## 家族归一化（B，2026-11-09 17:00）

原来的归键是 `familyZh || family` 小写，会把同一款拆成几户。改成「按 token 归一化英文家族名」。

**先量化再动手**：写了两个诊断脚本（`eval-family-key.ts` / `diag-family-split.ts`），对比四套规则的影响。结论是激进合并（去掉 sc/tc/hk/ui/vf 等地区与载体后缀）会把 `Wingdings 1/2/3`、`YaHei` 与 `YaHei UI`、`Nirmala UI` 与 `Nirmala Text` 这些**本来就该分开**的家族硬塞到一起——Illustrator 自己的字体菜单就是分开列的，合并了用户在面板里找到的家族在 AI 里又是另一个名字。

**采用的规则**（`packages/font-core/src/family.ts`）：

- 按分隔符 + 驼峰边界切 token：`NimbusSans` 与 `Nimbus Sans` 都得 `["Nimbus","Sans"]`，而 `Arimo` 保持单 token
- 只去末尾的款式词（Regular/Bold/Light/Medium/Book/Heavy/Thin…）
- 末尾纯数字：两位数直接去（`Avenir 65`），一位数只在已去掉款式词后才去（`Avenir 45 Book` 去掉，`Wingdings 2` 保留，否则 1/2/3 会被合并）
- 至少保留 1 个 token

**为什么不能按字符串末尾直接切**：第一版就是那么写的，结果 `Arimo` 因为末尾 `mo` 恰好是澳门地区代码被切成 `ari`。必须按 token。

**结果**：327 → 315 家族，**合并 10 组、拆分 0 组**（拆分 0 意味着不会把现有家族打散）。10 组逐条核过：`Avenir 45 Book`/`Avenir 65` 归回 Avenir（Adobe 的数字命名）、`Source Han Sans CN Bold` 归回本体（那个 face 的 subfamily 明明是「常规」，family 里却带着 Bold，是字体文件本身的数据损坏）、`思源宋体 CN` 与 `Source Han Serif CN` 跨语言合并。`Arimo`/`Wingdings`/`YaHei UI` 全部安全。

**撞名处理**：合并后 `Franklin Gothic Book/Heavy/Medium` 三个家族的 subfamily 都叫 `Regular`，列出来是三行一模一样的。加了 `variantLabels()`，撞名时把家族名里被去掉的款式词补回来（`Book Regular` / `Heavy Regular`）。

## 实测数据

**AI 兼容性（P0-A，GO）**
- Illustrator 2025 29.6，CEP 12（`CEPHtmlEngine.exe` 12.1.0）
- 用户级字体可见率 **96.8%**（305/315），系统级基准 95.3%
- 结论：装到 `%LOCALAPPDATA%\Microsoft\Windows\Fonts` + 写 HKCU 即可，不需要管理员

**系统调用（P0-D）**
- koffi 3.3.7 可加载，读 HKCU 字体项 311 条（与 PowerShell 一致）
- `AddFontResourceW` 可临时挂载字体并撤销
- 注册表可写可删

**字体索引（P1）**
- 745 个文件 → **781 个 face / 327 个家族**
- 用户级 331 / 系统级 450
- 未注册 7、疑似残片 5、重复 50 组、僵尸注册项 0
- 全量索引 **1.5 秒**，家族分组 20ms

**预览渲染（P2）**
- SVG 轮廓提取成功率 **98.3%**（768/781），平均 7ms/个，单张 2–5KB
- 13 个失败：网页字体碎片、图标字体、残缺文件

**CEP 面板（P0-B / P5）**
- 面板已装到 `%APPDATA%\Adobe\CEP\extensions\com.fontdeck.panel`
- `__adobe_cep__` 注入成功，宿主 ILST 29.6.0，读到 1104 个字体（与探针一致）
- 壳页探活本地服务 → iframe 加载完整 UI，已验证

**安装 / 卸载（P4）**
- 全流程自检通过：安装 → 注册表写入 → 台账 → 卸载 → 文件移入备份 → 还原 → 二次卸载
- 测试后 HKCU 字体项回到 **311 条**，与测试前完全一致，无残留
- 查重生效：装已存在的同名字体会被拒绝

## 安装 / 卸载的设计约束

装字体是这套工具里唯一会动系统状态的操作，所以设了三道闸：

1. **只写用户级**：文件落到 `%LOCALAPPDATA%\Microsoft\Windows\Fonts`，注册表只写 HKCU。不碰 `C:\Windows\Fonts`，不需要管理员。
2. **只卸自己装的**：卸载前必须能在台账（`%LOCALAPPDATA%\FontDeck\installed.json`）里找到这条记录，并且文件路径必须位于用户字体目录内。系统字体一律只读。
3. **卸载不真删**：文件移到 `%LOCALAPPDATA%\FontDeck\backup\`，可还原。

另外两个防御：写入注册表中途失败会回滚（删掉已写的值 + 删掉复制过去的文件）；注册名已被别的字体占用时直接拒绝，避免把系统字体顶掉。

## 踩过的坑（都记在这，别再犯）

### CEP 相关
1. **`host.jsx` 里不能写 `#target illustrator`**。这是 ExtendScript Toolkit 的预处理指令，CEP 加载 ScriptPath 时会解析失败，**连带整个 `window.__adobe_cep__` 都不注入**——表现是面板能显示但点什么都没反应。
2. 未签名扩展需 `HKCU\SOFTWARE\Adobe\CSXS.11/12/13` 的 `PlayerDebugMode="1"`。
3. manifest 对齐可工作的第三方插件：`ExtensionBundleVersion="1.0"`（两段）、`RequiredRuntime CSXS 6.0`（最低版本）、`Host Version="17.0"`（单值，非区间）、补 `<ExtensionData>` 段。
4. CEP 扩展只在 AI 启动时扫描，改完必须重启 AI。
5. **CEP 12 仍支持 Node.js 集成**（内置 Node 17.7.1 / Node-WebKit 0.62.1）。manifest 里写 `--enable-nodejs`，`window.cep_node.require` 即可用；`--mixed-context` 是可选（只影响是否与页面共享上下文）。据此面板可以自己 `<spawn>` 出外部进程，**不需要用户手动开任何窗口**。
6. **不要用 VBS 做隐藏启动**：`wscript.exe` 属于 Windows LOLBin，被企业安全策略直接拦。用 CEP Node 的 `spawn(..., { windowsHide: true, detached: true })` + `unref()` 更干净，实测父进程退出后子进程存活。
7. **spawn 必须重定向 stdio 到日志文件**。`stdio: "ignore"` 时服务起不来完全无迹可查，`detached` 又看不到控制台。写到 `data\service.log`。
8. **不要把"备用启动"写成自动兜底**。静默通道失败时自动调 `cmd`/`bat` 会留下一个控制台窗口，而窗口就是服务本体、不会自己退，用户体感是"卡住了一个黑窗口"。备用方式必须由用户主动点击触发。
9. **`start /min` 不等于无窗口**。它只是把窗口最小化到任务栏，依然可见。
10. **`spawn(node.exe, {detached: true, windowsHide: true})` 在 Windows 上不可靠**。libuv 中 `DETACHED_PROCESS` 与 `CREATE_NO_WINDOW` 互斥，detached 生效后子进程仍可能被 Windows Terminal 接管并显示窗口。**要启动控制台程序且完全无窗口，必须经由 GUI 子系统程序（`pythonw.exe` 之类）再用 `CREATE_NO_WINDOW` 拉起。**
11. 验证"进程是否有窗口"的可靠办法：`Get-Process -Id X).MainWindowHandle`，为 `0` 即无窗口。比看截图可靠。

### 渲染相关
5. **字形坐标不能乘 scale**。`x` 必须在字体单位空间累加，缩放只在外层 `<g>` 做一次，否则字形全挤成一坨。
6. **必须用 `preferredFamily` 而不是 `familyName`**。后者带字重后缀（"Alibaba PuHuiTi R"），一个家族会被拆成几十个。
7. **长名字体会画到画布外**，需要 `autoFit` 按宽度反推字号。
8. **`OS/2.sFamilyClass` 不可靠**（Malgun Gothic 被填成 script）。字体名关键词优先，OS/2 和 PANOSE 兜底。
9. **`loading="lazy"` 在 CEP 的 iframe 里不触发**，卡片会一直空着。分页已控制请求量，直接去掉。
10. **`drawer` 用 `translateX(100%)` 藏到右边界外，会把文档宽度撑大**，把顶栏右侧的按钮推出视口。`html, body` 必须 `overflow-x: hidden`。

### 工具坑（不是产品问题，但浪费过时间）
11. **Edge 无头截图受系统 125% 缩放影响**。传 `--window-size=420` 时实际视口是 510 CSS px，截图按 420 裁，右边内容会被切掉，看起来像"元素没渲染"。验证布局要用 `--dump-dom` 量 `getBoundingClientRect()`，别只看截图。

### 数据相关
12. 注册表值有**完整路径**与**纯文件名**两种写法。
13. 路径**正反斜杠混用**：`C:/Users/6/.../Fonts\DejaVuSans.ttf`。
14. 大小写不统一。
15. `.fon` 是 16 位 NE 可执行文件里的位图字体，不可解析；`.CompositeFont` 是 WPF 的 XAML 配置，根本不是字体。
16. **文件哈希必须按 face 算，不能按文件算**。`.ttc` 一个文件装十几个 face（Avenir 那个装了 12 个），按文件哈希会把它们全判成「互相重复」——23 组虚报，真实只有 5 组。key 要带上集合索引。
17. **字体家族名里会带着字重后缀**，而且和 subfamily 矛盾：`Source Han Sans CN Bold` 这个 face 的 subfamily 明明是「常规」。这是字体文件本身的数据损坏，不是解析错。
18. **同款字体可能同时装在系统目录和用户目录**（Raleway、Malgun Gothic 都是），不是索引重复，是真占了两份磁盘。

## 目录

```
fontdeck/
├─ 启动FontDeck.bat             # 浏览器入口：手动起服务（纯 ASCII）
├─ launcher.pyw                 # 无窗口启动器（pythonw 跑，GUI 子系统本身没有控制台）
├─ apps/
│  ├─ service/src/main.ts       # 本地服务：索引查询 / SVG 预览 / 静态托管
│  ├─ web/                      # 前端（原生 JS，无构建）
│  │  ├─ index.html
│  │  ├─ style.css
│  │  └─ app.js
│  └─ cep/                      # CEP 面板壳
│     ├─ index.html             # 加载态 + iframe
│     ├─ js/boot.js             # 探活 → 静默拉起服务 → 轮询 → 加载 UI
│     ├─ js/CSInterface.js
│     └─ host/host.jsx          # ExtendScript：换字体、读文档字体
├─ packages/font-core/src/
│  ├─ types.ts                  # 数据模型
│  ├─ registry.ts               # koffi 读 HKCU/HKLM
│  ├─ parse.ts                  # fontkit 解析 + 分类
│  ├─ scan.ts                   # 扫描、去重、健康判定
│  ├─ family.ts                 # 家族归键（token 归一化，只去款式词）
│  ├─ similarity.ts             # 字形 → 密度向量 → 余弦；自写扫描线栅格化
│  └─ preview.ts                # 文字 → SVG 轮廓 + LRU
├─ packages/win-font/src/
│  ├─ win32.ts                  # koffi 写注册表 / AddFontResource / 广播
│  └─ installer.ts              # 安装、卸载、还原、台账
├─ scripts/                     # 索引构建、邻居表、demo、P0 探针、安装自检
│  ├─ build-index.ts            # → data/index.json
│  ├─ build-similarity.ts       # → data/similarity.json（密度向量，重算用）
│  ├─ build-neighbors.ts        # → data/neighbors.json（服务端直读的 top-8 + 哈希）
│  ├─ eval-family-key.ts        # 归键规则影响量化
│  ├─ diff-family-grouping.ts   # 新旧分组逐条对比
│  └─ verify-release.py         # 稳定版回归：历史日志原始轮廓回放，不需 Illustrator
└─ data/
   ├─ index.json                # 781 face
   ├─ similarity.json           # 960 KB，密度向量 + 指纹
   ├─ neighbors.json            # 195 KB，top-8 邻居 + 文件哈希 + 重复组
   └─ demo.html                 # 静态预览（最初的原型）
```

## API

| 路径 | 说明 |
|---|---|
| `GET /api/health` | 探活 |
| `GET /api/stats` | 统计 |
| `GET /api/families` | 家族列表（分页、筛选、搜索） |
| `GET /api/fonts` | face 列表 |
| `GET /api/fonts/:id` | 单个 face 详情 + 同家族字重 |
| `GET /api/fonts/:id/preview.svg` | SVG 轮廓预览 |
| `GET /api/installed` | 安装台账 |
| `POST /api/install` | 按本地路径安装（CEP 文件对话框） |
| `POST /api/install-raw` | 直接上传二进制安装（浏览器拖拽） |
| `POST /api/uninstall` | 卸载（移入备份） |
| `POST /api/restore` | 从备份还原 |
| `POST /api/recover/geometry` | 转曲恢复主入口：收 AI 回传的原始路径几何 → 服务端渲染 → 分行 → 整行 OCR（自动语种切换） |
| `POST /api/recover/recognize` | 转曲恢复：聚类 + 逐字识别，入参是 AI 侧 fdRecoverScan 的返回 |
| `POST /api/recover/match` | 转曲恢复：反推原稿字体，返回归一化后的候选列表 |
| `POST /api/feedback/report` | 一键诊断日志，落盘 `data/feedback/FD-*.json` + `.txt` |
| `POST /api/usage/hit` | 常用字体打点（打开详情 1 / 恢复里被采用 2 / 应用到选区 3） |
| `GET /api/usage/top` | 常用字体家族榜，`items[].psList` 是该家族全部 ps 名（整族删除用） |
| `POST /api/usage/remove` | 从常用里整族移除，返回被删的 `{key:{n,t}}` 供撤销 |
| `POST /api/usage/restore` | 撤销移除，原样写回计数 |

筛选参数：`q` / `cat` / `lang` / `scope` / `health` / `dup` / `offset` / `limit`

`dup` 有两个取值：`1` 同名重复（PostScript 名撞车）、`hash` 文件内容逐字节相同。

`GET /api/fonts/:id` 除字体本身外还返回：
- `siblings`：同家族字重，每条带 `label`（撞名时已加前缀区分）
- `similar`：6 个不同家族里字形最像的，含 `score`
- `fileDupes`：磁盘上内容相同的其它副本，含 `filePath`

常用区（`data/usage.json`）**只收录"真的应用过"的字体**（记录里的 `a > 0`）：
应用到选区 +3、转曲恢复里采用 +2、只打开详情 +1（只记总分 `n`，不计入常用）——
光翻列表不该把常用塞满。前 3 个常显，其余收进托盘。
右键任一卡片进入多选 → 「移除」→ 8 秒内可「撤销」。
**必须整族删**（用 `psList` 一次提交）：只删用得最多的那个 face，同族别的字重还留着计数，卡片下一轮就会重新冒出来。

卡片是**单行列表 + 悬停预览**：一行一个字体，上排「字体名（SVG）+ 字重/分类/字重数/格式」，
下排「样张 + 徽标」；鼠标停 100ms 原地向下长到 126px，露出放大字样和 PostScript/格式/体积。
展开不闪的两个前提：卡片绝对定位在固定 58px 的 `.slot` 里（只改自身高度，相邻行不重排）；
高度**必须走 px 过渡**（CSS 的 `100%` 与 px 不插值，混用会瞬间跳变，所以先写起点 px +
`void offsetHeight` 强制回流，再写终点）。视口底部放不下时改为向上长。

写操作会校验 `Host` 头必须是 `127.0.0.1` 或 `localhost`，防止外部网页通过 CSRF 往本机装字体。

## 恢复后的垂直对位（2026-11-18）

用户反馈「有一点点向上位移，不同字体位移不一样」，两个原因叠在一起：

1. `textFrame.visibleBounds` 的下边未必是字形墨迹底。若是行框底（= 基线 − descent×字号），
   直接拿它对位会让整行按 descender 上移。现在服务端按每个候选字体实测两项
   （`/api/recover/match` 返回 `descent` / `inkBottom`，由 worker 的 `metrics` 命令
   用 fontTools 读表 + PIL 渲染实测），前端合成 `lift = descent + inkBottom` 随 item
   传到 AI 侧，定位时先把行框底抬回墨迹位置。
2. AI 改完 `size` 之后 `visibleBounds` 偶尔还滞后一帧 —— 第一刀总会差一点点，
   差值随字形变化（这正是「换字体偏移量就变」的来源）。现在移动完**再读一次边界**，
   把残差补掉（只补位置、不动字形，残差 < 0.02pt 就停）。

apply-trace 里新增 `lift / dy / resid / fixed / boxH/size`：
`boxH/size` ≈ 0.9 说明 visibleBounds 是墨迹框，≈ 1.0~1.35 说明是行框 ——
下次再报位置问题，看这一个数就能分辨是「语义不对」还是「读值滞后」。

## 下一步

- **转曲恢复的真实环境验证**：几何通道（`fdRecoverGeometry`）已用真实字体轮廓合成数据跑通 3/3，但**没在真实 Illustrator 文档里跑过**。要确认的点：旋转过的转曲对象（`pathPoints` 返回的是否为变换后坐标）、多图层叠加、描边转曲（无填充）。`fdRecoverScan`（导出图片那条）已弃用，只留作排查。
- **转曲文字是旋转的时候（已冻结，2026-11-10）**：现有实验性自动摆正只在合成稿上验过，真实 AI 旋转稿与 `unrotateBox` 坐标回写未实机验证。按用户决定不再投入研发，遇到这类稿子先跳过，或手动摆正后再识别。
- 字体匹配的已知短板：分不开同款的不同字重（Similarity 那条实测间隔只有 0.014）；雅黑与普惠体这类极像的同族会被排在一起
- 西文字符的定位：数字/字母宽度只有 0.5em，按「一个字宽」分组会把 2-3 个字母并进一个框，识别对了但位置只能给到框的左下角
- **P6 降级为可选**。原本打算用 Electron 打包解决"面板拉起服务"，现在 CEP Node 已能做同样的事，**100MB 的 Electron 运行时省掉了**。只有当用户想在不开 Illustrator 时也管字体，才需要一个小托盘壳。
- 分类准确度：「未分类」占比偏高，中文字体需要更好的启发式
- 安装界面可以再加：拖入前的字体信息预览、批量安装进度
- 索引缓存：现在每次启动都全量扫（1.5s），可落盘缓存到 `data/index.json` 做增量刷新
- 相似度的已知短板：中文字体里「无衬线」和「衬线」的分数区间有重叠（宋体的推荐里会混进 MiSans 86%）。要分清得加「衬线特征」维度，不是调参能解决的

---

## 1.1.9 版本号与更新说明（2026-12-11）

用户要求按正规发版流程处理：先比对 v1.1.8 与当前工作树的实际差异，再写更新说明，并把版本号提到 1.1.9。

### 版本号

- `package.json` 1.1.8 → **1.1.9**；`apps/cep/CSXS/manifest.xml` 三处同步（`ExtensionBundleVersion`、`Extension Version`、`<Version>1.1.9.0</Version>`）。
- 面板页脚的版本号取自服务端 `/api/update/info` 的 `current`（读 `package.json`），因此重启服务后即显示 v1.1.9，无需改前端。
- **未打包、未打 tag、未上传 Release**，等用户明确通知。

### 差异比对方式

无 git（PATH 里没有），改用文件级 + 行级对比，基线取 `build\stage\FontDeck-1.1.8`（发布件）与 `%LOCALAPPDATA%\FontDeck\app\1.1.8`：

| 文件 | 变化 |
| --- | --- |
| apps/service/src/main.ts | 2816 → 3661（+846 / −1） |
| apps/service/src/fontke.ts | 新增 |
| apps/service/src/elevate.ts | 267 → 281（+16 / −2） |
| apps/cep/host/host.jsx | 1620 → 2051（+436 / −5） |
| apps/web/app.js | 4061 → 4475（+416 / −2） |
| apps/web/style.css | 3080 → 3253（+173） |
| packages/ocr/worker.py | 2146 → 2227（+87 / −6） |

结论：1.1.9 相对 1.1.8 是**功能性新增**（「字体找回」整套）为主，外加恢复转曲的倾斜估角重写与若干安装/提权缺陷修复。更新说明见 `CHANGELOG.md`。

### 本轮验证

- `tsc --noEmit` 0 错；`app.js`、`host.jsx` 语法检查通过。
- 服务重启后 `/api/update/info` → `current: 1.1.9`，`/api/health` faces=789。
- 真实稿件（198 段文字）扫描：3 个字体全部已装、0 处读不出，面板与 AI 字体表一致。

### 上传 Release（2026-12-11）

- python scripts/build-release.py：stage 391 MB → FontDeck-1.1.9.zip 150.3 MB、FontDeck-1.1.9-update.zip 17.3 MB。
- 安装器 	ools/installer/build.cmd 在这台机器上跑不起来（cmd 读 UTF-8 中文注释乱码），改用 csc.exe 同样的参数直接编译，产物 uild\dist\FontDeck-Setup.exe。
- 包内抽查：VERSION=1.1.9、pp/package.json=1.1.9、panel/CSXS/manifest.xml=1.1.9、host.jsx 含 dFontRegistry/dIsBuiltinStyle、ontke.ts 在、worker.py 含 stimate_skew_mask、index.html 引用 =83。
- 先建 draft → 上传三个资产（94 s）→ 改为正式发布并置为 Latest：https://github.com/woooo00/FontDeck/releases/tag/v1.1.9
- **代码未推送**：本机没有可用的 git（PATH 与 PortableGit 目录里都没有 git.exe），tag 指向远端 main 当时的 HEAD。工作树里的 1.1.9 代码需要用户在自己机器上 push。


## 恢复转曲 PARM 与识别提速（2026-12-11 晚，未发版）

### 现象（诊断 FD-20261211-154743）

两行菲律宾电话/售后文字的转曲稿：识别成功（2 行、36 单元、置信度 0.888/0.926），字体比对也成功（MiSans Medium 0.948），但**恢复阶段创建 0 个文本框、两行都报 `an Illustrator error occurred: 1346458189 ('PARM')`**，同时用户抱怨识别慢。

### 取证

- `%LOCALAPPDATA%\FontDeck\recover\apply-trace.log`：失败那次 trace 停在 `r0 contents 24ch` / `r1 contents 34ch`，**没有** `attr size=12` —— 说明挂在「取 characterAttributes / 设字号」这一步。
- 同一台 AI（29.6.0）上，用 COM `DoJavaScript` 在临时文档和用户这份 PDF 里各复现一次「建层 → add → kind → contents → size → font」，**全部成功**；64 秒后再点一次同样的恢复也成功（trace `created=2 errors=0`）。判定为**临时状态型**原生报错，不是稳定的代码路径错误。
- 顺带发现两个真实缺陷：失败的半成品文本框不清理（每失败一次留一个默认字体的框）、失败时错误信息只有错误码看不出卡在哪一步。

### 改动

- `host.jsx` `fdRecoverApply`：
  - 进循环前 `app.activeDocument.selection = null`，先退出选中/文字编辑态。
  - 每行最多建两次；`step` 变量记到「建框 / 转点文本 / 设竖排 / 写文字 / 取字符属性 / 设字号 / 赋字体」，失败时拼成「第 N 行设字号失败：…」返回，并写 trace `FAIL@step`。
  - 失败立即 `tf.remove()`；整批 `created === 0` 时把空图层也删掉。
- `pipeline.ts`：逐字 OCR 上限 16 个字（按墨迹面积取前 16），其余标 `skipped`；`text` 优先用整行结果拼接（避免逐字只认一部分时缺字、丢行）。
- `fontMatch.ts`：西文样本排除 `hasLatin === false` 的 face（仅 17 个，收益小，保留）。
- `worker.py`：PIL 字体对象缓存上限 600 → 2000。旧上限会在 780 个候选的整行比对中途清空缓存，紧接着的切片比对大字体要重读。

### 验证

- `tsc --noEmit` 0 错；`host.jsx` `node --check` 通过。
- 重新注入运行中的 AI 后，用与失败案例同样的两行数据调 `fdRecoverApply`：`created=2, errors=[], font=MiSans-Medium, size≈5.99`，连续两次都成功；测完把测试图层删掉，稿件回到 3 层 / 14 文本框的原状。
- `/api/recover/match` 同参数实测：改前冷跑 13.9 s；改后冷跑 11.2 s、热跑 5.9 s。**仍然偏慢**，瓶颈是 781 个 face × 2 行 = 1562 次 PIL 渲染，粗筛逻辑本身没动（动它会牵动已调好的准确率）。
- 逐字通道从 36 字降到 16 字：按每字约 250 ms 估算约省 5 s，真实耗时要在下一次面板识别后看诊断日志确认。


## 「对象无效」遮住真实错误 + 中文字框 PARM（2026-12-14，未发版）

### 现象（诊断 FD-20261214-174916）

「欧规(铭牌)」一行 6 个中文字，识别 533 ms、字体比对 741 ms 都正常（MiSans Semibold 0.879），但点恢复后**面板只弹「对象无效」**，`context.apply = {}`、`ui.lastError` 为空，看不出到底哪里失败。

### 两个独立缺陷

1. **错误被自己盖掉**：`fdRecoverApply` 在 `created === 0` 时删掉空图层，随后 return 里又读 `layer.name` —— 图层已经失效，这一读抛「对象无效」，把逐行的真实错误全吞了。诊断里用户看到的「对象无效」就是它。
2. **真实错误是设字号 PARM**：`apply-trace.log` 显示 5 次点击、10 个建框尝试，全部停在 `contents` 之后、`attr size=12` —— 即「写完文字再设字号」这一步，每次都 `PARM (1346458189)`。同一台机器上「先赋字体 / 先设字号」都不报错。

### 根因判断

该文档（`WT-516 ATOPSKINS 售后卡…pdf`）里已有文字用的是 `AdobeSongStd-Light` —— **这台机器上缺失的中文字体**。新建中文字框会先落到这个缺字体上，属性写在「字体尚未解析成功」的范围上，Illustrator 就报 PARM；纯中文才触发，拉丁文不触发（此前 6 行 HarmonyOS 拉丁稿一次过）。

### 改动（host.jsx）

- `fdRecoverApply` 每行改成 **赋字体 → 设初始字号 → 写文字 → 量宽闭环**；空范围上赋字体失败会在写文字后再试一次。
- 新增 `fdSetSize(tf, size)`：依次尝试 整范围属性 → `app.redraw()` 后重试 → `TextRange.size` → 逐字设，并记录成功的那条路（`_fdLastSizePath`）。字号彻底设不上时保留文本框并明确报「字号设不上」，不再整行丢弃。
- 字号统一走局部变量 `curSize`，不再反复读 `attr.size`（改字号后该代理可能失效）。
- 成功后仍按原逻辑做字号/字距/基线定位闭环。

### 顺手修的观测性

- `layer.name` 在建层时存成字符串，删层后不再读活对象。
- 错误文案带步骤名和处置建议：`第1行设字号失败：…（先在 Illustrator 里按 Esc 退出文字编辑、取消选中，再点一次恢复）`。
- `fdApplyTrace` 显式 `f.encoding = "UTF-8"`，日志里的中文步骤名不再乱码（之前 `FAIL@设字号` 显示成 `FAIL@ֺ`）。
- `contents` 之后同时记录「JS 字数 / 文本框实际字符数」，并断言字符数为 0 时直接报错。

### 验证

- 用户这份文档里直接跑同一行数据：`created=1, errors=[], font=MiSans-Semibold, size≈11.97, 宽度 56.6 = 目标 56.6`。
- 两行拉丁回归：`created=2, errors=[]`。
- 测试图层已删除，文档回到 1 图层 / 3 文本框原状。
- `node --check` 通过；改动已注入运行中的 Illustrator（无需重启）。

## 恢复转曲：字号/字距不对 + 字体不对（重音行错位，FD-20261217-153721）

一份 3 行法语安全警告标签（`AVERTISSEMENT:…` / `NIMMERGENT…` / `UTILISATION AU SEC SEULEMENT`）。现象：字体推荐成 Showcard Gothic（0.7549）、恢复后字号 4.98pt、整行宽 75.4 对目标 135.3pt（短 44.3%）。

### 根因链路

1. **É 的重音单独成行**：重音墨点（15×8px）和字身之间隔着 4px 白缝，`find_row_bands` 第一级分段把它当成独立一行 → 行数 4（多出一个空行），字身那一行从重音下方切开（`ÉECTRIQUE` → `EECTRIQUE`）。
2. **textarea 吞掉开头的换行**：HTML `<textarea>` 会吃掉内容开头的一个换行，于是框里 3 行、`recLines` 4 行。上下面板按 `li` 对行号 → 整串错开一行：
   - 字体比对第 1 行文字配到「只有重音的窄带」的框（高 2.56pt 的一条），候选全被 `angle` 门槛淘汰 → `compare_line_fonts` 退回兜底老分（整行余弦全在 0.75 上下、无区分度）→ Top1 成了 Showcard Gothic；
   - 恢复时 `texts[0]` 配到重音带 → 第 1 行摆到重音条的位置上，第 3 行「UTILISATION…」配到第 2 行的框（宽 135.3）→ 字号被高度上限卡死 4.98pt、宽度闭环差 44%。
3. **单个拉丁字母切片带毒**：É 的逐字框把重音一起框进去，OCR 只读成 `E`，切图是「带撇的 E」去比候选的 `E`，余弦 0.51 → 把 Helvetica 的 sliceFit 从 0.94 拖到 0.88。
4. **OCR 读不出法文大写重音**：整行识别模型对 `É` 一律丢音（清晰渲染的 `ÉLECTRIQUE` 也读成 `ELECTRIQUE`）。原稿墨迹框被重音抬高 14%（69 vs 56px）→ 候选（无重音文本）的宽高比 / 字重全对不上 → 正确字体（Helvetica 系）geoFit 0.68、掉出前十。

### 改动

- `packages/ocr/worker.py`
  - `find_row_bands`：并入「重音/变音符」带（比邻行矮一大半、宽扁、横向落在邻行范围内、离邻行够近）。行数 4 → 3。
  - `strip_top_diacritics` + `line_feature(strip=)`：贴着行顶的宽扁小墨点（宽≥高×1.15，锐音 ´ / 抑音 ` / 长音 ˆ；i 点 0.90 不受影响）在比对前去掉；只在原稿行里真的检测到这种墨点时才启用（`clean_top`），其它稿子零额外耗时。
  - 向量化改写（`connectedComponentsWithStats` 一次出 bbox），避免 18 行长文超时。
- `apps/service/src/main.ts`：切片过滤新增一条 —— 单个拉丁字母/数字不当切片（汉字单字保留）。
- `apps/web/app.js`
  - `recLines` 只留有文字的整行；「整行识别结果」textarea 用同一份过滤，行数、行号一一对上。
  - 新增 `pairLineRows()`：字体比对和恢复都按它配对（先按文字完全一致找行，找不到再按顺序取未用过的行），用户改了字/删了行也不会整体错位。
- `apps/web/index.html`：`app.js?v=84`。

### 验证（FD-20261217-153721 原始轮廓回放）

- 几何/识别：bands `[[0,107],[107,179],[179,276]]`，3 行；doc 位置 y=315.55 / 311.05 / 306.55（行距 4.5pt 一致）。
- 字体比对：Top1 Swansea 0.880 / NimbusSans-Regular 0.880 / Helvetica 0.878（Helvetica 系包揽前列），耗时 12s。
- `scripts/verify-release.py` 6 个历史稿全部通过（两行英文 MiSans、细体 Sans Serif Collection、18 行俄语 MiSans、装饰字 华文琥珀、三行 HarmonyOS Sans、180° 倒转稿）。
- 面板 iframe 已 reload（app.js?v=84），服务已重启。

### 已知限制

- 法语大写 `É` OCR 仍识别为 `E`（模型不支持输出该字符）；用户可在「整行识别结果」里手动补上重音。字体比对已不受影响。

## 字体找回：补齐步骤可视化 + 进度条；「完成」不再重复下载（2026-12-17）

用户反馈两点：
1. 扫描到缺失字体、点「去下载」后，要能看到每一步的详细步骤和进度条；
2. 替换完成后按钮变成「完成」，再点「完成」又会把 搜索→下载→替换 重跑一遍。

### 根因（第 2 点）

`fixDownload(entry)` 里所有结束分支都只是 `dlBtn.disabled=false; dlBtn.textContent="完成"`，但按钮的 click 监听自始至终是 `fixDownload(entry)`，没有任何终态标记 → 点「完成」= 再跑一遍全流程。改成：成功后 `entry.done = true`、按钮文案「已完成」且 `disabled = true`；`fixDownload` 开头 `if (entry.busy || entry.done) return;` 兜底（即使按钮被改回可点也不会重跑）。失败才是「重试」，可再点。

### 步骤可视化（第 1 点）

- 服务端 `apps/service/src/main.ts`：
  - 新增内存任务表 `fixJobs`（只留最近 20 个）与 `createFixJob / fixJobStep / finishFixJob / runFontkeFetch`。
  - `POST /api/fontke/fetch`：body 带 `async: true` → 立即返回 `{ok, job}` 并后台跑 `runFontkeFetch`（download → unzip → install 三步写入 job.steps，percent 0→45→60→100）；不带 `async` 维持旧的同步返回（状态码语义不变）。
  - `GET /api/fontke/progress?id=<job>` → `{ok, job:{state, percent, steps, result, error}}`，任务不存在 404。
- `apps/service/src/fontke.ts`：`rawFetch / request / downloadFont` 新增可选 `onProgress(got,total)`；最后一跳文件下载用 `res.body.getReader()` 边收边报字节数（有 Content-Length 时 percent 按真实比例走，没有时按已收字节估算并显示「已接收 xx」）。
- 面板 `apps/web/app.js`：
  - `fixStepsInit / fixStep / fixPct / fixFinish / fixFail`，7 步固定步骤表：搜索字客网 → 登录验证 → 下载字体文件 → 解压字体包 → 安装到系统 → 回填文档文字 → 完成。
  - `fixFetchJob` 发起异步任务并每 220ms 轮询 `/api/fontke/progress` 写回步骤条；`fixApplyJob` 把服务端 0–100 映射到整条进度条 12%–80%。
  - 整条进度条百分比：搜索 3→8、登录 12、服务端 12–80、回填 86→100；扫码取消/超时停在「登录验证」标红；某步失败只标红当前步并把按钮变「重试」。
  - 完成后按钮锁死为「已完成」（`done` 标记）；`applySimilar` 期间 `busy` 时按钮禁用防并发。
- `apps/web/style.css`：新增 `.fix-prog / .fix-bar / .fix-bar-in / .fix-bar-meta / .fix-steps / .fix-step(.is-pending/.is-active/.is-ok/.is-skip/.is-err) / .fix-step-ico（CSS 伪元素：○ / 旋转圈 / ✓ / – / ✕） / .fix-step-label / .fix-step-detail`。
- `apps/web/index.html`：`style.css?v=84`、`app.js?v=85 → 86`。

### 验证（服务重启 + 面板 reload 后实测）

- 服务端直连：`search(Lato Bold)` → `fetch {async:true}` → 轮询看到 `download: 16 KB→448 KB / 485 KB`（percent 1→44）→ done，`installedCount=1, face=Lato-Bold`；未知 job → 404；非法 id → 400。
- 面板内（CDP，前端临时 mock 缺失项，AI 内真实调用）：点击后步骤条依次 搜索✓ → 登录✓ → 下载（真实字节数与百分比前进）→ 解压✓ → 安装✓ → 回填✓ → 完成✓，进度条 3%→100%，按钮变「已完成」且 `disabled=true`，`fetch(/api/fontke/fetch)` 只发了 1 次；强制改回可点再点，fetch 计数仍为 1（`done` 兜底生效）。
- 回填失败分支（AI 尚未加载新装的字体 → `AI 里找不到这个字体`）：回填步标红、完成步标「– 已安装，未回填」、按钮同样锁死「已完成」，不会重复下载。
- 改动未改版本号、未打包、未推送。

## 匿名使用统计：首页两个数字 + Cloudflare 看板（2026-12-18）

用户要在首页顶栏「FontDeck v1.1.9」和「328 个」之间显示两个数字：装了多少台设备、一共用了多少次插件功能；并能用免费服务器看更全的数据（累计设备、日活、每日使用次数、功能/版本分布、设备列表、CSV 导出）。最终方案：Cloudflare Workers + D1（免费额度），插件端离线队列 + 定时批量上报。

### 云端 `stats/`（新增目录，独立于插件打包）

- `wrangler.toml` / `schema.sql` / `src/worker.js` / `src/admin.html` / `src/worker.js` 路由：
  - `POST /v1/report`：`x-fd-key` 鉴权；body `{installId, version, os, arch, events:[{id,name,day,ts}]}`；installId 正则 `^[A-Za-z0-9_-]{8,64}$`，事件名 `^[a-z][a-z0-9_]{2,31}$`，单批最多 200 条；`INSERT OR IGNORE` 幂等；devices upsert。
  - `GET /v1/summary`：返回 `{ok,devices,uses}`（distinct installId / 非 app_open 事件数）。
  - `GET /admin?token=` 看板；`GET /admin/data?days=7|30|90`；`GET /admin/csv?type=day|feature`。
- 看板：四个指标卡（累计设备 / 今日活跃 / 今日使用次数 / 近 7 日活跃）、每日趋势（柱=使用次数，折线=活跃设备，纵轴取 3 的倍数保证刻度为整数）、功能分布（中文标签 + 占比条）、版本分布、最近活跃设备、按天/功能导出 CSV。

### 插件端

- `apps/service/src/stats.ts`（新增）：
  - `data/install.json` 随机 UUID 匿名设备标识（不含机器码）；`data/stats-queue.jsonl` 本地队列（上限 5000 条丢最旧）；`data/stats-cache.json` 摘要缓存；`data/stats.json` 可覆盖 `{url,key,enabled}`（用户开关写这里，默认开）。
  - 上报时机：启动 8 秒后首批 / 每 15 秒 tick / 队列满 30 条立刻发；每次最多 100 条，超时 6 秒，失败冷却 30 秒；成功后按 id 删掉已发事件；每天第一次 tick 补一条 `app_open` 心跳。
  - `day` 按北京时间（UTC+8）由客户端算好；只传 installId / 事件名 / 日期 / 版本 / 系统 / 架构。
  - 关闭开关：`setStatsEnabled(false)` 立即停报并清空本地队列；重新打开立刻 flush。
- `apps/service/src/main.ts` 埋点：
  - `/api/usage/hit`：`weight>=2` 且 ok 时记 `apply_font`（weight 3）或 `recover_apply`（weight 2）。
  - `/api/install`、`/api/install-raw` 成功后 `install_font`；`/api/uninstall` 四个成功分支 `uninstall_font`。
  - `/api/recover/match` 成功后 `recover_scan`；`/api/missing/analyze` 成功后 `fix_scan`；`runFontkeFetch` 安装成功 `fix_download`。
  - 新接口：`GET /api/stats/summary`（首页数字，缓存 60 秒，刷新最多等 2.6 秒）、`GET/POST /api/stats/settings`（读/写开关）、`POST /api/stats/track`（白名单事件名）。
  - `listen()` 成功回调里 `initStats(ROOT, {version})` + `statsStart()`。
- 面板 `apps/web`：
  - 顶栏新增 `#statsPill`（在版本号与字体数之间），显示「已装 N 台 · 使用 M 次」，关闭时显示「使用统计已关」；拿不到缓存显示「已装 — 台 · 使用 — 次」，3 秒重试最多 2 次。
  - 点数字打开 `#statsMask` 弹层：隐私说明 + 开关（`#statsSwitch`），切换即 `POST /api/stats/settings`；保存失败回滚开关。
  - `applySimilar` 替换成功（`changed>0`）调 `statsTrack("fix_similar")`。
  - `index.html`：`style.css?v=84 → 85`、`app.js?v=86 → 87`。

### 验证（本机接 `wrangler dev` 127.0.0.1:8787 实测）

- 服务重启后生成 `data/install.json`（uuid），约 8 秒后队列清空；顶栏显示「已装 3 台 · 使用 5 次」，截图确认未挤压右侧「328 个」。
- `POST /api/stats/track {name:"fix_similar"}` → 入队 1 条，17 秒内自动发出，云端 `uses 4→5`；非法事件名 → 400。
- 开关关闭 → `data/stats.json` 写 `enabled:false`（保留 url/key），pill 变「使用统计已关」，此时 `/api/stats/track` 不入队（队列 0 字节）；重新打开 → `enabled:true`，pill 恢复数字。
- 看板 Edge headless 截图：卡片、趋势图纵轴 0/2/4/6、功能分布含「字体找回 · 换近似字体」、设备列表均正常。
- 改动未改版本号、未打包、未推送。

### 上线（2026-12-18）

- 踩坑记录：
  - 第一次授权超时：wrangler login 的 localhost:8976 回调只等约 2 分钟，超时后浏览器再点 Authorize 会连不上；
  - 两个账号搞混：先登的 403960484@qq.com 建过 Worker 版（`https://fontdeck-stats.fdstats2026.workers.dev`，已 deploy 成功），但该账号邮箱验证一直 10034；后登的 403960468@qq.com 账号直接可部署；
  - **`*.workers.dev` 在国内网络被墙**（DNS 污染 + 对 workers.dev 的 SNI TLS 重置，`curl --resolve` 到真实 CF IP 也 reset）；`*.pages.dev` 实测可直连（200，约 1s）。
- 最终方案：改为 **Cloudflare Pages + Pages Functions + D1**，与 Worker 版共用 `src/worker.js`。
  - `stats/scripts/gen-admin-html.js`：把 `src/admin.html` 转成 `src/admin-html.js` 模块（去掉对 Text 打包规则的依赖）。
  - 新增 `stats/pages/`：`wrangler.toml`（`pages_build_output_dir="public"`、D1 绑定 `DB`、`REPORT_KEY`/`ADMIN_TOKEN`）、`functions/[[path]].js`（转给 `worker.js`）、`public/index.html`。
  - 线上地址：`https://fontdeck-stats.pages.dev`；看板 `https://fontdeck-stats.pages.dev/admin?token=fda_8a2214c4c8046ff36cd4a8b6`。
  - D1：`fontdeck_stats` id `218e1f63-d54c-416e-804b-e344aa008501`（账号 403960468@qq.com），表已建好；冒烟测试数据（test-deploy-check-0001）已从线上删掉。
- 插件端 `stats.ts`：`DEFAULT_URL = "https://fontdeck-stats.pages.dev"`、`DEFAULT_KEY` 填入；本机 `data/stats.json` 只留 `{"enabled":true}`（删掉本地测试覆盖），清掉旧缓存后重启服务。
- 实测：重启 ~10 秒后队列清空，线上 summary `{devices:1, uses:0}`；面板 reload 后顶栏显示「已装 1 台 · 使用 0 次」（来自线上）。
- 改动未改版本号、未打包、未推送；部署步骤与坑已写入 `stats/README.md`。

## 统计按钮：长按 5 秒打开看板；「328 个」挪进字体库模块（2026-12-18）

用户不想记看板网址，要求：顶栏统计按钮单击仍正常弹说明/开关，长按 5 秒直接跳转看板；同时把顶栏右上角「328 个」移到字体库模块内，右上角位置让给统计按钮。

- `apps/web/index.html`：
  - `.brand` 里删掉 `<span class="count" id="count">`，`#statsPill` 成为 brand 最后一个子元素（顶栏最右）；
  - `#pane-library` 顶部新增 `<div class="lib-meta"><span class="count" id="count">—</span></div>`（筛选条上方、靠右）；
  - 统计弹层说明下加一行提示「长按顶部这个按钮 5 秒，可直接打开统计看板。」；
  - `style.css?v=85 → 86`、`app.js?v=87 → 88`。
- `apps/web/style.css`：
  - `.stats-pill` 改为 `margin-left:auto` 靠右，高 18px、字号 10px、`user-select:none`；新增 `::after` 底部 2px 进度线，`.is-holding::after` 用 `stats-hold 5s linear` 从 0 走到 1 作为长按反馈；
  - 新增 `.lib-meta`（flex 靠右，`padding: 0 18px 6px; margin-top:-4px`）与 `.stats-pop-hint`。
- `apps/web/app.js`：
  - `STATS_DASHBOARD_URL` = 线上看板地址（内嵌 admin token，长按直接打开，用户无需记网址）；
  - `openStatsDashboard()`：iframe 内 `postMessage({tag:"__fontdeck_bridge__",type:"openUrl"})` 走桥接让 CEP 顶层用 `openURLInDefaultBrowser` 打开系统浏览器；兜底 `window.__adobe_cep__` / `window.open` / prompt；
  - `pointerdown` 记时 5 秒（`STATS_LONG_PRESS_MS`），`pointerup/pointerleave/pointercancel/blur` 取消；长按触发后 `statsLongPressed=true`，随后的 `click` 被吞掉不再弹说明层；`contextmenu` 阻止默认。
- 验证（安装版同步 + 面板 reload）：
  - DOM：`#statsPill` 父节点是 `.brand` 且为最后一个子元素，显示「已装 1 台 · 使用 0 次」；`#count` 在 `#pane-library` 内显示「328 个」；截图确认布局正常。
  - 模拟 `pointerdown` 5.3 秒：`is-holding` 出现过，收到桥接回执 `openUrlDone:https://fontdeck-stats.pages.dev/admin?token=…`，toast「已打开统计看板」，随后 `pointerup`+`click` 不会弹出说明层。
  - 单击：`pointerdown`+`pointerup`+`click` 后说明层正常打开，点 × 关闭正常。
- 改动未改版本号、未打包、未推送。

## 「328 个」改到字体库页签文字旁（2026-12-18）

用户要求数字紧挨「字体库」页签显示，形如「字体库（328 个）」，不要单独占一行。

- `index.html`：删掉 `#pane-library` 顶部的 `.lib-meta` 行；`#count` 改为字体库页签按钮内的 `<span class="count" id="count"></span>`（初始为空）；`style.css?v=86→87`、`app.js?v=88→89`。
- `style.css`：删 `.lib-meta`，改为 `.tab .count { margin-left:1px; font-size:10.5px; font-weight:500; color:inherit; opacity:.72 }`、`.tab.is-active .count { opacity:.88 }`（颜色跟随页签，选中为主色）。
- `app.js`：`countEl.textContent` 改为 `"（" + data.total + " 个）"`（空结果 `"（0 个）"`），不再用宽屏两段式文案（避免撑坏三个页签的排布）。
- 验证（安装版同步 + 面板 reload）：页签 `textContent` = `字体库（328 个）`，顶栏仍显示「已装 1 台 · 使用 0 次」，`.lib-meta` 已不存在；截图确认页签与筛选条间距正常。
- 改动未改版本号、未打包、未推送。

## 统计说明弹层：去掉「长按提示」和「发送开关」两行（2026-12-18）

用户要求弹层里这两项不显示。

- `index.html`：`#statsMask` 内删掉 `<p class="stats-pop-hint">长按顶部这个按钮 5 秒…</p>` 与整个 `<label class="stats-switch-row">…<input id="statsSwitch">…</label>`；弹层只剩标题 + 说明一段（+ 页脚占位）。
- `app.js` 未改：所有 `statsSwitchEl` 使用处已有 `if (statsSwitchEl)` 判空，删掉节点不会报错；长按 5 秒打开看板逻辑在 pill 上，不受影响。服务端 `/api/stats/settings` 与 `stats.json` 的 enabled 开关保留（默认开启），只是面板不再提供界面开关。
- 验证（安装版同步 + 面板 reload）：`.stats-pop-hint` / `#statsSwitch` / `.stats-switch-row` 均为 null；点统计按钮弹层只显示「匿名使用统计」+ 说明文字，截图正常；页签仍为「字体库（328 个）」。
- 改动未改版本号、未打包、未推送。

## 修复：长按 5 秒不跳转默认浏览器（2026-12-18）

现象：长按统计按钮有进度线、也有「已打开统计看板」toast，但默认浏览器（夸克）没弹出；之前 CDP 测试只看了桥接回执 `openUrlDone`，被假回执骗过。

- 根因（两处）：
  1. CEP 11/12 的「用默认浏览器打开链接」接口是 `window.cep.util.openURLInDefaultBrowser(url)`，而 `bridge.js` 写的是 `window.__adobe_cep__.openURLInDefaultBrowser` —— 实测该函数为 `undefined`，被 try/catch 静默吞掉；
  2. 桥接不管有没有真的调用成功，都回 `openUrlDone`，前端以为已打开，兜底的复制地址提示也不触发。
- 修复（`apps/cep/js/bridge.js` 同步到 `C:\Users\6\AppData\Roaming\Adobe\CEP\extensions\com.fontdeck.panel\js\bridge.js`）：
  - 优先调 `window.cep.util.openURLInDefaultBrowser`，不存在再退回 `__adobe_cep__.openURLInDefaultBrowser`；
  - 只有确实调用了接口才回 `openUrlDone`，否则不回执，让前端 800ms 后走 `window.open` / 复制地址的兜底。
- 验证：顶层页 reload 载入新 bridge.js 后，iframe 发 `openUrl` 收到 `openUrlDone`；夸克进程在调用时刻（11:39:10）被拉起并出现多个子进程，说明默认浏览器确实被启动；系统默认浏览器为 Quark（ProgId QuarkHTM）。
- 改动未改版本号、未打包、未推送。

## 发版 1.2.0（2026-12-18）

用户在更新文案草稿里划掉「单击这个数字会显示统计说明；长按 5 秒…看板…导出表格」这一句，说删掉就可以发版。

- 文案：`CHANGELOG.md` 删掉该句、标题去掉「（待发版）」。`build/release-notes.md` 从 CHANGELOG 1.2.0 段生成。
- 版本号：`package.json` 1.1.9 → **1.2.0**；`apps/cep/CSXS/manifest.xml` 三处同步（ExtensionBundleVersion / Extension Version / `<Version>1.2.0.0</Version>`）。本机安装版 package.json 与 CEP 扩展 manifest 同步到 1.2.0，`/api/update/info` → `current: 1.2.0`。
- 打包：`python scripts/build-release.py` → `FontDeck-1.2.0.zip`（150 MB）、`FontDeck-1.2.0-update.zip`（17.3 MB）。抽查：VERSION / package.json / manifest = 1.2.0，index.html `style.css?v=87`、`app.js?v=89`，`stats.ts` 在且指向 pages.dev，panel bridge.js 含 `cep.util.openURLInDefaultBrowser` 修复。
- 发布：本机 gh.exe 已登录 woooo00，但无 git.exe，改走 GitHub REST API：建 draft（release id 487364192）→ 上传两个资产（均为 uploaded）→ PATCH `draft=false, make_latest=true`。
  - 线上：https://github.com/woooo00/FontDeck/releases/tag/v1.2.0
  - `/releases/latest` → tag v1.2.0。
- 与 1.1.9 相同：代码未 push 到 main（本机无 git），tag 指向远端 main 当时的 HEAD；工作树里 1.2.0 的代码需要用户在自己机器上 push。

### 补推代码到 main（2026-12-18）

后来发现 `C:\Users\6\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe` 其实是可用的（之前只搜了 PATH 和浅层目录）。用 gh 的 token 走临时 extraheader 推送：

- `.gitignore` 追加 `stats/node_modules/`、`stats/.wrangler/`、`stats/*.log`（避免把统计服务的依赖和本地 D1 调试库提上去）。
- commit `2f23ce3`：`1.2.0: 使用统计、字体找回步骤可视化、恢复转曲修复`（32 个文件，含 1.1.9 起积压的 fontke.ts、CHANGELOG.md、stats/ 等）。
- `push origin main`（第一次被 Connection reset，重试成功）；把本地 `v1.2.0` tag 强制指到 `2f23ce3` 并推到远端，使 tag 与这次发布代码一致。
- 远端核验：main = 2f23ce3，tag v1.2.0 = 2f23ce3，Release v1.2.0 正式、资产 2 个。

### 新图标、4:3 海报、安装器重编与官网上线（2026-12-18）

- 新图标：`assets/icon/`（icon-1024/512/256/128/64/48/32/16.png + FontDeck.ico），commit `c47fa9f`。
- 4:3 海报：`assets/poster/FontDeck-poster-4x3.png`（2400×1800），commit `2606f44`；后用新图标替换 Logo，commit `b204eac`。
- 安装器：用 `csc.exe /win32icon:assets\icon\FontDeck.ico` 重编 `FontDeck-Setup.exe`（118272 字节），上传到 Release v1.2.0 作为第 3 个资产（uploaded）。
- 官网（方案二 · 浅色 Bento）：源码在 `website/`，纯静态 4 页（`index.html` / `features.html` / `download.html` / `changelog.html`），共享 `assets/css/style.css`、`assets/js/main.js`（版本号从 GitHub latest release 读取，失败回退 v1.2.0）。
  - 下载按钮：`https://github.com/woooo00/FontDeck/releases/latest/download/FontDeck-Setup.exe`；联系方式指向抖音同名账号（暂用搜索页链接，待替换为精确主页）。
  - 托管：Cloudflare Pages 项目 `fontdeck-site`，地址 `https://fontdeck-site.pages.dev`；部署命令（需设 `XDG_CONFIG_HOME=C:\Users\6\AppData\Roaming\xdg.config`）：
    `node <sandbox node> fontdeck\stats\node_modules\wrangler\bin\wrangler.js pages deploy fontdeck\website --project-name fontdeck-site --branch main --commit-dirty=true`
  - 已用无头 Edge / CDP 做 1600px 与 390px 全页截图验收，修复了移动端 deep-row 溢出和 FAQ 长路径溢出；线上四页均 200。
  - `website/` 与 `assets/site-proposals/` 尚未 commit/push 到 GitHub（按约定等用户明确通知）。


### 恢复转曲评测基线 v4：破折号恢复 + NCC 对齐（2026-12-19）

- `packages/ocr/worker.py` 新增 `restore_dash_symbols(gray,text)`：检测孤立细长横条（宽 ≥ 0.72×行高、高 ≤ 0.25×行高、宽高比 ≥ 3.5、左右间隙明显），映射回 OCR 文本最近的空格/短横线，修复英文 em dash 被吞/降级为 `-`；已有足够 `—` 时跳过。
- 根因修复 `_padded_ncc`：旧版等高不拉伸，长行字宽差 2% 累计 30px 漂移，把真身 NCC 压低（C04 0.43、C21 0.35），误判候选反超；改为候选横向缩放到源行同宽再比，整体字宽交给 widthFit/geoFit。修完后 C01/C04/C21 回到 Top1。
- 评测样本校正：C20 原用 SourceHanSansCN-Bold 缺 `×` 字形（图片里两个乘号位置是空白），改用本机含 `×` 的 SimHei；OCR 正确识别 `60×40×30`。
- v4 结果：字体 Top1 19/22、Top3 21/22、文本完全正确 22/22、去空格编辑距离 0、空格 98/98。遗留 C03/C22 微软雅黑 UI 变体、C19 SegoeUI/LeeLawadee 度量克隆。
- 产物：`data/recovery-bench/bench-results-v4.json`、`results.md`。


### 恢复转曲 v4 真实稿回归与跨设备预热实测（2026-12-19）

- 用仓库最新服务代码（47615）在 Illustrator 2025 面板重跑 5 例真实转曲稿：CASE3 空格全部恢复、CASE4 破折号恢复并端到端恢复为可编辑文字（HarmonyOS Sans Bold 22.24pt，X 164.179 vs 164.148，宽 142.455 vs 142.423，撤销未保存）、CASE5 空格恢复；CASE2 Lato Bold→Myriad Pro 仍误判，CASE3 微软雅黑 UI 变体警告仍在。
- 空缓存目录启动服务：810 face / 328 家族，后台自动预热约 29 秒完成 804 个 .npz；空缓存下 `render_line_cached` 正确回退 PIL 渲染且不写缓存文件。

### 恢复转曲：「原转曲对象」保留 / 隐藏 / 删除选项（2026-12-19）

- 面板恢复结果区新增下拉框 `恢复后原转曲`（默认「保留」，可选「隐藏」「删除」），状态记忆在本次会话。
- `app.js`：`doRecoverApply` 读取选项并调用 `fdRecoverApply(itemsJson, sourceAction)`；成功后提示实际处理的转曲对象数量；部分行失败时提示原转曲已保留。
- `host.jsx`：`fdRecoverApply(json, sourceAction)` 在清空选区前捕获选中的非文本对象，只对转曲对象处理；仅在所有行恢复成功（`created > 0 && created === rows.length`）时执行隐藏（`hidden = true`）或删除（`remove()`）；部分失败保留原稿并返回 `sourceSkipped:"partial"`；`keep` 保持旧行为完全不动原稿。返回补充 `sourceAction` / `sourceAffected` / `sourceSkipped`。
- 样式：`style.css` 增加 `.rec-source-row/.rec-source-label/.rec-source-select`；`index.html` 资源版本升到 `style.css?v=88`、`app.js?v=90`。
- 已同步 `host.jsx` 到已安装扩展目录并校验 SHA256 一致（需完全重启 Illustrator 加载新宿主脚本）。
- 验证：Node mock 测试 6 组全过；真实 Illustrator 临时文档测试 keep/hide/delete/partial/default 均符合预期（测后不保存关闭）。

### 恢复转曲面板排版优化（2026-12-19）

- 低置信提醒从独立黄色提示块并入「整行/整列识别结果」标题行（`rec-line-head` + 琥珀色 `rec-line-warn`），去掉重复的「置信度」文案和单独卡片。
- 移除「推荐不准？输入字体名手动指定」手动字体输入行及对应搜索/选择逻辑；字体只从推荐下拉选择（下拉项仍带 `data-alt/data-family/data-full`）。
- 排版整理：分段工具条改成浅玻璃条并包裹 2/3 段按钮；字体下拉/粘贴行/原转曲选择统一 34px/30px 控件高度；「恢复后原转曲」下拉与主次操作按钮收进 `rec-apply-card`，主按钮加宽；缩短粘贴占位文案避免截断。
- 版本更新：`style.css?v=89`、`app.js?v=91`；用 310px 宽视口渲染截图核对，各控件无截断、无重叠。

### 修复 FD-20261219-162304：隶书低字面率字体被高度上限压小（2026-12-19）

- 现象：7 字「滚滚长江东逝水」识别/字体均正确（LiSu 隶书），恢复字号 10.85pt、行宽 76 → 83.3pt（短 9%），用户报「字号或字距不对」。
- 根因：`host.jsx` 行高保险 `maxSize = medH * 1.4` 按西文字面率估算；隶书 inkHeight 仅 0.635（字号/墨迹高约 1/0.635=1.575），宽度闭环本应得到约 11.9pt，却被 10.85pt 硬截断；整行模式只有 1 个 item、`gaps = n-1 = 0`，tracking 也不会补宽。
- 修复：`fdRecoverApply` 读取 item 带入的 `inkHeight`（墨迹高/字号），在 0.45~1.2 合理区间内计算字体专属上限 `medH / inkHeight * 1.15`，与通用 `medH * 1.4` 取较宽者；低字面率字体不再被误压，普通字体沿用旧上限。
- 服务端诊断：`buildReportText` 字号自检优先按所选候选字体的 `inkHeight` 给正常区间（±10%），低字面率字体不再误报「西文正常 0.87~1.35」；宽度未收敛阈值从 10% 收紧到 5%。
- 验证：已同步 `host.jsx` 到已安装扩展；真实 Illustrator 临时文档复现该样本，修复后字号 11.9pt、行宽 83.3 → 83.3pt（实际 bounds 83.31），无错误；Node 模拟回归全过，`npm run typecheck` 通过。

### 顶栏统计说明气泡移除 + 页签名称间距统一（2026-12-19）

- 移除顶栏「已装 N 台 · 使用 M 次」统计胶囊的 hover 说明气泡：`app.js` 不再设置 `statsPillEl.title`（开启/关闭两态都移除 title 属性），`index.html` 去掉静态 `title="匿名使用统计"`。
- 页签 `.tabs` 改为 `justify-content: space-between`、`.tab` 按文字实际宽度两端均分（`flex:0 0 auto; padding:9px 4px 8px`），解决「字体库（328 个）」因带计数导致与「恢复转曲」「字体找回」间距不一致；实测 354px 面板三处名称间隙均为 59.8px，左右边距 22px 对称。
- 版本更新：`style.css?v=90`、`app.js?v=92`；无头 Edge 354px/DPR1.75 截图与几何实测通过。

- 修正：页签改为固定在左侧排列（`justify-content: flex-start; gap: 2px`，`.tab` 不伸缩），不再随面板拉宽分散；通过 `.tab .count { margin-right: -6px }` 抵消全角右括号留白，实测两处名称视觉间隙均为 50px。`style.css?v=91`。

### 恢复转曲缺字体闭环：缺字体入口 + 字体找回直接搜索 + 装完自动重匹配（2026-12-19）

- 恢复转曲：字体下拉下方新增「本机没有原字体？去字体找回」入口，点击携带当前推荐字体名跳到「字体找回」，并带入恢复上下文（装好后自动跳回「恢复转曲」并重新比对）。
- 字体找回：新增「知道字体名？直接找回」搜索框（支持回车），直接调字客网搜索并列出候选，逐个「下载并安装」，复用现有微信扫码登录、异步下载/解压/安装步骤条与进度；不触发文档回填。
- 闭环：从恢复页跳来安装成功后，自动切回恢复页重新调 `/api/recover/match`（服务端 `invalidateIndex` 后重扫字库）；若新装字体出现在推荐前 12 名则自动选中并提示确认恢复，否则提示去字体库确认或重新识别。
- 恢复失败提示补充：字体不可用/被替换时提示可重启 Illustrator、换字体或点「去字体找回」；用户手动切页签会清除自动返回标记。
- 版本更新：`style.css?v=92`、`app.js?v=93`；无头 Edge 实测直接搜索（字客网真实返回 10 条）、模拟安装步骤条完成、以及「恢复扫描→缺字体跳转→安装→自动返回重匹配并选中新字体」全链路通过，无 JS 异常。

### 修复卸载系统字体报「提权进程没有正常返回（退出码 1）：没有输出」（2026-12-19）

- 根因：提权执行器用环境变量（`FD_FONT_PATHS / FD_BACKUP_DIR / FD_RESULT_FILE`）向 UAC 提权后的 PowerShell 子进程传参；提权子进程拿不到这些自定义变量，脚本执行完写结果文件时路径为空抛异常，退出码 1 且无输出，`result.json` 不存在，服务端只能报通用错误。
- 修复：`elevate.ts` 新增 `buildElevatedScript()`，把字体路径、备份目录、结果文件路径等用 Base64(UTF-8) 直接内嵌到提权脚本开头，不再依赖环境变量继承；脚本新增 `trap` 兜底，任何未捕获异常也写回 `result.json`，后续失败可显示具体原因。`runElevatedUninstall` 改用该函数生成脚本。
- 验证：用不继承任何 `FD_*` 变量的子进程运行内嵌参数脚本，含中文空格路径的临时字体正常备份并删除，退出码 0、`result.json` 完整；`npm run typecheck` 通过；已重启本地 47615 服务加载新代码。

### 在线识字体后台自动尝试版（识字体网免费网页版，2026-12-19）

- 背景：本机字库没有原字体时，本机字形比对只能给出「最像的本机字体」。用户选择识字体网免费方案并要求后台自动执行。
- 实现：新增 `apps/service/src/likefont.ts` 与 `POST /api/recover/likefont`。不启动浏览器、不需要登录：服务端直接过首页反爬 Cookie → `POST /upload/identify/` 上传渲染图取 `sign` 和记录 id → `POST /community/<id>/identify/` 绑定会话 → 以「手动拼字」模式提交最多 4 个互不重复的单字裁剪图（`graphs[image/text/key/merge]`）→ 解析候选字体返回前 12 名。上传时 `community=0`，不发布到识字体社区。
- 裁剪：`packages/ocr/worker.py` 新增 `glyph_crops()` 与 `glyphcrops` 命令，按 OCR 单字框裁出白底黑字、限制最大边约 110px 的 PNG data URL；Python 客户端 `glyphCrops()` 封装。
- 面板：恢复转曲字体比对完成后在「本机没有原字体？去字体找回」下方自动后台发起在线识别（不挡本机候选展示），显示「在线识字体：N 个候选」，每个名字可点击携带字体名跳到字体找回直接搜索；接口不支持/失败/无结果时显示提示并保留原有手动入口。新一次识别会丢弃旧的在线结果；顶部隐私提示改为说明在线比对会发送渲染图和最多 4 个代表字到 likefont.com，不发布社区。
- 实测：服务端接口用诊断图 `geom-1797668537579.png` 沿「滚、长、江、东」4 字约 8.8 秒返回 11 个候选（含华文报隶、青鸟华光隶书、隶书 Regular 等）；无头 Edge 354px/DPR1.75 模拟恢复了完整流程，在线候选自动出现、点击可带入字体找回，无 JS 异常。`npm run typecheck`、`node --check app.js`、`py_compile worker.py` 通过；服务已重启加载新代码。

- 修复（2026-12-19）：用户恢复 ILLUSTRATOR 时提示「识字体网没有接收图片」。根因：识字体网限制上传图宽高 30~3000px、长宽比不超 32 倍，该渲染图 4944×576 上传接口直接返回 422。改为上传第一张代表字裁剪图（约 118×126，天然合规），不再上传整张渲染图；同时只把最多 4 个代表字的裁剪图发给识字体网，隐私提示同步改为「最多 4 个代表字的裁剪图」。识别页 POST 增加偶发 403/302 的同会话重试。实测 ILLUSTRATOR 图约 7 秒返回 12 个候选（Copperplate Gothic 系列等），`npm run typecheck` 通过，服务已重启；`style.css?v=95`、`app.js?v=96`。

### 修复字体找回直接安装完成后的进度卡片横向溢出（2026-12-19）

- 现象：用户搜索 `Copperplate Gothic Bold` 点击「下载并安装」成功后，补齐步骤卡片右侧百分比和步骤明细被裁切/溢出到面板右边界外，顶行同时显示绿色「已安装」和灰色禁用「已安装」按钮。
- 根因：`.fix-row` 与 `.fix-prog` 缺少宽度上限约束，长字体名/长步骤明细在真实 CEP 面板里把弹性行撑宽；直接找回行成功后按钮文字又与状态重复，占用横向空间。
- 修复：`style.css` 给 `.fix-direct / .fix-list / .fix-row / .fix-prog / .fix-bar-meta / .fix-steps / .fix-step` 补齐 `width:100%; min-width:0; max-width:100%`，`.fix-row .fix-name`、`.fix-bar-meta .fix-cur`、`.fix-step-detail` 改为 `flex:1 1 0; width:0` 并保持省略号，`.fix-prog` 增加 `overflow:hidden`，提示文案加 `overflow-wrap:anywhere`；`app.js` 的 `fixFinish` 在直接找回行成功后隐藏重复的灰色按钮，仅保留绿色「已安装」状态。
- 验证：无头 Edge 在 398px / 320px 宽度复现长字体名 + 7 步完成态，`.fix-row` 的 `scrollWidth` 与 `clientWidth` 一致、步骤条右边界回到卡片内，长文本正常省略；`node --check app.js` 通过。版本更新：`style.css?v=96`、`app.js?v=97`。

### 字体找回直接搜索候选改为下拉选择（2026-12-19）

- 需求：字客网直接搜索返回 12 条候选时卡片列表太长；改成下拉形式，点选一个后自动收起，下面只显示所选字体这一条安装进度。
- 实现：`fixRenderDirectHits` 改为渲染 `.fix-pick` 自定义下拉（触发按钮显示「选择候选字体（共 N 个）」/已选字体名，菜单最大高度 236px 可滚动，选项展示字体名 + PS/大小）；点选候选项后菜单收起、按钮显示所选字体名并暂时禁用，立即调用 `fixInstallDirect` 在 `.fix-pick-active` 中显示单条字体行与补齐进度条；安装失败时恢复「重试」按钮，完成或失败后重新启用下拉可换选另一个候选。`fixFinish` 增加恢复 `entry.pickerBtn.disabled`。
- 样式：`style.css` 新增 `.fix-pick / .fix-pick-btn / .fix-pick-val / .fix-pick-caret / .fix-pick-menu / .fix-pick-opt / .fix-pick-name / .fix-pick-sub / .fix-pick-active`；菜单绝对定位悬浮、不撑开卡片，长字体名省略号。
- 验证：无头 Edge 398px 模拟 12 条候选，实测下拉展开 12 项、选中第一项后 `menuHidden=true`、仅剩 1 条 `.fix-hit-row`、进度卡片在卡片宽度内无横向溢出；`node --check app.js` 通过。版本更新：`style.css?v=97`、`app.js?v=98`。

### 修复在线识字体结果偏差大（2026-12-19）

- 现象：用户恢复 `Illustrator`（粗斜体英文）时，在线识字体返回 F37 Beckett / Intro Cond / Salma Alfasans 等明显无关字体。
- 根因：① 英文整行 OCR 的逐字单元会把相邻字母粘连/错分（前三个竖笔识别成「11」、`tr` 合成一个单元、`o` 标成 `0`），`/api/recover/likefont` 只拿到这些坏框，选中 s/a/t 且把 o 的字图标成 0；② `worker.py` 的 `glyph_crops` 把每个字单独缩放到最长边 110px，破坏了字母间相对字高（t 本应比 u 高约 1.2 倍却被缩成一样高），识字体网页手动拼字实际要求同一行所有字共用同一缩放比例；③ 旧裁剪按整字平均亮度反色（粗体字面墨迹占比超 50% 会被误反色），并按框外扩 10% 带进相邻字母残片。
- 修复：
  - 前端 `runLikeFont(chars, lines)` 把当前行文本与行框 `payload.lines` 一起发给 `/api/recover/likefont`；`app.js?v=99`。
  - 服务端路由新增解析 `lines`（text + box），传给 `OcrEngine.glyphCrops(png, items, lines)`；即使没有合格 OCR 单字，只要有待行文本也会继续裁剪。
  - `packages/ocr/worker.py` 新增 `_likefont_line_candidates()`：对拉丁行按行框做连通域切字（过滤 i 点等细小部件），仅当连通域数与去空白文本字数相等时采用，得到精确单字框和文本；重写 `glyph_crops`：不再向外扩边、按四边中位亮度判断底色、裁掉框内多余留白，所有选中字共用同一缩放比例（中位字高对齐到约 116px），居中放到同宽白底画布（近似识字体网页手动拼字图），优先挑选非混淆（跳过 I/l/1/O/0/o）且墨迹面积最大的最多 4 个字。
- 验证：同一个诊断样本 PNG + 行文本「lllustrator」+ 行框重新调用接口，选中字变为 u、s、t、a，LikeFont 返回 Libra Sans Modern Bold Italic / Arimo Bold Italic / Ascender Sans Bold Italic / AscenderSans / Liberation Sans Bold Italic / Arial Bold Italic 等与本地比对一致的粗斜体无衬线候选（此前后台返回 F37 Beckett、Intro Cond 等）；`node --check app.js`、`py_compile worker.py`、`npm run typecheck` 通过，服务已重启（当前 PID 26604）。前端静态版本 `style.css?v=97`、`app.js?v=99`；应用版本仍 1.2.0。

## 发版 1.2.1（2026-12-19）

- 版本号：`package.json` 1.2.0 → **1.2.1**；`apps/cep/CSXS/manifest.xml` 三处同步 1.2.1 / 1.2.1.0。`CHANGELOG.md` 1.2.1 去掉「（待发版）」并写日期，`build/release-notes.md` 从 CHANGELOG 1.2.1 段生成。
- 安装器美化：`tools/installer/FontDeckSetup.cs` 改为浅色 Bento 风格 WinForms 界面——顶栏图标 + 标题 + Win 10/11 小徽标，圆角主卡片、靛紫渐变圆角进度条、百分比、圆角日志区和药丸主按钮；启用进程 DPI 感知并按系统 DPI 手动缩放控件，窗口与文字在 175% 缩放下保持清晰；编译时用 `/win32icon` 嵌入 `assets/icon/FontDeck.ico`（同步更新 `tools/installer/build.cmd` 并转成 CRLF）。
- 体验：安装成功状态文字变绿、失败变红；按钮禁用/悬停配色更柔和。退出安装流程与日志保存路径未变。
- 打包：复用 1.2.0 stage 的 runtime 与 node_modules，`python scripts/build-release.py --reuse-runtime --skip-npm` → `FontDeck-1.2.1.zip`（150.38 MB）、`FontDeck-1.2.1-update.zip`（17.35 MB）；安装器 `build/dist/FontDeck-Setup.exe`（124928 字节，约 122 KB）。抽查 VERSION/package.json/manifest 均为 1.2.1，`likefont.ts` / 新 host.jsx / `app.js?v=99` 在包内。
- 官网：首页只突出新增「字体在线找回」（首屏提示、字体找回卡片、详细功能列表与隐私说明），版本号静态回退改 v1.2.1；版本更新详情页新增 1.2.1 完整条目（1.2.0 去掉「最新」）；下载页同步 1.2.1 文件名/日期和安装器大小，功能页同步版本号、在线识字体说明与隐私措辞。
- 发布：GitHub Release v1.2.1（3 个资产：完整包 / 增量包 / 新版安装器）；代码与官网源码推送 main；官网部署到 Cloudflare Pages `fontdeck-site`。

### 恢复转曲在线识字体交互优化（2026-12-21）

- 需求：字体识别置信度高时不要每次都主动在线查询；候选下方只保留「本机没有原字体？在线查询」，点击直接在当前页启动在线比对，不再跳「字体找回」；在线候选默认只显示前 3 个、其余收起；候选右侧「去字体找回」改为「下载」，复用字体找回的下载安装流程。
- 自动触发：`doMatchFont` 以服务端原始匹配分 `top[0].score < 0.9` 作为「识别低于 90%」的阈值（面板下拉的 Top1 相对百分比恒为 100%，不能直接拿 `rel` 判断）。高置信结果不自动请求 `/api/recover/likefont`，只保留手动「在线查询」；低于阈值仍在后台自动查。字体刚安装返回重新比对时不自动重查（`recSkipAutoOnlineOnce`），避免低分结果反复请求识字体网。
- 在线查询：`runLikeFont` 的结果改为前 3 条展示 +「展开其余 N 个 / 收起」；候选右侧按钮改「下载」；点击后 `recOnlineDownload` 先按候选 `title` 调 `/api/fontke/search` 取 `best`，再复用 `fixInstallDirect` 的登录（未登录弹二维码）→ 下载 → 解压 → 安装步骤条，进度卡片内联显示在在线候选下方；安装成功后带 `recInstalledHint` 在当前页重新比对并自动选中新字体，不跳页、不反复触发自动在线查询。`fixInstallDirect` 新增可选 `onInstalled / onError` 回调，原有字体找回页调用保持原行为；同时只允许一个在线下载任务（`recOnlineDlBusy`）。
- 文案与样式：`app.js` 在线提示/错误文案与 `likefont.ts` 里的「去字体找回」统一改为「在线查询」；`style.css` 新增 `.rec-online-more`、`.rec-online-go` 按钮重置/禁用态、`.rec-online-prog` 内联进度卡片与窄面板约束；静态资源版本 `style.css?v=98`、`app.js?v=100`。`index.html` 资源版本同步。
- 验证：本地 47625 测试服务 + 浏览器 harness（模拟 CEP 几何/匹配/识字体/字客网接口）验证：高置信度（1.42）不自动出在线候选，点「在线查询」出现 5 个候选且只展示前 3 个 +「展开其余 2 个」，展开/收起正常；点击「下载」走完搜索→登录检查→下载安装→重新比对，自动选中新装 `FakeFont` 且再次比对未重复自动在线查询；低置信度（0.72）自动出现在线候选。`node --check app.js` 通过；320px 容器下在线候选 `scrollWidth === clientWidth` 无横向溢出。未升版本号、未打包/发版；为便于本机在 Illustrator 里直接验收，已把 `apps/web` 三个文件（及 `likefont.ts`）同步到本机安装目录 `AppData\Local\FontDeck\app\1.2.1` 的对应位置，关闭并重新打开 FontDeck 面板即可加载新前端（服务端文案待下次重启服务生效）。

### 修复扫码登录确认后卡在「已扫码，请在手机上确认」（2026-12-21）

- 现象：用户点在线候选「下载」后弹出字客网微信登录二维码，手机扫码确认后，面板一直停在「已扫码，请在手机上确认」，底部步骤停在「登录验证 检查登录状态…」，不会继续下载。
- 根因：`fontke-login-debug.log` 显示 03:10:07 已收到微信回调 `200` 并写入 `fkc_fksid`，03:10:14 已跳回 `/user/`，之后 `checkLoginStatus()` 卡在 `isLoggedIn()`（`/ajax/user_info` 偶发挂住，且 `rawFetch` 没有超时）。前端 `showQrLogin()` 是单请求串行轮询，那个 `/api/fontke/login/status` 请求永不返回，导致后续轮询发不出去、界面永远停在扫码态；实际会话此时已经登录成功（03:13 手动调 `login/check` 返回 `loggedIn:true`）。
- 修复：
  - `fontke.ts` 的 `rawFetch` 增加 `AbortController` 超时：普通/登录请求默认 20 秒，`pollLogin` 10 秒、`isLoggedIn`/回跳 15 秒、字体下载 180 秒；超时抛出「字客网响应超时，请稍后重试」。
  - `checkLoginStatus()` 改为状态机 + 后台确认：扫码回调返回 `200` 时立即把阶段置为 `confirming` 并在后台跑「延迟 5 秒 → 跳回落地页 → user_info 确认」，`/api/fontke/login/status` 每次立刻回当前阶段；确认失败或请求超时不挂死，下一次轮询自动重试；成功阶段缓存为 `success`，新二维码 `getLoginQr()` 用代数 `qrGen` 重置旧后台任务。
  - `app.js` 的 `showQrLogin()` 单次状态请求加 15 秒 `AbortController` 超时，超时/报错继续下一轮轮询；静态资源 `app.js?v=101`。
- 验证：`node --check app.js`、`tsc --noEmit` 通过；同步到本机安装目录并重启服务后，`GET /api/fontke/login/check` 返回 `{"ok":true,"loggedIn":true}`（283ms），已保存的登录态有效。重新打开面板后直接点下载即可继续，无需重新扫码；若再触发扫码，确认后由后台确认任务更新为 `success`。

## 发版 1.2.2（2026-12-21）

- 版本号：`package.json` 1.2.1 → **1.2.2**；`apps/cep/CSXS/manifest.xml` 三处同步 1.2.2 / 1.2.2.0。`CHANGELOG.md` 1.2.2 去掉「（待发版）」并写日期 2026-12-21，`build/release-notes.md` 为对应发版说明。
- 打包：复用 1.2.1 stage 的 runtime 与 node_modules，`python scripts/build-release.py --reuse-runtime --skip-npm` → `FontDeck-1.2.2.zip`（150.39 MB）、`FontDeck-1.2.2-update.zip`（17.35 MB）。抽查 VERSION/package.json/manifest 均为 1.2.2，`app.js?v=101`、`style.css?v=98` 与登录超时修复在包内。
- 官网：版本更新详情页新增 1.2.2 完整条目（1.2.1 去掉「最新」）；首页版本号更新为 v1.2.2，只更新「字体在线找回」相关文案，其余更新放版本详情；下载页同步 1.2.2 文件名/日期，功能页同步「在线查询」与候选下载说明。
- 发布：GitHub Release v1.2.2（完整包 / 增量包 / 安装器）；代码与官网源码推送 main；官网部署到 Cloudflare Pages `fontdeck-site`。
- 本机面板：`manifest.xml` / `boot.js` / `host.jsx` 同步到 CEP 扩展目录 `com.fontdeck.panel`。

### 修复自动更新下载 ECONNRESET 与升级后回到旧版（2026-12-21）

- 现象：1.2.1 面板提示 1.2.2 更新，下载报 `read ECONNRESET`；但本机 `current` 实际已指向 `app\1.2.2-r1797834469420`，运行中的服务却还是 `app\1.2.1`，顶栏仍显示 v1.2.1。
- 根因 1：`updater.ts` 下载只尝试一次，直连 GitHub 握手偶发被重置就直接失败（`api.log` 显示 12:10 曾成功装好 1.2.2，14:34 再次尝试时在下载阶段失败）。
- 根因 2：面板壳 `boot.js` 在加载时把 `ROOT` 写死为 `app\1.2.1`，更新后旧服务退出，老面板的 `watch()` 探活发现服务没了，又按旧 ROOT 拉起 1.2.1，导致版本看起来没更新。
- 修复：`updater.ts` 自动重试 5 次 + `Range` 断点续传（416/忽略 Range 自动从头下，401/403/404 不重试），最终失败文案带「手动下载」提示；`update.js` 手动下载按钮改为打开官网下载页 `https://fontdeck-site.pages.dev/download`（`update.js?v=7`）；`boot.js` 每次 `spawnSilently()` 重新解析 `current` 指针（`boot.js?v=6`）；`bridge.js` 支持 `reload` 消息，更新完成后重载顶层面板壳。
- 本机：已同步补丁到 `app\1.2.2`、`app\1.2.2-r1797834469420` 与 CEP 扩展目录，并重启服务确认 `/api/update/info` 返回 `current: 1.2.2`。未升版本号、未重新打包/推送。
