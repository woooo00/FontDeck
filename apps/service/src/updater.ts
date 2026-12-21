/**
 * 更新下载与安装。
 *
 * 为什么下载放在服务端，而不是面板里 fetch：
 * GitHub 的 Release 资产域名（release-assets.githubusercontent.com）不返回
 * Access-Control-Allow-Origin，Chromium 里 fetch 直接被拦 —— 这一点实测过，
 * 不是猜测。版本检查能过是因为 api.github.com 带 CORS，资产下载不带。
 *
 * 服务端下载还有个附带好处：几十 MB 直接落盘，不在 CEP 的渲染进程里
 * 堆一个大 ArrayBuffer。
 *
 * 代价是 Node 不走系统代理（它只认环境变量），而国内访问 GitHub 基本都要代理。
 * 所以这里要自己把代理找出来：环境变量 → 注册表（WinINet 设置）→ 直连。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";

import koffi from "koffi";

import { extractTo, readZip } from "./zip.js";

/* ------------------------------------------------------------------ 安装位置 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const FD_HOME = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "FontDeck") : "";
const FD_APP_DIR = FD_HOME ? path.join(FD_HOME, "app") : "";
const CEP_PANEL_DIR = process.env.APPDATA
  ? path.join(process.env.APPDATA, "Adobe", "CEP", "extensions", "com.fontdeck.panel")
  : "";

/**
 * 当前进程是不是跑在「安装版」里。
 *
 * 开发时服务是从源码目录起的，这种情况下写 current 会把用户的面板悄悄
 * 切到安装版，之后再也不读源码 —— 对开发是破坏性的。非安装目录直接拒绝。
 */
export function isInstalledCopy(): boolean {
  if (!FD_APP_DIR) return false;
  const root = path.resolve(ROOT).toLowerCase();
  const base = path.resolve(FD_APP_DIR).toLowerCase();
  return root.startsWith(base + path.sep);
}

export type Phase = "idle" | "downloading" | "installing" | "done" | "error";

export type UpdateState = {
  phase: Phase;
  version: string;
  received: number;
  total: number;
  /** 出错时的中文说明，直接给用户看 */
  error: string;
  appDir: string;
  panelUpdated: boolean;
  panelError: string;
  /** 走过去的是直连还是代理，排障用 */
  via: string;
  /** 包完整性：none = 调用方没给 sha256；sha256 = 已核对通过 */
  verified: "none" | "pending" | "sha256";
  startedAt: number;
};

const state: UpdateState = {
  phase: "idle",
  version: "",
  received: 0,
  total: 0,
  error: "",
  appDir: "",
  panelUpdated: false,
  panelError: "",
  via: "",
  verified: "none",
  startedAt: 0,
};

export function getUpdateState(): UpdateState {
  return { ...state };
}

export function isBusy(): boolean {
  return state.phase === "downloading" || state.phase === "installing";
}

/* ------------------------------------------------------------------ 下载地址校验 */

/**
 * 允许下载更新包的域名。
 *
 * 更新包解压出来就是「要跑的代码」（app/ 里有服务与 launcher），所以
 * 「从哪下」和「下到了什么」两件事都得收紧。以前 /api/update/install
 * 接受任意 https 地址：只要能让面板发一个请求，就能让它装上任意代码。
 *
 * 镜像 / 自建站不在这里隐式放开，必须在 data/update.json 里显式列：
 *   { "updateHosts": ["mirror.example.com"] }
 */
const DEFAULT_UPDATE_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "raw.githubusercontent.com",
];

function allowedUpdateHosts(): string[] {
  const hosts = [...DEFAULT_UPDATE_HOSTS];
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(ROOT, "data", "update.json"), "utf-8")
    );
    if (Array.isArray(cfg?.updateHosts)) {
      for (const h of cfg.updateHosts) {
        const s = String(h || "").trim().toLowerCase();
        if (s) hosts.push(s);
      }
    }
  } catch {
    /* 没配置就走默认 */
  }
  return hosts;
}

