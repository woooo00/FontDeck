/**
 * 全量/增量扫描：目录 + 注册表 → 字体索引
 *
 * 传了 cache 就是增量模式：没变过的字体文件直接复用上次的解析结果，
 * 只解析新增和改动过的（判据是「大小 + 修改时间」）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildRegistryLookup,
  findRegistration,
  normalizePath,
  readFontRegistry,
  type RegistryLookup,
} from "./registry.js";
import {
  isIgnoredFile,
  isSupportedFontFile,
  makeFaceId,
  parseFontFile,
} from "./parse.js";
import type { ScanCache } from "./scanCache.js";
import type { FontFace, FontHealth, FontIndex, ScanStats } from "./types.js";

export interface ScanOptions {
  userFontDir?: string;
  systemFontDir?: string;
  /** 小于该字节数且已注册的字体标记为可疑（残片/子集） */
  suspiciousSize?: number;
  onProgress?: (done: number, total: number, current: string) => void;
  /** 解析缓存：命中就跳过解析（见 scanCache.ts） */
  cache?: ScanCache;
}

const DEFAULT_SUSPICIOUS = 20 * 1024;

export function defaultFontDirs() {
  const localAppData =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return {
    userFontDir: path.join(localAppData, "Microsoft", "Windows", "Fonts"),
    systemFontDir: path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts"),
  };
}

function listFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

function applyRegistration(
  face: FontFace,
  lookup: RegistryLookup,
  suspiciousSize: number
): void {
  const reg = findRegistration(lookup, face.filePath);
  face.registered = !!reg;
  if (reg) face.regName = reg.regName;

  if (!reg) {
    face.health = "unregistered";
    return;
  }
  if (face.fileSize < suspiciousSize && !face.format.startsWith("woff")) {
    face.health = "suspicious";
    return;
  }
  face.health = "ok";
}

/** 生成"注册表有登记但文件不存在"的僵尸 face */
function collectMissingFiles(
  lookup: RegistryLookup,
  knownPaths: Set<string>
): FontFace[] {
  const out: FontFace[] = [];
  for (const entry of lookup.all) {
    if (!/[\\/]/.test(entry.rawValue)) continue; // 纯文件名无法判断存在性
    const norm = normalizePath(entry.rawValue);
    if (knownPaths.has(norm)) continue;
    if (fs.existsSync(entry.rawValue)) continue;

    out.push({
      id: makeFaceId(entry.rawValue, 0),
      postScriptName: "",
      family: entry.regName.replace(/\s*\((TrueType|OpenType)\)\s*$/i, ""),
      subfamily: "",
      fullName: "",
      filePath: entry.rawValue,
      fileName: path.basename(entry.rawValue),
      collectionIndex: 0,
      format: path.extname(entry.rawValue).replace(".", "") || "unknown",
      fileSize: 0,
      mtimeMs: 0,
      weightClass: 400,
      isItalic: false,
      isFixedPitch: false,
      hasCJK: false,
      hasLatin: false,
      glyphCount: 0,
      isVariable: false,
      variationAxes: [],
      scope: entry.hive === "HKCU" ? "user" : "system",
      registered: true,
      regName: entry.regName,
      health: "missing-file",
      category: "unknown",
      fingerprint: "",
    });
  }
  return out;
}

function dedupe(faces: FontFace[]): number {
  const groups = new Map<string, FontFace[]>();
  for (const f of faces) {
    if (!f.postScriptName) continue;
    const key = f.postScriptName.trim().toLowerCase();
    const arr = groups.get(key);
    if (arr) arr.push(f);
    else groups.set(key, [f]);
  }

  let dupCount = 0;
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    // 保留优先级：已注册 > 系统目录 > 文件更大
    const sorted = [...arr].sort((a, b) => {
      if (a.registered !== b.registered) return a.registered ? -1 : 1;
      if (a.scope !== b.scope) return a.scope === "system" ? -1 : 1;
      return b.fileSize - a.fileSize;
    });
    const keep = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      sorted[i].duplicateOf = keep.id;
      dupCount++;
    }
  }
  return dupCount;
}

