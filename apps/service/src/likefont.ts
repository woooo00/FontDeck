/**
 * 识字体网（LikeFont）在线识字体客户端。
 *
 * 免费网页版没有公开接口，这里用服务端直接模拟网页上传 + 「手动拼字」提交：
 *   1. GET 首页拿到反爬 Cookie（首次 302 + meta refresh，带 Cookie 再请求一次）
 *   2. POST /upload/identify/ 上传首个代表字裁剪图，拿到 sign 和识别记录 id
 *   3. POST /community/<id>/identify/ 进入识别页（把 sign 绑定到当前会话）
 *   4. POST 同一地址提交 graphs（每字一张裁剪图 + 对应文字），拿回候选字体
 *
 * 关键：网页上的「自动识别」要求登录；「手动拼字」游客可用。FontDeck 已经
 * 在本地切好了每个字，直接把字图和文字按手动模式提交即可，无需浏览器、无需登录，
 * 也无需先让用户去网页上拼字。上传时 community=0，不发布到识字体社区。
 */
import path from "node:path";

const BASE = "https://www.likefont.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export interface LikeFontFont {
  title: string;
  version: string;
  ratio: number;
  license: string;
}

export interface LikeFontResult {
  ok: true;
  glyphs: string[];
  fonts: LikeFontFont[];
}

type CookieJar = Map<string, string>;

function saveCookies(jar: CookieJar, res: Response) {
  let list: string[] = [];
  const anyH = res.headers as any;
  if (typeof anyH.getSetCookie === "function") list = anyH.getSetCookie();
  else {
    const raw = res.headers.get("set-cookie") || "";
    if (raw) list = raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
  }
  for (const sc of list) {
    const kv = String(sc).split(";")[0];
    const idx = kv.indexOf("=");
    if (idx > 0) jar.set(kv.slice(0, idx), kv);
  }
}

