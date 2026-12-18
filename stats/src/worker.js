/*
 * FontDeck 匿名使用统计服务（Cloudflare Worker + D1）
 *
 * 路由：
 *   POST /v1/report     插件批量上报（header: x-fd-key）
 *   GET  /v1/summary    插件首页两个数字（header: x-fd-key 或 ?key=）
 *   GET  /admin?token=  统计看板页面
 *   GET  /admin/data    看板数据 JSON（?token=&days=30）
 *   GET  /admin/csv     导出 CSV（?token=&type=day|feature&days=30）
 *   GET  /health        探活
 *
 * 只存：随机 installId、事件名、日期、版本、系统。不存任何字体名/文档名/路径。
 */
import ADMIN_HTML from "./admin-html.js";

const JSON_TYPE = "application/json; charset=utf-8";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_TYPE, "cache-control": "no-store" },
  });
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function reportKeyOk(request, env, url) {
  const k = request.headers.get("x-fd-key") || (url ? url.searchParams.get("key") || "" : "");
  return safeEqual(k, env.REPORT_KEY);
}

function adminOk(request, env, url) {
  const t = url.searchParams.get("token") || request.headers.get("x-fd-admin") || "";
  return safeEqual(t, env.ADMIN_TOKEN);
}

/** 北京时间（UTC+8）的日期串 YYYY-MM-DD */
function dayOf(tsSec) {
  return new Date((tsSec + 8 * 3600) * 1000).toISOString().slice(0, 10);
}

/** 截至今天（北京时间）的最近 n 天日期数组，旧→新 */
function recentDays(n) {
  const today = dayOf(Math.floor(Date.now() / 1000));
  const base = Date.parse(today + "T00:00:00Z");
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    out.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  }
  return out;
}

function clampDays(raw) {
  const n = parseInt(String(raw ?? "30"), 10);
  if (!Number.isFinite(n)) return 30;
  return Math.max(1, Math.min(90, n));
}

const INSTALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

