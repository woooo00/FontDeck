/**
 * FontDeck 字客网（fontke.com）客户端。
 *
 * 只负责网络：搜索、微信扫码登录、下载字体。安装和替换由调用方（main.ts / host.jsx）处理。
 *
 * 几个实测出来的坑，这里都吃掉了：
 *   1. 反爬：首次请求返回 302 + Set-Cookie + 一段 setTimeout(location.replace) 的 JS，
 *      必须带 Cookie 重新请求同一 URL 才能拿到真实页面。
 *   2. 响应体统一 gzip（连二维码 PNG 也是），Node 的 fetch 默认会解压，直接用 arrayBuffer 即可。
 *   3. 登录：/oauth/wechat -> 302 -> /oauth/wxfkrz，二维码在 /oauth/wxfkrz/response/qrcode，
 *      状态轮询 POST /oauth/wxfkrz/response（未扫码时空响应，成功时返回 200 或 230）。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const DATA_DIR = path.join(ROOT, "data");
const SESSION_PATH = path.join(DATA_DIR, "fontke-session.json");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const BASE = "https://www.fontke.com";

/* ------------------------------------------------------------------ */
/* Cookie 会话                                                          */
/* ------------------------------------------------------------------ */

let cookieJar: Record<string, string> = {};

function loadSession() {
  try {
    const raw = fs.readFileSync(SESSION_PATH, "utf-8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") cookieJar = obj as Record<string, string>;
  } catch {
    /* 没有会话文件不是错误 */
  }
}

function saveSession() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSION_PATH, JSON.stringify(cookieJar), "utf-8");
  } catch {
    /* 写不进去不致命，只是下次要重新登录 */
  }
}

function storeSetCookies(headers: Headers) {
  let setCookies: string[] = [];
  const anyH = headers as any;
  if (typeof anyH.getSetCookie === "function") {
    setCookies = anyH.getSetCookie() as string[];
  } else {
    const v = headers.get("set-cookie");
    if (v) setCookies = v.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
  }
  for (const sc of setCookies) {
    const pair = sc.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name) cookieJar[name] = value;
  }
  saveSession();
}

