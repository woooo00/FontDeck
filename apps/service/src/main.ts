/**
 * FontDeck 本地服务
 *
 * 只绑定 127.0.0.1，提供：字体索引查询、SVG 预览、静态 UI。
 * 启动时全量扫描一次（约 1.5s），之后常驻内存。
 *
 * 用法：npx tsx apps/service/src/main.ts
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scanFonts, defaultFontDirs } from "../../../packages/font-core/src/scan.js";
import { parseFontFile } from "../../../packages/font-core/src/parse.js";
import {
  createScanCache,
  loadScanCacheFile,
  saveScanCacheFile,
  type ScanCache,
} from "../../../packages/font-core/src/scanCache.js";
import { renderCached } from "../../../packages/font-core/src/preview.js";
import { recognizeScan, isSafeRecoverPath } from "../../../packages/recover/src/pipeline.js";
import { getOcrEngine } from "../../../packages/ocr/src/client.js";
import { matchFont } from "../../../packages/recover/src/fontMatch.js";
import {
  buildRegistryLookup,
  findRegistration,
  readFontRegistry,
} from "../../../packages/font-core/src/registry.js";
import {
  familyKeyOf,
  stripStyleTokens,
  tokenizeFamily,
} from "../../../packages/font-core/src/family.js";
import {
  fontBackupDir,
  installFontFile,
  listInstalled,
  makeRegName,
  readLedger,
  recordSystemUninstall,
  restoreFont,
  uninstallFont,
  uninstallFontByPath,
  userFontsDir,
} from "../../../packages/win-font/src/installer.js";
import { runElevatedUninstall } from "./elevate.js";
import type { FontFace, FontIndex } from "../../../packages/font-core/src/types.js";
import type { FontkeHit } from "./fontke.js";
import { checkDownloadUrl, getUpdateState, isBusy, isInstalledCopy, startUpdate } from "./updater.js";
import {
  bestHit,
  checkLoginStatus,
  downloadFont,
  getLoginQr,
  isLoggedIn,
  logout,
  searchFonts,
  searchVariants,
} from "./fontke.js";
import { identifyByLikeFont } from "./likefont.js";
import {
  getStatsSettings,
  initStats,
  isStatsEventName,
  setStatsEnabled,
  statsStart,
  statsSummary,
  statsTrack,
} from "./stats.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");


/** 把用户报的问题 + 当前识别上下文压成一段可直接复制的诊断文本 */
function buildReportText(id: string, body: any): string {
  const ctx = body.context ?? {};
  const geom = ctx.geom ?? {};
  const rec = ctx.recognize ?? {};
  const st = rec.stats ?? {};
  const font = ctx.font ?? {};
  const apply = ctx.apply ?? {};
  const ui = ctx.ui ?? {};
  /* 环境：宿主版本可能只在 recover 流程里才拿到，这里统一兜一层 */
  const env = body.env ?? {};
  const host = env.host ?? {};
  const aiVersion = body.appVersion || host.appVersion || "未知";
  const L: string[] = [];
  const push = (s = "") => L.push(s);

  push(`=== FontDeck 诊断日志 ${id} ===`);
  push(`时间：${new Date().toLocaleString("zh-CN")}`);
  push(
    `AI：${aiVersion}   面板：${body.uiVersion || "未知"}   服务：${body.serviceGeneratedAt || "未知"}`
  );
  push(`问题：${(body.issues || []).join("、") || "未选择"}`);
  if (body.note) push(`备注：${body.note}`);

  push("");
  push("--- 几何 / 输入 ---");
  push(
    `画布 ${geom.w ?? "?"}×${geom.h ?? "?"}，轮廓 ${geom.shapeCount ?? "?"} 条，scale ${geom.scale ?? "?"}，origin (${geom.originX ?? "?"}, ${geom.originY ?? "?"})`
  );
  push(`选区内真实文本框 ${geom.textFrames ?? "?"}，墨迹占比 ${rec.gear?.inkRatio ?? "?"}`);
  /* 竖排时 bands 是 x 区间（从右到左），不标方向会被当成 y 区间误读 */
  const orient: string = String(
    rec.orientation ?? geom.orientation ?? body.env?.orientation ?? "h"
  );
  push(
    (orient === "v" ? "列分界 bands（x 区间，右→左）：" : "行分界 bands（y 区间，上→下）：") +
      JSON.stringify(rec.bands ?? geom.bands ?? [])
  );
  if (rec.skew) {
    push(
      `倾斜：检测到 ${rec.skew.angle}°，已自动摆正；下面的行墨迹框是摆正后坐标系，恢复位置已逆变换回原稿`
    );
  }
  push(`渲染图：${rec.png || "无"}`);
  push(`标注图：${rec.debugImage || "无"}`);

  push("");
  push("--- 识别 ---");
  push(
    `聚类 ${st.rows ?? "?"} 行 / ${st.chars ?? "?"} 单元 / 字高 ${st.charHeight ?? "?"} / 强制切开 ${st.splitBlocks ?? "?"} 块 / 空白 ${st.emptyCount ?? "?"}`
  );
  push(`耗时 ${st.durationMs ?? rec.gear?.totalMs ?? "?"}ms`);
  /*
   * 倒转自检：整块文字旋转 180° 会让 OCR、字体、字号、位置同时崩，
   * 用户会一次报五个问题。日志里必须显式留痕，否则下次又当成五个
   * 独立 bug 逐个排查。翻正读到的原文也留一份，方便直接回填。
   */
  if (rec.likelyFlipped180) {
    push(
      `  ⚠ 疑似整块旋转 180°：原图 OCR 平均 ${rec.ocrAvg ?? "?"} / 翻正 ${rec.flipAvg ?? "?"}`
    );
    if (rec.flipText) push(`  翻正后原文：${JSON.stringify(rec.flipText)}`);
  }
  if (st.charOcrSkipped) push("  逐字 OCR：长文已跳过（提速），位置框仍保留");
  const usedEngines = Array.from(
    new Set(
      (Array.isArray(rec.lines) ? rec.lines : [])
        .map((l: any) => l && l.engine)
        .filter(Boolean)
    )
  );
  if (usedEngines.length) push(`  识别引擎：${usedEngines.join(", ")}`);
  const ls = Array.isArray(rec.lines) ? rec.lines : [];
  if (ls.length) {
    ls.forEach((l: any, i: number) =>
      push(`  行${i + 1} [${Number(l.score || 0).toFixed(3)}] ${JSON.stringify(l.text ?? "")}`)
    );
    /* 行墨迹框是字号闭环的真值，宽度取错会直接把字号放大，日志里留一份 */
    push(
      `  行墨迹框 [l,t,r,b] px：${JSON.stringify(
        ls.map((l: any) => (l.box ? [l.box.l, l.box.t, l.box.r, l.box.b] : null))
      )}`
    );
    /* 行级几何：字宽比 / 密度 / 倾角 —— 「字体不对」类问题先看这三项 */
    const withStats = ls.filter((l: any) => l && l.stats);
    if (withStats.length) {
      push(
        `  行级几何（字宽比/密度/倾角）：` +
          withStats
            .map(
              (l: any) =>
                ` ${Number(l.stats.width || 0).toFixed(2)}/${Number(
                  l.stats.density || 0
                ).toFixed(2)}/${Number(l.stats.angle || 0).toFixed(2)}°`
            )
            .join(" |")
      );
    }
  } else {
    push("  整行识别：无结果");
  }
  const cs = Array.isArray(rec.chars) ? rec.chars : [];
  if (cs.length) {
    push(
      `  逐字（前 ${Math.min(cs.length, 24)}）：` +
        cs
          .slice(0, 24)
          .map((c: any) => `${c.ch || "□"}${Number(c.score || 0).toFixed(2)}`)
          .join(" ")
    );
  }

  push("");
  push("--- 字体 ---");
  if (Array.isArray(font.candidates) && font.candidates.length) {
    push(`模式 ${font.mode || "?"}，耗时 ${font.durationMs ?? "?"}ms`);
    /*
     * 字体比对用的文本必须留一份：整行比对是拿这句话去渲染每个候选的，
     * OCR 错一个字母就会把排名带歪。用户粘了原文重跑后，这里会变成原文，
     * 一眼能分清「推荐是基于识别结果」还是「基于用户原文」。
     */
    if (font.lines?.length) {
      push(
        `  比对文本：${font.lines
          .map((l: any) => JSON.stringify(String(l.text ?? "")))
          .join(" / ")}`
      );
    }
    /*
     * 最高分低于 0.6 时，整行比对根本没找到像的字体（正常稿 0.84~0.99）。
     * 相对百分比仍会显示「100%」，很容易被当成推荐可信 —— 明说不可信。
     */
    const topScore = Number(font.candidates[0]?.score ?? 0);
    if (topScore > 0 && topScore < 0.6) {
      push(
        `  ⚠ 最高相似度仅 ${topScore.toFixed(4)}（正常稿 0.84 以上），推荐不可信；多半是识别文本或字形本身有问题`
      );
    }
    font.candidates.slice(0, 6).forEach((c: any) =>
      push(`  ${c.familyZh || c.family} ${c.subfamily || ""}  ${c.score}  ${c.rel}%`)
    );
  } else {
    push("  未执行或失败");
  }

  push("");
  push("--- 恢复 ---");
  if (apply.ok !== undefined) {
    push(
      `创建 ${apply.created} 个文本框 / ${apply.rows} 行，字体 ${apply.font || "（默认）"}`
    );
    if (apply.calib) {
      push(
        `校准：字号 ${apply.calib.size}pt，字距 ${apply.calib.tracking}，行宽 ${apply.calib.actualW} → ${apply.calib.targetW}pt`
      );
      /*
       * 宽度闭环自检：字号有「墨迹高 × 1.4」的高度上限，一旦识别出的
       * 文本比原文短很多（漏字 / 乱码），要撑到目标行宽所需的字号会被
       * 上限卡住，整行文字就缩成一团。以前这个失败是静默的，日志里
       * 只有一串看不出问题的数字；现在直接把偏差标出来。
       */
      const tw = Number(apply.calib.targetW || 0);
      const aw = Number(apply.calib.actualW || 0);
      if (tw > 0 && aw > 0) {
        const dev = ((aw - tw) / tw) * 100;
        /* 5% 就能肉眼看出偏小/偏挤了；旧阈值 10% 会漏掉 9% 的偏差 */
        if (Math.abs(dev) > 5) {
          push(
            `  ⚠ 宽度闭环未收敛：实际比目标${dev < 0 ? "短" : "长"} ${Math.abs(dev).toFixed(1)}%（字号被高度上限卡住，文字会明显偏小/偏挤）`
          );
        }
      }
      /*
       * 字号自检：一行里同时有升部（b/t）和降部（,）时，墨迹高约等于 1.1 倍
       * 字号，所以 size/墨迹高 正常在 0.87~1.35。字号是拿「整行宽度」闭环算的，
       * 字体选错时会被一起带偏，用户会同时报「字号不对 / 字距不对 / 位置不对」。
       * 把这个比值写出来，一眼就能分清是几何换算的问题还是字体选错连带的。
       *
       * 阈值取 0.87 而不是 0.9：实测 FD-20261117-142243 算出 0.895，只是贴着
       * 下界就被报成「已偏离」，反而误导人去查字号。
       *
       * 但 0.87~1.35 只适合字面率正常的西文；隶书这类低字面率字体
       * （inkHeight≈0.635）的字号/墨迹高天然接近 1.57，拿西文区间会误报
       * 「字体选错」。所以优先用所选字体的 inkHeight 反推它的正常区间。
       */
      const ink = ls[0]?.doc?.h;
      if (ink > 0 && apply.calib.size > 0) {
        const ratio = apply.calib.size / ink;
        const chosenName = String(
          ui.requestedFont || ui.fontName || apply.font || ""
        ).trim();
        let chosenInk = 0;
        const cands = Array.isArray(font.candidates) ? font.candidates : [];
        if (chosenName) {
          for (const c of cands) {
            if (!c) continue;
            const names = [
              c.postScriptName,
              c.family,
              c.familyZh,
              `${c.familyZh || c.family || ""} ${c.subfamily || ""}`.trim(),
            ];
            if (names.indexOf(chosenName) >= 0) {
              chosenInk = Number(c.inkHeight || 0);
              break;
            }
          }
        }
        if (chosenInk > 0.05) {
          const expected = 1 / chosenInk;
          const lo = expected * 0.9;
          const hi = expected * 1.1;
          const bad = ratio < lo || ratio > hi;
          push(
            `  字号自检：墨迹高 ${Number(ink).toFixed(2)}pt，字号/墨迹高 ${ratio.toFixed(2)}` +
              `（${chosenName} 墨迹率 ${chosenInk}，正常 ${lo.toFixed(2)}~${hi.toFixed(2)}${bad ? "，已偏离，多半是字体选错连带" : "，正常"}）`
          );
        } else {
          const bad = ratio < 0.87 || ratio > 1.35;
          push(
            `  字号自检：墨迹高 ${Number(ink).toFixed(2)}pt，字号/墨迹高 ${ratio.toFixed(2)}` +
              `（西文正常 0.87~1.35${bad ? "，已偏离，多半是字体选错连带" : "，正常"}）`
          );
        }
      }
    }
    if (apply.errors?.length) push(`错误：${apply.errors.join("；")}`);
  } else {
    push("  未执行");
  }

  push("");
  push("--- 面板当前状态 ---");
  push(`整行框内容：${JSON.stringify(ui.lineText ?? "")}`);
  push(`选中字体：${ui.fontName || "（无）"}`);
  /* 手动框与下拉是两个元素，谁生效只有记录才知道 */
  if (ui.fontManual) push(`手动指定：${ui.fontManual}`);
  if (ui.requestedFont) push(`恢复请求字体：${ui.requestedFont}`);
  if (ui.autoSegment) push("行内分段：整行分数低，服务端自动拆的");
  /* 行内分段：用户拆了几段、每段认成什么，排查「一段字体不对」全靠它 */
  if (Array.isArray(ui.segments) && ui.segments.length) {
    push(`行内分段：${ui.segments.length} 段`);
    ui.segments.forEach((s: any, i: number) => {
      push(
        `  段${i + 1} ${JSON.stringify(String(s?.text ?? ""))} 字体 ${s?.font || "（未比）"}` +
          (typeof s?.score === "number" ? ` 置信度 ${s.score}` : "")
      );
    });
  }
  if (ui.lastError) push(`最近报错：${ui.lastError}`);

  push("");
  push("--- 排版整理 trace（最近一次按行拆分）---");
  /*
   * ExtendScript.dll 原生崩溃不留 JS 堆栈，AI 侧的步进日志是唯一线索。
   * 附在诊断日志里，用户贴一份文本就能看到崩在哪一步。
   */
  try {
    const tracePath = path.join(recoverDir(), "split-trace.log");
    if (fs.existsSync(tracePath)) {
      const tl = fs.readFileSync(tracePath, "utf-8").split(/\r?\n/).filter(Boolean);
      tl.slice(-25).forEach((l) => push("  " + l));
    } else {
      push("  无（本次会话没点过按行拆分）");
    }
  } catch (e: any) {
    push("  读取失败：" + String(e?.message ?? e));
  }

  push("");
  push("--- 环境 ---");
  {
    /* 宿主（Illustrator）与 CEP 是两个版本号，混在一起看会误判：
       「AI 29.6 但 CEP 10」说明面板跑在降级环境里，界面走样是预期的 */
    push(
      `Illustrator：${aiVersion}` +
        (host.appName ? ` (${host.appName})` : "") +
        (host.appLocale ? `  语言 ${host.appLocale}` : "")
    );
    push(`CEP：${env.cep || "未知"}   Chromium：${env.chrome || "未知"}`);
    push(
      `系统：${env.platform || "?"}   DPR ${env.dpr ?? "?"}   屏幕 ${env.screen || "?"}   面板 ${env.panel || "?"}`
    );
    push(
      `CPU ${env.cpu ?? "?"} 核   内存 ${env.mem ?? "?"} GB   UA：${env.ua || "?"}`
    );
    /* 服务端自己的运行环境：同一台机器上可能同时装了 Node 和便携运行时，
       出问题时需要确认服务是被哪个解释器拉起来的 */
    push(
      `服务进程：pid ${process.pid}  Node ${process.version}  ${os.platform()} ${os.release()}  ` +
        `${os.cpus().length} 核  ${Math.round(os.totalmem() / 1073741824 * 10) / 10} GB  ` +
        `已运行 ${Math.round(process.uptime())}s`
    );
  }

  push("");
  push("--- 文件 ---");
  push(`完整上下文：data/feedback/${id}.json`);
  push(`本报告：data/feedback/${id}.txt`);
  if (rec.png) push(`渲染图：${rec.png}`);
  if (rec.debugImage) push(`标注图：${rec.debugImage}`);
  return L.join("\n");
}

/**
 * 转曲恢复的临时图目录。
 * 和 AI 侧、pipeline 的路径白名单必须是同一个地方，
 * 否则 recognizeScan 会以「拒绝读取工作目录之外的图片」把请求打回。
 */
