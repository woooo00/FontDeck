/**
 * 匿名使用统计（插件端采集）
 *
 * 只上报：随机设备标识 + 事件名 + 日期 + 版本号 + 系统/架构。
 * 不上报任何字体名、文档名、文件路径。
 *
 * 流程：事件先入本地队列（data/stats-queue.jsonl，断网不丢），
 * 每 15 秒 / 攒满 30 条 / 启动 8 秒后批量 POST 到云端 /v1/report；
 * 失败冷却 30 秒再试，成功后从队列里删掉已发送的事件。
 * 云端地址与上报 key 可以写在 data/stats.json 里覆盖（开发/联调用）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** 线上地址（Cloudflare Pages，国内可直连；workers.dev 直连被网络屏蔽，故走 pages.dev）。 */
const DEFAULT_URL = "https://fontdeck-stats.pages.dev";
/** 与 stats/wrangler.toml 里的 REPORT_KEY 保持一致。 */
const DEFAULT_KEY = "fdk_853ff68aee7e0254c4429c34562459bf";

const QUEUE_LIMIT = 5000;
const BATCH = 100;
const FLUSH_EVERY_MS = 15_000;
const START_FLUSH_DELAY_MS = 8_000;
const RETRY_COOLDOWN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 6_000;
const SUMMARY_TTL_MS = 60_000;

const INSTALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;

/** 允许埋点的事件名（与云端看板的中文标签一致）。 */
export const STATS_EVENTS = [
  "app_open",
  "apply_font",
  "install_font",
  "uninstall_font",
  "recover_scan",
  "recover_apply",
  "fix_scan",
  "fix_download",
  "fix_similar",
] as const;

export type StatsEventName = (typeof STATS_EVENTS)[number];

type StatsEvent = { id: string; name: string; day: string; ts: number };

type StatsSummaryCache = { devices: number; uses: number; updatedAt: number };

export type StatsSettings = { enabled: boolean; configured: boolean };

let rootDir = "";
let version = "";
let url = "";
let key = "";
let enabled = true;
let installId = "";
let queue: StatsEvent[] = [];
let summary: StatsSummaryCache | null = null;
let started = false;
let flushing = false;
let lastFailAt = 0;
let lastOpenDay = "";
let timer: NodeJS.Timeout | null = null;
let refreshing: Promise<void> | null = null;

function file(...parts: string[]): string {
  return path.join(rootDir, ...parts);
}

/** 北京时间（UTC+8）的 YYYY-MM-DD。 */
function dayBJ(ms = Date.now()): string {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function normalizeUrl(u: string): string {
  return String(u || "").trim().replace(/\/+$/, "");
}

/* ------------------------------ 配置 / 设备标识 ------------------------------ */

function loadConfig(): void {
  url = DEFAULT_URL;
  key = DEFAULT_KEY;
  enabled = true;
  try {
    const j = JSON.parse(fs.readFileSync(file("data", "stats.json"), "utf-8"));
    if (j && typeof j.url === "string" && j.url.trim()) url = j.url.trim();
    if (j && typeof j.key === "string" && j.key.trim()) key = j.key.trim();
    if (j && typeof j.enabled === "boolean") enabled = j.enabled;
  } catch {
    /* 没有配置文件就用默认值 */
  }
}

function saveConfig(): void {
  try {
    fs.mkdirSync(file("data"), { recursive: true });
    const out: Record<string, unknown> = { enabled };
    if (url !== DEFAULT_URL) out.url = url;
    if (key !== DEFAULT_KEY) out.key = key;
    fs.writeFileSync(file("data", "stats.json"), JSON.stringify(out, null, 2), "utf-8");
  } catch {
    /* 写不了只影响下次启动的开关记忆 */
  }
}

function ensureInstallId(): string {
  try {
    const f = file("data", "install.json");
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, "utf-8"));
      if (j && typeof j.installId === "string" && INSTALL_ID_RE.test(j.installId)) return j.installId;
    }
    const id = crypto.randomUUID();
    fs.mkdirSync(file("data"), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ installId: id, createdAt: Date.now() }, null, 2), "utf-8");
    return id;
  } catch {
    return "";
  }
}

/* --------------------------------- 本地队列 --------------------------------- */

function loadQueueFile(): StatsEvent[] {
  const out: StatsEvent[] = [];
  try {
    const f = file("data", "stats-queue.jsonl");
    if (!fs.existsSync(f)) return out;
    for (const line of fs.readFileSync(f, "utf-8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const e = JSON.parse(t);
        if (e && typeof e.id === "string" && typeof e.name === "string" && typeof e.day === "string") {
          out.push({ id: e.id, name: e.name, day: e.day, ts: Number(e.ts) || 0 });
        }
      } catch {
        /* 跳过坏行 */
      }
    }
  } catch {
    /* ignore */
  }
  return out.slice(-QUEUE_LIMIT);
}

function writeQueueFile(): void {
  try {
    const f = file("data", "stats-queue.jsonl");
    fs.writeFileSync(f, queue.map((e) => JSON.stringify(e)).join("\n") + (queue.length ? "\n" : ""), "utf-8");
  } catch {
    /* ignore */
  }
}

function appendQueueFile(e: StatsEvent): void {
  try {
    fs.mkdirSync(file("data"), { recursive: true });
    fs.appendFileSync(file("data", "stats-queue.jsonl"), JSON.stringify(e) + "\n", "utf-8");
  } catch {
    /* ignore */
  }
}

/* --------------------------------- 汇总缓存 --------------------------------- */