async function handleReport(request, env) {
  if (!reportKeyOk(request, env)) return json({ ok: false, error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400);
  }

  const installId = String(body?.installId ?? "").trim();
  if (!INSTALL_ID_RE.test(installId)) return json({ ok: false, error: "bad installId" }, 400);

  const version = String(body?.version ?? "").slice(0, 32);
  const os = String(body?.os ?? "").slice(0, 32);
  const arch = String(body?.arch ?? "").slice(0, 32);
  const rawEvents = Array.isArray(body?.events) ? body.events.slice(0, 200) : [];

  const now = Math.floor(Date.now() / 1000);
  const stmts = [];
  let accepted = 0;

  /* 设备心跳：每次上报都刷新 last_seen / version */
  stmts.push(
    env.DB.prepare(
      `INSERT INTO devices(install_id, first_seen, last_seen, version, os, arch)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(install_id) DO UPDATE SET
         last_seen = excluded.last_seen,
         version = excluded.version,
         os = excluded.os,
         arch = excluded.arch`
    ).bind(installId, now, now, version, os, arch)
  );

  for (const ev of rawEvents) {
    const id = String(ev?.id ?? "").trim();
    const name = String(ev?.name ?? "").trim();
    if (!EVENT_ID_RE.test(id) || !EVENT_NAME_RE.test(name)) continue;
    const rawDay = String(ev?.day ?? "");
    const day = DAY_RE.test(rawDay) ? rawDay : dayOf(now);
    const tsNum = Number(ev?.ts);
    const ts = Number.isFinite(tsNum) && tsNum > 0 ? Math.floor(tsNum) : now;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO events(id, install_id, name, day, ts, version)
         VALUES (?,?,?,?,?,?)`
      ).bind(id, installId, name, day, ts, version)
    );
    accepted++;
  }

  await env.DB.batch(stmts);
  return json({ ok: true, accepted });
}

async function handleSummary(request, env, url) {
  if (!reportKeyOk(request, env, url)) return json({ ok: false, error: "unauthorized" }, 401);

  const [devRows, useRows] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS c FROM devices"),
    env.DB.prepare("SELECT COUNT(*) AS c FROM events WHERE name <> 'app_open'"),
  ]);
  const devices = Number(devRows?.results?.[0]?.c ?? 0);
  const uses = Number(useRows?.results?.[0]?.c ?? 0);

  return new Response(JSON.stringify({ ok: true, devices, uses }), {
    headers: { "content-type": JSON_TYPE, "cache-control": "public, max-age=60" },
  });
}

async function queryData(env, days) {
  const dayList = recentDays(days);
  const start = dayList[0];
  const today = dayList[dayList.length - 1];

  const week = recentDays(7)[0];
  const month = recentDays(30)[0];

  const results = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS c FROM devices"),
    env.DB.prepare("SELECT COUNT(*) AS c FROM events WHERE name <> 'app_open'"),
    env.DB.prepare(
      `SELECT day,
              COUNT(DISTINCT install_id) AS dau,
              SUM(CASE WHEN name = 'app_open' THEN 0 ELSE 1 END) AS uses,
              SUM(CASE WHEN name = 'app_open' THEN 1 ELSE 0 END) AS opens
         FROM events WHERE day >= ? GROUP BY day ORDER BY day`
    ).bind(start),
    env.DB.prepare(
      `SELECT name, COUNT(*) AS n FROM events
        WHERE day >= ? AND name <> 'app_open' GROUP BY name ORDER BY n DESC`
    ).bind(start),
    env.DB.prepare(
      `SELECT COALESCE(version, '?') AS version, COUNT(*) AS devices
         FROM devices GROUP BY COALESCE(version, '?') ORDER BY devices DESC`
    ),
    env.DB.prepare(
      `SELECT install_id, first_seen, last_seen, version, os, arch
         FROM devices ORDER BY last_seen DESC LIMIT 100`
    ),
    env.DB.prepare("SELECT COUNT(DISTINCT install_id) AS c FROM events WHERE day >= ?").bind(week),
    env.DB.prepare("SELECT COUNT(DISTINCT install_id) AS c FROM events WHERE day >= ?").bind(month),
  ]);

  const totalDevices = Number(results[0]?.results?.[0]?.c ?? 0);
  const usesTotal = Number(results[1]?.results?.[0]?.c ?? 0);

  const dailyMap = {};
  for (const r of results[2]?.results ?? []) {
    dailyMap[r.day] = { dau: Number(r.dau) || 0, uses: Number(r.uses) || 0, opens: Number(r.opens) || 0 };
  }
  const daily = dayList.map((d) => ({
    day: d,
    dau: dailyMap[d]?.dau ?? 0,
    uses: dailyMap[d]?.uses ?? 0,
    opens: dailyMap[d]?.opens ?? 0,
  }));

  const features = (results[3]?.results ?? []).map((r) => ({ name: r.name, n: Number(r.n) || 0 }));
  const versions = (results[4]?.results ?? []).map((r) => ({
    version: r.version,
    devices: Number(r.devices) || 0,
  }));
  const devices = (results[5]?.results ?? []).map((r) => ({
    id: r.install_id,
    first: Number(r.first_seen) || 0,
    last: Number(r.last_seen) || 0,
    version: r.version || "",
    os: r.os || "",
    arch: r.arch || "",
  }));

  const t = daily.find((d) => d.day === today);

  return {
    ok: true,
    generatedAt: Date.now(),
    days,
    today,
    totals: {
      devices: totalDevices,
      usesTotal,
      usesToday: t?.uses ?? 0,
      dauToday: t?.dau ?? 0,
      active7: Number(results[6]?.results?.[0]?.c ?? 0),
      active30: Number(results[7]?.results?.[0]?.c ?? 0),
    },
    daily,
    features,
    versions,
    devices,
  };
}

async function handleAdminPage(request, env, url) {
  if (!adminOk(request, env, url)) {
    return new Response("401 需要正确的访问口令（?token=）", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new Response(ADMIN_HTML, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function handleAdminData(request, env, url) {
  if (!adminOk(request, env, url)) return json({ ok: false, error: "unauthorized" }, 401);
  const data = await queryData(env, clampDays(url.searchParams.get("days")));
  return json(data);
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function handleAdminCsv(request, env, url) {
  if (!adminOk(request, env, url)) return json({ ok: false, error: "unauthorized" }, 401);
  const type = url.searchParams.get("type") === "feature" ? "feature" : "day";
  const days = clampDays(url.searchParams.get("days"));
  const data = await queryData(env, days);

  let rows = [];
  if (type === "day") {
    rows.push(["日期", "活跃设备", "使用次数", "面板启动"].join(","));
    for (const d of data.daily) {
      rows.push([d.day, d.dau, d.uses, d.opens].map(csvCell).join(","));
    }
  } else {
    rows.push(["功能事件", "使用次数"].join(","));
    for (const f of data.features) rows.push([f.name, f.n].map(csvCell).join(","));
  }
  const csv = "\ufeff" + rows.join("\r\n") + "\r\n";
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="fontdeck-${type}-last${days}d.csv"`,
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (p === "/health") return json({ ok: true, time: Date.now() });
      if (p === "/v1/report" && request.method === "POST") return await handleReport(request, env);
      if (p === "/v1/summary" && request.method === "GET") return await handleSummary(request, env, url);
      if (p === "/admin") return await handleAdminPage(request, env, url);
      if (p === "/admin/data" && request.method === "GET") return await handleAdminData(request, env, url);
      if (p === "/admin/csv" && request.method === "GET") return await handleAdminCsv(request, env, url);
      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 500);
    }
  },
};