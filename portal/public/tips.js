"use strict";
/* Help bubbles.
 * - Field names, tick boxes, card titles and device details listed in tips-data.js get a small "?": tap it for a bubble.
 * - Buttons and menu items listed there (or with a hover text) show a bubble on mouse hover, or when you hold a finger on them.
 * - "Tips" in the menu turns the "?" icons and the hold-to-explain bubbles off or on (remembered in this browser). */
(function () {
  var KEY = "portalTips";
  var TIPS = window.PORTAL_TIPS || {};
  var on = true;
  try { on = localStorage.getItem(KEY) !== "off"; } catch (e) { /* keep on */ }

  function lang() { return window.I18N ? I18N.lang() : "en"; }
  function english(s) { return window.I18N && I18N.en ? I18N.en(s) : s; }
  function textOf(arr) { var i = lang() === "es" ? 1 : lang() === "pt" ? 2 : 0; return arr[i] || arr[0]; }
  /** The tip for a piece of page text (English or already translated), or "". */
  function tipFor(s) {
    s = String(s || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    var k = TIPS[s] ? s : english(s);
    return TIPS[k] ? textOf(TIPS[k]) : "";
  }
  /** The text of an element without our own "?" icons. */
  function ownText(el) {
    var out = "";
    el.childNodes.forEach(function (n) {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1 && !n.classList.contains("tip-q") && !/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(n.tagName)) out += n.textContent;
    });
    return out;
  }

  // ---------- the bubble ----------
  var bubble = null, bubbleFor = null;
  function show(target, text) {
    if (!text) return;
    hide();
    bubble = document.createElement("div");
    bubble.className = "tip-bubble";
    bubble.setAttribute("role", "tooltip");
    bubble.setAttribute("data-noi18n", "");
    bubble.textContent = text;
    // Inside an open pop-up window, the bubble must be in it to show on top.
    (target.closest("dialog[open]") || document.body).appendChild(bubble);
    bubbleFor = target;
    var r = target.getBoundingClientRect(), b = bubble.getBoundingClientRect();
    var left = Math.min(Math.max(8, r.left + r.width / 2 - b.width / 2), window.innerWidth - b.width - 8);
    var top = r.bottom + 8;
    if (top + b.height > window.innerHeight - 8 && r.top - b.height - 8 > 8) { top = r.top - b.height - 8; bubble.classList.add("above"); }
    bubble.style.left = left + "px";
    bubble.style.top = top + "px";
    bubble.style.setProperty("--arrow", Math.min(Math.max(12, r.left + r.width / 2 - left), b.width - 12) + "px");
  }
  function hide() { if (bubble) { bubble.remove(); bubble = null; bubbleFor = null; } }
  document.addEventListener("pointerdown", function (e) { if (bubble && !bubble.contains(e.target) && !(bubbleFor && bubbleFor.contains(e.target))) hide(); }, true);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") hide(); });
  window.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  window.addEventListener("hashchange", hide);

  // ---------- "?" next to names ----------
  var NAMES = ".field > label, label.check-row, .check-row, .card > h2, .layer-head > h2, dl.kv > dt, label.tb-num, h3.form-sub";
  function addQ(el) {
    if (el.__tipDone) return;
    var tip = tipFor(ownText(el));
    if (!tip) return;
    el.__tipDone = true;
    var q = document.createElement("button");
    q.type = "button";
    q.className = "tip-q";
    q.setAttribute("data-noi18n", "");
    q.setAttribute("aria-label", lang() === "es" ? "Ayuda" : lang() === "pt" ? "Ajuda" : "Help");
    q.textContent = "?";
    q.addEventListener("click", function (e) {
      e.preventDefault(); e.stopPropagation();
      if (bubbleFor === q) return hide();
      show(q, tip);
    });
    // In a label, put it after the words (before any box inside it).
    var firstInput = el.querySelector("input, select, textarea");
    if (firstInput && firstInput.parentNode === el && el.firstChild !== firstInput) el.insertBefore(q, firstInput);
    else el.appendChild(q);
  }

  // ---------- buttons and menu items: hover, or hold a finger ----------
  var ACTIONS = "button, a.btn, nav a, .nav a, a.back";
  function hookAction(el) {
    if (el.__tipHooked || el.classList.contains("tip-q") || el.closest(".tip-bubble, .lang-switch, .ed-preview")) return;
    var tip = tipFor(ownText(el));
    var title = el.getAttribute("title");
    if (!tip && !title) return;
    el.__tipHooked = true;
    if (title) { el.removeAttribute("title"); if (!el.getAttribute("aria-label") && !ownText(el).trim()) el.setAttribute("aria-label", title); }
    var text = function () { return tip || (window.I18N ? I18N.t(title) : title); };
    var hoverTimer = 0;
    el.addEventListener("pointerenter", function (e) {
      if (e.pointerType !== "mouse") return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(function () { show(el, text()); }, 450);
    });
    el.addEventListener("pointerleave", function (e) { if (e.pointerType !== "mouse") return; clearTimeout(hoverTimer); if (bubbleFor === el) hide(); });
    el.addEventListener("pointerdown", function () { clearTimeout(hoverTimer); });
    // Touch: hold about half a second to read what it does (the tap is then cancelled).
    var holdTimer = 0, held = false, sx = 0, sy = 0;
    el.addEventListener("touchstart", function (e) {
      if (!on) return;
      held = false; sx = e.touches[0].clientX; sy = e.touches[0].clientY;
      holdTimer = setTimeout(function () { held = true; show(el, text()); }, 500);
    }, { passive: true });
    el.addEventListener("touchmove", function (e) {
      var t = e.touches[0];
      if (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10) clearTimeout(holdTimer);
    }, { passive: true });
    el.addEventListener("touchend", function (e) { clearTimeout(holdTimer); if (held) e.preventDefault(); });
    el.addEventListener("contextmenu", function (e) { if (held) e.preventDefault(); });
    el.addEventListener("click", function (e) { if (held) { held = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  }

  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches(NAMES)) addQ(root);
    if (root.matches && root.matches(ACTIONS)) hookAction(root);
    root.querySelectorAll(NAMES).forEach(addQ);
    root.querySelectorAll(ACTIONS).forEach(hookAction);
  }
  var pending = new Set(), scheduled = false;
  function flush() {
    scheduled = false;
    pending.forEach(function (n) { if (n.isConnected) scan(n); });
    pending.clear();
  }

  /** Menu switch: "💬 Tips on / off". */
  function toggle() {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "tips-toggle";
    var draw = function () {
      b.textContent = "💬 " + (lang() === "es" ? "Ayudas: " + (on ? "sí" : "no") : lang() === "pt" ? "Dicas: " + (on ? "sim" : "não") : "Tips: " + (on ? "on" : "off"));
      b.setAttribute("aria-pressed", on ? "true" : "false");
    };
    b.setAttribute("data-noi18n", "");
    b.addEventListener("click", function () {
      on = !on;
      try { localStorage.setItem(KEY, on ? "on" : "off"); } catch (e) { /* not remembered */ }
      document.documentElement.classList.toggle("tips-off", !on);
      hide(); draw();
    });
    draw();
    return b;
  }

  function start() {
    document.documentElement.classList.toggle("tips-off", !on);
    scan(document.body);
    new MutationObserver(function (list) {
      list.forEach(function (m) { m.addedNodes.forEach(function (n) { if (n.nodeType === 1) pending.add(n); }); });
      if (!scheduled && pending.size) { scheduled = true; requestAnimationFrame(flush); }
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);

  window.Tips = { toggle: toggle, show: show, hide: hide, tipFor: tipFor };
})();