/** 每次重定向都要过一遍：攻击者可以拿一个白名单地址 302 到自己的服务器 */
export function checkDownloadUrl(raw: string): { ok: boolean; error?: string } {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    return { ok: false, error: "下载地址不是合法 URL" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, error: "下载地址必须是 https" };
  }
  if (u.username || u.password) {
    return { ok: false, error: "下载地址不能带账号密码" };
  }
  if (u.port && u.port !== "443") {
    return { ok: false, error: "下载地址端口不合法" };
  }
  const host = u.hostname.toLowerCase();
  if (!allowedUpdateHosts().includes(host)) {
    return {
      ok: false,
      error: `下载地址不在允许的域名内（${host}）`,
    };
  }
  return { ok: true };
}

function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const rs = fs.createReadStream(file);
    rs.on("data", (c) => hash.update(c));
    rs.on("error", reject);
    rs.on("end", () => resolve(hash.digest("hex")));
  });
}

/* ------------------------------------------------------------------ 代理 */

function normProxy(raw: string): string {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^[a-z]+:\/\//i.test(s)) s = "http://" + s;
  try {
    const u = new URL(s);
    if (!u.hostname) return "";
    return u.protocol + "//" + u.hostname + (u.port ? ":" + u.port : "");
  } catch {
    return "";
  }
}

/**
 * 从 WinINet 设置里读系统代理。
 *
 * 不用 reg.exe：这台机器（以及部分企业环境）直接封了它。走 koffi 调
 * advapi32 更稳，项目里读字体注册表已经是这个路子。
 */
function readRegistryProxy(): string {
  try {
    const advapi32 = koffi.load("advapi32.dll");

    const RegOpenKeyExW = advapi32.func(
      "long __stdcall RegOpenKeyExW(uintptr_t hKey, str16 lpSubKey, uint32_t ulOptions, uint32_t samDesired, _Out_ uintptr_t *phkResult)"
    );
    const RegQueryValueExW = advapi32.func(
      "long __stdcall RegQueryValueExW(uintptr_t hKey, str16 lpValueName, void *lpReserved, _Out_ uint32_t *lpType, _Out_ void *lpData, _Inout_ uint32_t *lpcbData)"
    );
    const RegCloseKey = advapi32.func("long __stdcall RegCloseKey(uintptr_t hKey)");

    const HKCU = 0x80000001n;
    const KEY_READ = 0x20019;
    const SUBKEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    const hKeyBuf = [0n];
    if (RegOpenKeyExW(HKCU, SUBKEY, 0, KEY_READ, hKeyBuf) !== 0) return "";
    const hKey = hKeyBuf[0];

    try {
      const readDword = (name: string): number => {
        const data = Buffer.alloc(4);
        const cb = [4];
        const typeOut = [0];
        if (RegQueryValueExW(hKey, name, null, typeOut, data, cb) !== 0) return 0;
        return data.readUInt32LE(0);
      };

      const readString = (name: string): string => {
        const data = Buffer.alloc(4096);
        const cb = [4096];
        const typeOut = [0];
        if (RegQueryValueExW(hKey, name, null, typeOut, data, cb) !== 0) return "";
        /* REG_SZ 是 UTF-16LE，末尾可能带 \0 */
        return data.subarray(0, cb[0]).toString("utf16le").replace(/\0+$/, "");
      };

      if (!readDword("ProxyEnable")) return "";

      const server = readString("ProxyServer");
      if (!server) return "";

      /* 可能是 "127.0.0.1:7890"，也可能是 "http=..;https=.." */
      if (server.indexOf("=") >= 0) {
        const parts = server.split(";");
        let httpsPart = "";
        let httpPart = "";
        for (const p of parts) {
          const eq = p.indexOf("=");
          if (eq < 0) continue;
          const k = p.slice(0, eq).trim().toLowerCase();
          const v = p.slice(eq + 1).trim();
          if (k === "https") httpsPart = v;
          else if (k === "http") httpPart = v;
        }
        return normProxy(httpsPart || httpPart);
      }
      return normProxy(server);
    } finally {
      try {
        RegCloseKey(hKey);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 读不到就当没有，直连兜底 */
    return "";
  }
}

function resolveProxy(): { url: string; source: string } {
  const env =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  if (env) return { url: normProxy(env), source: "env" };

  /* 明确要求不走代理时，尊重它 */
  if (process.env.FONTDECK_NO_PROXY === "1") return { url: "", source: "direct" };

  const reg = readRegistryProxy();
  if (reg) return { url: reg, source: "registry" };

  return { url: "", source: "direct" };
}

/* ------------------------------------------------------------------ HTTP */

/** 通过代理打通一条到目标主机的 TLS 隧道 */
function openTunnel(proxyUrl: string, host: string, port: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const req = http.request({
      host: p.hostname,
      port: p.port ? Number(p.port) : 80,
      method: "CONNECT",
      path: `${host}:${port}`,
      headers: { Host: `${host}:${port}` },
      timeout: 15000,
    });

    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error("代理拒绝连接（HTTP " + res.statusCode + "）"));
        return;
      }
      const t = tls.connect({ socket, servername: host }, () => resolve(t));
      t.on("error", reject);
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("连接代理超时"));
    });
    req.on("error", (e) => reject(new Error("连不上代理 " + p.host + "：" + e.message)));
    req.end();
  });
}

