/**
 * 前端静态自检
 *
 * 1) app.js 里 getElementById 的 id，必须在 index.html 或 app.js 自己拼的
 *    模板里出现过。CEP 面板 JS 在 IIFE 里取节点，取到 null 会在启动时
 *    直接抛错、整块面板白屏 —— 这类错误 tsc 和 node --check 都查不出来。
 * 2) 安装预览那几个节点是静态写死的，必须真在 index.html 里。
 * 3) 静态资源带 ?v=N，改完不 bump 会在 Illustrator 里继续跑旧脚本。
 *
 *   npx tsx scripts/verify-web-refs.ts
 */
import fs from "node:fs";
import path from "node:path";

const WEB = path.resolve(import.meta.dirname, "../apps/web");
const html = fs.readFileSync(path.join(WEB, "index.html"), "utf-8");
const js = fs.readFileSync(path.join(WEB, "app.js"), "utf-8");
const css = fs.readFileSync(path.join(WEB, "style.css"), "utf-8");

function collectIds(src: string): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/\bid=["']([^"']+)["']/g)) out.add(m[1]);
  return out;
}

const htmlIds = collectIds(html);
const jsIds = collectIds(js);
const allDeclared = new Set([...htmlIds, ...jsIds]);

const used = new Set<string>();
for (const m of js.matchAll(/getElementById\(\s*["']([^"']+)["']\s*\)/g)) used.add(m[1]);

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
}

const missing = [...used].filter((id) => !allDeclared.has(id)).sort();
check("app.js 引用的 id 都有对应节点", missing.length === 0, missing.join(", "));

/* app.js 在 IIFE 顶层就 getElementById，节点必须在 <script> 之前声明，
   否则运行期拿到 null 直接抛错、面板后半截功能全废（这轮真踩过一次） */
const scriptAt = html.search(/<script[^>]+src=["']app\.js/);
const lateIds = [...used]
  .filter((id) => htmlIds.has(id))
  .filter((id) => {
    const decl = html.search(new RegExp(`\\bid=["']${id}["']`));
    return decl > scriptAt;
  })
  .sort();
check("静态节点都声明在 app.js 之前", scriptAt >= 0 && lateIds.length === 0, lateIds.join(", "));

/* 安装预览是这轮新加的静态结构，缺一个就会在拖入文件时崩 */
const staticIds = ["insMask", "insList", "insGo", "insCancel", "insSub", "insBar", "insProgress"];
const missStatic = staticIds.filter((id) => !htmlIds.has(id));
check("安装预览的静态节点齐全", missStatic.length === 0, missStatic.join(", "));

const insClasses = ["ins-mask", "ins-card", "ins-list", "ins-row", "ins-name", "ins-meta", "ins-state", "ins-track", "ins-bar"];
const missCss = insClasses.filter((c) => !css.includes(`.${c}`));
check("安装预览的样式类齐全", missCss.length === 0, missCss.join(", "));

const cssVer = html.match(/style\.css\?v=(\d+)/)?.[1];
const jsVer = html.match(/app\.js\?v=(\d+)/)?.[1];
check("静态资源带版本号", !!cssVer && !!jsVer, `css=v${cssVer} js=v${jsVer}`);

/* 之前只盯了 app.js / style.css，update.js 漏在外面 —— 漏一个就是「改了没生效」 */
const localAssets = [...html.matchAll(/(?:src|href)=["']([^"'?:]+\.(?:js|css))(\?[^"']*)?["']/g)];
const noVer = localAssets
  .filter((m) => !/\?v=\d+/.test(m[2] ?? ""))
  .map((m) => m[1]);
check("所有本地 js/css 都带 ?v=N", noVer.length === 0, noVer.join(", "));

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
