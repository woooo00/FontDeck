/**
 * 更新下载地址校验自检
 *
 * 更新包会被当成代码跑（解压出来的 app/ 就是服务本体），所以「允许从哪下」
 * 必须是一条硬规则，而不是「前端给什么就下什么」。
 *
 * 覆盖：协议、账号密码、非标端口、域名白名单、data/update.json 追加放行。
 * 不覆盖（需要真网络/真包）：下载中每一跳重定向的校验、zip 内 VERSION 与
 * package.json 的一致性 —— 这两条在 updater.ts 里实现，靠代码审读保证。
 *
 *   npx tsx scripts/verify-update-guard.ts
 */
import fs from "node:fs";
import path from "node:path";

import { checkDownloadUrl } from "../apps/service/src/updater.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CFG = path.join(ROOT, "data", "update.json");
const CFG_BAK = CFG + ".verify-bak";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
}

function verdict(url: string) {
  return checkDownloadUrl(url);
}

check(
  "GitHub release 资产可以下",
  verdict("https://github.com/owner/fontdeck/releases/download/v1.2.0/FontDeck-1.2.0-update.zip").ok
);
check(
  "GitHub 资产重定向域名可以下",
  verdict("https://objects.githubusercontent.com/github-production-release-asset/1/2?X-Amz-Signature=x").ok
);

const http = verdict("http://github.com/owner/fontdeck/releases/download/v1/x.zip");
check("http 明文被拒", http.ok === false && /https/.test(http.error ?? ""), http.error ?? "");

const evil = verdict("https://evil.example.com/FontDeck-1.2.0-update.zip");
check("白名单外域名被拒", evil.ok === false && /域名/.test(evil.error ?? ""), evil.error ?? "");

const oddPort = verdict("https://github.com:8443/x.zip");
check("非 443 端口被拒", oddPort.ok === false && /端口/.test(oddPort.error ?? ""), oddPort.error ?? "");

const creds = verdict("https://user:pass@github.com/x.zip");
check("带账号密码被拒", creds.ok === false && /账号/.test(creds.error ?? ""), creds.error ?? "");

const tricky = verdict("https://github.com.evil.example/x.zip");
check("域名后缀伪装被拒", tricky.ok === false, tricky.error ?? "");

/* data/update.json 的 updateHosts 是唯一的放行口，验完还原现场 */
let hadCfg = false;
let oldCfg = "";
try {
  oldCfg = fs.readFileSync(CFG, "utf-8");
  hadCfg = true;
  fs.copyFileSync(CFG, CFG_BAK);
} catch {
  /* 没有配置文件就新建一个测试用的 */
}

try {
  fs.mkdirSync(path.dirname(CFG), { recursive: true });
  fs.writeFileSync(
    CFG,
    JSON.stringify({ ...(hadCfg ? JSON.parse(oldCfg) : {}), updateHosts: ["mirror.fontdeck.test"] }),
    "utf-8"
  );
  const mirrored = verdict("https://mirror.fontdeck.test/FontDeck-1.2.0-update.zip");
  check("updateHosts 里列出的镜像可以下", mirrored.ok === true, mirrored.error ?? "");
  const stillEvil = verdict("https://evil.example.com/x.zip");
  check("加了镜像后别的域名仍被拒", stillEvil.ok === false, stillEvil.error ?? "");
} finally {
  if (hadCfg) fs.copyFileSync(CFG_BAK, CFG);
  else fs.rmSync(CFG, { force: true });
  fs.rmSync(CFG_BAK, { force: true });
}

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