/** 复用一个已经建好的隧道的 Agent —— 一次下载只用一个连接，不做池化 */
class TunnelAgent extends https.Agent {
  private sock: tls.TLSSocket | null;
  constructor(sock: tls.TLSSocket) {
    super({ keepAlive: false, maxSockets: 1 });
    this.sock = sock;
  }
  createConnection(
    _opts: http.RequestOptions,
    cb?: (err: Error | null, stream: Duplex) => void
  ): Duplex | null {
    const s = this.sock;
    this.sock = null;
    // 正常路径 s 必有值且只取用一次（keepAlive:false / maxSockets:1）
    if (cb) cb(null, s as Duplex);
    return s;
  }
}

type Res = { stream: NodeJS.ReadableStream; status: number; headers: Record<string, any> };

function fetchStream(
  urlStr: string,
  proxyUrl: string,
  extraHeaders: Record<string, string> = {}
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === "https:";
    const port = u.port ? Number(u.port) : isHttps ? 443 : 80;

    const headers: Record<string, string> = {
      "User-Agent": "FontDeck-Updater",
      Accept: "*/*",
      ...extraHeaders,
    };

    const done = (res: http.IncomingMessage) => {
      resolve({ stream: res, status: res.statusCode ?? 0, headers: res.headers });
    };

    if (!isHttps) {
      /* 明文目标：让代理转发绝对 URL 即可，不用隧道 */
      const opts: any = {
        host: u.hostname,
        port,
        path: u.pathname + u.search,
        method: "GET",
        headers,
        timeout: 20000,
      };
      if (proxyUrl) {
        const p = new URL(proxyUrl);
        opts.host = p.hostname;
        opts.port = p.port ? Number(p.port) : 80;
        opts.path = urlStr;
        opts.headers = { ...headers, Host: u.host };
      }
      const req = http.request(opts, done);
      req.on("timeout", () => req.destroy(new Error("请求超时")));
      req.on("error", reject);
      req.end();
      return;
    }

    if (!proxyUrl) {
      const req = https.request(
        {
          host: u.hostname,
          port,
          path: u.pathname + u.search,
          method: "GET",
          headers,
          timeout: 20000,
        },
        done
      );
      req.on("timeout", () => req.destroy(new Error("请求超时")));
      req.on("error", reject);
      req.end();
      return;
    }

    openTunnel(proxyUrl, u.hostname, port)
      .then((sock) => {
        const req = https.request(
          {
            host: u.hostname,
            port,
            path: u.pathname + u.search,
            method: "GET",
            headers,
            agent: new TunnelAgent(sock),
            timeout: 20000,
          },
          done
        );
        req.on("timeout", () => req.destroy(new Error("请求超时")));
        req.on("error", reject);
        req.end();
      })
      .catch(reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 从 Content-Range: bytes 100-999/1000 里取总大小 */
function totalFromContentRange(v: any): number {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(v || ""));
  return m ? Number(m[1]) : 0;
}

/** 断点续传时先看上次落盘了多少字节 */
function partialSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** 下载一次（自动跟随重定向）；从 offset 字节处续传，服务端不支持 Range 就从头下 */
async function downloadOnce(
  url: string,
  dest: string,
  proxyUrl: string,
  resumeFrom: number
): Promise<void> {
  let current = url;
  let rangeStart = resumeFrom;

  for (let hop = 0; hop < 6; hop++) {
    /* 每一跳都校验域名：白名单地址 302 到别处同样要拦 */
    const verdict = checkDownloadUrl(current);
    if (!verdict.ok) throw new Error(verdict.error ?? "下载地址不合法");

    const headers: Record<string, string> = {};
    if (rangeStart > 0) headers.Range = `bytes=${rangeStart}-`;

    const res = await fetchStream(current, proxyUrl, headers);

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const next = new URL(String(res.headers.location), current).toString();
      (res.stream as any).resume?.();
      current = next;
      continue;
    }

    /* Range 起点对不上（本地残留比文件还大之类）：丢掉残留，从头下 */
    if (res.status === 416 && rangeStart > 0) {
      (res.stream as any).resume?.();
      rangeStart = 0;
      try {
        fs.rmSync(dest, { force: true });
      } catch {
        /* ignore */
      }
      continue;
    }

    if (res.status !== 200 && res.status !== 206) {
      (res.stream as any).resume?.();
      const err: any = new Error("下载失败，服务器返回 HTTP " + res.status);
      err.httpStatus = res.status;
      throw err;
    }

    const resuming = res.status === 206 && rangeStart > 0;
    if (res.status === 206) {
      const total = totalFromContentRange(res.headers["content-range"]);
      if (total) state.total = total;
    } else {
      /* 服务端忽略了 Range：这次返回的是完整文件，必须清空重写 */
      rangeStart = 0;
      const total = Number(res.headers["content-length"] || 0);
      if (total) state.total = total;
    }
    state.received = rangeStart;

    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(dest, { flags: resuming ? "a" : "w" });
      let received = rangeStart;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        out.destroy();
        reject(e);
      };

      res.stream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        state.received = received;
      });
      res.stream.on("error", (e: Error) => fail(e));
      res.stream.on("aborted", () => fail(new Error("下载连接中断")));
      out.on("error", (e) => fail(e));
      out.on("finish", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      res.stream.pipe(out);
    });

    /* 长度对不上说明传输被截断了：保留已下载部分，下一轮用 Range 续传 */
    if (state.total && state.received !== state.total) {
      throw new Error("下载不完整（" + state.received + " / " + state.total + " 字节）");
    }
    return;
  }

  throw new Error("重定向次数过多");
}