function recoverDir(): string {
  const dir = path.join(
    process.env.LOCALAPPDATA ?? "C:\\Users\\6\\AppData\\Local",
    "FontDeck",
    "recover"
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const HOST = "127.0.0.1";
const PREFERRED_PORT = Number(process.env.FONTDECK_PORT ?? 47615);

/* ------------------------------------------------------------------ */
/* 索引                                                                */
/* ------------------------------------------------------------------ */

let index: FontIndex | null = null;

/** 按家族分组的索引：一个家族一张卡，而不是一个字重一张卡 */
interface FamilyGroup {
  key: string;
  name: string;
  family: string;
  familyZh?: string;
  rep: FontFace;
  faces: FontFace[];
  hasCJK: boolean;
  category: string;
  scope: string;
  health: string;
  isVariable: boolean;
  /** faceId → 字重列表里显示的名字。同家族撞名时会自动加前缀区分 */
  labels: Map<string, string>;
}

let families: FamilyGroup[] = [];
let faceById = new Map<string, FontFace>();

/* ------------------------------------------------------------------ */
/* 相似度与重复（由 scripts/build-neighbors.ts 预生成）                  */
/* ------------------------------------------------------------------ */

interface NeighborData {
  generatedAt: string;
  stats: { similar: number; hashed: number; dupGroups: number };
  /** faceId → top-N 相似字体，已按分数降序 */
  byId: Record<string, { id: string; s: number }[]>;
  hashById: Record<string, string>;
  dupGroups: string[][];
}

let neighbors: NeighborData | null = null;
/** 文件内容重复的 face */
let dupByHash = new Set<string>();
/** faceId → 同组其它 faceId */
let dupPartnerOf = new Map<string, string[]>();
/**
 * 内容重复组里的「多余副本」。
 *
 * 同一款字体同时装在系统目录和用户目录时，字重列表会多出一倍条目，
 * 而且两行显示完全一样（都是 Regular · 400），用户没法选也不该看到。
 * 每组只留一个代表，其余的从列表里略去——详情页的「内容重复」提示里依然能点进去。
 */
let dupExtra = new Set<string>();

function loadNeighbors(): NeighborData | null {
  if (neighbors) return neighbors;
  try {
    neighbors = JSON.parse(
      fs.readFileSync(path.join(ROOT, "data", "neighbors.json"), "utf-8")
    );
  } catch {
    // 没建过索引不该让服务起不来，静默降级成「没有相似度为能」
    neighbors = null;
    return null;
  }

  for (const g of neighbors!.dupGroups) {
    for (const id of g) {
      dupByHash.add(id);
      dupPartnerOf.set(
        id,
        g.filter((x) => x !== id)
      );
    }
    /* 选代表：优先字形多的（通常是完整版而非子集），其次按组内原顺序 */
    let rep = g[0];
    let best = -1;
    for (const id of g) {
      const f = faceById.get(id);
      const score = f ? f.glyphCount : 0;
      if (score > best) {
        best = score;
        rep = id;
      }
    }
    for (const id of g) if (id !== rep) dupExtra.add(id);
  }
  return neighbors;
}

/** 代表 face 打分：能正常显示的优先 */
function repScore(f: FontFace): number {
  let s = 0;
  if (f.health === "ok") s += 100;
  if (f.health === "suspicious") s -= 50;
  if (f.health === "unregistered") s -= 20;
  if (f.registered) s += 30;
  if (!f.duplicateOf) s += 40;
  return s;
}

/**
 * 字重列表的显示名。
 *
 * 家族合并后会出现撞名，逐级处理，只在真的撞了才加料：
 *
 * 一级 —— 正常情况就是 subfamily（Regular / Bold / Italic）。
 *
 * 二级 —— Franklin Gothic Book / Heavy / Medium 三个家族的 subfamily 都叫 Regular，
 * 列出来是三行一模一样的。把家族名里被去掉的款式词补回来（Book Regular / Heavy Regular）。
 *
 * 三级 —— Arial 装了三个 ArialMT，PostScript 名、subfamily 字重全都一样，
 * 家族名里也没有款式词可补，只剩文件名能区分（Regular · arial）。
 *
 * 刻意不把字重数字拼进名字：右侧那一列已经显示字重值了，拼进来会变成
 * 「Regular · 400 · arial … 400」，重复且挤。
 */
function variantLabels(faces: FontFace[]): Map<string, string> {
  const base = (f: FontFace) => (f.subfamily || "Regular").trim();
  const counts = new Map<string, number>();
  for (const f of faces) counts.set(base(f), (counts.get(base(f)) ?? 0) + 1);

  const out = new Map<string, string>();

  /* 一级 + 二级 */
  for (const f of faces) {
    const b = base(f);
    if ((counts.get(b) ?? 0) <= 1) {
      out.set(f.id, b);
      continue;
    }
    const full = tokenizeFamily(f.family);
    const kept = stripStyleTokens(full);
    const removed = full.slice(kept.length).join(" ");
    out.set(f.id, removed ? `${removed} ${b}` : b);
  }

  /* 三级：还撞名就补文件名 */
  const tally = new Map<string, number>();
  out.forEach((label) => tally.set(label, (tally.get(label) ?? 0) + 1));
  for (const f of faces) {
    const label = out.get(f.id)!;
    if ((tally.get(label) ?? 0) <= 1) continue;
    const stem = (f.fileName || "").replace(/\.[^.]+$/, "") || f.postScriptName;
    out.set(f.id, `${label} · ${stem}`);
  }

  return out;
}

function buildFamilies(idx: FontIndex): FamilyGroup[] {
  const map = new Map<string, FontFace[]>();
  for (const f of idx.faces) {
    if (!f.postScriptName) continue;
    // 同一份文件的第二份副本不进列表，否则字重里会出现两行一模一样的条目
    if (dupExtra.has(f.id)) continue;
    // 用归一化后的英文家族名归键：中文名有的 face 有、有的没有，用它归会把同一款拆开
    const key = familyKeyOf(f.family, f.postScriptName);
    if (!key) continue;
    const arr = map.get(key);
    if (arr) arr.push(f);
    else map.set(key, [f]);
  }

  const out: FamilyGroup[] = [];
  map.forEach((faces, key) => {
    const sorted = [...faces].sort(
      (a, b) => repScore(b) - repScore(a) || b.glyphCount - a.glyphCount
    );
    const rep = sorted[0];
    out.push({
      key,
      name: (rep.familyZh || rep.family || rep.postScriptName).trim(),
      family: rep.family,
      familyZh: rep.familyZh,
      rep,
      faces: sorted,
      hasCJK: rep.hasCJK,
      category: rep.category,
      scope: rep.scope,
      health: rep.health,
      isVariable: rep.isVariable,
      labels: variantLabels(sorted),
    });
  });

  return out;
}

/**
 * 解析缓存放在内存里复用：装完字体会 invalidateIndex() 重扫，
 * 那次重扫只需要解析新装的那一个文件，其余全部命中。
 */
let scanCache: ScanCache | null = null;

function indexCachePath(): string {
  /*
   * 允许用 FONTDECK_CACHE_FILE 指到别处。
   *
   * 起因很具体：缓存文件在仓库 data/ 下，但有效性依赖「字体目录」。
   * 用隔离的 LOCALAPPDATA 起测试实例时，它会把正式缓存覆盖成
   * 「临时目录 + 一半字体」的版本，正式服务下次启动只能全量重扫。
   */
  return process.env.FONTDECK_CACHE_FILE || path.join(ROOT, "data", "font-cache.json");
}

function loadIndex(): FontIndex {
  if (index) return index;
  const t0 = Date.now();
  const dirs = defaultFontDirs();
  if (!scanCache) {
    scanCache = loadScanCacheFile(indexCachePath(), dirs) ?? createScanCache();
  }

  process.stdout.write("扫描字体...");
  index = scanFonts({ cache: scanCache });
  const cost = Date.now() - t0;

  /* 没有新解析、也没剪枝就不用重写 520KB 的缓存文件 */
  if (scanCache.dirty) saveScanCacheFile(indexCachePath(), dirs, scanCache);

  process.stdout.write(
    ` ${index.stats.parsedFaces} face / ${cost}ms` +
      `（命中 ${scanCache.hits} 文件 / 解析 ${scanCache.misses}）${scanCache.dirty ? "" : " · 缓存无需重写"}\n`
  );

  faceById = new Map(index.faces.map((f) => [f.id, f]));

  /*
   * 必须先加载重复表再分组：分组时要把「多余副本」剔掉，
   * 否则同一款字体的系统级和用户级两份会各占一行字重。
   */
  const nb = loadNeighbors();

  const t1 = Date.now();
  families = buildFamilies(index);
  process.stdout.write(`分组家族 ${families.length} 个 / ${Date.now() - t1}ms\n`);

  process.stdout.write(
    nb
      ? `相似度 ${nb.stats.similar} 个 · 内容重复 ${nb.stats.dupGroups} 组（已折叠 ${dupExtra.size} 份多余副本）\n`
      : `未找到 data/neighbors.json，相似度与重复检测不可用\n`
  );

  return index;
}

/* ------------------------------------------------------------------ */
/* 查询                                                                */
/* ------------------------------------------------------------------ */

interface Query {
  q: string;
  cat: string;
  lang: string;
  scope: string;
  health: string;
  /** "" 不筛 | "1" 同名重复（PostScript 名撞车）| "hash" 文件内容完全相同 */
  dup: string;
  offset: number;
  limit: number;
}

function parseQuery(url: URL): Query {
  return {
    q: (url.searchParams.get("q") ?? "").trim().toLowerCase(),
    cat: url.searchParams.get("cat") ?? "",
    lang: url.searchParams.get("lang") ?? "",
    scope: url.searchParams.get("scope") ?? "",
    health: url.searchParams.get("health") ?? "",
    dup: url.searchParams.get("dup") ?? "",
    offset: Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0),
    limit: Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 60) || 60)),
  };
}

/**
 * 同一款字体装了两份时（本机用户目录 + 系统目录），按 PostScript 名去重。
 *
 * 索引阶段已经用 duplicateOf 标好了「哪一份是副本」，canonical 那份
 * （已注册 > 系统目录 > 文件更大）不带 duplicateOf。这里再去一次重的，
 * 是为了兜住两种情况：
 *   1) canonical 那份文件坏了（missing-file）被过滤掉了，副本还能用；
 *   2) 副本先被扫到。
 *
 * 不去重的后果：字体比对的前 12 名里，同一款字体占两格，真身被挤出去；
 * 手动搜索框也会列出两个「Arial Regular」，让人以为系统装坏了。
 */
function dedupeByPostScriptName(faces: FontFace[]): FontFace[] {
  const seen = new Map<string, FontFace>();
  const out: FontFace[] = [];
  for (const f of faces) {
    const key = (f.postScriptName ?? "").trim().toLowerCase();
    if (!key) {
      out.push(f);
      continue;
    }
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, f);
      out.push(f);
      continue;
    }
    /* 已有了一份：如果新来的是 canonical，就换掉原来的副本 */
    if (!f.duplicateOf && prev.duplicateOf) {
      const at = out.indexOf(prev);
      if (at >= 0) out[at] = f;
      seen.set(key, f);
    }
  }
  return out;
}

function matches(f: FontFace, q: Query): boolean {
  if (q.cat && f.category !== q.cat) return false;
  if (q.scope && f.scope !== q.scope) return false;
  if (q.health && f.health !== q.health) return false;
  if (q.dup === "1" && !f.duplicateOf) return false;
  if (q.dup === "hash" && !dupByHash.has(f.id)) return false;
  if (q.lang === "cjk" && !f.hasCJK) return false;
  if (q.lang === "latin" && f.hasCJK) return false;
  if (q.q) {
    const hay = [
      f.family,
      f.familyZh ?? "",
      f.subfamily,
      f.subfamilyZh ?? "",
      f.postScriptName,
      f.fullName ?? "",
      f.fileName,
    ]
      .join(" ")
      .toLowerCase();
    if (!hay.includes(q.q)) return false;
  }
  return true;
}

function matchesFamily(g: FamilyGroup, q: Query): boolean {
  if (q.cat && g.category !== q.cat) return false;
  if (q.scope && g.scope !== q.scope) return false;
  if (q.health && g.health !== q.health) return false;
  if (q.dup === "1" && !g.faces.some((f) => f.duplicateOf)) return false;
  if (q.dup === "hash" && !g.faces.some((f) => dupByHash.has(f.id))) return false;
  if (q.lang === "cjk" && !g.hasCJK) return false;
  if (q.lang === "latin" && g.hasCJK) return false;
  if (q.q) {
    const hay = g.faces
      .map((f) =>
        [
          f.family,
          f.familyZh ?? "",
          f.subfamily,
          f.postScriptName,
          f.fullName ?? "",
          f.fileName,
        ].join(" ")
      )
      .join(" ")
      .toLowerCase();
    if (!hay.includes(q.q)) return false;
  }
  return true;
}

/** 列表里只返回必要字段，别把 600KB 全甩给前端 */
function slim(f: FontFace) {
  return {
    id: f.id,
    family: f.family,
    familyZh: f.familyZh,
    subfamily: f.subfamily,
    postScriptName: f.postScriptName,
    category: f.category,
    scope: f.scope,
    health: f.health,
    registered: f.registered,
    isVariable: f.isVariable,
    isFixedPitch: f.isFixedPitch,
    hasCJK: f.hasCJK,
    weightClass: f.weightClass,
    format: f.format,
    fileSize: f.fileSize,
    glyphCount: f.glyphCount,
    duplicateOf: f.duplicateOf,
    collectionIndex: f.collectionIndex,
    hasFileDup: dupByHash.has(f.id),
  };
}

/** 字重列表条目：带上去重后的显示名 */
function slimSibling(f: FontFace, g: FamilyGroup) {
  return { ...slim(f), label: g.labels.get(f.id) ?? f.subfamily };
}

/** 重复副本要带上路径 —— 用户最想知道的就是「另一份到底在哪」 */
function slimWithPath(f: FontFace) {
  return { ...slim(f), filePath: f.filePath, fileName: f.fileName };
}

/** 相似字体：直接读预生成的邻居表，服务端零计算 */
function similarFor(f: FontFace, limit: number) {
  const nb = loadNeighbors();
  if (!nb) return [];
  const list = nb.byId[f.id];
  if (!list) return [];

  const out: {
    id: string;
    postScriptName: string;
    family: string;
    familyZh?: string;
    subfamily: string;
    hasCJK: boolean;
    score: number;
  }[] = [];
  /*
   * 按家族去重。同一款字体装了多份（比如华文宋体在系统目录和用户目录各有一份）
   * 会在邻居表里出现两次，列表上看着像「推荐了同一个东西两遍」。
   * 留下分数最高的那个代表即可。
   */
  const seenFamily = new Set<string>();

  for (const n of list) {
    if (out.length >= limit) break;
    const t = faceById.get(n.id);
    if (!t) continue;
    const famKey = familyKeyOf(t.family, t.postScriptName);
    if (seenFamily.has(famKey)) continue;
    seenFamily.add(famKey);
    out.push({
      id: t.id,
      postScriptName: t.postScriptName,
      family: t.family,
      familyZh: t.familyZh,
      subfamily: t.subfamily,
      hasCJK: t.hasCJK,
      score: n.s,
    });
  }
  return out;
}

function slimFamily(g: FamilyGroup) {
  /*
   * 用户级文件清单：卸载前必须让用户看见「到底要删哪个文件」。
   *
   * 这一条是踩出来的：华文宋体这个家族里混着一份用户级副本（华文宋体.ttf）
   * 和一份系统级正本（STSONG.TTF）。卡片上挂的是「系统」角标，点卸载却会把
   * 用户那份整个移走。不把文件名摆到确认层里，用户根本不知道自己同意了什么。
   */
  const userFiles = Array.from(
    new Set(
      g.faces
        .filter((f) => f.scope === "user")
        .map((f) => f.filePath.split(/[\\/]/).pop() || f.filePath)
    )
  );

  const systemFiles = Array.from(
    new Set(
      g.faces
        .filter((f) => f.scope === "system")
        .map((f) => f.filePath.split(/[\\/]/).pop() || f.filePath)
    )
  );

  return {
    key: g.key,
    id: g.rep.id,
    name: g.name,
    family: g.family,
    hasCJK: g.hasCJK,
    category: g.category,
    scope: g.scope,
    health: g.health,
    isVariable: g.isVariable,
    faceCount: g.faces.length,
    postScriptName: g.rep.postScriptName,
    weightClass: g.rep.weightClass,
    format: g.rep.format,
    fileSize: g.rep.fileSize,
    hasDuplicate: g.faces.some((f) => !!f.duplicateOf),
    hasFileDup: g.faces.some((f) => dupByHash.has(f.id)),
    userFiles,
    userFaceCount: g.faces.filter((f) => f.scope === "user").length,
    systemFiles,
    systemFaceCount: g.faces.filter((f) => f.scope === "system").length,
  };
}

/* ------------------------------------------------------------------ */
/* 系统字体卸载（提权）                                                  */
/* ------------------------------------------------------------------ */

/** 路径是不是落在 C:\Windows\Fonts 里 */
function isSystemFontPath(p: string): boolean {
  try {
    const winFonts = path.resolve(
      process.env.WINDIR ?? "C:\\Windows",
      "Fonts"
    );
    return path
      .resolve(p)
      .toLowerCase()
      .startsWith(winFonts.toLowerCase() + path.sep);
  } catch {
    return false;
  }
}

/**
 * 提权删一批系统字体，成功的补进台账。
 *
 * 一次调用只弹一次 UAC —— 整族卸载时七八个文件逐个弹窗，用户会疯。
 */
async function uninstallSystemFonts(
  paths: string[],
  knownFaces: FontFace[]
): Promise<{ ok: boolean; error?: string; files: Array<{ path: string; ok: boolean; error?: string; backupPath?: string }> }> {
  const elev = await runElevatedUninstall({
    fontPaths: paths,
    backupDir: fontBackupDir(),
  });

  for (const f of elev.files) {
    if (!f.ok || !f.backupPath) continue;
    const faces = knownFaces
      .filter((x) => x.filePath.toLowerCase() === f.path.toLowerCase())
      .map((x) => ({
        postScriptName: x.postScriptName,
        family: x.family,
        subfamily: x.subfamily,
        regName: makeRegName(x.family, x.subfamily),
      }));
    let size = 0;
    try {
      size = fs.statSync(f.backupPath).size;
    } catch {
      /* 备份读不到体积就记 0，不影响卸载结论 */
    }
    const rec = recordSystemUninstall({
      filePath: f.path,
      backupPath: f.backupPath,
      faces,
      fileSize: size,
    });
    if (!rec.ok && rec.warning) {
      elev.error = elev.error ? `${elev.error}；${rec.warning}` : rec.warning;
    }
  }

  return elev;
}

