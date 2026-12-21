/* FontDeck 字体库前端
 * 无框架、无构建。兼容 CEP 的 Chromium 99。
 * 列表按「家族」呈现：一个家族一张卡，卡上标字重数量。
 */
(function () {
  "use strict";

  var API = "";
  var PAGE = 48;

  var state = {
    q: "",
    cat: "",
    lang: "",
    scope: "",
    health: "",
    dup: "",
    offset: 0,
    total: 0,
    loading: false,
    done: false,
  };

  var grid = document.getElementById("grid");
  var statusEl = document.getElementById("status");
  var countEl = document.getElementById("count");
  var searchEl = document.getElementById("search");
  var sentinel = document.getElementById("sentinel");
  var drawer = document.getElementById("drawer");
  var drawerBody = document.getElementById("drawerBody");
  var mask = document.getElementById("drawerMask");

  var isCEP = typeof window.__adobe_cep__ !== "undefined";

  var CAT_LABEL = {
    serif: "衬线",
    "sans-serif": "无衬线",
    monospace: "等宽",
    script: "手写",
    display: "装饰",
    symbol: "符号",
    unknown: "未分类",
  };

  /* ---------------- 工具 ---------------- */

  function qs() {
    var p = [];
    if (state.q) p.push("q=" + encodeURIComponent(state.q));
    if (state.cat) p.push("cat=" + encodeURIComponent(state.cat));
    if (state.lang) p.push("lang=" + encodeURIComponent(state.lang));
    if (state.scope) p.push("scope=" + encodeURIComponent(state.scope));
    if (state.health) p.push("health=" + encodeURIComponent(state.health));
    if (state.dup) p.push("dup=1");
    p.push("offset=" + state.offset);
    p.push("limit=" + PAGE);
    return p.join("&");
  }

  function previewUrl(id, text, size, width, color) {
    var u =
      API +
      "/api/fonts/" +
      id +
      "/preview.svg?text=" +
      encodeURIComponent(text) +
      "&size=" +
      size +
      "&w=" +
      width;
    if (color) u += "&color=" + encodeURIComponent(color);
    return u;
  }

  /* ---------------- 样张：跟随 AI 里选中的文字 ---------------- */

  var SAMPLE_CJK = "永和九年 岁在癸丑";
  var SAMPLE_LATIN = "Aa Bb Cc 0123";

  /*
   * liveSample：Illustrator 里当前选中的文字，空串表示用默认样张。
   *
   * 取消选区时**不清空** —— 用户选完字就是要一直按那段字看效果，
   * 手一松（点一下画布空白）样张全变回「永和九年」反而莫名其妙。
   * 想恢复默认走提示条上的 ×。
   */
  var liveSample = "";
  try {
    liveSample = window.localStorage.getItem("fd.sample") || "";
  } catch (e) {
    liveSample = "";
  }

  function defaultSample(isCJK) {
    return isCJK ? SAMPLE_CJK : SAMPLE_LATIN;
  }

  /* 选中文字太长时截断：中文 10 字、西文 20 字符。
     不补省略号 —— 一补就得再占一个字宽，十来个字的样张里那三个点特别扎眼
     （空心字体里更是三个空圈）。真要更长，展开卡片看大样张。 */
  function clipSample(text, isCJK) {
    var s = String(text || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
    if (!s) return "";
    var limit = isCJK ? 10 : 20;
    if (s.length > limit) s = s.substring(0, limit);
    return s;
  }

  function sampleFor(isCJK) {
    var live = clipSample(liveSample, isCJK);
    return live || defaultSample(isCJK);
  }

  function fmtSize(bytes) {
    if (!bytes) return "—";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / 1024 / 1024).toFixed(1) + " MB";
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ---------------- 预览图（SVG 走 img，原生懒加载） ---------------- */

  function makeImg(url, fallbackText, fallbackClass) {
    var wrap = document.createElement("div");
    wrap.style.width = "100%";
    wrap.style.height = "100%";
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.overflow = "hidden";

    var img = document.createElement("img");
    // 不用 loading="lazy"：在 CEP 面板的 iframe 里它经常不触发，卡片会一直空着。
    // 列表本身是分页的（每次 48 个家族），请求量可控。
    img.decoding = "async";
    img.alt = "";
    img.src = url;
    img.style.maxWidth = "100%";
    img.style.height = "auto";

    var fb = document.createElement("span");
    fb.className = fallbackClass;
    fb.textContent = fallbackText;
    fb.style.display = "none";

    img.onerror = function () {
      img.style.display = "none";
      fb.style.display = "block";
    };

    wrap.appendChild(img);
    wrap.appendChild(fb);
    return wrap;
  }

  /* ---------------- 样张图：进视口才渲染，404 退默认样张 ---------------- */

  /*
   * 为什么自己做延迟渲染而不是 loading="lazy"：
   * 上面那条注释已经踩过坑 —— CEP 的 iframe 里原生懒加载经常不触发，
   * 卡片会一直空白。这里改成自己算：把待渲染的 img 排进队列，
   * 滚动时用 getBoundingClientRect 判断是否进入视口（上下各留 200px 余量），
   * 进了才去请求。滚动事件本身很便宜，几十张卡片算一遍是微秒级。
   */
  var sampleQueue = [];
  var flushScheduled = false;

  function paintSample(img) {
    var want = sampleFor(img.dataset.cjk === "1");
    var stamp = want + "|" + img.dataset.size + "|" + img.dataset.width;
    if (img.dataset.painted === stamp) return;
    img.dataset.painted = stamp;
    img.dataset.fellBack = "";
    img.style.display = "";
    var fb = img.parentNode && img.parentNode.querySelector(".sample-fallback");
    if (fb) fb.style.display = "none";
    img.src = previewUrl(img.dataset.faceId, want, Number(img.dataset.size), Number(img.dataset.width), "#3a3a44");
  }

  function flushSamples() {
    flushScheduled = false;
    var vh = window.innerHeight || 600;
    var live = [];
    for (var i = 0; i < sampleQueue.length; i++) {
      var img = sampleQueue[i];
      if (!img.isConnected) continue;
      var r = img.getBoundingClientRect();
      if (r.bottom > -200 && r.top < vh + 200) paintSample(img);
      else live.push(img);
    }
    sampleQueue = live;
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    requestAnimationFrame(flushSamples);
  }

  /*
   * 一张样张图。
   *
   * 三级兜底，顺序很重要：
   *   1) 用当前样张文字（选中文字优先）渲染
   *   2) 404 → 退回这个字体自己的默认样张（西文字体渲中文必然 404，
   *      直接显示「预览不可用」等于把整列卡片废掉）
   *   3) 还失败 → 显示文字占位
   */
  function makeSample(faceId, isCJK, size, width) {
    var wrap = document.createElement("div");
    wrap.className = "sample-wrap";

    var img = document.createElement("img");
    img.decoding = "async";
    img.alt = "";
    img.className = "sample-img";
    img.dataset.faceId = faceId;
    img.dataset.cjk = isCJK ? "1" : "0";
    img.dataset.size = String(size);
    img.dataset.width = String(width);

    var fb = document.createElement("span");
    fb.className = "sample-fallback";
    fb.textContent = "预览不可用";
    fb.style.display = "none";

    img.onerror = function () {
      if (!img.dataset.fellBack) {
        img.dataset.fellBack = "1";
        img.src = previewUrl(faceId, defaultSample(isCJK), size, width, "#3a3a44");
        return;
      }
      img.style.display = "none";
      fb.style.display = "block";
    };

    wrap.appendChild(img);
    wrap.appendChild(fb);
    sampleQueue.push(img);
    return wrap;
  }

  /* 样张文字变了：已画出来的全部作废，重新排队，只重画看得见的 */
  function repaintSamples() {
    /* 查整页而不是只查 #grid：常用区（#favGrid）用的是同一个 buildCard，
       漏掉它就会出现「上半截还是英文样张、下半截已经跟着选字变了」。 */
    var all = document.querySelectorAll(".sample-img");
    for (var i = 0; i < all.length; i++) {
      var img = all[i];
      img.dataset.painted = "";
      img.dataset.fellBack = "";
      if (sampleQueue.indexOf(img) < 0) sampleQueue.push(img);
    }
    scheduleFlush();
  }

  /* ---------------- 样张跟随 Illustrator 选区 ---------------- */

  /*
   * Illustrator 没有「选区变化」事件（InDesign 的 afterSelectionChanged 那种
   * 东西 AI 没有），CEP 的事件列表里也没有。所以只能定时问。
   *
   * 为什么放在前端轮询、而不是 JSX 里 app.scheduleTask 自检：
   * scheduleTask 一旦跑起来就是常驻脚本，出错会反复弹 ExtendScript 错误框，
   * 还会跟「恢复转曲」的长任务抢同一个脚本引擎。前端轮询随时能停，
   * 面板关掉就没了，代价只是每秒一次 evalScript（在 AI 侧执行不到 1ms）。
   */
  var sampleBar = document.getElementById("sampleBar");
  var sampleBarText = document.getElementById("sampleBarText");
  var sampleBarClear = document.getElementById("sampleBarClear");
  var samplePollTimer = null;
  var samplePollBusy = false;

  function renderSampleBar() {
    if (!sampleBar) return;
    var live = String(liveSample || "").trim();
    if (!live) {
      sampleBar.hidden = true;
      return;
    }
    sampleBar.hidden = false;
    if (sampleBarText) {
      var cut = clipSample(live, true);
      sampleBarText.textContent = cut;
      sampleBar.title = live;
    }
  }

  function setLiveSample(text) {
    var next = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    if (next === liveSample) return;
    liveSample = next;
    try {
      if (next) window.localStorage.setItem("fd.sample", next);
      else window.localStorage.removeItem("fd.sample");
    } catch (e) {
      /* 存不了不影响这次使用 */
    }
    renderSampleBar();
    repaintSamples();
  }

  function pollSelection() {
    if (samplePollBusy) return;
    if (!isCEP) return;
    if (document.visibilityState === "hidden") return;
    /* 恢复转曲页跟样张无关，别白跑 */
    if (document.body.getAttribute("data-pane") === "recover") return;

    samplePollBusy = true;
    evalJsx("fdSelectionText()", 3000)
      .then(function (d) {
        /*
         * 只有真的选到文字才换样张。
         *
         * 反过来说：在 AI 里点一下空白、取消选区，面板**保持**上次的样张文字，
         * 不跳回「永和九年」。用户选完一段字就是按那段字看效果，手一松全变回去
         * 很莫名其妙。想回默认走提示条上的 ×。
         */
        if (d && d.ok && String(d.text || "").trim()) setLiveSample(d.text);
      })
      .catch(function () {
        /* AI 忙、桥断了：这一轮跳过，下一轮再说，不打扰用户 */
      })
      .then(function () {
        samplePollBusy = false;
      });
  }

  if (sampleBarClear) {
    sampleBarClear.addEventListener("click", function () {
      setLiveSample("");
    });
  }
  renderSampleBar();

  window.addEventListener("scroll", scheduleFlush, { passive: true });
  window.addEventListener("resize", scheduleFlush);

  /* 第一次晚一点问，避开面板刚打开时 AI 那边的忙 */
  if (isCEP) {
    setTimeout(pollSelection, 900);
    samplePollTimer = setInterval(pollSelection, 1000);
  }

  /* ---------------- 卡片（单行列表 + 悬停预览） ---------------- */
  /*
   * 一行一个字体：上排「字体名 + 字重/分类/字重数」，下排「样张 + 徽标」。
   * 鼠标停 100ms 后原地向下长高，露出放大字样和 PostScript / 格式 / 体积。
   *
   * 展开不闪的两个前提：
   *   1) 卡片绝对定位在固定高度的 .slot 占位里，只改自己的 height，
   *      相邻行纹丝不动，不会连锁重排；
   *   2) 高度一律走 px 过渡 —— CSS 的 100% 与 px 之间不插值，直接换会跳，
   *      所以先写起点 px、强制回流，下一帧再写终点。
   */
  /* 展开高度 = 卡片 74 + 分隔线 + 44 大样张 + 文件信息行 */
  var OPEN_H = 156;
  var openCard = null;

  /*
   * 常用区的托盘高度是内容撑出来的，但卡片是绝对定位的 —— 展开时它只长自己
   * 的高度，占位格（.slot）纹丝不动，所以托盘背景不会跟着变，预览会「悬」
   * 在托盘外面。这里给 .fav-grid 补一段等高的下内边距，托盘自然被撑高。
   *
   * 只有「最后一张可见卡」才撑：中间的卡展开时，下半截本来就压着下面那张卡，
   * 托盘底部不会露出空档，跟着撑高只会让托盘凭空变长（用户指出这是错的）。
   */
  function setFavRoom(extra) {
    var g = document.getElementById("favGrid");
    if (!g) return;
    /* 12 是 .fav-grid 原本的 padding-bottom，改 CSS 时要一起改 */
    g.style.paddingBottom = extra > 0 ? 12 + Math.round(extra) + "px" : "";
  }

  /* 常用区里当前「可见的最后一张卡」。折叠时多出来的卡挂在 .is-extra
     （display:none）上，offsetParent 为 null，据此跳过。 */
  function isLastFavCard(card) {
    var g = document.getElementById("favGrid");
    if (!g || !g.contains(card)) return false;
    var kids = g.querySelectorAll(".card");
    var last = null;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].offsetParent) last = kids[i];
    }
    return last === card;
  }

  function expandCard(card) {
    if (!card || card.classList.contains("is-big")) return;
    if (openCard && openCard !== card) collapseCard(openCard);
    openCard = card;

    var r = card.getBoundingClientRect();
    /* 下面放不下就改成向上长，保证整张预览留在视口里 */
    var top = 0;
    if (r.top + OPEN_H > window.innerHeight - 8) {
      var up = r.height - OPEN_H;
      if (r.top + up > 64) top = up;
    }

    /* 撑托盘要同时满足三条：向下展开、在常用区里、而且是最后一张可见卡。
       向上展开该补的是顶部空间（padding-top），不是底部。 */
    var needRoom = isLastFavCard(card);

    var tk = (card.__tk | 0) + 1;
    card.__tk = tk;

    card.style.transition = "none";
    card.style.height = r.height + "px";
    card.style.top = "0px";
    void card.offsetHeight;
    card.style.transition = "";

    requestAnimationFrame(function () {
      if (card.__tk !== tk) return;
      card.style.height = OPEN_H + "px";
      card.style.top = top + "px";
      card.classList.add("is-big");
      /* 不满足条件时也主动清空：从「最后一张」切到「中间一张」时，
         上一张留下的 padding 必须收回，否则托盘还是长的 */
      setFavRoom(top >= 0 && needRoom ? OPEN_H - r.height : 0);
    });
  }

  function collapseCard(card) {
    if (!card || !card.classList.contains("is-big")) return;
    if (openCard === card) openCard = null;
    var slotH = card.parentNode.getBoundingClientRect().height;

    var tk = (card.__tk | 0) + 1;
    card.__tk = tk;
    card.classList.remove("is-big");
    card.style.height = slotH + "px";
    card.style.top = "0px";
    setFavRoom(0);

    /* 动画结束后清掉内联尺寸，让卡片重新跟着占位走；版本号防止
       「刚收起又马上展开」时把正在进行的展开清掉 */
    setTimeout(function () {
      if (card.__tk !== tk) return;
      if (card.classList.contains("is-big")) return;
      card.style.height = "";
      card.style.top = "";
    }, 260);
  }

  function bindCardHover(card) {
    var timer = null;
    card.addEventListener("mouseenter", function () {
      clearTimeout(timer);
      /* 多选态不展开：展开会盖住相邻行，勾不到 */
      if (favSel) return;
      timer = setTimeout(function () {
        expandCard(card);
      }, 100);
    });
    card.addEventListener("mouseleave", function () {
      clearTimeout(timer);
      collapseCard(card);
    });
  }

  function buildCard(g) {
    var slot = document.createElement("div");
    slot.className = "slot";

    var card = document.createElement("article");
    card.className = "card";
    card.setAttribute("data-id", g.id);
    card.setAttribute("data-key", g.key || "");

    /* ---------- 主视觉：样张 ----------
       原来是「大字写着字体名、下面一行小样张」，字都是拿这款字体渲的，
       扫一眼其实分不清哪行是名字哪行是效果。现在反过来：
       样张放大当主角，名字退回成一行黑体小字当标签。 */
    var sampleBox = document.createElement("div");
    sampleBox.className = "card-sample";
    sampleBox.appendChild(makeSample(g.id, g.hasCJK, 34, 360));

    /* ---------- 底部一行：名字 + 属性 + 徽标 ---------- */
    var foot = document.createElement("div");
    foot.className = "card-foot";

    var nameBox = document.createElement("div");
    nameBox.className = "card-name";
    /* 名字不再用 SVG 渲：黑体字稳定、不用请求，长名字还能省一行 */
    nameBox.textContent = g.name;
    nameBox.title = g.name;

    var meta = document.createElement("div");
    meta.className = "card-meta";
    meta.textContent = [
      g.weightClass,
      CAT_LABEL[g.category] || g.category,
      g.faceCount > 1 ? g.faceCount + " 字重" : "",
      (g.format || "").toUpperCase(),
    ]
      .filter(Boolean)
      .join(" · ");

    var badges = [];
    if (g.isVariable) badges.push('<span class="badge var">可变</span>');
    if (g.health === "unregistered")
      badges.push('<span class="badge warn">未注册</span>');
    if (g.health === "suspicious")
      badges.push('<span class="badge warn">残片</span>');
    if (g.hasDuplicate) badges.push('<span class="badge dup">同名重复</span>');
    if (g.hasFileDup) badges.push('<span class="badge dup">内容重复</span>');
    if (g.scope === "system") badges.push('<span class="badge sys">系统</span>');
    /* 常用区的卡片带上使用次数，用户能看出为什么它排在这 */
    if (g.used > 0) badges.push('<span class="badge used">用 ' + g.used + " 次</span>");

    var badgeBox = document.createElement("div");
    badgeBox.className = "card-badges";
    badgeBox.innerHTML = badges.join("");

    foot.appendChild(nameBox);
    foot.appendChild(meta);
    foot.appendChild(badgeBox);

    /* ---------- 展开后才露出来的那块 ---------- */
    var more = document.createElement("div");
    more.className = "card-more";

    var bigSample = document.createElement("div");
    bigSample.className = "more-sample";
    bigSample.appendChild(makeSample(g.id, g.hasCJK, 44, 420));

    var info = document.createElement("div");
    info.className = "more-info";
    info.textContent = [g.postScriptName, (g.format || "").toUpperCase(), fmtSize(g.fileSize)]
      .filter(Boolean)
      .join(" · ");

    more.appendChild(bigSample);
    more.appendChild(info);

    card.appendChild(sampleBox);
    card.appendChild(foot);
    card.appendChild(more);

    /* 只要有文件可删就给入口 —— 不能只看 g.scope：
       Arial 这种家族 scope 是 system，但底下挂着一堆用户自己装的副本，
       用户想清掉重复副本时同样需要这个入口。 */
    if ((g.userFiles && g.userFiles.length) || (g.systemFiles && g.systemFiles.length)) {
      var ask = document.createElement("div");
      ask.className = "card-ask";

      var askText = document.createElement("div");
      askText.className = "card-ask-text";

      var askGo = document.createElement("button");
      askGo.type = "button";
      askGo.className = "card-ask-go";
      askGo.textContent = "卸载";

      var askNo = document.createElement("button");
      askNo.type = "button";
      askNo.className = "card-ask-no";
      askNo.textContent = "取消";

      var askRow = document.createElement("div");
      askRow.className = "card-ask-row";
      askRow.appendChild(askGo);
      askRow.appendChild(askNo);

      ask.appendChild(askText);
      ask.appendChild(askRow);

      var del = document.createElement("button");
      del.type = "button";
      del.className = "card-del";
      del.title = "卸载 " + g.name;
      del.textContent = "×";

      var closeAsk = function () {
        card.classList.remove("is-ask");
        ask.style.display = "";
      };

      /*
       * 弹出确认层，把要删的文件名一个个列出来。
       * 华文宋体那次教训：家族里混着系统级正本和用户级副本，
       * 只说「卸载这个字体」，用户根本不知道自己同意了什么。
       */
      del.addEventListener("click", function (ev) {
        ev.stopPropagation(); /* 别穿透成「打开详情」 */
        ev.preventDefault();
        if (card.classList.contains("is-ask")) return;

        var uf = g.userFiles || [];
        var sf = g.systemFiles || [];
        var all = uf.concat(sf);
        var parts = [];

        parts.push("「" + g.name + "」");
        if (uf.length) parts.push("用户级 " + uf.length + " 个（直接删）");
        if (sf.length) parts.push("系统级 " + sf.length + " 个（要 UAC 授权）");
        parts.push("：" + all.slice(0, 3).join("、") + (all.length > 3 ? " 等" : ""));

        var note = "";
        if (sf.length) {
          note =
            "\n\n注意：删的是 C:\\Windows\\Fonts 里的文件，会弹一次 Windows 授权框；" +
            "如果这是界面用的字体（Segoe UI、微软雅黑这类），系统文字可能变方块。";
        }

        askText.textContent = parts.join(" ") + note;
        card.classList.add("is-ask");
      });

      askNo.addEventListener("click", function (ev) {
        ev.stopPropagation();
        closeAsk();
      });

      askGo.addEventListener("click", function (ev) {
        ev.stopPropagation();
        uninstallFamily(g, card, del);
      });

      /* 点卡片别处就该收起确认层，别让它一直盖着样张 */
      card.addEventListener("click", function () {
        if (card.classList.contains("is-ask")) closeAsk();
      });

      card.appendChild(ask);
      card.appendChild(del);
    }

    slot.appendChild(card);

    bindCardHover(card);

    card.addEventListener("click", function () {
      /* 常用区右键进入多选后，点卡片是「勾选」而不是「看详情」。 */
      if (card.classList.contains("is-pick")) {
        toggleFavPick(g.key);
        return;
      }
      /* 注意：这里不再打点。常用只收录「真正用过」的字体 ——
         浏览详情不算，只有应用到选区 / 转曲恢复里采用才记数。 */
      openDetail(g.id);
    });

    return slot;
  }

  /* ---------------- 常用字体 ---------------- */

  /*
   * 「常用」不是收藏夹，是**真的用过**的字体：只有「应用到选区」(+3) 和
   * 「转曲恢复里被采用」(+2) 才记数，光打开详情不算 —— 否则翻一圈列表
   * 就把常用塞满了，失去意义。
   * 计数存服务端 data/usage.json，按家族聚合；前 1 个常显，其余收进托盘。
   * （原来常显 3 个，2026-11-18 按用户要求收到 1 个 —— 常用区在下滑
   *   之前不该占掉半屏，"其余 N 个"点开再看。）
   */
  var FAV_SHOW = 1;
  var favEl = document.getElementById("fav");
  var favGrid = document.getElementById("favGrid");
  var favToggle = document.getElementById("favToggle");
  var favEmptyEl = document.getElementById("favEmpty");
  var favBar = document.getElementById("favBar");
  var favBarCount = document.getElementById("favBarCount");
  var favBarDel = document.getElementById("favBarDel");
  var favBarCancel = document.getElementById("favBarCancel");
  var favUndo = document.getElementById("favUndo");
  var favUndoText = document.getElementById("favUndoText");
  var favUndoBtn = document.getElementById("favUndoBtn");
  var favOpen = false;
  var favItems = [];
  /** null = 普通模式；对象 = 多选模式（家族 key → true） */
  var favSel = null;
  var favUndoData = null;
  var favUndoTimer = null;

  /** 有筛选或搜索词时不显示常用：混在结果里会分不清哪些是筛出来的 */
  function hasFilter() {
    return !!(
      state.q ||
      state.cat ||
      state.lang ||
      state.scope ||
      state.health ||
      state.dup
    );
  }

  /**
   * 客户端诊断日志：把 AI 侧的调用结果落一行到 data/client.log。
   *
   * CEP 面板里没有可用的 console，AI 调用失败时按钮文字两秒就复位，
   * 事后完全无从查证。发一行到本地服务是最省事的留痕方式。
   * 失败静默：诊断永远不能影响用户操作。
   */
  function debugLog(tag, payload) {
    try {
      fetch(API + "/api/debug/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag: tag, payload: payload || {} }),
      }).catch(function () {});
    } catch (e) {}
  }

  /** 打点：失败静默，绝不能因为记数打断用户操作 */
  function hitUsage(ps, weight) {
    if (!ps) return;
    try {
      fetch(API + "/api/usage/hit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ps: ps, weight: weight || 1 }),
      }).catch(function () {});
    } catch (e) {}
  }

  /** 匿名统计打点：只发事件名，是否真的记由服务端按开关决定；失败静默 */
  function statsTrack(name) {
    try {
      fetch(API + "/api/stats/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name }),
      }).catch(function () {});
    } catch (e) {}
  }

  function paintFav() {
    favGrid.innerHTML = "";
    /* 重绘会丢掉旧节点，展开引用一起清掉 */
    openCard = null;
    /* 全部移除后列表是空的，得让「用过的字体会自动收在这里」顶上来 */
    if (favEmptyEl) favEmptyEl.hidden = favItems.length > 0;
    for (var i = 0; i < favItems.length; i++) {
      var it = favItems[i];
      var wrap = buildCard(it); /* .slot 占位 */
      var card = wrap.firstChild; /* .card 本体 */
      if (i >= FAV_SHOW) wrap.className += " is-extra";
      /* 右键任一卡片即可进入多选，不必先找按钮 */
      card.addEventListener("contextmenu", function (e) {
        e.preventDefault();
        var k = this.getAttribute("data-key");
        if (!favSel) enterFavSel(k);
        else toggleFavPick(k);
      });
      if (favSel) {
        card.classList.add("is-pick");
        if (favSel[it.key]) card.classList.add("is-on");
      }
      favGrid.appendChild(wrap);
    }

    var extra = favItems.length - FAV_SHOW;
    if (favSel) {
      /* 多选时强制展开：否则收在托盘里的那几张根本勾不到 */
      favGrid.classList.add("is-pick", "is-open");
      favToggle.hidden = true;
    } else if (extra > 0) {
      favGrid.classList.remove("is-pick");
      favToggle.hidden = false;
      favToggle.textContent = favOpen ? "收起" : "其余 " + extra + " 个";
      favToggle.setAttribute("aria-expanded", favOpen ? "true" : "false");
      if (favOpen) favGrid.classList.add("is-open");
      else favGrid.classList.remove("is-open");
    } else {
      favGrid.classList.remove("is-pick");
      favToggle.hidden = true;
      favGrid.classList.remove("is-open");
    }
    refreshFavBar();
  }

  /* ---------------- 常用：多选移除 ---------------- */

  function refreshFavBar() {
    var n = favSel ? Object.keys(favSel).length : 0;
    if (favBarCount) {
      favBarCount.textContent = n ? "已选 " + n + " 个" : "点卡片选择";
    }
    if (favBarDel) favBarDel.disabled = n === 0;
  }

  function enterFavSel(key) {
    if (!favSel) favSel = {};
    favOpen = true;
    if (key) favSel[key] = true;
    /* 多选时不该有卡片处于展开态，否则会挡住相邻行 */
    if (openCard) collapseCard(openCard);
    if (favBar) favBar.hidden = false;
    if (favUndo) favUndo.hidden = true;
    paintFav();
  }

  /** 只切类名、不重绘：否则每点一下 16 张卡的字体图都要重新加载 */
  function toggleFavPick(key) {
    if (!favSel) return;
    if (favSel[key]) delete favSel[key];
    else favSel[key] = true;
    var cards = favGrid.querySelectorAll(".card");
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-key") === key) {
        if (favSel[key]) cards[i].classList.add("is-on");
        else cards[i].classList.remove("is-on");
      }
    }
    refreshFavBar();
  }

  function exitFavSel() {
    favSel = null;
    if (favBar) favBar.hidden = true;
    if (favItems.length <= FAV_SHOW) favOpen = false;
    paintFav();
  }

  /**
   * 移除选中的家族。
   *
   * 必须整族一起删（psList）：只删用得最多的那个 face，同族别的字重还留着
   * 计数，卡片下一轮又会冒出来，用户会以为没删掉。
   */
  function removeFavPicked() {
    if (!favSel) return;
    var keys = Object.keys(favSel);
    if (!keys.length) return;

    var ps = [];
    for (var i = 0; i < keys.length; i++) {
      for (var j = 0; j < favItems.length; j++) {
        if (favItems[j].key !== keys[i]) continue;
        var list = favItems[j].psList;
        if (!list || !list.length) list = [favItems[j].postScriptName];
        for (var k = 0; k < list.length; k++) if (list[k]) ps.push(list[k]);
        break;
      }
    }

    if (favBarDel) favBarDel.disabled = true;
    fetch(API + "/api/usage/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ps: ps }),
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "移除失败");
        var keep = [];
        for (var i = 0; i < favItems.length; i++) {
          if (!favSel[favItems[i].key]) keep.push(favItems[i]);
        }
        var n = keys.length;
        favItems = keep;
        favSel = null;
        if (favBar) favBar.hidden = true;
        if (favItems.length <= FAV_SHOW) favOpen = false;
        paintFav();
        showFavUndo(n, d.removed || {});
        /* 托盘之外可能还有家族，重拉一次保证顺序与总数都对 */
        loadFav();
      })
      .catch(function (e) {
        if (favBarDel) favBarDel.disabled = false;
        toast(e.message || "移除失败", true);
      });
  }

  function showFavUndo(n, removed) {
    favUndoData = removed;
    if (favUndoText) favUndoText.textContent = "已移除 " + n + " 个常用";
    if (favUndo) favUndo.hidden = false;
    clearTimeout(favUndoTimer);
    favUndoTimer = setTimeout(function () {
      if (favUndo) favUndo.hidden = true;
      favUndoData = null;
    }, 8000);
  }

  function undoFavRemove() {
    if (!favUndoData) return;
    var entries = favUndoData;
    favUndoData = null;
    if (favUndo) favUndo.hidden = true;
    clearTimeout(favUndoTimer);
    fetch(API + "/api/usage/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: entries }),
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok) throw new Error("撤销失败");
        loadFav();
        toast("已恢复 " + (d.restored || 0) + " 条计数");
      })
      .catch(function () {
        toast("撤销失败", true);
      });
  }

  function loadFav() {
    if (hasFilter()) {
      favEl.hidden = true;
      /* 筛选时不显示常用，多选状态也一并清掉，免得回到「全部」时还挂着上次的勾 */
      favSel = null;
      if (favBar) favBar.hidden = true;
      return;
    }
    fetch(API + "/api/usage/top?limit=16")
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        favItems = (d && d.items) || [];
        if (!favItems.length) {
          /* 空态也留个位置：否则新用户看不出这个功能存在，一个小字提示就够 */
          favEl.hidden = false;
          favGrid.innerHTML = "";
          favToggle.hidden = true;
          favSel = null;
          favOpen = false;
          if (favBar) favBar.hidden = true;
          if (favEmptyEl) favEmptyEl.hidden = false;
          return;
        }
        favEl.hidden = false;
        if (favEmptyEl) favEmptyEl.hidden = true;
        paintFav();
      })
      .catch(function () {
        favEl.hidden = true;
      });
  }

  if (favToggle) {
    favToggle.addEventListener("click", function () {
      favOpen = !favOpen;
      paintFav();
    });
  }
  if (favBarDel) favBarDel.addEventListener("click", removeFavPicked);
  if (favBarCancel) favBarCancel.addEventListener("click", exitFavSel);
  if (favUndoBtn) favUndoBtn.addEventListener("click", undoFavRemove);

  /* 一滚动就把展开的预览收回去：否则它会浮在滚动的列表上方，看着像 bug */
  window.addEventListener(
    "scroll",
    function () {
      if (openCard) collapseCard(openCard);
    },
    { passive: true }
  );

  /* ---------------- 列表 ---------------- */

  function render(list) {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < list.length; i++) {
      frag.appendChild(buildCard(list[i]));
    }
    grid.appendChild(frag);
  }

  function setStatus(html) {
    statusEl.innerHTML = html;
  }

  function load(reset) {
    if (state.loading) return;
    if (reset) {
      state.offset = 0;
      state.done = false;
      grid.innerHTML = "";
      window.scrollTo(0, 0);
      loadFav();
    }
    if (state.done) return;

    state.loading = true;
    setStatus("加载中…");

    fetch(API + "/api/families?" + qs())
      .then(function (r) {
        return r.json();
      })
      .then(function (data) {
        state.total = data.total;
        state.offset += data.items.length;

        if (data.items.length === 0 && state.offset === 0) {
          grid.innerHTML =
            '<div class="empty">没有匹配的字体。换个关键词，或清掉筛选。</div>';
          setStatus("");
          state.done = true;
          countEl.textContent = "（0 个）";
          return;
        }

        render(data.items);
        /* 跟在「字体库」页签后面显示：字体库（328 个） */
        countEl.textContent = "（" + data.total + " 个）";

        if (state.offset >= data.total) {
          state.done = true;
          setStatus("已全部加载 · " + data.total + " 个家族");
        } else {
          setStatus("继续向下滚动加载");
        }
      })
      .catch(function (e) {
        setStatus(
          '<span style="color:#ff6b6b">加载失败：' +
            esc(e && e.message ? e.message : e) +
            "</span>"
        );
      })
      .then(function () {
        state.loading = false;
        /* 新加进来的卡片排进了样张队列，滚动前先把视口内的画出来 */
        scheduleFlush();
      });
  }

  /* ---------------- 筛选 ---------------- */

  var chips = document.querySelectorAll(".chip");
  var allChip = document.querySelector('.chip[data-key="all"]');

  Array.prototype.forEach.call(chips, function (chip) {
    chip.addEventListener("click", function () {
      var key = chip.getAttribute("data-key");
      var val = chip.getAttribute("data-val") || "";

      if (key === "all") {
        state.cat = "";
        state.lang = "";
        state.scope = "";
        state.health = "";
        state.dup = "";
        Array.prototype.forEach.call(chips, function (c) {
          c.classList.remove("is-active");
        });
        chip.classList.add("is-active");
        load(true);
        return;
      }

      var wasActive = chip.classList.contains("is-active");

      Array.prototype.forEach.call(chips, function (c) {
        if (c.getAttribute("data-key") === key) c.classList.remove("is-active");
      });
      if (allChip) allChip.classList.remove("is-active");

      if (wasActive) {
        state[key] = "";
      } else {
        chip.classList.add("is-active");
        state[key] = val;
      }

      var any =
        state.cat || state.lang || state.scope || state.health || state.dup;
      if (!any && allChip) allChip.classList.add("is-active");

      load(true);
    });
  });

  /* ---------------- 搜索 ---------------- */

  var timer = null;
  searchEl.addEventListener("input", function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      state.q = searchEl.value.trim();
      load(true);
    }, 220);
  });

  /* ---------------- 无限滚动 ---------------- */

  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(
      function (entries) {
        if (entries[0].isIntersecting && !state.done && !state.loading) {
          load(false);
        }
      },
      { rootMargin: "600px" }
    );
    io.observe(sentinel);
  } else {
    window.addEventListener("scroll", function () {
      if (state.done || state.loading) return;
      if (
        window.innerHeight + window.scrollY >
        document.body.offsetHeight - 600
      ) {
        load(false);
      }
    });
  }

  /* ---------------- 详情 ---------------- */

  function closeDrawer() {
    drawer.classList.remove("is-open");
    mask.classList.remove("is-open");
    /* 看过一个字体就刷新常用区：关掉抽屉马上能看到它排上来，
       否则用户用了几次都以为这个功能没生效 */
    loadFav();
    /* 清掉深链，但用 replaceState 免得每开一次详情就往历史里塞一条 */
    if (history.replaceState && /#font=/.test(location.hash)) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }

  document.getElementById("drawerClose").addEventListener("click", closeDrawer);
  mask.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeDrawer();
  });

  function row(k, v, mono) {
    return (
      '<div class="detail-row"><span class="k">' +
      esc(k) +
      '</span><span class="v' +
      (mono ? " mono" : "") +
      '">' +
      (typeof v === "string" ? esc(v) : v) +
      "</span></div>"
    );
  }

  function openDetail(id) {
    drawerBody.innerHTML = '<div style="color:#8b8b96;padding:20px 0">加载中…</div>';
    drawer.classList.add("is-open");
    mask.classList.add("is-open");

    /* 记到地址栏，刷新或分享链接能回到同一个字体 */
    if (history.replaceState) {
      var want = "#font=" + id;
      if (location.hash !== want) {
        history.replaceState(null, "", location.pathname + location.search + want);
      }
    }

    fetch(API + "/api/fonts/" + id)
      .then(function (r) {
        return r.json();
      })
      .then(function (f) {
        var displayName = f.familyZh || f.family || "";
        var html = "";

        html += '<div class="detail-title">' + esc(displayName) + "</div>";
        html += '<div class="detail-sub">' + esc(f.postScriptName) + "</div>";

        html +=
          '<div class="detail-preview"><img src="' +
          previewUrl(f.id, f.hasCJK ? "永和九年 岁在癸丑" : "Aa Bb Cc", 44, 360) +
          '" alt=""></div>';

        /* 文件内容完全相同的另一份：这种重复装两份纯属占空间 */
        var fileDupes = f.fileDupes || [];
        if (fileDupes.length) {
          var waste = (f.fileSize || 0) * fileDupes.length;
          html += '<div class="dup-note">';
          html +=
            "<b>磁盘上有 " +
            (fileDupes.length + 1) +
            " 份一模一样的文件</b><br>";
          html +=
            "逐字节相同，只是路径或文件名不同，多装几份不会让字体更好用" +
            (waste > 0 ? "，去掉多余的可省 " + fmtSize(waste) : "") +
            "。<br>";
          for (var d = 0; d < fileDupes.length; d++) {
            var df = fileDupes[d];
            html +=
              '<span class="dup-item" data-id="' +
              df.id +
              '" title="' +
              esc(df.filePath || "") +
              '">' +
              esc((df.fileName || df.postScriptName) + "  ·  " + (df.scope === "user" ? "用户级" : "系统级")) +
              "</span>";
          }
          html += "</div>";
        }

        /* 同家族字重 */
        var sibs = f.siblings || [];
        if (sibs.length > 1) {
          html +=
            '<div class="sib-title">该家族共 ' + sibs.length + " 个字重</div>";
          html += '<div class="sib-list">';
          for (var i = 0; i < sibs.length; i++) {
            var s = sibs[i];
            var active = s.id === f.id ? " is-active" : "";
            var marks = "";
            /* 两种重复要分清：名字撞车 vs 磁盘上有好几份相同文件 */
            if (s.duplicateOf) marks += '<span class="badge dup">同名</span>';
            if (s.hasFileDup) marks += '<span class="badge dup">双份</span>';
            if (s.health === "unregistered")
              marks += '<span class="badge warn">未注册</span>';
            if (s.health === "suspicious")
              marks += '<span class="badge warn">残片</span>';
            html +=
              '<button class="sib' +
              active +
              '" data-id="' +
              s.id +
              '">' +
              '<span class="sib-name">' +
              esc(s.label || s.subfamily || s.postScriptName) +
              "</span>" +
              marks +
              '<span class="sib-w">' +
              s.weightClass +
              "</span></button>";
          }
          html += "</div>";
        }

        /* 操作按钮紧跟字重选择，不用滚到抽屉最底部 */
        var actions = "";
        if (isCEP) {
          actions +=
            '<button class="btn primary" id="btnApply">应用到选中的文字</button>';
        }

        /*
         * 一个文件里有几个字重，决定了「卸载」到底删掉什么。
         * .ttc 集合一个文件能装十几个 face，删文件 = 这一组全没。
         * 按钮文案必须跟着变，不能一律叫「卸载这个字体」。
         */
        var packN = f.fileFaceCount || 1;
        var unLabel = packN > 1 ? "卸载整个文件" : "卸载这个字体";
        if (f.scope === "system") unLabel += "（需授权）";

        if (f.installedRecordId || f.scope === "user" || f.scope === "system") {
          actions +=
            '<button class="btn danger" id="btnUninstall" data-reset-label="' +
            unLabel +
            '">' +
            unLabel +
            "</button>";
        }
        if (actions) {
          html += '<div class="detail-actions">' + actions + "</div>";
        }

        if (packN > 1) {
          var packs = (f.fileFaces || [])
            .filter(function (x) {
              return !x.isSelf;
            })
            .map(function (x) {
              return x.subfamily;
            })
            .slice(0, 6);
          html +=
            '<div class="detail-note">这个文件是字体集合，里面还装着 ' +
            (packN - 1) +
            " 个字重：" +
            esc(packs.join("、")) +
            (f.fileFaces.length - 1 > packs.length ? " 等" : "") +
            "。字体文件是物理单位，Windows 只能按文件装卸，所以卸载会把这一组一起删掉 —— " +
            "想只去掉其中一个字重是做不到的。</div>";
        }

        if (f.scope === "system") {
          html +=
            '<div class="detail-note">这是 Windows 系统字体（C:\\Windows\\Fonts）。' +
            "卸载时会弹一次 UAC 授权框，需要用管理员权限拿到文件所有权再删。" +
            "删之前会先把文件备份到 FontDeck 目录。如果这是界面字体（Segoe UI、微软雅黑等），" +
            "删掉后系统文字可能变方块，谨慎操作。</div>";
        }

        html += row("家族名（英）", f.family);
        if (f.familyZh && f.familyZh !== f.family)
          html += row("本地名称", f.familyZh);
        html += row("字重", f.subfamily);
        html += row("分类", CAT_LABEL[f.category] || f.category);
        html += row("字重值", String(f.weightClass));
        html += row(
          "变量字体",
          f.isVariable
            ? "是" +
                ((f.variationAxes || [])
                  .map(function (a) {
                    return " " + a.tag;
                  })
                  .join("") || "")
            : "否"
        );
        html += row("字形数", (f.glyphCount || 0).toLocaleString());
        html += row("含中文字形", f.hasCJK ? "是" : "否");
        html += row("等宽", f.isFixedPitch ? "是" : "否");
        html += row("来源", f.scope === "user" ? "用户级" : "系统级");
        html += row(
          "状态",
          f.health === "ok"
            ? "正常"
            : f.health === "unregistered"
              ? "未注册（文件在，系统不认）"
              : f.health === "suspicious"
                ? "疑似残片"
                : "文件丢失"
        );
        html += row(
          "格式 / 大小",
          (f.format || "").toUpperCase() + " · " + fmtSize(f.fileSize)
        );
        if (f.collectionIndex > 0)
          html += row("集合索引", "TTC 第 " + f.collectionIndex + " 个");
        html += row("文件", f.filePath, true);

        /* 相似字体：字形轮廓算出来的，不是靠名字猜的 */
        var sim = f.similar || [];
        if (sim.length) {
          html += '<div class="sib-title">看起来相近的字体</div>';
          html += '<div class="sib-list">';
          for (var k = 0; k < sim.length; k++) {
            var sn = sim[k];
            var glyphText = sn.hasCJK ? "永" : "Aa";
            html +=
              '<button class="sim" data-id="' + sn.id + '">' +
              '<span class="sim-glyph"><img src="' +
              previewUrl(sn.id, glyphText, 30, 34) +
              '" alt=""></span>' +
              '<span class="sim-main">' +
              '<span class="sim-name">' +
              esc(sn.familyZh || sn.family || sn.postScriptName) +
              "</span>" +
              '<span class="sim-bar"><i style="width:' +
              Math.round(sn.score * 100) +
              '%"></i></span></span>' +
              '<span class="sim-score">' +
              Math.round(sn.score * 100) +
              "%</span></button>";
          }
          html += "</div>";
        }

        drawerBody.innerHTML = html;

        /* 字重切换 */
        var sibBtns = drawerBody.querySelectorAll(".sib");
        Array.prototype.forEach.call(sibBtns, function (b) {
          b.addEventListener("click", function () {
            openDetail(b.getAttribute("data-id"));
          });
        });

        /* 相似字体、重复副本：点一下直接跳过去 */
        var jumpBtns = drawerBody.querySelectorAll(".sim, .dup-item");
        Array.prototype.forEach.call(jumpBtns, function (b) {
          b.addEventListener("click", function () {
            openDetail(b.getAttribute("data-id"));
          });
        });

        var btn = document.getElementById("btnApply");
        if (btn && isCEP) {
          btn.addEventListener("click", function () {
            applyToSelection(f.postScriptName, btn);
          });
        }

        var unBtn = document.getElementById("btnUninstall");
        if (unBtn) {
          unBtn.addEventListener("click", function () {
            uninstallRecord(
              f.installedRecordId,
              unBtn,
              f.filePath,
              f.scope === "system",
              f.fileFaceCount || 1
            );
          });
        }
      })
      .catch(function (e) {
        drawerBody.innerHTML =
          '<div style="color:#ff6b6b">加载失败：' + esc(e.message) + "</div>";
      });
  }

  /* ---------------- AI 交互 ---------------- */

  function applyToSelection(psName, btn) {
    btn.disabled = true;
    btn.textContent = "应用中…";
    var safe = String(psName).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    var t0 = Date.now();

    /* 走 evalJsx 而不是直接碰 __adobe_cep__：iframe 里直调回调回不来 */
    evalJsx('fdApplyFont("' + safe + '")', 30000)
      .then(function (o) {
        btn.textContent = o && o.ok
          ? "已应用到 " + o.changed + " 处" + (o.failed ? "，" + o.failed + " 处失败" : "")
          : (o && o.error) || "失败";
        debugLog("apply", {
          ps: psName,
          ms: Date.now() - t0,
          ok: !!(o && o.ok),
          changed: o && o.changed,
          failed: o && o.failed,
          error: o && o.error,
          firstError: o && o.firstError,
          applied: o && o.applied
        });
        /* 失败也弹一下：按钮文字 2 秒就复位，用户根本来不及看清原因 */
        if (o && !o.ok) toast((o.error || "应用失败") + "（" + psName + "）", true);
        /* 真正把字体应用到画布上 —— 这是「常用」里最重的一票 */
        if (o && o.ok) hitUsage(psName, 3);
      })
      .catch(function (e) {
        btn.textContent = "失败：" + (e.message || e);
        debugLog("apply-error", {
          ps: psName,
          ms: Date.now() - t0,
          error: String((e && e.message) || e)
        });
        toast("应用失败：" + ((e && e.message) || e), true);
      })
      .then(function () {
        btn.disabled = false;
        setTimeout(function () {
          btn.textContent = "应用到选中的文字";
        }, 2200);
      });
  }

  /* ---------------- 安装 / 卸载 ---------------- */

  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  function toast(msg, isErr) {
    toastEl.textContent = msg;
    toastEl.className = "toast is-on" + (isErr ? " err" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.className = "toast";
    }, 3800);
  }

  /*
   * 安装：先预览，再批量装。
   *
   * 以前是「拖进来直接装」，问题有三个：装完才知道重名被拒；一个 .ttc 里
   * 装了哪些字重没人知道；多个文件按固定 1.5 秒延时排队，看不出装到第几个。
   * 现在先调 /api/inspect 把每个文件的家族/字重/体积/是否撞名摆出来，
   * 用户点一次「安装」后逐个装，逐条更新状态，最后统一刷一次列表。
   */
  var insMask = document.getElementById("insMask");
  var insList = document.getElementById("insList");
  var insGo = document.getElementById("insGo");
  var insCancel = document.getElementById("insCancel");
  var insSub = document.getElementById("insSub");
  var insBar = document.getElementById("insBar");
  var insProgress = document.getElementById("insProgress");

  var insRows = [];
  var insBusy = false;

  var INS_STATE = {
    pending: "待解析",
    parsing: "解析中…",
    ready: "可安装",
    conflict: "同名已存在",
    installing: "安装中…",
    done: "已安装",
    failed: "安装失败",
  };

  function insClose() {
    if (insBusy) return;
    insMask.classList.remove("is-on");
    insMask.hidden = true;
    insRows = [];
    insList.innerHTML = "";
    insSub.textContent = "";
    insProgress.hidden = true;
  }

  function insOpen(rows) {
    insRows = rows;
    insBusy = false;
    insMask.hidden = false;
    requestAnimationFrame(function () {
      insMask.classList.add("is-on");
    });
    insProgress.hidden = true;
    insBar.style.width = "0%";
    insRender();
    insInspectAll();
  }

  function insCounts() {
    var c = { ready: 0, done: 0, failed: 0, parsing: 0, conflict: 0 };
    for (var i = 0; i < insRows.length; i++) {
      var s = insRows[i].status;
      if (c[s] !== undefined) c[s]++;
    }
    return c;
  }

  function insMeta(row) {
    var info = row.info;
    /*
     * 先看 row.error：请求本身就没成功时（服务重启、连接被拒、响应不是 JSON），
     * info 压根不存在，以前这里会退化成一个「—」，用户完全看不出发生了什么。
     */
    if (row.error) return esc(row.error);
    if (!info) return esc(fmtSize(row.size));
    if (!info.ok) {
      var msg = info.error || "解析失败";
      /* 友好文案已经说清楚了就不带底层异常；说不清的才把原文附上，方便排查 */
      if (info.detail && msg === "读不出字体信息") {
        msg += "（" + String(info.detail).slice(0, 60) + "）";
      }
      return esc(msg);
    }

    /* 同一文件里的多款字体通常同族不同字重，取前三个家族名去重后展示 */
    var names = [];
    for (var i = 0; i < info.faces.length && i < 4; i++) {
      var f = info.faces[i];
      var n = f.familyZh && f.familyZh !== f.family ? f.familyZh : f.family;
      if (n && names.indexOf(n) < 0) names.push(n);
    }
    var parts = [names.join(" / ") || info.fileName];
    if (info.faces.length > 1) parts.push(info.faces.length + " 个字形");
    parts.push(fmtSize(info.fileSize));
    return esc(parts.join(" · "));
  }

  function insStateText(row) {
    /* 失败原因已经写在 meta 那行了，这里只给一句结论，别两行重复同一句话 */
    if (row.status === "failed") {
      /*
       * 解析阶段就挂的（文件读不了、接口没通）和真去装却装失败的，
       * 是两种完全不同的事。以前一律写「未安装」，用户会以为是安装环节出问题，
       * 其实是文件根本没读进来。
       */
      return row.failKind === "inspect" ? "不可安装" : "安装失败";
    }
    if (row.status === "conflict" && row.conflicts && row.conflicts.length) {
      /*
       * 字体名上面那行已经写了，这里再重复一遍只会被省略号截掉。
       * 说结论就够了：系统里已经有同名字体，所以不装。
       */
      return row.conflicts.length > 1
        ? "系统已有 " + row.conflicts.length + " 款"
        : "系统已有";
    }
    return INS_STATE[row.status] || row.status;
  }

  function insRender() {
    var html = "";
    for (var i = 0; i < insRows.length; i++) {
      var r = insRows[i];
      html +=
        '<div class="ins-row is-' +
        esc(r.status) +
        '">' +
        '<div class="ins-row-main">' +
        '<div class="ins-name">' +
        esc(r.name) +
        "</div>" +
        '<div class="ins-meta">' +
        insMeta(r) +
        "</div>" +
        "</div>" +
        '<div class="ins-state">' +
        '<span class="ins-state-text">' +
        esc(insStateText(r)) +
        "</span>" +
        /* 失败的行给一个就地重试：服务刚好在重启、U 盘刚插上，重来一次就好，
           不然用户只能取消再整批重选 */
        (r.status === "failed"
          ? '<button type="button" class="ins-retry" data-ins-retry="' +
            i +
            '">重试</button>'
          : "") +
        "</div>" +
        "</div>";
    }
    insList.innerHTML = html;

    var c = insCounts();
    if (insBusy) {
      insSub.textContent = "正在安装…";
    } else if (c.parsing) {
      insSub.textContent = "正在解析 " + c.parsing + " 个文件…";
    } else if (!insRows.length) {
      insSub.textContent = "";
    } else {
      var parts = ["共 " + insRows.length + " 个文件"];
      if (c.ready) parts.push("可安装 " + c.ready);
      if (c.done) parts.push("已装 " + c.done);
      if (c.failed) parts.push("失败 " + c.failed);
      if (c.conflict) parts.push("同名跳过 " + c.conflict);
      insSub.textContent = parts.join(" · ");
    }

    insGo.disabled = insBusy || c.parsing > 0 || c.ready === 0;
    insGo.textContent = insBusy
      ? "安装中…"
      : c.ready
      ? "安装 " + c.ready + " 个"
      : "安装";
    insCancel.disabled = insBusy;
  }

  /* 统一解包：非 JSON 响应也要能说出 HTTP 状态，别只留一句 "Unexpected token" */
  function insFetchJson(url, init) {
    return fetch(url, init).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        try {
          d = JSON.parse(t);
        } catch (e) {
          d = null;
        }
        if (!d) throw new Error("接口返回异常（HTTP " + r.status + "）");
        return d;
      });
    });
  }

  /* 已经是给用户看的话，就不要再套一层「预览失败：」 */
  function insFail(msg) {
    var e = new Error(msg);
    e.friendly = true;
    return e;
  }

  function insInspect(row) {
    if (row.path) {
      return insFetchJson(API + "/api/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: row.path }),
      });
    }
    /*
     * 0 字节就别发了：Chromium 在发请求之前就会拒掉，抛出来的只有一句
     * Failed to fetch，服务端连日志都没有，用户完全无从下手。
     */
    if (!row.file || !row.file.size) {
      return Promise.reject(
        insFail(
          "这个文件读进来是空的（0 字节），浏览器没拿到内容。" +
            "点右上角「+」从文件对话框选一次，或者先把文件复制到桌面再拖。"
        )
      );
    }
    return insFetchJson(API + "/api/inspect-raw", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent(row.name),
      },
      body: row.file,
    });
  }

  /* 解析结果 → 行状态。首次解析和「重试」共用一份判断，免得两边慢慢走偏 */
  function insApplyInspect(row, d) {
    row.info = d;
    row.failKind = "";
    if (!d || !d.ok) {
      row.status = "failed";
      row.failKind = "inspect";
      row.error = (d && d.error) || "解析失败";
    } else if (d.conflicts && d.conflicts.length) {
      row.status = "conflict";
      row.conflicts = d.conflicts;
    } else {
      row.status = "ready";
    }
  }

  function insApplyInspectError(row, e) {
    var raw = e && e.message ? e.message : String(e);
    row.status = "failed";
    row.failKind = "inspect";
    row.error = e && e.friendly ? raw : "预览失败：" + raw;
    /* 这种情况 info 是空的，必须把请求原貌记下来，不然查不出为什么 */
    debugLog("inspect-catch", {
      name: row.name,
      mode: row.path ? "path" : "file",
      path: row.path || "",
      size: row.size,
      hasFile: !!row.file,
      fileType: row.file ? String(row.file.type || "") : "",
      error: row.error,
    });
  }

  function insReprobe(row) {
    if (insBusy || !row || row.status === "parsing") return;
    row.status = "parsing";
    row.error = "";
    row.info = null;
    row.conflicts = null;
    insRender();
    insInspect(row)
      .then(function (d) {
        insApplyInspect(row, d);
      })
      .catch(function (e) {
        insApplyInspectError(row, e);
      })
      .then(function () {
        insRender();
      });
  }

  /* 串行解析：字体文件动辄十几 MB，同时发几个只会在本机互相抢磁盘 */
  function insInspectAll() {
    var i = 0;
    function next() {
      if (i >= insRows.length) {
        insRender();
        return;
      }
      var row = insRows[i++];
      row.status = "parsing";
      insRender();
      insInspect(row)
        .then(function (d) {
          insApplyInspect(row, d);
        })
        .catch(function (e) {
          insApplyInspectError(row, e);
        })
        .then(function () {
          insRender();
          setTimeout(next, 0);
        });
    }
    next();
  }

  function insInstall(row) {
    if (row.path) {
      return insFetchJson(API + "/api/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: row.path }),
      });
    }
    return insFetchJson(API + "/api/install-raw", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent(row.name),
      },
      body: row.file,
    });
  }

  function insRun() {
    if (insBusy) return;
    var todo = [];
    for (var i = 0; i < insRows.length; i++) {
      if (insRows[i].status === "ready") todo.push(insRows[i]);
    }
    if (!todo.length) return;

    insBusy = true;
    insProgress.hidden = false;
    insBar.style.width = "0%";
    insRender();

    var at = 0;
    var ok = 0;
    var fail = 0;

    function step() {
      if (at >= todo.length) {
        insBusy = false;
        insRender();
        toast(
          "已安装 " + ok + " 个字体" + (fail ? "，" + fail + " 个失败" : "") +
            /* 这句是必须的：装完字体 AI 的字体菜单不会自己刷新，用户会以为没装上 */
            (ok ? "。字体菜单里还没出现的话，完全退出 Illustrator 再打开" : ""),
          ok === 0 && fail > 0
        );
        /* 装完刷一次列表就够了：以前每个文件都刷一次，十来个文件会连刷十次 */
        if (ok) load(true);
        return;
      }

      var row = todo[at];
      row.status = "installing";
      insRender();

      insInstall(row)
        .then(function (d) {
          if (d && d.ok) {
            row.status = "done";
            ok++;
          } else {
            row.status = "failed";
            row.failKind = "install";
            row.error = (d && d.error) || "安装失败";
            fail++;
          }
        })
        .catch(function (e) {
          row.status = "failed";
          row.failKind = "install";
          row.error = "安装失败：" + (e.message || String(e));
          fail++;
          debugLog("install-catch", {
            name: row.name,
            mode: row.path ? "path" : "file",
            path: row.path || "",
            error: row.error,
          });
        })
        .then(function () {
          at++;
          insBar.style.width = Math.round((at / todo.length) * 100) + "%";
          insRender();
          setTimeout(step, 80);
        });
    }
    step();
  }

  insGo.addEventListener("click", insRun);
  insCancel.addEventListener("click", insClose);
  /* 行是每次重绘重建的，所以用事件委托，不能逐行绑定 */
  insList.addEventListener("click", function (e) {
    var el = e.target;
    while (el && el !== insList && !el.getAttribute("data-ins-retry")) {
      el = el.parentNode;
    }
    if (!el || el === insList) return;
    var at = Number(el.getAttribute("data-ins-retry"));
    if (isFinite(at) && insRows[at]) insReprobe(insRows[at]);
  });
  insMask.addEventListener("click", function (e) {
    if (e.target === insMask) insClose();
  });

  /*
   * 把选中的文件/路径转成预览列表。
   *
   * 拖进来的文件优先用它的真实路径。CEP 的 Chromium 会给 File 对象带上
   * file.path，有它就让服务端直接读本地文件：既不复制几十 MB 的字体，
   * 也绕开了「浏览器没拿到文件内容」这一类问题 —— 从 C:\Windows\Fonts
   * 这种受保护目录拖出来的 File，size 常常是 0，fetch 在发请求之前就报
   * Failed to fetch，连服务端日志都不会留下一条。
   */
  function insOpenWithFiles(files) {
    var rows = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!/\.(ttf|otf|ttc|otc)$/i.test(f.name)) continue;
      var p = "";
      try {
        p = String(f.path || "");
      } catch (e) {
        p = "";
      }
      rows.push({
        file: p ? null : f,
        path: p,
        name: f.name,
        size: f.size,
        status: "pending",
      });
    }
    if (!rows.length) {
      toast("拖进来的不是字体文件（支持 ttf / otf / ttc / otc）", true);
      return;
    }
    insOpen(rows);
  }

  function insOpenWithPaths(paths) {
    var rows = [];
    for (var i = 0; i < paths.length; i++) {
      var p = String(paths[i] || "");
      if (!p) continue;
      var nm = p.split(/[\\/]/).pop() || p;
      if (!/\.(ttf|otf|ttc|otc)$/i.test(nm)) continue;
      rows.push({ path: p, name: nm, status: "pending" });
    }
    if (!rows.length) {
      toast("没有可安装的字体文件", true);
      return;
    }
    insOpen(rows);
  }

  function pickFonts() {
    /* CEP 面板里能直接调 Adobe 的文件对话框，拿到真实本地路径 */
    if (
      window.cep &&
      window.cep.fs &&
      typeof window.cep.fs.showOpenDialog === "function"
    ) {
      var r = window.cep.fs.showOpenDialog(
        true,
        false,
        "选择要安装的字体（可多选）",
        "",
        ["ttf", "otf", "ttc", "otc"]
      );
      if (r && r.err === 0 && r.data && r.data.length) {
        insOpenWithPaths(r.data);
      }
      return;
    }

    /* 浏览器里用 file input + 二进制上传 */
    var input = document.createElement("input");
    input.type = "file";
    input.accept = ".ttf,.otf,.ttc,.otc";
    input.multiple = true;
    input.onchange = function () {
      var files = input.files;
      if (!files || !files.length) return;
      insOpenWithFiles(files);
    };
    input.click();
  }

  document.getElementById("btnInstall").addEventListener("click", pickFonts);

  /* 拖拽安装 */
  var dropHint = document.getElementById("dropHint");
  var dragDepth = 0;

  document.addEventListener("dragenter", function (e) {
    e.preventDefault();
    dragDepth++;
    if (dropHint) dropHint.classList.add("is-on");
  });

  document.addEventListener("dragover", function (e) {
    e.preventDefault();
  });

  document.addEventListener("dragleave", function (e) {
    e.preventDefault();
    dragDepth--;
    if (dragDepth <= 0) {
      dragDepth = 0;
      if (dropHint) dropHint.classList.remove("is-on");
    }
  });

  document.addEventListener("drop", function (e) {
    e.preventDefault();
    dragDepth = 0;
    if (dropHint) dropHint.classList.remove("is-on");

    var files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;

    /* 不再「拖进来直接装」：先出预览，确认了再装（见 insOpen） */
    insOpenWithFiles(files);
  });

  /*
   * 卸载的二次确认：第一次点变成「确认卸载」，5 秒内再点才真卸。
   * 不用 window.confirm —— CEP 里它会卡住整个面板线程。
   */
  function armUninstall(btn, run) {
    if (btn.getAttribute("data-armed")) {
      btn.removeAttribute("data-armed");
      btn.classList.remove("is-armed");
      clearTimeout(btn.__fdArm);
      run();
      return;
    }
    btn.__fdLabel = btn.__fdLabel || btn.textContent;
    btn.setAttribute("data-armed", "1");
    btn.classList.add("is-armed");
    btn.textContent = "确认卸载";
    clearTimeout(btn.__fdArm);
    btn.__fdArm = setTimeout(function () {
      if (!btn.getAttribute("data-armed")) return;
      btn.removeAttribute("data-armed");
      btn.classList.remove("is-armed");
      btn.textContent = btn.__fdLabel;
    }, 5000);
  }

  function unarmUninstall(btn) {
    btn.removeAttribute("data-armed");
    btn.classList.remove("is-armed");
    clearTimeout(btn.__fdArm);
    btn.textContent =
      btn.getAttribute("data-reset-label") || btn.__fdLabel || "卸载这个字体";
  }

  /* 卡片上的 × 已带确认层，这里只负责真的发请求 */
  function uninstallFamily(g, card, btn) {
    if (btn.getAttribute("data-busy")) return;
    btn.setAttribute("data-busy", "1");
    btn.textContent = "…";

    fetch(API + "/api/uninstall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family: g.key }),
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (d.ok) {
          var n = (d.done || []).length;
          var skip = d.skipped > 0 ? "（另有 " + d.skipped + " 个系统级字重没动）" : "";
          toast("已卸载「" + g.name + "」" + n + " 个文件，已移到备份目录，可还原" + skip);
          /* 先把卡片收掉，避免等列表重载时它还杵在那儿 */
          var slot = card.parentNode;
          if (slot) slot.remove();
          load(true);
        } else {
          btn.removeAttribute("data-busy");
          btn.textContent = "×";
          card.classList.remove("is-ask");
          toast(d.error || "卸载失败", true);
        }
      })
      .catch(function (e) {
        btn.removeAttribute("data-busy");
        btn.textContent = "×";
        card.classList.remove("is-ask");
        toast("卸载失败：" + e.message, true);
      });
  }

  function uninstallRecord(recordId, btn, path, isSystem, packN) {
    if (!btn.getAttribute("data-armed")) {
      armUninstall(btn, function () {
        uninstallRecord(recordId, btn, path, isSystem, packN);
      });
      /* 第一次点：把「会连带删掉几个字重」说在按钮上 */
      if ((packN || 1) > 1 && btn.getAttribute("data-armed")) {
        btn.textContent = "确认卸载 " + packN + " 个字重";
      }
      return;
    }

    btn.disabled = true;
    btn.textContent = isSystem ? "等 UAC 授权…" : "卸载中…";
    fetch(API + "/api/uninstall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(recordId ? { id: recordId } : { path: path }),
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (d.ok) {
          /* 字体确实卸掉了，但台账没写成时要老实说出来，不能只报「成功」 */
          var extra =
            (packN || 1) > 1 ? "（连同另外 " + (packN - 1) + " 个字重）" : "";
          toast(
            d.warning
              ? "已卸载" + extra + "，但" + d.warning
              : "已卸载" + extra + "，文件已移到备份目录，可还原",
            !!d.warning
          );
          closeDrawer();
          load(true);
        } else {
          btn.disabled = false;
          unarmUninstall(btn);
          toast(d.error || "卸载失败", true);
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        unarmUninstall(btn);
        toast("卸载失败：" + e.message, true);
      });
  }

  /* ---------------- 功能区切换 ---------------- */

  var tabs = document.querySelectorAll(".tab");

  function switchPane(pane) {
    Array.prototype.forEach.call(tabs, function (x) {
      x.classList.toggle("is-active", x.getAttribute("data-pane") === pane);
    });
    /* 给 body 打页签标记：CSS 靠它决定 tabs 要不要收下圆角
       （恢复页下方没有筛选条，tabs 就是那块的收口） */
    document.body.setAttribute("data-pane", pane);
    document.getElementById("pane-library").hidden = pane !== "library";
    document.getElementById("pane-recover").hidden = pane !== "recover";
    document.getElementById("pane-fix").hidden = pane !== "fix";
    /* 切回字体库时刷一次常用：刚在恢复里用过的字体应该已经排上来了 */
    if (pane === "library") loadFav();
    /* 切到恢复页 / 字体找回时顺手探一次桥，晚一点跑，避开面板刚打开时的忙 */
    if (pane === "recover" || pane === "fix") setTimeout(bridgeSelfCheck, 700);
  }

  Array.prototype.forEach.call(tabs, function (t) {
    t.addEventListener("click", function () {
      var target = t.getAttribute("data-pane");
      /* 用户自己点页签离开「字体找回」：取消装完后自动跳回恢复转曲 */
      if (target !== "fix") recFixOrigin = false;
      switchPane(target);
    });
  });

  /* #recover 直接打开恢复面板，方便收藏和分享 */
  if (location.hash === "#recover") switchPane("recover");
  else if (location.hash === "#fix") switchPane("fix");
  else document.body.setAttribute("data-pane", "library");

  /* 吸顶偏移不能写死。实测顶栏高 87.5px，而 tabs 的 top 写的是 92px ——
     中间 4.5px 的缝在滚动时会让下面的卡片整条透出来（用户圈的那条）。
     filters 同理，写 131 比真实值多 6.5px。这里按实测高度回写 CSS 变量，
     以后改顶栏内边距、或字号变化导致换行，都不用再手动同步这几个数。 */
  var lastSticky = "";
  function syncStickyTops() {
    var tb = document.querySelector(".topbar");
    var tabBox = document.getElementById("tabs");
    if (!tb || !tabBox) return;
    /* 用 rect.height 不用 offsetHeight：前者保留小数（顶栏实测 87.5），
       后者取整成 88，会留下 0.5px 的缝 —— 在 2x 屏上正好是一整条物理像素。 */
    var h1 = tb.getBoundingClientRect().height;
    var h2 = tabBox.getBoundingClientRect().height;
    /* 字体到位前后 tab 行高会变（实测 39.5 → 37），所以只在真的变了才写，
       避免 ResizeObserver 回调里写变量 → 再触发布局 → 再回调的死循环 */
    var key = h1 + "/" + h2;
    if (key === lastSticky) return;
    lastSticky = key;
    var root = document.documentElement.style;
    root.setProperty("--topbar-h", h1 + "px");
    root.setProperty("--tabs-h", h2 + "px");
  }
  syncStickyTops();
  window.addEventListener("resize", function () {
    lastSticky = "";   /* 尺寸可能变，强制重测 */
    syncStickyTops();
  });
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () {
      syncStickyTops();
    });
    var tbEl = document.querySelector(".topbar");
    var tabEl = document.getElementById("tabs");
    if (tbEl) ro.observe(tbEl);
    if (tabEl) ro.observe(tabEl);
  }
  /* 字体到位后行高可能变，补测一次 */
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      syncStickyTops();
    });
  }

  /* 早先这里挂了滚动监听，滚动时把吸顶块的下圆角收成直角来避免漏内容。
     现在改由 CSS 的 ::after 给板块间隙垫实底（连圆角被裁掉的三角一起盖住），
     圆角可以常驻，这段逻辑已不需要。 */

  /* ---------------- 恢复转曲 ---------------- */

  /*
   * 排列方向。跟着机器走、不跟版本走：用户上一次选了竖排，
   * 下次打开面板还是竖排。识别完成后不许改 —— 结果里的所有坐标、
   * 字体推荐、文本框方向都是按当时那个方向算出来的。
   */
  var ORIENT_KEY = "fd.recover.orientation";
  var recOrientation = "h";
  try {
    recOrientation = localStorage.getItem(ORIENT_KEY) === "v" ? "v" : "h";
  } catch (e) { /* localStorage 被策略关掉时按横排 */ }

  /* 发起识别用控件当前值；识别之后的一切操作必须用「这次识别实际用的方向」
     （recScan.orientation），否则用户拨一下开关却没重新识别，坐标和方向就对不上了。 */
  function isVertical() { return recOrientation === "v"; }
  function scanVertical() {
    return !!(recScan && recScan.orientation === "v");
  }

  function initOrient() {
    var opts = document.querySelectorAll(".rec-orient-opt");
    var hint = document.getElementById("recOrientHint");
    function paint() {
      for (var i = 0; i < opts.length; i++) {
        var on = opts[i].getAttribute("data-orient") === recOrientation;
        opts[i].classList.toggle("is-active", on);
        opts[i].setAttribute("aria-checked", on ? "true" : "false");
      }
      if (hint) {
        hint.textContent = isVertical()
          ? "从右到左读，列内从上到下；恢复成竖排文字。"
          : "从左到右读，恢复成横排文字。";
      }
    }
    for (var j = 0; j < opts.length; j++) {
      opts[j].addEventListener("click", function () {
        var next = this.getAttribute("data-orient") === "v" ? "v" : "h";
        if (next === recOrientation) return;
        recOrientation = next;
        try { localStorage.setItem(ORIENT_KEY, recOrientation); } catch (e) {}
        paint();
        /* 已有识别结果时必须提醒重新识别：结果里的坐标、字体推荐、
           文本框方向都是按上一个方向算的，直接拿去恢复会错位。 */
        if (recScan) {
          var st = document.getElementById("recStatus");
          if (st) {
            st.textContent =
              "方向已改为" + (isVertical() ? "竖排" : "横排") +
              "，请重新识别选中的转曲文字。";
            st.className = "rec-status is-warn";
          }
        }
      });
    }
    paint();
  }

  var recScanBtn = document.getElementById("recScanBtn");
  var recStatusEl = document.getElementById("recStatus");
  var recResultEl = document.getElementById("recResult");
  var recProgressEl = document.getElementById("recProgress");
  var recProgressBar = document.getElementById("recProgressBar");
  var recProgressText = document.getElementById("recProgressText");
  var recProgressPct = document.getElementById("recProgressPct");
  var recProgressTimer = null;
  var recWaitTimer = null;
  var recWaitStart = 0;
  /** AI 侧扫描结果（图片路径 + 轮廓框） */
  var recScan = null;
  /** 服务端识别结果 */
  var recChars = null;
  var recLines = null;
  /**
   * 行内分段结果。null = 不分段（走原来的整行恢复）。
   * 每项：{ box, doc, text, score, font, fontAlt, candidates }
   */
  var recSegments = null;
  /** 分段是「整行分数低、服务端自动拆的」还是用户手动点的（只影响提示文案） */
  var recSegAuto = false;
  /**
   * ps 名 → 垂直补偿量 lift（em）。
   *
   * AI 的文本框 visibleBounds 下边是「行框底」（基线 − descent×字号），
   * 不是字形墨迹底。恢复时直接拿它对位，整行会按该字体的 descender 上移，
   * 而且换字体偏移量就变。lift = descent + inkBottom（服务端按字体实测），
   * 恢复时用它把行框底补回墨迹位置。
   */
  var recLifts = {};
  /* ps 名 → 墨迹底相对基线的偏移（em，负数=墨迹底在基线下方）。
     横排定位改用基线锚点：墨迹底 = 基线 + inkBottom×字号。AI 的
     visibleBounds 底是含字体留白的行框底（实测比基线低约 0.5em），
    跟字体度量的 descent 不是一回事，拿它对位必然整体偏上。 */
  var recInkBottoms = {};
  /** ps 名 → 墨迹高/字号（em）。竖排字号按「单字墨迹高 ÷ 它」闭环 */
  var recInkHeights = {};
  /**
   * 恢复为可编辑文字后，原转曲对象怎么处理：
   *   keep   = 保留（默认，最安全）
   *   hide   = 隐藏（留在图层面板里，之后可手动显示找回）
   *   delete = 删除
   * 只在本次会话里记住选择，重新识别/重新渲染时保持。
   */
  var recSourceMode = "keep";
  /** 从恢复转曲点「去字体找回」后置为 true：字体装好后自动回去重新比对 */
  var recFixOrigin = false;
  /** 刚通过字体找回装好的字体（ps / 家族名）：重新比对完成后自动选中它 */
  var recInstalledHint = null;
  /** 在线识字体请求序号：新一次识别开始后，旧的在线结果直接丢弃 */
  var recOnlineSeq = 0;
  /** 在线候选的下载安装同时只跑一个，避免多个任务抢登录态和进度条 */
  var recOnlineDlBusy = false;
  /** 刚装完字体重新比对时跳过自动在线查询，避免低分结果反复触发识字体网 */
  var recSkipAutoOnlineOnce = false;

  function rememberLifts(list) {
    for (var i = 0; list && i < list.length; i++) {
      var c = list[i];
      if (!c || !c.postScriptName) continue;
      if (typeof c.descent !== "number" || typeof c.inkBottom !== "number") continue;
      recLifts[c.postScriptName] =
        Math.round((c.descent + c.inkBottom) * 1000) / 1000;
      recInkBottoms[c.postScriptName] =
        Math.round(c.inkBottom * 1000) / 1000;
      if (typeof c.inkHeight === "number") {
        recInkHeights[c.postScriptName] =
          Math.round(c.inkHeight * 1000) / 1000;
      }
    }
  }
  /* 最近一次识别的完整上下文，生成诊断日志时用 */
  var reportCtx = { geom: {}, recognize: {}, font: {}, apply: {}, ui: {} };

  function recStatus(msg, isErr) {
    recStatusEl.textContent = msg || "";
    recStatusEl.className = "rec-status" + (isErr ? " is-err" : "");
  }

  /**
   * 识别进度条。阶段是离散里程碑，不是真实耗时百分比；条上的流动光带
   * 负责表达「当前这一阶段还在跑」——服务端渲染识别可能要 10 秒以上，
   * 只给一个静止的数字会让人以为卡死。pct 传 null 表示收起。
   */
  function recProgress(pct, label) {
    if (recProgressTimer) clearTimeout(recProgressTimer);
    recProgressTimer = null;

    if (pct === null) {
      recProgressEl.hidden = true;
      recProgressBar.style.width = "0%";
      return;
    }

    var n = Math.max(0, Math.min(100, Math.round(pct)));
    recProgressEl.hidden = false;
    recProgressBar.style.width = n + "%";
    recProgressText.textContent = label || "处理中";
    recProgressPct.textContent = n + "%";

    if (n >= 100) {
      recProgressTimer = setTimeout(function () {
        recProgressEl.hidden = true;
        recProgressTimer = null;
      }, 700);
    }
  }

  /**
   * 服务端「渲染 + 识别」是一次长请求，中间没有任何回传：18 行俄语长文
   * 实测约 57 秒。只把进度条钉在 62% 会让人以为面板卡死，所以等待期间
   * 按耗时渐近推进数字，并把已用时写进文案；到 92% 后就停在那儿等结果。
   * 这是「还活着」的心跳，不是真实完成度，真完成仍以 100% 为准。
   */
  function recWaitBegin() {
    recWaitStop();
    recWaitStart = Date.now();
    recWaitTimer = setInterval(function () {
      var sec = Math.round((Date.now() - recWaitStart) / 1000);
      var n = 62 + 30 * (1 - Math.exp(-sec / 22));
      var label = "渲染与识别 · 已用时 " + sec + "s";
      if (sec >= 15) label += "（长文较慢）";
      recProgress(n, label);
    }, 1200);
  }

  function recWaitStop() {
    if (recWaitTimer) clearInterval(recWaitTimer);
    recWaitTimer = null;
  }

  /**
   * 调 ExtendScript 并等结果。
   *
   * 关键：这段代码跑在 iframe 里（UI 由本地服务提供），而 CEP 的
   * __adobe_cep__.evalScript 只在顶层扩展页真正绑定到 Host。
   * 在跨源 iframe 里那个对象存在、调用也不抛错，**回调却永远不回来** ——
   * 这就是之前「点了按钮干等、最后超时」的真正原因，跟 JSX 快慢无关。
   *
   * 所以这里分两条路：顶层直接调；iframe 用 postMessage 交给顶层执行。
   *
   * 超时是必须的：桥断或 Host 忙的时候，没有回调可用，只能靠它收场。
   */
  var BRIDGE_TAG = "__fontdeck_bridge__";
  var jsxSeq = 0;
  var jsxPending = {};

  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!d || d.tag !== BRIDGE_TAG || d.type !== "jsxResult") return;

    var p = jsxPending[d.id];
    if (!p) return;
    delete jsxPending[d.id];

    if (d.error) p.fail(new Error(String(d.error)));
    else p.parse(String(d.value == null ? "" : d.value));
  });

  function evalJsx(code, timeoutMs) {
    var timeout = timeoutMs || 8000;

    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;

      function done(fn, val) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(val);
      }

      function fail(msg) {
        done(reject, msg instanceof Error ? msg : new Error(msg));
      }

      function parse(text) {
        /* CEP 在脚本抛异常或函数不存在时回这个固定字符串 */
        if (text.indexOf("EvalScript error") >= 0) {
          fail("AI 侧脚本没加载，请完全退出 Illustrator 后重开");
          return;
        }
        try {
          done(resolve, JSON.parse(text));
        } catch (e) {
          fail("AI 返回无法解析" + (text ? "：" + text.slice(0, 100) : "（空）"));
        }
      }

      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            "Illustrator " +
              Math.round(timeout / 1000) +
              " 秒没回话。先看 Illustrator 里有没有没关的对话框；" +
              "都没有的话，把面板关掉再打开一次"
          )
        );
      }, timeout);

      /* --- 顶层页面：桥就在本窗口，直接调 --- */
      if (window.parent === window) {
        if (!window.__adobe_cep__ || typeof window.__adobe_cep__.evalScript !== "function") {
          fail("这个功能只能在 Illustrator 面板里用");
          return;
        }
        try {
          window.__adobe_cep__.evalScript(code, function (raw) {
            parse(String(raw == null ? "" : raw));
          });
        } catch (e) {
          fail(e);
        }
        return;
      }

      /* --- iframe：转交顶层执行 --- */
      if (!isCEP) {
        fail("这个功能只能在 Illustrator 面板里用");
        return;
      }

      var id = "jx" + ++jsxSeq;
      jsxPending[id] = { parse: parse, fail: fail };

      try {
        window.parent.postMessage(
          { tag: BRIDGE_TAG, type: "jsx", id: id, code: code },
          "*"
        );
      } catch (e) {
        delete jsxPending[id];
        fail(e);
      }
    });
  }

  /**
   * 识别选中的转曲文字。
   *
   * 走两步：先 fdPing 确认 AI 侧脚本活着（失败能立刻说清是脚本没加载），
   * 再 fdRecoverGeometry 只取路径坐标。
   *
   * 为什么不取图片：让 AI 导出 PNG 会卡死 UI 线程，回调永不返回。
   * 坐标交给服务端自己画，快且不会动用户文档。
   */
  function doRecoverScan() {
    recScanBtn.disabled = true;
    recResultEl.innerHTML = "";
    recStatus("");
    recProgress(8, "连接 Illustrator");
    reportCtx = { geom: {}, recognize: {}, font: {}, apply: {}, ui: {} };

    /*
     * 探活用 fdPingLite 而不是 fdPing：后者要读 app.textFonts.length，
     * 本机 1104 个 face 光枚举就要好几秒，用它当探活会把「慢」误报成「卡死」。
     * fdPingLite 只读 app.version，毫秒级。
     */
    evalJsx("fdPingLite()", 15000)
      .then(function (p) {
        if (!p || !p.ok) throw new Error((p && p.error) || "Illustrator 侧没准备好");
        if (!p.hasGeom) {
          throw new Error(
            "面板脚本是旧版，需要完全退出 Illustrator 再重新打开（不是关文档）"
          );
        }
        if (p.docs === 0) throw new Error("Illustrator 里没有打开的文档");
        reportCtx.appVersion = p.appVersion || "";
        recProgress(32, "读取路径坐标");
        return evalJsx("fdRecoverGeometry(4)", 45000);
      })
      .then(function (geom) {
        if (!geom || !geom.ok) throw new Error((geom && geom.error) || "读取选区失败");
        if (!geom.shapes || geom.shapes.length === 0) {
          throw new Error("选中的对象里没有填充路径");
        }

        recProgress(62, "渲染与识别");
        recWaitBegin();
        reportCtx.geom = geom;
        reportCtx.ui.orientation = recOrientation;

        geom.orientation = recOrientation;
        return fetch(API + "/api/recover/geometry", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(geom),
        });
      })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "识别失败");
        recChars = d.chars;
        /*
         * 只留真正有字的行。服务端偶尔会多给一条空行（比如大写字母上方
         * 重音自己成了一条带：FD-20261217-153721 的 É 撇），空行没有文字、
         * 没法恢复，还让「整行识别结果」多出一个空行 —— 输入框是 textarea，
         * 按 HTML 规矩会吞掉内容开头的那一个换行，于是框里 3 行、
         * recLines 4 行，后面按 li 对行号时整串错开一位：
         * 第 1 行文字配到「只有重音的窄带」的框，字体比对的整行图根本不是
         * 那行字，候选全被倾斜/角度门槛淘汰 → 静默退回兜底分（全 0.75 上下、
         * Top1 变成 Showcard Gothic 这种风马牛不相及的字体）；恢复也照错位
         * 的位置、字号摆框。所以在这里直接对齐，框和文字一一对应。
         */
        recLines = (d.lines || []).filter(function (l) {
          return l && String(l.text || "").trim();
        });
        recScan = d;
        /* 新一轮识别：上一轮的分段（尤其自动拆的）必须清掉，否则会拿旧段落点恢复 */
        recSegments = null;
        recSegAuto = false;
        reportCtx.recognize = d;
        renderRecoverResult(d, d);
        recWaitStop();
        recProgress(100, "识别完成");
        /* 字体匹配单独异步跑：它要 2 秒左右，不该卡住「先看到字」 */
        doMatchFont(d);
      })
      .catch(function (e) {
        var msg = e.message || String(e);
        reportCtx.ui.lastError = msg;
        recWaitStop();
        recProgress(null);
        recStatus(msg, true);
        recChars = null;
        recLines = null;
        recSegments = null;
        recSegAuto = false;
        /* 彻底失败时也得留一个报日志的入口，否则最需要反馈的时候反而没按钮 */
        if (!recResultEl.querySelector("#recReportBtn")) {
          renderRecoverResult({ chars: [], lines: [], stats: {} }, null);
        }
      })
      .then(function () {
        recScanBtn.disabled = false;
      });
  }

  function renderRecoverResult(d, scan) {
    var s = d.stats || {};
    var html = "";

    html += '<div class="rec-summary">';
    html += "<span>识别 <b>" + (s.chars || 0) + "</b> 个单元</span>";
    html += "<span>" + (d.orientation === "v" ? "列" : "行") +
      " <b>" + (s.rows || 0) + "</b></span>";
    if (s.emptyCount) html += "<span>空白 <b>" + s.emptyCount + "</b></span>";
    html += "<span>耗时 <b>" + (s.durationMs || 0) + "ms</b></span>";
    html += "</div>";

    /*
     * 整块文字被旋转 180° 时 OCR 会彻底崩（实测平均 0.176，读成
     * "areeaase"），字体比对、字号闭环、位置全被这串乱码带偏，用户会
     * 一次报「少字 / 认错 / 字体不对 / 字号不对 / 位置不对」五个问题。
     *
     * 按用户决定：旋转识别保持冻结，**不自动摆正**。这里只给结论 +
     * 翻正后读到的原文，让用户在 AI 里把稿子转正再识别 —— 这样恢复
     * 出来的文字方向和位置才与原稿一致，比自动翻正更干净。
     */
    var flipText = String(d.flipText || "");
    if (d.likelyFlipped180) {
      html += '<div class="rec-flipped">';
      html += "<b>整块文字倒置 180°</b>";
      html +=
        '<div class="rec-flipped-sub">当前结果不可用 —— 转正后点「重新识别」。</div>';
      if (flipText) {
        html +=
          '<div class="rec-flipped-text"><span>翻正后读到的原文</span><code>' +
          esc(flipText).replace(/\n/g, "<br>") +
          "</code></div>";
        html +=
          '<button type="button" id="recFlipFillBtn" class="rec-flip-btn">把这段原文填入</button>';
        html +=
          '<div class="rec-flipped-note">只填文字，字体仍需转正后重新识别。</div>';
      }
      html += "</div>";
    }

    /*
     * 整行识别结果放主位。
     * 西文逐字切框必然错（字母不等宽、空格无轮廓），只有整行识别能拿到
     * 带空格的完整句子；中文整行识别的置信度（0.82~0.93）也高于逐字（0.4~0.5）。
     */
    /* 和 recLines 用同一套过滤：有字的行才显示、才和下面 li 对齐 */
    var lines = (d.lines || []).filter(function (l) {
      return l && String(l.text || "").trim();
    });
    var lineText = lines
      .map(function (l) {
        return l.text || "";
      })
      .join("\n");
    if (lineText.replace(/\s/g, "")) {
      var topScore = 0;
      for (var li = 0; li < lines.length; li++) {
        topScore = Math.max(topScore, lines[li].score || 0);
      }
      /*
       * 置信度低时主动提醒粘原文。
       *
       * 字体比对是拿「识别出的整句话」去逐个渲染候选字体比对的，
       * 错一个字母，整行宽度和字形就全变，排名跟着歪；字号又靠整行
       * 宽度闭环，字体一错字号/位置看着也偏。实测一份 0.84 的英文稿，
       * 把 Weltop/Intlligent 改回 Welltop/Intelligent 后，
       * Top1 从 Aptos 变成 DM Sans，原第一名直接掉出前八。
       * 所以这个提示不是"建议"，是唯一的可靠解法。
       */
      var lowConf = topScore > 0 && topScore < 0.9;
      html += '<div class="rec-line">';
      html += '<div class="rec-line-head">';
      html +=
        '<span class="rec-line-title">' +
        (d.orientation === "v" ? "整列识别结果" : "整行识别结果") +
        "</span>";
      html +=
        '<span class="rec-line-score' +
        (lowConf ? " is-low" : "") +
        '">置信度 ' +
        Math.round(topScore * 100) +
        "%</span>";
      if (lowConf) {
        html +=
          '<span class="rec-line-warn">可能有错字，粘原文重算</span>';
      }
      html += "</div>";
      html +=
        '<textarea id="recLineText" class="rec-line-input" rows="' +
        Math.min(4, Math.max(2, lines.length)) +
        '" spellcheck="false">' +
        esc(lineText) +
        "</textarea>";
      html +=
        '<div class="rec-line-hint">' +
        (d.orientation === "v"
          ? "一列一行，从右列开始。恢复时直接用这里的内容，文本框会是竖排。"
          : "恢复时直接用这里的内容（空格、标点都在）。英文必须用这个；要逐格改字再展开下面。") +
        "</div>";
      /*
       * 行内分段：同一行里字号/字体不一样时要分开恢复。
       * 只支持单行（多行请先用「按行拆分」），控件只在单行时出现。
       */
      if (lines.length === 1) {
        html += '<div class="rec-splitbar">';
        html +=
          '<span class="rec-split-tip">字号或字体不一样？按空隙拆开</span>';
        html += '<span class="rec-split-actions">';
        html += '<button type="button" class="rec-split-btn" data-n="2">2 段</button>';
        html += '<button type="button" class="rec-split-btn" data-n="3">3 段</button>';
        html += "</span>";
        html += "</div>";
        html += '<div id="recSegBox" class="rec-segs"></div>';
      }
      html += "</div>";
    }

    /* 字体推荐的容器，稍后由 doMatchFont 异步填 */
    html += '<div id="recFontBox" class="rec-font"></div>';

    /* 逐字框降级为可折叠的校对区 */
    html +=
      '<details class="rec-raw"><summary>逐字校对（' +
      d.chars.length +
      " 格，英文不适用）</summary>";
    html += '<div class="rec-chars">';
    for (var i = 0; i < d.chars.length; i++) {
      var c = d.chars[i];
      var cls = "rec-char";
      if (!c.ch) cls += " is-empty";
      else if (String(c.ch).length > 1) cls += " is-low";
      else if (c.score < 0.32) cls += " is-low";
      var q = c.error ? "!" : Math.round((c.score || 0) * 100);
      html +=
        '<div class="' +
        cls +
        '" title="' +
        esc(c.error || "置信度 " + ((c.score || 0) * 100).toFixed(0) + "%") +
        '">' +
        '<input data-i="' +
        i +
        '" value="' +
        esc(c.ch) +
        '" maxlength="6" spellcheck="false">' +
        '<span class="q">' +
        q +
        "</span></div>";
    }
    html += "</div></details>";

    /* 整句回填：粘贴原文比逐格改快得多。
       有整行结果时直接覆盖整行输入框，否则按顺序填进逐字格。 */
    html += '<div class="rec-paste' + (lowConf ? " is-alert" : "") + '">';
    html +=
      '<input id="recPasteInput" class="rec-paste-input" spellcheck="false" ' +
      'placeholder="粘贴原文，一键填回（含标点）">';
    html += '<button class="btn" id="recPasteBtn">填入</button>';
    html += "</div>";
    html += '<div id="recPasteHint" class="rec-note" hidden></div>';

    html += '<div class="rec-apply-card">';
    html += '<div class="rec-source-row">';
    html += '<label class="rec-source-label" for="recSourceMode">恢复后原转曲</label>';
    html += '<select id="recSourceMode" class="rec-source-select">';
    html +=
      '<option value="keep"' +
      (recSourceMode === "keep" ? " selected" : "") +
      ">保留（默认）</option>";
    html +=
      '<option value="hide"' +
      (recSourceMode === "hide" ? " selected" : "") +
      ">隐藏</option>";
    html +=
      '<option value="delete"' +
      (recSourceMode === "delete" ? " selected" : "") +
      ">删除</option>";
    html += "</select></div>";

    html += '<div class="rec-actions">';
    html += '<button class="btn primary" id="recApplyBtn">恢复为可编辑文字</button>';
    html += '<button class="btn" id="recRescanBtn">重新识别</button>';
    html += "</div></div>";

    if (scan && scan.textFrames > 0) {
      html +=
        '<div class="rec-note">选区里还留着 ' +
        scan.textFrames +
        " 个真实文本框，它们不会被改动，只处理已转曲的部分。</div>";
    }
    html +=
      '<div class="rec-note">数字化表示置信度，低于 32 的会标黄、空白的标红；' +
      "一格出现多个字也标黄（多半是切框把两字并在一起），用上面的粘贴框最快。" +
      "改完字再点恢复；恢复出来的文字放在新图层，原转曲对象的保留 / 隐藏 / 删除由上方选项决定。</div>";

    /* 一键诊断日志：勾问题 → 生成 → 自动复制，直接粘给开发者 */
    html += '<div class="rec-feedback">';
    html +=
      '<button class="rec-feedback-toggle" id="recFeedbackToggle">这次识别有问题？生成诊断日志</button>';
    html += '<div id="recFeedbackBody" class="rec-feedback-body" hidden>';
    html += '<div class="rec-line-label">选一下出了什么问题（可多选）</div>';
    var issueList = [
      "识别不出 / 卡住没反应",
      "少字或多字",
      "文字认错",
      "字体不对",
      "字号或字距不对",
      "恢复后位置不对",
      "其他",
    ];
    html += '<div class="rec-issues">';
    for (var z = 0; z < issueList.length; z++) {
      html +=
        '<label><input type="checkbox" value="' +
        esc(issueList[z]) +
        '"><span>' +
        esc(issueList[z]) +
        "</span></label>";
    }
    html += "</div>";
    html +=
      '<input id="recFeedbackNote" class="rec-paste-input" placeholder="补充一句（可选），比如原文实际是什么">';
    html +=
      '<div class="rec-feedback-row"><button class="btn primary" id="recReportBtn">生成并复制日志</button></div>';
    html +=
      '<textarea id="recReportText" class="rec-report-text" rows="9" readonly hidden></textarea>';
    html += '<div id="recReportHint" class="rec-line-hint"></div>';
    html += "</div></div>";

    recResultEl.innerHTML = html;

    /* 倒转稿：一键把翻正识别到的原文填进整行框（跟「粘贴整句」同一条路） */
    var flipBtn = document.getElementById("recFlipFillBtn");
    if (flipBtn && flipText) {
      flipBtn.addEventListener("click", function () {
        var lineEl = document.getElementById("recLineText");
        if (!lineEl) return;
        lineEl.value = flipText;
        var hint = document.getElementById("recPasteHint");
        if (hint) {
          hint.hidden = false;
          hint.textContent = "已填入原文；字体仍需转正后重新识别。";
        }
        doMatchFont({ chars: [] });
      });
    }

    /* 行内分段按钮：单行才有，点一下按空隙拆开 */
    var splitBtns = recResultEl.querySelectorAll(".rec-split-btn");
    for (var sb = 0; sb < splitBtns.length; sb++) {
      splitBtns[sb].addEventListener("click", function () {
        doSplitLine(Number(this.getAttribute("data-n")), this);
      });
    }

    var fbToggle = document.getElementById("recFeedbackToggle");
    if (fbToggle) {
      fbToggle.addEventListener("click", function () {
        var b = document.getElementById("recFeedbackBody");
        if (b) b.hidden = !b.hidden;
      });
    }
    var repBtn = document.getElementById("recReportBtn");
    if (repBtn) repBtn.addEventListener("click", doReport);

    var srcModeEl = document.getElementById("recSourceMode");
    if (srcModeEl) {
      srcModeEl.value = recSourceMode;
      srcModeEl.addEventListener("change", function () {
        recSourceMode = this.value || "keep";
      });
    }
    document
      .getElementById("recApplyBtn")
      .addEventListener("click", doRecoverApply);
    document
      .getElementById("recRescanBtn")
      .addEventListener("click", doRecoverScan);
    document
      .getElementById("recPasteBtn")
      .addEventListener("click", fillFromPastedText);
    var lineTextEl = document.getElementById("recLineText");
    if (lineTextEl) {
      lineTextEl.addEventListener("change", function () {
        doMatchFont({ chars: [] });
      });
    }
    document
      .getElementById("recPasteInput")
      .addEventListener("keydown", function (e) {
        if (e.key === "Enter") fillFromPastedText();
      });
  }

  /**
   * 生成诊断日志并自动复制。
   * CEP 的 Chromium 里 navigator.clipboard 未必可用，execCommand("copy") 更稳；
   * 万一都失败，日志文本框会显示出来让用户手动全选复制。
   */
  function doReport() {
    var btn = document.getElementById("recReportBtn");
    var hint = document.getElementById("recReportHint");
    var ta = document.getElementById("recReportText");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "正在生成…";
    }
    if (hint) hint.textContent = "";

    var issues = [];
    var checked = recResultEl.querySelectorAll(".rec-issues input:checked");
    for (var i = 0; i < checked.length; i++) issues.push(checked[i].value);

    var noteEl = document.getElementById("recFeedbackNote");
    var lineEl = document.getElementById("recLineText");
    var fontSel = document.getElementById("recFontSel");
    var scriptEl = document.querySelector('script[src*="app.js"]');
    var uiVer = scriptEl
      ? (String(scriptEl.src).match(/v=(\d+)/) || [null, "?"])[1]
      : "?";

    var payload = {
      issues: issues,
      note: noteEl ? noteEl.value : "",
      appVersion: reportCtx.appVersion || "",
      uiVersion: "v" + uiVer,
      serviceGeneratedAt: "",
      env: collectEnv(),
      context: {
        geom: reportCtx.geom || {},
        recognize: reportCtx.recognize || {},
        font: reportCtx.font || {},
        apply: reportCtx.apply || {},
        ui: {
          lineText: lineEl ? lineEl.value : "",
          fontName: fontSel ? fontSel.value : "",
          /* 手动指定入口已移除，字段保留为空，兼容旧诊断日志结构 */
          fontManual: "",
          requestedFont: (reportCtx.ui && reportCtx.ui.requestedFont) || "",
          autoSegment: !!(reportCtx.ui && reportCtx.ui.autoSegment),
          lastError: (reportCtx.ui && reportCtx.ui.lastError) || "",
        },
      },
    };

    fetch(API + "/api/health")
      .then(function (r) {
        return r.json();
      })
      .then(function (h) {
        payload.serviceGeneratedAt = h.generatedAt || "";
        return payload;
      })
      .catch(function () {
        return payload;
      })
      .then(function (p) {
        return fetch(API + "/api/feedback/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(p),
        });
      })
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "生成失败");
        if (ta) {
          ta.hidden = false;
          ta.value = d.text;
        }
        var copied = false;
        try {
          if (ta) {
            ta.focus();
            ta.select();
            copied = document.execCommand("copy");
          }
        } catch (e) {}
        if (hint) {
          hint.textContent = copied
            ? "已复制到剪贴板 —— 直接粘贴给我就行（日志 " + d.id + "）"
            : "已生成，请全选下面的文本框复制（日志 " + d.id + "）";
        }
      })
      .catch(function (e) {
        if (hint) hint.textContent = "生成失败：" + (e.message || e);
      })
      .then(function () {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "生成并复制日志";
        }
      });
  }

  /**
   * 收集运行环境，写进诊断日志。
   *
   * 「界面不一样」「面板打不开」这类问题，答案基本都在这几行里：
   * 宿主 AI 版本、CEP 版本（决定 Chromium 新旧，进而决定 CSS 能用到哪些）、
   * 系统缩放（DPR）、面板宽度。以前报告里只有 AI 版本，其余靠猜。
   */
  function collectEnv() {
    var env = {};

    try {
      if (window.__adobe_cep__ && window.__adobe_cep__.getHostEnvironment) {
        var raw = window.__adobe_cep__.getHostEnvironment();
        env.host = typeof raw === "string" ? JSON.parse(raw) : raw;
      }
    } catch (e) {
      /* 非 CEP 环境（浏览器里调试） */
    }

    try {
      if (window.__adobe_cep__ && window.__adobe_cep__.getCurrentApiVersion) {
        env.cep = String(window.__adobe_cep__.getCurrentApiVersion());
      }
    } catch (e) {}

    var ua = navigator.userAgent || "";
    env.ua = ua;
    var m = ua.match(/Chrome\/([\d.]+)/);
    env.chrome = m ? m[1] : "";
    env.platform = navigator.platform || "";
    /* DPR 不是整数时说明系统开了缩放，面板字号会与设计稿不一致 */
    env.dpr = window.devicePixelRatio || 1;
    env.screen = screen.width + "x" + screen.height;
    env.panel = window.innerWidth + "x" + window.innerHeight;
    env.cpu = navigator.hardwareConcurrency || "";
    env.mem = navigator.deviceMemory || "";

    return env;
  }

  /**
   * 把用户粘贴的正确原文按字填入识别框。
   *
   * 用 Array.from 而不是 split("")：中文标点、英文、以及个别生僻字
   * 可能是代理对，split 会把它拆成两个残缺码元。
   *
   * 字数和框数不一致时仍然按顺序填，但明确告知差多少 ——
   * 差得多半意味着聚类阶段把两个字并成了一个框，或者漏切了标点，
   * 这时候光靠粘贴补不回位置，得重新识别。
   */
  function fillFromPastedText() {
    var el = document.getElementById("recPasteInput");
    var hint = document.getElementById("recPasteHint");
    if (!el) return;

    /* 整行模式下直接替换整行文本（含空格），不再逐格拆字 */
    var lineEl = document.getElementById("recLineText");
    if (lineEl) {
      var pasted = String(el.value || "").replace(/\r\n/g, "\n").trim();
      if (!pasted) return;
      lineEl.value = pasted;
      if (hint) {
        hint.hidden = false;
        hint.textContent = "已替换为原文，字体和字号重算中。";
      }
      el.value = "";
      /* 整行文本变了，字体比对必须重跑（它现在是拿这句话去渲染比对的） */
      doMatchFont({ chars: [] });
      return;
    }

    var chars = Array.from(String(el.value || "").replace(/[\r\n\t]/g, ""));
    if (chars.length === 0) return;

    var inputs = recResultEl.querySelectorAll(".rec-char input");
    var n = Math.min(chars.length, inputs.length);
    for (var i = 0; i < n; i++) {
      inputs[i].value = chars[i];
      var box = inputs[i].parentNode;
      box.classList.remove("is-empty", "is-low");
    }

    for (var j = n; j < inputs.length; j++) {
      inputs[j].value = "";
      inputs[j].parentNode.classList.add("is-empty");
    }

    if (hint) {
      if (chars.length === inputs.length) {
        hint.hidden = true;
        hint.textContent = "";
      } else {
        hint.hidden = false;
        hint.textContent =
          "原文 " +
          chars.length +
          " 字，识别 " +
          inputs.length +
          " 位，差 " +
          Math.abs(chars.length - inputs.length) +
          " 个；已按序填入前 " +
          n +
          " 位。差得多就重新识别。";
      }
    }

    /* 字变了，字体比对的参比字也该更新 */
    var updated = { chars: [] };
    for (var k = 0; k < recChars.length; k++) {
      var c = recChars[k];
      var box2 = recResultEl.querySelector('.rec-char input[data-i="' + k + '"]');
      updated.chars.push({
        ch: box2 ? box2.value : c.ch,
        score: c.score,
        box: c.box,
      });
    }
    doMatchFont(updated);
  }

  /* ---------------- 行内分段（一行里多套样式） ---------------- */

  /** POST JSON 小工具：拆段与逐段比对要调多次，避免每处重复 fetch 样板 */
  function postJson(pathname, body) {
    return fetch(API + pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json();
    });
  }

  /**
   * 把当前这一行按墨迹空隙拆成 n 段，每段独立识别、独立比对字体。
   *
   * 为什么不做「自动判断哪里换了样式」：实测这批转曲稿做不到 ——
   * 单一样式稿笔画只有 2px，字重差异 ±1px 与栅格噪声同量级；同一行
   * 字框高度被大小写/标点主导（波动可达 ±40%）；整行渲染比对又会因
   * 字距漂移整体对不齐。三条路都验证过且区分度不足，硬切必然误伤。
   * 所以改成「用户给段数，系统只在真实空白列下刀」：空白列一定存在
   * （词间、标点旁），每段必然是完整字形，不会切断笔画。
   */
  function doSplitLine(n, btn) {
    if (!recScan || !recScan.png) {
      toast("先识别一次再拆段", true);
      return;
    }
    if (!recLines || recLines.length !== 1) {
      toast("拆段只支持单行；多行请先用「按行拆分」", true);
      return;
    }
    var ln = recLines[0];
    if (!ln || !ln.box) return;
    var box = [ln.box.l, ln.box.t, ln.box.r, ln.box.b];

    /* 用户手动点的段数，提示文案就不再说是「自动拆的」 */
    recSegAuto = false;
    var host = document.getElementById("recSegBox");
    if (host) host.innerHTML = '<div class="rec-seg-loading">正在按空隙拆分…</div>';
    if (btn) {
      btn.disabled = true;
      btn.textContent = "拆分中…";
    }

    postJson("/api/recover/split-line", {
      png: recScan.png, box: box, n: n, vertical: scanVertical()
    })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "拆分失败");
        var segs = d.segments || [];
        if (segs.length < 2) throw new Error("没找到足够空隙，拆不开");
        var boxes = segs.map(function (s) {
          return [s.l, s.t, s.r, s.b];
        });
        return postJson("/api/recover/ocr-lines", {
          png: recScan.png,
          boxes: boxes,
          vertical: scanVertical(),
        }).then(function (o) {
          var ocr = (o && o.lines) || [];
          var scale = Number(recScan.scale) || 1;
          recSegments = segs.map(function (s, i) {
            return {
              box: s,
              text: (ocr[i] && ocr[i].text) || "",
              score: (ocr[i] && ocr[i].score) || 0,
              font: "",
              fontAlt: "",
              candidates: [],
              /* 段框是像素坐标，按 doc 线性换算（y 向上，所以用 b 差）。
                 横竖两路公式一样：段框本身已是原图像素坐标，方向只影响
                 AI 侧怎么排列，不影响坐标换算。 */
              doc: {
                x: ln.doc.x + (s.l - box[0]) / scale,
                y: ln.doc.y + (box[3] - s.b) / scale,
                w: (s.r - s.l) / scale,
                h: (s.b - s.t) / scale,
              },
            };
          });
          renderSegments();
          for (var k = 0; k < recSegments.length; k++) matchSegmentFont(k);
        });
      })
      .catch(function (e) {
        if (host) {
          host.innerHTML =
            '<div class="rec-seg-error">' + esc(e.message || String(e)) + "</div>";
        }
      })
      .then(function () {
        if (btn) {
          btn.disabled = false;
          btn.textContent = n + " 段";
        }
      });
  }

  /**
   * 采用服务端探测出来的分段（整行分数不可信时自动拆的）。
   *
   * 和用户手动点「2 段」的区别：文本、候选字体都已经在服务端算好了，
   * 这里只做像素框 → 文档坐标的换算，然后直接渲染成可编辑的段列表。
   * 用户仍能改文本、换字体、点「取消分段」回到整行结果。
   */
  function adoptAutoSegments(segs) {
    if (!recScan || !recScan.png || !recLines || recLines.length !== 1) return false;
    var ln = recLines[0];
    if (!ln || !ln.box || !ln.doc) return false;
    var box = [ln.box.l, ln.box.t, ln.box.r, ln.box.b];
    var scale = Number(recScan.scale) || 1;

    recSegments = segs.map(function (s) {
      var cand = s.candidates || [];
      rememberLifts(cand);
      return {
        box: { l: s.box[0], t: s.box[1], r: s.box[2], b: s.box[3] },
        text: s.text || "",
        score: s.score || 0,
        font: cand[0] ? cand[0].postScriptName : "",
        fontAlt: cand[0] ? cand[0].familyZh || cand[0].family || "" : "",
        fontFamily: cand[0] ? cand[0].family || cand[0].familyZh || "" : "",
        fontFull: cand[0]
          ? ((cand[0].family || "") + " " + (cand[0].subfamily || "")).trim()
          : "",
        candidates: cand,
        doc: {
          x: ln.doc.x + (s.box[0] - box[0]) / scale,
          y: ln.doc.y + (box[3] - s.box[3]) / scale,
          w: (s.box[2] - s.box[0]) / scale,
          h: (s.box[3] - s.box[1]) / scale,
        },
      };
    });
    if (recSegments.length < 2) {
      recSegments = null;
      return false;
    }
    recSegAuto = true;
    renderSegments();
    return true;
  }

  function renderSegments() {
    var host = document.getElementById("recSegBox");
    if (!host) return;

    var fontBox = document.getElementById("recFontBox");
    if (fontBox) fontBox.hidden = !!(recSegments && recSegments.length);

    if (!recSegments || !recSegments.length) {
      host.innerHTML = "";
      return;
    }

    var html =
      '<div class="rec-seg-head">已拆成 ' +
      recSegments.length +
      (recSegAuto ? " 段（整行分数低，自动拆开）" : " 段，每段独立字体/字号") +
      '<button type="button" id="recSegReset" class="rec-seg-reset">取消分段</button></div>';

    for (var i = 0; i < recSegments.length; i++) {
      var s = recSegments[i];
      html += '<div class="rec-seg" data-i="' + i + '">';
      html +=
        '<div class="rec-seg-meta">段 ' +
        (i + 1) +
        (s.score ? " · 置信度 " + Math.round(s.score * 100) + "%" : "") +
        "</div>";
      html +=
        '<input class="rec-seg-text" data-i="' +
        i +
        '" value="' +
        esc(s.text) +
        '" spellcheck="false">';
      html += '<select class="rec-seg-font" data-i="' + i + '">';
      if (!s.candidates || !s.candidates.length) {
        html += '<option value="">（比对字体中…）</option>';
      } else {
        for (var k = 0; k < s.candidates.length; k++) {
          var c = s.candidates[k];
          var nm = ((c.familyZh || c.family) + " " + (c.subfamily || "")).trim();
          html +=
            '<option value="' +
            esc(c.postScriptName) +
            '" data-alt="' +
            esc(c.familyZh || c.family || "") +
            '" data-family="' +
            esc(c.family || c.familyZh || "") +
            '" data-full="' +
            esc(((c.family || "") + " " + (c.subfamily || "")).trim()) +
            '"' +
            (c.postScriptName === s.font ? " selected" : "") +
            ">" +
            esc(nm) +
            " · " +
            c.rel +
            "%</option>";
        }
      }
      html += "</select></div>";
    }
    host.innerHTML = html;

    var texts = host.querySelectorAll(".rec-seg-text");
    for (var t = 0; t < texts.length; t++) {
      texts[t].addEventListener("change", function () {
        var i = Number(this.getAttribute("data-i"));
        if (recSegments[i]) {
          recSegments[i].text = this.value;
          /* 文本变了，字体比对的前提就变了，必须重算 */
          matchSegmentFont(i);
        }
      });
    }

    var sels = host.querySelectorAll(".rec-seg-font");
    for (var q = 0; q < sels.length; q++) {
      sels[q].addEventListener("change", function () {
        var i = Number(this.getAttribute("data-i"));
        var opt = this.options[this.selectedIndex];
        if (recSegments[i]) {
          recSegments[i].font = this.value;
          recSegments[i].fontAlt = opt ? opt.getAttribute("data-alt") || "" : "";
          recSegments[i].fontFamily = opt ? opt.getAttribute("data-family") || "" : "";
          recSegments[i].fontFull = opt ? opt.getAttribute("data-full") || "" : "";
        }
      });
    }

    var reset = document.getElementById("recSegReset");
    if (reset) {
      reset.addEventListener("click", function () {
        recSegments = null;
        recSegAuto = false;
        renderSegments();
      });
    }
  }

  /** 单独比对某一段的字体（各段样式不同，不能共用整行结果） */
  function matchSegmentFont(i) {
    var s = recSegments && recSegments[i];
    if (!s || !s.text || !recScan || !recScan.png) return;
    postJson("/api/recover/match", {
      png: recScan.png,
      chars: [],
      vertical: scanVertical(),
      lines: [
        { text: s.text, box: [s.box.l, s.box.t, s.box.r, s.box.b], weight: 1 },
      ],
    })
      .then(function (d) {
        if (!d || !d.ok || !d.candidates || !d.candidates.length) return;
        rememberLifts(d.candidates);
        s.candidates = d.candidates;
        if (!s.font) {
          s.font = d.candidates[0].postScriptName;
          s.fontAlt = d.candidates[0].familyZh || d.candidates[0].family || "";
          s.fontFamily = d.candidates[0].family || s.fontAlt;
          s.fontFull = (
            (d.candidates[0].family || "") +
            " " +
            (d.candidates[0].subfamily || "")
          ).trim();
        }
        renderSegments();
      })
      .catch(function () {
        /* 单段比对失败不影响其它段 */
      });
  }

  /**
   * POST 遇到网络层失败自动重试一次。
   *
   * 浏览器对 GET 会自动重连重发，**对 POST 不会** —— 连接恰好在发出或收回
   * 的瞬间断掉（机器满载、服务被看门狗重新拉起、休眠唤醒之后最常见），
   * fetch 就直接抛 TypeError: Failed to fetch，服务端日志里一行都没有。
   * 字体比对要跑 10~30 秒，撞上这个窗口的概率不低，所以在客户端补一次。
   *
   * 只在网络层失败时重试：服务端明确回了 4xx/5xx 说明它已经处理过，
   * 重发等于让它再算一遍。
   */
  function postRetry(url, body, triesLeft) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(function (e) {
      if (triesLeft <= 0) {
        var err = new Error("Failed to fetch");
        err.network = true;
        err.detail = (e && e.message) || String(e);
        throw err;
      }
      return new Promise(function (r) {
        setTimeout(r, 400);
      }).then(function () {
        return postRetry(url, body, triesLeft - 1);
      });
    });
  }

  /**
   * 把输入框里的每行文字，配到 recLines 里对应的那一行（带 box / doc）。
   * 正常情况行数一致、逐行对齐；用户改过字就按文字找同名的行；
   * 行数对不上（删了一行、又改了一行）时按顺序取还没用过的行，至少不整体错位。
   * 返回 [{ text, line }]，空行直接跳过。
   */
  function pairLineRows(uiTexts) {
    var out = [];
    if (!recLines || !recLines.length) return out;
    var used = {};
    function take(text, li) {
      var i;
      for (i = 0; i < recLines.length; i++) {
        if (!used[i] && String(recLines[i].text || "").trim() === text) {
          used[i] = 1;
          return recLines[i];
        }
      }
      for (i = li; i < recLines.length; i++) {
        if (!used[i]) {
          used[i] = 1;
          return recLines[i];
        }
      }
      for (i = 0; i < recLines.length; i++) {
        if (!used[i]) {
          used[i] = 1;
          return recLines[i];
        }
      }
      return null;
    }
    for (var k = 0; k < uiTexts.length; k++) {
      var t = String(uiTexts[k] || "").trim();
      if (!t) continue;
      var ln = take(t, k);
      if (ln) out.push({ text: t, line: ln });
    }
    return out;
  }

  /** 带着预填字体名跳到「字体找回」，装好后由字体找回自动切回并重新比对 */
  function openFontFix(pref) {
    recFixOrigin = !!(recScan && recChars);
    switchPane("fix");
    var input = document.getElementById("fixSearchInput");
    var hint = document.getElementById("fixSearchHint");
    if (input) {
      input.value = pref || "";
      try {
        input.focus();
        input.select();
      } catch (e) {}
      setTimeout(function () {
        try {
          if (input.scrollIntoView) input.scrollIntoView({ block: "center" });
        } catch (e2) {}
      }, 60);
    }
    if (hint) {
      hint.classList.remove("is-err");
      hint.textContent = recFixOrigin
        ? "已带入当前推荐字体名，可改成原字体名后点「搜索」。装好后会自动回到「恢复转曲」并重新比对。"
        : "";
    }
  }

  /**
   * 在线识字体（识字体网免费网页版）：只发最多 4 个代表字的裁剪图，
   * 不阻塞本机恢复流程；结果默认只展示前 3 个，其余收起，点右侧「下载」直接在当前页安装。
   */
  function runLikeFont(chars, lines) {
    if (!recScan || !recScan.png) return;
    var seq = ++recOnlineSeq;
    var box0 = document.getElementById("recOnlineBox");
    if (box0) {
      box0.innerHTML =
        '<div class="rec-online-head"><span class="rec-online-title">在线识字体</span>' +
        '<span class="rec-online-note">正在用识字体网比对代表字…</span></div>';
    }
    postRetry(
      API + "/api/recover/likefont",
      { png: recScan.png, chars: chars || [], lines: lines || [] },
      0
    )
      .then(function (r) {
        return r.json().catch(function () {
          return { ok: false, error: "在线识字体返回异常" };
        });
      })
      .then(function (d) {
        if (seq !== recOnlineSeq) return;
        var el = document.getElementById("recOnlineBox");
        if (!el) return;
        if (!d || !d.ok || !d.fonts || !d.fonts.length) {
          el.innerHTML =
            '<div class="rec-online-head"><span class="rec-online-title">在线识字体</span>' +
            '<span class="rec-online-note is-err">' +
            esc((d && d.error) || "在线识字体没找到结果，可点上面「在线查询」重试") +
            "</span></div>";
          return;
        }
        var list = d.fonts.slice(0, 12);
        var h =
          '<div class="rec-online-head"><span class="rec-online-title">在线识字体：' +
          list.length +
          ' 个候选</span><span class="rec-online-note">已用 ' +
          esc((d.glyphs || []).join("、")) +
          " 比对，点右侧「下载」直接安装</span></div>";
        h += '<div class="rec-online-list">';
        for (var i = 0; i < list.length; i++) {
          var f = list[i] || {};
          var sub = [];
          if (f.version) sub.push(f.version);
          if (f.license) sub.push(f.license);
          h +=
            '<div class="rec-online-item' +
            (i >= 3 ? " is-extra" : "") +
            '"' +
            (i >= 3 ? " hidden" : "") +
            ' data-name="' +
            esc(f.title || "") +
            '">' +
            '<span class="rec-online-rank">' +
            (i + 1) +
            "</span>" +
            '<span class="rec-online-name">' +
            esc(f.title || "") +
            "</span>" +
            (sub.length
              ? '<span class="rec-online-sub">' + esc(sub.join(" · ")) + "</span>"
              : "") +
            '<button type="button" class="rec-online-go rec-online-dl" data-idx="' +
            i +
            '">下载</button>' +
            "</div>";
        }
        h += "</div>";
        if (list.length > 3) {
          h +=
            '<button type="button" class="rec-online-more" id="recOnlineMore" aria-expanded="false">展开其余 ' +
            (list.length - 3) +
            " 个</button>";
        }
        h += '<div id="recOnlineProg" class="rec-online-prog"></div>';
        el.innerHTML = h;

        var moreBtn = el.querySelector("#recOnlineMore");
        if (moreBtn) {
          var onlineExpanded = false;
          moreBtn.addEventListener("click", function () {
            onlineExpanded = !onlineExpanded;
            var extras = el.querySelectorAll(".rec-online-item.is-extra");
            for (var x = 0; x < extras.length; x++) {
              extras[x].hidden = !onlineExpanded;
            }
            moreBtn.textContent = onlineExpanded
              ? "收起"
              : "展开其余 " + (list.length - 3) + " 个";
            moreBtn.setAttribute("aria-expanded", onlineExpanded ? "true" : "false");
          });
        }
        var dlBtns = el.querySelectorAll(".rec-online-dl");
        for (var j = 0; j < dlBtns.length; j++) {
          (function (btn) {
            btn.addEventListener("click", function () {
              var idx = Number(btn.getAttribute("data-idx"));
              recOnlineDownload(list[idx] || {}, btn, el);
            });
          })(dlBtns[j]);
        }
      })
      .catch(function () {
        if (seq !== recOnlineSeq) return;
        var el = document.getElementById("recOnlineBox");
        if (!el) return;
        el.innerHTML =
          '<div class="rec-online-head"><span class="rec-online-title">在线识字体</span>' +
          '<span class="rec-online-note is-err">在线识字体这次没连上，可点上面「在线查询」重试</span></div>';
      });
  }

  /**
   * 在线候选右侧「下载」：先按候选字体名在字客网找可下载条目，再复用字体找回的
   * 登录 → 下载 → 解压 → 安装进度条；全程留在恢复转曲页，装完自动重新比对。
   */
  function recOnlineDownload(f, btnEl, boxEl) {
    var title = String((f && f.title) || "").trim();
    if (!title) {
      toast("这个候选没有字体名，换个候选试试");
      return;
    }
    if (recOnlineDlBusy) {
      toast("正在下载另一个字体，稍等一下");
      return;
    }
    var progHost = boxEl && boxEl.querySelector("#recOnlineProg");
    if (!progHost) return;

    recOnlineDlBusy = true;
    btnEl.disabled = true;
    btnEl.textContent = "查找中…";
    progHost.innerHTML =
      '<div class="fix-row fix-hit-row">' +
      '<div class="fix-name">' +
      esc(title) +
      '<div class="fix-sub">正在字客网查找可下载的字体文件…</div></div>' +
      '<span class="fix-state">查找中…</span>' +
      "</div>";

    var row = progHost.querySelector(".fix-row");
    var entry = {
      name: title,
      row: row,
      stateEl: row.querySelector(".fix-state"),
      subEl: row.querySelector(".fix-sub"),
      dlBtn: btnEl,
      pickerBtn: null,
      busy: false,
      done: false,
      steps: null,
      prog: null,
      curKey: null,
      doneText: "已安装",
      retryText: "重试",
    };

    function failBeforeInstall(msg) {
      recOnlineDlBusy = false;
      btnEl.disabled = false;
      btnEl.textContent = "下载";
      entry.stateEl.textContent = "未找到";
      entry.stateEl.classList.add("is-err");
      entry.subEl.textContent = msg;
    }

    fixJson("/api/fontke/search?q=" + encodeURIComponent(title))
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "搜索字体失败");
        var hit =
          d.best && d.best.id
            ? d.best
            : (d.items || []).filter(function (x) {
                return x && x.id;
              })[0];
        if (!hit || !hit.id) {
          throw new Error("字客网没找到「" + title + "」的可下载文件，换个候选试试");
        }
        var sub = fixHitSub(hit);
        if (sub) entry.subEl.textContent = sub;
        entry.name = hit.name || title;
        fixInstallDirect(entry, hit, {
          onInstalled: function (info) {
            var fam = info.family || info.name || entry.name;
            recInstalledHint = {
              ps: info.ps || "",
              family: fam,
              name: fam || entry.name,
            };
            setTimeout(function () {
              recOnlineDlBusy = false;
              returnToRecoverAfterInstall(fam);
            }, 900);
          },
          onError: function () {
            recOnlineDlBusy = false;
          },
        });
      })
      .catch(function (e) {
        failBeforeInstall((e && e.message) || String(e || "搜索字体失败"));
      });
  }

  /** 猜原稿字体。慢（2 秒级），所以独立异步跑，不挡识别结果 */
  function doMatchFont(rec) {
    var host = document.getElementById("recFontBox");
    if (!host) return;
    recOnlineSeq++;
    var skipAutoOnline = recSkipAutoOnlineOnce;
    recSkipAutoOnlineOnce = false;

    var payload = {
      png: recScan.png,
      chars: [],
      vertical: scanVertical(),
      appjs: "55",  /* 诊断用：服务端日志据此确认面板加载的是哪一版脚本 */
    };

    /*
     * 逐字切片始终下发（不再只在没有整行结果时才传）。
     * 服务端拿它做「切片级字体比对」，这是区分字体的主证据（切片 0.8 权重）。
     * 以前竖排有整行结果时 chars 恒为空，服务端只能拿躺倒的整列图去比，
     * 相似度塌到 0.47、正确字体被埋 —— 横排整行图是正的所以没暴露。
     * 服务端对切片有去重 + 文本匹配校验，多传不会污染整行结果。
     */
    for (var ci = 0; ci < (rec.chars || []).length; ci++) {
      var cc = rec.chars[ci];
      if (!cc.ch || !cc.box) continue;
      payload.chars.push({
        ch: cc.ch,
        score: cc.score,
        box: [cc.box.l, cc.box.t, cc.box.r, cc.box.b],
      });
    }

    /*
     * 逐行比对：每行带自己的真实墨迹框和文本，服务端按墨迹面积加权。
     * 只拿第一行时，一旦那行文字有小错（比如 OCR 在左侧空白补出 "..."），
     * 整行形状就整体错位，所有字体挤成噪声；多行之间能互相纠偏。
     * 文本以面板里可编辑的为准，用户改过就用改过的。
     */
    var lineEl = document.getElementById("recLineText");
    if (lineEl && recLines && recLines.length) {
      var uiTexts = String(lineEl.value || "").split(/\r?\n/);
      var pairs = pairLineRows(uiTexts);
      var lineRows = [];
      for (var pi = 0; pi < pairs.length; pi++) {
        var ln = pairs[pi].line;
        if (!ln || !ln.box) continue;
        var lb = ln.box;
        lineRows.push({
          text: pairs[pi].text,
          box: [lb.l, lb.t, lb.r, lb.b],
          weight: (lb.r - lb.l) * (lb.b - lb.t),
        });
      }
      if (lineRows.length) {
        /* 字体比对是「每行 × 全部字体」渲染，18 行要 28 秒。
           按信息量取文字最长的 5 行，长行已带足字形与字宽特征。 */
        if (lineRows.length > 5) {
          lineRows.sort(function (a, b) {
            return b.text.length - a.text.length;
          });
          lineRows = lineRows.slice(0, 5);
        }
        payload.lines = lineRows;
      }
    }

    /* 切片已在上面始终下发；这里只兜底「既没有整行、又没有任何逐字」的空结果 */
    if (!payload.lines && payload.chars.length === 0) {
      host.innerHTML = "";
      return;
    }

    var busyFrom = Date.now();
    host.innerHTML =
      '<div class="rec-font-label is-busy">正在比对本机字体…<span class="rec-dots"></span></div>';

    /*
     * 比对要 10~30 秒（本机 783 个 face × 4 行）。这段时间界面只有几个点，
     * 用户会以为卡死 —— 实测报告里就写着「卡住没反应」。把秒数显示出来，
     * 等待就从「没反应」变成「在进行」。
     */
    var busyTimer = setInterval(function () {
      var el = host.querySelector(".rec-font-label.is-busy");
      if (!el) {
        clearInterval(busyTimer);
        return;
      }
      var s = Math.round((Date.now() - busyFrom) / 1000);
      el.innerHTML = "正在比对本机字体… " + s + " 秒<span class=\"rec-dots\"></span>";
    }, 1000);

    postRetry(API + "/api/recover/match", payload, 1)
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        clearInterval(busyTimer);
        if (!d || !d.ok) throw new Error((d && d.error) || "字体匹配失败");
        /* 把这次比对实际用的句子也带进诊断日志：OCR 错字会污染排名，
           用户粘原文重跑后能一眼看出「推荐基于哪句话」。 */
        reportCtx.font = d;
        /* 候选里带回来每个字体的垂直补偿量，恢复时按选中字体取用 */
        rememberLifts(d.candidates);
        if (payload.lines && payload.lines.length) {
          reportCtx.font.lines = payload.lines.map(function (x) {
            return { text: x.text };
          });
        }

        var list = d.candidates || [];
        /* 服务端给 12 个候选：字体识别是相似度推荐，真身常在第 7~10 位 */
        var top = list.slice(0, 12);
        if (top.length === 0) {
          host.innerHTML =
            '<div class="rec-missing-row"><span>本机没有原字体？</span>' +
            '<button type="button" class="rec-missing-link" id="recMissingGo">在线查询</button></div>' +
            '<div id="recOnlineBox" class="rec-online-box"></div>';
          var missEmptyBtn = document.getElementById("recMissingGo");
          if (missEmptyBtn) {
            missEmptyBtn.addEventListener("click", function () {
              runLikeFont(payload.chars, payload.lines);
            });
          }
          runLikeFont(payload.chars, payload.lines);
          return;
        }

        /*
         * 整行分数不可信时，服务端已经试过「按空隙拆成两段」并各自比对了。
         * 一段里混着粗体标题 + 常规正文时，整行只按一个字重渲染，正确字体
         * 会被整片挤到十几名开外（实测 0.48 → 分段后 0.94 / 0.82），
         * 这时直接采用分段结果，别让用户在错的推荐里挑。
         * 注意不要提前 return：整行那份候选仍要渲染好，用户点「取消分段」
         * 还得有东西可看，否则只剩一个停在「正在比对」的空壳。
         */
        var autoSegOk = false;
        if (d.segments && d.segments.segments && !recSegments) {
          autoSegOk = adoptAutoSegments(d.segments.segments);
        }

        /*
         * 正常稿的最高相似度在 0.84~0.99。低于 0.6 说明整行比对根本没
         * 找到像的字体（常见于识别文本乱码 / 字形被翻转 / 装饰字），
         * 但相对百分比照样显示「100%」—— 必须明说这批推荐不可信。
         */
        var html = "";
        if ((top[0].score || 0) < 0.6) {
          html +=
            '<div class="rec-font-unreliable">最高相似度 ' +
            Math.round((top[0].score || 0) * 100) +
            "%，这批推荐不可信，别直接用。</div>";
        }
        html += '<select id="recFontSel" class="rec-font-sel">';
        for (var k = 0; k < top.length; k++) {
          var f = top[k];
          var label = (f.familyZh || f.family) + " " + (f.subfamily || "");
          /*
           * 除了相似度，再标出「字重 / 字宽」吻合度：推荐错的时候，
           * 这两项能一眼说明是「字族不对」还是「字重不对、字宽不对」
           * （细体稿被粗体顶掉最常见）。
           */
          var extra = "";
          if (typeof f.weightFit === "number") {
            extra = " · 字重 " + Math.round(f.weightFit * 100) + "%";
          }
          if (typeof f.widthFit === "number") {
            extra += " 字宽 " + Math.round(f.widthFit * 100) + "%";
          }
          html +=
            '<option value="' +
            esc(f.postScriptName) +
            '" data-alt="' +
            esc(f.familyZh || f.family || "") +
            '" data-family="' +
            esc(f.family || f.familyZh || "") +
            '" data-full="' +
            esc(((f.family || "") + " " + (f.subfamily || "")).trim()) +
            '">' +
            esc(label.trim()) +
            " · " +
            f.rel +
            "%" +
            extra +
            "</option>";
        }
        html += "</select>";
        /* 缺原字体入口：留在当前页点「在线查询」，直接启动在线识字体，不跳字体找回 */
        html +=
          '<div class="rec-missing-row">' +
          '<span>本机没有原字体？</span>' +
          '<button type="button" class="rec-missing-link" id="recMissingGo">在线查询</button>' +
          "</div>";
        /* 在线识字体：本机置信度低于 90% 才自动在后台查，否则只保留上面的手动入口 */
        html += '<div id="recOnlineBox" class="rec-online-box"></div>';
        host.innerHTML = html;

        host.setAttribute("data-best", top[0].postScriptName);

        var missGoBtn = document.getElementById("recMissingGo");
        if (missGoBtn) {
          missGoBtn.addEventListener("click", function () {
            runLikeFont(payload.chars, payload.lines);
          });
        }

        /*
         * 面板下拉里的相对百分比 Top1 恒为 100%，所以这里用服务端原始匹配分
         * score < 0.90 作为「识别低于 90%」的阈值：高置信结果不再主动打识字体网，
         * 只保留上面的「在线查询」由用户手动触发；刚从字体找回装完字体后重比时不自动重查。
         */
        var autoOnline = !skipAutoOnline && (Number(top[0].score) || 0) < 0.9;
        if (autoOnline) {
          runLikeFont(payload.chars, payload.lines);
        }

        /* 刚从字体找回装好并回来重新比对：如果新字体在推荐列表里，自动选中 */
        if (recInstalledHint) {
          var wantPs = String(recInstalledHint.ps || "").toLowerCase();
          var wantFam = String(recInstalledHint.family || "").toLowerCase();
          var hintName = recInstalledHint.name || recInstalledHint.family || "新字体";
          var selNow = document.getElementById("recFontSel");
          var picked = false;
          if (selNow) {
            for (var oi = 0; oi < selNow.options.length; oi++) {
              var op = selNow.options[oi];
              var opFam = String(op.getAttribute("data-family") || "").toLowerCase();
              var opAlt = String(op.getAttribute("data-alt") || "").toLowerCase();
              if (
                (wantPs && String(op.value || "").toLowerCase() === wantPs) ||
                (wantFam && (opFam === wantFam || opAlt === wantFam))
              ) {
                selNow.selectedIndex = oi;
                picked = true;
                break;
              }
            }
          }
          recStatus(
            picked
              ? "「" + hintName + "」已装好并选中，确认后点「恢复为可编辑文字」"
              : "「" + hintName + "」已装好，但这次推荐的前 12 名里没有它；可在字体库确认已安装，或重新识别再试"
          );
          recInstalledHint = null;
        }

        /* 整行 UI 已经渲染好（取消分段时要用），现在把分段结果重新摆到最前 */
        if (autoSegOk) renderSegments();
      })
      .catch(function (e) {
        clearInterval(busyTimer);
        /*
         * 这里以前只打一行「字体比对失败：Failed to fetch」，用户看到的是
         * 一句英文、也不知道能不能重来。实际这一类失败几乎都是连接层断了
         * （机器忙、服务刚被看门狗拉起），重试一次就好，跟字体无关。
         */
        var raw = (e && e.message) || String(e);
        reportCtx.ui.lastError = "字体比对：" + raw;
        var text = e && e.network
          ? "字体服务这次没连上（不是识别出错），点下面重试即可。"
          : raw;
        host.innerHTML =
          '<div class="rec-font-error">' + esc(text) + "</div>" +
          '<button class="rec-font-retry" type="button">重试比对</button>';
        var retryBtn = host.querySelector(".rec-font-retry");
        if (retryBtn) {
          retryBtn.addEventListener("click", function () {
            doMatchFont(rec);
          });
        }
      });
  }

  function doRecoverApply() {
    var btn = document.getElementById("recApplyBtn");
    if (!btn || !recChars) return;

    /* 原转曲处理方式：以当前下拉框为准，非法值一律回退保留 */
    var recSrcModeEl = document.getElementById("recSourceMode");
    var recSrcMode = recSrcModeEl ? recSrcModeEl.value : recSourceMode;
    if (recSrcMode !== "hide" && recSrcMode !== "delete") recSrcMode = "keep";
    recSourceMode = recSrcMode;

    var inputs = recResultEl.querySelectorAll(".rec-char input");
    var items = [];

    /*
     * 分段模式优先：拆过的每一段都是一个独立 item，自带字体和落点。
     * 只要 items 非空，后面的整行/逐字分支就不会再往里加。
     */
    if (recSegments && recSegments.length) {
      for (var si = 0; si < recSegments.length; si++) {
        var sg = recSegments[si];
        if (!sg || !String(sg.text || "").trim() || !sg.doc) continue;
        items.push({
          ch: sg.text,
          /* 每段独占一行：不给 row，AI 侧会按 y 容差把两段并回同一个文本框，
             字体只剩第一段的，整行还会被 tracking 硬拉宽 */
          row: si,
          x: round2(sg.doc.x),
          y: round2(sg.doc.y),
          w: round2(sg.doc.w),
          h: round2(sg.doc.h),
          font: sg.font || "",
          fontAlt: sg.fontAlt || "",
          fontFamily: sg.fontFamily || sg.fontAlt || "",
          fontFull: sg.fontFull || "",
          lift: recLifts[sg.font] || 0,
          inkBottom: recInkBottoms[sg.font] || 0,
          inkHeight: recInkHeights[sg.font] || 0,
        });
      }
      if (items.length === 0) {
        recStatus("分段还没有文本，先补上每段内容", true);
        return;
      }
    }

    /* 字体直接用推荐下拉里选中的那个；都没选就走 AI 当前默认字体。
       下拉里每一项都带 data-alt / data-family / data-full，AI 侧可以据此
       做别名与家族回读校验。 */
    var sel = document.getElementById("recFontSel");
    var fontName = sel ? sel.value : "";
    var opt = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
    var fontAlt = opt ? opt.getAttribute("data-alt") || "" : "";
    var fontFamily = opt ? opt.getAttribute("data-family") || "" : "";
    var fontFull = opt ? opt.getAttribute("data-full") || "" : "";

    /*
     * 优先整行恢复：一行一个 item，空格和标点完整。
     * 这样 fdRecoverApply 里的 n=1，字号由整行墨迹宽闭环决定、
     * tracking 不参与，英文的字距完全交给字体本身，最贴近原稿。
     */
    var fromLine = items.length > 0;
    var lineEl = fromLine ? null : document.getElementById("recLineText");
    if (lineEl && recLines && recLines.length) {
      var texts = String(lineEl.value || "").split(/\r?\n/);
      var pairs = pairLineRows(texts);
      for (var pi = 0; pi < pairs.length; pi++) {
        var ln = pairs[pi].line;
        if (!ln || !ln.doc) continue;
        items.push({
          ch: pairs[pi].text,
          row: pi,
          x: round2(ln.doc.x),
          y: round2(ln.doc.y),
          w: round2(ln.doc.w),
          h: round2(ln.doc.h),
          charH: round2(ln.charH || 0),
          font: fontName,
          fontAlt: fontAlt,
          fontFamily: fontFamily || fontAlt,
          fontFull: fontFull,
          /* 行框底 → 墨迹底的垂直补偿（em），见 recLifts 注释 */
          lift: recLifts[fontName] || 0,
          inkBottom: recInkBottoms[fontName] || 0,
          inkHeight: recInkHeights[fontName] || 0,
        });
      }
      fromLine = items.length > 0;
    }

    if (!fromLine) {
      for (var i = 0; i < inputs.length; i++) {
        var idx = Number(inputs[i].getAttribute("data-i"));
        var ch = inputs[i].value;
        if (!ch) continue;
        var c = recChars[idx];
        if (!c || !c.doc) continue;
        items.push({
          ch: ch,
          x: round2(c.doc.x),
          y: round2(c.doc.y),
          w: round2(c.doc.w),
          h: round2(c.doc.h),
          font: fontName,
          fontAlt: fontAlt,
          fontFamily: fontFamily || fontAlt,
          fontFull: fontFull,
          lift: recLifts[fontName] || 0,
          inkBottom: recInkBottoms[fontName] || 0,
          inkHeight: recInkHeights[fontName] || 0,
        });
      }
    }

    if (items.length === 0) {
      recStatus("没有可恢复的内容", true);
      return;
    }

    btn.disabled = true;
    btn.textContent = "正在创建文字…";
    recStatus("");

    /* 分段信息进诊断日志：以后「某一段字体不对」能直接看到当时拆了几段 */
    reportCtx.ui.requestedFont = fontName;
    reportCtx.ui.autoSegment = !!recSegAuto;
    if (recSegments && recSegments.length) {
      reportCtx.ui.segments = recSegments.map(function (s) {
        return {
          text: s.text,
          font: s.font,
          score: Math.round((s.score || 0) * 100) / 100,
        };
      });
    }

    /*
     * fdRecoverApply 收的是一个 JSON 数组字符串。
     * 外面再套一层 JSON.stringify，把字符串变成合法的 JS 字面量参数。
     */
    /*
     * 方向跟着这一批 items 一起下发给 AI：竖排时 fdRecoverApply 会建
     * 竖排文本框、按列高闭环字号、列间从右到左摆放。
     */
    for (var oi = 0; oi < items.length; oi++) {
      items[oi].orientation = scanVertical() ? "v" : "h";
    }
    var arg = JSON.stringify(JSON.stringify(items));
    var srcArg = JSON.stringify(recSrcMode);

    evalJsx("fdRecoverApply(" + arg + "," + srcArg + ")", 45000)
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || "恢复失败");
        reportCtx.apply = r;
        /* 恢复成功后给用到的字体记一票：分段时每段各算一次 */
        if (recSegments && recSegments.length) {
          for (var hi = 0; hi < recSegments.length; hi++) {
            hitUsage(recSegments[hi].font, 2);
          }
        } else {
          hitUsage(fontName, 2);
        }
        /* 一大段成功说明不再占版面（用户要求精简）。按钮短暂反馈即可，
           字体 / 字号 / 字距 / 行宽这些校准值仍完整写进诊断日志。 */
        recStatus("");
        if (r.errors && r.errors.length) {
          /* 字体问题单独说清楚：这是「恢复出来和面板显示不一样」的唯一原因，
             混在「有 N 处问题」里用户根本不知道该改什么 */
          var fontErr = "";
          for (var ei = 0; ei < r.errors.length; ei++) {
            if (String(r.errors[ei]).indexOf("字体") === 0) {
              fontErr = String(r.errors[ei]);
              break;
            }
          }
          var badMsg = fontErr
            ? fontErr.replace("字体被替换:", "字体没应用上，实际用了 ") +
              "（本机 AI 里没有这个字体：刚装好请完全退出 Illustrator 再打开；否则换一个字体，或点字体下拉下面的「在线查询」）"
            : "有 " + r.errors.length + " 处问题：" + r.errors.slice(0, 2).join("；");
          if (r.sourceSkipped === "partial") {
            badMsg += "；部分行没恢复成功，原转曲已保留（未执行隐藏 / 删除）";
          }
          recStatus(badMsg, true);
        } else if (
          r.calib &&
          r.calib.targetW > 0 &&
          r.calib.actualW > 0 &&
          Math.abs(r.calib.actualW - r.calib.targetW) / r.calib.targetW > 0.1
        ) {
          /* 宽度闭环没收敛以前是静默的，用户只看到「又小又挤」却不知道为什么 */
          recStatus(
            "宽度没对上（" +
              r.calib.actualW +
              " → " +
              r.calib.targetW +
              "pt），文字会偏小或偏挤：多半是识别文本缺字、字体不对，或稿子需要转正",
            true
          );
        } else if (
          r.sourceAction &&
          r.sourceAction !== "keep" &&
          r.sourceAffected > 0
        ) {
          recStatus(
            r.sourceAction === "delete"
              ? "已恢复为可编辑文字，并删除 " + r.sourceAffected + " 个原转曲对象"
              : "已恢复为可编辑文字，并隐藏 " + r.sourceAffected + " 个原转曲对象"
          );
        } else if (r.sourceSkipped === "partial") {
          recStatus(
            "部分行没有恢复成功，原转曲已保留（未执行隐藏 / 删除）",
            true
          );
        }
        btn.textContent = "已恢复";
        setTimeout(function () {
          btn.disabled = false;
          btn.textContent = "恢复为可编辑文字";
        }, 2400);
      })
      .catch(function (e) {
        recStatus(e.message || String(e), true);
        btn.disabled = false;
        btn.textContent = "恢复为可编辑文字";
      });
  }

  function round2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
  }

  /**
   * 打开恢复页时静默探一次桥。
   *
   * 目的很实际：前两次故障都表现为「点了按钮就没下文」，用户没法判断
   * 是脚本没更新、AI 忙、还是桥断了。这里提前把结论摆出来：
   *   - 脚本是旧版 → 直接说「要完全退出 AI 再打开」
   *   - 桥没响应 → 说「暂时没响应，点按钮可以再试」，不标红（刚启动时正常）
   * 探活本身用 fdPingLite，毫秒级，不会反过来把 AI 拖住。
   */
  var bridgeChecked = false;
  function bridgeSelfCheck() {
    if (!isCEP || bridgeChecked) return;
    bridgeChecked = true;
    evalJsx("fdPingLite()", 20000)
      .then(function (p) {
        if (!p || !p.ok) {
          recStatus("Illustrator 报了错：" + ((p && p.error) || "未知"), true);
          return;
        }
        if (p.hasGeom === 0) {
          recStatus("面板脚本还是旧版 —— 需要完全退出 Illustrator 再重新打开（不是关文档）", true);
          return;
        }
        /* 成功也给一句，不然用户不知道到底通没通 */
        recStatus("已连上 Illustrator " + p.appVersion + "，选中转曲文字就能识别");
        setTimeout(function () {
          if (recStatusEl.textContent.indexOf("已连上") === 0) recStatus("");
        }, 5000);
      })
      .catch(function (e) {
        /* 不标红：面板刚打开时 AI 可能正在忙，这个结论还不够确定 */
        recStatus("Illustrator 暂时没响应（" + (e.message || e) + "）。点按钮可以再试一次。");
        bridgeChecked = false;
      });
  }

  recScanBtn.addEventListener("click", doRecoverScan);

  /* ---------------- 合并 / 拆分 ---------------- */

  var recLayoutStatusEl = document.getElementById("recLayoutStatus");

  function layoutStatus(msg, isErr, isOk) {
    recLayoutStatusEl.textContent = msg || "";
    recLayoutStatusEl.className =
      "rec-status" + (isErr ? " is-err" : isOk ? " is-ok" : "");
  }

  function runLayout(fnCode, btn, okText, requireV) {
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "处理中…";
    layoutStatus("正在处理…");

    /* 拆分必须先确认 AI 里是新脚本：v1 的拆分会让 Illustrator 原生闪退 */
    var guard = requireV
      ? evalJsx("fdLayoutVersion()", 10000)
          .catch(function () {
            return null;
          })
          .then(function (v) {
            if (!v || !v.ok || Number(v.v || 0) < requireV) {
              throw new Error(
                "Illustrator 里还是旧脚本，请完全退出 AI 再重开（旧版按行拆分会让 AI 闪退）"
              );
            }
          })
      : Promise.resolve();

    guard
      /* 合并/拆分要逐行建文本框，几十行会明显慢，别用默认的 8 秒 */
      .then(function () {
        return evalJsx(fnCode, 30000);
      })
      .then(function (r) {
        if (!r || !r.ok) {
          var msg = (r && r.error) || "操作失败";
          /* AI 侧逐行失败的原因别吞掉，否则用户只看到一句笼统的失败 */
          if (r && r.errors && r.errors.length) {
            msg += "（" + r.errors.slice(0, 3).join("；") + "）";
          }
          throw new Error(msg);
        }
        layoutStatus(okText(r), false, true);
      })
      .catch(function (e) {
        layoutStatus(e.message || String(e), true);
      })
      .then(function () {
        btn.disabled = false;
        btn.textContent = label;
      });
  }

  var recMergeBtn = document.getElementById("recMergeBtn");
  var recSplitBtn = document.getElementById("recSplitBtn");

  recMergeBtn.addEventListener("click", function () {
    runLayout("fdMergeTexts()", recMergeBtn, function (r) {
      return (
        "已合并 " +
        r.merged +
        " 个文本框为 " +
        (r.lines || 1) +
        " 行（原框已隐藏保留）"
      );
    });
  });

  recSplitBtn.addEventListener("click", function () {
    runLayout("fdSplitTextLines()", recSplitBtn, function (r) {
      return (
        "已拆成 " +
        r.created +
        " 个文本框，位置按" +
        (r.mode || "行距推算") +
        "还原，在图层「" +
        r.layer +
        "」"
      );
    }, 2);
  });

  /* ---------------- 启动 ---------------- */

  /*
   * 心跳：服务空闲 30 分钟会自动退出，只要界面还开着就定期打一下，
   * 免得用户切出去干别的回来发现连不上了。
   */
  setInterval(function () {
    fetch(API + "/health").catch(function () {
      /* 服务真挂了也不弹提示，用户下次操作会自然报错 */
    });
  }, 3 * 60 * 1000);

  /* ---------------- 首次打开的一次性欢迎卡 ---------------- */

  /*
   * 只在真正第一次打开面板时出现。
   *
   * 标记存 localStorage：CEP 里它跟着 origin（http://127.0.0.1:47615）走，
   * 换版本、重装面板都不会重弹 —— 和「跳过这个版本」用的是同一套机制。
   * 用户明确要求「跟机器走，不跟版本走」，所以不要改用 data 目录里的文件
   * （data 是跟着 app\<版本> 走的，升级就会重弹）。
   */
  var WELCOME_KEY = "fontdeck.welcome.seen";

  function initWelcome() {
    var el = document.getElementById("welcome");
    if (!el) return;

    /* 调试用：?welcome=1 强制再看一次，不用去清 localStorage */
    var forced = /[?&]welcome=1\b/.test(location.search || "");

    var seen = false;
    try {
      seen = localStorage.getItem(WELCOME_KEY) === "1";
    } catch (e) {
      /* localStorage 被策略关掉时，宁可每次都弹也别报错挡住界面 */
    }
    if (seen && !forced) return;

    /*
     * 一显示就记「已看过」，不等用户点按钮。
     * 否则用户看完直接把面板关了，下次还会弹 —— 那就不是「只弹一次」了。
     */
    try {
      localStorage.setItem(WELCOME_KEY, "1");
    } catch (e) {}

    el.hidden = false;
    requestAnimationFrame(function () {
      el.classList.add("is-on");
    });

    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      el.classList.remove("is-on");
      setTimeout(function () {
        el.hidden = true;
      }, 220);
    }

    var go = document.getElementById("wcGo");
    if (go) go.addEventListener("click", close);
    /* 点遮罩空白处、按 Esc 也能关：别逼用户去找那个按钮 */
    el.addEventListener("click", function (e) {
      if (e.target === el) close();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" || e.keyCode === 27) close();
    });
  }

  /* ---------------- 深链：#font=<id> 直接打开详情 ---------------- */

  function openFromHash() {
    var m = /#font=([0-9a-f]{12})/.exec(location.hash || "");
    if (m) openDetail(m[1]);
  }

  window.addEventListener("hashchange", openFromHash);

  /* ---------------- 字体找回 ---------------- */

  var fixScanBtn = document.getElementById("fixScanBtn");
  var fixStatusEl = document.getElementById("fixStatus");
  var fixListEl = document.getElementById("fixList");
  var fixSearchInput = document.getElementById("fixSearchInput");
  var fixSearchBtn = document.getElementById("fixSearchBtn");
  var fixSearchHintEl = document.getElementById("fixSearchHint");
  var fixSearchResultsEl = document.getElementById("fixSearchResults");
  var fixQrMask = document.getElementById("fixQrMask");
  var fixQrImg = document.getElementById("fixQrImg");
  var fixQrState = document.getElementById("fixQrState");
  var fixQrClose = document.getElementById("fixQrClose");
  var fixQrCancel = document.getElementById("fixQrCancel");

  var fixRows = [];
  var fixQrTimer = null;
  var fixQrStop = null;

  function fixJson(url, init) {
    return fetch(API + url, init).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        try {
          d = JSON.parse(t);
        } catch (e) {
          d = null;
        }
        if (!d) throw new Error("接口返回异常（HTTP " + r.status + "）");
        return d;
      });
    });
  }

  function fixSetStatus(text, isErr) {
    fixStatusEl.textContent = text || "";
    fixStatusEl.classList.toggle("is-err", !!isErr);
  }

  function safeJsx(s) {
    return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  function setRow(entry, state, sub, isOk, isErr) {
    entry.stateEl.textContent = state;
    entry.stateEl.classList.remove("is-ok", "is-err");
    if (isOk) entry.stateEl.classList.add("is-ok");
    if (isErr) entry.stateEl.classList.add("is-err");
    if (typeof sub !== "undefined") entry.subEl.textContent = sub;
  }

  /* ---- 补齐步骤条：搜索 → 登录 → 下载 → 解压 → 安装 → 回填 → 完成 ---- */

  var FIX_STEP_DEFS = [
    { key: "search", label: "搜索字客网" },
    { key: "login", label: "登录验证" },
    { key: "download", label: "下载字体文件" },
    { key: "unzip", label: "解压字体包" },
    { key: "install", label: "安装到系统" },
    { key: "replace", label: "回填文档文字" },
    { key: "done", label: "完成" },
  ];

  function fixStepsInit(entry) {
    if (entry.prog && entry.prog.parentNode) entry.prog.parentNode.removeChild(entry.prog);
    var prog = document.createElement("div");
    prog.className = "fix-prog";
    prog.innerHTML =
      '<div class="fix-bar"><div class="fix-bar-in"></div></div>' +
      '<div class="fix-bar-meta"><span class="fix-cur">准备中…</span><span class="fix-pct">0%</span></div>' +
      '<div class="fix-steps"></div>';
    var wrap = prog.querySelector(".fix-steps");
    entry.steps = {};
    FIX_STEP_DEFS.forEach(function (d) {
      var li = document.createElement("div");
      li.className = "fix-step is-pending";
      li.innerHTML =
        '<span class="fix-step-ico"></span>' +
        '<span class="fix-step-label">' +
        esc(d.label) +
        '</span><span class="fix-step-detail"></span>';
      wrap.appendChild(li);
      entry.steps[d.key] = {
        li: li,
        label: d.label,
        detail: li.querySelector(".fix-step-detail"),
      };
    });
    entry.prog = prog;
    entry.barEl = prog.querySelector(".fix-bar-in");
    entry.curEl = prog.querySelector(".fix-cur");
    entry.pctEl = prog.querySelector(".fix-pct");
    entry.curKey = null;
    /* 已经展开了「换近似字体」浮层的话，步骤条插在它前面 */
    var simPanel = entry.row.querySelector(".fix-sim-panel");
    if (simPanel) entry.row.insertBefore(prog, simPanel);
    else entry.row.appendChild(prog);
  }

  /* 单个步骤状态：pending / active / ok / skip / err */
  function fixStep(entry, key, state, detail) {
    var s = entry.steps && entry.steps[key];
    if (!s) return;
    s.li.className = "fix-step is-" + state;
    if (typeof detail !== "undefined") s.detail.textContent = detail || "";
    if (state === "active") {
      entry.curKey = key;
      if (entry.curEl) entry.curEl.textContent = s.label + "…";
    }
  }

  function fixPct(entry, pct, cur) {
    var p = Math.max(0, Math.min(100, Math.round(pct)));
    if (entry.barEl) entry.barEl.style.width = p + "%";
    if (entry.pctEl) entry.pctEl.textContent = p + "%";
    if (cur && entry.curEl) entry.curEl.textContent = cur;
  }

  /* 结束整条补齐流程：成功 → 按钮锁死成「已完成」，点它不会再跑一遍；
     失败 → 按钮变「重试」可再点 */
  function fixFinish(entry, ok) {
    entry.busy = false;
    if (entry.simBtn) entry.simBtn.disabled = false;
    if (entry.pickerBtn) entry.pickerBtn.disabled = false;
    if (ok) {
      entry.done = true;
      entry.dlBtn.disabled = true;
      entry.dlBtn.textContent = entry.doneText || "已完成";
      /* 直接找回行没有「换近似字体」：成功后绿色状态已写「已安装」，隐藏重复按钮给字体名让位 */
      if (entry.simBtn === null) entry.dlBtn.style.display = "none";
    } else {
      entry.dlBtn.disabled = false;
      entry.dlBtn.style.display = "";
      entry.dlBtn.textContent = entry.retryText || "重试";
    }
  }

  function fixFail(entry, e) {
    var msg = (e && e.message) || String(e || "下载安装失败");
    if (entry.curKey) fixStep(entry, entry.curKey, "err", msg);
    if (entry.prog) entry.prog.classList.add("is-err");
    setRow(entry, "失败", msg, false, true);
    fixFinish(entry, false);
  }

  function renderFixRows(items) {
    fixListEl.innerHTML = "";
    fixRows = [];
    if (!items.length) {
      fixListEl.innerHTML =
        '<div class="fix-empty">当前文档没有缺失字体。如果 Illustrator 自己的「缺少字体」对话框还列着，重启一次 Illustrator 再扫。</div>';
      return;
    }

    items.forEach(function (it) {
      var row = document.createElement("div");
      row.className = "fix-row";
      row.innerHTML =
        '<div class="fix-name">' +
        esc(it.name) +
        '<div class="fix-sub">未处理</div></div>' +
        '<span class="fix-state">缺失</span>' +
        '<button class="btn fix-dl" type="button">去下载</button>' +
        '<button class="btn fix-sim" type="button">换近似字体</button>';
      fixListEl.appendChild(row);

      var entry = {
        name: it.name,
        similar: it.similar || [],
        row: row,
        stateEl: row.querySelector(".fix-state"),
        subEl: row.querySelector(".fix-sub"),
        dlBtn: row.querySelector(".fix-dl"),
        simBtn: row.querySelector(".fix-sim"),
        busy: false,
        done: false,
        steps: null,
        prog: null,
        curKey: null,
      };
      /* 服务端给的原因（没有这个字重 / 只有文件没登记 / 本机没这款）比「未处理」有用 */
      if (it.reason) {
        entry.subEl.textContent = it.reason;
        entry.subEl.title = it.reason;
      }
      entry.dlBtn.addEventListener("click", function () {
        if (entry.busy || entry.done) return;
        fixDownload(entry);
      });
      entry.simBtn.addEventListener("click", function () {
        if (entry.busy) return;
        toggleSimilar(entry);
      });
      fixRows.push(entry);
    });
  }

  function fixScan() {
    fixScanBtn.disabled = true;
    fixScanBtn.textContent = "扫描中…";
    fixSetStatus("");
    fixListEl.innerHTML = "";

    evalJsx("fdDocFonts()", 20000)
      .then(function (o) {
        if (!o || o.ok === false) {
          fixScanBtn.disabled = false;
          fixScanBtn.textContent = "扫描缺失字体";
          fixSetStatus(
            (o && o.error) || "读取文档字体失败，请确认 Illustrator 已重启并打开文档",
            true
          );
          return;
        }
        var names = (o.names || []).slice();
        var docPath = o.path || "";
        /* AI 自己的字体清单：判定基准跟着 AI 走，才能跟字符面板对上 */
        var aiFonts = null;
        return evalJsx("fdFontRegistry()", 15000)
          .then(function (reg) {
            if (reg && reg.ok && reg.names) aiFonts = reg.names;
            /* 拿不到不影响主流程，退回「只按本机文件判定」 */
          })
          .catch(function () {
            /* 面板还没重开、宿主里没有这个函数时也会走到这儿：照样继续扫 */
          })
          .then(function () {
            return {
              names: names,
              docPath: docPath,
              aiFonts: aiFonts,
              unread: o.unread || 0,
              unreadSamples: o.unreadSamples || [],
            };
          });
      })
      .then(function (ctx) {
        var names = ctx.names;
        var docPath = ctx.docPath;
        if (!names.length && !docPath) {
          fixScanBtn.disabled = false;
          fixScanBtn.textContent = "重新扫描";
          fixSetStatus("文档里没读到字体，确认有文字内容后再扫。");
          return;
        }
        return fixJson("/api/missing/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ names: names, docPath: docPath, aiFonts: ctx.aiFonts || [] }),
        }).then(function (d) {
          fixScanBtn.disabled = false;
          fixScanBtn.textContent = "重新扫描";
          var missing = (d && d.items ? d.items : []).filter(function (x) {
            return x.missing;
          });
          var total = (d && d.docCount) || names.length;
          /* 有字但读不出字体名的段落：AI 里九十有八九显示成「XX*」。
             以前这里静默丢掉，用户看到的就是「AI 说缺字体，面板说都装好了」。 */
          var unread = ctx.unread || 0;
          var unreadTip = unread
            ? "；另有 " + unread + " 段文字读不出字体名（" +
              ((ctx.unreadSamples && ctx.unreadSamples[0]) || "有字无字体名") +
              "…），多半就是缺失字体，可在 AI 里选中那段看字符面板"
            : "";
          /* 文件在、AI 却还没加载：装了字体没重启 AI 的典型症状，字符面板会打 * */
          var notLoaded = (d && d.items ? d.items : []).filter(function (x) {
            return !x.missing && x.aiKnows === false;
          });
          var notLoadedTip = notLoaded.length
            ? "；" + notLoaded.length + " 个已装但 AI 还没加载（" +
              notLoaded.map(function (x) { return x.name; }).join("、") +
              "），重启一次 Illustrator 星号就没了"
            : "";
          fixSetStatus(
            (missing.length
              ? "文档用到 " + total + " 个字体，其中 " + missing.length + " 个缺失："
              : "文档用到 " + total + " 个字体，都装好了。") + unreadTip + notLoadedTip
          );
          renderFixRows(missing);
        });
      })
      .catch(function (e) {
        fixScanBtn.disabled = false;
        fixScanBtn.textContent = "扫描缺失字体";
        fixSetStatus(e.message, true);
      });
  }

  function toggleSimilar(entry) {
    var old = entry.row.querySelector(".fix-sim-panel");
    if (old) {
      old.remove();
      return;
    }
    if (!entry.similar.length) {
      setRow(entry, "无近似", "本机没找到相近的已装字体", false, true);
      return;
    }

    var panel = document.createElement("div");
    panel.className = "fix-sim-panel";
    entry.similar.forEach(function (s) {
      var line = document.createElement("div");
      line.className = "fix-sim-line";
      line.innerHTML =
        '<span class="fix-sim-name">' +
        esc(s.name) +
        (s.subfamily
          ? ' <span class="fix-sim-sub">' + esc(s.subfamily) + "</span>"
          : "") +
        '</span><button class="btn" type="button">应用</button>';
      line.querySelector("button").addEventListener("click", function () {
        applySimilar(entry, s);
      });
      panel.appendChild(line);
    });
    entry.row.appendChild(panel);
  }

  function applySimilar(entry, s) {
    entry.simBtn.disabled = true;
    setRow(entry, "替换中…", "换到 " + s.name);
    evalJsx(
      'fdReplaceDocFont("' + safeJsx(entry.name) + '","' + safeJsx(s.psName || s.name) + '")',
      30000
    )
      .then(function (o) {
        entry.simBtn.disabled = false;
        var panel = entry.row.querySelector(".fix-sim-panel");
        if (panel) panel.remove();
        if (o && o.ok) {
          if (o.changed > 0) {
            setRow(entry, "完成", "已换 " + o.changed + " 处到 " + s.name, true);
            toast("已换到近似字体 " + s.name);
            statsTrack("fix_similar");
          } else {
            /* 一处都没换成，就不是「完成」——用户会以为字体已经换好了。
               常见原因：文档里这段文字在组/符号/隐藏图层里没被覆盖，
               或者它其实已经是别的字体名（只是 AI 的缺失字体弹窗还列着）。 */
            setRow(
              entry,
              "未替换",
              "文档里没有用这个名字的文字，什么都没改；可先在 AI 里选中那段文字再试",
              false,
              true
            );
          }
        } else {
          setRow(entry, "失败", (o && o.error) || "替换失败", false, true);
        }
      })
      .catch(function (e) {
        entry.simBtn.disabled = false;
        setRow(entry, "失败", e.message, false, true);
      });
  }

  function showQrLogin() {
    fixQrMask.classList.add("is-open");
    fixQrState.textContent = "正在获取二维码…";
    fixQrState.classList.remove("is-ok", "is-err");
    fixQrImg.src = "/api/fontke/login/qr?t=" + Date.now();

    return new Promise(function (resolve, reject) {
      var stopped = false;
      var count = 0;

      function stop(ok, msg) {
        if (stopped) return;
        stopped = true;
        clearTimeout(fixQrTimer);
        fixQrStop = null;
        fixQrMask.classList.remove("is-open");
        if (ok) resolve();
        else reject(new Error(msg || "登录已取消"));
      }

      fixQrStop = stop;

      /*
       * 单次状态请求最多等 15 秒：服务端请求字客网偶发挂住时，如果前端死等
       * 那一个 fetch，扫码确认后就会一直停在「已扫码，请在手机上确认」不再轮询。
       * 超时/报错都继续下一轮，服务端也有超时和 confirming 兜底。
       */
      function fetchLoginStatus() {
        var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        var timer = setTimeout(function () {
          if (ctrl) ctrl.abort();
        }, 15000);
        var init = ctrl ? { signal: ctrl.signal } : undefined;
        return fixJson("/api/fontke/login/status", init).then(
          function (d) {
            clearTimeout(timer);
            return d;
          },
          function (e) {
            clearTimeout(timer);
            throw e;
          }
        );
      }

      (function poll() {
        fixQrTimer = setTimeout(function () {
          if (stopped) return;
          count++;
          fetchLoginStatus()
            .then(function (d) {
              if (stopped) return;
              if (d && d.ok && d.state === "success") {
                fixQrState.textContent = "登录成功，继续补齐…";
                fixQrState.classList.add("is-ok");
                setTimeout(function () {
                  stop(true);
                }, 600);
                return;
              }
              if (d && d.ok && d.state === "confirming") {
                fixQrState.textContent = "已扫码，正在确认登录（约 5 秒）…";
                fixQrState.classList.remove("is-err");
              } else if (d && d.ok && d.state === "scanned") {
                fixQrState.textContent = "已扫码，请在手机上确认";
                fixQrState.classList.remove("is-err");
              }
              if (count >= 75) {
                fixQrState.textContent = "登录超时，请重试";
                fixQrState.classList.add("is-err");
                setTimeout(function () {
                  stop(false, "登录超时");
                }, 800);
                return;
              }
              poll();
            })
            .catch(function () {
              if (stopped) return;
              if (count >= 75) {
                stop(false, "登录超时");
              } else {
                poll();
              }
            });
        }, 1600);
      })();
    });
  }

  function fixCloseQr() {
    if (fixQrStop) {
      fixQrStop(false, "登录已取消");
    } else {
      clearTimeout(fixQrTimer);
      fixQrMask.classList.remove("is-open");
    }
  }

  fixQrClose.addEventListener("click", function () {
    fixCloseQr();
  });
  fixQrCancel.addEventListener("click", function () {
    fixCloseQr();
  });
  fixQrMask.addEventListener("click", function (e) {
    if (e.target === fixQrMask) fixCloseQr();
  });

  function ensureLogin() {
    return fixJson("/api/fontke/login/check").then(function (d) {
      if (d && d.ok && d.loggedIn) return;
      return showQrLogin();
    });
  }

  /* 调服务端异步补齐任务并轮询进度：download / unzip / install 的真实状态写进步骤条 */
  function fixFetchJob(entry, hit) {
    return fixJson("/api/fontke/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: hit.id, async: true }),
    }).then(function (r) {
      if (!r || !r.ok || !r.job) {
        /* 兼容：服务端直接回了同步结果（没有 job 字段） */
        if (r && r.ok && r.record) return r;
        if (r && r.needLogin) throw new Error("登录态已失效，请重新点一次「去下载」");
        throw new Error((r && r.error) || "下载安装失败");
      }
      return new Promise(function (resolve, reject) {
        var stopped = false;
        function settle(ok, val) {
          if (stopped) return;
          stopped = true;
          if (ok) resolve(val);
          else reject(val);
        }
        function poll() {
          fixJson("/api/fontke/progress?id=" + encodeURIComponent(r.job))
            .then(function (d) {
              if (stopped) return;
              if (!d || !d.ok || !d.job) {
                settle(false, new Error((d && d.error) || "查询补齐进度失败"));
                return;
              }
              var job = d.job;
              fixApplyJob(entry, job);
              if (job.state === "done") {
                settle(true, job.result || { ok: true });
                return;
              }
              if (job.state === "error") {
                var fres = job.result || {};
                if (fres.needLogin) {
                  settle(false, new Error("登录态已失效，请重新点一次「去下载」"));
                } else {
                  settle(false, new Error(fres.error || job.error || "下载安装失败"));
                }
                return;
              }
              setTimeout(poll, 220);
            })
            .catch(function (e) {
              settle(false, e);
            });
        }
        poll();
      });
    });
  }

  function fixApplyJob(entry, job) {
    var byKey = {};
    (job.steps || []).forEach(function (s) {
      byKey[s.key] = s;
    });
    ["download", "unzip", "install"].forEach(function (k) {
      var s = byKey[k];
      if (!s) return;
      fixStep(entry, k, s.state, s.detail || "");
    });
    /* 服务端进度 0–100 映射到整条进度条的 12%–80% */
    var sv = Math.max(0, Math.min(100, Number(job.percent) || 0));
    fixPct(entry, 12 + sv * 0.68);
  }

  function fixDownload(entry) {
    if (entry.busy || entry.done) return;
    entry.busy = true;
    entry.dlBtn.disabled = true;
    entry.dlBtn.textContent = "补齐中…";
    entry.simBtn.disabled = true;

    fixStepsInit(entry);
    setRow(entry, "查找中…", "在字客网搜索 " + entry.name);

    /* 1. 搜索字客网 */
    fixStep(entry, "search", "active", "");
    fixPct(entry, 3, "搜索字客网…");

    return fixJson("/api/fontke/search?q=" + encodeURIComponent(entry.name))
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "搜索失败");
        if (!d.best) throw new Error("字客网没有这个字体，建议点「换近似字体」用本机字体替换");
        var hit = d.best;
        fixStep(entry, "search", "ok", hit.name + " · " + hit.size);
        setRow(entry, "找到", hit.name + " · " + hit.size + " · 来源字客网");
        fixPct(entry, 8, "登录验证…");

        /* 2. 登录验证：未登录会弹二维码，扫码期间停在这一步 */
        fixStep(entry, "login", "active", "检查登录状态…");
        return ensureLogin().then(
          function () {
            fixStep(entry, "login", "ok", "已登录");
            fixPct(entry, 12, "下载字体文件…");
            setRow(entry, "下载中…", "正在下载并安装");

            /* 3–5. 下载 / 解压 / 安装：服务端异步任务，轮询真实进度 */
            return fixFetchJob(entry, hit);
          },
          function (e) {
            /* 扫码取消 / 超时：停在这一步，不往下走 */
            fixStep(entry, "login", "err", (e && e.message) || "登录已取消");
            throw e;
          }
        );
      })
      .then(function (r) {
        var faces = (r.record && r.record.faces) || [];
        var ps = (faces[0] && faces[0].postScriptName) || "";
        var fam = (faces[0] && faces[0].family) || entry.name;

        /* 6. 回填文档 */
        if (!ps) {
          fixStep(entry, "replace", "skip", "无需回填");
          fixStep(entry, "done", "ok", fam);
          fixPct(entry, 100, "完成");
          setRow(entry, "已安装", fam, true);
          toast("「" + entry.name + "」已补齐");
          fixFinish(entry, true);
          return;
        }

        entry.curKey = "replace";
        fixStep(entry, "replace", "active", "正在把文档里的文字换回来…");
        fixPct(entry, 86, "回填文档文字…");
        setRow(entry, "回填中…", "已装好 " + fam + "，正在把文档里的字换回来");

        return evalJsx(
          'fdReplaceDocFont("' + safeJsx(entry.name) + '","' + safeJsx(ps) + '")',
          30000
        ).then(function (o) {
          if (o && o.ok && o.changed > 0) {
            fixStep(entry, "replace", "ok", "已替换 " + o.changed + " 处");
            fixStep(entry, "done", "ok", fam);
            fixPct(entry, 100, "完成");
            setRow(entry, "完成", "已替换 " + o.changed + " 处", true);
          } else if (o && o.ok) {
            /* 装好了却没换到文字：多半是文档里的名字和搜到的这款对不上 */
            fixStep(entry, "replace", "skip", "文档里没有同名文字");
            fixStep(entry, "done", "ok", "字体已安装");
            fixPct(entry, 100, "字体已安装");
            setRow(entry, "已安装", "字体装好了，但文档里没有完全同名的文字", false, true);
          } else {
            fixStep(entry, "replace", "err", (o && o.error) || "文档里没自动替换");
            fixStep(entry, "done", "skip", "已安装，未回填");
            fixPct(entry, 100, "字体已安装，回填未完成");
            setRow(entry, "已安装", (o && o.error) || "装好了，但文档里没自动替换", false, true);
          }
          toast("「" + entry.name + "」已补齐");
          fixFinish(entry, true);
        });
      })
      .catch(function (e) {
        fixFail(entry, e);
      });
  }

  /* ---------------- 直接按字体名找回（恢复转曲缺原字体入口） ---------------- */

  function fixSetSearchHint(text, isErr) {
    if (!fixSearchHintEl) return;
    fixSearchHintEl.textContent = text || "";
    fixSearchHintEl.classList.toggle("is-err", !!isErr);
  }

  function fixHitSub(hit) {
    var sub = "";
    if (hit.psName) sub += "PS: " + hit.psName;
    if (hit.size) sub += (sub ? " · " : "") + hit.size;
    return sub;
  }

  /* 候选字体下拉：搜索返回多个候选时先收成下拉，选中一个自动收起并直接开始安装，
     下面只显示选中字体的进度卡片；完成后可再展开换一个候选 */
  function fixRenderDirectHits(items) {
    if (!fixSearchResultsEl) return;
    fixSearchResultsEl.innerHTML = "";
    var list = (items || []).filter(function (hit) {
      return hit && hit.id;
    });
    if (!list.length) return;

    var pick = document.createElement("div");
    pick.className = "fix-pick";

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fix-pick-btn";
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML =
      '<span class="fix-pick-val">选择候选字体（共 ' +
      list.length +
      ' 个）</span><span class="fix-pick-caret" aria-hidden="true"></span>';

    var menu = document.createElement("div");
    menu.className = "fix-pick-menu";
    menu.hidden = true;

    var activeWrap = document.createElement("div");
    activeWrap.className = "fix-pick-active";

    function closeMenu() {
      menu.hidden = true;
      pick.classList.remove("is-open");
      btn.setAttribute("aria-expanded", "false");
    }

    function openMenu() {
      if (btn.disabled) return;
      menu.hidden = false;
      pick.classList.add("is-open");
      btn.setAttribute("aria-expanded", "true");
    }

    list.forEach(function (hit) {
      var sub = fixHitSub(hit);
      var opt = document.createElement("button");
      opt.type = "button";
      opt.className = "fix-pick-opt";
      opt.innerHTML =
        '<span class="fix-pick-name">' +
        esc(hit.name || "未命名字体") +
        "</span>" +
        (sub ? '<span class="fix-pick-sub">' + esc(sub) + "</span>" : "");
      opt.addEventListener("click", function () {
        if (btn.disabled) return;
        closeMenu();
        var label = hit.name || hit.psName || "未命名字体";
        var valEl = btn.querySelector(".fix-pick-val");
        if (valEl) valEl.textContent = label;
        btn.classList.add("has-val");
        activeWrap.innerHTML = "";

        var row = document.createElement("div");
        row.className = "fix-row fix-hit-row";
        row.innerHTML =
          '<div class="fix-name">' +
          esc(label) +
          (sub ? '<div class="fix-sub">' + esc(sub) + "</div>" : "") +
          "</div>" +
          '<span class="fix-state">待安装</span>' +
          '<button class="btn fix-dl" type="button" style="display:none">下载并安装</button>';
        activeWrap.appendChild(row);

        var entry = {
          name: label,
          row: row,
          stateEl: row.querySelector(".fix-state"),
          subEl: row.querySelector(".fix-sub") || row.querySelector(".fix-name"),
          dlBtn: row.querySelector(".fix-dl"),
          simBtn: null,
          pickerBtn: btn,
          busy: false,
          done: false,
          doneText: "已安装",
          retryText: "重试",
          steps: null,
          prog: null,
          curKey: null,
        };
        entry.dlBtn.addEventListener("click", function () {
          if (entry.busy || entry.done) return;
          fixInstallDirect(entry, hit);
        });
        btn.disabled = true;
        fixInstallDirect(entry, hit);
      });
      menu.appendChild(opt);
    });

    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      if (menu.hidden) openMenu();
      else closeMenu();
    });

    pick.appendChild(btn);
    pick.appendChild(menu);
    pick.appendChild(activeWrap);
    fixSearchResultsEl.appendChild(pick);
  }

  function fixDirectSearch() {
    if (!fixSearchInput || !fixSearchBtn) return;
    var q = String(fixSearchInput.value || "").trim();
    if (!q) {
      fixSetSearchHint("先输入字体名，例如 方正舒体 / LiSu", true);
      return;
    }
    fixSearchBtn.disabled = true;
    fixSearchBtn.textContent = "搜索中…";
    fixSetSearchHint("正在字客网搜索「" + q + "」…");
    if (fixSearchResultsEl) fixSearchResultsEl.innerHTML = "";

    fixJson("/api/fontke/search?q=" + encodeURIComponent(q))
      .then(function (d) {
        fixSearchBtn.disabled = false;
        fixSearchBtn.textContent = "搜索";
        if (!d || !d.ok) throw new Error((d && d.error) || "搜索失败");
        var items = (d.items || []).slice();
        if (!items.length) {
          fixSetSearchHint("字客网没有搜到「" + q + "」，换个字体名再试。");
          return;
        }
        /* best 排第一，其余保持字客网顺序 */
        if (d.best && d.best.id) {
          items = [d.best].concat(
            items.filter(function (x) {
              return x && x.id !== d.best.id;
            })
          );
        }
        items = items.slice(0, 12);
        fixSetSearchHint(
          "找到 " + items.length + " 个结果，展开下拉选一个，自动下载安装并显示进度。"
        );
        fixRenderDirectHits(items);
      })
      .catch(function (e) {
        fixSearchBtn.disabled = false;
        fixSearchBtn.textContent = "搜索";
        fixSetSearchHint((e && e.message) || String(e), true);
      });
  }

  function fixInstallDirect(entry, hit, opts) {
    if (!entry || entry.busy || entry.done) return;
    opts = opts || {};
    entry.busy = true;
    entry.dlBtn.disabled = true;
    entry.dlBtn.textContent = "安装中…";
    fixStepsInit(entry);
    fixStep(entry, "search", "ok", hit.name + (hit.size ? " · " + hit.size : ""));
    fixPct(entry, 8, "登录验证…");
    setRow(entry, "检查登录…", hit.name);
    fixStep(entry, "login", "active", "检查登录状态…");

    ensureLogin()
      .then(
        function () {
          fixStep(entry, "login", "ok", "已登录");
          fixPct(entry, 12, "下载字体文件…");
          setRow(entry, "下载中…", "正在下载并安装");
          return fixFetchJob(entry, hit);
        },
        function (e) {
          fixStep(entry, "login", "err", (e && e.message) || "登录已取消");
          throw e;
        }
      )
      .then(function (r) {
        var faces = (r.record && r.record.faces) || [];
        var ps = (faces[0] && faces[0].postScriptName) || "";
        var fam = (faces[0] && faces[0].family) || hit.name || "字体";
        fixStep(entry, "replace", "skip", "无需回填");
        fixStep(entry, "done", "ok", fam);
        fixPct(entry, 100, "安装完成");
        setRow(entry, "已安装", fam, true);
        toast("「" + (hit.name || fam) + "」已安装");
        fixFinish(entry, true);

        if (opts.onInstalled) {
          opts.onInstalled({ ps: ps, family: fam, name: fam || hit.name || "" });
        } else if (recFixOrigin && recScan && recChars) {
          recInstalledHint = { ps: ps, family: fam, name: fam || hit.name || "" };
          fixSetSearchHint("字体已安装，正在返回「恢复转曲」重新比对…");
          setTimeout(function () {
            returnToRecoverAfterInstall(fam);
          }, 900);
        } else {
          fixSetSearchHint("已安装「" + fam + "」，可以继续搜索其它字体。");
        }
      })
      .catch(function (e) {
        fixFail(entry, e);
        if (opts.onError) opts.onError(e);
        else fixSetSearchHint("这次没装成：" + ((e && e.message) || e), true);
      });
  }

  function returnToRecoverAfterInstall(fam) {
    recFixOrigin = false;
    recSkipAutoOnlineOnce = true;
    switchPane("recover");
    if (recStatusEl) {
      recStatus("「" + fam + "」已安装，正在重新比对本机字体…");
    }
    try {
      if (recResultEl && recResultEl.scrollIntoView) {
        recResultEl.scrollIntoView({ block: "start" });
      }
    } catch (e) {}
    setTimeout(function () {
      doMatchFont(recScan || { chars: recChars || [] });
    }, 80);
  }

  if (fixSearchBtn) fixSearchBtn.addEventListener("click", fixDirectSearch);
  if (fixSearchInput) {
    fixSearchInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        fixDirectSearch();
      }
    });
    fixSearchInput.addEventListener("input", function () {
      if (fixSearchHintEl && fixSearchHintEl.classList.contains("is-err")) {
        fixSetSearchHint("");
      }
    });
  }

  fixScanBtn.addEventListener("click", fixScan);

  /* ------------------------------------------------------------------ */
  /* 匿名使用统计：顶栏「已装 N 台 · 使用 M 次」+ 说明/开关弹层              */
  /* ------------------------------------------------------------------ */

  var statsPillEl = document.getElementById("statsPill");
  var statsMaskEl = document.getElementById("statsMask");
  var statsSwitchEl = document.getElementById("statsSwitch");
  var statsFootEl = document.getElementById("statsPopFoot");
  var statsCloseEl = document.getElementById("statsClose");
  var statsState = null;
  var statsRetry = 0;

  function fmtStatNum(n) {
    return Number(n || 0).toLocaleString("en-US");
  }

  function paintStatsPill() {
    var s = statsState;
    if (!statsPillEl || !s) return;
    if (s.configured === false) {
      statsPillEl.hidden = true;
      return;
    }
    statsPillEl.hidden = false;
    if (s.enabled === false) {
      statsPillEl.textContent = "使用统计已关";
      statsPillEl.classList.add("is-off");
      statsPillEl.removeAttribute("title");
      return;
    }
    statsPillEl.classList.remove("is-off");
    statsPillEl.removeAttribute("title");
    if (s.hasCache) {
      statsPillEl.textContent =
        "已装 " + fmtStatNum(s.devices) + " 台 · 使用 " + fmtStatNum(s.uses) + " 次";
    } else {
      statsPillEl.textContent = "已装 — 台 · 使用 — 次";
    }
  }

  function loadStatsSummary() {
    if (!statsPillEl) return;
    fetch(API + "/api/stats/summary")
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok) return;
        statsState = d;
        paintStatsPill();
        if (statsSwitchEl && !statsSwitchEl.disabled) statsSwitchEl.checked = d.enabled !== false;
        /* 刚装好/缓存还没写上时，隔 3 秒再拉一次，最多重试 2 次 */
        if (d.enabled !== false && !d.hasCache && statsRetry < 2) {
          statsRetry++;
          setTimeout(loadStatsSummary, 3000);
        }
      })
      .catch(function () {
        /* 服务连不上不影响面板其它功能 */
      });
  }

  function openStatsPop() {
    if (!statsMaskEl) return;
    statsMaskEl.classList.add("is-open");
    if (statsFootEl) statsFootEl.textContent = "";
    loadStatsSummary();
  }

  function closeStatsPop() {
    if (statsMaskEl) statsMaskEl.classList.remove("is-open");
  }

  /* 长按 5 秒：直接在系统浏览器里打开统计看板（不用记网址） */
  var STATS_DASHBOARD_URL =
    "https://fontdeck-stats.pages.dev/admin?token=fda_8a2214c4c8046ff36cd4a8b6";
  var STATS_LONG_PRESS_MS = 5000;
  var statsDashAck = false;

  window.addEventListener("message", function (e) {
    var d = e.data;
    if (d && d.tag === "__fontdeck_bridge__" && d.type === "openUrlDone") statsDashAck = true;
  });

  function openStatsDashboard() {
    var url = STATS_DASHBOARD_URL;
    statsDashAck = false;
    /* 面板 iframe 里 CEP 的 window.open 会被拦，走桥接让顶层页用宿主接口开 */
    if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ tag: "__fontdeck_bridge__", type: "openUrl", url: url }, "*");
        setTimeout(function () {
          if (statsDashAck) return;
          try {
            if (!window.open(url, "_blank")) window.prompt("复制地址打开统计看板：", url);
          } catch (e) {}
        }, 800);
        return;
      } catch (e2) {
        /* 落到下面的兜底 */
      }
    }
    try {
      if (window.__adobe_cep__ && typeof window.__adobe_cep__.openURLInDefaultBrowser === "function") {
        window.__adobe_cep__.openURLInDefaultBrowser(url);
        return;
      }
    } catch (e3) {}
    try {
      if (!window.open(url, "_blank")) window.prompt("复制地址打开统计看板：", url);
    } catch (e4) {
      window.prompt("复制地址打开统计看板：", url);
    }
  }

  var statsPressTimer = null;
  var statsLongPressed = false;

  function statsPressCancel() {
    if (statsPressTimer) {
      clearTimeout(statsPressTimer);
      statsPressTimer = null;
    }
    if (statsPillEl) statsPillEl.classList.remove("is-holding");
  }

  function statsPressStart(e) {
    if (e && typeof e.button === "number" && e.button !== 0) return;
    statsLongPressed = false;
    statsPressCancel();
    if (statsPillEl) statsPillEl.classList.add("is-holding");
    statsPressTimer = setTimeout(function () {
      statsPressTimer = null;
      statsLongPressed = true;
      if (statsPillEl) statsPillEl.classList.remove("is-holding");
      openStatsDashboard();
      toast("已打开统计看板");
    }, STATS_LONG_PRESS_MS);
  }

  if (statsPillEl) {
    statsPillEl.addEventListener("pointerdown", statsPressStart);
    statsPillEl.addEventListener("pointerup", statsPressCancel);
    statsPillEl.addEventListener("pointerleave", statsPressCancel);
    statsPillEl.addEventListener("pointercancel", statsPressCancel);
    window.addEventListener("blur", statsPressCancel);
    statsPillEl.addEventListener("click", function (e) {
      /* 长按刚触发过：这次松手带来的 click 不要再弹说明层 */
      if (statsLongPressed) {
        statsLongPressed = false;
        e.preventDefault();
        return;
      }
      openStatsPop();
    });
    statsPillEl.addEventListener("contextmenu", function (e) {
      e.preventDefault();
    });
  }
  if (statsCloseEl) statsCloseEl.addEventListener("click", closeStatsPop);
  if (statsMaskEl) {
    statsMaskEl.addEventListener("click", function (e) {
      if (e.target === statsMaskEl) closeStatsPop();
    });
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && statsMaskEl && statsMaskEl.classList.contains("is-open")) {
      closeStatsPop();
    }
  });

  if (statsSwitchEl) {
    statsSwitchEl.addEventListener("change", function () {
      var on = statsSwitchEl.checked;
      statsSwitchEl.disabled = true;
      if (statsFootEl) statsFootEl.textContent = "正在保存…";
      fetch(API + "/api/stats/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: on }),
      })
        .then(function (r) {
          return r.json();
        })
        .then(function (d) {
          statsSwitchEl.disabled = false;
          if (!d || !d.ok) throw new Error((d && d.error) || "保存失败");
          statsState = statsState || { hasCache: false, devices: 0, uses: 0 };
          statsState.enabled = d.enabled !== false;
          statsState.configured = d.configured !== false;
          paintStatsPill();
          if (statsFootEl) {
            statsFootEl.textContent = on ? "已开启，感谢支持" : "已关闭，不再发送任何统计";
          }
          if (on) loadStatsSummary();
        })
        .catch(function () {
          statsSwitchEl.disabled = false;
          statsSwitchEl.checked = !on;
          if (statsFootEl) statsFootEl.textContent = "保存失败，请重试";
        });
    });
  }

  initWelcome();
  initOrient();
  load(true);
  openFromHash();
  loadStatsSummary();
})();
