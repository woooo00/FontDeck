/**
 * 字体解析：fontkit 封装
 *
 * 三个已实测的坑：
 * 1. fontkit 的 familyName 带字重后缀（"Alibaba PuHuiTi R"），必须用 preferredFamily 才是真家族名
 * 2. .ttc 是字体集合，一个文件多个 face，要逐个展开
 * 3. .fon 是 16 位 NE 可执行文件里的位图字体，fontkit 读不了，扫描阶段直接排除
 */
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  FontCategory,
  FontFace,
  FontScope,
  VariationAxis,
} from "./types.js";

const require = createRequire(import.meta.url);
// fontkit 是 CJS，用 require 拿更稳
const fontkit = require("fontkit") as any;

const CJK_PROBE = 0x4e2d; // 中
const LATIN_PROBE = 0x41; // A

const SUPPORTED_EXT = new Set([".ttf", ".otf", ".ttc", ".otc", ".woff", ".woff2"]);
const IGNORED_EXT = new Set([
  ".fon", // 位图字体（NE 可执行文件），不可解析
  ".compositefont", // 实为 WPF 回退配置 XAML，根本不是字体
  ".dat", // DirectWrite 缓存
  ".rar",
  ".zip",
  ".ini",
  ".txt",
  ".xml",
  ".exe",
  ".db",
]);

export function isSupportedFontFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return SUPPORTED_EXT.has(ext);
}

export function isIgnoredFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return IGNORED_EXT.has(ext);
}

/* ------------------------------------------------------------------ */
/* 分类                                                                */
/* ------------------------------------------------------------------ */

function pickLang(
  records: Record<string, string> | undefined,
  lang: string
): string | undefined {
  if (!records) return undefined;
  const v = records[lang];
  return v && v.trim() ? v.trim() : undefined;
}

/**
 * 名称关键词表，顺序即优先级。
 *
 * 衬线排在书写体前面是有意的：「书宋」「报宋」这种名字同时命中「书」和「宋」，
 * 先判书法就错了。真正的书法体（楷/隶/行/草）名字里不含宋/明，不受影响。
 *
 * 只收「名字里就有答案」的。像 Playfair Display 这种把 Display 当款式词的，
 * 不能因为出现 display 就归到展示体，所以英文的 display/decor 一律不进词表，
 * 交给几何判据。
 */
const NAME_RULES: { re: RegExp; cat: FontCategory }[] = [
  { re: /mono|code|consol|等宽|固定|monospace/, cat: "monospace" },
  {
    // 西文 serif/times/…；中文 宋/明/仿宋；日文 明朝/ミンゴ；韩文 명조/바탕
    // 拼音名（SimSun / FangSong / KozMin）也一并认：中文系统字体的英文名比中文名还稳定
    re: /serif|mincho|明朝|ミンゴ|宋|明體|明体|times|georgia|garamond|palatino|bodoni|didot|baskerville|caslon|명조|바탕|simsun|fangsong|songti|kozmin/,
    cat: "serif",
  },
  {
    // 西文 sans/gothic/helvetica；中文 黑/圆/等线/雅黑/苹方；日文 ゴシック；韩文 고딕
    re: /sans|gothic|ゴシック|黑|哥特|雅黑|等线|圆体|幼圆|고딕|helvetica|arial|苹方|pingfang|普惠|方圆|冬青|兰亭|simhei|heiti|kaku/,
    cat: "sans-serif",
  },
  {
    // 书写/书法体
    re: /script|handwrit|brush|callig|kai|楷|隶|隸|魏|篆|行书|行楷|草|手写|碑|舒体|书体|瑶|笔|simkai|kaiti/,
    cat: "script",
  },
  {
    // 展示/装饰体：只收名字里明确的装饰词
    re: /ornament|blackletter|fraktur|stencil|彩云|琥珀|少女|卡通|综艺|装饰|海报|标题字/,
    cat: "display",
  },
  { re: /symbol|dingbat|wingding|webding|emoji|符号/, cat: "symbol" },
];

/* ---------------- 字形几何：衬线判据 ---------------- */

type Point = [number, number];

