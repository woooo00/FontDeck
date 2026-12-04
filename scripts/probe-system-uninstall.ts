/**
 * 不提权跑一遍系统字体卸载脚本，验证备份 / 摘登记 / 删文件 / 结果回传。
 *
 * 用 FD_WIN_FONTS 把「系统字体目录」指到临时目录，不碰 C:\Windows\Fonts。
 * 真正需要管理员的那一步（takeown + Remove-Item）在临时目录里普通权限就能过，
 * 所以这里验的是流程和结果格式，不是权限本身。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ELEVATED_SCRIPT_TEXT } from "../apps/service/src/elevate.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fd-sys-probe-"));
const winFonts = path.join(root, "FakeWinFonts");
const backup = path.join(root, "backup");
const result = path.join(root, "result.json");
const script = path.join(root, "op.ps1");

fs.mkdirSync(winFonts, { recursive: true });
fs.writeFileSync(script, "\uFEFF" + ELEVATED_SCRIPT_TEXT, "utf-8");

/* 造两个「系统字体」：一个真 ttf，一个不存在的路径 */
const srcTtf = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts", "arial.ttf");
const fake = path.join(winFonts, "faketest.ttf");
fs.copyFileSync(srcTtf, fake);
const ghost = path.join(winFonts, "nope.ttf");

const child = spawn(
  "powershell.exe",
  [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
  ],
  {
    env: {
      ...process.env,
      FD_FONT_PATHS: [fake, ghost].join("\n"),
      FD_BACKUP_DIR: backup,
      FD_RESULT_FILE: result,
      FD_WIN_FONTS: winFonts,
      /* 临时目录里不需要改 ACL，跳过 takeown/icacls 才能验到「删掉」这一步 */
      FD_NO_ACL_FIX: "1",
    },
    windowsHide: true,
  }
);

let err = "";
child.stderr.on("data", (b) => (err += String(b)));

child.on("exit", () => {
  const checks: Array<[string, boolean]> = [];
  let parsed: any = null;
  try {
    parsed = JSON.parse(fs.readFileSync(result, "utf-8"));
  } catch {
    /* 下面会判失败 */
  }

  console.log("脚本退出输出:", err.trim() || "(无)");
  console.log("结果:", JSON.stringify(parsed, null, 2));

  checks.push(["结果文件生成", !!parsed]);
  checks.push(["fake 卸载成功", !!parsed?.files?.find((f: any) => f.path === fake && f.ok)]);
  checks.push(["fake 原文件已不在", !fs.existsSync(fake)]);
  const bak = parsed?.files?.find((f: any) => f.path === fake)?.backupPath;
  checks.push(["备份文件存在", !!bak && fs.existsSync(bak)]);
  checks.push([
    "备份大小与原文件一致",
    !!bak && fs.existsSync(bak) && fs.statSync(bak).size === fs.statSync(srcTtf).size,
  ]);
  checks.push([
    "不存在的文件报错且不崩",
    !!parsed?.files?.find((f: any) => f.path === ghost && !f.ok),
  ]);
  checks.push(["整体 ok（至少一个成功）", parsed?.ok === true]);

  let bad = 0;
  for (const [name, pass] of checks) {
    console.log((pass ? "PASS " : "FAIL ") + name);
    if (!pass) bad++;
  }
  console.log(bad === 0 ? "全部通过" : `${bad} 项失败`);

  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(bad === 0 ? 0 : 1);
});
