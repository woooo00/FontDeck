/**
 * 安装台账自检
 *
 * 台账（%LOCALAPPDATA%\FontDeck\installed.json）是「这个字体是我们装的」的唯一凭据：
 * 它坏了，已装字体就变成无人认领的孤儿 —— 面板里看不见、也卸不掉。
 * 所以这里验四件事：
 *
 *   1) 写台账是原子的：写完没有 .tmp 残留，读到的一定是完整 JSON
 *   2) 每次写之前留一份 .bak
 *   3) 主台账损坏时 readLedger 能回退到 .bak，两者都坏也不抛
 *   4) 还原时同名冲突会被拒绝，且不往字体目录里留文件
 *
 * 全程只碰临时目录（把 LOCALAPPDATA 指过去），不动真实字体库。
 * 注册表里那些值是虚构的，删不到东西属于预期。
 *
 *   npx tsx scripts/verify-ledger-atomic.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deleteFontRegistryValue } from "../packages/win-font/src/win32.js";
import { readFontRegistry } from "../packages/font-core/src/registry.js";
import { readLedger, restoreFont, uninstallFont } from "../packages/win-font/src/installer.js";

/*
 * 必须在调用 installer 之前改：它的路径是每次调用时按 env 算的
 * （tsx 把脚本当 CJS 跑，所以这里不能指望 top-level await）
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fd-ledger-"));
process.env.LOCALAPPDATA = TMP;

const DATA = path.join(TMP, "FontDeck");
const FONTS = path.join(TMP, "Microsoft", "Windows", "Fonts");
const LEDGER = path.join(DATA, "installed.json");
const BAK = LEDGER + ".bak";
const FONT_NAME = "LedgerTest-Regular.ttf";
const REG_NAME = "LedgerTest (TrueType)";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
}

function record(status: "installed" | "uninstalled", extra: Record<string, unknown> = {}) {
  return {
    id: "fd_test_1",
    filePath: path.join(FONTS, FONT_NAME),
    fileName: FONT_NAME,
    sourcePath: "C:\\fake\\LedgerTest-Regular.ttf",
    installedAt: new Date().toISOString(),
    fileSize: 12,
    faces: [
      {
        postScriptName: "LedgerTest-Regular",
        family: "LedgerTest",
        subfamily: "Regular",
        regName: REG_NAME,
      },
    ],
    status,
    ...extra,
  };
}

/** 把现场重置成「字体已安装、台账有一条记录」 */
function resetInstalled() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(FONTS, { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(FONTS, FONT_NAME), Buffer.from("not a real font"));
  fs.writeFileSync(
    LEDGER,
    JSON.stringify({ version: 1, records: [record("installed")] }, null, 1),
    "utf-8"
  );
  fs.rmSync(BAK, { force: true });
}

/* ---------------------------------------------------------------- 1. 卸载写台账 */

resetInstalled();
const un = uninstallFont("fd_test_1");

check("卸载成功", un.ok === true, un.error ?? "");
check("字体文件已移出字体目录", !fs.existsSync(path.join(FONTS, FONT_NAME)));
check("备份文件存在", !!un.backupPath && fs.existsSync(un.backupPath));

let ledgerOk = false;
let ledgerStatus = "";
try {
  const parsed = JSON.parse(fs.readFileSync(LEDGER, "utf-8"));
  ledgerOk = Array.isArray(parsed.records) && parsed.records.length === 1;
  ledgerStatus = parsed.records[0]?.status ?? "";
} catch (e: any) {
  ledgerOk = false;
  ledgerStatus = "解析失败：" + e.message;
}
check("台账仍是完整 JSON", ledgerOk, ledgerStatus);
check("台账记录了 uninstalled 状态", ledgerStatus === "uninstalled", ledgerStatus);

const tmpLeft = fs.existsSync(LEDGER + ".tmp");
check("没有 .tmp 残留", !tmpLeft);

let bakStatus = "";
try {
  bakStatus = JSON.parse(fs.readFileSync(BAK, "utf-8")).records?.[0]?.status ?? "";
} catch {
  bakStatus = "";
}
check(".bak 保存的是写之前的那一版", bakStatus === "installed", bakStatus);

/* ---------------------------------------------------------------- 2. 损坏回退 */

fs.writeFileSync(LEDGER, '{"version":1,"records":[{"id":"fd_te', "utf-8");
const recovered = readLedger();
check(
  "主台账损坏时回退到 .bak",
  recovered.records.length === 1 && recovered.records[0].id === "fd_test_1",
  `读到 ${recovered.records.length} 条`
);

fs.writeFileSync(BAK, "not json at all", "utf-8");
const empty = readLedger();
check("主台账和备份都坏时返回空台账", empty.records.length === 0);

/* ---------------------------------------------------------------- 3. 还原冲突 */

resetInstalled();
const backupPath = path.join(DATA, "backup", "2026-01-01T00-00-00-000Z_" + FONT_NAME);
fs.mkdirSync(path.dirname(backupPath), { recursive: true });
fs.writeFileSync(backupPath, Buffer.from("not a real font"));
fs.rmSync(path.join(FONTS, FONT_NAME), { force: true });
fs.writeFileSync(
  LEDGER,
  JSON.stringify(
    { version: 1, records: [record("uninstalled", { backupPath })] },
    null,
    1
  ),
  "utf-8"
);

const conflict = restoreFont("fd_test_1", { existingRegNames: new Set([REG_NAME]) });
check("同名冲突时拒绝还原", conflict.ok === false, conflict.error ?? "");
check("拒绝后没有往字体目录里留文件", !fs.existsSync(path.join(FONTS, FONT_NAME)));
check(
  "拒绝后台账仍是 uninstalled",
  JSON.parse(fs.readFileSync(LEDGER, "utf-8")).records[0].status === "uninstalled"
);

const restored = restoreFont("fd_test_1", { existingRegNames: new Set() });
check("没有冲突时能还原", restored.ok === true, restored.error ?? "");
check("还原后文件回到字体目录", fs.existsSync(path.join(FONTS, FONT_NAME)));
check(
  "还原后台账回到 installed",
  JSON.parse(fs.readFileSync(LEDGER, "utf-8")).records[0].status === "installed"
);

/* ---------------------------------------------------------------- 收尾 */

/*
 * 「还原」那一步是真实调用 restoreFont，会往 HKCU 写一条测试用的字体登记，
 * 指向下面的临时目录。不清理就留下一条指向不存在文件的登记 ——
 * 面板里会多出一个「字体文件已丢失」的僵尸项（第一次跑这个脚本就踩到了）。
 */
deleteFontRegistryValue(REG_NAME);
const leftover = readFontRegistry().filter((e) => e.regName === REG_NAME).length;
check("测试用的注册表登记已清理", leftover === 0, `残留 ${leftover} 条`);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