/* ------------------------------------------------------------------ */
/* 静态资源                                                            */
/* ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function serveStatic(res: http.ServerResponse, urlPath: string) {
  const webDir = path.join(ROOT, "apps", "web");
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  const full = path.join(webDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));

  if (!full.startsWith(webDir)) {
    res.writeHead(403).end("forbidden");
    return;
  }

  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full)] ?? "application/octet-stream",
      /* CEP 的 Chromium 99 对 no-cache 也会用磁盘旧副本，面板改了不生效、
         反复出现「改了没反应」。改成 no-store 彻底禁缓存。 */
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "Pragma": "no-cache",
      "Expires": "0",
    });
    res.end(data);
  });
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function json(res: http.ServerResponse, body: unknown, status = 200) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    // CEP 面板的 file:// origin 是 null，必须放开
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/* ------------------------------------------------------------------ */
/* 写操作：安装 / 卸载 / 还原                                            */
/* ------------------------------------------------------------------ */

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/*
 * 字体装卸载互斥。
 *
 * install / uninstall / restore 三步都是「读台账 → 改系统 → 写台账」。
 * 两个请求交错跑就可能一边卸载一边安装、或者各自读到同一份台账再各写一次，
 * 结果是注册表、字体文件、台账三者对不上（最难修的那类状态）。
 * 这里排成一条链，前一个跑完再跑下一个。
 */
let fontOpChain: Promise<unknown> = Promise.resolve();

function withFontLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = fontOpChain.then(fn, fn);
  fontOpChain = run.catch(() => undefined);
  return run;
}

function invalidateIndex() {
  index = null;
  families = [];
  faceById = new Map();
  // 字号库变了，相似度与重复表的 id 就对不上了，下次请求重新读
  neighbors = null;
  dupByHash = new Set();
  dupPartnerOf = new Map();
  dupExtra = new Set();
  faceToFamily = null;
}

/* ------------------------------------------------------------------ */
/* 常用字体（使用计数）                                                 */
/* ------------------------------------------------------------------ */

/**
 * 常用字体 = 「真正用上过的次数」，不是收藏。
 *
 * 计分口径（前端埋点，权重写在这里方便一处调）：
 *   应用到选区 +3 · 转曲恢复里被采用 +2 · 打开详情 +1
 * 只加不减，同分按最近使用时间排。
 *
 * 为什么放服务端而不是 localStorage：字体库面板和转曲恢复是同一页面，
 * 但 CEP 的 storage 会随扩展目录清理一起丢；而 data/ 是项目自己的数据，
 * 丢了重装字体也不会丢。另外服务端才有完整家族表，能把 ps 名聚成家族卡片。
 */
const USAGE_PATH = path.join(ROOT, "data", "usage.json");
/** n = 总积分，t = 最近一次时间，a = 真正「应用过」的次数（只有它才进常用榜） */
type Usage = { n: number; t: number; a: number };
let usageCache: Record<string, Usage> | null = null;
let faceToFamily: Map<string, FamilyGroup> | null = null;

function loadUsage(): Record<string, Usage> {
  if (usageCache) return usageCache;
  try {
    const raw = JSON.parse(fs.readFileSync(USAGE_PATH, "utf-8"));
    usageCache = raw && typeof raw === "object" ? (raw as Record<string, Usage>) : {};
  } catch {
    usageCache = {};
  }
  /*
   * 旧记录没有 a 字段（那时「打开详情 +1」也计数）。迁移规则：
   * 浏览只加 1 分，所以 n>=2 至少意味着「应用过一次」（+2/+3）。
   * 不迁移的话，用户之前真用过的字体会突然掉出常用榜。
   */
  let migrated = false;
  for (const k of Object.keys(usageCache!)) {
    const r: any = (usageCache as any)[k];
    if (r && typeof r.a !== "number") {
      r.a = Number(r.n) >= 2 ? 1 : 0;
      migrated = true;
    }
  }
  if (migrated) saveUsage();
  return usageCache!;
}

function saveUsage() {
  try {
    fs.mkdirSync(path.dirname(USAGE_PATH), { recursive: true });
    fs.writeFileSync(USAGE_PATH, JSON.stringify(usageCache ?? {}, null, 2), "utf-8");
  } catch {
    /* 计数写不进去不影响主流程 */
  }
}

/**
 * 打点。weight 3 = 应用到选区，2 = 转曲恢复里采用，1 = 只是看过。
 *
 * 常用榜只认 a>0（真的应用过）：光翻列表不该把常用塞满。
 * 分值和次数分开记 —— n 用来排序（应用一次抵浏览三次），
 * a 用来决定「有没有资格进榜」。
 */
function hitUsage(ps: string, weight = 1) {
  const key = String(ps ?? "").trim().toLowerCase();
  if (!key) return false;
  const u = loadUsage();
  const cur = u[key] ?? { n: 0, t: 0, a: 0 };
  const w = Math.max(1, Math.min(5, Math.round(Number(weight) || 1)));
  u[key] = {
    n: (Number(cur.n) || 0) + w,
    t: Date.now(),
    a: (Number(cur.a) || 0) + (w >= 2 ? 1 : 0),
  };
  saveUsage();
  return true;
}

/** ps 名 → 家族（字重面属于同一张卡片） */
function familyOfPostScript(ps: string): FamilyGroup | null {
  if (!faceToFamily) {
    faceToFamily = new Map();
    for (const g of families) {
      for (const f of g.faces) {
        const k = (f.postScriptName || "").toLowerCase();
        if (k && !faceToFamily.has(k)) faceToFamily.set(k, g);
      }
    }
  }
  return faceToFamily.get(String(ps ?? "").trim().toLowerCase()) ?? null;
}

/**
 * 探测「一行里混了两种样式」，给面板一个可直接采用的分段结果。
 *
 * 只在一整行比对分数已经不可信时被调用（< 0.6），所以不怕误报：
 * 正常稿根本走不进这里。
 *
 * 为什么用「最宽空白」下刀而不是检测字重：逐字符 stroke_weight 剖面
 * 在**单一**样式的真实稿上 min/max 也能差 8~16 倍（字母 'i' 与 'm' 的
 * 天然差异），完全淹没了 Bold↔Regular 这一步台阶（实测混合稿 1.7 倍，
 * 单一样式稿最高到 1.3 倍，区间重叠）。而本案例最宽空白恰好就是
 * WARNING: 与正文的交界（80px，行高 185 的 43%）。
 */
async function probeSplitSegments(
  png: string,
  box: number[],
  pool: FontFace[],
  wholeScore: number,
  vertical = false
): Promise<any> {
  try {
    const engine = getOcrEngine();
    const raw = await engine.splitLine(png, box, 2, vertical);
    if (!Array.isArray(raw) || raw.length !== 2) return null;

    const boxes = raw.map((b) => [b.l, b.t, b.r, b.b] as [number, number, number, number]);
    const texts = await engine.recognizeLines(png, boxes, 3, vertical);
    const out: any[] = [];
    for (let i = 0; i < boxes.length; i++) {
      const text = String(texts[i]?.text ?? "").trim();
      if (!text) return null;
      const scores = await engine.compareLineFonts(
        png,
        [{ box: boxes[i], text, weight: 1 }],
        pool.map((f) => ({
          id: f.id,
          path: f.filePath,
          index: f.collectionIndex ?? 0,
        })),
        undefined,
        vertical
      );
      const byId = new Map(scores.map((s) => [s.id, s]));
      const ranked = pool
        .filter((f) => byId.has(f.id))
        .map((f) => ({
          postScriptName: f.postScriptName,
          family: f.family,
          familyZh: f.familyZh,
          subfamily: f.subfamily,
          score: byId.get(f.id)!.score,
          weightFit: (byId.get(f.id) as any)?.weightFit ?? null,
        }))
        .sort((a, b) => b.score - a.score)
        /* 先留 40 个：短段（比如 8 个字母的 "WARNING:"）单独比对极不稳定，
           真正该选的是「和长段同一个家族、只换字重」的那个，它常常排在
           第六名开外。下面用家族共识把它提上来，再截前 6。 */
        .slice(0, 40);
      out.push({ box: boxes[i], text, ranked });
    }

    /*
     * 家族共识：同一行的几段几乎一定是同一个字体家族，只是字重不同。
     * 实测 "WARNING:" 单独比对了 0.8594 的微软雅黑（真身其实是同一家族
     * 的粗体），把长段的家族提上来后才对。只在短段上做，长段自己的分数
     * 已经足够可信，不要动它。
     */
    const longest = out.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    const famOf = (c: any) =>
      String(c.family || c.familyZh || "")
        .trim()
        .toLowerCase();
    const famWant = famOf(longest.ranked[0] ?? {});
    if (famWant) {
      for (const seg of out) {
        if (seg === longest || seg.text.length > 12) continue;
        const idx = seg.ranked.findIndex((c: any) => famOf(c) === famWant);
        if (idx > 0) {
          const [hit] = seg.ranked.splice(idx, 1);
          seg.ranked.unshift(hit);
        }
        /*
         * 提上来的常常是同族的 Regular，而粗体标题段要的是同族的粗字重：
         * 实测 "WARNING:" 段 HarmonyOS Sans Regular 0.8313（字重吻合 0.86）
         * vs Medium 0.8199（字重吻合 0.99）—— 分数差 1%，字重却是对的那一档。
         * 恢复出来的字重错了，用户一样报「字体不对」。
         */
        const cluster = seg.ranked.filter((c: any) => famOf(c) === famWant).slice(0, 4);
        if (cluster.length > 1) {
          const bestByWeight = cluster.reduce((a: any, b: any) =>
            (b.weightFit ?? 0) > (a.weightFit ?? 0) ? b : a
          );
          const cur = seg.ranked[0];
          if (
            (cur.weightFit ?? 0) < 0.92 &&
            (bestByWeight.weightFit ?? 0) >= 0.95 &&
            cur.score - bestByWeight.score < 0.12
          ) {
            const at = seg.ranked.indexOf(bestByWeight);
            if (at > 0) {
              const [hit2] = seg.ranked.splice(at, 1);
              seg.ranked.unshift(hit2);
            }
          }
        }
      }
    }

    const segments = out.map((seg) => {
      const top6 = seg.ranked.slice(0, 6);
      /* 相对百分比按这 6 个里的最高分算，不按「排第一的那个」算：
         家族共识可能把 0.83 的提到达 0.86 的前面，用 0.83 当 100%
         会让同一个下拉里出现「103%」 */
      const best6 = Math.max(...top6.map((c: any) => c.score), 0.0001);
      return {
        box: seg.box,
        text: seg.text,
        score: seg.ranked[0]?.score ?? 0,
        candidates: top6.map((c: any) => ({
          ...c,
          rel: Math.min(100, Math.round((c.score / best6) * 100)),
        })),
      };
    });

    /* 分段没带来实质提升 → 不是「混样式」，别打扰用户 */
    const best = Math.max(...segments.map((o) => o.score));
    if (best < wholeScore + 0.1) return null;
    return { wholeScore, segments };
  } catch {
    /* 探测失败不影响主结果 */
    return null;
  }
}

/**
 * 安装前检查：只解析字体文件，不写字体目录、不写注册表。
 *
 * 面板把文件拖进来以后先调这个，把「这个文件里到底是哪几款字体、会不会
 * 撞上已有字体」摆出来给用户看一眼，确认了再真装 —— 之前是拖进来直接装，
 * 装完才知道重名被拒，或者装了一堆自己没想要的字重。
 */
function inspectFontFile(filePath: string, displayName?: string) {
  const name = displayName || (filePath ? path.basename(filePath) : "");
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, fileName: name, error: "文件不存在" };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (e: any) {
    return { ok: false, fileName: name, error: `读不到文件：${e?.message ?? e}` };
  }
  if (!stat.isFile()) return { ok: false, fileName: name, error: "不是文件" };

  const ext = path.extname(filePath).toLowerCase();
  // 和 installFontFile 的白名单保持一致，免得预览通过、安装被拒
  if (![".ttf", ".otf", ".ttc", ".otc"].includes(ext)) {
    return {
      ok: false,
      fileName: name,
      fileSize: stat.size,
      error: `不支持的格式 ${ext || "（无扩展名）"}（仅支持 .ttf .otf .ttc .otc）`,
    };
  }

  const parsed = parseFontFile(filePath, "user");
  if (parsed.error || parsed.faces.length === 0) {
    /* fontkit 的原文是 "Error: Unknown font format" 这种，直接摆给用户看没意义；
       常见原因就那几种，翻成人话，原始信息留在 detail 里方便排查 */
    const raw = String(parsed.error ?? "");
    /*
     * fontkit 对「看起来像字体、其实结构是坏的」文件会抛 TypeError
     * （例如 Cannot read properties of null (reading 'typeList')），
     * 这跟 "Unknown font format" 是同一类问题，都该归到「文件无效」。
     */
    const friendly = /unknown font format|invalid|eof|end of file|typeerror|cannot read propert/i.test(
      raw
    )
      ? "不是有效的字体文件（可能损坏、被截断，或者后缀和实际格式不符）"
      : "读不出字体信息";
    return {
      ok: false,
      fileName: name,
      fileSize: stat.size,
      error: friendly,
      detail: raw,
    };
  }

  const existing = new Set(readFontRegistry().map((e) => e.regName));
  const faces = parsed.faces.map((f) => {
    const regName = makeRegName(f.family, f.subfamily);
    return {
      family: f.family,
      familyZh: f.familyZh ?? "",
      subfamily: f.subfamily,
      postScriptName: f.postScriptName,
      category: f.category,
      weightClass: f.weightClass,
      isItalic: f.isItalic,
      hasCJK: f.hasCJK,
      glyphCount: f.glyphCount,
      isVariable: f.isVariable,
      regName,
      conflict: existing.has(regName),
    };
  });

  return {
    ok: true,
    fileName: name,
    fileSize: stat.size,
    format: ext.replace(".", ""),
    faces,
    conflicts: faces.filter((f) => f.conflict).map((f) => f.regName),
  };
}

/* ------------------------------------------------------------------ */
/* 缺失字体分析：文档字体名 → 是否缺失 + 近似字体                         */
/* ------------------------------------------------------------------ */

