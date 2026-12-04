/**
 * 索引缓存自检：冷启动 / 热启动 / 文件变更 / 文件删除 / 缓存损坏
 *
 * 全部在临时目录里跑，不碰真实字体目录，也不碰 data/ 下的真缓存。
 *
 *   npx tsx scripts/verify-index-cache.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scanFonts } from "../packages/font-core/src/scan.js";
import {
  CACHE_VERSION,
  createScanCache,
  loadScanCacheFile,
  saveScanCacheFile,
} from "../packages/font-core/src/scanCache.js";

const WIN_FONTS = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts");
const SRC = ["arial.ttf", "georgia.ttf", "consola.ttf", "times.ttf"];

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fontdeck-cache-"));
const userDir = path.join(root, "user");
const systemDir = path.join(root, "system");
const cachePath = path.join(root, "cache.json");
fs.mkdirSync(userDir, { recursive: true });
fs.mkdirSync(systemDir, { recursive: true });

const copies = SRC.map((name) => {
  const dst = path.join(userDir, name);
  fs.copyFileSync(path.join(WIN_FONTS, name), dst);
  return dst;
});

const dirs = { userFontDir: userDir, systemFontDir: systemDir };
const strip = (r: ReturnType<typeof scanFonts>) =>
  JSON.stringify({ faces: r.faces, stats: { ...r.stats, durationMs: 0 } });

try {
  /* ---- 1. 冷启动：没有缓存，全部要解析 ---- */
  const coldCache = createScanCache();
  const t0 = Date.now();
  const cold = scanFonts({ ...dirs, cache: coldCache });
  const coldMs = Date.now() - t0;
  check("冷启动解析全部文件", coldCache.misses === copies.length && coldCache.hits === 0,
    `misses=${coldCache.misses} hits=${coldCache.hits} faces=${cold.faces.length}`);
  check("冷启动产出非空", cold.faces.length >= copies.length, `faces=${cold.faces.length}`);
  saveScanCacheFile(cachePath, dirs, coldCache);
  check("缓存已落盘", fs.existsSync(cachePath));

  /* ---- 2. 热启动：全部命中，结果必须和冷启动一模一样 ---- */
  const warmCache = loadScanCacheFile(cachePath, dirs);
  check("缓存可读回", !!warmCache);
  const t1 = Date.now();
  const warm = scanFonts({ ...dirs, cache: warmCache! });
  const warmMs = Date.now() - t1;
  check("热启动零解析", warmCache!.misses === 0 && warmCache!.hits === copies.length,
    `misses=${warmCache!.misses} hits=${warmCache!.hits}`);
  check("热启动结果与冷启动一致", strip(cold) === strip(warm),
    `${coldMs}ms → ${warmMs}ms`);

  /* ---- 3. 文件被替换：只重解析那一个 ---- */
  fs.copyFileSync(path.join(WIN_FONTS, "verdana.ttf"), copies[0]);
  const changed = scanFonts({ ...dirs, cache: warmCache! });
  check("改过的文件重解析，其余命中",
    warmCache!.misses === 1 && warmCache!.hits === copies.length - 1,
    `misses=${warmCache!.misses} hits=${warmCache!.hits} faces=${changed.faces.length}`);

  /* ---- 4. 文件被删除：条目要跟着清掉 ---- */
  fs.unlinkSync(copies[1]);
  const afterDelete = scanFonts({ ...dirs, cache: warmCache! });
  const stillCached = warmCache!.entries.has(copies[1].replace(/\\/g, "\\").toLowerCase());
  check("删除的文件从缓存里移除", !stillCached);
  check("删除后 face 变少", afterDelete.faces.length < changed.faces.length,
    `${changed.faces.length} → ${afterDelete.faces.length}`);

  /* ---- 5. 缓存损坏：退化成全量，不抛异常 ---- */
  fs.writeFileSync(cachePath, "{ this is not json", "utf-8");
  check("坏缓存当作没有缓存", loadScanCacheFile(cachePath, dirs) === null);

  /* ---- 6. 版本不匹配：作废 ---- */
  fs.writeFileSync(cachePath, JSON.stringify({
    version: CACHE_VERSION - 1, generatedAt: "", dirs: { user: userDir, system: systemDir }, entries: {},
  }), "utf-8");
  check("缓存版本不符时作废", loadScanCacheFile(cachePath, dirs) === null);

  /* ---- 7. 字体目录换了：作废 ---- */
  fs.writeFileSync(cachePath, JSON.stringify({
    version: CACHE_VERSION, generatedAt: "", dirs: { user: "D:\\other", system: systemDir }, entries: {},
  }), "utf-8");
  check("字体目录变化时作废", loadScanCacheFile(cachePath, dirs) === null);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
