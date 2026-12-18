# FontDeck 匿名使用统计服务

Cloudflare Workers + D1，免费额度足够（每天 10 万次请求、D1 每天 500 万行读 / 10 万行写）。

## 它做什么

- `POST /v1/report`：接收插件批量上报的匿名事件（需要 `x-fd-key`）
- `GET  /v1/summary`：插件首页两个数字用的摘要（`{ devices, uses }`）
- `GET  /admin?token=...`：网页看板（累计设备、日活、每日使用次数、功能/版本分布、设备列表、CSV 导出）
- `GET  /admin/data?token=...&days=7|30|90`：看板数据 JSON
- `GET  /admin/csv?token=...&type=day|feature&days=30`：CSV 导出
- `GET  /health`：存活检查

## 当前线上地址（2026-12-18 已部署）

- 服务地址：`https://fontdeck-stats.pages.dev`（Cloudflare Pages + Functions，国内可直连）
- 看板地址：`https://fontdeck-stats.pages.dev/admin?token=fda_8a2214c4c8046ff36cd4a8b6`
- D1 数据库：`fontdeck_stats`（id `218e1f63-d54c-416e-804b-e344aa008501`，账号 403960468@qq.com）
- 注意：`workers.dev` 域名在国内网络被屏蔽（TLS 被重置），所以正式走的是 `pages.dev`；
  `wrangler deploy` 部署的 Worker 版 `https://fontdeck-stats.fdstats2026.workers.dev` 仅作备用。

## 文件

| 文件 | 说明 |
| --- | --- |
| `wrangler.toml` | Worker 版配置：D1 绑定、`REPORT_KEY`、`ADMIN_TOKEN` |
| `schema.sql` | D1 建表：`devices` / `events` |
| `src/worker.js` | 全部接口 + 校验 + 幂等写入（Worker 与 Pages Functions 共用） |
| `src/admin.html` | 看板页面源码；改完执行 `node scripts/gen-admin-html.js` 生成 `src/admin-html.js` |
| `scripts/gen-admin-html.js` | 把 `admin.html` 转成可被 import 的 JS 模块 |
| `pages/wrangler.toml` | Pages 版配置（`pages_build_output_dir = "public"`） |
| `pages/functions/[[path]].js` | Pages Functions 入口，把请求转给 `src/worker.js` |
| `pages/public/index.html` | Pages 站点占位首页 |

## 本地开发

```powershell
cd stats
# 首次
& "<node目录>\npm.cmd" install
# 建本地库（只需一次）
npx wrangler d1 execute fontdeck_stats --local --file=./schema.sql
# 起本地服务（127.0.0.1:8787）
npx wrangler dev --port 8787 --ip 127.0.0.1
```

本地联调时，在插件安装目录 `data/stats.json` 写：

```json
{ "url": "http://127.0.0.1:8787", "key": "fdk_853ff68aee7e0254c4429c34562459bf" }
```

本地数据在 `stats/.wrangler/state/`，删掉即可清空。

## 部署到线上（免费）

1. 登录 Cloudflare（会打开浏览器，需要账号授权一次；注意授权页只有约 2 分钟）：

   ```powershell
   cd stats
   npx wrangler login
   ```

2. 创建线上 D1 数据库：

   ```powershell
   npx wrangler d1 create fontdeck_stats
   ```

   把输出里的 `database_id` 填进 `wrangler.toml` 和 `pages/wrangler.toml` 的 `[[d1_databases]]`。

3. 建表：

   ```powershell
   npx wrangler d1 execute fontdeck_stats --remote --file=./schema.sql
   ```

4. 发布 Pages 版（正式用这个，国内可直连）：

   ```powershell
   cd pages
   npx wrangler pages project create fontdeck-stats --production-branch=main   # 只需一次
   npx wrangler pages deploy public
   ```

   地址为 `https://fontdeck-stats.pages.dev`。

5. 回填到插件：把地址和 `REPORT_KEY` 写进 `apps/service/src/stats.ts` 顶部的
   `DEFAULT_URL` / `DEFAULT_KEY`；客户端 `data/stats.json` 只留 `{"enabled":true}`。

6. 看板地址（请当密码保存，不要外发）：

   ```
   https://fontdeck-stats.pages.dev/admin?token=fda_8a2214c4c8046ff36cd4a8b6
   ```

### 备用：Worker 版

`npx wrangler deploy` 是 Worker 版（地址 `https://fontdeck-stats.<子域>.workers.dev`）。
`workers.dev` 域名在国内网络被屏蔽，一般访问不了，只当海外备用，不影响 Pages 版。

### 常见坑

- **邮箱验证**：Cloudflare 要求账号邮箱验证后才能发布 Worker，看板/Pages 也可能被拦；验证后等 1~2 分钟再试。
- **workers.dev 子域**：新账号首次发布前需要先注册一个 workers.dev 子域（本账号已注册 `fdstats2026`）。
- **国内网络**：`*.workers.dev` 直连会被 TLS 重置；`*.pages.dev` 可直连（实测约 1 秒响应）。

## 隐私口径

插件只上传：随机生成的匿名设备标识（UUID）、事件名、日期（北京时间）、插件版本号、系统与架构。
**不传**字体名、文档名、文件名、路径或任何可识别个人的信息。面板顶栏的「已装 N 台 · 使用 M 次」点开可关闭统计，关闭后立即停报并清空未发队列。

## 事件清单

| 事件 | 含义 | 算「使用次数」 |
| --- | --- | --- |
| `app_open` | 面板/服务启动（含每日心跳） | 否，只算日活 |
| `apply_font` | 应用字体到选区 | 是 |
| `install_font` | 安装字体 | 是 |
| `uninstall_font` | 卸载字体 | 是 |
| `recover_scan` | 恢复转曲 · 识别 | 是 |
| `recover_apply` | 恢复转曲 · 应用 | 是 |
| `fix_scan` | 字体找回 · 扫描 | 是 |
| `fix_download` | 字体找回 · 下载补齐成功 | 是 |
| `fix_similar` | 字体找回 · 换近似字体成功 | 是 |