function normFontName(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/**
 * 严格名字：只统一大小写、空白和连字符写法，**不删**标点。
 *
 * Illustrator 认字体是拿文档里存的 PostScript 名去精确比对的，
 * 「LatoHeavy」和「Lato-Heavy」在它眼里是两个字体。normFontName 会把
 * 连字符一起删掉，两边都变成 latoheavy，于是一个 AI 明确报缺失的字体
 * 被判成「已安装」—— 面板天生比 AI 少一条，用户看到的就是
 * 「AI 说缺，面板说装好了」。
 *
 * 所以「名字是否完全相同」这层判定必须用严格名，宽松名只用来归并家族。
 */
function strictFontName(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/*
 * 字体名拆「家族 + 字重」。
 *
 * 为什么要拆：文档里的字体名是「家族-字重」拼起来的（NotoSans-Regular、
 * AdobeSongStd-Light），而本机索引里家族和字重是两个字段。以前只做
 * 整串相等比较，NotoSans-Regular 永远找不到 Noto Sans Regular，
 * 明明装好了也报「缺失」—— 这就是面板和 AI 各说各话的根因。
 *
 * 只从名字**末尾**剥字重词，剥完还剩东西才算数：
 *   NotoSans-Regular → notosans + regular
 *   NotoSansSemiBold → notosans + semibold
 *   Regular          → "" + regular（字重字段本身就是这个词）
 *   Book             → book（单 token 家族名保留，别剥成空）
 */
const STYLE_SUFFIXES = [
  "extralight", "ultralight", "semilight",
  "extrabold", "ultrabold", "extrablack", "ultrablack",
  "semibold", "demibold",
  "regular", "normal", "medium", "light", "bold", "black", "heavy",
  "thin", "book", "roman", "plain", "italic", "oblique",
];

function canonStyle(w: string): string {
  switch (w) {
    case "ultralight":
      return "extralight";
    case "semilight":
      return "light";
    case "demibold":
      return "semibold";
    case "ultrabold":
      return "extrabold";
    case "extrablack":
    case "ultrablack":
      return "black";
    case "normal":
    case "book":
    case "roman":
    case "plain":
      return "regular";
    case "oblique":
      return "italic";
    default:
      return w;
  }
}

interface NameParts {
  family: string;
  styles: string[];
}

/**
 * 逐个「剥一层字重词」的中间结果，由少剥到多剥。
 *
 * 为什么需要全部中间态：Heavy 既可能是字重，也可能是家族名的一部分。
 * 「LatoHeavy-Bold」剥两层会变成 family=lato + styles=[bold,heavy]，
 * 于是要求一个同时是 Bold 又是 Heavy 的 face，必然找不到，报「没有这个字重」；
 * 而正确解释是 family=latoheavy + style=bold。多给几层候选，谁在本机索引里
 * 真有这个家族就用谁。
 */
function splitFontNameStages(name: string): NameParts[] {
  let s = normFontName(name);
  const styles: string[] = [];
  const stages: NameParts[] = [{ family: s, styles: [] }];
  for (let guard = 0; guard < 4; guard++) {
    const hit = STYLE_SUFFIXES.find((w) => s.length >= w.length && s.endsWith(w));
    if (!hit) break;
    const rest = s.slice(0, s.length - hit.length);
    if (!rest) break;
    const cs = canonStyle(hit);
    if (styles.indexOf(cs) < 0) styles.push(cs);
    s = rest;
    // 缀尾的数字字重编号（Avenir45、DIN 55）
    stages.push({ family: s.replace(/\d+$/, ""), styles: [...styles] });
  }
  return stages;
}

function splitFontName(name: string): NameParts {
  const stages = splitFontNameStages(name);
  return stages[stages.length - 1];
}

/** 一个 face 可能同时用 family / postScriptName 表达家族，两边都收 */
function faceFamilyKeys(f: FontFace): string[] {
  const out = new Set<string>();
  /* familyZh 也要收：文档里常用中文名（思源黑体），只认英文名会误报缺失 */
  for (const n of [f.family, f.familyZh, f.postScriptName, f.fullName]) {
    if (!n) continue;
    /* 每一层剥法都收：「Lato Heavy」既要能按 lato 归并（文档写 Lato-Bold 时
       家族是 Lato），也要能按 latoheavy 归并（文档写 LatoHeavy-Bold 时
       家族是 Lato Heavy）。只收最剥到底那层，后者会找不到家族。 */
    for (const st of splitFontNameStages(n)) {
      const fam = st.family || normFontName(n);
      if (fam) out.add(fam);
    }
  }
  return [...out];
}

/** 这个 face 身上带哪些字重词（subfamily 优先，ps 兜底） */
function faceStyles(f: FontFace): Set<string> {
  const s = new Set<string>();
  for (const n of [f.subfamily, f.subfamilyZh, f.postScriptName]) {
    if (!n) continue;
    for (const x of splitFontName(n).styles) s.add(x);
  }
  if (s.size === 0) s.add("regular");
  return s;
}

/**
 * 字体在这个系统上是否真的「能用」。
 *
 * 光有文件不算：注册表没登记（安装半途而废）时 AI 根本看不到它，
 * 面板却一直报「已安装」—— 用户看到的就是「装完了还是缺字体」。
 * 所以这里同时看文件是否存在、是否已登记；registered 可能是上次扫描的
 * 旧结论，再拿实时注册表兜一次底。
 */
function makeFaceAvailability() {
  let liveReg: ReturnType<typeof buildRegistryLookup> | null = null;
  let loaded = false;
  return (f: FontFace): boolean => {
    if (f.health === "missing-file") return false;
    try {
      if (!fs.existsSync(f.filePath)) return false;
    } catch {
      return false;
    }
    if (f.registered) return true;
    if (!loaded) {
      loaded = true;
      try {
        liveReg = buildRegistryLookup(readFontRegistry());
      } catch {
        liveReg = null;
      }
    }
    return !!(liveReg && findRegistration(liveReg, f.filePath));
  };
}

interface MissingVerdict {
  missing: boolean;
  reason?: string;
  matched?: FontFace;
  /** 本机这个家族已有的字重，给「换近似字体」做参考 */
  availableStyles?: string[];
}

/*
 * 直接从文档文件里读「这份文档声明用了哪些字体」。
 *
 * 为什么要这条路：遍历 textFrames 只能覆盖「摆在画板上的文字」，符号里、
 * 图形样式里、以及 AI 认为在用但 DOM 读不到的地方都会漏；而 Illustrator
 * 自己的「缺少字体」对话框算的就是文档 XMP 里的这份清单
 * （xmpTPg:Fonts / stFnt:fontName）。读它等于直接对齐 AI 的口径，
 * 不再靠猜。
 *
 * .ai 是 PDF 容器，XMP 是文件里一段明文（不压缩），按块扫到就收工，
 * 不会把几十兆的文件整个读进内存。
 */
function readXmpFontNames(filePath: string): string[] {
  const CHUNK = 4 * 1024 * 1024;
  const OVERLAP = 256 * 1024;
  const MAX_BYTES = 400 * 1024 * 1024;

  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return [];
  }

  const names = new Set<string>();
  /* PDF 没有 XMP 时（老版本导出、元数据被剥），退回读 /BaseFont 资源名 */
  const baseFonts = new Set<string>();
  const buf = Buffer.alloc(CHUNK);
  let carry = "";
  let offset = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, offset);
      if (n <= 0) break;
      offset += n;
      const text = carry + buf.toString("utf8", 0, n);

      if (baseFonts.size < 2000) {
        const bf = /\/BaseFont\s*\/([A-Za-z0-9_+\-.,]{2,120})/g;
        let bm: RegExpExecArray | null;
        while ((bm = bf.exec(text))) {
          /* 去掉子集前缀 ABCDEF+ 和逗号分隔的后缀 */
          const raw = bm[1].replace(/^[A-Z]{6}\+/, "").split(",")[0];
          if (raw) baseFonts.add(raw);
        }
      }

      const begin = text.indexOf("<xmpTPg:Fonts");
      const end = text.indexOf("</xmpTPg:Fonts>");
      if (begin >= 0 && end > begin) {
        const block = text.slice(begin, end);
        const re = /<stFnt:fontName>([^<]{1,200})<\/stFnt:fontName>/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(block))) {
          const nm = unescapeXml(m[1]).trim();
          if (nm) names.add(nm);
        }
        break;
      }
      /* 标签可能被块边界切断，尾部留一截重叠区 */
      carry = text.slice(-OVERLAP);
      if (offset >= MAX_BYTES) break;
    }
  } catch {
    /* 读不动就当没有 XMP，退回 DOM 扫描结果 */
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
  return names.size ? [...names] : [...baseFonts];
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 中文家族名常带地区后缀：思源宋体 / 思源宋体 CN 是同一款 */
const CJK_REGION_SUFFIX = /^(cn|sc|tc|hk|tw|jp|kr|gb|big5|hans|hant|jpan)$/i;

/**
 * 家族+字重能对上，但「名字」不一定对得上。
 *
 * Illustrator 认字体认的是 PostScript 名：文档里写 NotoSans-Regular，
 * 本机装的这款叫 NotoSans，家族和字重都对，AI 依然报「缺少字体」。
 * 这种情况不能报「已安装」，否则面板永远比 AI 少一条；要如实报缺失，
 * 并给出「换成本机这一款」的动作。
 */
function sameNameVerdict(name: string, f: FontFace): MissingVerdict {
  const qn = strictFontName(name);
  const ps = strictFontName(f.postScriptName);
  const fn = strictFontName(f.fullName);
  if (ps && (qn === ps || fn === qn)) {
    return { missing: false, matched: f };
  }
  /* 只差空格/连字符写法的也要如实报缺失：Illustrator 精确比 PostScript 名 */
  const sameShape = ps && normFontName(f.postScriptName) === normFontName(name);
  return {
    missing: true,
    reason: sameShape
      ? `本机装的是「${f.postScriptName}」，文档要「${name}」——Illustrator 按 PostScript 名精确匹配，会把它们当成两款字体。点「换近似字体」换成本机这一款即可`
      : `本机装的是「${f.postScriptName}」，文档要「${name}」，名字对不上 Illustrator 认不出`,
    matched: f,
  };
}

/** 单个文档字体名 → 是否缺失 */
function analyzeDocFont(
  name: string,
  byFamily: Map<string, FontFace[]>,
  usable: (f: FontFace) => boolean
): MissingVerdict {
  /*
   * 先剥字重词，再挑「本机真有这个家族」的那一层。
   * 少剥一层能对上就少剥 —— 「LatoHeavy-Bold」应该解释成 Lato Heavy + Bold，
   * 而不是 Lato + Bold + Heavy（后者会要求一个不存在的双重字重）。
   */
  const stages = splitFontNameStages(name);
  let parts = stages[stages.length - 1];
  let cands: FontFace[] = [];
  for (const st of stages) {
    const fam = st.family || normFontName(name);
    const hit = byFamily.get(fam);
    if (hit && hit.length) {
      parts = st;
      cands = hit;
      break;
    }
  }
  const qf = parts.family || normFontName(name);
  if (cands.length === 0) cands = byFamily.get(qf) ?? [];
  if (cands.length === 0 && /[\u4e00-\u9fff]/.test(qf)) {
    /* 「思源宋体」对「思源宋体 CN」：只放宽地区后缀，不碰拉丁名，避免误判 */
    for (const [k, arr] of byFamily) {
      if (k.length > qf.length && k.startsWith(qf) && CJK_REGION_SUFFIX.test(k.slice(qf.length))) {
        cands = arr;
        break;
      }
    }
  }
  if (cands.length === 0) {
    return { missing: true, reason: "本机没有这款字体" };
  }

  /*
   * 先认「名字完全对得上」的那个：文档里的 fontName 就是 PostScript 名时
   * （NotoSans-Bold、HarmonyOS_Sans），直接用它，别让下面按字形数挑代表
   * 把 HarmonyOS_Sans 挑成 Thin。
   */
  const qn = strictFontName(name);
  const exact = cands.find(
    (f) => usable(f) &&
      (strictFontName(f.postScriptName) === qn || strictFontName(f.fullName) === qn)
  );
  if (exact) return { missing: false, matched: exact };

  /*
   * 同一个家族里可能混着好几个「长得像」的 face：完整版、Latin 子集、
   * 只剩几百个字形的试用件。字形多的更可能是用户真正装的那款，
   * 排序后先看它 —— 否则 NotoSans-Bold 会命中一个 22KB 的 Latin 子集，
   * 面板说「已安装」，AI 里却还是缺字。
   */
  const ok = cands
    .filter(usable)
    .sort((a, b) => b.glyphCount - a.glyphCount || b.fileSize - a.fileSize);
  if (ok.length === 0) {
    /*
     * 家族认出来了，但文件在、注册表没登记 —— 安装没完成。
     * 这种情况必须算缺失，否则面板永远显示「已安装」。
     */
    return {
      missing: true,
      reason: "文件已下载，但系统没登记成功（安装没完成）",
      matched: cands[0],
    };
  }

  if (parts.styles.length === 0) {
    return sameNameVerdict(name, ok[0]);
  }

  const styleHit = ok.find((f) => {
    const have = faceStyles(f);
    return parts.styles.every((s) => have.has(s));
  });
  if (styleHit) return sameNameVerdict(name, styleHit);

  const avail = new Set<string>();
  for (const f of ok) for (const s of faceStyles(f)) avail.add(s);
  return {
    missing: true,
    reason: `本机有「${ok[0].family || name}」但没有这个字重（已有 ${[...avail]
      .map((s) => s.replace(/^\w/, (c) => c.toUpperCase()))
      .join(" / ")}）`,
    matched: ok[0],
    availableStyles: [...avail],
  };
}

function rankSimilarNames(query: string): Array<{
  key: string;
  name: string;
  family: string;
  psName: string;
  subfamily: string;
}> {
  const parts = splitFontName(query);
  const qf = parts.family || normFontName(query);
  const qStyles = new Set(parts.styles.map(canonStyle));
  const qtokens = new Set(tokenizeFamily(query));
  /*
   * 中文字体缺失时优先给中文字体：以前 AdobeSongStd-Light 排第一的是
   * Nimbus Sans D Light / Footlight MT Light 这类西文，等于没帮上忙。
   * 判据只看「名字像不像中文」（宋/黑/楷/明/Mincho…）或名字里本身有汉字。
   */
  const wantsCJK =
    /[\u4e00-\u9fff]/.test(query) || /song|hei|kai|ming|sung|mincho/i.test(query);
  const wantsSerif = /song|serif|ming|sung|mincho|宋|明|仿宋|楷|衬线/i.test(query);
  const wantsSans = /hei|sans|gothic|黑|哥特/i.test(query);

  const out: Array<{
    key: string; name: string; family: string; psName: string;
    subfamily: string; score: number;
  }> = [];

  for (const g of families) {
    const gf = splitFontName(g.family || g.name || "").family || normFontName(g.name || "");
    if (!gf) continue;

    let score = 0;
    if (gf === qf) score = 10000;
    else if (gf.length >= 3 && qf.length >= 3 && (gf.includes(qf) || qf.includes(gf))) {
      score = 2000 + Math.min(gf.length, qf.length) * 2;
    } else {
      const nt = new Set(tokenizeFamily(g.family || g.name || ""));
      let inter = 0;
      for (const t of qtokens) if (nt.has(t)) inter++;
      if (inter > 0) score = inter * 300;
    }
    if (score <= 0) continue;

    /* 字重：全中的优先，冲突的（要 Light 给 Bold）压下去 */
    const famStyles = new Set<string>();
    for (const f of g.faces) for (const s of faceStyles(f)) famStyles.add(s);
    if (qStyles.size > 0 && [...qStyles].every((s) => famStyles.has(s))) score += 400;
    const conflict = [...qStyles].some(
      (s) => s !== "regular" && s !== "italic" && !famStyles.has(s)
    );
    if (conflict) score -= 1500;

    /* 字形类型：中文缺失别推纯西文（西文子集显示出来就是一片豆腐块） */
    if (wantsSerif) {
      score += g.category === "serif" ? 600 : g.category === "sans-serif" ? -600 : 0;
    } else if (wantsSans) {
      score += g.category === "sans-serif" ? 300 : 0;
    }
    if (wantsCJK) score += g.hasCJK ? 900 : -3000;

    const rep = g.faces[0];
    out.push({
      key: g.key,
      name: g.name,
      family: g.family,
      psName: rep?.postScriptName ?? "",
      subfamily: rep?.subfamily ?? "",
      score,
    });
  }

  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 5).map(({ score: _s, ...rest }) => rest);
}

const FONT_EXTS = new Set([".ttf", ".otf", ".ttc", ".otc", ".woff", ".woff2"]);

/**
 * 解压 zip，返回里面所有字体文件的绝对路径（跳过 .url 等说明文件）。
 *
 * 原先直接 execFileSync("tar", ...) —— 解压器只能靠 PATH 里的 tar.exe 找到，
 * 服务进程一旦 PATH 不完整（不是由开机启动器拉起时就是这样，实测
 * spawnSync tar ENOENT），下载回来的字体全都卡在解压这一步。
 *
 * 字体包只有几百 KB，多给两条退路，任意一条通即可：
 *   1. %SystemRoot%\System32\tar.exe —— Win10 1803+ 自带的 bsdtar
 *      （32 位进程会被重定向到 SysWOW64，那里没有 tar，所以再试 Sysnative）
 *   2. PATH 里的 tar —— 旧系统 / 用户自己装的
 *   3. 安装包自带的 runtime\python 的 zipfile —— 一定存在，兜底
 */
function extractZipFonts(zipPath: string, outDir: string): string[] {
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const attempts: Array<{ why: string; run: () => void }> = [];
  for (const exe of [
    path.join(sysRoot, "System32", "tar.exe"),
    path.join(sysRoot, "Sysnative", "tar.exe"),
  ]) {
    if (fs.existsSync(exe)) {
      attempts.push({
        why: exe,
        run: () => execFileSync(exe, ["-xf", zipPath, "-C", outDir], { stdio: "ignore" }),
      });
    }
  }
  attempts.push({
    why: "tar(PATH)",
    run: () => execFileSync("tar", ["-xf", zipPath, "-C", outDir], { stdio: "ignore" }),
  });
  const py = [
    path.join(ROOT, "..", "..", "runtime", "python", "python.exe"),
    path.join(ROOT, "runtime", "python", "python.exe"),
  ].find((p) => fs.existsSync(p));
  if (py) {
    attempts.push({
      why: "python zipfile",
      run: () =>
        execFileSync(
          py,
          [
            "-c",
            "import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
            zipPath,
            outDir,
          ],
          { stdio: "ignore" }
        ),
    });
  }

  const errors: string[] = [];
  let ok = false;
  for (const a of attempts) {
    try {
      a.run();
      ok = true;
      break;
    } catch (e: any) {
      errors.push(`${a.why}: ${String(e?.message ?? e)}`);
    }
  }
  if (!ok) {
    throw new Error(
      "没有可用的解压器（tar / 自带 Python 都失败）：" + errors.join("；")
    );
  }

  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (FONT_EXTS.has(path.extname(entry.name).toLowerCase())) found.push(full);
    }
  };
  walk(outDir);
  return found;
}

/* ------------------------------------------------------------------ */
/* 缺失字体补齐任务：下载 → 解压 → 安装 拆成可轮询的进度任务             */
/* ------------------------------------------------------------------ */

type FixJobKey = "download" | "unzip" | "install";

type FixJobStep = {
  key: FixJobKey;
  label: string;
  state: "pending" | "active" | "ok" | "skip" | "err";
  detail?: string;
};

type FixJob = {
  id: string;
  state: "running" | "done" | "error";
  percent: number;
  steps: FixJobStep[];
  result?: any;
  error?: string;
  at: number;
};

const fixJobs = new Map<string, FixJob>();
let fixJobSeq = 0;

function createFixJob(): FixJob {
  const job: FixJob = {
    id: `fj-${Date.now().toString(36)}-${++fixJobSeq}`,
    state: "running",
    percent: 0,
    steps: [
      { key: "download", label: "下载字体文件", state: "pending" },
      { key: "unzip", label: "解压字体包", state: "pending" },
      { key: "install", label: "安装到系统", state: "pending" },
    ],
    at: Date.now(),
  };
  /* 常驻服务里只留最近 20 个任务，别越堆越多 */
  if (fixJobs.size >= 20) {
    const oldest = fixJobs.keys().next().value;
    if (oldest) fixJobs.delete(oldest);
  }
  fixJobs.set(job.id, job);
  return job;
}

