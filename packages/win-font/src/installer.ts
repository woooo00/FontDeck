/**
 * 字体安装 / 卸载
 *
 * 设计原则：宁可少做，不可做错。
 * - 只写用户级（HKCU + %LOCALAPPDATA%\Microsoft\Windows\Fonts），不碰系统目录
 * - 卸载只针对「我们自己装过的」（台账记录），系统字体一律只读
 * - 卸载不真删，文件移到 %LOCALAPPDATA%\FontDeck\backup\，可还原
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  addFontResource,
  broadcastFontChange,
  deleteFontRegistryValue,
  deleteFontRegistryValuesByPath,
  removeFontResource,
  writeFontRegistryValue,
} from "./win32.js";
import { parseFontFile } from "../../font-core/src/parse.js";

/* ------------------------------------------------------------------ */
/* 路径                                                                */
/* ------------------------------------------------------------------ */

export function userFontsDir(): string {
  const local =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "Microsoft", "Windows", "Fonts");
}

export function dataDir(): string {
  const local =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "FontDeck");
}

function backupDir(): string {
  return path.join(dataDir(), "backup");
}

/** 备份目录：系统字体卸载也往这儿放，方便统一还原 */
export function fontBackupDir(): string {
  return backupDir();
}

function ledgerPath(): string {
  return path.join(dataDir(), "installed.json");
}

/* ------------------------------------------------------------------ */
/* 台账                                                                */
/* ------------------------------------------------------------------ */

export interface InstalledFace {
  postScriptName: string;
  family: string;
  subfamily: string;
  regName: string;
}

export interface InstalledRecord {
  id: string;
  filePath: string;
  fileName: string;
  sourcePath: string;
  installedAt: string;
  fileSize: number;
  faces: InstalledFace[];
  status: "installed" | "uninstalled";
  backupPath?: string;
  uninstalledAt?: string;
}

interface Ledger {
  version: number;
  records: InstalledRecord[];
}

function parseLedger(raw: string): Ledger | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.records)) return parsed as Ledger;
  } catch {
    /* 落到下面 */
  }
  return null;
}

export function readLedger(): Ledger {
  /*
   * 主台账读不出来时退回 .bak。
   *
   * 这一条不是洁癖：台账丢了，已经装进系统的字体就变成「没人认领」的孤儿 ——
   * 面板里看不到、也卸不掉，只能手工删注册表。宁可回退到上一次的完好快照。
   */
  try {
    const main = parseLedger(fs.readFileSync(ledgerPath(), "utf-8"));
    if (main) return main;
  } catch {
    /* 没有台账是正常状态 */
  }
  try {
    const bak = parseLedger(fs.readFileSync(ledgerPath() + ".bak", "utf-8"));
    if (bak) {
      console.warn("[ledger] 主台账损坏，已回退到 .bak");
      return bak;
    }
  } catch {
    /* 备份也没有，那就是真的空 */
  }
  return { version: 1, records: [] };
}

/**
 * 写台账：临时文件 → fsync → 复制旧文件为 .bak → 原子改名。
 *
 * 以前的 writeFileSync 直接覆盖，进程在写的中间被杀（安装时切后台、
 * 关机、蓝屏）就会留下半截 JSON：readLedger 解析失败返回空，
 * 已装字体全部失联。字体是往系统里写东西的操作，这一步必须扛得住断电。
 */
function writeLedger(ledger: Ledger): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  const target = ledgerPath();
  const tmp = target + ".tmp";

  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(ledger, null, 1), "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  try {
    if (fs.existsSync(target)) fs.copyFileSync(target, target + ".bak");
  } catch {
    /* 备份失败不该挡住这次写入 */
  }

  fs.renameSync(tmp, target);
}

export function listInstalled(): InstalledRecord[] {
  return readLedger().records.filter((r) => r.status === "installed");
}

/**
 * 把一次「系统字体卸载」记进台账。
 *
 * 文件和注册表是提权进程删的，这里只负责留痕：记下备份路径，
 * 以后要还原时知道文件在哪、原来叫什么。台账写失败不影响已经删掉的事实，
 * 但要返回 warning 让上层如实说出来。
 */
