/*
 * FontDeck 更新检查与安装。
 *
 * 一种入口：弹卡片 → 点「立即更新」→ 面板自己下载、自己装 → 提示重开 Illustrator。
 * 不再往浏览器扔链接，因为那等于把「下载 → 解压 → 放对位置 → 改指针」
 * 整套活儿丢给用户，其中任何一步做错都会得到一个"更新了但没生效"的面板。
 *
 * 分工是刻意的：
 *   下载在前端 —— CEP 的 Chromium 走系统代理，而本地 Node 不走。
 *                 国内「浏览器能开 GitHub、Node 直连超时」是常态。
 *   保存在服务端 —— 解压、校验、写指针都要碰文件系统，浏览器做不到。
 * 两者之间是本机回环，几十 MB 秒级。
 */
(function () {
  "use strict";

  var CHECK_INTERVAL = 60 * 60 * 1000;      /* 1 小时：面板一直开着时的后台复查 */
  /*
   * 两次检查之间的最短间隔。
   *
   * 这里原来是直接拿 CHECK_INTERVAL 当节流：结果是**发版后最多要等 6 小时**
   * 才会提示，而且时间戳存在 localStorage 里，用户重开面板、重开 Illustrator
   * 都不会重查 —— 实测就踩到了：12:05 装好查过一次（当时最新就是 1.1.2），
   * 12:10 发了 1.1.3，那边一直没有任何反应，要等到 18:05。
   * 现在改成「每次打开面板都查一次」，5 分钟内的重复打开不重复打接口。
   */
  var MIN_GAP = 5 * 60 * 1000;
  var FIRST_DELAY = 8000;                   /* 启动后 8 秒：等首屏扫描先跑完 */
  var TIMEOUT = 8000;                       /* 只用于查版本，下载另算 */
  var DOWNLOAD_TIMEOUT = 10 * 60 * 1000;
  /* 自动更新失败时的兜底入口：直接打开官网下载页，不让用户自己找 GitHub */
  var OFFICIAL_DOWNLOAD_URL = "https://fontdeck-site.pages.dev/download";
  var K_CHECKED = "fontdeck.update.checkedAt";
  var K_SKIP = "fontdeck.update.skip";

  var card = null;
  var running = false;
  /** 待安装的更新信息。用户点「稍后」后靠它把弹窗重新叫出来 */
  var pendingInfo = null;

  /* ---------------------------------------------------------------- 版本比较 */

  function parseVer(s) {
    return String(s || "")
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map(function (x) {
        return parseInt(x, 10) || 0;
      });
  }

  /** >0 表示 a 比 b 新 */
  function cmpVer(a, b) {
    var x = parseVer(a);
    var y = parseVer(b);
    for (var i = 0; i < 3; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    }
    return 0;
  }

  /* ---------------------------------------------------------------- 存储 */

  function ls(key, val) {
    try {
      if (val === undefined) return localStorage.getItem(key);
      if (val === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(val));
    } catch (e) {
      /* CEP 里 localStorage 被策略关掉时不该影响主流程 */
    }
    return null;
  }

  /* ---------------------------------------------------------------- 工具 */

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  /** Release 说明里塞满 markdown 标记，直接显示很难看；只留文字和换行。
   *  markdown 的标题行单独打上 \u0001 前缀，渲染时才能还原成加粗小标题 ——
   *  否则「本次更新」和「已知问题」会跟正文糊成一片。 */
  function plainNotes(body) {
    return String(body || "")
      .replace(/^#{1,6}[ \t]*(.+)$/gm, "\u0001$1")
      .replace(/\*\*|__|`/g, "")
      .replace(/^\s*[-*+]\s+/gm, "· ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\r/g, "")
      .trim();
  }

  /** 把 plainNotes 的结果转成安全的 HTML：标题行加粗，其余原样转义 */
  function notesHtml(notes) {
    return String(notes)
      .split("\n")
      .map(function (line) {
        var isHeading = line.charAt(0) === "\u0001";
        if (isHeading) line = line.slice(1);
        return isHeading ? "<b>" + esc(line) + "</b>" : esc(line);
      })
      .join("\n");
  }

  function mb(n) {
    return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  }

  /* ---------------------------------------------------------------- 顶栏状态 */

  var verEl = null;
  var pillEl = null;

  /**
   * 拿胶囊元素，顺手把点击绑上。
   *
   * 绑定必须集中在这里，不能只写在 showPill 里：卡片一出现就会调 hidePill()
   * 把它取出来，之后再 showPill 时 `if (!pillEl)` 已经是 false，事件永远绑不上 ——
   * 表现就是胶囊显示正常、点了没反应。
   */
  function ensurePill() {
    if (pillEl) return pillEl;
    pillEl = document.getElementById("updPill");
    if (pillEl) {
      pillEl.title = "有新版本可用，点这里查看";
      pillEl.addEventListener("click", function () {
        /* 卡片还在就不重复开；已经关掉了就把同一份信息重新摆出来 */
        if (pendingInfo && !card) show(pendingInfo);
      });
    }
    return pillEl;
  }

  /** 卡片关掉之后用什么方式让用户知道「还有更新没装」——就是这个小胶囊 */
  function showPill() {
    var el = ensurePill();
    if (el) el.hidden = false;
  }

  function hidePill() {
    var el = ensurePill();
    if (el) el.hidden = true;
  }

  /** 品牌名后面的版本号，取自服务端实际在跑的版本，不是写死的 */
  function setVersion(v) {
    if (!v) return;
    if (!verEl) verEl = document.getElementById("appVer");
    if (!verEl) return;
    verEl.textContent = "v" + v;
    /*
     * 版本号兼作「检查更新」入口：点了立刻查一次（忽略节流）。
     * 那台机器上「没有任何反应」时，用户至少有一个能主动试的地方。
     */
    if (!verEl.__fdBound) {
      verEl.__fdBound = true;
      verEl.style.cursor = "pointer";
      verEl.addEventListener("click", function () {
        check(true);
      });
    }
    if (!verEl.title) verEl.title = "当前运行版本 " + v + "（点这里检查更新）";
    verEl.hidden = false;
  }

  /**
   * 把「更新检查的结果」表达出来。
   *
   * 检查失败以前完全静默（只在控制台留一行），于是「已经是最新版」和
   * 「根本连不上 GitHub」在界面上长得一模一样 —— 用户只能来问「为什么没反应」。
   * 现在失败会在版本号后面点一个小黄点，悬停能看原因，点一下重试。
   */
  function setCheckState(failed, msg) {
    if (!verEl) verEl = document.getElementById("appVer");
    if (!verEl) return;
    if (failed) {
      verEl.classList.add("is-stale");
      verEl.title = "更新检查失败：" + msg + "（点这里重试）";
    } else {
      verEl.classList.remove("is-stale");
      var v = String(verEl.textContent || "").replace(/^v/, "");
      verEl.title = "当前运行版本 " + v + "（点这里检查更新）";
    }
  }

  /* ---------------------------------------------------------------- 卡片 */

  /**
   * 关闭卡片。
   *
   * reason 决定要不要留一个"有更新"胶囊：
   *   later —— 这次先不看，但更新还在，顶栏给个入口
   *   skip  —— 跳过这个版本，不再提
   *   done  —— 装着装着关掉（理论上被 lock 挡住），不留胶囊
   */
  function close(reason) {
    if (!card) return;
    card.className = "upd-card";
    var el = card;
    card = null;
    setTimeout(function () {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 220);

    if (reason === "later" && pendingInfo) showPill();
  }

  function show(info) {
    if (card) return;

    /* 弹窗都出来了，胶囊就别再占位置 */
    hidePill();

    /* 日志不截断：用户要判断「这个版本值不值得现在装」，看半截说明等于没看。
       超长用滚动区装，不撑大卡片。 */
    var notes = plainNotes(info.body);

    var el = document.createElement("div");
    el.className = "upd-card";
    el.innerHTML =
      '<div class="upd-head">' +
      '<span class="upd-badge">更新</span>' +
      '<span class="upd-title">新版本 ' + esc(info.latest) + "</span>" +
      '<button class="upd-x" type="button" aria-label="稍后">×</button>' +
      "</div>" +
      (info.date ? '<div class="upd-date">发布于 ' + esc(info.date) + "</div>" : "") +
      (notes
        ? '<div class="upd-log">' +
          '<div class="upd-log-h">更新日志</div>' +
          '<div class="upd-log-b">' + notesHtml(notes) + "</div>" +
          "</div>"
        : "") +
      '<div class="upd-actions">' +
      '<button class="btn upd-later" type="button">稍后</button>' +
      '<button class="btn primary upd-go" type="button">立即更新</button>' +
      "</div>" +
      '<div class="upd-prog" hidden>' +
      '<div class="upd-bar"><i></i></div>' +
      '<div class="upd-pct">准备中…</div>' +
      "</div>" +
      '<div class="upd-done" hidden></div>' +
      '<div class="upd-fallback" hidden></div>' +
      '<button class="upd-skip" type="button">跳过这个版本</button>';

    document.body.appendChild(el);
    card = el;

    /* 下一帧再加 is-on，否则 transition 不会触发（元素刚插入时没有初始态） */
    requestAnimationFrame(function () {
      if (card) card.className = "upd-card is-on";
    });

    el.querySelector(".upd-x").addEventListener("click", function () {
      close("later");
    });
    el.querySelector(".upd-later").addEventListener("click", function () {
      close("later");
    });
    el.querySelector(".upd-skip").addEventListener("click", function () {
      ls(K_SKIP, info.latest);
      pendingInfo = null;
      close("skip");
    });
    el.querySelector(".upd-go").addEventListener("click", function () {
      startUpdate(info);
    });
  }

  /** 拒绝进行中的操作把卡片关掉：装到一半被关，用户以为没事，其实什么都没装 */
  function lockCard() {
    if (!card) return;
    var btn = card.querySelector(".upd-x");
    if (btn) btn.disabled = true;
    var later = card.querySelector(".upd-later");
    if (later) later.disabled = true;
    var skip = card.querySelector(".upd-skip");
    if (skip) skip.hidden = true;
  }

  function setProgress(pct, text) {
    if (!card) return;
    var box = card.querySelector(".upd-prog");
    if (box) box.hidden = false;
    var bar = card.querySelector(".upd-bar i");
    if (bar) bar.style.width = Math.max(0, Math.min(100, pct)) + "%";
    var pctEl = card.querySelector(".upd-pct");
    if (pctEl) pctEl.textContent = text;
  }

  function showDone(html) {
    if (!card) return;
    var actions = card.querySelector(".upd-actions");
    if (actions) actions.hidden = true;
    var prog = card.querySelector(".upd-prog");
    if (prog) prog.hidden = true;
    var box = card.querySelector(".upd-done");
    if (!box) return;
    box.hidden = false;
    box.innerHTML = html;
  }

  /* ---------------------------------------------------------------- 下载与安装 */

  /**
   * 优先取增量包（只有 app + panel，十几 MB），没有再退完整包。
   *
   * 顺带把 asset 的 digest 带出去（GitHub 2024 起给 Release 资产算 sha256）。
   * 服务端会用它对下载下来的包再做一次校验 —— 有了它，「下到的到底是
   * 不是发布者上传的那个文件」才有人负责，而不是只信传输层。
   */
  function pickAsset(release) {
    var assets = Array.isArray(release.assets) ? release.assets : [];
    var i;
    for (i = 0; i < assets.length; i++) {
      if (/-update\.zip$/i.test(String(assets[i].name || "")) && assets[i].browser_download_url) {
        return {
          url: assets[i].browser_download_url,
          size: Number(assets[i].size || 0),
          name: assets[i].name,
          digest: String(assets[i].digest || "")
        };
      }
    }
    for (i = 0; i < assets.length; i++) {
      if (/\.zip$/i.test(String(assets[i].name || "")) && assets[i].browser_download_url) {
        return {
          url: assets[i].browser_download_url,
          size: Number(assets[i].size || 0),
          name: assets[i].name,
          digest: String(assets[i].digest || "")
        };
      }
    }
    return null;
  }

  /** "sha256:ab12…" → "ab12…"；拿不到或不合法就返回空 */
  function sha256Of(asset) {
    var m = /^sha256:([0-9a-f]{64})$/i.exec(String((asset && asset.digest) || ""));
    return m ? m[1].toLowerCase() : "";
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function postJson(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () {
        return { ok: false, error: "服务端返回了无法解析的内容（HTTP " + r.status + "）" };
      });
    });
  }

  /**
   * 发起更新并轮询进度。
   *
   * 下载交给本地服务做，不是在面板里 fetch —— GitHub 的资产域名不带 CORS，
   * 浏览器里直接下会被拦。服务端下还有一个好处：几十 MB 落盘而不是在
   * 渲染进程里堆一个大 ArrayBuffer。
   */
  function startUpdate(info) {
    if (!card) return;

    if (info.autoUpdate === false) {
      showFailed(
        "当前是从源码目录运行的开发模式，自动更新会覆盖开发目录，所以被禁用了。",
        info,
        false
      );
      return;
    }

    if (!info.asset) {
      showFailed("这个版本没有提供可下载的安装包。", info, false);
      return;
    }

    lockCard();

    var actions = card.querySelector(".upd-actions");
    if (actions) actions.hidden = true;

    setProgress(0, "正在准备…");

    postJson("/api/update/install", {
      version: info.latest,
      url: info.asset.url,
      sha256: sha256Of(info.asset)
    })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || "无法开始更新");
        return poll(info);
      })
      .catch(function (e) {
        showFailed((e && e.message) || "更新失败", info, true);
      });
  }

  function poll(info) {
    if (!card) return Promise.resolve();

    return fetch("/api/update/status")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var s = (d && d.state) || {};

        if (s.phase === "downloading") {
          var pct = s.total ? Math.round((s.received / s.total) * 100) : 0;
          var text = s.total
            ? "正在下载 " + pct + "%  ·  " + mb(s.received) + " / " + mb(s.total)
            : "正在下载 " + mb(s.received || 0);
          /* 走了代理就把来源标出来，出问题时一眼能看出是不是代理没找对 */
          if (s.via) text += "  ·  " + s.via;
          setProgress(pct, text);
          return sleep(600).then(function () { return poll(info); });
        }

        if (s.phase === "installing") {
          setProgress(100, "下载完成，正在安装…");
          return sleep(500).then(function () { return poll(info); });
        }

        if (s.phase === "done") {
          showSuccess(s, info);
          return Promise.resolve();
        }

        if (s.phase === "error") {
          throw new Error(s.error || "更新失败");
        }

        /* idle（被别的请求抢了）或者还没开始 */
        setProgress(0, "等待安装…");
        return sleep(600).then(function () { return poll(info); });
      })
      .catch(function (e) {
        /* 服务端在安装过程中会退出，轮询最后一次可能连不上 —— 
           这种情况下状态大概率已经是 done，别把它报成失败 */
        fetch("/api/update/status")
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.state && d.state.phase === "done") {
              showSuccess(d.state, info);
            } else {
              showFailed((e && e.message) || "更新失败", info, true);
            }
          })
          .catch(function () {
            showFailed((e && e.message) || "更新失败", info, true);
          });
      });
  }

  function showSuccess(s, info) {
    if (!card) return;

    /* 已经装上了，这一份更新信息作废，顶栏胶囊也不该再出现 */
    pendingInfo = null;
    hidePill();

    var extra = s.panelUpdated === false
      ? '<p class="upd-warn">面板外壳没能更新（' + esc(s.panelError || "文件被 Illustrator 占用") +
        "）。功能已经生效，只是外壳还是旧的，下次装完整包会一起修好。</p>"
      : "";

    showDone(
      '<div class="upd-ok-title">已装好 ' + esc(s.version || info.latest) + "</div>" +
      '<p class="upd-ok-body">现在<strong>完全退出 Illustrator</strong>（不是只关面板窗口），' +
      "再重新打开，新版本才会加载。</p>" +
      extra +
      '<button class="btn primary upd-restart-ok" type="button">知道了，我去重启</button>'
    );

    var ok = card.querySelector(".upd-restart-ok");
    if (ok) {
      ok.addEventListener("click", function () {
        close();
        /* 让老服务自己退出，否则端口一直被占着，重开 AI 也拉不起新版本 */
        postJson("/api/update/restart", {}).catch(function () { /* 服务已经退了也算成功 */ });
        /*
         * 老的面板壳里缓存着更新前的 ROOT 路径，如果一直开着，看门狗会把
         * 刚退出的旧版本又拉起来（表现就是「明明装好了，版本号还是旧的」）。
         * 等老服务退出后让顶层面板页重新加载，按 current 指针拉起新版本。
         */
        setTimeout(function () {
          try {
            window.parent.postMessage({ tag: "__fontdeck_bridge__", type: "reload" }, "*");
          } catch (e) { /* 老面板壳不支持也没关系，重开 AI 也可 */ }
        }, 1600);
      });
    }
  }

  function showFailed(msg, info, retryable) {
    if (!card) return;

    var actions = card.querySelector(".upd-actions");
    if (actions) actions.hidden = true;

    var prog = card.querySelector(".upd-prog");
    if (prog) prog.hidden = true;

    var box = card.querySelector(".upd-fallback");
    if (!box) return;
    box.hidden = false;
    box.innerHTML =
      '<div class="upd-err-title">更新没有完成</div>' +
      '<p class="upd-err-body">' + esc(msg) + "</p>";

    var row = document.createElement("div");
    row.className = "upd-actions";

    if (retryable) {
      var again = document.createElement("button");
      again.className = "btn primary";
      again.type = "button";
      again.textContent = "重试";
      again.addEventListener("click", function () {
        box.hidden = true;
        box.innerHTML = "";
        startUpdate(info);
      });
      row.appendChild(again);
    }

    if (true) {
      var manual = document.createElement("button");
      manual.className = "btn";
      manual.type = "button";
      manual.textContent = "手动下载";
      manual.addEventListener("click", function () {
        /* 只在自动更新失败时作为兜底出现，直接去官网下载页 */
        openUrl(OFFICIAL_DOWNLOAD_URL);
      });
      row.appendChild(manual);
    }

    box.appendChild(row);

    var x = card.querySelector(".upd-x");
    if (x) x.disabled = false;
    var later = card.querySelector(".upd-later");
    if (later) {
      later.disabled = false;
      later.hidden = false;
    }
  }

  /* ---------------------------------------------------------------- 打开网页（仅兜底） */

  var urlAck = null;
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (d && d.tag === "__fontdeck_bridge__" && d.type === "openUrlDone") {
      if (urlAck) urlAck();
    }
  });

  function openUrl(url) {
    if (!url) return;
    var handled = false;

    if (window.parent === window) {
      try {
        if (window.__adobe_cep__ && typeof window.__adobe_cep__.openURLInDefaultBrowser === "function") {
          window.__adobe_cep__.openURLInDefaultBrowser(url);
          handled = true;
        }
      } catch (e) { /* 落到下面 */ }
      if (!handled) {
        try {
          handled = !!window.open(url, "_blank");
        } catch (e2) { /* ignore */ }
      }
      if (!handled) window.prompt("浏览器没能自动打开，复制这个地址：", url);
      return;
    }

    var done = false;
    urlAck = function () {
      done = true;
    };
    try {
      window.parent.postMessage({ tag: "__fontdeck_bridge__", type: "openUrl", url: url }, "*");
    } catch (e3) {
      window.prompt("复制这个地址手动下载：", url);
      return;
    }
    setTimeout(function () {
      if (done) return;
      try {
        if (!window.open(url, "_blank")) window.prompt("复制这个地址手动下载：", url);
      } catch (e4) {
        window.prompt("复制这个地址手动下载：", url);
      }
    }, 500);
  }

  /* ---------------------------------------------------------------- 检查 */

  function fetchJson(url, headers) {
    return new Promise(function (resolve, reject) {
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (ctrl) ctrl.abort();
        reject(new Error("timeout"));
      }, TIMEOUT);

      fetch(url, {
        headers: headers || {},
        cache: "no-store",
        signal: ctrl ? ctrl.signal : undefined,
      })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function (d) {
          clearTimeout(timer);
          resolve(d);
        })
        .catch(function (e) {
          clearTimeout(timer);
          reject(e);
        });
    });
  }

  function check(force) {
    if (running) return Promise.resolve(null);

    if (!force) {
      var last = Number(ls(K_CHECKED) || 0);
      if (last && Date.now() - last < MIN_GAP) return Promise.resolve(null);
    }

    running = true;

    return fetch("/api/update/info")
      .then(function (r) { return r.json(); })
      .then(function (info) {
        if (!info || !info.ok) return null;

        /* 版本号跟的是服务端实际在跑的版本，不是页面上写死的 */
        setVersion(info.current);

        if (info.check === false) return null;
        if (!info.repo && !info.api) {
          /* 没配仓库就是「还没接入更新」，静默跳过，不打扰用户 */
          return null;
        }

        var url = info.api || ("https://api.github.com/repos/" + info.repo + "/releases/latest");
        return fetchJson(url, {
          Accept: "application/vnd.github+json",
        }).then(function (rel) {
          ls(K_CHECKED, Date.now());
          setCheckState(false);
          if (!rel || !rel.tag_name) return null;

          var latest = String(rel.tag_name).replace(/^v/i, "");
          if (cmpVer(latest, info.current) <= 0) return null;
          if (ls(K_SKIP) === latest) return null;

          var asset = pickAsset(rel);
          if (!asset) return null;  /* 没资产的 release 不提示，点了也没用 */

          /* 记住这一份，卡片关掉之后顶栏的点进要能重新打开 */
          pendingInfo = {
            latest: latest,
            current: info.current,
            date: String(rel.published_at || "").slice(0, 10),
            body: rel.body || "",
            pageUrl: rel.html_url || "",
            asset: asset,
            autoUpdate: info.autoUpdate !== false,
          };
          show(pendingInfo);
          return latest;
        });
      })
      .catch(function (e) {
        /* 网络不通是最常见的失败，绝不能因此弹窗打扰 ——
           用户根本没点任何按钮。但也不能完全无声：给版本号点一个小黄点，
           让「连不上」和「已是最新」在界面上能区分开。 */
        var msg = (e && e.message) || String(e);
        setCheckState(true, msg);
        try {
          console.log("[update] 检查失败：", msg);
        } catch (e2) { /* ignore */ }
        return null;
      })
      .then(function (r) {
        running = false;
        return r;
      });
  }

  /* 控制台手动触发，方便调试：__fdCheckUpdate(true) */
  window.__fdCheckUpdate = check;

  /*
   * 版本号要立刻显示，不能等 8 秒后的那次检查 ——
   * 用户打开面板第一眼就该看见自己在跑哪个版本。
   * 这里只取本地版本，不碰 GitHub。
   */
  fetch("/api/update/info")
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.ok) setVersion(d.current);
    })
    .catch(function () { /* 拿不到就空着，不影响别的功能 */ });

  setTimeout(function () { check(false); }, FIRST_DELAY);
  setInterval(function () { check(false); }, CHECK_INTERVAL);
})();