function fixJobStep(job: FixJob, key: FixJobKey): FixJobStep {
  return job.steps.find((s) => s.key === key) as FixJobStep;
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function finishFixJob(job: FixJob, result: any): any {
  job.state = result && result.ok ? "done" : "error";
  if (job.state === "done") job.percent = 100;
  if (!(result && result.ok)) job.error = (result && result.error) || job.error || "下载安装失败";
  job.result = result;
  job.at = Date.now();
  return result;
}

/**
 * 按字客网 font id 下载并安装，全程把进度写进 job：
 *   download 0→45%（真实字节数）  unzip 45→60%  install 60→100%
 * 返回值与旧版 /api/fontke/fetch 的同步响应一致。
 */
async function runFontkeFetch(job: FixJob, id: string): Promise<any> {
  /* --- 1. 下载 --- */
  const stDl = fixJobStep(job, "download");
  stDl.state = "active";
  stDl.detail = "正在连接字客网…";
  job.at = Date.now();
  const dl = await downloadFont(id, (got, total) => {
    if (total > 0) {
      job.percent = Math.min(44, Math.round((got / total) * 45));
      stDl.detail = `${fmtBytes(got)} / ${fmtBytes(total)}`;
    } else {
      job.percent = Math.max(job.percent, Math.min(30, 5 + Math.floor(got / 32768)));
      stDl.detail = `已接收 ${fmtBytes(got)}`;
    }
    job.at = Date.now();
  });
  if (!dl.ok) {
    stDl.state = "err";
    stDl.detail = dl.error || "下载失败";
    return finishFixJob(job, { ok: false, needLogin: !!dl.needLogin, error: dl.error });
  }

  const bytes = dl.bytes as Buffer;
  stDl.state = "ok";
  stDl.detail = `已下载 ${fmtBytes(bytes.length)}`;
  job.percent = 45;
  job.at = Date.now();

  let fileName = String(dl.fileName || `font-${id}.ttf`).replace(/[\\/:*?"<>|]/g, "_");

  const tmpDir = path.join(ROOT, "data", "uploads");
  fs.mkdirSync(tmpDir, { recursive: true });
  const stamp = Date.now();
  const tmpPath = path.join(tmpDir, `${stamp}_${fileName}`);
  fs.writeFileSync(tmpPath, bytes);

  /* 压缩包先解压再取字体，否则直接安装下载到的文件 */
  const cleanupPaths: string[] = [tmpPath];
  const cleanup = () => {
    for (const c of cleanupPaths) {
      try {
        fs.rmSync(c, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  try {
    /* --- 2. 解压 --- */
    const stUnzip = fixJobStep(job, "unzip");
    stUnzip.state = "active";
    job.at = Date.now();
    let toInstall: string[] = [tmpPath];
    const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (isZip) {
      const zipOut = path.join(tmpDir, `${stamp}_x`);
      fs.mkdirSync(zipOut, { recursive: true });
      cleanupPaths.push(zipOut);
      try {
        const inner = extractZipFonts(tmpPath, zipOut);
        if (!inner.length) {
          stUnzip.state = "err";
          stUnzip.detail = "压缩包里没有字体文件";
          return finishFixJob(job, { ok: false, error: "压缩包里没有找到字体文件" });
        }
        toInstall = inner;
        stUnzip.state = "ok";
        stUnzip.detail = `解出 ${inner.length} 个字体文件`;
      } catch (e: any) {
        stUnzip.state = "err";
        stUnzip.detail = "解压失败";
        return finishFixJob(job, { ok: false, error: "解压失败：" + (e?.message ?? "未知错误") });
      }
    } else {
      stUnzip.state = "skip";
      stUnzip.detail = "不是压缩包，直接安装";
    }
    job.percent = 60;
    job.at = Date.now();

    /* --- 3. 安装 --- */
    /*
     * 查重时把我们自己之前装过的排除掉：这样用户重新下载完整字体时，
     * 能直接覆盖早先装到的小体积试用件（stub），而不是报「已存在同名字体」。
     * 系统字体仍照常查重，不会被顶掉。
     */
    const stInstall = fixJobStep(job, "install");
    stInstall.state = "active";
    stInstall.detail = toInstall.length > 1 ? `0 / ${toInstall.length}` : "正在写入字体目录…";
    job.at = Date.now();

    const ourRegNames = new Set(
      listInstalled().flatMap((r) => r.faces.map((f) => f.regName))
    );
    const existing = new Set(
      readFontRegistry()
        .map((e) => e.regName)
        .filter((n) => !ourRegNames.has(n))
    );

    const results = [];
    for (let i = 0; i < toInstall.length; i++) {
      const fp = toInstall[i];
      stInstall.detail =
        toInstall.length > 1 ? `第 ${i + 1} / ${toInstall.length} 个` : "正在写入字体目录…";
      job.percent = 60 + Math.round(((i + 1) / toInstall.length) * 38);
      job.at = Date.now();
      const r = await withFontLock(() => installFontFile(fp, { existingRegNames: existing }));
      results.push(r);
    }

    const ok = results.every((r) => r.ok);
    if (ok) invalidateIndex();
    const first = results[0];
    const failed = results.find((r) => !r.ok);
    if (!first) {
      stInstall.state = "err";
      stInstall.detail = "没有可安装的字体";
      return finishFixJob(job, { ok: false, error: "没有可安装的字体" });
    }
    if (ok) {
      stInstall.state = "ok";
      stInstall.detail = `已安装 ${results.length} 个字体文件`;
      statsTrack("fix_download");
      return finishFixJob(job, { ...first, installedCount: results.length });
    }
    stInstall.state = "err";
    stInstall.detail = (failed && failed.error) || "安装失败";
    return finishFixJob(job, failed ?? first);
  } finally {
    cleanup();
  }
}

async function handlePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
) {
  try {
    /*
     * 自动更新：发起一次「下载 + 安装」后台任务。
     *
     * 为什么下载放在服务端而不是面板里：GitHub 的 Release 资产域名不带
     * CORS 头，Chromium 里 fetch 直接被拦（实测）。版本检查能过只是因为
     * api.github.com 带 CORS，资产下载是另一个域名。
     *
     * 为什么只是一个"发起"：几十 MB 的安装包不适合挂在一个请求体里，
     * 前端拿 jobId 轮询进度，中途断了也能看清是卡住还是在下。
     */
    if (url.pathname === "/api/update/install") {
      if (!isInstalledCopy()) {
        json(res, {
          ok: false,
          error: "当前是从源码目录运行的开发模式，自动更新已禁用（会覆盖你的开发目录）",
        }, 400);
        return;
      }
      if (isBusy()) {
        json(res, { ok: false, error: "已经有一个更新在进行中" }, 409);
        return;
      }

      const raw = await readBody(req, 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const version = String(body.version ?? "").trim();
      const downloadUrl = String(body.url ?? "").trim();
      const sha256 = String(body.sha256 ?? "").trim().toLowerCase();

      if (!/^\d+\.\d+\.\d+$/.test(version)) {
        json(res, { ok: false, error: "版本号不合法" }, 400);
        return;
      }
      if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
        json(res, { ok: false, error: "sha256 格式不合法" }, 400);
        return;
      }

      const verdict = checkDownloadUrl(downloadUrl);
      if (!verdict.ok) {
        json(res, { ok: false, error: verdict.error }, 400);
        return;
      }

      const st = startUpdate(version, downloadUrl, sha256 || undefined);
      json(res, { ok: true, state: st });
      return;
    }

    /*
     * 装完之后由前端调用，让老进程自己退出。
     *
     * 不自动退：装完还要让前端把"请重开 Illustrator"显示出来，
     * 一退出面板就成了一张断了线的空壳。
     * 但也不能不退 —— 端口一直被老进程占着，launcher 探活会认为
     * "已经在跑"，新版本永远不会被拉起来，用户重开也还是旧界面。
     */
    if (url.pathname === "/api/update/restart") {
      json(res, { ok: true });
      setTimeout(() => {
        try {
          process.exit(0);
        } catch {
          /* ignore */
        }
      }, 600);
      return;
    }

    /*
     * 转曲恢复：识别
     *
     * 入参就是 AI 侧 fdRecoverScan 的返回（导出的图路径 + 每个轮廓的像素框）。
     * 聚类、裁剪、OCR、坐标换算全在这一步做完。
     */
    /*
     * 转曲恢复：按路径几何渲染 + 识别。
     *
     * 这是主通道。AI 侧 fdRecoverGeometry 只回传轮廓坐标（不导图片），
     * 由 Python 自己画图并顺便算出每个轮廓的精确像素框，再走原来的
     * 聚类 + 逐字识别流程。
     *
     * 换掉原来的「AI 导出 PNG」原因：doc.exportFile 在真实文档上会卡住
     * AI 的 UI 线程，CEP 的 evalScript 回调永不返回，面板看起来完全没反应。
     */
    if (url.pathname === "/api/recover/geometry") {
      /* 几百个字的轮廓点串能到几百 KB，给足上限 */
      const raw = await readBody(req, 24 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const shapes = Array.isArray(body.shapes) ? body.shapes : [];
      if (shapes.length === 0) {
        json(res, { ok: false, error: "缺少轮廓数据" }, 400);
        return;
      }

      /* 排列方向：缺省 h。竖排时渲染端按 x 投影切列、OCR 端整列旋转 */
      const orientation: "h" | "v" = body.orientation === "v" ? "v" : "h";
      const vertical = orientation === "v";

      const w = Number(body.w ?? 0);
      const h = Number(body.h ?? 0);
      if (!(w > 0 && h > 0)) {
        json(res, { ok: false, error: "画布尺寸非法" }, 400);
        return;
      }

      const dir = recoverDir();
      const pngPath = path.join(dir, `geom-${Date.now()}.png`);

      /*
       * 渲染倍率。
       *
       * AI 侧按 1pt = scale 像素回传轮廓，如果 1:1 渲染，一行 12pt 的
       * 说明文字只有 12 像素高 —— 字形细节全糊成黑块，OCR 会冒出
       * 「outiook」「reaa?」这种幻觉，字体比对更是全靠猜（实测候选分数
       * 挤在 0.84 附近，Top1 与 Top2 只差 0.4%）。
       *
       * 放大渲染后，同样的稿件 OCR 就干净了（outiook → outlook）。
       * 几何点、画布尺寸一起放大，scan.scale 也同步放大，所以
       * 文档坐标换算（box / scale）完全不用改。
       *
       * 倍率按画布面积自适应：大稿本来就字够大，放大只会让渲染和 OCR
       * 成倍变慢（18 行俄语稿 1 倍已要 57 秒），小稿才是真正受益的。
       */
      const area = w * h;
      const RS = area <= 200000 ? 4 : area <= 500000 ? 2 : 1;
      const scaledShapes = shapes.map((s: any) => ({
        c: Number(s?.c ?? 1),
        p: (Array.isArray(s?.p) ? s.p : []).map((flat: number[]) => {
          const out = new Array(flat.length);
          for (let i = 0; i + 1 < flat.length; i += 2) {
            out[i] = Number(flat[i]) * RS;
            out[i + 1] = Number(flat[i + 1]) * RS;
          }
          return out;
        }),
      }));

      try {
        const t0 = Date.now();
        const rendered = await getOcrEngine().renderGeometry(
          scaledShapes,
          w * RS,
          h * RS,
          pngPath.replace(/\\/g, "/"),
          3,
          orientation
        );

        const scan = {
          png: rendered.png,
          pngW: rendered.w,
          pngH: rendered.h,
          scale: Number(body.scale ?? 4) * RS,
          originX: Number(body.originX ?? 0),
          originY: Number(body.originY ?? 0),
          ptsW: Number(body.ptsW ?? 0),
          ptsH: Number(body.ptsH ?? 0),
          textFrames: Number(body.textFrames ?? 0),
          shapeCount: shapes.length,
          shapes: rendered.shapes,
          /* 位图 y 投影算出的行分界，多行识别全靠它 */
          bands: rendered.bands ?? [],
          orientation,
          /* 倾斜稿摆正的逆变换，pipeline 用它把 doc 坐标变回原始画布 */
          skew: rendered.skew ?? null,
        } as any;

        const result = await recognizeScan(scan, {
          charWidthRatio: body.charWidthRatio ? Number(body.charWidthRatio) : undefined,
          mergeRatio: body.mergeRatio ? Number(body.mergeRatio) : undefined,
          /* 8 行以上走整行通道即可：逐字 OCR 在长稿上要跑几百次，
             而逐字校对区已隐藏，实测 18 行俄语稿省下约 45 秒 */
          skipCharOcr: (rendered.bands ?? []).length >= 8,
          orientation,
        });

        /*
         * 低置信度自检：整块文字被旋转 180° 时 OCR 会彻底崩（FD-20261112
         * 那份实测平均 0.176，读成 "areeaase"），而字体比对、字号闭环、
         * 位置全被这串乱码带偏 —— 用户会一次报「少字 / 认错 / 字体不对 /
         * 字号字距不对 / 位置不对」五个问题，其实只是同一个根因。
         *
         * 只在原图平均分 < 0.5 时翻 180° 重跑一次整行 OCR；翻正分 > 0.75
         * 且高出 0.3 以上才判定「疑似倒转」，并把翻正读到的原文一起返回。
         * **不自动摆正**：旋转识别按用户决定保持冻结；而且让用户在 AI 里
         * 把稿子转正再识别，恢复出的文字方向才与原稿一致、位置也对得上。
         */
        const rlines: any[] = Array.isArray((result as any).lines)
          ? (result as any).lines
          : [];
        const ocrAvg = rlines.length
          ? rlines.reduce((s: number, l: any) => s + Number(l.score || 0), 0) /
            rlines.length
          : 0;
        let flipAvg = 0;
        let flipText = "";
        let likelyFlipped180 = false;
        if (ocrAvg < 0.5 && rlines.length > 0) {
          try {
            const flipPng = path
              .join(dir, `flip-${Date.now()}.png`)
              .replace(/\\/g, "/");
            const boxes = rlines
              .filter((l: any) => l && l.box)
              .map((l: any) => [l.box.l, l.box.t, l.box.r, l.box.b]);
            const flip = await getOcrEngine().flipCheck(
              rendered.png,
              boxes,
              flipPng,
              vertical
            );
            flipAvg = Number(flip.avg || 0);
            likelyFlipped180 = flipAvg > 0.75 && flipAvg > ocrAvg + 0.3;
            if (likelyFlipped180) {
              flipText = (flip.lines || [])
                .map((x: any) => String(x.text || "").trim())
                .filter(Boolean)
                .join("\n");
            }
          } catch (e: any) {
            /* 自检失败不该影响主链路，但必须留痕 —— 否则「倒转稿没提示」
               到底是判据不满足还是自检自己炸了，日志里分不出来 */
            console.warn("[flipcheck] 倒转自检失败:", e?.message ?? e);
          }
        }

        json(res, {
          ok: true,
          ...result,
          /* 前端后续调 /api/recover/match 要用这张图和它对应的坐标系 */
          png: rendered.png,
          pngW: rendered.w,
          pngH: rendered.h,
          scale: scan.scale,
          originX: scan.originX,
          originY: scan.originY,
          textFrames: scan.textFrames,
          bands: rendered.bands ?? [],
          orientation,
          skew: rendered.skew ?? null,
          gear: { totalMs: Date.now() - t0, inkRatio: rendered.inkRatio },
          /* 倒转自检：面板据此给「先转正再识别」的提示，不改动识别结果 */
          ocrAvg: Math.round(ocrAvg * 1000) / 1000,
          flipAvg: Math.round(flipAvg * 1000) / 1000,
          likelyFlipped180,
          flipText,
        });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "渲染识别失败" }, 500);
      }
      return;
    }

    if (url.pathname === "/api/recover/recognize") {
      const raw = await readBody(req, 4 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const orientation: "h" | "v" = body.orientation === "v" ? "v" : "h";
      const scan = {
        png: String(body.png ?? ""),
        pngW: Number(body.pngW ?? 0),
        pngH: Number(body.pngH ?? 0),
        scale: Number(body.scale ?? 4),
        originX: Number(body.originX ?? 0),
        originY: Number(body.originY ?? 0),
        ptsW: Number(body.ptsW ?? 0),
        ptsH: Number(body.ptsH ?? 0),
        textFrames: Number(body.textFrames ?? 0),
        shapeCount: Number(body.shapeCount ?? 0),
        shapes: Array.isArray(body.shapes) ? body.shapes : [],
        bands: Array.isArray(body.bands) ? body.bands : [],
        orientation,
      };

      if (!scan.png || scan.shapes.length === 0) {
        json(res, { ok: false, error: "缺少图片或轮廓数据" }, 400);
        return;
      }

      try {
        const result = await recognizeScan(scan, {
          charWidthRatio: body.charWidthRatio ? Number(body.charWidthRatio) : undefined,
          mergeRatio: body.mergeRatio ? Number(body.mergeRatio) : undefined,
          orientation,
        });
        json(res, { ok: true, ...result });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "识别失败" }, 500);
      }
      return;
    }

    /*
     * 转曲恢复：猜原稿字体
     *
     * 只比 2-3 个代表字，不是每个字都比 —— 同一段文字字体必然相同，
     * 而打开一个中文字体要 20-40ms，全字参与会把耗时翻好几倍。
     */
    /*
     * 转曲恢复：把一行按墨迹空隙拆成 n 段。
     *
     * 用途：同一行里有多套样式（粗体标签 + 常规内容、大小字号混排）时，
     * 整行会被统一成一个字体一个字号。这里让用户指定段数，服务端只在
     * 真实空白列下刀，每段再走各自的识别/字体比对/恢复。
     *
     * 为什么不自动判断哪里换了样式：实测这批转曲稿的信号不够 ——
     * 单一样式稿笔画只有 2px、字重差 ±1px 与噪声同量级，字框高度被
     * 大小写主导（同行波动 ±40%），整行渲染比对又会因字距漂移对不齐。
     * 三条路都验证过且都不可靠，硬切必然误伤，所以改成用户可控。
     */
    if (url.pathname === "/api/recover/split-line") {
      const raw = await readBody(req, 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const png = String(body.png ?? "");
      const box = Array.isArray(body.box) ? body.box.map(Number) : null;
      const n = Number(body.n ?? 2);
      if (!png || !box || box.length < 4 || box.some((v: number) => !Number.isFinite(v))) {
        json(res, { ok: false, error: "缺少图片或行框" }, 400);
        return;
      }
      if (!isSafeRecoverPath(png)) {
        json(res, { ok: false, error: "拒绝读取工作目录之外的图片" }, 400);
        return;
      }
      if (!(n >= 2 && n <= 8)) {
        json(res, { ok: false, error: "段数需在 2~8 之间" }, 400);
        return;
      }

      try {
        const segments = await getOcrEngine().splitLine(
          png, box, Math.round(n), body.vertical === true
        );
        json(res, { ok: true, segments });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "拆分失败" }, 500);
      }
      return;
    }

    /*
     * 按给定像素框直接读文本（行内分段用）。
     *
     * 和 /api/recover/recognize 的区别：那条走完整管线（再算行带、再聚类），
     * 而这里已经知道"就是一个框、就是一行"，直接交给整行识别器最省事也最准。
     */
    if (url.pathname === "/api/recover/ocr-lines") {
      const raw = await readBody(req, 4 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const png = String(body.png ?? "");
      const boxes = Array.isArray(body.boxes) ? body.boxes : [];
      if (!png || boxes.length === 0) {
        json(res, { ok: false, error: "缺少图片或框" }, 400);
        return;
      }
      if (!isSafeRecoverPath(png)) {
        json(res, { ok: false, error: "拒绝读取工作目录之外的图片" }, 400);
        return;
      }

      try {
        const clean = boxes
          .filter((b: any) => Array.isArray(b) && b.length >= 4)
          .map((b: any) => b.slice(0, 4).map(Number));
        const out = await getOcrEngine().recognizeLines(png, clean, 3, body.vertical === true);
        json(res, {
          ok: true,
          lines: out.map((r: any) => ({
            text: String(r?.text ?? ""),
            score: Number(r?.score ?? 0),
          })),
        });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "识别失败" }, 500);
      }
      return;
    }

    /*
     * 转曲恢复：识字体网（LikeFont）在线兜底识别。
     *
     * 本机字库没有原字体时，字形比对只能给「最像的本机字体」；这里把
     * 最多 4 个互不重复的单字裁剪图交给识字体网页版的「手动拼字」接口，
     * 用全量字库反查真正字体名。纯服务端 HTTP，不启动浏览器、不需要登录；
     * 上传时不勾选社区发布。失败由前端降级为手动「去字体找回」。
     */
    if (url.pathname === "/api/recover/likefont") {
      const raw = await readBody(req, 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const png = String(body.png ?? "");
      if (!png || !isSafeRecoverPath(png)) {
        json(res, { ok: false, error: "缺少图片或图片路径不安全", reason: "bad-png" }, 400);
        return;
      }
      const chars = Array.isArray(body.chars) ? body.chars : [];
      const lines = (Array.isArray(body.lines) ? body.lines : [])
        .map((l: any) => ({
          text: String(l?.text ?? ""),
          box: Array.isArray(l?.box) ? l.box.slice(0, 4).map((v: any) => Number(v) || 0) : [],
        }))
        .filter((l: any) => l.text && l.box.length >= 4);
      const picked: Array<{ text: string; box: number[] }> = [];
      const used = new Set<string>();
      for (const c of chars) {
        const ch = String(c?.ch ?? "").trim();
        if (!ch || Array.from(ch).length !== 1) continue;
        if (!/^[\p{L}\p{N}]$/u.test(ch)) continue;
        const bx = Array.isArray(c?.box) ? c.box : null;
        if (!bx || bx.length < 4) continue;
        const box = bx.slice(0, 4).map((v: any) => Number(v) || 0);
        const bw = Math.abs(box[2] - box[0]);
        const bh = Math.abs(box[3] - box[1]);
        if (bh <= 0 || bw / bh < 0.32) continue;
        if (Number(c?.score ?? 0) < 0.25) continue;
        if (used.has(ch)) continue;
        used.add(ch);
        picked.push({ text: ch, box });
        if (picked.length >= 4) break;
      }
      if (!picked.length && !lines.length) {
        json(
          res,
          {
            ok: false,
            reason: "no-glyphs",
            error: "这批字没有可单独提交的单字切片，请去字体找回手动搜字体名",
          },
          422
        );
        return;
      }
      try {
        const t0 = Date.now();
        const glyphs = await getOcrEngine().glyphCrops(png, picked, lines);
        if (!glyphs.length) {
          json(
            res,
            {
              ok: false,
              reason: "no-glyphs",
              error: "单字裁剪失败，请去字体找回手动搜字体名",
            },
            422
          );
          return;
        }
        const out = await identifyByLikeFont({ pngPath: png, glyphs });
        json(res, { ...out, ms: Date.now() - t0 });
      } catch (e: any) {
        console.warn("[likefont]", e?.code || "", e?.message || e);
        json(
          res,
          {
            ok: false,
            reason: e?.code || "likefont-failed",
            error: e?.message || "在线识字体失败，请去字体找回手动搜字体名",
          },
          502
        );
      }
      return;
    }

    if (url.pathname === "/api/recover/match") {
      const raw = await readBody(req, 8 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const png = String(body.png ?? "");
      const vertical = body.vertical === true;
      const chars = Array.isArray(body.chars) ? body.chars : [];
      const lineText = String(body.lineText ?? "").trim();
      const lineBox = Array.isArray(body.lineBox) ? body.lineBox : null;
      /* 新版面板传多行：每行带自己的墨迹框和文本，逐行比对再加权 */
      const lineRows = Array.isArray(body.lines) ? body.lines : [];
      /* 诊断：记录面板实际下发的参数，排查「切片没参与比对」这类前端问题 */
      try {
        const lg = path.join(recoverDir(), "match-request.log");
        fs.appendFileSync(
          lg,
          new Date().toISOString() +
            " vertical=" + vertical +
            " chars=" + chars.length +
            " lines=" + lineRows.length +
            " lineText=" + JSON.stringify(lineText) +
            " appjs=" + String(body.appjs ?? "") +
            "\n"
        );
      } catch {}
      if (!png || (chars.length === 0 && !lineText && lineRows.length === 0)) {
        json(res, { ok: false, error: "缺少图片或字符数据" }, 400);
        return;
      }

      const idx = loadIndex();

      try {
        const t0 = Date.now();
        let ranked: any[];
        let samples: string[];
        let mode = "glyph";
        /* 整行分数不可信时，服务端额外探测出来的分段结果 */
        let autoSegments: any = null;
        /* 实际参与比对的文本：字体垂直度量要用同一句来测墨迹底 */
        let matchText = "";

        if (lineRows.length > 0 || lineText) {
          /*
           * 整行轮廓比对：拿 OCR 认出的整句，用每个候选字体渲染一遍，
           * 跟转曲轮廓比归一化后的形状。多行时每行单独比、按墨迹面积加权：
           * 某一行文本有小错也不至于把结果带偏。实测两行英文稿，只比第一行
           * 且文本带行首幻觉 "..." 时 Baloo 2 0.8386 排第一、各字体挤成噪声；
           * 两行加权后 MiSans 包揽前六。
           */
          mode = "line";
          const pool = dedupeByPostScriptName(
            idx.faces.filter(
              (f) => f.postScriptName && f.health !== "missing-file" && f.filePath
            )
          );
          const targets = lineRows.length > 0
            ? lineRows
                .filter((x: any) => x && String(x.text ?? "").trim())
                .sort(
                  (a: any, b: any) =>
                    String(b.text ?? "").length - String(a.text ?? "").length
                )
                .slice(0, 6)
                .map((x: any) => ({
                  box: Array.isArray(x.box) ? x.box : null,
                  text: String(x.text).trim(),
                  weight: Number(x.weight ?? 1),
                }))
            : [{ box: lineBox, text: lineText, weight: 1 }];
          matchText = String(targets[0]?.text ?? "");

          /*
           * 切片：OCR 的逐字框经常把两三个字母粘成一格（"lis" / "co" / "ht"），
           * 框里本来就是多个字母，所以要比对就得**整串一起渲染**再比，
           * 不是拿它当单字（拿 "ht" 去比 "h" 必然全错，这正是旧代码
           * 只敢用 length===1 的切片、结果退化到只剩 "w" 和 "1" 两个的原因）。
           *
           * 过滤规则，每一条都是被真实数据逼出来的：
           *   1) 含标点一律丢。标点在所有字体里几乎一样（句点就是个小圆），
           *      不携带字体特征；"W." / "S." / "$:I." 这类还多是切分噪声。
           *   2) 极窄字符丢（宽/高 < 0.32）。l、i、1 在几百款字体里长一个样。
           *   3) 必须在行文本里找得到。OCR 会给幻觉字符，对不上就是噪声。
           *   4) 置信度门槛只设 0.25，**不作为主要判据** —— 汉字单字没有上下文，
           *      OCR 置信度天然只有 0.3~0.5（实测「滚滚长江东逝水」全部 0.29~0.50），
           *      按英文那种 0.6 去卡会把中文切片全部误杀。
           *      真正把关的是第 3 条；文本认错的切片会在 Python 侧
           *      因为余弦掉到 0.5 以下被剔除，不会污染排序。
           */
          const corrText = lineText || targets.map((t: any) => String(t.text ?? "")).join("");
          const slices: Array<{ box: number[]; text: string }> = (() => {
            if (!Array.isArray(chars) || chars.length === 0) return [];
            const out: Array<{ box: number[]; text: string; area: number }> = [];
            for (const c of chars as any[]) {
              const raw = String(c?.ch ?? "").trim();
              if (!raw || raw.length > 4) continue;
              if (/[^A-Za-z0-9\u3400-\u9fff]/.test(raw)) continue;
              const bx = Array.isArray(c?.box) ? c.box : null;
              if (!bx || bx.length < 4) continue;
              const box = bx.slice(0, 4).map((v: any) => Number(v) || 0);
              const bw = Math.abs(box[2] - box[0]);
              const bh = Math.abs(box[3] - box[1]);
              if (bh <= 0 || bw / bh < 0.32) continue;
              if (Number(c?.score ?? 0) < 0.25) continue;
              let text = raw;
              if (corrText) {
                const at = corrText.toLowerCase().indexOf(raw.toLowerCase());
                if (at < 0) continue;
                /* 大小写校正：OCR 常把 s 认成 S，用行文本里那一份覆盖 */
                text = corrText.substr(at, raw.length);
              }
              /*
               * 5) 单个拉丁字母不当切片。一个 E / O / Q 撑不起字体特征（几乎所有
               *    无衬线体都长一样），却最容易被带重音的字母带偏：É 的逐字框把
               *    重音一起框进去，OCR 只读成 E，切出来的图是「带撇的 E」去比
               *    候选字体的「E」，必然只有 0.5 上下 —— 实测一句法语标签 8 个
               *    切片里就有这么一颗毒片，把 Helvetica 的切片分从 0.94 拖到 0.88。
               *    汉字单字区分度高，照旧保留（只卡 A-Za-z0-9）。
               */
              if (text.length < 2 && /[A-Za-z0-9]/.test(text)) continue;
              const area = bw * bh;
              out.push({ box, text, area });
            }
            /* 框面积大的优先：2~3 个字母的粘连片信息量远高于单个窄字符 */
            out.sort((a, b) => b.area - a.area);
            /* 同一个字出现两次（「滚滚长江」）只留一个 —— 重复切片等于
               给这个字投两票，会让碰巧像它的字体被高估 */
            const used = new Set<string>();
            return out
              .filter((s) => {
                if (used.has(s.text)) return false;
                used.add(s.text);
                return true;
              })
              .slice(0, 8)
              .map(({ box, text }) => ({ box, text }));
          })();

          const scores = await getOcrEngine().compareLineFonts(
            png,
            targets,
            pool.map((f) => ({
              id: f.id,
              path: f.filePath,
              index: f.collectionIndex ?? 0,
            })),
            slices,
            vertical
          );
          const byId = new Map(scores.map((s) => [s.id, s]));
          ranked = pool
            .filter((f) => byId.has(f.id))
            .map((f) => {
              const s = byId.get(f.id)!;
              return {
                faceId: f.id,
                postScriptName: f.postScriptName,
                family: f.family,
                familyZh: f.familyZh,
                subfamily: f.subfamily,
                score: s.score,
                /* 字重 / 字宽吻合度：给面板显示，让「字体不对」能一眼
                   定位到是字族不对、字重不对，还是字宽不对 */
                weightFit: (s as any).weightFit ?? null,
                widthFit: (s as any).widthFit ?? null,
                geoFit: (s as any).geoFit ?? null,
                widthRatio: (s as any).widthRatio ?? null,
                /* 切片形状吻合度：诊断日志里带上它，以后「字体不对」
                   能一眼看出是形状判错、还是被字重/字宽修正翻盘 */
                sliceFit: (s as any).sliceFit ?? null,
              };
            })
            .sort((a, b) => b.score - a.score)
            /* 给 12 个而不是 6 个：字体识别是「最相似推荐」而不是鉴定，
               真身常排在第 7~10 位（实测 Arial 排第 7 名），只给 6 个
               用户根本看不到正确答案 */
            .slice(0, 12);
          samples = [];

          /*
           * 整行分数过低 → 很可能这一行里混了两种字重/字号（粗体标题 +
           * 常规正文是最常见的说明书排版）。整行只按一个字重渲染，正确
           * 字体会被整片挤下去（实测 0.48，推荐成 Gabriola 装饰体）。
           * 这里按最宽空白拆两段各自比对，明显变好才回报给面板。
           */
          if (targets.length === 1 && Array.isArray(targets[0].box)) {
            const whole = ranked[0]?.score ?? 0;
            if (whole > 0 && whole < 0.6) {
              autoSegments = await probeSplitSegments(
                png,
                targets[0].box as number[],
                pool,
                whole,
                vertical
              );
            }
          }
        } else {
          const result = await matchFont(
            png,
            chars.map((c: any) => ({
              ch: String(c.ch ?? ""),
              score: Number(c.score ?? 0),
              box: {
                l: Number(c.box?.[0] ?? 0),
                t: Number(c.box?.[1] ?? 0),
                r: Number(c.box?.[2] ?? 0),
                b: Number(c.box?.[3] ?? 0),
              },
            })),
            idx,
            { limit: 6, maxSamples: Number(body.maxSamples ?? 5) }
          );
          ranked = result.candidates;
          samples = result.samples;
        }

        /*
         * 整行分数过低时，主动探测「这一行里混了两种字重/字号」。
         *
         * 实测 FD-20261117-142243：`• WARNING:(粗) Do not use ...(常规)`，
         * 整行按单一字重渲染，WARNING 段全错 → 最高分只有 0.48，面板推荐
         * 了 Gabriola（装饰体）。同一行按最宽空白切成两段后分别是 0.94 / 0.86。
         *
         * 为什么不在正常稿上跑：两条 compare 加一次 OCR 要 4~6 秒。只在
         * 整行已经不可信（< 0.6）时才跑，正常稿零额外开销、零误报。
         */
        /* 原始余弦分数绝对值偏低（转曲图是「抗锯齿渲染再二值化」，候选字体是
         * 「直接扫描线填充」，两者边缘处理天然不同）。按最高分归一化后再给前端，
         * 否则用户看到 30% 会以为没匹配上。
         */
        const topScore = Math.max(0.0001, ranked[0]?.score ?? 0);

        /*
         * 垂直度量：AI 的 textFrame.visibleBounds 下边是「行框底」
         * （= 基线 − descent×字号），不是字形墨迹的底。恢复时直接拿它对位，
         * 整行就会按该字体的 descender 高度上移 —— 于是「换一个字体，
         * 偏移量就变」。实测 FD-20261118-102207：华文琥珀 11.9pt 整体偏高。
         *
         * 这里给每个候选算两项（都按 em 归一化）：
         *   descent   行框底比基线低多少
         *   inkBottom 这行字在该字体下墨迹底比基线低多少（负数=墨迹在基线之上）
         * 前端算 lift = descent + inkBottom，恢复时把行框底换成墨迹底。
         */
        const lifts = new Map<string, { descent: number; inkBottom: number; inkHeight: number }>();
        try {
          const sampleText = matchText;
          const pairs: Array<[string, number]> = [];
          const seenPath = new Set<string>();
          /* 只测前 8 个：每个字体要渲染一次量墨迹，12 个会多花半秒；
             真身几乎都在前几名，后面的候选算不到就和改动前一样退回 0 */
          for (const c of ranked.slice(0, 8)) {
            const face = idx.faces.find(
              (x) => x.postScriptName === c.postScriptName && x.filePath
            );
            if (!face?.filePath) continue;
            const key = face.filePath + "#" + (face.collectionIndex || 0);
            if (seenPath.has(key)) continue;
            seenPath.add(key);
            pairs.push([face.filePath, Number(face.collectionIndex) || 0]);
          }
          if (pairs.length) {
            const ms = await getOcrEngine().fontMetrics(pairs, sampleText);
            /* TTC 合集里同一文件有多个 face，key 必须带 index */
            for (const m of ms) {
              lifts.set(String(m.path) + "#" + (Number(m.index) || 0), m);
            }
          }
        } catch {
          /* 度量失败不影响匹配：前端拿不到 lift 就退回旧的对位方式 */
        }

        const candidates = ranked.map((c) => {
          const face = idx.faces.find(
            (x) => x.postScriptName === c.postScriptName && x.filePath
          );
          const m = face?.filePath
            ? lifts.get(
                String(face.filePath) + "#" + (Number(face.collectionIndex) || 0)
              )
            : null;
          return {
            ...c,
            rel: Math.round((c.score / topScore) * 100),
            descent: m ? Math.round(m.descent * 1000) / 1000 : null,
            inkBottom: m ? Math.round(m.inkBottom * 1000) / 1000 : null,
            inkHeight: m && typeof m.inkHeight === "number"
              ? Math.round(m.inkHeight * 1000) / 1000
              : null,
          };
        });

        statsTrack("recover_scan");
        json(res, {
          ok: true,
          candidates,
          samples,
          mode,
          segments: autoSegments,
          best: candidates[0] ?? null,
          durationMs: Date.now() - t0,
        });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "字体匹配失败" }, 500);
      }
      return;
    }

    /*
     * 常用字体计数：面板在「真正用上」某个字体时打一点。
     * 失败一律静默（返回 ok:false 也只是少记一次，不该打断用户操作）。
     */
    if (url.pathname === "/api/usage/hit") {
      const raw = await readBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const ok = hitUsage(
        String(body.ps ?? body.postScriptName ?? ""),
        Number(body.weight ?? 1)
      );
      /* 匿名统计：weight=3 是「应用到选区」，2 是恢复转曲里点「应用」，1 只是看详情不计 */
      const w = Number(body.weight ?? 1);
      if (ok && w >= 2) statsTrack(w === 2 ? "recover_apply" : "apply_font");
      json(res, { ok }, ok ? 200 : 400);
      return;
    }

    /* --------------------------- 匿名使用统计 --------------------------- */
    if (url.pathname === "/api/stats/settings") {
      const raw = await readBody(req, 16 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      json(res, { ok: true, ...setStatsEnabled(body.enabled !== false) });
      return;
    }

    if (url.pathname === "/api/stats/track") {
      const raw = await readBody(req, 16 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const name = String(body.name ?? "");
      if (!isStatsEventName(name)) {
        json(res, { ok: false, error: "unknown event" }, 400);
        return;
      }
      statsTrack(name);
      json(res, { ok: true });
      return;
    }

    /*
     * 从「常用」里移除。前端传整族 ps 名（top 接口的 psList），
     * 一次多选的多个家族合并成一个数组提交。
     * 返回被删的原始计数，面板据此做「撤销」。
     */
    if (url.pathname === "/api/usage/remove") {
      const raw = await readBody(req, 256 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const list: string[] = Array.isArray(body.ps) ? body.ps : [];
      const u = loadUsage();
      const removed: Record<string, { n: number; t: number }> = {};
      for (const name of list) {
        const k = String(name ?? "").trim().toLowerCase();
        if (!k || !u[k]) continue;
        removed[k] = u[k];
        delete u[k];
      }
      saveUsage();
      json(res, { ok: true, removed, left: Object.keys(u).length });
      return;
    }

    /* 撤销移除：原样写回计数，不动时间戳 */
    if (url.pathname === "/api/usage/restore") {
      const raw = await readBody(req, 256 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const entries = body.entries && typeof body.entries === "object" ? body.entries : {};
      const u = loadUsage();
      let n = 0;
      for (const k of Object.keys(entries)) {
        const e = entries[k] || {};
        const key = String(k).trim().toLowerCase();
        if (!key) continue;
        u[key] = {
          n: Number(e.n) || 1,
          t: Number(e.t) || Date.now(),
          /* 撤销时必须把「应用次数」一起写回去，否则记录会掉出常用榜 */
          a: Number(e.a) || 0,
        };
        n++;
      }
      saveUsage();
      json(res, { ok: true, restored: n });
      return;
    }

    /*
     * 客户端诊断日志（追加写 data/client.log）。
     *
     * 为什么要这条：CEP 面板里看不了 console，AI 侧的每次调用结果
     * （尤其是「应用到选中的文字」失败时 JSX 到底回了什么）没有任何地方
     * 留下来，只能靠用户复述两秒后就被重置的按钮文字。落一行 JSON 便宜得多。
     */
    if (url.pathname === "/api/debug/log") {
      const raw = await readBody(req, 256 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const file = path.join(ROOT, "data", "client.log");
      const line = JSON.stringify({ at: new Date().toISOString(), ...body });
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        /* 超过 1MB 就轮转一份，别让它无限长 */
        try {
          const st = fs.statSync(file);
          if (st.size > 1024 * 1024) fs.renameSync(file, file + ".1");
        } catch {
          /* 文件还不存在 */
        }
        fs.appendFileSync(file, line + "\n", "utf-8");
      } catch {
        /* 诊断日志写不了不影响功能 */
      }
      return json(res, { ok: true });
    }

    /*
     * 诊断日志：用户在面板里勾选问题类型后一键生成。
     * 同时落一份完整 JSON（排查用）和一份可直接复制的纯文本。
     */
    if (url.pathname === "/api/feedback/report") {
      const raw = await readBody(req, 4 * 1024 * 1024);
      let body: any = {};
      try {
        body = JSON.parse(raw.toString("utf-8") || "{}");
      } catch {
        json(res, { ok: false, error: "请求不是合法 JSON" }, 400);
        return;
      }

      const d = new Date();
      const p2 = (n: number) => String(n).padStart(2, "0");
      const id = `FD-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(
        d.getHours()
      )}${p2(d.getMinutes())}${p2(d.getSeconds())}`;

      try {
        const dir = path.resolve(ROOT, "data", "feedback");
        fs.mkdirSync(dir, { recursive: true });
        const text = buildReportText(id, body);
        const jsonPath = path.join(dir, `${id}.json`);
        const txtPath = path.join(dir, `${id}.txt`);
        fs.writeFileSync(
          jsonPath,
          JSON.stringify({ id, at: d.toISOString(), ...body }, null, 2),
          "utf-8"
        );
        fs.writeFileSync(txtPath, text, "utf-8");
        json(res, { ok: true, id, text, jsonPath, txtPath });
      } catch (e: any) {
        json(res, { ok: false, error: e?.message ?? "写日志失败" }, 500);
      }
      return;
    }

    /* 安装预览（浏览器拖拽：上传二进制，只解析不安装） */
    if (url.pathname === "/api/inspect-raw") {
      const buf = await readBody(req, 200 * 1024 * 1024);
      if (buf.length === 0) return json(res, { ok: false, error: "空文件" }, 400);

      const rawName = req.headers["x-filename"];
      let fileName = "uploaded-font.ttf";
      if (typeof rawName === "string" && rawName) {
        try {
          fileName = path.basename(decodeURIComponent(rawName));
        } catch {
          fileName = path.basename(rawName);
        }
      }

      const tmpDir = path.join(ROOT, "data", "uploads");
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpPath = path.join(
        tmpDir,
        `probe_${Date.now()}_${fileName.replace(/[\\/:*?"<>|]/g, "_")}`
      );
      fs.writeFileSync(tmpPath, buf);
      try {
        return json(res, inspectFontFile(tmpPath, fileName));
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          /* ignore */
        }
      }
    }

    /* 安装预览（CEP 文件对话框：本地路径） */
    if (url.pathname === "/api/inspect") {
      const raw = await readBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      return json(res, inspectFontFile(String(body.path ?? "")));
    }

    /* 安装（本地路径，CEP 面板的文件对话框走这条） */
    if (url.pathname === "/api/install") {
      const raw = await readBody(req, 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      const result = await withFontLock(() => {
        const existing = new Set(readFontRegistry().map((e) => e.regName));
        return installFontFile(String(body.path ?? ""), {
          existingRegNames: existing,
          overwrite: !!body.overwrite,
        });
      });

      if (result.ok) {
        invalidateIndex();
        statsTrack("install_font");
      }
      return json(res, result, result.ok ? 200 : 400);
    }

    /* 安装（直接上传二进制，浏览器拖拽走这条） */
    if (url.pathname === "/api/install-raw") {
      const buf = await readBody(req, 200 * 1024 * 1024);
      if (buf.length === 0) return json(res, { ok: false, error: "空文件" }, 400);

      const rawName = req.headers["x-filename"];
      let fileName = "uploaded-font.ttf";
      if (typeof rawName === "string" && rawName) {
        try {
          fileName = path.basename(decodeURIComponent(rawName));
        } catch {
          fileName = path.basename(rawName);
        }
      }

      const tmpDir = path.join(ROOT, "data", "uploads");
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpPath = path.join(
        tmpDir,
        `${Date.now()}_${fileName.replace(/[\\/:*?"<>|]/g, "_")}`
      );
      fs.writeFileSync(tmpPath, buf);

      const existing = new Set(readFontRegistry().map((e) => e.regName));
      const result = await withFontLock(() =>
        installFontFile(tmpPath, { existingRegNames: existing })
      );

      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }

      if (result.ok) {
        invalidateIndex();
        statsTrack("install_font");
      }
      return json(res, result, result.ok ? 200 : 400);
    }

    /* 卸载：给 id 走台账，给 path 走文件，给 family 整族卸（用户自己装的也能卸） */
    if (url.pathname === "/api/uninstall") {
      const raw = await readBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");

      /* --- 整个家族：卡片上的 × 走这条 --- */
      if (typeof body.family === "string" && body.family) {
        loadIndex();
        const group = families.find((g) => g.key === body.family);
        if (!group) return json(res, { ok: false, error: "没有这个字体家族" }, 400);

        const userFaces = group.faces.filter((f) => f.scope === "user");
        const sysFaces = group.faces.filter((f) => f.scope === "system");

        const done: string[] = [];
        const failed: Array<{ file: string; error: string }> = [];

        /* 用户级：普通权限就能删 */
        const userPaths = Array.from(new Set(userFaces.map((f) => f.filePath)));
        for (const p of userPaths) {
          const r = await withFontLock(() => uninstallFontByPath(p));
          if (r.ok) done.push(p);
          else failed.push({ file: p.split(/[\\/]/).pop() || p, error: r.error || "未知原因" });
        }

        /* 系统级：一次性提权批量删，只弹一次 UAC */
        const sysPaths = Array.from(new Set(sysFaces.map((f) => f.filePath)));
        if (sysPaths.length) {
          const elev = await uninstallSystemFonts(sysPaths, group.faces);
          for (const f of elev.files) {
            const name = f.path.split(/[\\/]/).pop() || f.path;
            if (f.ok) done.push(f.path);
            else failed.push({ file: name, error: f.error || "未知原因" });
          }
          if (!elev.ok && elev.error && elev.files.length === 0) {
            failed.push({ file: `${sysPaths.length} 个系统字体`, error: elev.error });
          }
        }

        if (done.length) {
          invalidateIndex();
          statsTrack("uninstall_font");
        }

        /* 失败原因落进 service.log：面板 toast 一闪而过，事后只剩状态码就查不动了 */
        if (failed.length) {
          console.log(
            `[uninstall] family=${body.family} 成功 ${done.length} 个，失败 ${failed.length} 个：` +
              failed.map((f) => `${f.file}（${f.error}）`).join("；")
          );
        }

        return json(res, {
          ok: failed.length === 0,
          done: done.map((p) => p.split(/[\\/]/).pop()),
          failed,
          skipped: 0,
          error: failed.length
            ? `${done.length} 个成功，${failed.length} 个失败：` +
              failed.map((f) => `${f.file}（${f.error}）`).join("；")
            : undefined,
        }, failed.length === 0 ? 200 : 400);
      }

      /* --- 单条：给 id 优先，其次给 path --- */
      const byPath = typeof body.path === "string" && body.path.trim();
      if (!byPath) {
        const result = await withFontLock(() => uninstallFont(String(body.id ?? "")));
        if (result.ok) {
          invalidateIndex();
          statsTrack("uninstall_font");
        } else console.log(`[uninstall] id=${body.id} 失败：${result.error ?? "未知原因"}`);
        return json(res, result, result.ok ? 200 : 400);
      }

      const targetPath = String(body.path);
      if (isSystemFontPath(targetPath)) {
        loadIndex();
        const faces = (index?.faces ?? []).filter(
          (f) => f.filePath.toLowerCase() === path.resolve(targetPath).toLowerCase()
        );
        const elev = await uninstallSystemFonts([targetPath], faces);
        if (elev.ok) {
          invalidateIndex();
          statsTrack("uninstall_font");
        } else {
          const detail = elev.files
            .filter((f) => !f.ok)
            .map((f) => `${f.path}（${f.error || "未知原因"}）`)
            .join("；");
          console.log(
            `[uninstall] 系统字体 ${targetPath} 失败：` +
              `${elev.error || "未知原因"}${detail ? ` | ${detail}` : ""}`
          );
        }
        return json(res, { ...elev, error: elev.error }, elev.ok ? 200 : 400);
      }

      const result = await withFontLock(() => uninstallFontByPath(targetPath));
      if (result.ok) {
        invalidateIndex();
        statsTrack("uninstall_font");
      } else console.log(`[uninstall] ${targetPath} 失败：${result.error ?? "未知原因"}`);
      return json(res, result, result.ok ? 200 : 400);
    }

    /* 还原 */
    if (url.pathname === "/api/restore") {
      const raw = await readBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const result = await withFontLock(() => {
        /* 还原也要查重：同名字体可能已经被重新装过 */
        const existing = new Set(readFontRegistry().map((e) => e.regName));
        return restoreFont(String(body.id ?? ""), { existingRegNames: existing });
      });
      if (result.ok) invalidateIndex();
      return json(res, result, result.ok ? 200 : 400);
    }

    /* 缺失字体补齐：按字客网 font id 下载并安装（async 走进度任务，否则同步返回） */
    if (url.pathname === "/api/fontke/fetch") {
      const raw = await readBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const id = String(body.id ?? "").trim();
      if (!/^\d+$/.test(id)) {
        return json(res, { ok: false, error: "font id 不合法" }, 400);
      }

      if (body.async) {
        const job = createFixJob();
        void runFontkeFetch(job, id).catch((e: any) => {
          const st = job.steps.find((s) => s.state === "active");
          if (st) {
            st.state = "err";
            st.detail = e?.message ?? "下载安装失败";
          }
          finishFixJob(job, { ok: false, error: e?.message ?? "下载安装失败" });
        });
        return json(res, { ok: true, job: job.id });
      }

      const job = createFixJob();
      const result = await runFontkeFetch(job, id).catch((e: any) => {
        finishFixJob(job, { ok: false, error: e?.message ?? "下载安装失败" });
        return job.result;
      });
      const status = result && result.ok ? 200 : result && result.needLogin ? 401 : result && result.error ? 400 : 502;
      return json(res, result, status);
    }

    /* 缺失字体分析：拿文档用到的字体名，判断哪些缺失并给出近似字体 */
    if (url.pathname === "/api/missing/analyze") {
      const raw = await readBody(req, 1024 * 1024);
      const body = JSON.parse(raw.toString("utf-8") || "{}");
      const names: string[] = Array.isArray(body.names)
        ? body.names.map((x: any) => String(x ?? "").trim()).filter(Boolean)
        : [];

      /*
       * 文档自己声明的字体清单（XMP）是「上次保存时」的快照，只在
       * 面板读不到实时字体（DOM 扫不出来）时兜底。
       *
       * 以前是把两边取并集，结果很坑：替换完 NotoSans-Regular 但没有保存文档，
       * XMP 里还留着老名字，重新扫描又被它补回来，用户看到「替换了 2464 处，
       * 一扫描又出现」。DOM 是实时真值，有 DOM 就以 DOM 为准。
       */
      const docPath = String(body.docPath ?? "").trim();
      const xmpNames = docPath ? readXmpFontNames(docPath) : [];
      const liveNames = names.length ? names : xmpNames;
      const allNames: string[] = [];
      const seenName = new Set<string>();
      for (const n of liveNames) {
        const key = normFontName(n);
        if (!key || seenName.has(key)) continue;
        seenName.add(key);
        allNames.push(n);
      }

      const idx = index ?? loadIndex();
      const usable = makeFaceAvailability();

      /* AI 视角的字体清单（app.textFonts 的 name 集合），为空就退回只按文件判定 */
      const aiFontsRaw: string[] = Array.isArray(body.aiFonts)
        ? body.aiFonts.map((x: any) => String(x ?? "").trim()).filter(Boolean)
        : [];
      const aiNameSet = aiFontsRaw.length
        ? new Set(aiFontsRaw.map((n) => strictFontName(n)))
        : null;

      /* 家族 → faces。文档名与索引的家族字段写法不同（有无空格/连字符），
       * 统一拆成「家族 + 字重」后按家族归并再比字重，避免整串相等比不过。 */
      const byFamily = new Map<string, FontFace[]>();
      for (const f of idx.faces) {
        for (const k of faceFamilyKeys(f)) {
          const arr = byFamily.get(k);
          if (!arr) byFamily.set(k, [f]);
          else if (arr.indexOf(f) < 0) arr.push(f);
        }
      }

      const items = allNames.map((name) => {
        const v = analyzeDocFont(name, byFamily, usable);
        /*
         * AI 自己认不认得这个名字（app.textFonts 里的名字）。
         *
         * 这是面板和字符面板对不上的主要来源：AI 装了但文件索引没扫到的
         * （Adobe Fonts、别的字体目录），或者文件刚装好但 AI 还没加载 ——
         * 后者在字符面板里就是一个星号。只按本机文件判定时，面板会说
         * 「都装好了」，AI 却还打着星，谁也说服不了谁。
         */
        const aiKnows = aiNameSet
          ? aiNameSet.has(strictFontName(name)) ||
            aiNameSet.has(normFontName(name))
          : null;
        return {
          name,
          missing: v.missing,
          aiKnows,
          reason: v.reason ?? "",
          matched: v.matched
            ? {
                family: v.matched.family,
                subfamily: v.matched.subfamily,
                psName: v.matched.postScriptName,
                fileName: v.matched.fileName,
              }
            : null,
          similar: v.missing ? rankSimilarNames(name) : [],
        };
      });

      /*
       * 诊断落盘：把「AI 报上来的原始名字 + 本机判定」记一行。
       *
       * 「面板说已装、AI 里还是缺」这类扯皮，光看截图永远分不清是
       * ①AI 报的名字和我们以为的不一样（哪怕只差一个连字符）、
       * ②名字一样但这台机器确实没有、
       * ③词表根本没扫到那段文字。
       * 有了这一行日志，一眼能看出是哪种，不用再靠猜。
       */
      try {
        const dataDir = path.join(ROOT, "data");
        fs.mkdirSync(dataDir, { recursive: true });
        fs.appendFileSync(
          path.join(dataDir, "missing-scan.log"),
          JSON.stringify({
            at: new Date().toISOString(),
            docPath,
            live: names.length,
            xmp: xmpNames.length,
            ai: aiFontsRaw.length,
            items: items.map((i) => ({
              name: i.name,
              missing: i.missing,
              aiKnows: i.aiKnows,
              ps: i.matched?.psName ?? "",
              family: i.matched?.family ?? "",
              sub: i.matched?.subfamily ?? "",
              reason: i.reason,
            })),
          }) + "\n",
          "utf8"
        );
      } catch {
        /* 日志写不进去不影响主流程 */
      }

      statsTrack("fix_scan");
      return json(res, {
        ok: true,
        docCount: allNames.length,
        sources: { xmp: xmpNames.length, scan: names.length, hasDocPath: !!docPath },
        items,
      });
    }

    json(res, { error: "not found" }, 404);
  } catch (e: any) {
    json(res, { ok: false, error: e.message }, 500);
  }
}

/*
 * 空闲自动退出。
 * 面板会在需要时自己把服务拉起来，所以没必要常驻占内存：
 * 关掉 Illustrator 之后没人访问，最多半小时就自己收摊。
 * 面板前端有心跳，只要面板开着就不会误判。
 */
const IDLE_TIMEOUT_MS = Number(process.env.FONTDECK_IDLE_MS ?? 30 * 60 * 1000);
let lastActivity = Date.now();

/*
 * 跨域来源白名单。
 *
 * 面板真正跑 UI 的是 iframe，地址就是 http://127.0.0.1:<port>，与服务同源 ——
 * 浏览器对同源请求根本不发 preflight。所以这里可以收得很紧：
 *
 *   - 不带 Origin：curl / launcher / 原生客户端探活，放行（浏览器一定会带）
 *   - 本端口同源：放行
 *   - 其余一律拒绝：跨站页面、sandbox iframe 的 "null"、别的本地端口
 *
 * 以前的版本放行了 "null"（早期面板直接以 file:// 加载），也放行了任意
 * 127.0.0.1:*。前者等于给 sandbox iframe 开口子，后者等于本机任何网页
 * 都能调 —— 两个都收掉了。真正的写操作闸门在 writeOriginAllowed()。
 */
let activePort = 0;

/*
 * 接口访问日志（追加写 data/api.log，2MB 轮转一份）。
 *
 * 为什么要这条：面板出错时只有两种可能——请求根本没发出去（CEP 那一侧
 * fetch 失败），或者发到了但服务端回了什么。以前这两种情况在本地都查不到，
 * 只能靠用户复述一句两秒后就被覆盖的提示。有了这行，谁的问题一眼就分得清。
 *
 * 只记 /api/，静态资源不记（列表滚动一次就是十几个请求，纯噪音）。
 */
function logApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (!url.pathname.startsWith("/api/")) return;
  const t0 = Date.now();
  const write = (note: string) => {
    const line =
      `${new Date().toISOString()} ${req.method} ${url.pathname} ${res.statusCode} ` +
      `${Date.now() - t0}ms origin=${String(req.headers.origin ?? "-")} ` +
      `ct=${String(req.headers["content-type"] ?? "-").split(";")[0]}` +
      (note ? ` ${note}` : "");
    try {
      const file = path.join(ROOT, "data", "api.log");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + ".1");
      } catch {
        /* 首次写，文件还不存在 */
      }
      fs.appendFileSync(file, line + "\n", "utf-8");
    } catch {
      /* 日志写不了不影响功能 */
    }
  };
  res.on("finish", () => write(""));
  /* 对端中途断开时 finish 不会触发，但这种情况恰恰最需要留痕 */
  res.on("close", () => {
    if (!res.writableFinished) write("aborted");
  });
}

function isSelfOrigin(origin: string): boolean {
  const port = activePort || PREFERRED_PORT;
  return new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${port}$`, "i").test(origin);
}

function originAllowed(origin: string): boolean {
  if (!origin) return true;
  return isSelfOrigin(origin);
}

/**
 * 写操作的来源校验。
 *
 * 浏览器对 POST 一定会带 Origin，页面自己也改不了这个头。所以「Origin 必须是
 * 本端口」就足够挡住 CSRF：恶意网页（Origin 是它的域名）、sandbox iframe
 * （Origin: null）、别的本地端口上的页面，全部进不来。
 */
function writeOriginAllowed(req: http.IncomingMessage): boolean {
  const origin = String(req.headers.origin ?? "");
  if (!origin) return true;
  return isSelfOrigin(origin);
}

/*
 * 写操作只接受这两种 Content-Type。
 *
 * 这是 CSRF 的实际闸门，配合下面的 OPTIONS 白名单生效：
 *   1) application/json / octet-stream 都不属于 CORS「简单请求」，
 *      浏览器必须先发 preflight，而 preflight 会被 Origin 白名单拦掉；
 *   2) 攻击者想退回简单请求只能用 text/plain、form-urlencoded、
 *      multipart/form-data，这里直接 415 拒绝。
 * 早先只校验 Host —— 那是无效的：跨域请求的 Host 是「目标地址」，
 * 恒等于 127.0.0.1，跟来源无关，等于任意网页都能调 /api/install-raw。
 */
const ALLOWED_POST_TYPES = ["application/json", "application/octet-stream"];

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  lastActivity = Date.now();
  const url = new URL(req.url ?? "/", `http://${HOST}:${PREFERRED_PORT}`);
  logApi(req, res, url);

  if (req.method === "OPTIONS") {
    if (!originAllowed(String(req.headers.origin ?? ""))) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("forbidden origin");
      return;
    }
    res.writeHead(204, {
      "Access-Control-Allow-Origin": String(req.headers.origin ?? "*"),
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    res.end();
    return;
  }

  if (req.method === "POST") {
    const host = (req.headers.host ?? "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") {
      json(res, { error: "forbidden host" }, 403);
      return;
    }
    if (!writeOriginAllowed(req)) {
      /* 不改状态就返回，别让请求体白读 */
      json(res, { ok: false, error: "forbidden origin" }, 403);
      return;
    }
    const ctype = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_POST_TYPES.includes(ctype)) {
      json(res, { ok: false, error: "unsupported content-type" }, 415);
      return;
    }
    /*
     * handlePost 内部虽然整体包了 try/catch，但 res 已被对端销毁时
     * json() 自己会抛，所以这里再兜一层，进程不能因为一个请求死掉。
     */
    void handlePost(req, res, url).catch((e: any) => {
      if (!res.headersSent) {
        json(res, { ok: false, error: e?.message ?? "internal error" }, 500);
      }
    });
    return;
  }

  const idx = loadIndex();

  /* 健康检查 */
  if (url.pathname === "/api/health") {
    json(res, {
      ok: true,
      faces: idx.stats.parsedFaces,
      generatedAt: idx.generatedAt,
      version: idx.version,
    });
    return;
  }

  /*
   * 版本与更新源。
   *
   * 只回本地信息，**不代客户端去请求 GitHub** —— 原因很实际：
   * CEP 面板跑在 Chromium 里，走系统代理；而这里的 Node 进程默认不走
   * 系统代理（Node 不读注册表里的 proxy 设置）。国内机器上「浏览器能开
   * GitHub、Node 超时」是常态，所以探测这一步交给前端做，服务端只提供
   * 版本号和仓库地址。
   *
   * `data/update.json` 是可选的运维配置，不放进代码里：
   *   { "repo": "owner/fontdeck", "api": "", "check": true }
   * api 留空就走 GitHub 官方；填了就用同结构的自建/镜像地址。
   */
  if (url.pathname === "/api/update/info") {
    const pkg = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"));
      } catch {
        return {} as any;
      }
    })();
    let cfg: any = {};
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "update.json"), "utf-8"));
    } catch {
      /* 没配就是没配，不是错误 */
    }
    json(res, {
      ok: true,
      current: String(pkg.version || "0.0.0"),
      repo: String(cfg.repo || ""),
      api: String(cfg.api || ""),
      check: cfg.check !== false,
      /* 面板壳的版本：壳不跟着服务端更新，单独报出来便于排查「更新了但界面没变」 */
      panelVersion: String(cfg.panelVersion || ""),
      /*
       * 从源码目录跑的时候不能自动更新（会覆盖开发目录），
       * 前端据此决定按钮是「立即更新」还是「手动下载」。
       */
      autoUpdate: isInstalledCopy(),
    });
    return;
  }

  /* 更新任务进度：前端轮询这个 */
  if (url.pathname === "/api/update/status") {
    json(res, { ok: true, state: getUpdateState() });
    return;
  }

  /* 统计 */
  if (url.pathname === "/api/stats") {
    const nb = loadNeighbors();
    json(res, {
      ...idx.stats,
      familyCount: families.length,
      similarCount: nb?.stats.similar ?? 0,
      fileDupGroups: nb?.stats.dupGroups ?? 0,
      fileDupFaces: dupByHash.size,
    });
    return;
  }

  /* 匿名使用统计：首页两个数字（已装设备数 / 使用次数） */
  if (url.pathname === "/api/stats/summary") {
    void statsSummary()
      .then((s) => json(res, { ok: true, ...s }))
      .catch((e: any) => json(res, { ok: false, error: e?.message ?? "统计获取失败" }, 500));
    return;
  }

  /* 匿名使用统计：读开关（写走 POST /api/stats/settings） */
  if (url.pathname === "/api/stats/settings") {
    json(res, { ok: true, ...getStatsSettings() });
    return;
  }

  /* 安装台账 */
  if (url.pathname === "/api/installed") {
    const ledger = readLedger();
    json(res, {
      installed: ledger.records.filter((r) => r.status === "installed"),
      uninstalled: ledger.records.filter((r) => r.status === "uninstalled").slice(-30),
    });
    return;
  }

  /*
   * 常用字体（按使用次数）。返回的是**家族卡片**，不是 face：
   * 用户心智里「我在用 HarmonyOS Sans」，不是「我在用某个字重」。
   * 同一个家族的不同字重只占一张卡，取该家族里用得最多的那份计数。
   */
  if (url.pathname === "/api/usage/top") {
    const limit = Math.max(
      1,
      Math.min(40, Number(url.searchParams.get("limit") ?? 12) || 12)
    );
    const u = loadUsage();
    const entries = Object.keys(u)
      .map((k) => ({
        k,
        n: Number(u[k]?.n) || 0,
        t: Number(u[k]?.t) || 0,
        a: Number(u[k]?.a) || 0,
      }))
      /* 只收录「真的应用过」的：光打开详情看过的不进常用榜 */
      .filter((e) => e.a > 0)
      .sort((a, b) => b.a - a.a || b.t - a.t);

    const seen = new Set<string>();
    const items: any[] = [];
    for (const e of entries) {
      const g = familyOfPostScript(e.k);
      if (!g || seen.has(g.key)) continue;
      seen.add(g.key);
      /*
       * 带上该家族全部 face 的 ps 名：删除「常用」时必须整族一起删，
       * 只删用得最多的那一个，同族别的字重还留着计数，卡片会立刻再冒出来。
       */
      items.push({
        ...slimFamily(g),
        used: e.a,
        lastUsed: e.t,
        psList: g.faces
          .map((f) => (f.postScriptName || "").toLowerCase())
          .filter(Boolean),
      });
      if (items.length >= limit) break;
    }
    json(res, { ok: true, total: seen.size, items });
    return;
  }

  /* 家族列表（前端主用） */
  if (url.pathname === "/api/families") {
    const q = parseQuery(url);
    const hits = families.filter((g) => matchesFamily(g, q));
    hits.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
    const page = hits.slice(q.offset, q.offset + q.limit);
    json(res, {
      total: hits.length,
      offset: q.offset,
      limit: q.limit,
      faceTotal: idx.stats.parsedFaces,
      items: page.map(slimFamily),
    });
    return;
  }

  /* face 列表（保留，用于调试和按 face 查） */
  if (url.pathname === "/api/fonts") {
    const q = parseQuery(url);
    const hits = idx.faces.filter((f) => matches(f, q));
    hits.sort((a, b) => {
      const an = (a.familyZh || a.family).toLowerCase();
      const bn = (b.familyZh || b.family).toLowerCase();
      return an.localeCompare(bn, "zh-Hans-CN") || a.weightClass - b.weightClass;
    });
    const page = hits.slice(q.offset, q.offset + q.limit);
    json(res, {
      total: hits.length,
      offset: q.offset,
      limit: q.limit,
      items: page.map(slim),
    });
    return;
  }

  /* 单个 face 详情：同家族字重 + 相似字体 + 内容重复 */
  const detail = url.pathname.match(/^\/api\/fonts\/([0-9a-f]{12})$/);
  if (detail) {
    const f = faceById.get(detail[1]);
    if (!f) return json(res, { error: "not found" }, 404);

    const familyKey = familyKeyOf(f.family, f.postScriptName);
    const group = families.find((g) => g.key === familyKey);

    /* 是否由本工具安装：比对台账里的文件路径 */
    const record = readLedger().records.find(
      (r) => r.status === "installed" && r.filePath.toLowerCase() === f.filePath.toLowerCase()
    );

    /* 文件内容完全相同的其它 face */
    const partners = (dupPartnerOf.get(f.id) ?? [])
      .map((id) => faceById.get(id))
      .filter((x): x is FontFace => !!x);

    /*
     * 同一个文件里还装着哪些字重。
     *
     * 字体文件是物理单位：.ttc / .otc 一个文件里能塞十几个 face
     * （这台机器上 h-avenir-2.ttc 装了 12 个）。卸这个文件 = 这一组全没，
     * 但界面上用户点的只是「Bold」那一个，不说清楚就是坑。
     */
    const fileFaces = (index?.faces ?? [])
      .filter((x) => x.filePath.toLowerCase() === f.filePath.toLowerCase())
      .map((x) => ({
        id: x.id,
        subfamily: x.subfamily || x.postScriptName,
        isSelf: x.id === f.id,
      }));

    return json(res, {
      ...f,
      familyKey,
      installedRecordId: record ? record.id : null,
      siblings: group ? group.faces.map((x) => slimSibling(x, group)) : [slim(f)],
      similar: similarFor(f, 6),
      fileDupes: partners.map(slimWithPath),
      fileFaces,
      fileFaceCount: fileFaces.length,
    });
  }

  /* SVG 预览 */
  const preview = url.pathname.match(/^\/api\/fonts\/([0-9a-f]{12})\/preview\.svg$/);
  if (preview) {
    const f = idx.faces.find((x) => x.id === preview[1]);
    if (!f) return json(res, { error: "not found" }, 404);

    const text = (url.searchParams.get("text") ?? "").slice(0, 40);
    const size = Math.min(
      200,
      Math.max(8, Number(url.searchParams.get("size") ?? 32) || 32)
    );
    const maxWidth = Math.min(2000, Math.max(100, Number(url.searchParams.get("w") ?? 620) || 620));

    const svg = renderCached(f.filePath, f.collectionIndex, {
      text: text || undefined,
      fontSize: size,
      padding: 0,
      color: url.searchParams.get("color") ?? "#16161a",
      maxWidth,
    });

    if (!svg) {
      // 返回 404 而不是一张"预览不可用"的图：
      // 前端 img 的 onerror 才能触发，从而换成 HTML 文字兜底（尤其字体名那一行）
      res.writeHead(404, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end("preview unavailable");
      return;
    }

    res.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=3600",
    });
    res.end(svg);
    return;
  }

  /* ------------------------------------------------------------------ */
  /* 缺失字体自动补齐：字客网搜索 / 扫码登录 / 下载                        */
  /* ------------------------------------------------------------------ */

  if (url.pathname === "/api/fontke/search") {
    const q = String(url.searchParams.get("q") ?? "").trim();
    if (!q) return json(res, { ok: false, error: "缺少 q 参数" }, 400);
    void (async () => {
      /* 一个缺失字体名拆多个候选检索词，结果合并去重后再挑 best */
      const variants = searchVariants(q);
      const all: FontkeHit[] = [];
      const seenIds = new Set<string>();
      for (const v of variants) {
        try {
          const hits = await searchFonts(v);
          for (const h of hits) {
            if (!seenIds.has(h.id)) {
              seenIds.add(h.id);
              all.push(h);
            }
          }
        } catch {
          /* 某个变体被反爬/无结果，不影响其它变体 */
        }
      }
      json(res, { ok: true, query: q, count: all.length, items: all, best: bestHit(q, all) });
    })().catch((e: any) => {
      json(res, { ok: false, error: e?.message ?? "搜索失败" }, 502);
    });
    return;
  }

  /* 缺失字体补齐进度：面板在下载/解压/安装期间轮询这个 */
  if (url.pathname === "/api/fontke/progress") {
    const jobId = String(url.searchParams.get("id") ?? "").trim();
    const job = fixJobs.get(jobId);
    if (!job) {
      json(res, { ok: false, error: "任务不存在或已过期" }, 404);
      return;
    }
    json(res, { ok: true, job });
    return;
  }

  if (url.pathname === "/api/fontke/login/qr") {
    void getLoginQr()
      .then((png) => {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
        res.end(png);
      })
      .catch((e: any) => {
        json(res, { ok: false, error: e?.message ?? "取二维码失败" }, 502);
      });
    return;
  }

  if (url.pathname === "/api/fontke/login/status") {
    void checkLoginStatus()
      .then((s) => {
        json(res, { ok: true, ...s });
      })
      .catch((e: any) => {
        json(res, { ok: false, error: e?.message ?? "查询登录状态失败" }, 502);
      });
    return;
  }

  if (url.pathname === "/api/fontke/login/check") {
    void isLoggedIn()
      .then((loggedIn) => {
        json(res, { ok: true, loggedIn });
      })
      .catch((e: any) => {
        json(res, { ok: false, error: e?.message ?? "查询登录状态失败" }, 502);
      });
    return;
  }

  /* 其余走静态资源 */
  serveStatic(res, url.pathname);
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

