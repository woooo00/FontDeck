/*
 * 把 src/admin.html 转成 JS 模块 src/admin-html.js。
 * 这样 worker.js 在 Worker 打包和 Pages Functions 打包下都能直接 import，不依赖 Text 规则。
 *
 * 用法：node scripts/gen-admin-html.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "src", "admin.html"), "utf8");
const esc = html.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
const out =
  "/* 由 src/admin.html 自动生成（node scripts/gen-admin-html.js），不要直接改这个文件 */\n" +
  "export default `" +
  esc +
  "`;\n";
fs.writeFileSync(path.join(root, "src", "admin-html.js"), out, "utf8");
console.log("written src/admin-html.js", out.length, "chars");