export function scanFonts(options: ScanOptions = {}): FontIndex {
  const started = Date.now();
  const dirs = { ...defaultFontDirs(), ...options };
  const userFontDir = options.userFontDir ?? dirs.userFontDir;
  const systemFontDir = options.systemFontDir ?? dirs.systemFontDir;
  const suspiciousSize = options.suspiciousSize ?? DEFAULT_SUSPICIOUS;

  const stats: ScanStats = {
    scannedFiles: 0,
    parsedFaces: 0,
    skipped: [],
    errors: [],
    byScope: { user: 0, system: 0, extra: 0 },
    byHealth: { ok: 0, unregistered: 0, "missing-file": 0, suspicious: 0 },
    duplicates: 0,
    durationMs: 0,
  };

  const registryEntries = readFontRegistry();
  const lookup = buildRegistryLookup(registryEntries);

  const targets: { dir: string; scope: "user" | "system" }[] = [
    { dir: userFontDir, scope: "user" },
    { dir: systemFontDir, scope: "system" },
  ];

  const faces: FontFace[] = [];
  const knownPaths = new Set<string>();
  const cache = options.cache;
  // 计数按「这一次扫描」算：装完字体要重扫一遍，日志里应该是这一轮的命中数
  if (cache) {
    cache.hits = 0;
    cache.misses = 0;
    cache.reusedFaces = 0;
    cache.dirty = false;
  }
  let done = 0;
  let total = 0;
  for (const t of targets) total += listFiles(t.dir).length;

  for (const { dir, scope } of targets) {
    for (const file of listFiles(dir)) {
      done++;
      const base = path.basename(file);
      knownPaths.add(normalizePath(file));

      if (isIgnoredFile(base)) {
        stats.skipped.push({ file, reason: `ignored ext ${path.extname(base)}` });
        options.onProgress?.(done, total, base);
        continue;
      }
      if (!isSupportedFontFile(base)) {
        stats.skipped.push({ file, reason: "unsupported ext" });
        options.onProgress?.(done, total, base);
        continue;
      }

      stats.scannedFiles++;

      /*
       * 缓存命中判据：路径（已规范化）+ 大小 + 修改时间。
       * 时间留 1ms 容差，避免文件系统时间戳精度（FAT 2s、网络盘 1s）
       * 让每次启动都判成「改过」。
       */
      const key = normalizePath(file);
      let parsed: FontFace[] | null = null;
      const cached = cache?.entries.get(key);
      if (cached) {
        try {
          const st = fs.statSync(file);
          if (st.size === cached.size && Math.abs(st.mtimeMs - cached.mtimeMs) < 1) {
            parsed = cached.faces;
            cache!.hits++;
            cache!.reusedFaces += parsed.length;
          }
        } catch {
          /* stat 失败就当没命中，下面走解析并报错 */
        }
      }

      if (!parsed) {
        const result = parseFontFile(file, scope);
        if (result.error) {
          stats.errors.push({ file, error: result.error });
        }
        parsed = result.faces;
        if (cache) {
          cache.misses++;
          // 解析失败的（faces 为空）不进缓存，下次启动再试一遍
          try {
            const st = fs.statSync(file);
            cache.entries.set(key, { size: st.size, mtimeMs: st.mtimeMs, faces: result.faces });
            cache.dirty = true;
          } catch {
            /* ignore */
          }
        }
      }

      for (const face of parsed) {
        // 必须拷贝：缓存里那份要保持「未套注册状态」的原样，
        // 否则下次命中时会把上一轮的 registered / health 带进来
        const copy = { ...face };
        applyRegistration(copy, lookup, suspiciousSize);
        faces.push(copy);
      }
      options.onProgress?.(done, total, base);
    }
  }

  // 文件被删了/改名了，缓存条目也要跟着清掉，否则缓存文件只涨不消
  if (cache) {
    for (const key of [...cache.entries.keys()]) {
      if (!knownPaths.has(key)) {
        cache.entries.delete(key);
        cache.dirty = true;
      }
    }
  }

  // 僵尸项
  const missing = collectMissingFiles(lookup, knownPaths);
  faces.push(...missing);

  stats.duplicates = dedupe(faces);

  for (const f of faces) {
    stats.byScope[f.scope]++;
    stats.byHealth[f.health]++;
  }
  stats.parsedFaces = faces.length;
  stats.durationMs = Date.now() - started;

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    machine: { userFontDir, systemFontDir },
    faces,
    stats,
  };
}