/*
 * 最后一道防线。
 *
 * 服务是常驻进程、面板依赖它，任何漏网的异步异常都不该让进程直接消失
 * —— 退出后虽然 CEP 会重新拉起，但要重扫 781 个 face。
 * 这里只记录不退出：本地单用户工具，可用性优先；日志里能拿到完整堆栈。
 */
process.on("unhandledRejection", (e: any) => {
  console.error("[unhandledRejection]", e?.stack ?? e?.message ?? e);
});
process.on("uncaughtException", (e: any) => {
  console.error("[uncaughtException]", e?.stack ?? e?.message ?? e);
});

function listen(port: number, attempt = 0): void {
  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e: any) {
      if (!res.headersSent) json(res, { error: e.message }, 500);
    }
  });

  server.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      // 不用 port+1 漂移：CEP 面板写死了 47615，端口变了就连不上。
      // 端口被占 = 已经有一个实例在跑，直接安静退出。
      console.log(`端口 ${port} 已被占用，FontDeck 服务可能已在运行。本次启动退出。`);
      process.exit(0);
    }
    console.error("服务启动失败:", err.message);
    process.exit(1);
  });

  server.listen(port, HOST, () => {
    /* Origin 校验要跟实际端口对齐（测试时会用别的端口起实例） */
    activePort = port;
    const idx = loadIndex();

    /* 后台预热本机字体的 ASCII 字形图集（恢复转曲字体比对加速）。
     * 不写死任何路径/字体：按本机扫描到的 face 列表增量构建，换设备后
     * 第一次启动在后台生成该设备自己的缓存；已装字体不变时二次启动全部跳过。
     */
    try {
      getOcrEngine().warmGlyphAtlas(
        idx.faces
          .filter((f: any) => f && f.postScriptName && f.filePath && f.health !== "missing-file")
          .map((f: any) => ({ path: f.filePath, index: Number(f.collectionIndex ?? 0) || 0 }))
      );
    } catch {}

    /* 匿名使用统计：设备标识 + 本地队列只在 data/ 下，启动后后台定时上报 */
    let appVersion = "";
    try {
      appVersion = String(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8")).version || "");
    } catch {
      /* 读不到版本号不影响其它功能 */
    }
    initStats(ROOT, { version: appVersion });
    statsStart();

    /* 空闲检查：没人用就自己退，面板下次打开会自动拉起 */
    const idleTimer = setInterval(() => {
      const idle = Date.now() - lastActivity;
      if (idle > IDLE_TIMEOUT_MS) {
        console.log(`空闲 ${Math.round(idle / 60000)} 分钟，服务退出。下次打开面板会自动重启。`);
        process.exit(0);
      }
    }, 60_000);
    idleTimer.unref();
    console.log("");
    console.log(`FontDeck 服务已启动`);
    console.log(`  地址   http://${HOST}:${port}`);
    console.log(`  字体   ${idx.stats.parsedFaces} 个 face / ${families.length} 个家族`);
    console.log(`  用户级 ${idx.stats.byScope.user} / 系统级 ${idx.stats.byScope.system}`);
    console.log(`  UI     http://${HOST}:${port}/`);
    console.log("");

    // 端口文件供 Electron / CEP 发现服务
    try {
      const dir = path.join(process.env.LOCALAPPDATA ?? ROOT, "FontDeck");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "port.json"),
        JSON.stringify({ port, host: HOST, pid: process.pid, at: new Date().toISOString() }, null, 1)
      );
    } catch {
      /* 端口文件写不了不影响服务 */
    }
  });
}

listen(PREFERRED_PORT);
