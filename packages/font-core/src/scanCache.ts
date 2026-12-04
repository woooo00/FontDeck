/**
 * 字体索引缓存
 *
 * 每次启动全量解析 783 个 face 要 1.5s（字体文件头 + 名称表 + OS/2 + 字形探测），
 * 但绝大多数字体文件一年都不会变。所以把「文件 → 解析结果」按
 * 「路径 + 大小 + 修改时间」做键缓存到 data/font-cache.json，
 * 启动时只对新增/变更的文件真正解析，其余直接复用。
 *
 * 缓存只存解析产物，注册状态（registered / health / regName）不进缓存 ——
 * 那是注册表的实时状态，每次都要按当前注册表重算。
 */
import fs from "node:fs";
import path from "node:path";

import type { FontFace } from "./types.js";

/**
 * 缓存结构版本。
 * 改了 parse.ts 的输出字段、分类规则、指纹算法之后必须 +1，
 * 否则老缓存会把旧结果一直喂给新代码（改完分类却看不到变化）。
 */
export const CACHE_VERSION = 2;

export interface ScanCacheEntry {
  /** 文件大小，用于判断文件是否变过 */
  size: number;
  /** 文件修改时间（ms） */
  mtimeMs: number;
  /** 该文件解析出的所有 face（.ttc 会多于一个） */
  faces: FontFace[];
}

export interface ScanCache {
  entries: Map<string, ScanCacheEntry>;
  /** 本次命中数（复用了几个文件的解析结果） */
  hits: number;
  /** 本次重新解析的文件数 */
  misses: number;
  /** 命中缓存复用的 face 数 */
  reusedFaces: number;
  /**
   * 本次扫描有没有改动缓存内容（新解析 / 条目被剪枝）。
   * 没有改动就不用把 520KB 的缓存文件整份重写一遍 —— 绝大多数启动都是这种。
   */
  dirty: boolean;
}

export interface ScanCacheFile {
  version: number;
  generatedAt: string;
  dirs: { user: string; system: string };
  entries: Record<string, ScanCacheEntry>;
}

export function createScanCache(): ScanCache {
  return { entries: new Map(), hits: 0, misses: 0, reusedFaces: 0, dirty: false };
}

/**
 * 读缓存。任何异常都当作「没有缓存」处理：
 * 缓存坏了只该让第一次启动慢一点，不能影响服务起来。
 */
export function loadScanCacheFile(
  file: string,
  dirs: { userFontDir: string; systemFontDir: string }
): ScanCache | null {
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const parsed = JSON.parse(raw) as ScanCacheFile;
    if (!parsed || parsed.version !== CACHE_VERSION) return null;
    if (!parsed.entries || typeof parsed.entries !== "object") return null;

    // 字体目录换了（换机器 / 改环境变量），缓存的路径全对不上，直接作废
    if (
      parsed.dirs?.user?.toLowerCase() !== dirs.userFontDir.toLowerCase() ||
      parsed.dirs?.system?.toLowerCase() !== dirs.systemFontDir.toLowerCase()
    ) {
      return null;
    }

    const cache = createScanCache();
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!entry || !Array.isArray(entry.faces)) continue;
      cache.entries.set(key, entry);
    }
    return cache;
  } catch {
    return null;
  }
}

export function saveScanCacheFile(
  file: string,
  dirs: { userFontDir: string; systemFontDir: string },
  cache: ScanCache
): void {
  try {
    const payload: ScanCacheFile = {
      version: CACHE_VERSION,
      generatedAt: new Date().toISOString(),
      dirs: { user: dirs.userFontDir, system: dirs.systemFontDir },
      entries: Object.fromEntries(cache.entries),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 先写临时文件再改名：中途被打断不会留下半截 JSON，
    // 否则下次启动读到坏文件只能全量重扫
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    /* 缓存写不了不影响功能，下次全量扫就是了 */
  }
}