export function recordSystemUninstall(entry: {
  filePath: string;
  backupPath: string;
  faces: InstalledFace[];
  fileSize: number;
}): { ok: boolean; warning?: string } {
  try {
    const ledger = readLedger();
    ledger.records.push({
      id: `fd_sys_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      filePath: entry.filePath,
      fileName: path.basename(entry.filePath),
      sourcePath: entry.filePath,
      installedAt: new Date().toISOString(),
      fileSize: entry.fileSize,
      faces: entry.faces,
      status: "uninstalled",
      backupPath: entry.backupPath,
      uninstalledAt: new Date().toISOString(),
    });
    writeLedger(ledger);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, warning: `台账写入失败：${e?.message ?? e}` };
  }
}

/* ------------------------------------------------------------------ */
/* 注册名                                                              */
/* ------------------------------------------------------------------ */

/** Windows 字体注册表的显示名：`Family Subfamily (TrueType)` */
export function makeRegName(family: string, subfamily: string): string {
  const f = (family || "").trim();
  const s = (subfamily || "").trim();
  const isRegular = /^(regular|normal|book|roman)$/i.test(s);
  const base = !s || isRegular ? f : `${f} ${s}`;
  return `${base} (TrueType)`;
}

/* ------------------------------------------------------------------ */
/* 安装                                                                */
/* ------------------------------------------------------------------ */

export interface InstallOptions {
  /** 已存在的注册名集合，用于查重 */
  existingRegNames: Set<string>;
  /** 覆盖已存在的同名字体（默认 false） */
  overwrite?: boolean;
}

export interface InstallResult {
  ok: boolean;
  error?: string;
  record?: InstalledRecord;
  addedFaces?: number;
}

/**
 * 复制进用户字体目录，重名自动加 -fd1、-fd2 后缀。
 *
 * 用 COPYFILE_EXCL 而不是「先 existsSync 判断再复制」：后者在两个并发安装
 * 同一个文件时会同时判「不存在」，然后互相覆盖（最后一次赢，但注册表里
 * 可能已经写了两个不同的路径）。
 */
function copyToUniqueTarget(dir: string, src: string, fileName: string): string {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  for (let n = 0; n <= 200; n++) {
    const name = n === 0 ? fileName : `${base}-fd${n}${ext}`;
    const target = path.join(dir, name);
    try {
      fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (e: any) {
      if (e?.code === "EEXIST") continue;
      throw e;
    }
  }
  throw new Error("重名文件过多，放弃");
}

export function installFontFile(
  sourcePath: string,
  options: InstallOptions
): InstallResult {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      return { ok: false, error: "文件不存在" };
    }

    const stat = fs.statSync(sourcePath);
    if (!stat.isFile()) return { ok: false, error: "不是文件" };

    const ext = path.extname(sourcePath).toLowerCase();
    if (![".ttf", ".otf", ".ttc", ".otc"].includes(ext)) {
      return {
        ok: false,
        error: `不支持的格式 ${ext}（仅支持 .ttf .otf .ttc .otc）`,
      };
    }

    const parsed = parseFontFile(sourcePath, "user");
    if (parsed.error || parsed.faces.length === 0) {
      return {
        ok: false,
        error: `字体解析失败：${parsed.error ?? "没有可用的字形"}`,
      };
    }

    const faces = parsed.faces;

    /* 查重：注册名已被别的字体占用就拒绝，避免把系统字体顶掉 */
    const conflicts = faces
      .map((f) => makeRegName(f.family, f.subfamily))
      .filter((name) => options.existingRegNames.has(name));

    if (conflicts.length > 0 && !options.overwrite) {
      return {
        ok: false,
        error: `已存在同名字体：${conflicts.slice(0, 3).join("、")}${
          conflicts.length > 3 ? " 等" : ""
        }`,
      };
    }

    const dir = userFontsDir();
    fs.mkdirSync(dir, { recursive: true });
    const target = copyToUniqueTarget(dir, sourcePath, path.basename(sourcePath));

    /* 写注册表：一个文件里的每个 face 写一条，都指向同一文件 */
    const written: string[] = [];
    const installedFaces: InstalledFace[] = [];
    try {
      for (const f of faces) {
        const regName = makeRegName(f.family, f.subfamily);
        writeFontRegistryValue(regName, target);
        written.push(regName);
        installedFaces.push({
          postScriptName: f.postScriptName,
          family: f.family,
          subfamily: f.subfamily,
          regName,
        });
      }
    } catch (e: any) {
      /* 注册表写到一半失败：回滚已写的值，删掉复制过去的文件 */
      for (const name of written) {
        try {
          deleteFontRegistryValue(name);
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(target);
      } catch {
        /* ignore */
      }
      return { ok: false, error: `写注册表失败：${e.message}` };
    }

    const addedFaces = addFontResource(target);
    broadcastFontChange();

    const record: InstalledRecord = {
      id: `fd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      filePath: target,
      fileName: path.basename(target),
      sourcePath,
      installedAt: new Date().toISOString(),
      fileSize: stat.size,
      faces: installedFaces,
      status: "installed",
    };

    const ledger = readLedger();
    ledger.records.push(record);
    try {
      writeLedger(ledger);
    } catch (e: any) {
      /*
       * 台账写不进去就别把字体留在系统里：
       * 没有台账记录 = 面板看不见 = 永远卸不掉。
       */
      for (const name of written) {
        try {
          deleteFontRegistryValue(name);
        } catch {
          /* ignore */
        }
      }
      removeFontResource(target);
      try {
        fs.unlinkSync(target);
      } catch {
        /* ignore */
      }
      broadcastFontChange();
      return { ok: false, error: `写入安装台账失败，已回滚：${e?.message ?? e}` };
    }

    return { ok: true, record, addedFaces };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/* ------------------------------------------------------------------ */
/* 卸载                                                                */
/* ------------------------------------------------------------------ */

export interface UninstallResult {
  ok: boolean;
  error?: string;
  backupPath?: string;
  /** 操作本身成功，但有需要告知用户的附带问题 */
  warning?: string;
}

export function uninstallFont(recordId: string): UninstallResult {
  const ledger = readLedger();
  const record = ledger.records.find(
    (r) => r.id === recordId && r.status === "installed"
  );

  if (!record) {
    return { ok: false, error: "台账里没有这条记录（只允许卸载本工具装过的字体）" };
  }
  return doUninstall(ledger, record);
}

/**
 * 按文件路径卸载 —— 不是本工具装进系统的字体也能卸。
 *
 * 场景：用户在 Windows 设置里自己拖了 300 多个字体进去，这些字体从来没进过
 * FontDeck 的台账，旧逻辑下详情页的卸载按钮永远不出现。它们都在用户字体目录
 * （%LOCALAPPDATA%，删了只影响当前用户、不需要管理员权限），完全在能力范围内。
 *
 * 台账里没有就**现场收养**一条：只构造记录对象，先不落盘；卸载失败就当没发生，
 * 成功时随状态变更一起写进台账，之后照样能「还原」。
 */
export function uninstallFontByPath(filePath: string): UninstallResult {
  try {
    const raw = String(filePath || "").trim();
    if (!raw) return { ok: false, error: "没有拿到文件路径" };

    const target = path.resolve(raw);
    const fontsDir = path.resolve(userFontsDir());
    const inUserDir =
      target.toLowerCase().startsWith(fontsDir.toLowerCase() + path.sep);

    if (!inUserDir) {
      return {
        ok: false,
        error:
          "这是系统级字体（在 C:\\Windows\\Fonts 里），卸载需要管理员权限，" +
          "本工具以普通权限运行，改不了系统目录。要卸它请到「设置 → 个性化 → 字体」里操作。",
      };
    }

    if (!fs.existsSync(target)) {
      return { ok: false, error: "文件已经不在用户字体目录里了" };
    }

    const ledger = readLedger();
    const existing = ledger.records.find(
      (r) => r.status === "installed" && r.filePath.toLowerCase() === target.toLowerCase()
    );
    if (existing) return doUninstall(ledger, existing);

    const parsed = parseFontFile(target, "user");
    if (parsed.error || parsed.faces.length === 0) {
      return {
        ok: false,
        error: `这个文件解析不出字体信息，不敢动它：${parsed.error ?? "没有可用的字形"}`,
      };
    }

    const stat = fs.statSync(target);
    const adopted: InstalledRecord = {
      id: `fd_ad_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      filePath: target,
      fileName: path.basename(target),
      sourcePath: target,
      installedAt: new Date().toISOString(),
      fileSize: stat.size,
      faces: parsed.faces.map((f) => ({
        postScriptName: f.postScriptName,
        family: f.family,
        subfamily: f.subfamily,
        regName: makeRegName(f.family, f.subfamily),
      })),
      status: "installed",
    };

    return doUninstall(ledger, adopted);
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 卸载主体。record 可能来自台账，也可能是刚收养的内存对象。 */
function doUninstall(ledger: Ledger, record: InstalledRecord): UninstallResult {
  try {
    /* 安全闸：文件必须位于用户字体目录内，绝不允许动系统目录 */
    const target = path.resolve(record.filePath);
    const fontsDir = path.resolve(userFontsDir());
    if (!target.toLowerCase().startsWith(fontsDir.toLowerCase() + path.sep)) {
      return { ok: false, error: "拒绝操作：该文件不在用户字体目录内" };
    }

    /*
     * 顺序很重要：登记必须等文件真的挪走了才摘。
     *
     * 原来先摘登记、再删文件，一旦文件被 Illustrator 占用就留下
     * 「文件还在字体目录、系统却不认识它」的孤儿 —— 重启后这些字重直接从
     * AI 里消失，而面板还显示得好好的。2026-12-04 17:44 就是这样弄坏了
     * 三个 Arial 字重（arialbd / ariali / arial-eec8b）。
     */
    const sessionRemoved = removeFontResource(record.filePath);

    /* 1. 文件移到备份目录，不真删 */
    let backupPath: string | undefined;
    if (fs.existsSync(record.filePath)) {
      const dir = backupDir();
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = path.join(dir, `${stamp}_${record.fileName}`);
      try {
        fs.renameSync(record.filePath, backupPath);
      } catch (e: any) {
        const code = e?.code ?? "";
        if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
          /* 文件没动、登记也没动，把会话挂载补回去就完全回到原样 */
          if (sessionRemoved) addFontResource(record.filePath);
          return {
            ok: false,
            error:
              "这个字体正被别的程序占用（多半是 Illustrator 或 Office），" +
              "所以什么都没改。关掉这些程序再试一次就行。",
          };
        }
        throw e;
      }
    }

    /* 2. 文件已经挪走，这才摘登记 —— 按路径匹配最准，一条不剩 */
    const removedValues: string[] = deleteFontRegistryValuesByPath(record.filePath);

    /*
     * 按路径一条都没删到的，退回按台账里的注册名删。
     * 老记录（或注册表值里存的是别的写法）靠这条兜底，否则会留下
     * 「文件没了、登记还在」的僵尸项。
     */
    if (removedValues.length === 0) {
      for (const f of record.faces) {
        try {
          if (deleteFontRegistryValue(f.regName)) removedValues.push(f.regName);
        } catch {
          /* 单条失败继续 */
        }
      }
    }

    broadcastFontChange();

    record.status = "uninstalled";
    record.backupPath = backupPath;
    record.uninstalledAt = new Date().toISOString();

    /* 收养来的记录不在台账里，补进去 */
    if (!ledger.records.some((r) => r.id === record.id)) {
      ledger.records.push(record);
    }

    try {
      writeLedger(ledger);
    } catch (e: any) {
      /*
       * 字体确实已经从系统里摘掉了，这一步失败不该谎报成「卸载失败」，
       * 但必须让用户知道台账可能要手工处理了。
       */
      return {
        ok: true,
        backupPath,
        warning: `字体已卸载，但台账写入失败：${e?.message ?? e}`,
      };
    }

    return { ok: true, backupPath };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/* ------------------------------------------------------------------ */
/* 还原                                                                */
/* ------------------------------------------------------------------ */

export interface RestoreOptions {
  /**
   * 当前注册表里的注册名集合。给了就要查重：
   * 还原一份旧字体时，同名字体可能已经被别人（或自己）重新装过，
   * 直接写注册表等于把那个文件从系统里顶掉，用户会看到「字体突然变了」。
   */
  existingRegNames?: Set<string>;
}

export function restoreFont(
  recordId: string,
  options: RestoreOptions = {}
): UninstallResult {
  try {
    const ledger = readLedger();
    const record = ledger.records.find(
      (r) => r.id === recordId && r.status === "uninstalled"
    );
    if (!record) return { ok: false, error: "找不到可还原的记录" };
    if (!record.backupPath || !fs.existsSync(record.backupPath)) {
      return { ok: false, error: "备份文件已不存在" };
    }

    const existing = options.existingRegNames;
    if (existing) {
      const conflicts = record.faces
        .map((f) => f.regName)
        .filter((name) => existing.has(name));
      if (conflicts.length > 0) {
        return {
          ok: false,
          error: `系统里已经有同名字体：${conflicts.slice(0, 3).join("、")}${
            conflicts.length > 3 ? " 等" : ""
          }。先卸载那个再还原，否则会把它顶掉`,
        };
      }
    }

    const dir = userFontsDir();
    fs.mkdirSync(dir, { recursive: true });
    const target = copyToUniqueTarget(dir, record.backupPath, record.fileName);

    const written: string[] = [];
    try {
      for (const f of record.faces) {
        writeFontRegistryValue(f.regName, target);
        written.push(f.regName);
      }
    } catch (e: any) {
      /* 写到一半失败：清掉已写的值、删掉刚复制的文件，备份保持原样 */
      for (const name of written) {
        try {
          deleteFontRegistryValue(name);
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(target);
      } catch {
        /* ignore */
      }
      return { ok: false, error: `还原失败，已回滚：${e?.message ?? e}` };
    }

    addFontResource(target);
    broadcastFontChange();

    record.filePath = target;
    record.fileName = path.basename(target);
    record.status = "installed";
    record.installedAt = new Date().toISOString();
    delete record.uninstalledAt;
    writeLedger(ledger);

    return { ok: true, backupPath: target };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}
