/* 由 src/admin.html 自动生成（node scripts/gen-admin-html.js），不要直接改这个文件 */
export default `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FontDeck · 使用统计</title>
<style>
  :root {
    --bg: #f4f5f9; --card: #ffffff; --ink: #17181c; --ink2: #5b5e6b; --faint: #8e93a3;
    --line: rgba(22, 22, 44, 0.08); --accent: #4f46e5; --accent-soft: rgba(79, 70, 229, 0.1);
    --ok: #1e8e3e; --warn: #d97706;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px 20px 40px; background: var(--bg); color: var(--ink);
    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1040px; margin: 0 auto; }
  header { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 22px; letter-spacing: -0.01em; }
  .sub { margin-top: 4px; font-size: 12px; color: var(--faint); }
  .tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .seg { display: inline-flex; background: #e9eaf2; border-radius: 9px; padding: 3px; }
  .seg button {
    border: 0; background: transparent; padding: 6px 12px; border-radius: 7px; cursor: pointer;
    font: inherit; font-size: 12.5px; color: var(--ink2);
  }
  .seg button.on { background: #fff; color: var(--accent); font-weight: 600; box-shadow: 0 1px 3px rgba(22,22,44,.12); }
  .btn {
    border: 1px solid var(--line); background: #fff; color: var(--ink); font: inherit; font-size: 12.5px;
    padding: 7px 12px; border-radius: 9px; cursor: pointer; text-decoration: none;
  }
  .btn:hover { border-color: rgba(79,70,229,.35); color: var(--accent); }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 14px; }
  .card {
    background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px 12px;
    box-shadow: 0 1px 2px rgba(22,22,44,.04), 0 10px 20px -14px rgba(22,22,44,.18);
  }
  .card .k { font-size: 12px; color: var(--ink2); }
  .card .v { font-size: 30px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .card .s { margin-top: 3px; font-size: 11px; color: var(--faint); }
  .card.hi .v { color: var(--accent); }
  .panel {
    background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px;
    margin-bottom: 14px; box-shadow: 0 1px 2px rgba(22,22,44,.04), 0 10px 20px -14px rgba(22,22,44,.18);
  }
  .panel h2 { margin: 0 0 10px; font-size: 14px; display: flex; align-items: baseline; gap: 10px; }
  .panel h2 small { font-weight: 400; font-size: 11.5px; color: var(--faint); }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .two .panel { margin-bottom: 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th { text-align: left; font-weight: 500; color: var(--faint); font-size: 11.5px; padding: 4px 0 6px; border-bottom: 1px solid var(--line); }
  td { padding: 7px 0; border-bottom: 1px solid var(--line); vertical-align: middle; }
  tr:last-child td { border-bottom: 0; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .bar-track { height: 6px; border-radius: 999px; background: rgba(22,22,44,.07); overflow: hidden; min-width: 70px; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--accent); }
  .muted { color: var(--faint); }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; }
  #chart svg { display: block; width: 100%; height: auto; }
  .empty { padding: 26px 0; text-align: center; color: var(--faint); font-size: 12.5px; }
  .err { padding: 12px 14px; border-radius: 10px; background: #fdecec; color: #b3261e; font-size: 13px; margin-bottom: 14px; display: none; }
  .scroll { overflow-x: auto; }
  @media (max-width: 820px) {
    .cards { grid-template-columns: repeat(2, 1fr); }
    .two { grid-template-columns: 1fr; }
    .two .panel { margin-bottom: 0; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>FontDeck · 使用统计</h1>
      <div class="sub" id="sub">加载中…</div>
    </div>
    <div class="tools">
      <div class="seg" id="seg">
        <button data-days="7">7 天</button>
        <button data-days="30" class="on">30 天</button>
        <button data-days="90">90 天</button>
      </div>
      <button class="btn" id="refresh">刷新</button>
      <a class="btn" id="csvDay" href="#">导出按天 CSV</a>
      <a class="btn" id="csvFeat" href="#">导出功能 CSV</a>
    </div>
  </header>

  <div class="err" id="err"></div>

  <section class="cards">
    <div class="card hi"><div class="k">累计安装设备</div><div class="v" id="cDevices">–</div><div class="s">按匿名设备 ID 去重</div></div>
    <div class="card"><div class="k">今日活跃设备</div><div class="v" id="cDau">–</div><div class="s" id="cDauSub">&nbsp;</div></div>
    <div class="card"><div class="k">今日使用次数</div><div class="v" id="cUsesToday">–</div><div class="s" id="cUsesSub">&nbsp;</div></div>
    <div class="card"><div class="k">近 7 日活跃设备</div><div class="v" id="cActive7">–</div><div class="s" id="cActive30">&nbsp;</div></div>
  </section>

  <section class="panel">
    <h2>每日趋势 <small>柱 = 使用次数 · 折线 = 活跃设备</small></h2>
    <div id="chart"><div class="empty">加载中…</div></div>
  </section>

  <div class="two">
    <section class="panel">
      <h2>功能使用分布 <small id="featSub">所选区间内</small></h2>
      <div class="scroll"><table id="featTable"></table></div>
    </section>
    <section class="panel">
      <h2>版本分布 <small>按设备数</small></h2>
      <div class="scroll"><table id="verTable"></table></div>
    </section>
  </div>

  <section class="panel">
    <h2>最近活跃设备 <small>最近上报在前，最多 100 台</small></h2>
    <div class="scroll"><table id="devTable"></table></div>
  </section>
</div>

<script>
(function () {
  var qs = new URLSearchParams(location.search);
  var token = qs.get("token") || "";
  var days = 30;

  var LABELS = {
    apply_font: "应用字体到选区",
    install_font: "安装字体",
    uninstall_font: "卸载字体",
    recover_scan: "恢复转曲 · 识别",
    recover_apply: "恢复转曲 · 应用",
    fix_scan: "字体找回 · 扫描",
    fix_download: "字体找回 · 下载补齐",
    fix_similar: "字体找回 · 换近似字体",
    app_open: "面板启动（不计入使用）"
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtNum(n) { return Number(n || 0).toLocaleString("zh-CN"); }
  function fmtTime(sec) {
    if (!sec) return "–";
    var d = new Date(sec * 1000);
    function p(x) { return x < 10 ? "0" + x : "" + x; }
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function ago(sec) {
    if (!sec) return "";
    var s = Math.floor(Date.now() / 1000) - sec;
    if (s < 60) return "刚刚";
    if (s < 3600) return Math.floor(s / 60) + " 分钟前";
    if (s < 86400) return Math.floor(s / 3600) + " 小时前";
    return Math.floor(s / 86400) + " 天前";
  }

  function showErr(msg) {
    var el = $("err");
    if (!msg) { el.style.display = "none"; return; }
    el.textContent = msg;
    el.style.display = "block";
  }

  function renderCards(d) {
    var t = d.totals || {};
    $("cDevices").textContent = fmtNum(t.devices);
    $("cDau").textContent = fmtNum(t.dauToday);
    $("cDauSub").textContent = "今日活跃 / 统计日 " + d.today;
    $("cUsesToday").textContent = fmtNum(t.usesToday);
    $("cUsesSub").textContent = "累计使用 " + fmtNum(t.usesTotal) + " 次";
    $("cActive7").textContent = fmtNum(t.active7);
    $("cActive30").textContent = "近 30 日活跃 " + fmtNum(t.active30) + " 台";
  }

  function renderChart(daily) {
    var host = $("chart");
    if (!daily || !daily.length) { host.innerHTML = '<div class="empty">暂无数据</div>'; return; }
    var W = 760, H = 250, PL = 42, PR = 16, PT = 14, PB = 28;
    var plotW = W - PL - PR, plotH = H - PT - PB;
    var n = daily.length;
    var maxU = 1, maxD = 1;
    for (var i = 0; i < n; i++) {
      if (daily[i].uses > maxU) maxU = daily[i].uses;
      if (daily[i].dau > maxD) maxD = daily[i].dau;
    }
    /* 纵轴取 3 的倍数，刻度才是整数且等距 */
    maxU = Math.max(3, Math.ceil(maxU / 3) * 3);
    maxD = Math.max(3, Math.ceil(maxD / 3) * 3);
    var slot = plotW / n;
    var barW = Math.max(3, Math.min(26, slot * 0.6));
    var s = "";
    s += '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="每日使用次数与活跃设备趋势">';
    /* 网格线 + 左轴刻度（使用次数） */
    for (var g = 0; g <= 3; g++) {
      var gy = PT + plotH - (plotH * g) / 3;
      var gv = Math.round((maxU * g) / 3);
      s += '<line x1="' + PL + '" y1="' + gy + '" x2="' + (W - PR) + '" y2="' + gy + '" stroke="rgba(22,22,44,.08)" stroke-width="1"/>';
      s += '<text x="' + (PL - 6) + '" y="' + (gy + 4) + '" text-anchor="end" font-size="10" fill="#8e93a3">' + gv + '</text>';
    }
    /* 柱：使用次数 */
    for (i = 0; i < n; i++) {
      var it = daily[i];
      var h = maxU > 0 ? (it.uses / maxU) * plotH : 0;
      var x = PL + i * slot + (slot - barW) / 2;
      var y = PT + plotH - h;
      s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(0, h).toFixed(1) +
        '" rx="2" fill="' + (it.uses > 0 ? "#6366f1" : "rgba(22,22,44,.06)") + '"><title>' + it.day + ' · 使用 ' + it.uses + ' 次 · 活跃 ' + it.dau + ' 台</title></rect>';
    }
    /* 折线：活跃设备（右轴比例，最大与左轴共用高度） */
    var pts = [];
    for (i = 0; i < n; i++) {
      var cx = PL + i * slot + slot / 2;
      var cy = PT + plotH - (daily[i].dau / maxD) * plotH;
      pts.push(cx.toFixed(1) + "," + cy.toFixed(1));
    }
    s += '<polyline fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" points="' + pts.join(" ") + '"/>';
    for (i = 0; i < n; i++) {
      var cx2 = PL + i * slot + slot / 2;
      var cy2 = PT + plotH - (daily[i].dau / maxD) * plotH;
      s += '<circle cx="' + cx2.toFixed(1) + '" cy="' + cy2.toFixed(1) + '" r="' + (n > 45 ? 1.6 : 2.6) + '" fill="#fff" stroke="#f59e0b" stroke-width="1.6"><title>' + daily[i].day + ' · 活跃 ' + daily[i].dau + ' 台</title></circle>';
    }
    /* X 轴日期 */
    var step = Math.max(1, Math.ceil(n / 10));
    for (i = 0; i < n; i++) {
      if (i % step !== 0 && i !== n - 1) continue;
      var lx = PL + i * slot + slot / 2;
      s += '<text x="' + lx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="#8e93a3">' + daily[i].day.slice(5) + '</text>';
    }
    s += '</svg>';
    host.innerHTML = s;
  }

  function renderFeatures(features) {
    var rows = features || [];
    var total = 0;
    for (var i = 0; i < rows.length; i++) total += rows[i].n;
    if (!rows.length) { $("featTable").innerHTML = '<tr><td class="empty">区间内没有功能使用记录</td></tr>'; return; }
    var html = '<tr><th>功能</th><th class="num">次数</th><th class="num" style="width:34%">占比</th></tr>';
    for (i = 0; i < rows.length; i++) {
      var f = rows[i];
      var pct = total ? Math.round((f.n / total) * 1000) / 10 : 0;
      html += '<tr><td>' + esc(LABELS[f.name] || f.name) + '</td>' +
        '<td class="num">' + fmtNum(f.n) + '</td>' +
        '<td><div style="display:flex;align-items:center;gap:8px"><div class="bar-track" style="flex:1"><div class="bar-fill" style="width:' + pct + '%"></div></div><span class="num" style="width:46px;text-align:right">' + pct + '%</span></div></td></tr>';
    }
    $("featTable").innerHTML = html;
    $("featSub").textContent = "所选区间内 · 共 " + fmtNum(total) + " 次";
  }

  function renderVersions(versions) {
    var rows = versions || [];
    if (!rows.length) { $("verTable").innerHTML = '<tr><td class="empty">暂无设备</td></tr>'; return; }
    var total = 0;
    for (var i = 0; i < rows.length; i++) total += rows[i].devices;
    var html = '<tr><th>版本</th><th class="num">设备数</th><th class="num" style="width:34%">占比</th></tr>';
    for (i = 0; i < rows.length; i++) {
      var v = rows[i];
      var pct = total ? Math.round((v.devices / total) * 1000) / 10 : 0;
      html += '<tr><td class="mono">' + esc(v.version) + '</td>' +
        '<td class="num">' + fmtNum(v.devices) + '</td>' +
        '<td><div style="display:flex;align-items:center;gap:8px"><div class="bar-track" style="flex:1"><div class="bar-fill" style="width:' + pct + '%;background:#10b981"></div></div><span class="num" style="width:46px;text-align:right">' + pct + '%</span></div></td></tr>';
    }
    $("verTable").innerHTML = html;
  }

  function renderDevices(devices) {
    var rows = devices || [];
    if (!rows.length) { $("devTable").innerHTML = '<tr><td class="empty">暂无设备上报</td></tr>'; return; }
    var html = '<tr><th>设备 ID</th><th>版本</th><th>系统</th><th>最近上报</th><th>首次出现</th></tr>';
    for (var i = 0; i < rows.length; i++) {
      var d = rows[i];
      html += '<tr><td class="mono">' + esc(d.id.slice(0, 8)) + '…</td>' +
        '<td class="mono">' + esc(d.version || "–") + '</td>' +
        '<td>' + esc((d.os || "–") + (d.arch ? " / " + d.arch : "")) + '</td>' +
        '<td>' + esc(fmtTime(d.last)) + ' <span class="muted">(' + esc(ago(d.last)) + ')</span></td>' +
        '<td>' + esc(fmtTime(d.first)) + '</td></tr>';
    }
    $("devTable").innerHTML = html;
  }

  function load() {
    showErr("");
    var url = "/admin/data?days=" + days + "&token=" + encodeURIComponent(token);
    fetch(url).then(function (r) {
      if (r.status === 401) throw new Error("访问口令不对（URL 里的 token=）");
      return r.json();
    }).then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.error) || "加载失败");
      $("sub").textContent = "更新于 " + new Date(d.generatedAt).toLocaleString("zh-CN") + " · 统计日 " + d.today;
      renderCards(d);
      renderChart(d.daily);
      renderFeatures(d.features);
      renderVersions(d.versions);
      renderDevices(d.devices);
      $("csvDay").href = "/admin/csv?token=" + encodeURIComponent(token) + "&type=day&days=" + days;
      $("csvFeat").href = "/admin/csv?token=" + encodeURIComponent(token) + "&type=feature&days=" + days;
    }).catch(function (e) {
      showErr("加载失败：" + (e && e.message ? e.message : e));
    });
  }

  $("seg").addEventListener("click", function (e) {
    var b = e.target.closest ? e.target.closest("button[data-days]") : null;
    if (!b) return;
    days = parseInt(b.getAttribute("data-days"), 10) || 30;
    var all = $("seg").querySelectorAll("button");
    for (var i = 0; i < all.length; i++) all[i].classList.toggle("on", all[i] === b);
    load();
  });
  $("refresh").addEventListener("click", load);
  load();
})();
</script>
</body>
</html>`;
