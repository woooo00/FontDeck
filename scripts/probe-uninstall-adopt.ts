/**
 * 一次性验证：卸载一个「不是本工具装的」用户级字体。
 * 跑完自己清理，不动任何真实字体。
 */
import fs from "node:fs";
import path from "node:path";

import { parseFontFile } from "../packages/font-core/src/parse.js";
import {
  makeRegName,
  readLedger,
  uninstallFontByPath,
  userFontsDir,
} from "../packages/win-font/src/installer.js";
import { deleteFontRegistryValue, writeFontRegistryValue } from "../packages/win-font/src/win32.js";

const dir = userFontsDir();
const src = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts", "arial.ttf");
const dst = path.join(dir, "fd_adopt_probe.ttf");

function cleanup() {
  try {
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
  } catch {
    /* ignore */
  }
}

/* 0) 基线 */
if (!fs.existsSync(src)) {
  console.log("FAIL 找不到测试源字体", src);
  process.exit(1);
}
if (fs.existsSync(dst)) cleanup();

/* 1) 造一个「用户在设置里自己装的」字体：文件 + HKCU 登记，台账里没有 */
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(src, dst);
const parsed = parseFontFile(dst, "user");
const face = parsed.faces[0];
const regName = makeRegName(face.family, face.subfamily);
writeFontRegistryValue(regName, dst);

const ledgerBefore = readLedger().records.filter(
  (r) => r.status === "installed" && r.filePath.toLowerCase() === dst.toLowerCase()
).length;

console.log("准备:", {
  file: path.basename(dst),
  family: face.family,
  regName,
  台账已有该文件: ledgerBefore,
});

/* 2) 按路径卸载 */
const r = uninstallFontByPath(dst);
console.log("卸载结果:", r);

/* 3) 断言 */
const checks: Array<[string, boolean]> = [
  ["返回 ok", r.ok === true],
  ["原文件已不在", !fs.existsSync(dst)],
  ["备份文件存在", !!r.backupPath && fs.existsSync(r.backupPath)],
];

const rec = readLedger().records.find(
  (x) => x.backupPath && path.basename(x.backupPath).includes("fd_adopt_probe")
);
checks.push(["台账记了一条 uninstalled", !!rec && rec.status === "uninstalled"]);
checks.push(["台账带 backupPath", !!rec?.backupPath]);

/* 4) 注册表：再删一次应该是 false（说明已经删掉了） */
let stillThere = true;
try {
  stillThere = deleteFontRegistryValue(regName);
} catch {
  stillThere = false;
}
checks.push(["注册表登记已清掉", stillThere === false]);

/* 5) 系统字体必须被拒 */
const sysFont = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts", "arial.ttf");
const rSys = uninstallFontByPath(sysFont);
checks.push(["系统字体被拒", rSys.ok === false && /系统级/.test(rSys.error ?? "")]);

/* 6) 清理备份，别留垃圾 */
if (r.backupPath && fs.existsSync(r.backupPath)) fs.unlinkSync(r.backupPath);

let bad = 0;
for (const [name, pass] of checks) {
  console.log((pass ? "PASS " : "FAIL ") + name);
  if (!pass) bad++;
}
console.log(bad === 0 ? "全部通过" : `${bad} 项失败`);
cleanup();
process.exit(bad === 0 ? 0 : 1);