/**
 * 下载到文件，自动重试 + 断点续传。
 *
 * 国内直连 GitHub 时 github.com 和 release-assets.githubusercontent.com
 * 偶发 ECONNRESET / 连接超时（常见于连接刚建立就被重置，一个字节都没下到）。
 * 以前一次失败就直接报错，用户只能反复点重试；现在自动重试最多 5 次，
 * 中途断了就带 Range 从断点接着下，只有地址不合法或 401/403/404 才立即放弃。
 */
async function downloadToFile(url: string, dest: string, proxyUrl: string): Promise<void> {
  const MAX_ATTEMPTS = 5;
  let lastErr: any = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let offset = partialSize(dest);
    if (state.total && offset >= state.total) {
      /* 上一次其实已经下满了，只是收尾时出错；交给下面的 sha256 校验判断 */
      return;
    }
    try {
      await downloadOnce(url, dest, proxyUrl, offset);
      return;
    } catch (e: any) {
      lastErr = e;
      const msg = String(e?.message || e);
      const status = Number(e?.httpStatus || 0);
      const permanent =
        /下载地址不合法|下载地址不在允许|下载地址必须|版本|重定向次数/.test(msg) ||
        status === 401 ||
        status === 403 ||
        status === 404;
      if (permanent || attempt >= MAX_ATTEMPTS) break;

      /* 连接被重置/超时/断开都值得再试；退避 0.8s、1.6s、2.4s、3.2s */
      try {
        console.log(`[update] 下载失败（第 ${attempt}/${MAX_ATTEMPTS} 次）：${msg}，准备重试`);
      } catch {
        /* ignore */
      }
      await sleep(800 * attempt);
    }
  }

  const msg = String(lastErr?.message || lastErr || "未知错误");
  throw new Error(
    `下载更新包失败：${msg}。已自动重试 ${MAX_ATTEMPTS} 次，可点「手动下载」去官网下载页面。`
  );
}