function loadSummaryCache(): StatsSummaryCache | null {
  try {
    const j = JSON.parse(fs.readFileSync(file("data", "stats-cache.json"), "utf-8"));
    if (j && Number.isFinite(Number(j.devices)) && Number.isFinite(Number(j.uses))) {
      return { devices: Number(j.devices), uses: Number(j.uses), updatedAt: Number(j.updatedAt) || 0 };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function saveSummaryCache(s: StatsSummaryCache): void {
  try {
    fs.mkdirSync(file("data"), { recursive: true });
    fs.writeFileSync(file("data", "stats-cache.json"), JSON.stringify(s, null, 2), "utf-8");
  } catch {
    /* ignore */
  }
}

/* ---------------------------------- 上报 ----------------------------------- */

async function flush(): Promise<void> {
  if (!enabled || !url || !key || !installId) return;
  if (flushing || queue.length === 0) return;
  if (lastFailAt && Date.now() - lastFailAt < RETRY_COOLDOWN_MS) return;
  flushing = true;
  const batch = queue.slice(0, BATCH);
  try {
    const res = await fetch(normalizeUrl(url) + "/v1/report", {
      method: "POST",
      headers: { "content-type": "application/json", "x-fd-key": key },
      body: JSON.stringify({
        installId,
        version,
        os: process.platform,
        arch: process.arch,
        events: batch,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await res.text().catch(() => "");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const sent = new Set(batch.map((e) => e.id));
    queue = queue.filter((e) => !sent.has(e.id));
    writeQueueFile();
    lastFailAt = 0;
    /* 还有剩的就接着发下一批 */
    if (queue.length > 0) setTimeout(() => void flush(), 300).unref?.();
  } catch {
    lastFailAt = Date.now();
  } finally {
    flushing = false;
  }
}

async function refreshSummary(): Promise<void> {
  if (!url || !key) return;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await fetch(normalizeUrl(url) + "/v1/summary", {
        headers: { "x-fd-key": key },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const j: any = await res.json();
      if (j && j.ok && Number.isFinite(Number(j.devices)) && Number.isFinite(Number(j.uses))) {
        summary = { devices: Number(j.devices), uses: Number(j.uses), updatedAt: Date.now() };
        saveSummaryCache(summary);
      }
    } catch {
      /* 拿不到就用旧缓存 */
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function tick(): Promise<void> {
  if (!enabled || !url || !key) return;
  if (!installId) installId = ensureInstallId();
  /* 每天第一次心跳记一次面板启动，用来算日活（重开面板/重启服务也会各记一次） */
  const today = dayBJ();
  if (started && lastOpenDay !== today) {
    lastOpenDay = today;
    statsTrack("app_open");
  }
  await flush();
}

/* --------------------------------- 对外接口 --------------------------------- */

export function initStats(root: string, opts: { version?: string } = {}): void {
  rootDir = root;
  version = String(opts.version || "");
  loadConfig();
  installId = ensureInstallId();
  queue = loadQueueFile();
  summary = loadSummaryCache();
  if (timer) clearInterval(timer);
  timer = setInterval(() => void tick(), FLUSH_EVERY_MS);
  timer.unref?.();
}

/** 服务启动时调用一次：记一次「面板启动」，8 秒后发首批。 */
export function statsStart(): void {
  if (started) return;
  started = true;
  lastOpenDay = dayBJ();
  statsTrack("app_open");
  setTimeout(() => void flush(), START_FLUSH_DELAY_MS).unref?.();
}

/** 记一个事件。未开启/未配置时静默忽略。 */
export function statsTrack(name: string): void {
  if (!started || !enabled || !url || !key || !installId) return;
  if (!EVENT_NAME_RE.test(name)) return;
  const now = Date.now();
  const ev: StatsEvent = { id: crypto.randomUUID(), name, day: dayBJ(now), ts: Math.floor(now / 1000) };
  queue.push(ev);
  appendQueueFile(ev);
  if (queue.length > QUEUE_LIMIT) {
    queue = queue.slice(-QUEUE_LIMIT);
    writeQueueFile();
  }
  if (queue.length >= 30) void flush();
}

export function isStatsEventName(name: unknown): name is StatsEventName {
  return typeof name === "string" && (STATS_EVENTS as readonly string[]).includes(name);
}

/**
 * 首页两个数字：已装设备数 + 使用次数。
 * 缓存 60 秒；过期时最多等 2.6 秒去云端刷新，拿不到就回退旧缓存。
 */
export async function statsSummary(): Promise<{
  devices: number;
  uses: number;
  updatedAt: number;
  hasCache: boolean;
  enabled: boolean;
  configured: boolean;
}> {
  const configured = !!(url && key);
  const fresh = !!summary && Date.now() - summary.updatedAt < SUMMARY_TTL_MS;
  if (configured && enabled && !fresh) {
    await Promise.race([refreshSummary(), new Promise((r) => setTimeout(r, 2600))]);
  }
  return {
    devices: summary ? summary.devices : 0,
    uses: summary ? summary.uses : 0,
    updatedAt: summary ? summary.updatedAt : 0,
    hasCache: !!summary,
    enabled,
    configured,
  };
}

export function getStatsSettings(): StatsSettings {
  return { enabled, configured: !!(url && key) };
}

export function setStatsEnabled(on: boolean): StatsSettings {
  enabled = !!on;
  saveConfig();
  if (!enabled) {
    /* 关掉立即停报并清空未发队列 */
    queue = [];
    writeQueueFile();
  } else if (started) {
    void flush();
  }
  return getStatsSettings();
}