/** 把字形轮廓采样成点集（直线段 8 等分，贝塞尔 8 段）。只用来量宽度，不求精确。 */
function sampleGlyphPoints(glyph: any): Point[] {
  const pts: Point[] = [];
  const cmds = glyph?.path?.commands ?? [];
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const push = (x: number, y: number) => pts.push([x, y]);

  for (const c of cmds) {
    const a = c.args ?? [];
    if (c.command === "moveTo") {
      cx = a[0];
      cy = a[1];
      sx = cx;
      sy = cy;
      push(cx, cy);
    } else if (c.command === "lineTo") {
      const nx = a[0];
      const ny = a[1];
      // 直线段也要采样：只留端点的话，矩形笔画在中段一个点都没有，
      // 下面按高度分带量宽度会得到 NaN（无衬线 I 就是四点的矩形）。
      for (let i = 1; i <= 8; i++) push(cx + ((nx - cx) * i) / 8, cy + ((ny - cy) * i) / 8);
      cx = nx;
      cy = ny;
    } else if (c.command === "quadraticCurveTo") {
      const [x1, y1, x2, y2] = a;
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        const u = 1 - t;
        push(u * u * cx + 2 * u * t * x1 + t * t * x2, u * u * cy + 2 * u * t * y1 + t * t * y2);
      }
      cx = x2;
      cy = y2;
    } else if (c.command === "bezierCurveTo") {
      const [x1, y1, x2, y2, x3, y3] = a;
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        const u = 1 - t;
        push(
          u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
          u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
        );
      }
      cx = x3;
      cy = y3;
    } else if (c.command === "closePath") {
      // 闭合的那条边本身也要采样：无衬线的 I 是个四点矩形，
      // 右边那条竖线就是 closePath 画出来的，漏掉它中段一个点都没有。
      for (let i = 1; i <= 8; i++) push(cx + ((sx - cx) * i) / 8, cy + ((sy - cy) * i) / 8);
      cx = sx;
      cy = sy;
    }
  }
  return pts;
}

/**
 * 衬线判据：大写 I 的「上端墨迹宽 / 中段墨迹宽」。
 *
 * 无衬线 I 是一根等宽的竖条，两段宽度相同，比值 ≈ 1.00；
 * 衬线 I 上下有横衬，顶端明显比中段宽，实测本机字体 p10 ≈ 1.8、p50 ≈ 2.4。
 * 比字体名和 panose 都靠得住：本机 65 个未分类家族里，panose 的
 * bFamilyType 有一半是 0（未指定），sFamilyClass 全是 0。
 *
 * 返回 null 表示这个字体的 I 不可信（没有该字形、太小、或装饰得离谱），
 * 宁可留未分类也不猜。
 */