function cookieHeader(): string {
  return Object.entries(cookieJar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function clearSession() {
  cookieJar = {};
  try {
    fs.rmSync(SESSION_PATH, { force: true });
  } catch {
    /* ignore */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function dbg(msg: string) {
  try {
    fs.appendFileSync(
      path.join(DATA_DIR, "fontke-login-debug.log"),
      new Date().toISOString() + " " + msg + "\n",
      "utf-8"
    );
  } catch {
    /* 日志写不进去不影响主流程 */
  }
}

/* ------------------------------------------------------------------ */
/* 底层请求（手动跟随 3xx 与反爬 JS 重定向）                              */
/* ------------------------------------------------------------------ */

type Resp = { status: number; headers: Headers; bytes: Buffer; text: string; url: string };

/** 下载进度回调：got 已收到字节数，total 为 Content-Length（服务端没给就是 0） */
type OnProgress = (got: number, total: number) => void;

async function rawFetch(
  urlStr: string,
  opts: {
    method?: string;
    referer?: string;
    body?: string;
    onProgress?: OnProgress;
    timeoutMs?: number;
  } = {}
): Promise<Resp> {
  const headers: Record<string, string> = {
    "user-agent": UA,
    "accept-language": "zh-CN,zh;q=0.9",
  };
  const cookie = cookieHeader();
  if (cookie) headers.cookie = cookie;
  if (opts.referer) headers.referer = opts.referer;
  if (opts.method && opts.method !== "GET") {
    headers["x-requested-with"] = "XMLHttpRequest";
    if (opts.body != null) headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  }

  /*
   * 所有请求都必须有超时：实测登录确认时 /ajax/user_info 偶发挂住，
   * 没有超时会让 /api/fontke/login/status 永远不回包，前端扫码弹窗就卡在
   * 「已扫码，请在手机上确认」不再轮询。下载字体文件给足时间，其余 10 秒。
   */
  const timeoutMs = opts.timeoutMs ?? (opts.onProgress ? 180000 : 20000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(urlStr, {
      method: opts.method || "GET",
      headers,
      body: opts.body,
      redirect: "manual",
      signal: ctrl.signal,
    });
    storeSetCookies(res.headers);
    let bytes: Buffer;
    if (opts.onProgress && res.body) {
      /* 有进度回调时边收边报，面板进度条才能真实往前走 */
      const total = Number(res.headers.get("content-length") || 0) || 0;
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const chunks: Buffer[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          chunks.push(Buffer.from(value));
          got += value.length;
          try {
            opts.onProgress(got, total);
          } catch {
            /* 进度回调出错不能影响下载本身 */
          }
        }
      }
      bytes = Buffer.concat(chunks);
    } else {
      bytes = Buffer.from(await res.arrayBuffer());
    }
    return {
      status: res.status,
      headers: res.headers,
      bytes,
      text: bytes.toString("utf-8"),
      url: urlStr,
    };
  } catch (e: any) {
    if (e && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error("字客网响应超时，请稍后重试");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function request(
  urlStr: string,
  opts: {
    method?: string;
    referer?: string;
    body?: string;
    onProgress?: OnProgress;
    timeoutMs?: number;
  } = {}
): Promise<Resp> {
  let current = urlStr;
  for (let hop = 0; hop < 10; hop++) {
    const r = await rawFetch(current, opts);
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      current = loc ? new URL(loc, current).toString() : current;
      continue;
    }
    /* 反爬 JS 重定向：302 没带 location，或 200 却只回了一段 location.replace */
    const m = r.text.match(/location\.replace\(\s*["']([^"']+)["']\s*\)/);
    if (m && !r.text.includes("<html") && !r.text.includes("<!DOCTYPE")) {
      current = new URL(m[1], current).toString();
      continue;
    }
    return r;
  }
  throw new Error("字客网重定向次数过多");
}

/* ------------------------------------------------------------------ */
/* 搜索                                                                  */
/* ------------------------------------------------------------------ */

export type FontkeHit = {
  id: string;
  name: string; // 完整名，例如「方正舒体 Regular Version 1.00」
  psName: string;
  size: string;
  sizeBytes: number;
  url: string;
  preview: string;
};

/** 把字客网展示的体积（如 1.55K / 117.35K / 1.21M）转成字节数。 */
function sizeToBytes(s: string): number {
  const m = String(s ?? "").trim().match(/^([\d.]+)\s*([KM])?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (m[2]) {
    if (m[2].toUpperCase() === "K") n *= 1024;
    else if (m[2].toUpperCase() === "M") n *= 1024 * 1024;
  }
  return Math.round(n);
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export async function searchFonts(query: string): Promise<FontkeHit[]> {
  const q = encodeURIComponent(query.trim());
  const r = await request(`${BASE}/search/font/${q}/`, { referer: `${BASE}/` });
  /* 字客网对「没有结果」的搜索直接回 404，这里当空结果处理，别当网络错误 */
  if (r.status === 404) return [];
  if (r.status !== 200) throw new Error(`搜索失败：HTTP ${r.status}`);
  if (r.text.includes("location.replace")) throw new Error("搜索被反爬拦截，稍后再试");

  const html = r.text;
  const hits: FontkeHit[] = [];

  /* 每个结果都有一个 iltit 标题链接，title 里是完整字体名 */
  const titleRe = /<a\s+href="\/font\/(\d+)\/"\s+class="iltit"\s+title="([^"]*)"[^>]*>/g;
  let m: RegExpExecArray | null;
  const namesById = new Map<string, string>();
  while ((m = titleRe.exec(html))) {
    namesById.set(m[1], stripTags(m[2]));
  }

  /* PostScript 名和文件大小按出现顺序收集，与上面的 id 一一对应 */
  const psList = [...html.matchAll(/PostScript名称:\s*([^;<]+)/g)].map((x) =>
    stripTags(x[1])
  );
  const sizeList = [...html.matchAll(/文件大小：<i>([^<]+)<\/i>/g)].map((x) => x[1].trim());

  let i = 0;
  for (const [id, name] of namesById) {
    const size = sizeList[i] ?? "";
    hits.push({
      id,
      name,
      psName: psList[i] ?? "",
      size,
      sizeBytes: sizeToBytes(size),
      url: `${BASE}/font/${id}/`,
      preview: `https://statics.fontke.com/demo/font/${id}/900.png`,
    });
    i++;
  }
  return hits;
}

/** 归一化字体名：小写、去掉空格/连字符等所有非字母数字。 */
function normFontName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/** 名字里带这些变体词、但查询词里没有，就要重罚（Condensed/Italic 等别当成正体）。 */
const STYLE_VARIANT =
  /(extracondensed|semicondensed|condensed|narrow|expanded|italic|oblique|nerd|mono|display)/;

/** 给「缺失字体名」挑一个最像的搜索结果。 */
export function bestHit(query: string, hits: FontkeHit[]): FontkeHit | null {
  if (!hits.length) return null;
  const q = normFontName(query);
  const qRaw = query.toLowerCase();

  function stylePenalty(h: FontkeHit): number {
    let p = 0;
    for (const s of [h.name, h.psName]) {
      const m = s.toLowerCase().match(STYLE_VARIANT);
      if (m && !qRaw.includes(m[1])) p += 20000;
    }
    return p;
  }

  let best: FontkeHit = hits[0];
  let bestScore = -Infinity;
  for (const h of hits) {
    const n = normFontName(h.name);
    const ps = normFontName(h.psName || "");
    let s = 0;
    if (n === q || ps === q) s = 100000;
    else if (n.startsWith(q) || ps.startsWith(q)) s = 50000 + q.length;
    else if (n.includes(q) || ps.includes(q)) s = 10000 + q.length;
    else if ((n && q.includes(n)) || (ps && q.includes(ps))) s = 3000 + n.length + ps.length;
    else continue; // 完全不沾边，跳过
    s -= stylePenalty(h);
    /* 同分时优先体积大的完整字体，避开字客网那批只有几个字形的小体积试用件 */
    s += Math.log10(1 + (h.sizeBytes || 0)) * 100;
    if (s > bestScore) {
      bestScore = s;
      best = h;
    }
  }
  return bestScore > -Infinity ? best : hits[0];
}

/**
 * 把文档里的 PostScript 风格字体名拆成几个候选检索词。
 *
 * 实测字客网的搜索对「NotoSans-Regular」只返回一堆按语种拆分的小子集
 * （1.5K~117K 的试用件 / Devanagari 等），而「Noto Sans Regular」才返回
 * 完整的正体（358K~13M）。原因是 PostScript 名是驼峰连写 + 连字符，
 * 和字客网按「家族名 + 字重」空格分词的索引对不上。
 *
 * 所以这里把名字拆成：原词 + 「连字符→空格 + 驼峰拆开」的版本，
 * 由调用方合并结果再挑 best。
 */
export function searchVariants(query: string): string[] {
  const q = String(query || "").trim();
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    s = s.trim().replace(/\s+/g, " ");
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };

  push(q);

  /* 「NotoSans-Regular」→ 拆成 NotoSans / Regular，再把驼峰 NotoSans → Noto Sans */
  const parts = q
    .split(/[\s\-]+/)
    .map((p) =>
      p
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    );
  push(parts.join(" "));

  /* 兜底：只留字母数字，去掉 - 和空格，字客网偶尔只认这种紧拼写法 */
  push(q.replace(/[^a-zA-Z0-9]/g, ""));

  return out;
}

/* ------------------------------------------------------------------ */
/* 微信扫码登录                                                          */
/* ------------------------------------------------------------------ */

/** 建立登录会话并返回二维码 PNG 字节。 */
export async function getLoginQr(returnUrl?: string): Promise<Buffer> {
  qrGen++;
  qrPhase = "idle";
  confirmTask = null;
  confirmTries = 0;
  loginReturnUrl = returnUrl || "/user/";
  const fwd = encodeURIComponent(loginReturnUrl);
  /* forward 会落到 fkc_forward Cookie，服务端按它决定扫码成功后跳回哪里 */
  await request(`${BASE}/oauth/wechat?forward=${fwd}`, { referer: `${BASE}/` });
  const qr = await request(`${BASE}/oauth/wxfkrz/response/qrcode`, {
    referer: `${BASE}/oauth/wxfkrz`,
  });
  if (qr.status !== 200) throw new Error(`取二维码失败：HTTP ${qr.status}`);
  if (qr.bytes.length < 8 || qr.bytes[0] !== 0x89 || qr.bytes[1] !== 0x50) {
    throw new Error("二维码返回的不是图片");
  }
  return qr.bytes;
}

export type LoginPollResult =
  | { state: "waiting" }
  | { state: "scanned" }
  | { state: "success" }
  | { state: "failed"; code: string };

/** 轮询一次登录状态。 */
export async function pollLogin(): Promise<LoginPollResult> {
  const r = await request(`${BASE}/oauth/wxfkrz/response`, {
    method: "POST",
    referer: `${BASE}/oauth/wxfkrz`,
    timeoutMs: 10000,
  });
  const code = r.text.trim();
  dbg(
    "poll code=[" + code + "] cookies=" + Object.keys(cookieJar).join(",") + " setc=" + (r.headers.get("set-cookie") || "")
  );
  /*
   * 页面 JS 的真实分支：只有 code==200 才 location.replace 回跳并完成登录；
   * 230 只是把「成功」提示亮出来，仍会继续轮询等 200，所以这里不能当成功。
   */
  if (code === "200") return { state: "success" };
  if (code === "") return { state: "waiting" };
  if (code === "230" || code === "201" || code === "408" || code === "400") {
    return { state: "scanned" };
  }
  return { state: "failed", code };
}

/** 是否已登录：登录态下头部不会再出现 /user/login 链接。 */
export async function isLoggedIn(): Promise<boolean> {
  const r = await request(`${BASE}/ajax/user_info`, {
    referer: `${BASE}/`,
    timeoutMs: 15000,
  });
  return !r.text.includes("/user/login");
}

/* ------------------------------------------------------------------ */
/* 扫码后的登录确认：扫码成功 ≠ 会话已坐实，需延迟 5 秒再刷新页面确认      */
/* ------------------------------------------------------------------ */

let qrPhase: "idle" | "confirming" | "success" = "idle";
let loginReturnUrl = "/user/";
let qrGen = 0;
let confirmTask: Promise<void> | null = null;
let confirmTries = 0;

export type LoginCheckResult =
  | { state: "waiting" }
  | { state: "scanned" }
  | { state: "confirming" }
  | { state: "success" }
  | { state: "failed"; code: string };

/**
 * 扫码确认放到后台任务里做：/login/status 每次都立刻回当前阶段，
 * 不再在 HTTP 请求里 await「5 秒等待 + 跳回落地页 + user_info」整串。
 * 之前这串一旦在 user_info 卡住，面板那一个 fetch 永远不回包，界面就
 * 永远停在「已扫码，请在手机上确认」，后续轮询也发不出去。
 */
async function runConfirm(gen: number): Promise<void> {
  try {
    await sleep(confirmTries === 0 ? 5000 : 1200);
    if (gen !== qrGen || qrPhase !== "confirming") return;
    const back = new URL(loginReturnUrl, BASE).toString();
    try {
      const home = await request(back, {
        referer: `${BASE}/oauth/wxfkrz`,
        timeoutMs: 15000,
      });
      dbg(
        "after back(" + back + ") status=" + home.status +
          " cookies=" + Object.keys(cookieJar).join(",") +
          " setc=" + (home.headers.get("set-cookie") || "")
      );
    } catch (e: any) {
      /* 刷新失败不致命，继续用 user_info 判定 */
      dbg("back error=" + (e?.message ?? e));
    }
    if (gen !== qrGen || qrPhase !== "confirming") return;
    let logged = false;
    try {
      logged = await isLoggedIn();
      dbg("isLoggedIn=" + logged + " cookies=" + Object.keys(cookieJar).join(","));
    } catch (e: any) {
      /* 单次确认请求超时/抖动不能让整个轮询挂死；保持 confirming，让面板下一次继续查 */
      dbg("isLoggedIn error=" + (e?.message ?? e));
    }
    if (gen !== qrGen || qrPhase !== "confirming") return;
    if (logged) {
      qrPhase = "success";
      confirmTries = 0;
    } else {
      confirmTries++;
    }
  } finally {
    /* 只有当前这一轮任务才清空；getLoginQr 换了新码时旧任务不能把新任务引用清掉 */
    if (gen === qrGen) confirmTask = null;
  }
}

function ensureConfirmRunning() {
  if (qrPhase !== "confirming" || confirmTask) return;
  const gen = qrGen;
  confirmTask = runConfirm(gen).finally(function () {
    if (gen === qrGen) confirmTask = null;
  });
}

/** 面板轮询用的登录状态检查：只查一次并立即返回，确认流程在后台推进。 */
export async function checkLoginStatus(): Promise<LoginCheckResult> {
  dbg("checkLoginStatus phase=" + qrPhase + " cookies=" + Object.keys(cookieJar).join(","));
  if (qrPhase === "success") return { state: "success" };
  if (qrPhase === "idle") {
    const p = await pollLogin();
    if (p.state !== "success") return p;
    qrPhase = "confirming";
    confirmTries = 0;
    ensureConfirmRunning();
    return { state: "confirming" };
  }
  ensureConfirmRunning();
  return { state: "confirming" };
}

/** 退出登录（本地会话作废）。 */
export function logout() {
  clearSession();
}

/* ------------------------------------------------------------------ */
/* 下载                                                                  */
/* ------------------------------------------------------------------ */

export type DownloadResult = {
  ok: boolean;
  fileName?: string;
  bytes?: Buffer;
  error?: string;
  needLogin?: boolean;
};

/** 登录后按 font id 下载字体文件。返回的可能是 zip（内含 ttf），也可能是直接字体文件。 */
export async function downloadFont(id: string, onProgress?: OnProgress): Promise<DownloadResult> {
  const page = await request(`${BASE}/font/${id}/download/`, { referer: `${BASE}/font/${id}/` });
  if (page.status !== 200) return { ok: false, error: `下载页 HTTP ${page.status}` };
  if (page.text.includes("/download/login") || page.text.includes("登录后能下载")) {
    return { ok: false, needLogin: true, error: "需要先登录字客网" };
  }

  /* 1. 找「立即下载」的 hash 链接 */
  const linkM = page.text.match(/href="(\/download\/\?hash=[^"]+)"/);
  if (!linkM) {
    return { ok: false, error: "登录后仍未找到下载链接（可能该字体仅跳转官网）" };
  }
  const postUrl = new URL(linkM[1], BASE).toString();

  /* 2. 页面 JS 是用 POST 表单提交这个链接，响应里才藏着真正的 CDN 下载地址 */
  const step = await request(postUrl, {
    method: "POST",
    referer: `${BASE}/font/${id}/download/`,
    body: "",
  });
  if (step.status !== 200) return { ok: false, error: `下载请求 HTTP ${step.status}` };

  const real = step.text.match(/https:\/\/[a-z0-9.]*dl\.fontke\.com[^"'\s]+/);
  if (!real) {
    return { ok: false, error: "未解析到真实下载地址" };
  }
  const fileUrl = real[0];

  /* 3. 拉取真实文件（可能是 zip，也可能是直接 ttf/otf） */
  const file = await request(fileUrl, { referer: postUrl, onProgress });
  if (file.status !== 200) return { ok: false, error: `文件下载 HTTP ${file.status}` };
  if (file.bytes.length < 8) return { ok: false, error: "下载内容为空" };

  const cd = file.headers.get("content-disposition") || "";
  let fileName = "";
  const fnM = cd.match(/filename\*=utf-8''([^;]+)/i) || cd.match(/filename="?([^";]+)"?/i);
  if (fnM) fileName = decodeURIComponent(fnM[1].trim());
  if (!fileName) {
    const u = new URL(fileUrl);
    fileName = u.searchParams.get("file") || u.searchParams.get("name") || `font-${id}.ttf`;
  }

  return { ok: true, fileName, bytes: file.bytes };
}

loadSession();