async function lfFetch(
  jar: CookieJar,
  url: string,
  opts: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "user-agent": UA,
    referer: BASE + "/",
    ...(opts.headers as Record<string, string> | undefined),
  };
  if (jar.size) headers.cookie = [...jar.values()].join("; ");
  const timeoutMs = opts.timeoutMs ?? 15000;
  const r = await fetch(url, {
    ...opts,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  saveCookies(jar, r);
  return r;
}

/** 失败原因不暴露给用户看细节，但会带出来便于日志排查 */
class LikeFontError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function explainError(e: any): string {
  const msg = String(e?.message || e || "");
  if (e?.name === "TimeoutError" || /timeout|aborted/i.test(msg)) {
    return "识字体网响应超时，稍后再试";
  }
  if (e?.code && typeof e.code === "string") return msg;
  if (/fetch failed|ENOTFOUND|ECONN|socket/i.test(msg)) {
    return "连不上识字体网（检查网络后重试）";
  }
  return msg || "在线识字体失败";
}

/** 单个识别结果缓存：同一张图 + 同一批字重复调用不重复打第三方 */
const cache = new Map<string, { at: number; value: LikeFontResult }>();
const CACHE_MS = 15 * 60 * 1000;

export async function identifyByLikeFont(opts: {
  pngPath?: string;
  glyphs: Array<{ text: string; dataUrl: string }>;
}): Promise<LikeFontResult> {
  const { pngPath, glyphs } = opts;
  if (!glyphs.length) {
    throw new LikeFontError("no-glyphs", "没有可提交的单字切片");
  }
  const glyphTexts = glyphs.map((g) => g.text);
  const cacheKey =
    (pngPath ? path.resolve(pngPath) : "glyphs") + "|" + glyphTexts.join("");
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const jar: CookieJar = new Map();
  try {
    /* 1. 过首页反爬：第一次通常 302 + meta refresh，带 Cookie 再请求一次 */
    let homeOk = false;
    for (let i = 0; i < 3; i++) {
      const r = await lfFetch(jar, BASE + "/", { timeoutMs: 12000 });
      const txt = await r.text();
      if (r.status === 200 && txt.length > 5000) {
        homeOk = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 350));
    }
    if (!homeOk) throw new LikeFontError("home", "识字体网首页没有正常返回，稍后再试");

    /*
     * 上传用第一张代表字裁剪图，不传整张渲染图：
     * 1) 识字体网限制上传图宽高必须在 30~3000px、长宽比不超过 32 倍，
     *    长行渲染图（如 4944×576）会直接返回 422「图片高和宽只能在30px到3000px之间」；
     * 2) 单个字图本来就符合限制，同时只把「最多 4 个代表字」交给第三方，
     *    比把整行渲染图传出去更克制。
     */
    const firstUrl = String(glyphs[0]?.dataUrl || "");
    const comma = firstUrl.indexOf(",");
    if (!firstUrl.startsWith("data:image/") || comma < 0) {
      throw new LikeFontError("bad-glyph", "单字裁剪图格式异常");
    }
    const imgBuf = Buffer.from(firstUrl.slice(comma + 1), "base64");
    if (imgBuf.length < 64) {
      throw new LikeFontError("bad-glyph", "单字裁剪图内容为空");
    }
    const fileName = "fontdeck-glyph.png";
    const guid = String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
    const fd = new FormData();
    fd.append("brand", "0");
    fd.append("guid", guid);
    fd.append("id", "WU_FILE_0");
    fd.append("name", fileName);
    fd.append("type", "image/png");
    fd.append("lastModifiedDate", new Date().toString());
    fd.append("size", String(imgBuf.length));
    fd.append("community", "0");
    fd.append("time", String(Date.now()).slice(5));
    fd.append(
      "file",
      new Blob([imgBuf], { type: "image/png" }),
      fileName
    );

    /* 2. 上传首个代表字裁剪图换取 sign + 识别记录 id */
    const upRes = await lfFetch(jar, BASE + "/upload/identify/", {
      method: "POST",
      body: fd,
      headers: { origin: BASE },
      timeoutMs: 15000,
    });
    const upTxt = await upRes.text();
    let upJson: any = null;
    try {
      upJson = JSON.parse(upTxt);
    } catch {}
    if (
      !upRes.ok ||
      !upJson ||
      upJson.code !== 200 ||
      !upJson.data?.sign ||
      upJson.data?.id == null
    ) {
      const detail = String(upJson?.message ?? "").trim().slice(0, 80);
      throw new LikeFontError(
        "upload",
        detail
          ? `识字体网没有接收图片：${detail}`
          : "识字体网没有接收图片（可能页面改版或临时限流），稍后再试"
      );
    }
    const sign = String(upJson.data.sign);
    const id = String(upJson.data.id);
    const pageUrl = `${BASE}/community/${id}/identify/`;

    /* 3. 进入识别页，把 sign 绑定到当前会话（偶发 403/302，同会话重试两次） */
    let pageRes: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      pageRes = await lfFetch(jar, pageUrl, {
        method: "POST",
        body: new URLSearchParams({ community: "0", sign }),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE,
        },
        timeoutMs: 15000,
      });
      const pageTxt = await pageRes.text();
      if (pageRes.ok && pageTxt.length > 1000) break;
      pageRes = null;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    if (!pageRes) {
      throw new LikeFontError("page", "识字体网识别页打不开，稍后再试");
    }

    /* 4. 手动拼字模式提交每个字的裁剪图与对应文字 */
    const p = new URLSearchParams();
    p.append("data[adjust][change][0][angle]", "0");
    p.append("data[adjust][change][0][slope]", "0");
    p.append("data[adjust][change][0][flip]", "0");
    p.append("data[adjust][threshold]", "125");
    p.append("data[adjust][reverse]", "false");
    p.append("data[adjust][noise]", "3");
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      p.append(`data[indexes][${i}]`, String(i));
      p.append(`data[graphs][${i}][image]`, g.dataUrl);
      p.append(`data[graphs][${i}][merge][0]`, String(i));
      p.append(`data[graphs][${i}][text]`, g.text);
      p.append(`data[graphs][${i}][key]`, String(i));
    }
    p.append("data[mode]", "2");
    p.append("sign", sign);
    p.append("source", BASE + "/");

    const res = await lfFetch(jar, pageUrl, {
      method: "POST",
      body: p,
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        origin: BASE,
        referer: pageUrl,
      },
      timeoutMs: 20000,
    });
    const txt = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(txt);
    } catch {}
    if (!res.ok || !data) {
      throw new LikeFontError("identify", "识字体网返回异常，稍后再试");
    }
    if (data.code === 444) {
      throw new LikeFontError(
        "auto-fail",
        "识字体网没认出这些字，可点「去字体找回」手动搜"
      );
    }
    if (data.code !== 200) {
      throw new LikeFontError(
        "identify",
        data.message ? `识字体网：${data.message}` : "识字体网没有返回识别结果"
      );
    }
    const rawFonts = Array.isArray(data.data?.fonts) ? data.data.fonts : [];
    const seen = new Set<string>();
    const fonts: LikeFontFont[] = [];
    for (const f of rawFonts) {
      const title = String(f?.title ?? "").trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      /* 识字体的 version 字段常塞网址/QQ/广告；只在短且干净时展示 */
      let version = String(f?.version ?? "").trim();
      if (version.length > 24 || /https?:\/\/|www\.|QQ|@|tel|Wechat|Mail/i.test(version)) {
        version = "";
      }
      fonts.push({
        title,
        version,
        ratio: Number(f?.ratio ?? 0),
        license: String(f?.license ?? "").trim().slice(0, 16),
      });
      if (fonts.length >= 12) break;
    }
    if (!fonts.length) {
      throw new LikeFontError(
        "empty",
        "识字体网没找到匹配字体，可点「去字体找回」手动搜"
      );
    }
    const result: LikeFontResult = { ok: true, glyphs: glyphTexts, fonts };
    cache.set(cacheKey, { at: Date.now(), value: result });
    if (cache.size > 30) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    return result;
  } catch (e: any) {
    if (e instanceof LikeFontError) throw e;
    throw new LikeFontError("network", explainError(e));
  }
}