function serifnessRatio(font: any): number | null {
  try {
    const upm: number = font.unitsPerEm || 1000;
    const cp = 0x49; // I
    if (typeof font.hasGlyphForCodePoint === "function" && !font.hasGlyphForCodePoint(cp)) {
      return null;
    }
    const pts = sampleGlyphPoints(font.glyphForCodePoint(cp));
    if (pts.length < 16) return null;

    let yMin = Infinity;
    let yMax = -Infinity;
    for (const [, y] of pts) {
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
    const h = yMax - yMin;
    // 大写高度不足 0.4em，说明这个 I 被画成了装饰块，量出来的宽度没有意义
    if (h < 0.4 * upm) return null;

    const widthBetween = (lo: number, hi: number) => {
      let mn = Infinity;
      let mx = -Infinity;
      for (const [x, y] of pts) {
        const t = (y - yMin) / h;
        if (t >= lo && t <= hi) {
          if (x < mn) mn = x;
          if (x > mx) mx = x;
        }
      }
      return mx - mn;
    };

    const mid = widthBetween(0.45, 0.55);
    // 极细字重（Thin / ExtraLight）的竖笔只有 0.01~0.02em 宽，门槛放到 0.01em，
    // 否则 Montserrat Thin、Poppins Thin 这类永远判不出来。
    if (!(mid > 0.01 * upm)) return null;
    return widthBetween(0.93, 1) / mid;
  } catch {
    return null;
  }
}

function classifyByName(names: string): FontCategory | null {
  for (const rule of NAME_RULES) {
    if (rule.re.test(names)) return rule.cat;
  }
  return null;
}

function classifyCategory(font: any): FontCategory {
  // 顺序很重要：字体名关键词优先。
  // sFamilyClass 很多字体乱填或为 0（Malgun Gothic 就被填成了 script），
  // 名称命中的可信度反而更高。日文/韩文本地名也要一起看，否则 Kozuka、
  // Malgun 这类只带本地名的字体永远归不出来。
  const records = font.name?.records ?? {};
  const localNames = ["zh", "ja", "ko"]
    .flatMap((lang) => [
      pickLang(records.fontFamily, lang),
      pickLang(records.preferredFamily, lang),
    ])
    .filter(Boolean)
    .join(" ");

  const names = [
    font.postscriptName,
    font.familyName,
    font.fullName,
    font.name?.records?.fontFamily?.en,
    font.name?.records?.preferredFamily?.en,
    localNames,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const byName = classifyByName(names);
  if (byName) return byName;

  // 名称判不出来，再看 OS/2
  let familyClass = 0;
  try {
    const os2 = font["OS/2"];
    if (os2 && typeof os2.sFamilyClass === "number") {
      familyClass = (os2.sFamilyClass >> 8) & 0xff;
    }
  } catch {
    /* ignore */
  }

  if (familyClass >= 1 && familyClass <= 7) return "serif";
  if (familyClass === 8) return "sans-serif";
  if (familyClass === 9) return "display";
  if (familyClass === 10) return "script";
  if (familyClass === 12) return "symbol";

  // 再用 PANOSE
  try {
    const panose = font["OS/2"]?.panose;
    if (panose) {
      const bFamily = panose.bFamilyType ?? panose[0];
      const bSerif = panose.bSerifStyle ?? panose[1];
      if (bFamily === 2 && typeof bSerif === "number") {
        if (bSerif >= 2 && bSerif <= 10) return "serif";
        if (bSerif >= 11 && bSerif <= 13) return "sans-serif";
      }
      if (bFamily === 3) return "script";
      if (bFamily === 4) return "display";
      if (bFamily === 5) return "symbol";
    }
  } catch {
    /* ignore */
  }

  /*
   * 最后一招：量字形。前面全判不出来的，基本都是网页字体/免费字体
   * （Montserrat、Poppins、Gilroy 这一类），元数据整片留空。
   * 阈值取 1.3 / 1.7，中间那段（实测不足全部字体 1%）继续留未分类，
   * 不硬猜——设计师对「衬线/无衬线」标错比留空更敏感。
   */
  const ratio = serifnessRatio(font);
  if (ratio !== null) {
    if (ratio <= 1.3) return "sans-serif";
    if (ratio >= 1.7 && ratio <= 4.5) return "serif";
  }

  return "unknown";
}

function readVariationAxes(font: any): VariationAxis[] {
  try {
    const axes = font.variationAxes;
    if (!axes || typeof axes !== "object") return [];
    return Object.keys(axes).map((tag) => {
      const a = axes[tag];
      return {
        tag,
        name: a?.name ?? tag,
        min: a?.min ?? 0,
        default: a?.default ?? 0,
        max: a?.max ?? 0,
      };
    });
  } catch {
    return [];
  }
}

function faceFingerprint(filePath: string, collectionIndex: number, size: number, mtimeMs: number): string {
  // 用「路径 + 索引 + 大小 + 修改时间」做指纹，避免读全文件
  const h = createHash("sha1");
  h.update(`${filePath.toLowerCase()}|${collectionIndex}|${size}|${Math.floor(mtimeMs)}`);
  return h.digest("hex").slice(0, 16);
}

export function makeFaceId(filePath: string, collectionIndex: number): string {
  const h = createHash("sha1");
  h.update(`${filePath.toLowerCase()}|${collectionIndex}`);
  return h.digest("hex").slice(0, 12);
}

/* ------------------------------------------------------------------ */
/* 单个 face 解析                                                       */
/* ------------------------------------------------------------------ */

function buildFace(
  font: any,
  filePath: string,
  collectionIndex: number,
  stat: fs.Stats,
  scope: FontScope
): FontFace {
  const records = font.name?.records ?? {};

  const preferredFamily = records.preferredFamily as Record<string, string> | undefined;
  const plainFamily = records.fontFamily as Record<string, string> | undefined;
  const preferredSub = records.preferredSubfamily as Record<string, string> | undefined;
  const plainSub = records.fontSubfamily as Record<string, string> | undefined;

  // 关键：优先 preferredFamily，否则一个家族会被按字重拆成几十个
  const family =
    pickLang(preferredFamily, "en") ??
    pickLang(plainFamily, "en") ??
    font.familyName ??
    font.postscriptName ??
    "Unknown";

  // familyZh 实际是「本地语言名」：优先中文，其次日文、韩文。
  // 日文字体（Kozuka、Hiragino）没有中文名，但日文名对用户比英文名好认得多。
  const familyZh =
    pickLang(preferredFamily, "zh") ??
    pickLang(plainFamily, "zh") ??
    pickLang(preferredFamily, "ja") ??
    pickLang(plainFamily, "ja") ??
    pickLang(preferredFamily, "ko") ??
    pickLang(plainFamily, "ko");

  const subfamily =
    pickLang(preferredSub, "en") ?? pickLang(plainSub, "en") ?? font.subfamilyName ?? "Regular";
  const subfamilyZh =
    pickLang(preferredSub, "zh") ??
    pickLang(plainSub, "zh") ??
    pickLang(preferredSub, "ja") ??
    pickLang(plainSub, "ja");

  let weightClass = 400;
  try {
    const w = font["OS/2"]?.usWeightClass;
    if (typeof w === "number" && w >= 1 && w <= 1000) weightClass = w;
  } catch {
    /* ignore */
  }

  let isItalic = false;
  try {
    const fsSel = font["OS/2"]?.fsSelection;
    if (typeof fsSel === "number") isItalic = (fsSel & 0x01) !== 0;
    if (!isItalic) {
      const mac = font.head?.macStyle;
      if (typeof mac === "number") isItalic = (mac & 0x02) !== 0;
    }
  } catch {
    /* ignore */
  }

  let isFixedPitch = false;
  try {
    const v = font.post?.isFixedPitch;
    isFixedPitch = !!(v && v !== 0);
  } catch {
    /* ignore */
  }

  let hasCJK = false;
  let hasLatin = false;
  try {
    if (typeof font.hasGlyphForCodePoint === "function") {
      hasCJK = font.hasGlyphForCodePoint(CJK_PROBE);
      hasLatin = font.hasGlyphForCodePoint(LATIN_PROBE);
    }
  } catch {
    /* ignore */
  }

  let glyphCount = 0;
  try {
    glyphCount = font.numGlyphs ?? 0;
  } catch {
    /* ignore */
  }

  const isVariable = !!font.fvar;
  const ext = path.extname(filePath).toLowerCase();

  return {
    id: makeFaceId(filePath, collectionIndex),
    postScriptName: font.postscriptName ?? "",
    family,
    familyZh,
    subfamily,
    subfamilyZh,
    fullName: font.fullName ?? "",
    filePath,
    fileName: path.basename(filePath),
    collectionIndex,
    format: ext.replace(".", "") || "unknown",
    fileSize: stat.size,
    mtimeMs: stat.mtimeMs,
    weightClass,
    isItalic,
    isFixedPitch,
    hasCJK,
    hasLatin,
    glyphCount,
    isVariable,
    variationAxes: isVariable ? readVariationAxes(font) : [],
    scope,
    registered: false,
    health: "ok",
    category: classifyCategory(font),
    fingerprint: faceFingerprint(filePath, collectionIndex, stat.size, stat.mtimeMs),
  };
}

/* ------------------------------------------------------------------ */
/* 文件级解析                                                          */
/* ------------------------------------------------------------------ */

export interface ParseResult {
  faces: FontFace[];
  error?: string;
}

export function parseFontFile(filePath: string, scope: FontScope): ParseResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (e: any) {
    return { faces: [], error: `stat 失败: ${e.message}` };
  }

  let opened: any;
  try {
    opened = fontkit.openSync(filePath);
  } catch (e: any) {
    return { faces: [], error: `${e.constructor?.name ?? "Error"}: ${e.message}` };
  }

  const isCollection = Array.isArray(opened?.fonts);

  try {
    if (isCollection) {
      const faces: FontFace[] = [];
      for (let i = 0; i < opened.fonts.length; i++) {
        try {
          faces.push(buildFace(opened.fonts[i], filePath, i, stat, scope));
        } catch (e: any) {
          // 集合里某个 face 坏了，不影响其它
        }
      }
      return { faces };
    }
    return { faces: [buildFace(opened, filePath, 0, stat, scope)] };
  } finally {
    try {
      opened?.close?.();
    } catch {
      /* ignore */
    }
  }
}