/* ------------------------------------------------------------------ 安装 */

function applyPackage(zipPath: string, wantVersion: string) {
  const buf = fs.readFileSync(zipPath);
  const entries = readZip(buf);

  const verEntry = entries.find((e) => e.name === "VERSION" || e.name.endsWith("/VERSION"));
  if (!verEntry) throw new Error("更新包里没有 VERSION 文件，可能不是 FontDeck 的包");

  const prefix = verEntry.name === "VERSION" ? "" : verEntry.name.slice(0, -"VERSION".length);
  const ver = verEntry.data.toString("utf8").trim();

  if (wantVersion && ver !== wantVersion) {
    throw new Error("更新包版本是 " + ver + "，与请求的 " + wantVersion + " 不一致");
  }
  if (!/^\d+\.\d+\.\d+$/.test(ver)) throw new Error("版本号格式不合法: " + ver);

  /*
   * VERSION 和包内 package.json 的版本必须一致。
   * 单看 VERSION 是「包里自己写在最外层的一句话」，随手塞个包就能伪造；
   * 两份对不上基本可以判定不是正常发布产物。
   */
  const pkgEntry = entries.find((e) => e.name === prefix + "app/package.json");
  if (pkgEntry) {
    let pkgVer = "";
    try {
      pkgVer = String(JSON.parse(pkgEntry.data.toString("utf8")).version ?? "");
    } catch {
      /* 解析不了就交给下面的结构自检 */
    }
    if (pkgVer && pkgVer !== ver) {
      throw new Error(`更新包内版本不一致：VERSION 是 ${ver}，package.json 是 ${pkgVer}`);
    }
  }

  if (!entries.some((e) => e.name.startsWith(prefix + "app/"))) {
    throw new Error("更新包里没有 app 目录");
  }

  fs.mkdirSync(FD_APP_DIR, { recursive: true });

  /* 同名目录已存在时不覆盖：Windows 上改名/删除正在被使用的目录会失败 */
  let target = path.join(FD_APP_DIR, ver);
  if (fs.existsSync(target)) target = path.join(FD_APP_DIR, ver + "-r" + Date.now());

  const tmp = target + ".tmp";
  fs.rmSync(tmp, { recursive: true, force: true });

  /* 剥掉顶层 FontDeck-<ver>/ 和 app/ 两层，让 target 直接是应用根 */
  const files = extractTo(
    entries,
    tmp,
    (n) => n.startsWith(prefix + "app/"),
    prefix + "app/"
  );
  if (files === 0) throw new Error("更新包解压后没有任何文件");

  /* 结构自检：装出一个"返回成功但起不来"的版本，比装失败糟糕得多 */
  for (const rel of ["package.json", "launcher.pyw", "apps/service/src/main.ts"]) {
    if (!fs.existsSync(path.join(tmp, rel))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error("更新包结构不完整，缺少 " + rel);
    }
  }

  fs.renameSync(tmp, target);

  let panelUpdated = false;
  let panelError = "";
  if (entries.some((e) => e.name.startsWith(prefix + "panel/")) && CEP_PANEL_DIR) {
    try {
      fs.mkdirSync(CEP_PANEL_DIR, { recursive: true });
      extractTo(entries, CEP_PANEL_DIR, (n) => n.startsWith(prefix + "panel/"), prefix + "panel/");
      panelUpdated = true;
    } catch (e: any) {
      panelError = e?.message ?? String(e);
    }
  }

  const curFile = path.join(FD_HOME, "current");
  try {
    if (fs.existsSync(curFile)) {
      const old = fs.readFileSync(curFile, "utf8").trim();
      if (old && path.resolve(old) !== path.resolve(target)) {
        fs.writeFileSync(path.join(FD_HOME, "current.previous"), old + "\n", "utf8");
      }
    }
  } catch {
    /* 备份失败不影响装新版本 */
  }
  fs.writeFileSync(curFile, target + "\n", "utf8");

  return { version: ver, appDir: target, files, panelUpdated, panelError };
}

