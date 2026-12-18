(function () {
  "use strict";

  /* 顶栏：滚动后加分隔线 / 背景更实 */
  var header = document.querySelector(".site-header");
  function onScroll() {
    if (!header) return;
    header.classList.toggle("scrolled", window.scrollY > 8);
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  /* 移动端菜单 */
  var menuBtn = document.querySelector(".menu-btn");
  var navLinks = document.querySelector(".nav-links");
  if (menuBtn && navLinks) {
    menuBtn.addEventListener("click", function () {
      var open = navLinks.classList.toggle("open");
      menuBtn.classList.toggle("open", open);
      menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    navLinks.addEventListener("click", function (e) {
      if (e.target.tagName === "A") {
        navLinks.classList.remove("open");
        menuBtn.classList.remove("open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* 滚动出现 */
  var revealEls = Array.prototype.slice.call(document.querySelectorAll(".reveal"));
  if (revealEls.length) {
    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("in");
            io.unobserve(entry.target);
          }
        });
      }, { threshold: 0.08, rootMargin: "0px 0px -40px 0px" });
      revealEls.forEach(function (el) { io.observe(el); });
    } else {
      revealEls.forEach(function (el) { el.classList.add("in"); });
    }
  }

  /* 版本号：读 GitHub 最新 Release，失败则保留页面里写好的静态版本号 */
  var versionEls = Array.prototype.slice.call(document.querySelectorAll("[data-latest-version]"));
  if (versionEls.length && window.fetch) {
    fetch("https://api.github.com/repos/woooo00/FontDeck/releases/latest", { headers: { Accept: "application/vnd.github+json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.tag_name) return;
        var v = String(d.tag_name).replace(/^v/i, "");
        versionEls.forEach(function (el) { el.textContent = "v" + v; });
      })
      .catch(function () { /* 保持静态版本号 */ });
  }

  /* 下载链接：统一指向最新 Release 的 FontDeck-Setup.exe */
  var yearEls = document.querySelectorAll("[data-year]");
  Array.prototype.forEach.call(yearEls, function (el) { el.textContent = String(new Date().getFullYear()); });
})();