/* ------------------------------------------------------------------ 任务 */

/**
 * 启动一次更新：下载 → 校验 → 安装。
 *
 * 故意做成"后台跑 + 前端轮询"，而不是一个长连接的 POST：
 * 几百 MB 的请求体挂在 HTTP 上，任何一次网络抖动都会让前端分不清
 * "服务端还在下" 和 "已经卡死"。轮询能随时告诉用户进行到哪一步。
 */
export function startUpdate(
  version: string,
  url: string,
  expectSha256?: string
): UpdateState {
  if (isBusy()) return getUpdateState();

  state.phase = "downloading";
  state.version = version;
  state.received = 0;
  state.total = 0;
  state.error = "";
  state.appDir = "";
  state.panelUpdated = false;
  state.panelError = "";
  state.verified = expectSha256 ? "pending" : "none";
  state.startedAt = Date.now();

  const proxy = resolveProxy();
  state.via = proxy.url ? proxy.url.replace(/\/\/.*@/, "//") + " (" + proxy.source + ")" : "直连";

  const dlDir = path.join(FD_HOME, "downloads");
  const tmpZip = path.join(dlDir, "FontDeck-" + version + ".zip");

  (async () => {
    try {
      fs.mkdirSync(dlDir, { recursive: true });

      await downloadToFile(url, tmpZip, proxy.url);

      /*
       * 完整性校验。sha256 由前端从发布清单（GitHub Release 的 asset digest）
       * 带过来，服务端自己算一遍比对 —— 长度对得上不代表内容对得上，
       * 传输层被中间人换包、或者说 CDN 返回了别的文件，只有这一步能发现。
       */
      if (expectSha256) {
        const got = await fileSha256(tmpZip);
        if (got !== expectSha256) {
          throw new Error(
            `更新包校验不通过（sha256 期望 ${expectSha256.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`
          );
        }
        state.verified = "sha256";
      }

      state.phase = "installing";
      const out = applyPackage(tmpZip, version);

      state.appDir = out.appDir;
      state.panelUpdated = out.panelUpdated;
      state.panelError = out.panelError;
      state.phase = "done";

      /* 装完把包删掉，别在用户磁盘上留 40MB 垃圾 */
      try {
        fs.unlinkSync(tmpZip);
      } catch {
        /* ignore */
      }
    } catch (e: any) {
      state.phase = "error";
      state.error = e?.message ?? String(e);
      try {
        fs.unlinkSync(tmpZip);
      } catch {
        /* ignore */
      }
    }
  })();

  return getUpdateState();
}
