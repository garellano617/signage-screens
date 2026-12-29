"use strict";
/* Signage Portal: single-page app, hash routing, no build step.
 *
 * Your team:      #/ (overview of all clients), #/clients, #/settings
 *                 #/c/<clientId>/...   inside one client: overview, screens, playlists, media, logins
 * A client login: #/ , #/screens, #/playlists, #/media, #/logins, #/settings (always their own client)
 */

// ---------- helpers ----------
// Pages pass null for optional parts (like h() allows); the browser's replaceChildren/append would print "null".
for (const name of ["replaceChildren", "append", "prepend"]) {
  const orig = Element.prototype[name];
  Element.prototype[name] = function (...kids) { return orig.apply(this, kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false)); };
}
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v; // only used with static strings
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const $ = s => document.querySelector(s);
const app = () => $("#app");

async function api(method, url, body, headers) {
  const opt = { method, headers: Object.assign(scopeHeaders(), headers || {}) };
  // Files (FormData) go as they are; everything else as JSON.
  if (body instanceof FormData) opt.body = body;
  else if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const res = await fetch("/api" + url, opt);
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (res.status === 401 && !/^\/auth\/(login|signup|forgot|reset|verify|resend)/.test(url)) { state.user = null; renderLogin(); throw new Error("Please log in."); }
  if (!res.ok) throw new Error((data && data.error) || "Request failed (" + res.status + ")");
  return data;
}

let toastTimer;
function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (err ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), err ? 5000 : 2500);
}
const fail = e => toast(e.message || String(e), true);

function bytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i];
}
function ago(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}
function dur(sec) {
  if (!sec) return "0s";
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? (m + "m" + (s ? " " + s + "s" : "")) : s + "s";
}
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const statusPill = s => s.planned ? h("span", { class: "pill warn" }, h("span", { class: "dot" }), "No TV yet")
  : s.online
  ? h("span", { class: "pill ok" }, h("span", { class: "dot" }), "Online")
  : h("span", { class: "pill danger" }, h("span", { class: "dot" }), "Offline");

function dialog(title, body, { submit = "Save", danger = false, onSubmit } = {}) {
  return new Promise(resolve => {
    const err = h("div", { class: "form-error" });
    const btn = h("button", { type: "submit", class: danger ? "danger" : "primary" }, submit);
    const form = h("form", { method: "dialog" }, h("h2", {}, title), body, err,
      h("div", { class: "dlg-actions" }, h("button", { type: "button", onclick: () => { d.close(); resolve(null); } }, "Cancel"), btn));
    const d = h("dialog", {}, form);
    form.addEventListener("submit", async e => {
      e.preventDefault();
      err.textContent = ""; btn.disabled = true;
      try { const r = onSubmit ? await onSubmit(new FormData(form)) : true; d.close(); resolve(r === undefined ? true : r); }
      catch (ex) { err.textContent = ex.message; }
      finally { btn.disabled = false; }
    });
    d.addEventListener("close", () => { d.remove(); resolve(null); });
    document.body.append(d);
    d.showModal();
    const first = form.querySelector("input, select, textarea");
    if (first) first.focus();
  });
}
const confirmDlg = (title, text, submit = "Delete") => dialog(title, h("p", {}, text), { submit, danger: true });
const field = (label, input) => h("div", { class: "field" }, h("label", {}, label), input);

function thumb(m, cls) {
  const box = h("div", { class: cls || "thumb" });
  if (m.kind === "image") box.append(h("img", { src: m.src, alt: "", loading: "lazy" }));
  else if (m.kind === "video") box.append(h("video", { src: m.src + "#t=1", muted: true, preload: "metadata" }));
  else if (m.kind === "widget" && m.widget) { box.classList.add("widget-thumb"); const w = h("div", {}); box.append(w); requestAnimationFrame(() => SignageWidgets.render(w, m.widget, null, { still: true })); }
  else box.append(h("span", {}, "🌐 Web page"));
  return box;
}

// ---------- state ----------
const state = { user: null, timer: null, customers: [], cid: null, brand: { name: "Signage", color: "#2563eb", logo: null } };

// ---------- white label ----------
/** The portal's logo + name (your own branding once set under White Label & Clients). */
function brandMark(suffix) {
  const b = state.brand;
  return h("div", { class: "brand" }, b.logo ? h("img", { src: b.logo, alt: "", class: "brand-logo" }) : h("span", { class: "brand-icon", html: LOGO }),
    h("span", {}, b.name + (suffix || "")));
}
function applyBrand() {
  const b = state.brand;
  document.title = b.name;
  document.documentElement.style.setProperty("--accent", b.color);
  // Home-screen shortcut: its name and icons (new icons after a branding change: ?v=).
  const v = "?v=" + (b.iconVersion || "0");
  const setHead = (sel, attr, val) => { const e = document.querySelector(sel); if (e) e.setAttribute(attr, val); };
  setHead("meta[name=apple-mobile-web-app-title]", "content", b.name.length <= 12 ? b.name : (b.iconWord || "Signage").charAt(0) + (b.iconWord || "Signage").slice(1).toLowerCase());
  setHead("meta[name=theme-color]", "content", b.color);
  setHead("link[rel=apple-touch-icon]", "href", "/icons/180.png" + v);
  setHead("link[rel=icon][sizes]", "href", "/icons/32.png" + v);
  setHead("link[rel=manifest]", "href", "/manifest.webmanifest" + v);
}

/**
 * The home-screen icon: the logo (or the TV mark) on white, with the icon word under it in the main color.
 * Returns PNG data URLs by size. Kept inside the middle 80% so Android's round/squircle masks don't cut it.
 */
async function makeIcons(b) {
  const big = document.createElement("canvas"); big.width = big.height = 512;
  const g = big.getContext("2d");
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, 512, 512);
  const word = (b.iconWord || "").trim();
  const box = { x: 70, y: word ? 84 : 102, w: 372, h: word ? 236 : 308 };
  const load = src => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
  let im;
  try { im = b.logo ? await load(b.logo) : await load("data:image/svg+xml," + encodeURIComponent(LOGO.replace(/#2563eb/g, b.color).replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" '))); } catch (_) { im = null; }
  if (im) {
    const k = Math.min(box.w / im.width, box.h / im.height);
    const w = im.width * k, hh = im.height * k;
    g.drawImage(im, box.x + (box.w - w) / 2, box.y + (box.h - hh) / 2, w, hh);
  }
  if (word) {
    g.fillStyle = b.color; g.textAlign = "center"; g.textBaseline = "alphabetic";
    let fs = 78;
    const font = s => "800 " + s + "px system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif";
    g.font = font(fs);
    if ("letterSpacing" in g) g.letterSpacing = "3px";
    while (g.measureText(word).width > 340 && fs > 30) g.font = font(--fs);
    g.fillText(word, 256, 404);
  }
  const out = {};
  for (const s of [512, 192, 180, 32]) {
    const c = document.createElement("canvas"); c.width = c.height = s;
    const cg = c.getContext("2d"); cg.imageSmoothingQuality = "high";
    if (s === 32) { cg.drawImage(big, 72, 72, 368, 368, 0, 0, 32, 32); } // tiny tab icon: mostly the logo
    else cg.drawImage(big, 0, 0, s, s);
    out[s] = c.toDataURL("image/png");
  }
  return out;
}
/** After a branding change (or the first time), an admin's browser draws and saves the icons. */
async function refreshIcons() {
  const b = state.brand;
  if (!isAdmin() || !isStaff() || !b.iconKey || b.iconKey === b.iconsSaved) return;
  try {
    const icons = await makeIcons(b);
    state.brand = await api("POST", "/branding/icons", { key: b.iconKey, icons });
    applyBrand();
  } catch (e) { console.warn("Couldn't update the home-screen icons:", e.message); }
}
async function loadBrand() {
  try { state.brand = await (await fetch("/api/branding")).json(); } catch (_) {}
  applyBrand();
}
const isStaff = () => !!(state.user && state.user.isStaff);
const isAdmin = () => !!(state.user && state.user.role === "admin");
/** The client whose pages are open: from the address for your team, always their own for a client login. */
function scopeHeaders() { return isStaff() && state.cid ? { "X-Customer-Id": String(state.cid) } : {}; }
/** Start of links inside the open client. */
const base = () => isStaff() ? "#/c/" + state.cid : "#";
const go = path => { location.hash = base() + path; };
const currentClient = () => state.customers.find(c => c.id === state.cid) || null;
const clientName = () => isStaff() ? (currentClient() || {}).name || "Client" : state.user.customerName;

async function loadCustomers() {
  state.customers = isStaff() ? await api("GET", "/customers", undefined, { "X-Customer-Id": "" }) : [];
}

// ---------- navigation ----------
const ICONS = {
  prices: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5" fill="currentColor"/></svg>',
  design: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.6-.9 1.2-1.8-.5-1-.1-2.2 1.1-2.2H17a4 4 0 0 0 4-4c0-5.5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1.2" fill="currentColor"/><circle cx="10.5" cy="7" r="1.2" fill="currentColor"/><circle cx="15" cy="7.5" r="1.2" fill="currentColor"/></svg>',
  dashboard: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg>',
  screens: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8"/></svg>',
  playlists: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h13M3 12h13M3 18h9"/><path d="M17 15l5 3-5 3z" fill="currentColor"/></svg>',
  media: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/></svg>',
  clients: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21V8l9-5 9 5v13"/><path d="M9 21v-6h6v6"/><path d="M3 21h18"/></svg>',
  logins: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="8" r="4"/><path d="M1 21v-1a7 7 0 0 1 14 0v1"/><path d="M17 11h6M20 8v6"/></svg>',
  channels: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M17 2l-5 5-5-5"/></svg>',
  walls: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="9" height="7" rx="1"/><rect x="13" y="4" width="9" height="7" rx="1"/><rect x="2" y="13" width="9" height="7" rx="1"/><rect x="13" y="13" width="9" height="7" rx="1"/></svg>',
  wizard: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8l1.4 1.4M17.8 6.2l1.4-1.4M12.2 6.2l-1.4-1.4"/><path d="M15 9l-12 12"/></svg>',
  widgets: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><circle cx="17.5" cy="17.5" r="3.5"/></svg>',
  content: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7l9-4 9 4-9 4z"/><path d="M3 12l9 4 9-4"/><path d="M3 17l9 4 9-4"/></svg>',
  billing: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/></svg>',
  reports: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  monitoring: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 8-6-16-3 8H2"/></svg>',
  download: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v3h16v-3"/></svg>',
  profile: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 21v-1a8 8 0 0 1 16 0v1"/></svg>',
  back: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>',
  settings: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>'
};
const LOGO = '<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="13" rx="2" fill="#2563eb"/><path d="M10 8l5 2.5-5 2.5z" fill="#fff"/><rect x="8" y="19" width="8" height="2" rx="1" fill="#2563eb"/></svg>';

// Pages inside one client (same for your team inside a client and for a client's own login).
const clientRoutes = [
  [/^\/?$/, "dashboard", renderDashboard],
  [/^\/wizard$/, "wizard", renderWizard],
  [/^\/monitoring$/, "monitoring", renderMonitoring],
  [/^\/reports$/, "reports", renderReports],
  [/^\/billing$/, "billing", renderBilling],
  [/^\/screens$/, "screens", renderScreens],
  [/^\/screens\/(\d+)$/, "screens", renderScreen],
  [/^\/screens\/(\d+)\/layers$/, "design", renderLayers],
  [/^\/design$/, "design", renderDesign],
  [/^\/channels$/, "channels", renderChannels],
  [/^\/channels\/(\d+)$/, "channels", renderChannel],
  [/^\/channels\/(\d+)\/layers$/, "design", (main, id) => renderLayers(main, id, "channel")],
  [/^\/walls$/, "walls", renderWalls],
  [/^\/walls\/(\d+)$/, "walls", renderWall],
  [/^\/walls\/(\d+)\/layers$/, "design", (main, id) => renderLayers(main, id, "wall")],
  // Playlists were removed: screens show only their design. Old links go to Design.
  [/^\/playlists(\/\d+)?$/, "design", main => { go("/design"); }],
  [/^\/slides\/(\d+)$/, "design", (main, id) => renderLayers(main, id, "slide")],
  [/^\/media$/, "media", renderMedia],
  [/^\/widgets$/, "widgets", renderWidgets],
  [/^\/prices$/, "prices", renderPrices],
  [/^\/logins$/, "logins", renderLogins]
];
// Your team's main level.
const staffRoutes = [
  [/^\/?$/, "dashboard", renderOverview],
  [/^\/clients$/, "clients", renderClients],
  [/^\/monitoring$/, "monitoring", renderMonitoring],
  [/^\/reports$/, "reports", renderReports],
  [/^\/billing$/, "billing", renderBilling],
  [/^\/download$/, "download", renderDownload],
  [/^\/(profile|settings)$/, "profile", renderProfile]
];
// Extra pages a client's own login has outside the client menu.
const clientLoginRoutes = [
  [/^\/download$/, "download", renderDownload],
  [/^\/(profile|settings)$/, "profile", renderProfile]
];

const CONTENT_SECTIONS = ["media", "widgets"];
let contentOpen = null; // null = open when a content page is shown

function shell(section, inClient) {
  state.section = section; helpButton();
  const hp = document.getElementById("help-panel"); if (hp && hp.redraw) setTimeout(hp.redraw, 0);
  const link = (href, key, label, cls) => h("a", { href, class: (section === key ? "active " : "") + (cls || ""), html: ICONS[key] + "<span>" + label + "</span>" });
  const contentGroup = () => {
    const open = contentOpen === null ? CONTENT_SECTIONS.includes(section) : contentOpen;
    const sub = h("div", { class: "submenu" + (open ? " open" : "") },
      link(base() + "/media", "media", "Media library", "sub"),
      link(base() + "/widgets", "widgets", "Widgets", "sub"));
    return h("div", { class: "navgroup" },
      h("button", { type: "button", class: "navgroup-head" + (CONTENT_SECTIONS.includes(section) ? " active" : ""), "aria-expanded": String(open),
        onclick: e => { contentOpen = !sub.classList.contains("open"); sub.classList.toggle("open", contentOpen); e.currentTarget.setAttribute("aria-expanded", String(contentOpen)); },
        html: ICONS.content + "<span>Content</span><i class='caret'></i>" }),
      sub);
  };
  let links;
  const simple = simpleMode();
  if (inClient) {
    const c = isStaff() ? currentClient() : null;
    links = [
      isStaff() ? link("#/clients", "back", "All clients") : null,
      h("div", { class: "client-head" }, h("div", { class: "client-label" }, isStaff() ? "Client" : "Account"), h("div", { class: "client-title" }, clientName()),
        c && !c.active ? h("span", { class: "pill warn" }, "Paused") : null),
      link(base() + "/", "dashboard", "Dashboard"),
      simple ? null : contentGroup(),
      simple ? null : link(base() + "/wizard", "wizard", "Wizard"),
      simple ? null : link(base() + "/channels", "channels", "Channels"),
      simple ? null : link(base() + "/walls", "walls", "Video walls"),
      link(base() + "/design", "design", "Design"),
      link(base() + "/prices", "prices", "Prices"),
      link(base() + "/screens", "screens", "Screens"),
      simple ? link(base() + "/media", "media", "Media library") : null,
      simple ? null : link(base() + "/monitoring", "monitoring", "Screen Monitoring"),
      simple ? null : link(base() + "/reports", "reports", "Reports"),
      link(base() + "/billing", "billing", "Billing"),
      isStaff() ? (isAdmin() ? link(base() + "/logins", "logins", "Logins") : null) : link("#/download", "download", "Download App"),
      isStaff() ? null : link("#/profile", "profile", "Profile & Admins")
    ];
  } else if (isStaff()) {
    links = [link("#/", "dashboard", "Dashboard"), link("#/clients", "clients", "White Label & Clients"),
      simple ? null : link("#/monitoring", "monitoring", "Screen Monitoring"), simple ? null : link("#/reports", "reports", "Reports"), link("#/billing", "billing", "Billing"), link("#/download", "download", "Download App"),
      link("#/profile", "profile", "Profile & Admins")];
  } else {
    // A client's login on Download App / Profile: same menu as inside their account.
    return shell(section, true);
  }
  const nav = h("nav", { class: "nav" + (inClient && isStaff() ? " in-client" : "") },
    brandMark(), modeSwitch(), links,
    h("div", { class: "spacer" }), Tips.toggle(), I18N.switcher(), h("div", { class: "who" }, state.user.email));
  const main = h("main", {});
  app().replaceChildren(h("div", { class: "layout" }, nav, main));
  return main;
}

async function route() {
  clearInterval(state.timer); state.timer = null;
  window.onbeforeunload = null;
  state.leaveGuard = null; shownHash = location.hash;
  const rm = location.hash.match(/^#\/reset\/([\w-]{20,100})$/);
  if (rm) return renderReset(rm[1]);
  if (!state.user) return location.hash === "#/signup" ? renderSignup() : location.hash === "#/forgot" ? renderForgot() : renderLogin();
  let path = location.hash.replace(/^#/, "") || "/";
  // The QR code on a TV's pairing screen opens #/pair/CODE: open Add screen with the code filled in.
  const pm = path.match(/^(\/c\/\d+)?\/pair\/([A-Za-z0-9]{6})$/);
  if (pm) {
    state.pendingPair = pm[2].toUpperCase();
    if (!isStaff() || pm[1]) { location.hash = "#" + (pm[1] || "") + "/screens"; return; }
    return renderPairPick(shell("clients", false), state.pendingPair);
  }
  let table, inClient = false;
  if (isStaff()) {
    const m = path.match(/^\/c\/(\d+)(\/.*)?$/);
    if (m) {
      state.cid = Number(m[1]);
      if (!currentClient()) await loadCustomers().catch(() => {});
      if (!currentClient()) { location.hash = "#/clients"; return; }
      path = m[2] || "/"; table = clientRoutes; inClient = true;
    } else { state.cid = null; table = staffRoutes; }
  } else {
    state.cid = state.user.customerId;
    if (clientLoginRoutes.some(([re]) => re.test(path))) table = clientLoginRoutes;
    else { table = clientRoutes; inClient = true; }
  }
  for (const [re, section, fn] of table) {
    const m = path.match(re);
    if (m) {
      const main = shell(section, inClient);
      main.append(h("div", { class: "muted" }, "Loading…"));
      try { await fn(main, ...m.slice(1)); } catch (e) { if (state.user) main.replaceChildren(h("div", { class: "card" }, "Couldn't load this page: " + e.message)); }
      if (state.pendingPair && inClient && path === "/screens") { const c = state.pendingPair; state.pendingPair = null; pairDialog(c); }
      return;
    }
  }
  location.hash = inClient ? base() + "/" : "#/";
}
// ---------- unsaved changes when leaving a page ----------
// A page with something being edited sets state.leaveGuard = { isDirty(), save() }. Going to another page
// then asks Save / Don't save / Keep editing, or saves on its own if "Save automatically" is on (kept in this browser).
const LEAVE_KEY = "designAutoSave";
// Phone/tablet helpers: a finger instead of a mouse, and a screen too narrow for side-by-side panels.
const touchScreen = () => matchMedia("(hover: none) and (pointer: coarse)").matches;
const narrowScreen = () => matchMedia("(max-width: 900px)").matches;
// Simple mode (for beginners): fewer pages, and a designer with only templates, media and easy changes.
// Expert mode: everything. Remembered on this device.
const MODE_KEY = "sg-mode";
// Designer layout: the new one (design fills the page, tools under it) unless "Use the old layout" was picked.
const ED_LAYOUT_KEY = "sg-ed-layout";
const edLayoutV2 = () => { try { return localStorage.getItem(ED_LAYOUT_KEY) !== "classic"; } catch (_) { return true; } };
const simpleMode = () => { try { return localStorage.getItem(MODE_KEY) === "simple"; } catch (_) { return false; } };
function modeSwitch() {
  const simple = simpleMode();
  const pick = async v => {
    if ((v === "simple") === simple) return;
    if (!(await settleLeave())) return;
    state.leaveGuard = null; window.onbeforeunload = null;
    try { localStorage.setItem(MODE_KEY, v); } catch (_) {}
    location.reload();
  };
  return h("div", { class: "mode-switch", role: "group", "aria-label": "Mode" },
    h("button", { type: "button", class: simple ? "on" : "", "aria-pressed": String(simple), title: "Only the basics: pick a template, change words and pictures", onclick: () => pick("simple") }, "Simple mode"),
    h("button", { type: "button", class: simple ? "" : "on", "aria-pressed": String(!simple), title: "Every tool and page", onclick: () => pick("expert") }, "Expert mode"));
}
const autoSaveOn = () => { try { return localStorage.getItem(LEAVE_KEY) === "1"; } catch (_) { return false; } };
const setAutoSave = on => { try { localStorage.setItem(LEAVE_KEY, on ? "1" : "0"); } catch (_) { /* private window */ } };
/** Asks what to do with unsaved changes: resolves "save", "discard" or "stay". */
function leaveDlg({ away = false } = {}) {
  return new Promise(resolve => {
    let answer = "stay";
    const always = h("input", { type: "checkbox" });
    const pick = a => { answer = a; if (a === "save" && always.checked) setAutoSave(true); d.close(); };
    const saveB = h("button", { type: "button", class: "primary", onclick: () => pick("save") }, "Save");
    const d = h("dialog", {}, h("form", { method: "dialog", onsubmit: e => e.preventDefault() },
      h("h2", {}, "Save your changes?"),
      h("p", {}, away ? "You switched to another window while this design had changes that aren't saved yet. Saving updates the screens that use it within 30 seconds."
        : "This design has changes that aren't saved yet. Saving updates the screens that use it within 30 seconds."),
      h("label", { class: "check-row" }, always, "Always save automatically when I leave or switch windows (you can turn it off next to the Save button)"),
      h("div", { class: "dlg-actions" },
        h("button", { type: "button", onclick: () => pick("stay") }, away ? "Not now" : "Keep editing"),
        away ? null : h("button", { type: "button", class: "danger", onclick: () => pick("discard") }, "Don't save"),
        saveB)));
    d.addEventListener("close", () => { d.remove(); resolve(answer); });
    document.body.append(d);
    d.showModal();
    saveB.focus();
  });
}
/** Resolves true when it's fine to leave the current page (nothing to save, saved, or discarded). */
async function settleLeave() {
  const g = state.leaveGuard;
  if (!g || !g.isDirty()) return true;
  const choice = autoSaveOn() ? "save" : await leaveDlg();
  if (choice === "stay") return false;
  if (choice === "discard") return true;
  try { await g.save(true); toast(autoSaveOn() ? "Changes saved automatically." : "Changes saved."); return true; }
  catch (e) { fail(e); return false; }
}
let shownHash = location.hash, leaving = false;
window.addEventListener("hashchange", async () => {
  if (leaving) return;
  const g = state.leaveGuard;
  if (g && g.isDirty()) {
    const target = location.hash;
    // Stay on this page until the changes are saved or let go. (Listeners on this page see the old address and keep running.)
    history.replaceState(null, "", location.pathname + location.search + shownHash);
    leaving = true;
    let ok = false;
    try { ok = await settleLeave(); } finally { leaving = false; }
    if (!ok) return;
    state.leaveGuard = null;
    if (location.hash === target) route(); else location.hash = target;
    return;
  }
  shownHash = location.hash;
  route();
});

/** Re-runs fn every ms while the same page stays open. */
function poll(fn, ms) {
  clearInterval(state.timer);
  const here = location.hash;
  state.timer = setInterval(() => { if (location.hash === here) fn(); }, ms);
}

// ---------- AI help: the ? button on every page ----------
const HELP_SUGGEST = {
  dashboard: ["How do I connect a new TV?", "Why is a screen offline?", "How do I change what a TV shows?"],
  screens: ["How do I connect a new TV?", "How do I design what a screen shows?", "How do I rotate a screen to portrait?"],
  screen: ["How do I set a schedule?", "How do I replace a broken TV?", "The TV doesn't show my changes"],
  layers: ["How do I add a price list?", "How do pictures take turns as a slideshow?", "How do I make text glow like neon?", "How do I move several items together on the timeline?"],
  design: ["How do I start from a template?", "How do I add a clock or the weather?", "How do I make pictures take turns?"],
  media: ["Which video format works best?", "How do I add a web page?"],
  widgets: ["How do I add a clock or weather?", "How do I add a QR code?"],
  prices: ["How do I put a price on a design?", "How do prices update from my register?"],
  walls: ["How do I set up a video wall?", "How do I line up the picture across TV frames?"],
  wall: ["How do I add Santa flying across the wall?", "Why doesn't my widget show on the wall?"],
  channels: ["What is a channel?", "How do I put several screens on one channel?"],
  download: ["How do I install the app on a Fire TV Stick?", "How do TVs get app updates?"],
  monitoring: ["What does offline mean?", "How do I take a screenshot of every TV?"],
  reports: ["How do I see how many times something played?", "How do I export a report?"],
  clients: ["How do I add a client?", "What happens when I pause a client?"]
};
let helpChat = [], helpBusy = false, helpInfo = null;
// Designer clipboard (copied items, and a copied style): kept while moving between designs.
let edClip = null, edStyle = null;
try { helpChat = JSON.parse(sessionStorage.getItem("helpChat") || "[]"); } catch (_) { helpChat = []; }
const helpKeep = () => { try { sessionStorage.setItem("helpChat", JSON.stringify(helpChat.slice(-30))); } catch (_) {} };
function helpRemove() { const f = document.getElementById("help-fab"), p = document.getElementById("help-panel"); if (f) f.remove(); if (p) p.remove(); }
/** Answer text → safe HTML: **bold**, `code`, numbered and bulleted lists, paragraphs. */
function helpHtml(text) {
  const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out = []; let list = null;
  for (const line of text.split(/\n/)) {
    const m = line.match(/^\s*(?:(\d+)[.)]|[-*•])\s+(.*)$/);
    if (m) { const tag = m[1] ? "ol" : "ul"; if (!list || list.tag !== tag) { list = { tag, items: [] }; out.push(list); } list.items.push(inline(m[2])); continue; }
    list = null;
    if (line.trim()) out.push("<p>" + inline(line.replace(/^#+\s*/, "")) + "</p>");
  }
  return out.map(x => typeof x === "string" ? x : "<" + x.tag + ">" + x.items.map(i => "<li>" + i + "</li>").join("") + "</" + x.tag + ">").join("");
}
function helpButton() {
  if (document.getElementById("help-fab")) return;
  document.body.append(h("button", { type: "button", id: "help-fab", title: "Help", "aria-label": "Help", onclick: helpOpen }, h("span", {}, "?"), h("span", { class: "help-fab-label" }, "Help")));
}
/** Which suggestions fit the page (from the address, since several pages share a menu section). */
function helpKey() {
  const p = location.hash.replace(/^#/, "").replace(/^\/c\/\d+/, "");
  if (/\/layers$/.test(p)) return "layers";
  if (/^\/screens\/\d+$/.test(p)) return "screen";
  if (/^\/walls\/\d+$/.test(p)) return "wall";
  return state.section;
}
/** The screen whose page is open (its page or its designer), for "show the AI this TV's screenshot". */
const helpScreenId = () => { const m = location.hash.match(/\/screens\/(\d+)(?:\/layers)?$/); return m ? Number(m[1]) : null; };
let helpPic = null, helpUseTv = true;
/** A picture file → a JPEG data: URL, at most 1568 px on its longest side (what the AI reads at full detail). */
function helpShrink(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file.type)) return reject(new Error("Pick a picture (a screenshot or a photo)."));
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1568 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas"); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That picture can't be opened. Try a JPG or PNG.")); };
    img.src = url;
  });
}
function helpPageName() {
  const t = document.querySelector("main h1");
  return (t ? t.textContent.trim() + " · " : "") + (location.hash.replace(/^#/, "").replace(/^\/c\/\d+/, "") || "/");
}
async function helpOpen() {
  let panel = document.getElementById("help-panel");
  if (panel) { panel.remove(); return; }
  const list = h("div", { class: "help-list" });
  const input = h("textarea", { rows: 2, maxlength: 1500, placeholder: "Ask anything about using the portal or the TVs…",
    onkeydown: e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } } });
  const sendBtn = h("button", { type: "button", class: "primary", onclick: () => send() }, "Ask");
  const note = h("div", { class: "help-note small muted" });
  // Pictures: attach (📎, camera on phones) or paste a screenshot; on a screen's page, the TV's latest screenshot.
  const fileIn = h("input", { type: "file", accept: "image/*", style: "display:none", onchange: () => { if (fileIn.files[0]) addPic(fileIn.files[0]); fileIn.value = ""; } });
  const clip = h("button", { type: "button", class: "help-clip", title: "Add a screenshot or photo", "aria-label": "Add a screenshot or photo", onclick: () => fileIn.click() }, "📎");
  const picRow = h("div", { class: "help-pics" });
  async function addPic(f) { try { helpPic = await helpShrink(f); drawPics(); input.focus(); } catch (e) { toast(e.message, true); } }
  input.addEventListener("paste", e => { const f = [...(e.clipboardData || {}).files || []].find(x => /^image\//.test(x.type)); if (f) { e.preventDefault(); addPic(f); } });
  function drawPics() {
    const sid = helpScreenId();
    picRow.replaceChildren(...[
      sid ? h("label", { class: "check-row small help-tv" }, h("input", { type: "checkbox", checked: helpUseTv, onchange: e => { helpUseTv = e.target.checked; } }), "Show the AI this TV's latest screenshot") : null,
      helpPic ? h("div", { class: "help-thumb" }, h("img", { src: helpPic, alt: "Picture to send" }),
        h("button", { type: "button", title: "Remove picture", "aria-label": "Remove picture", onclick: () => { helpPic = null; drawPics(); } }, "×")) : null].filter(Boolean));
    picRow.style.display = sid || helpPic ? "" : "none";
  }
  panel = h("div", { id: "help-panel", role: "dialog", "aria-label": "Help" },
    h("div", { class: "help-head" }, h("strong", {}, "✨ Help"),
      h("button", { type: "button", class: "small", title: "Start over", onclick: () => { helpChat = []; helpKeep(); draw(); } }, "New chat"),
      h("button", { type: "button", class: "small help-x", title: "Close", "aria-label": "Close", onclick: () => panel.remove() }, "×")),
    list, picRow, h("div", { class: "help-input" }, clip, fileIn, input, sendBtn), note);
  document.body.append(panel);
  function draw() {
    const kids = [];
    if (!helpChat.length) {
      kids.push(h("div", { class: "help-msg bot" }, h("p", {}, "Hi! Ask me how to do anything in the portal: connecting TVs, playlists, designing screens, schedules, video walls, the TV app, and more.")));
      const sug = (HELP_SUGGEST[helpKey()] || HELP_SUGGEST.dashboard).concat(helpScreenId() ? ["What is this TV showing right now?"] : []);
      kids.push(h("div", { class: "help-sug" }, sug.map(q => h("button", { type: "button", class: "small", onclick: () => send(q) }, q))));
    }
    helpChat.forEach(m => kids.push(m.role === "user" ? h("div", { class: "help-msg me" }, m.pics ? h("div", { class: "help-msg-pics small" }, m.pics) : null, m.content)
      : h("div", { class: "help-msg bot" + (m.error ? " err" : ""), html: m.error ? "" : helpHtml(m.content) }, m.error ? m.content : null)));
    if (helpBusy) kids.push(h("div", { class: "help-msg bot help-typing" }, h("span"), h("span"), h("span")));
    list.replaceChildren(...kids);
    list.scrollTop = list.scrollHeight;
    sendBtn.disabled = helpBusy;
    note.textContent = helpInfo && !helpInfo.enabled ? "AI help isn't turned on yet: it needs the AI key on the server (the same one as the ✨ AI designer)."
      : helpInfo ? "Answers come from AI and can be wrong. " + helpInfo.left + " questions left today." : "";
  }
  async function send(q) {
    let question = (q || input.value).trim();
    if (helpPic && !question) question = "What do you see here, and what should I do?";
    if (!question || helpBusy) return;
    input.value = "";
    // Earlier pictures aren't sent again (only a note), so each question costs about the same.
    const history = helpChat.filter(m => !m.error).map(m => ({ role: m.role, content: (m.pics ? "[" + m.pics + "] " : "") + m.content }));
    const sid = helpScreenId() && helpUseTv ? helpScreenId() : null, image = helpPic;
    const pics = [image ? "📎 Picture attached" : null, sid ? "📺 TV screenshot" : null].filter(Boolean).join(" · ");
    helpChat.push({ role: "user", content: question, pics: pics || undefined }); helpBusy = true; helpPic = null; drawPics(); draw();
    try {
      const r = await api("POST", "/ai/help", { question, history, page: helpPageName(), image: image || undefined, screenId: sid || undefined, lang: I18N.lang() });
      helpChat.push({ role: "assistant", content: r.answer });
      if (helpInfo) helpInfo.left = r.left;
    } catch (e) {
      const mine = helpChat.pop();
      helpChat.push(mine, { role: "assistant", content: e.message || "Something went wrong. Try again.", error: true });
      if (image && !helpPic) { helpPic = image; drawPics(); }
    } finally { helpBusy = false; helpKeep(); if (panel.isConnected) draw(); }
  }
  draw(); drawPics();
  panel.redraw = () => { if (panel.isConnected) { draw(); drawPics(); } };
  input.focus();
  if (!helpInfo) { helpInfo = await api("GET", "/ai/help").catch(() => null); if (panel.isConnected) draw(); }
}

// ---------- login ----------
function renderLogin() {
  clearInterval(state.timer);
  helpRemove();
  const err = h("div", { class: "form-error" });
  const btn = h("button", { type: "submit", class: "primary", style: "width:100%;justify-content:center" }, "Log in");
  const form = h("form", { class: "card login" },
    brandMark(state.brand.name === "Signage" ? " Portal" : ""),
    field("Email", h("input", { name: "email", type: "email", autocomplete: "username", required: true })),
    field("Password", h("input", { name: "password", type: "password", autocomplete: "current-password", required: true })),
    h("p", { class: "small", style: "margin:-.4rem 0 .8rem;text-align:right" }, h("a", { href: "#/forgot", onclick: e => { e.preventDefault(); location.hash = "#/forgot"; renderForgot(); } }, "Forgot password?")),
    err, btn,
    h("p", { class: "small muted signup-link", style: "text-align:center", hidden: true }, "New here? ", h("a", { href: "#/signup", onclick: e => { e.preventDefault(); location.hash = "#/signup"; renderSignup(); } }, "Create an account")));
  // Opened from a TV's pairing QR code: sign-in only (app stores such as Amazon's require no sign-up from the device).
  if (!location.hash.startsWith("#/pair/"))
    api("GET", "/auth/signup").then(r => { if (r && r.open) form.querySelector(".signup-link").hidden = false; }).catch(() => {});
  form.addEventListener("submit", async e => {
    e.preventDefault(); err.textContent = ""; btn.disabled = true;
    const f = new FormData(form);
    try {
      const r = await api("POST", "/auth/login", { email: f.get("email"), password: f.get("password") });
      if (r.needCode) return renderCode(r);
      state.user = r.user; await loadCustomers(); route(); refreshIcons();
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  app().replaceChildren(h("div", { class: "login-wrap" }, form, I18N.switcher(), h("a", { class: "small muted", href: "/privacy", target: "_blank", rel: "noopener", style: "display:block;text-align:center;margin-top:.75rem" }, "Privacy policy")));
  form.querySelector("input").focus();
}

// ---------- sign up (a new client makes their own account) ----------
function renderSignup() {
  clearInterval(state.timer);
  helpRemove();
  const err = h("div", { class: "form-error" });
  const btn = h("button", { type: "submit", class: "primary", style: "width:100%;justify-content:center" }, "Create my account");
  const toLogin = e => { e.preventDefault(); location.hash = "#/"; renderLogin(); };
  // What they agree to: the free trial (days and screens from the server) and how billing works afterwards.
  const terms = h("div", { class: "signup-terms" });
  const showTerms = (days, screens) => terms.replaceChildren(
    h("strong", {}, days ? "Free trial and billing" : "Billing"),
    h("ul", {},
      days ? h("li", {}, "Free for " + days + " days on " + screens + " screen. No payment needed to start.") : h("li", {}, "You can set up your designs right away. To connect a TV, set up a monthly payment under Billing."),
      days ? h("li", {}, "When the free trial ends, your TV shows a \"free trial ended\" message until you set up a monthly payment under Billing.") : null,
      days ? h("li", {}, "Nothing is charged when the trial ends. We never charge you unless you set up a payment yourself.") : null,
      h("li", {}, "Before you pay, you choose your screens and plan and see the monthly price."),
      h("li", {}, "Once you set it up, payment is taken automatically every month from the bank account or card you choose."),
      h("li", {}, "To change or cancel your plan, contact us.")));
  showTerms(30, 1);
  api("GET", "/auth/signup").then(r => { if (r && r.trialDays !== undefined) { showTerms(r.trialDays, r.trialScreens || 1); } }).catch(() => {});
  const form = h("form", { class: "card login" },
    brandMark(state.brand.name === "Signage" ? " Portal" : ""),
    h("h2", { style: "margin:0 0 .25rem;font-size:1.1rem;text-align:center" }, "Create your account"),
    h("p", { class: "small muted", style: "text-align:center;margin:0 0 1rem" }, "Put your own pictures, videos and messages on your TV screens."),
    field("Business name", h("input", { name: "business", autocomplete: "organization", required: true, maxlength: 120 })),
    field("Your name", h("input", { name: "name", autocomplete: "name", required: true, maxlength: 100 })),
    field("Email", h("input", { name: "email", type: "email", autocomplete: "email", required: true, maxlength: 200 })),
    field("Phone (optional)", h("input", { name: "phone", type: "tel", autocomplete: "tel", maxlength: 40 })),
    field("Password (at least 8 characters)", h("input", { name: "password", type: "password", autocomplete: "new-password", required: true, minlength: 8 })),
    terms,
    h("label", { class: "check-row signup-agree" }, h("input", { type: "checkbox", name: "agree", required: true }),
      h("span", {}, "I have read and agree to the free trial and billing terms above and the ",
        h("a", { href: "/privacy", target: "_blank", rel: "noopener" }, "Privacy policy"), ".")),
    err, btn,
    h("p", { class: "small muted", style: "text-align:center" }, "Already have an account? ", h("a", { href: "#/", onclick: toLogin }, "Log in")));
  form.addEventListener("submit", async e => {
    e.preventDefault(); err.textContent = ""; btn.disabled = true;
    const f = new FormData(form);
    try {
      const r = await api("POST", "/auth/signup", Object.assign(Object.fromEntries(["business", "name", "email", "phone", "password"].map(k => [k, f.get(k)])), { agree: !!f.get("agree") }));
      state.user = r.user;
      // On a free trial they go straight to their screens; otherwise on to billing.
      location.hash = r.trialDays ? "#/" : r.next === "billing" ? "#/billing" : "#/"; await loadCustomers(); route(); refreshIcons();
      toast(r.trialDays ? "Welcome! Your " + r.trialDays + "-day free trial has started. You can connect 1 TV." : r.next === "billing" ? "Welcome! Now choose your screens and set up your monthly payment." : "Welcome! Your account is ready.");
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  app().replaceChildren(h("div", { class: "login-wrap" }, form, I18N.switcher()));
  form.querySelector("input").focus();
}

// ---------- two-step login: the code ----------
function renderCode(info) {
  const err = h("div", { class: "form-error" });
  const sent = h("p", { class: "small muted", style: "text-align:center;margin:0 0 1rem" });
  const say = r => { sent.textContent = (r.via === "sms" ? "We texted a 6-digit code to " : "We emailed a 6-digit code to ") + r.sentTo + ". It works for 10 minutes." + (r.via === "sms" ? "" : " Check your spam folder if you don't see it."); };
  say(info);
  const codeIn = h("input", { name: "code", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 7, required: true, style: "font-size:1.6rem;letter-spacing:.35em;text-align:center" });
  const btn = h("button", { type: "submit", class: "primary", style: "width:100%;justify-content:center" }, "Log in");
  const form = h("form", {},
    h("h2", { style: "margin:0 0 .25rem;font-size:1.1rem;text-align:center" }, "Enter your login code"), sent,
    field("Login code", codeIn),
    h("label", { class: "check-row" }, h("input", { type: "checkbox", name: "remember", checked: true }), "Don't ask for a code on this device for 30 days"),
    err, btn,
    h("p", { class: "small", style: "text-align:center" }, h("a", { href: "#", onclick: async e => {
      e.preventDefault(); err.textContent = "";
      try { const r = await api("POST", "/auth/resend", {}); say(r); toast("New code sent."); codeIn.value = ""; codeIn.focus(); }
      catch (ex) { if (/expired|Log in again/.test(ex.message)) { renderLogin(); toast(ex.message, true); } else err.textContent = ex.message; }
    } }, "Send a new code")));
  authPage(form, backToLogin());
  const submit = async () => {
    err.textContent = ""; btn.disabled = true;
    try {
      const r = await api("POST", "/auth/verify", { code: codeIn.value, remember: form.querySelector("[name=remember]").checked });
      state.user = r.user; await loadCustomers(); route(); refreshIcons();
    } catch (ex) {
      btn.disabled = false;
      if (/Log in again/.test(ex.message)) { renderLogin(); toast(ex.message, true); } else { err.textContent = ex.message; codeIn.select(); }
    }
  };
  form.addEventListener("submit", e => { e.preventDefault(); submit(); });
  codeIn.addEventListener("input", () => { if (codeIn.value.replace(/\D/g, "").length === 6 && !btn.disabled) submit(); });
  codeIn.focus();
}

// ---------- forgot password ----------
function authPage(...children) {
  clearInterval(state.timer);
  helpRemove();
  const card = h("div", { class: "card login" }, brandMark(state.brand.name === "Signage" ? " Portal" : ""), ...children);
  app().replaceChildren(h("div", { class: "login-wrap" }, card, I18N.switcher()));
  return card;
}
const backToLogin = () => h("p", { class: "small muted", style: "text-align:center" },
  h("a", { href: "#/", onclick: e => { e.preventDefault(); location.hash = "#/"; renderLogin(); } }, "Back to log in"));

function renderForgot() {
  const err = h("div", { class: "form-error" });
  const btn = h("button", { type: "submit", class: "primary", style: "width:100%;justify-content:center" }, "Email me a reset link");
  const form = h("form", {},
    h("h2", { style: "margin:0 0 .25rem;font-size:1.1rem;text-align:center" }, "Forgot your password?"),
    h("p", { class: "small muted", style: "text-align:center;margin:0 0 1rem" }, "Enter the email you log in with. We'll send you a link to choose a new password."),
    field("Email", h("input", { name: "email", type: "email", autocomplete: "username", required: true })),
    err, btn);
  const card = authPage(form, backToLogin());
  form.addEventListener("submit", async e => {
    e.preventDefault(); err.textContent = ""; btn.disabled = true;
    try {
      await api("POST", "/auth/forgot", { email: new FormData(form).get("email") });
      form.replaceWith(h("div", {},
        h("h2", { style: "margin:0 0 .5rem;font-size:1.1rem;text-align:center" }, "Check your email"),
        h("p", { style: "text-align:center" }, "If an account uses that email, we sent a link to choose a new password. It works for 30 minutes."),
        h("p", { class: "small muted", style: "text-align:center" }, "Don't see it? Check your spam or junk folder.")));
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  card.querySelector("input").focus();
}

async function renderReset(token) {
  const card = authPage(h("p", { class: "muted", style: "text-align:center" }, "Loading…"));
  let info;
  try { info = await api("GET", "/auth/reset?t=" + encodeURIComponent(token)); }
  catch (ex) { card.replaceChildren(brandMark(""), h("p", { class: "form-error" }, ex.message), backToLogin()); return; }
  const err = h("div", { class: "form-error" });
  const btn = h("button", { type: "submit", class: "primary", style: "width:100%;justify-content:center" }, "Save new password");
  const form = h("form", {},
    h("h2", { style: "margin:0 0 .25rem;font-size:1.1rem;text-align:center" }, "Choose a new password"),
    h("p", { class: "small muted", style: "text-align:center;margin:0 0 1rem" }, info.email),
    h("input", { type: "email", name: "username", value: info.email, autocomplete: "username", hidden: true }),
    field("New password (at least 8 characters)", h("input", { name: "password", type: "password", autocomplete: "new-password", required: true, minlength: 8 })),
    field("Type it again", h("input", { name: "again", type: "password", autocomplete: "new-password", required: true, minlength: 8 })),
    err, btn);
  card.replaceChildren(brandMark(state.brand.name === "Signage" ? " Portal" : ""), form, backToLogin());
  form.addEventListener("submit", async e => {
    e.preventDefault(); err.textContent = "";
    const f = new FormData(form);
    if (f.get("password") !== f.get("again")) { err.textContent = "The two passwords don't match."; return; }
    btn.disabled = true;
    try {
      await api("POST", "/auth/reset", { token, password: f.get("password") });
      state.user = null;
      history.replaceState(null, "", location.pathname + "#/");
      renderLogin();
      toast("Password changed. Log in with your new password.");
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  form.querySelector("input[name=password]").focus();
}

const stat = (num, lbl, href) => h(href ? "a" : "div", { class: "card stat" + (href ? " link" : ""), href }, h("div", { class: "num" }, num), h("div", { class: "lbl" }, lbl));
const pageHead = (title, sub, ...actions) => h("div", { class: "page-head" },
  h("div", {}, h("h1", {}, title), sub ? h("div", { class: "muted small" }, sub) : null),
  actions.length ? h("div", { class: "actions" }, actions) : null);

// ---------- your team: overview of all clients ----------
async function renderOverview(main) {
  const [d] = await Promise.all([api("GET", "/dashboard"), loadCustomers()]);
  const clients = state.customers;
  main.replaceChildren(
    pageHead("Dashboard", "All clients", isAdmin() ? h("button", { class: "primary", onclick: () => clientDialog() }, "+ New client") : null),
    h("div", { class: "grid stats" },
      stat(clients.length, "Clients", "#/clients"), stat(d.screens, "Screens"), stat(d.online, "Online now"), stat(d.offline.length, "Offline")),
    h("div", { class: "grid two", style: "margin-top:1rem" },
      h("div", { class: "card" }, h("h2", {}, "Clients"),
        clients.length ? h("table", {}, h("tbody", {}, clients.map(c => h("tr", { class: "click", onclick: () => (location.hash = "#/c/" + c.id) },
          h("td", {}, h("strong", {}, c.name), " ", c.active ? null : h("span", { class: "pill warn" }, "Paused")),
          h("td", { class: "small muted", style: "text-align:right" }, c.screens ? `${c.online} of ${c.screens} screens online` : "No screens yet")))))
          : h("p", { class: "muted" }, "No clients yet. Add the businesses you put screens in.")),
      h("div", { class: "card" }, h("h2", {}, "Offline screens"),
        d.offline.length ? h("table", {}, h("tbody", {}, d.offline.map(s => h("tr", { class: "click", onclick: () => (location.hash = `#/c/${s.customerId}/screens/${s.id}`) },
          h("td", {}, h("strong", {}, s.name), h("div", { class: "small muted" }, [s.customerName, s.location].filter(Boolean).join(" · "))),
          h("td", { class: "small muted", style: "text-align:right" }, "Last seen " + ago(s.lastSeen))))))
          : h("p", { class: "muted" }, d.screens ? "All screens are online. 👍" : "No screens yet. Open a client to add one."))));
  poll(() => renderOverview(main).catch(() => {}), 60000);
}

// ---------- your team: clients ----------
/** Suggestions under an input: fetch(q) -> [{label, ...}], pick(item). Keyboard and tap friendly. */
function suggestList(input, fetchItems, pick, { minLen = 4, delay = 300 } = {}) {
  const list = h("div", { class: "addrlist", role: "listbox", hidden: true });
  let timer = 0, seq = 0;
  const close = () => { list.hidden = true; list.replaceChildren(); };
  const show = items => {
    if (!items.length) return close();
    list.replaceChildren(...items.map(it => h("button", { type: "button", class: "addropt", onmousedown: e => e.preventDefault(),
      onclick: () => { pick(it); close(); } }, it.label)));
    list.hidden = false;
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < minLen) return close();
    const my = ++seq;
    timer = setTimeout(async () => { try { const items = await fetchItems(q); if (my === seq) show(items); } catch (_) { close(); } }, delay);
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
  input.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  return { list, show, close };
}

async function clientDialog(c) {
  const v = (k, d = "") => c && c[k] !== undefined && c[k] !== null ? c[k] : d;
  const inp = {
    name: h("input", { name: "name", required: true, maxlength: 120, value: v("name"), placeholder: "e.g. Rosa's Taqueria Lowell" }),
    type: h("select", { name: "type" }, [["restaurant", "Restaurant"], ["grocery", "Grocery store"], ["office", "Office"]]
      .map(([k, l]) => h("option", { value: k, selected: v("type", "restaurant") === k }, l))),
    lang: h("select", { name: "lang" }, [["en", "English"], ["es", "Español"], ["pt", "Português (Brasil)"]]
      .map(([k, l]) => h("option", { value: k, selected: v("lang", "en") === k }, l))),
    contactName: h("input", { name: "contactName", maxlength: 120, value: v("contactName") }),
    cell: h("input", { name: "cell", type: "tel", maxlength: 40, value: v("cell"), placeholder: "(555) 123-4567" }),
    phone: h("input", { name: "phone", type: "tel", maxlength: 40, value: v("phone") }),
    email: h("input", { name: "email", type: "email", maxlength: 200, value: v("email") }),
    address: h("input", { name: "address", maxlength: 300, autocomplete: "off", value: v("address"), placeholder: "Start typing, then pick from the list" }),
    screenLimit: h("input", { name: "screenLimit", type: "number", min: 0, max: 10000, value: c && c.screenLimit !== null ? c.screenLimit : "" }),
    smsOk: h("input", { type: "checkbox", name: "smsOk", checked: !!v("smsOk", false) })
  };
  // Address suggestions while typing (free map search).
  const addr = suggestList(inp.address, async q => (await api("GET", "/lookup/address?q=" + encodeURIComponent(q), undefined, { "X-Customer-Id": "" })).items,
    it => { inp.address.value = it.label; });
  // "Find online": business name, address and phone from Google (only when tapped).
  const findList = h("div", { class: "addrlist", hidden: true });
  const findMsg = h("div", { class: "small muted", hidden: true });
  const findBtn = h("button", { type: "button", hidden: true, onclick: async () => {
    const q = inp.name.value.trim();
    findMsg.hidden = true; findList.hidden = true;
    if (q.length < 3) { findMsg.textContent = "Type the business name first (add the town for better matches)."; findMsg.hidden = false; return; }
    findBtn.disabled = true; findBtn.textContent = "Searching…";
    try {
      const { items } = await api("GET", "/lookup/business?q=" + encodeURIComponent(q), undefined, { "X-Customer-Id": "" });
      if (!items.length) { findMsg.textContent = "No match found. Fill it in by hand."; findMsg.hidden = false; return; }
      findList.replaceChildren(...items.map(it => h("button", { type: "button", class: "addropt", onclick: () => {
        inp.name.value = it.name; if (it.address) inp.address.value = it.address; if (it.phone) inp.phone.value = it.phone;
        findList.hidden = true; toast("Filled in from Google. Check it before saving.");
      } }, h("b", {}, it.name + (it.closed ? " (closed)" : "")), h("div", { class: "small muted" }, [it.address, it.phone].filter(Boolean).join(" · ")))));
      findList.hidden = false;
    } catch (e) { findMsg.textContent = e.message; findMsg.hidden = false; }
    finally { findBtn.disabled = false; findBtn.textContent = "Find online"; }
  } }, "Find online");
  const findHint = h("div", { class: "small muted", hidden: true }, "Type the name (add the town for better matches), then tap Find online to fill in the correct name, address and phone.");
  if (isAdmin()) api("GET", "/lookup/config", undefined, { "X-Customer-Id": "" }).then(x => { if (x && x.places) { findBtn.hidden = false; findHint.hidden = false; } }).catch(() => {});

  const r = await dialog(c ? "Edit " + c.name : "New client", h("div", {},
    h("div", { class: "field" }, h("label", {}, "Business name"), h("div", { class: "findrow" }, inp.name, findBtn), findHint, findMsg, findList),
    h("div", { class: "row" }, field("Business type", inp.type), field("Language", inp.lang)),
    h("h3", { class: "form-sub" }, "Contact"),
    h("div", { class: "row" }, field("Contact person", inp.contactName), field("Cell phone for texts", inp.cell)),
    h("div", { class: "row" }, field("Store phone", inp.phone), field("Email", inp.email)),
    h("div", { class: "field addrfield" }, h("label", {}, "Address"), inp.address, addr.list),
    h("label", { class: "check-row" }, inp.smsOk, "Agreed to receive texts at this cell number (setup links, billing reminders)"),
    h("h3", { class: "form-sub" }, "Screens"),
    field("Number of screens (how many TVs they can connect; empty = no limit)", inp.screenLimit),
    c ? h("label", { class: "check-row" },
      h("input", { type: "checkbox", name: "active", checked: c.active }), "Active (unticked = paused: their logins stop working, TVs keep playing)") : null,
    field("Notes", h("textarea", { name: "notes", rows: 2, maxlength: 2000 }, v("notes"))),
    c ? null : h("label", { class: "check-row" }, h("input", { type: "checkbox", name: "billing", checked: true }), "Also add them to billing (awaiting setup), when the billing app is connected")),
  { submit: c ? "Save" : "Add client", onSubmit: f => {
    const b = Object.fromEntries(f);
    b.smsOk = f.get("smsOk") === "on";
    if (c) b.active = f.get("active") === "on";
    else b.billing = f.get("billing") === "on";
    return c ? api("PATCH", "/customers/" + c.id, b, { "X-Customer-Id": "" }) : api("POST", "/customers", b, { "X-Customer-Id": "" });
  } });
  if (!r) return;
  await loadCustomers();
  if (c) { toast("Saved."); route(); }
  else { toast(r.billingNote || "Client added. Now add their screens, media and designs.", !!r.billingNote); location.hash = "#/c/" + r.id; }
}

async function deleteClient(c) {
  if (c.screens) return fail(new Error(`Remove ${c.name}'s ${c.screens} screen(s) first (open the client, then Screens).`));
  if (!await confirmDlg("Delete " + c.name + "?", "This permanently deletes their screens' designs, media and logins.")) return;
  try {
    await api("DELETE", "/customers/" + c.id, undefined, { "X-Customer-Id": "" });
    await loadCustomers(); toast("Client deleted."); location.hash = "#/clients"; route();
  } catch (e) { fail(e); }
}

async function renderClients(main) {
  await loadCustomers();
  const list = state.customers;
  main.replaceChildren(
    pageHead("White Label & Clients", "Your branding, and the businesses you put screens in.",
      isAdmin() && list.some(c => c.billing) ? h("button", { onclick: openBilling }, "Open billing ↗") : null,
      isAdmin() ? h("button", { class: "primary", onclick: () => clientDialog() }, "+ New client") : null),
    isAdmin() ? whiteLabelCard() : null,
    h("h2", { style: "margin:1.25rem 0 .75rem" }, "Clients"),
    list.length ? h("div", { class: "card table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Client"), list.some(c => c.billing) ? h("th", {}, "Billing") : null, h("th", {}, "Screens"), h("th", {}, "Logins"), h("th", {}, "Storage"), h("th", {}))),
      h("tbody", {}, list.map(c => h("tr", { class: "click", onclick: e => { if (!e.target.closest("button")) location.hash = "#/c/" + c.id; } },
        h("td", {}, h("strong", {}, c.name), " ", c.active ? null : h("span", { class: "pill warn" }, "Paused"),
          c.trial === "on" ? h("span", { class: "pill", title: "Free trial until " + new Date(c.trialEnds).toLocaleDateString() }, "Free trial") : c.trial === "over" ? h("span", { class: "pill warn" }, "Trial ended") : null,
          h("div", { class: "small muted" }, [c.contactName, c.phone, c.email].filter(Boolean).join(" · "))),
        c.billing ? h("td", { class: "small" }, c.billing.linked
          ? [(([cls, l]) => h("span", { class: "pill " + cls }, l))(BILLING_STATUS[c.billing.status] || ["", c.billing.status ? c.billing.status : "Linked"]),
            c.billing.payMethod ? h("div", { class: "muted" }, payText(c.billing)) : null]
          : isAdmin() ? h("button", { class: "small", onclick: async () => {
              try { await api("POST", "/customers/" + c.id + "/billing-create", {}, { "X-Customer-Id": "" }); toast("Added to billing (awaiting setup)."); route(); } catch (e) { fail(e); }
            } }, "+ Add to billing") : h("span", { class: "muted" }, "Not linked")) : list.some(x => x.billing) ? h("td", {}) : null,
        h("td", { class: "small" }, c.screens + (c.screenLimit !== null ? " of " + c.screenLimit : ""),
          c.screens ? h("div", { class: "muted" }, c.online + " online") : null),
        h("td", { class: "small" }, c.users),
        h("td", { class: "small" }, bytes(c.mediaBytes)),
        h("td", { style: "text-align:right;white-space:nowrap" },
          h("button", { class: "small primary", onclick: () => (location.hash = "#/c/" + c.id) }, "Open"), " ",
          isAdmin() ? h("button", { class: "small", onclick: () => clientDialog(c) }, "Edit") : null, " ",
          isAdmin() ? h("button", { class: "small danger", onclick: () => deleteClient(c) }, "Delete") : null))))))
      : h("div", { class: "card empty" }, h("p", {}, "No clients yet. Add the businesses you put screens in."),
        isAdmin() ? h("button", { class: "primary", onclick: () => clientDialog() }, "+ New client") : null));
}

function whiteLabelCard() {
  const b = Object.assign({}, state.brand);
  const nameIn = h("input", { value: b.name, maxlength: 40, oninput: e => { b.name = e.target.value; preview(); } });
  const wordIn = h("input", { value: b.iconWord == null ? "SIGNAGE" : b.iconWord, maxlength: 14, placeholder: "SIGNAGE", oninput: e => { b.iconWord = e.target.value; preview(); } });
  const iconPv = h("img", { class: "icon-preview", alt: "Home-screen icon" });
  const colorIn2 = h("input", { type: "color", value: b.color, oninput: e => { b.color = e.target.value; preview(); } });
  const pv = h("div", { class: "brand-preview" });
  let iconTimer;
  const preview = () => {
    clearTimeout(iconTimer);
    iconTimer = setTimeout(() => makeIcons(b).then(x => { iconPv.src = x[512]; }).catch(() => {}), 250);
    pv.style.setProperty("--accent", b.color);
    pv.replaceChildren(h("div", { class: "bp-nav" }, b.logo ? h("img", { src: b.logo, alt: "", class: "brand-logo" }) : h("span", { class: "brand-icon", html: LOGO }), h("strong", {}, b.name || "…")),
      h("div", { class: "bp-body" }, h("span", { class: "btn primary small", style: `background:${b.color};border-color:${b.color}` }, "Button"), h("span", { class: "pill", style: `color:${b.color}` }, "Link color")));
  };
  preview();
  const file = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp", class: "hidden", onchange: async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const res = await fetch("/api/branding/logo", { method: "POST", headers: { "Content-Type": f.type }, body: f });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Upload failed.");
      state.brand = d; b.logo = d.logo; preview(); await refreshIcons(); toast("Logo uploaded."); route();
    } catch (ex) { fail(ex); }
  } });
  return h("div", { class: "card" },
    h("div", { class: "layer-head" }, h("div", {}, h("h2", { style: "margin:0" }, "White label"),
      h("div", { class: "small muted" }, "Your name, logo and color on the login page, the menu and the browser tab, for your team and your clients."))),
    h("div", { class: "grid two" },
      h("div", {},
        h("div", { class: "row" }, field("Portal name", nameIn), h("div", { class: "field", style: "flex:0 0 auto" }, h("label", {}, "Main color"), colorIn2)),
        h("div", { class: "field" }, h("label", {}, "Logo (PNG, JPG or WebP, up to 2 MB; square works best)"),
          h("div", { class: "cmds" }, h("button", { type: "button", class: "small", onclick: () => file.click() }, b.logo ? "Replace logo" : "Upload logo"),
            b.logo ? h("button", { type: "button", class: "small danger", onclick: async () => { try { state.brand = await api("DELETE", "/branding/logo"); applyBrand(); await refreshIcons(); toast("Logo removed."); route(); } catch (e) { fail(e); } } }, "Remove logo") : null), file),
        h("button", { class: "primary", onclick: async () => {
          try { state.brand = await api("PUT", "/branding", { name: nameIn.value, color: colorIn2.value, iconWord: wordIn.value }); applyBrand(); await refreshIcons(); toast("Branding saved."); route(); } catch (e) { fail(e); }
        } }, "Save branding")),
      h("div", {}, pv,
        h("div", { class: "icon-row" }, iconPv,
          h("div", {}, field("Word on the home-screen icon", wordIn),
            h("p", { class: "small muted", style: "margin:0" }, "When someone saves the portal to their phone's home screen or as a desktop shortcut, this icon shows: your logo with this word under it. Leave it empty for just the logo."))))));
}

// ---------- inside a client: overview ----------
async function renderDashboard(main) {
  const d = await api("GET", "/dashboard");
  const c = isStaff() ? currentClient() : null;
  const list = (title, items, empty, extra) => h("div", { class: "card" }, h("h2", {}, title),
    items.length ? h("table", {}, h("tbody", {}, items.map(s => h("tr", { class: "click", onclick: () => go("/screens/" + s.id) },
      h("td", {}, h("strong", {}, s.name), h("div", { class: "small muted" }, s.location || "")), h("td", { class: "small muted" }, extra(s))))))
      : h("p", { class: "muted" }, empty));
  main.replaceChildren(
    pageHead(clientName(), c ? [c.contactName, c.phone, c.email].filter(Boolean).join(" · ") || "Overview" : "Overview",
      c && isAdmin() ? h("button", { onclick: () => clientDialog(c) }, "Edit details") : null,
      h("button", { class: "primary", onclick: () => pairDialog() }, "+ Add screen")),
    h("div", { class: "grid stats" },
      stat(d.screens + (c && c.screenLimit !== null ? " / " + c.screenLimit : ""), "Screens", base() + "/screens"),
      stat(d.online, "Online now"), stat(d.offline.length, "Offline"),
      d.planned.length ? stat(d.planned.length, "Waiting for a TV", base() + "/screens") : null,
      stat(d.media, "Media files · " + bytes(d.mediaBytes), base() + "/media")),
    h("div", { class: "grid two", style: "margin-top:1rem" },
      list("Offline screens", d.offline, d.screens ? "All screens are online. 👍" : "No screens yet. Click “Add screen” to pair a TV.", s => "Last seen " + ago(s.lastSeen)),
      list("Screens with nothing designed yet", d.noContent, "Every screen has a design. 👍", () => "No design yet"),
      d.planned.length ? list("Set up, waiting for a TV", d.planned, "", () => "No TV yet") : null),
    c && isAdmin() ? h("div", { style: "margin-top:2rem;text-align:right" },
      h("button", { class: "small danger", onclick: () => deleteClient(c) }, "Delete this client")) : null);
  poll(() => renderDashboard(main).catch(() => {}), 60000);
}

// ---------- inside a client: screens ----------
function playlistOptions(playlists, selected, emptyLabel) {
  return [h("option", { value: "" }, emptyLabel), playlists.map(p => h("option", { value: p.id, selected: p.id === selected }, p.name))];
}

const codeInput = () => h("input", { name: "code", required: true, maxlength: 7, autocomplete: "off", style: "text-transform:uppercase;letter-spacing:.2em;font-size:1.3rem", placeholder: "ABC123" });

/** Add a screen: pair a TV now, or set the screen up now and connect its TV later. */
async function pairDialog(prefill) {
  const screens = await api("GET", "/screens");
  const planned = screens.filter(s => s.planned);
  let mode = "now";
  const code = codeInput();
  if (prefill) code.value = prefill;
  const into = h("select", { name: "screenId" }, h("option", { value: "" }, "A new screen"),
    planned.map(s => h("option", { value: s.id }, s.name + " (set up, waiting for its TV)")));
  const name = h("input", { name: "name", placeholder: "e.g. Lobby TV", maxlength: 100 });
  const details = h("div", {}, field("Screen name", name),
    field("Location", h("input", { name: "location", placeholder: "e.g. Main St store", maxlength: 200 })));
  const codeBox = h("div", {}, h("p", { class: "muted small" }, "Install the Premier Signage app on the TV and open it. It shows a 6-character code. Type it here."),
    field("Pairing code", code), planned.length ? field("Connect it to", into) : null);
  const later = h("p", { class: "muted small hidden" }, "The screen is created now without a TV, so you can design what it shows ahead of time. When the TV is installed, open the screen and click Connect TV, then type the code the TV shows.");
  const sync = () => {
    codeBox.classList.toggle("hidden", mode !== "now"); later.classList.toggle("hidden", mode === "now");
    code.required = mode === "now"; name.required = mode !== "now";
    details.classList.toggle("hidden", mode === "now" && !!into.value);
    const btn = details.closest("form") && details.closest("form").querySelector("button[type=submit]");
    if (btn) btn.textContent = mode === "now" ? "Pair screen" : "Create screen";
  };
  into.addEventListener("change", sync);
  const modeBtns = h("div", { class: "seg" }, [["now", "Connect a TV now"], ["later", "Set up now, connect the TV later"]].map(([v, l]) =>
    h("button", { type: "button", class: v === mode ? "on" : "", onclick: e => {
      mode = v; modeBtns.querySelectorAll("button").forEach(b => b.classList.toggle("on", b === e.target)); sync();
    } }, l)));
  const r = await dialog("Add a screen for " + clientName(), h("div", {}, modeBtns, codeBox, later, details),
    { submit: "Pair screen", onSubmit: f => {
      const b = Object.fromEntries(f);
      if (mode === "later") return api("POST", "/screens/plan", { name: b.name, location: b.location });
      return api("POST", "/screens/pair", b.screenId ? { code: b.code, screenId: b.screenId } : b);
    } });
  if (!r) return;
  loadCustomers().catch(() => {});
  toast(r.planned ? "Screen created. Design it now, and connect the TV when it's installed." : "Screen paired. It will start playing within a few seconds.");
  go("/screens/" + r.id);
}

/** Staff scanned a TV's QR code: pick which client the TV is for, then Add screen opens with the code. */
async function renderPairPick(main, code) {
  if (!state.customers.length) await loadCustomers().catch(() => {});
  const active = state.customers.filter(c => c.active);
  main.replaceChildren(pageHead("Connect a TV", "Code " + code),
    h("div", { class: "card" },
      h("p", {}, "Which client is this TV for?"),
      active.length ? h("div", { class: "pair-pick" }, active.map(c =>
        h("button", { type: "button", onclick: () => { location.hash = "#/c/" + c.id + "/pair/" + code; } }, c.name)))
        : h("p", { class: "muted" }, "No clients yet. Add the client under White Label & Clients first, then scan the TV's code again."),
      h("p", { class: "small muted" }, h("a", { href: "#/clients", onclick: () => { state.pendingPair = null; } }, "Cancel"))));
}

/** Connect the TV showing a code to this screen (the first TV for a planned screen, or a replacement TV). */
async function connectTvDialog(s) {
  const r = await dialog(s.planned ? "Connect the TV for " + s.name : "Replace the TV for " + s.name, h("div", {},
    h("p", { class: "muted small" }, s.planned
      ? "Open the Premier Signage app on the TV. It shows a 6-character code. Type it here. The TV starts showing this screen's design right away."
      : "Open the Premier Signage app on the new TV and type the code it shows. It takes over this screen's design. The old TV goes back to showing a pairing code."),
    field("Pairing code", codeInput())),
  { submit: "Connect TV", onSubmit: f => api("POST", "/screens/pair", { code: f.get("code"), screenId: s.id }) });
  if (r) { loadCustomers().catch(() => {}); toast("TV connected. It will start playing within a few seconds."); route(); }
}

async function renderScreens(main) {
  const screens = await api("GET", "/screens");
  const selected = new Set();
  const designHref = s => base() + (s.channelId ? "/channels/" + s.channelId + "/layers" : "/screens/" + s.id + "/layers");
  main.replaceChildren(
    pageHead("Screens", clientName(), h("button", { class: "primary", onclick: () => pairDialog() }, "+ Add screen")),
    screens.length ? h("div", { class: "card" }, h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Screen"), h("th", {}, "Status"), h("th", {}, "Design"), h("th", {}, ""))),
      h("tbody", {}, screens.map(s => h("tr", { class: "click", onclick: e => { if (!e.target.closest("a")) go("/screens/" + s.id); } },
        h("td", {}, h("strong", {}, s.name), h("div", { class: "small muted" }, s.location)),
        h("td", {}, statusPill(s), h("div", { class: "small muted" }, s.online || s.planned ? "" : ago(s.lastSeen))),
        h("td", { class: "small" }, s.wallId && !s.wallOwn ? h("span", { class: "muted" }, "Video wall “" + s.wallName + "”") : s.channelId ? h("span", {}, "Channel “" + s.channelName + "”") : layerChips(s.layersOn || [])),
        h("td", { style: "text-align:right" }, s.wallId && !s.wallOwn ? null : h("a", { class: "btn small", href: designHref(s) }, "🎨 Design"))))))))
      : h("div", { class: "card empty" }, h("p", {}, "No screens yet."), h("p", { class: "small" }, "Install the player app on a TV, open it, and pair it with the code it shows."),
        h("button", { class: "primary", onclick: () => pairDialog() }, "+ Add screen")));
  poll(async () => {
    try { const fresh = await api("GET", "/screens"); if (JSON.stringify(fresh.map(s => [s.online, s.status.playing])) !== JSON.stringify(screens.map(s => [s.online, s.status.playing]))) route(); } catch (_) {}
  }, 15000);
}

function ownerCell(s) {
  const st = s.status || {};
  if (!st.deviceOwner) return "—";
  if (st.deviceOwner !== "no") return st.deviceOwner.replace(/^yes/, "Yes");
  if (/^amazon/i.test(s.model || "")) return "No (Amazon Fire TV doesn't allow it)";
  return h("span", {}, "No · ",
    h("a", { href: "/download/make-device-owner.cmd" + (st.lanIp ? "?ip=" + encodeURIComponent(st.lanIp) : ""), download: "" }, "Set it up (Windows tool)"),
    h("div", { class: "small muted" }, "Lets you restart the TV from here and keeps it locked to the sign. Run the tool on a computer on the same Wi-Fi as the TV. Steps: Help → Device owner."));
}

// ---------- the TV's time zone (set from here on device-owner TVs) ----------
const TZ_COMMON = [["America/New_York", "Eastern (New York, Miami)"], ["America/Chicago", "Central (Chicago, Dallas)"], ["America/Denver", "Mountain (Denver)"],
  ["America/Phoenix", "Arizona (no daylight saving)"], ["America/Los_Angeles", "Pacific (Los Angeles)"], ["America/Anchorage", "Alaska"], ["Pacific/Honolulu", "Hawaii"],
  ["America/Puerto_Rico", "Puerto Rico"], ["America/Mexico_City", "Mexico City"], ["America/Sao_Paulo", "Brasília (São Paulo)"], ["America/Bogota", "Bogotá"], ["Europe/Madrid", "Madrid"]];
function tzCell(s) {
  const st = s.status || {};
  const now = st.timeZone ? st.timeZone + (st.deviceTime ? " · it was " + st.deviceTime + " on the TV at its last check-in" : "") : "—";
  const owner = /^yes/.test(st.deviceOwner || "");
  let note = null;
  if (s.timeZone) {
    const r = st.timeZoneSet;
    note = r === "ok" ? "Set from here: " + s.timeZone + " ✓"
      : r === "needs device owner" ? "Chosen here: " + s.timeZone + ". This TV can only change its clock when it's a device owner (see Device owner). Until then, change it on the TV: Settings → System → Date & time."
      : r ? "Chosen here: " + s.timeZone + ". The TV couldn't change it: " + r + "."
      : "Chosen here: " + s.timeZone + ". The TV changes it after it gets the newest app.";
  }
  return h("span", {}, now, " ", s.planned ? null : h("button", { type: "button", class: "small", onclick: () => tzDialog(s) }, "Change"),
    note ? h("div", { class: "small muted" }, note) : !owner && st.deviceOwner ? h("div", { class: "small muted" }, "Changing it from here needs device owner.") : null);
}
async function tzDialog(s) {
  const cur = s.timeZone || "";
  let all = []; try { all = Intl.supportedValuesOf("timeZone"); } catch (_) {}
  const common = new Set(TZ_COMMON.map(x => x[0]));
  const opt = (v, label) => h("option", { value: v, selected: v === cur }, label);
  const sel = h("select", { name: "tz" },
    opt("", "Use the TV's own setting"),
    h("optgroup", { label: "Common" }, TZ_COMMON.map(([v, l]) => opt(v, l + " · " + v))),
    all.length ? h("optgroup", { label: "All time zones" }, all.filter(z => !common.has(z)).map(z => opt(z, z.replace(/_/g, " ")))) : null);
  const r = await dialog("Time zone for " + s.name, h("div", {},
    h("p", { class: "small muted" }, "The TV sets its clock to this time zone (for the clock on the design, schedules and holiday pictures). It works on TVs that are a device owner; it takes effect within a minute."),
    field("Time zone", sel)),
  { submit: "Save", onSubmit: f => api("PATCH", "/screens/" + s.id, { timeZone: f.get("tz") }) });
  if (r) { toast("Saved. The TV changes its clock within a minute."); route(); }
}

/** Staff admins: give this screen (and its TV) to another client. */
async function moveScreenDialog(s) {
  const others = (state.customers || []).filter(c => c.id !== s.customerId);
  if (!others.length) return toast("There's no other client to move it to.");
  const sel = h("select", { name: "to", required: true }, h("option", { value: "" }, "— Choose a client —"),
    others.map(c => h("option", { value: c.id }, c.name)));
  const r = await dialog("Move “" + s.name + "” to another client", h("div", {},
    field("Move to", sel),
    h("p", { class: "small muted" }, "The TV stays connected and keeps its name. Its design, playlist, schedule, channel and video wall place are cleared, because they belong to the current client. The new client designs what it shows.")),
    { submit: "Move screen", onSubmit: async fd => {
      if (!fd.get("to")) throw new Error("Choose a client.");
      return api("POST", "/screens/" + s.id + "/move", { customerId: Number(fd.get("to")) }, { "X-Customer-Id": "" });
    } });
  if (!r) return;
  toast("Moved to " + ((others.find(c => c.id === r.customerId) || {}).name || "the other client") + ".");
  location.hash = "#/c/" + r.customerId + "/screens/" + s.id;
}

function deviceRows(s) {
  const st = s.status || {};
  return [
    ["Status", statusPill(s)], ["Last seen", ago(s.lastSeen)], 
    ["Device", s.model || "—"], ["Android", st.androidVersion || "—"], ["App version", s.appVersion || "—"], ["Picture quality", st.quality || "—"], ["Device owner", ownerCell(s)], ...(st.comeBack ? [["Back to the sign after another app opens", st.comeBack === "off" ? h("span", {}, "No: Android doesn't allow it yet", h("div", { class: "small muted" }, "Turn on the remote lock: on the TV hold Back for 3 seconds → Block the remote's app buttons.")) : "Yes (" + (st.comeBack === "remote lock" ? "remote lock" : "auto-start") + ")"]] : []), ...(st.remoteLock ? [["Remote lock", st.remoteLock === "on" ? "On: the remote's app buttons (Netflix, Home…) are blocked" : h("span", {}, "Off", h("div", { class: "small muted" }, "To block the remote's app buttons (Netflix, Home…): on the TV hold Back for 3 seconds → Block the remote's app buttons."))]] : []), ...(st.wallSync ? [["Video wall sync", st.wallSync]] : []), ["Time zone (clock)", tzCell(s)], ["Resolution", st.resolution || "—"],
    ["Address on its network", st.lanIp || "—"], ["Internet address", s.ip || "—"], ["Offline cache", st.cacheBytes ? bytes(st.cacheBytes) : "—"], ["Free storage", st.freeBytes ? bytes(st.freeBytes) : "—"],
    ["Uptime", st.uptimeSec ? dur(Math.round(st.uptimeSec)) : "—"], ["App updates", st.update || "—"], ["Last error", st.error || "—"]
  ].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]);
}

async function renderScreen(main, id) {
  const [s, channels] = await Promise.all([api("GET", "/screens/" + id), api("GET", "/channels")]);

  // settings
  const f = {
    name: h("input", { value: s.name, maxlength: 100 }),
    location: h("input", { value: s.location, maxlength: 200 }),
    channelId: h("select", {}, h("option", { value: "" }, "— none (this screen's own design) —"),
      channels.map(c => h("option", { value: c.id, selected: c.id === s.channelId }, c.name))),
    orientation: h("select", {}, [[0, "Landscape"], [90, "Portrait (rotated right)"], [180, "Landscape, upside down"], [270, "Portrait (rotated left)"]]
      .map(([v, l]) => h("option", { value: v, selected: v === s.orientation }, l))),
    volume: h("input", { type: "range", min: 0, max: 100, value: s.volume }),
    notes: h("textarea", { rows: 2, maxlength: 2000 }, s.notes)
  };

  const volLbl = h("span", { class: "muted" }, s.volume + "%");
  f.volume.addEventListener("input", () => (volLbl.textContent = f.volume.value + "%"));
  const saveBtn = h("button", { class: "primary", onclick: async () => {
    saveBtn.disabled = true;
    try {
      await api("PATCH", "/screens/" + id, { name: f.name.value, location: f.location.value, channelId: f.channelId.value || null,
        orientation: Number(f.orientation.value), volume: Number(f.volume.value), notes: f.notes.value });
      toast("Saved. The screen updates within 30 seconds.");
    } catch (e) { fail(e); } finally { saveBtn.disabled = false; }
  } }, "Save settings");


  // live view & commands
  const dl = h("dl", { class: "kv" }, deviceRows(s));
  const shotBox = h("div", {});
  const drawShot = x => shotBox.replaceChildren(x.screenshot
    ? h("div", {}, h("img", { class: "screenshot", src: x.screenshot, alt: "Screenshot of the screen" }), h("div", { class: "small muted", style: "margin-top:.35rem" }, "Taken " + ago(x.screenshotAt)))
    : h("p", { class: "muted small" }, "No screenshot yet."));
  drawShot(s);
  let lastShot = s.screenshotAt;
  const cmd = (type, label, msg) => h("button", { onclick: async () => {
    try {
      const r = await api("POST", "/screens/" + id + "/commands", { type });
      toast(r.online ? msg : "Queued. The screen is offline, so it will run when it reconnects.");
    } catch (e) { fail(e); }
  } }, label);

  const deviceCards = s.planned ? [
    h("div", { class: "card" }, h("h2", {}, "TV"),
      h("p", { class: "muted small" }, "No TV is connected yet. Design what it shows now. When the TV is installed, open the Premier Signage app on it and type the code it shows."),
      h("button", { class: "primary", onclick: () => connectTvDialog(s) }, "Connect TV"))
  ] : [
    h("div", { class: "card" }, h("h2", {}, "Live view"), shotBox,
      h("div", { class: "cmds", style: "margin-top:.75rem" }, cmd("screenshot", "📷 Take screenshot", "Screenshot requested. It appears here within about 30 seconds."))),
    h("div", { class: "card" }, h("h2", {}, "Remote control"),
      h("div", { class: "cmds" },
        cmd("identify", "Show name on TV", "The screen name will flash on the TV."),
        cmd("reload", "Reload content", "The screen will reload its content."),
        cmd("clear_cache", "Clear cache & re-download", "The screen will clear its cache and download everything again."),
        cmd("restart_app", "Restart app", "The player app will restart."),
        /^yes/.test((s.status || {}).deviceOwner || "") ? cmd("reboot", "Restart TV", "The TV will restart. It's back in about a minute.") : null,
        /^yes/.test((s.status || {}).deviceOwner || "") ? h("button", { class: "danger", onclick: async () => {
          if (!confirm("Remove device owner from this TV? It stays paired and keeps playing, but it will no longer be locked to the player or update silently. Do this before uninstalling the app or giving the TV away.")) return;
          try { await api("POST", "/screens/" + id + "/commands", { type: "release_owner" }); toast("Device owner will be removed at the TV's next check-in."); } catch (e) { fail(e); }
        } }, "Remove device owner") : null),
      h("p", { class: "muted small", style: "margin-top:.75rem" }, "Commands reach the screen at its next check-in (within 30 seconds).")),
    h("div", { class: "card" }, h("div", { class: "layer-head" }, h("h2", { style: "margin:0" }, "Device"),
      h("button", { class: "small", onclick: () => connectTvDialog(s) }, "Replace TV")), dl)
  ];
  main.replaceChildren(
    h("a", { href: base() + "/screens", class: "back" }, "← All screens"),
    pageHead(s.name, [clientName(), s.location].filter(Boolean).join(" · "),
      s.wallId && !s.wallOwn ? null : h("a", { class: "btn primary", href: base() + (s.channelId ? "/channels/" + s.channelId + "/layers" : "/screens/" + id + "/layers") }, s.channelId ? "🎨 Design (channel)" : "🎨 Design this screen"),
      s.planned ? h("button", { class: "primary", onclick: () => connectTvDialog(s) }, "Connect TV") : null,
      isStaff() && isAdmin() ? h("button", { onclick: () => moveScreenDialog(s) }, "↔ Move to another client") : null,
      h("button", { class: "danger", onclick: async () => {
        if (!await confirmDlg("Remove this screen?", s.planned ? "Its design will be deleted." : "The TV will go back to showing a pairing code. You can pair it again later.", "Remove")) return;
        try { await api("DELETE", "/screens/" + id); toast("Screen removed."); go("/screens"); } catch (e) { fail(e); }
      } }, "Remove screen")),
    h("div", { class: "grid two" },
      h("div", { class: "stack" },
        h("div", { class: "card" }, h("h2", {}, "Settings"),
          field("Name", f.name), field("Location", f.location), field("Channel", f.channelId),
          h("div", { class: "row" }, field("Orientation", f.orientation), h("div", { class: "field" }, h("label", {}, "Volume ", volLbl), f.volume)),
          field("Notes", f.notes), saveBtn)),
      h("div", { class: "stack" },
        s.wallId ? h("div", { class: "card" }, h("div", { class: "layer-head" }, h("h2", { style: "margin:0" }, "Video wall"),
            h("a", { class: "btn small", href: base() + "/walls/" + s.wallId }, "Open wall")),
          h("p", { class: "small muted", style: "margin:0" }, "This screen is part of the video wall “" + s.wallName + "” (column " + (s.wallCol + 1) + ", row " + (s.wallRow + 1) + ")." + (s.wallOwn ? " It keeps showing its own design; the wall's effects move across all the wall's TVs on top." : " It shows the wall's pictures and videos, so its own design and channel are not used while it's in the wall."))) : null,
        ...deviceCards)));

  poll(async () => {
    try {
      const x = await api("GET", "/screens/" + id);
      if (x.planned !== s.planned) return route();
      dl.replaceChildren(...deviceRows(x));
      if (x.screenshotAt !== lastShot) { lastShot = x.screenshotAt; drawShot(x); }
    } catch (_) {}
  }, 5000);
}

// ---------- inside a client: screen layers ----------
const REGION_LABELS = [["full", "Full screen"], ["left70", "Left 70% (room on the right)"], ["right70", "Right 70% (room on the left)"],
  ["top85", "Top 85% (room for a ticker)"], ["left70top85", "Left 70% + top 85%"]];
const POSITION_LABELS = [["top-left", "Top left"], ["top", "Top"], ["top-right", "Top right"], ["left", "Left"], ["center", "Center"],
  ["right", "Right"], ["bottom-left", "Bottom left"], ["bottom", "Bottom"], ["bottom-right", "Bottom right"]];
const SPECIAL_POSITIONS = [["right", "Right panel"], ["left", "Left panel"], ["bottom-right", "Card, bottom right"], ["bottom-left", "Card, bottom left"],
  ["top-right", "Card, top right"], ["center", "Big card, center"]];
const SIZE_LABELS = [["s", "Small"], ["m", "Medium"], ["l", "Large"], ["xl", "Extra large"]];
const SCENE_LABELS = [["santa", "🎅 Santa & reindeer"], ["fireworks", "🎆 Fireworks"], ["shooting", "🌠 Shooting stars"], ["balloons", "🎈 Balloons"], ["plane", "✈ Plane & banner"], ["lights", "🎄 Christmas lights"], ["rain", "💧 Rain on the window"], ["wiper", "🚗 Rain & wiper"]];
/** An effect's name, e.g. "❄ Snow". */
const effectName = type => (EFFECT_LABELS.concat(SCENE_LABELS).find(x => x[0] === type) || ["", type || "Effect"])[1];
const ENTER_LABELS = [["none", "None (just appears)"], ["fade", "Fade in"], ["small", "Small → big (zoom in)"], ["big", "Big → small (zoom down)"],
  ["left", "Slide in from the left"], ["right", "Slide in from the right"], ["top", "Drop down from the top"], ["bottom", "Rise up from the bottom"], ["spin", "Spin in"], ["pop", "Pop in (bounce)"], ["flip", "Flip in"]];
const EXIT_LABELS = [["none", "None (just disappears)"], ["fade", "Fade out"], ["small", "Big → small (shrink away)"], ["big", "Small → big (grow away)"],
  ["left", "Slide out to the left"], ["right", "Slide out to the right"], ["top", "Fly up and out"], ["bottom", "Drop down and out"], ["spin", "Spin out"], ["pop", "Pop out"], ["flip", "Flip out"]];
const TEXT_FX_LABELS = [["none", "None"], ["glow", "✨ Glow"], ["neon", "💡 Neon glow"], ["shadow", "🌑 Shadow"], ["shine", "🌟 Shine"], ["grow", "🔎 Grow (pulse)"], ["spin", "🌀 Spin (keeps turning)"]];
// A good starting color for each look.
const TEXT_FX_COLORS = { glow: "#facc15", neon: "#ec4899", shadow: "#000000", shine: "#fde047", grow: "#facc15" };
const TD_OPTIONS = [[0.3, "0.3 s (fast)"], [0.5, "0.5 s"], [0.8, "0.8 s"], [1, "1 s"], [1.5, "1.5 s"], [2, "2 s"], [3, "3 s (slow)"]];
const FIREWORK_SHAPES = [["mixed", "Random mix"], ["peony", "Classic round"], ["chrysanthemum", "Sparkling trails"], ["willow", "Golden willow"], ["palm", "Palm tree"], ["ring", "Ring"], ["heart", "Heart"], ["star", "Star"]];
const LIGHT_PATTERNS = [["twinkle", "Twinkle"], ["steady", "Always on"], ["chase", "Chase"], ["flash", "Flash (every other bulb)"]];
const RAIN_LEVELS = [[1, "Drizzle"], [2, "Light"], [3, "Medium"], [4, "Heavy"], [5, "Downpour"]];
const WIPE_OPTIONS = [[5, "Every 5 seconds"], [8, "Every 8 seconds"], [10, "Every 10 seconds"], [15, "Every 15 seconds"], [20, "Every 20 seconds"], [30, "Every 30 seconds"]];
const EVERY_OPTIONS = [[15, "Every 15 seconds"], [20, "Every 20 seconds"], [30, "Every 30 seconds"], [45, "Every 45 seconds"], [60, "Every minute"], [120, "Every 2 minutes"], [300, "Every 5 minutes"]];
const EFFECT_LABELS = [["snow", "❄ Snow"], ["confetti", "🎉 Confetti"], ["sparkles", "✨ Sparkles"], ["bubbles", "○ Bubbles"], ["hearts", "♥ Hearts"],
  ["leaves", "🍂 Falling leaves"], ["stars", "★ Twinkling stars"]];

const opts = (list, val) => list.map(([v, l]) => h("option", { value: v, selected: v === val }, l));
// Options for the plane's banner: words, a small logo picture, colors, how often it flies by.
function planeFields(ef, images, onchange) {
  return h("div", { class: "sub-item" },
    h("strong", { class: "small" }, "✈ Banner"),
    field("Banner text", h("input", { value: ef.banner || "", maxlength: 60, placeholder: "e.g. Grand opening Saturday!", oninput: e => { ef.banner = e.target.value; onchange(); } })),
    field("Logo or small picture (optional)", h("select", { onchange: e => {
      const m = images.find(x => x.id === Number(e.target.value));
      ef.mediaId = m ? m.id : null; ef.image = m ? { src: m.src, name: m.name } : null; onchange();
    } }, h("option", { value: "" }, images.length ? "— no picture —" : "— upload a picture in Media first —"),
      images.map(m => h("option", { value: m.id, selected: m.id === ef.mediaId }, m.name)))),
    field("Plane flies by", h("select", { onchange: e => { ef.every = Number(e.target.value); onchange(); } }, opts(EVERY_OPTIONS, ef.every))),
    h("div", { class: "colors" },
      colorIn(ef.bannerBg || "#ffffff", v => { ef.bannerBg = v; onchange(); }, "Banner"),
      colorIn(ef.bannerColor || "#b91c1c", v => { ef.bannerColor = v; onchange(); }, "Text")),
    h("p", { class: "small muted", style: "margin:.25rem 0 0" }, "Tip: a logo with a see-through (PNG) background looks best. Keep the text short so it's easy to read as it flies by."));
}
const colorIn = (val, onchange, label) => h("label", { class: "color-in" }, h("input", { type: "color", value: val, oninput: e => onchange(e.target.value) }), label);

// ---------- colour mixes (gradients) ----------
// g = { type: "linear" | "radial", angle: degrees (0 = up, 90 = to the right), stops: [[colour, 0..100 %], …] }
const PALETTE = ["#ffffff", "#d1d5db", "#6b7280", "#111827", "#000000", "#7f1d1d", "#dc2626", "#f43f5e", "#ec4899", "#d946ef", "#a855f7", "#7c3aed",
  "#4f46e5", "#2563eb", "#0ea5e9", "#06b6d4", "#14b8a6", "#16a34a", "#84cc16", "#facc15", "#f59e0b", "#f97316", "#78350f", "#fde68a"];
const SOLID_BGS = ["#000000", "#ffffff", "#111827", "#374151", "#1e3a8a", "#2563eb", "#0f766e", "#14532d", "#16a34a", "#7f1d1d", "#dc2626", "#f97316", "#f59e0b", "#facc15", "#7c3aed", "#ec4899"];
const lin = (angle, stops) => ({ type: "linear", angle, stops });
const GRADIENTS = [
  ["Sunset", lin(135, [["#f97316", 0], ["#ec4899", 55], ["#7c3aed", 100]])],
  ["Ocean", lin(180, [["#0ea5e9", 0], ["#1e3a8a", 100]])],
  ["Forest", lin(160, [["#84cc16", 0], ["#065f46", 100]])],
  ["Fire", lin(0, [["#7f1d1d", 0], ["#dc2626", 45], ["#facc15", 100]])],
  ["Night sky", lin(180, [["#111827", 0], ["#312e81", 60], ["#4c1d95", 100]])],
  ["Gold", lin(135, [["#78350f", 0], ["#f59e0b", 50], ["#fde68a", 100]])],
  ["Candy", lin(90, [["#f472b6", 0], ["#a78bfa", 50], ["#60a5fa", 100]])],
  ["Mint", lin(135, [["#ccfbf1", 0], ["#14b8a6", 100]])],
  ["Rainbow", lin(90, [["#ef4444", 0], ["#f59e0b", 20], ["#facc15", 38], ["#22c55e", 56], ["#3b82f6", 76], ["#8b5cf6", 100]])],
  ["Silver", lin(180, [["#f3f4f6", 0], ["#9ca3af", 100]])],
  ["Spotlight", { type: "radial", angle: 0, stops: [["#fef3c7", 0], ["#b45309", 60], ["#1c1917", 100]] }],
  ["Blue glow", { type: "radial", angle: 0, stops: [["#22d3ee", 0], ["#1e3a8a", 70], ["#020617", 100]] }]];
const cloneG = g => JSON.parse(JSON.stringify(g));
/** A first colour mix from one colour: that colour into a second one. */
const startGrad = c => lin(90, [[/^#[0-9a-f]{6}$/i.test(c || "") ? c : "#2563eb", 0], [String(c).toLowerCase() === "#ffffff" ? "#facc15" : "#ffffff", 100]]);
/** Ready-made mixes as small swatches; pick(g) gets a copy. */
const gradSwatches = (pick, cur) => h("div", { class: "ge-presets" }, GRADIENTS.map(([name, g]) =>
  h("button", { type: "button", class: "ge-preset" + (cur && JSON.stringify(cur.stops) === JSON.stringify(g.stops) && cur.type === g.type ? " on" : ""),
    title: name, "aria-label": name, style: "background-image:" + SignageOverlay.gradCss(g), onclick: () => pick(cloneG(g)) })));
/**
 * The colour-mix editor: a bar with a dot for each colour (drag to move, tap the bar to add one), the picked colour
 * (any colour, or one from the palette), straight or round, and the direction. Changes g in place, then calls onchange.
 */
function gradEditor(g, onchange) {
  const box = h("div", { class: "ge" });
  let cur = g.stops[0];
  const sorted = () => g.stops.slice().sort((a, b) => a[1] - b[1]);
  const barBg = () => "linear-gradient(90deg, " + sorted().map(x => x[0] + " " + x[1] + "%").join(", ") + ")";
  const changed = () => { onchange(); };
  function draw() {
    const bar = h("div", { class: "ge-bar", title: "Tap the bar to add a colour there" });
    bar.style.backgroundImage = barBg();
    const dots = g.stops.map(st => {
      const d = h("button", { type: "button", class: "ge-dot" + (st === cur ? " on" : ""), title: "Drag to move this colour. Tap to change it.", "aria-label": "Colour at " + Math.round(st[1]) + "%" });
      d.style.left = st[1] + "%"; d.style.background = st[0];
      d.addEventListener("pointerdown", e => {
        e.preventDefault(); e.stopPropagation();
        cur = st; box.querySelectorAll(".ge-dot").forEach(x => x.classList.toggle("on", x === d));
        const r = bar.getBoundingClientRect();
        d.setPointerCapture(e.pointerId);
        const mv = ev => { st[1] = Math.round(clampN((ev.clientX - r.left) / r.width * 100, 0, 100)); d.style.left = st[1] + "%"; bar.style.backgroundImage = barBg(); changed(); };
        const up = () => { d.removeEventListener("pointermove", mv); d.removeEventListener("pointerup", up); d.removeEventListener("pointercancel", up); draw(); };
        d.addEventListener("pointermove", mv); d.addEventListener("pointerup", up); d.addEventListener("pointercancel", up);
      });
      return d;
    });
    bar.addEventListener("pointerdown", e => {
      if (e.target !== bar) return;
      if (g.stops.length >= 8) { toast("Up to 8 colours in one mix."); return; }
      const r = bar.getBoundingClientRect(), p = Math.round(clampN((e.clientX - r.left) / r.width * 100, 0, 100));
      cur = [cur ? cur[0] : "#ffffff", p]; g.stops.push(cur); changed(); draw();
    });
    const setColor = c => { cur[0] = c; changed(); draw(); };
    const lin = g.type !== "radial";
    const dirs = [["↑", 0], ["↗", 45], ["→", 90], ["↘", 135], ["↓", 180], ["↙", 225], ["←", 270], ["↖", 315]];
    const angOut = h("span", { class: "sp-val" }, Math.round(g.angle || 0) + "°");
    box.replaceChildren(
      h("div", { class: "ge-track" }, bar, ...dots),
      h("p", { class: "small muted", style: "margin:0" }, "Tap the bar to add a colour. Drag the dots to move them. Up to 8 colours."),
      h("div", { class: "ge-row" },
        h("label", { class: "color-in" }, h("input", { type: "color", value: cur[0], oninput: e => { cur[0] = e.target.value; box.querySelector(".ge-dot.on").style.background = cur[0]; bar.style.backgroundImage = barBg(); changed(); }, onchange: () => draw() }), "This colour"),
        h("button", { type: "button", class: "small", disabled: g.stops.length <= 2, onclick: () => { g.stops.splice(g.stops.indexOf(cur), 1); cur = g.stops[0]; changed(); draw(); } }, "🗑 Remove this colour")),
      h("div", { class: "ge-palette" }, PALETTE.map(c => h("button", { type: "button", class: "ge-sw" + (c === cur[0] ? " on" : ""), title: c, "aria-label": c, style: "background:" + c, onclick: () => setColor(c) }))),
      h("div", { class: "ge-row" },
        h("button", { type: "button", class: "small" + (lin ? " on" : ""), onclick: () => { g.type = "linear"; changed(); draw(); } }, "▬ Straight"),
        h("button", { type: "button", class: "small" + (lin ? "" : " on"), onclick: () => { g.type = "radial"; changed(); draw(); } }, "◉ Round"),
        h("button", { type: "button", class: "small", title: "Swap the colours end to end", onclick: () => { g.stops.forEach(x => { x[1] = 100 - x[1]; }); changed(); draw(); } }, "⇄ Reverse")),
      lin ? h("div", { class: "ge-row" },
        ...dirs.map(([l, a]) => h("button", { type: "button", class: "small ge-dir" + ((g.angle || 0) === a ? " on" : ""), title: "Direction " + a + "°", onclick: () => { g.angle = a; changed(); draw(); } }, l))) : null,
      lin ? h("label", { class: "sp-row" }, h("span", {}, "Direction"),
        h("input", { type: "range", min: 0, max: 359, step: 1, value: g.angle || 0, oninput: e => { g.angle = Number(e.target.value); angOut.textContent = g.angle + "°"; changed(); } }), angOut) : null);
  }
  draw();
  return box;
}

// ---------- cropping a picture ----------
/** Pick the part of a picture to keep. crop = [left, top, right, bottom] cut off (fractions). Resolves { crop, nw, nh } or null. */
function cropDialog(src, start) {
  let c = (start || [0, 0, 0, 0]).slice(), lock = 0, nw = 0, nh = 0;
  const img = h("img", { src, alt: "", draggable: "false", class: "cr-img" });
  const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
  const box = h("div", { class: "cr-box" }, h("i", { class: "cr-grid" }), ...HANDLES.map(k => h("span", { class: "cr-h cr-" + k, "data-k": k })));
  const stage = h("div", { class: "cr-stage" }, img, box);
  const info = h("p", { class: "small muted", style: "margin:.4rem 0 0" });
  const MIN = 0.05;
  const place = () => {
    box.style.left = c[0] * 100 + "%"; box.style.top = c[1] * 100 + "%"; box.style.right = c[2] * 100 + "%"; box.style.bottom = c[3] * 100 + "%";
    if (nw) info.textContent = "Keeping " + Math.round(nw * (1 - c[0] - c[2])) + " × " + Math.round(nh * (1 - c[1] - c[3])) + " of " + nw + " × " + nh + " pixels.";
  };
  /** Biggest box of this shape (width ÷ height, in pixels) that fits, centred where the box is now. */
  const fit = rt => {
    lock = rt;
    if (!rt || !nw) { draw(); return; }
    const pr = nw / nh;
    let w = 1, hh = 1;
    if (rt > pr) hh = pr / rt; else w = rt / pr;
    const cx = (c[0] + 1 - c[2]) / 2, cy = (c[1] + 1 - c[3]) / 2;
    const l = clampN(cx - w / 2, 0, 1 - w), t = clampN(cy - hh / 2, 0, 1 - hh);
    c = [l, t, 1 - l - w, 1 - t - hh];
    draw();
  };
  const shapes = [["Free", 0], ["Square", 1], ["16:9 wide", 16 / 9], ["4:3", 4 / 3], ["3:4 tall", 3 / 4], ["9:16 tall", 9 / 16]];
  const btns = h("div", { class: "ge-row", style: "margin-top:.5rem" });
  function draw() {
    place();
    btns.replaceChildren(...shapes.map(([l, rt]) => h("button", { type: "button", class: "small" + (lock === rt ? " on" : ""), onclick: () => fit(rt) }, l)),
      h("button", { type: "button", class: "small", onclick: () => { c = [0, 0, 0, 0]; lock = 0; draw(); } }, "↺ Whole picture"));
  }
  stage.addEventListener("pointerdown", e => {
    if (!nw || !box.contains(e.target)) return;
    e.preventDefault();
    const k = e.target.dataset.k || "move", r = stage.getBoundingClientRect(), c0 = c.slice(), x0 = e.clientX, y0 = e.clientY;
    stage.setPointerCapture(e.pointerId);
    const mv = ev => {
      const dx = (ev.clientX - x0) / r.width, dy = (ev.clientY - y0) / r.height;
      let [l, t, rr, bb] = c0;
      if (k === "move") {
        const ddx = clampN(dx, -l, rr), ddy = clampN(dy, -t, bb);
        l += ddx; rr -= ddx; t += ddy; bb -= ddy;
      } else {
        if (k.includes("w")) l = clampN(c0[0] + dx, 0, 1 - rr - MIN);
        if (k.includes("e")) rr = clampN(c0[2] - dx, 0, 1 - l - MIN);
        if (k.includes("n")) t = clampN(c0[1] + dy, 0, 1 - bb - MIN);
        if (k.includes("s")) bb = clampN(c0[3] - dy, 0, 1 - t - MIN);
        if (lock) {
          // Keep the chosen shape: the side being dragged sets the size, the other side follows.
          const pr = nw / nh;
          if (k === "n" || k === "s") { const w = (1 - t - bb) * lock / pr; const cx = (l + 1 - rr) / 2; l = cx - w / 2; rr = 1 - cx - w / 2; }
          else { const hh = (1 - l - rr) * pr / lock; if (k.includes("n")) t = 1 - bb - hh; else if (k.includes("s") || k === "e" || k === "w") bb = 1 - t - hh; }
          if (l < -1e-6 || rr < -1e-6 || t < -1e-6 || bb < -1e-6) return;
        }
      }
      c = [l, t, rr, bb].map(v => Math.max(0, v));
      place();
    };
    const up = () => { stage.removeEventListener("pointermove", mv); stage.removeEventListener("pointerup", up); stage.removeEventListener("pointercancel", up); };
    stage.addEventListener("pointermove", mv); stage.addEventListener("pointerup", up); stage.addEventListener("pointercancel", up);
  });
  img.addEventListener("load", () => { nw = img.naturalWidth; nh = img.naturalHeight; draw(); });
  draw();
  return dialog("✂ Crop the picture", h("div", { class: "cr-wrap" },
    h("p", { class: "small muted", style: "margin:0 0 .5rem" }, "Drag the white box to pick the part to keep. Drag its dots to make it bigger or smaller."),
    h("div", { class: "cr-outer" }, stage), info, btns), { submit: "Crop", onSubmit: () => {
      if (!nw) throw new Error("The picture hasn't loaded yet. Try again in a moment.");
      return { crop: c.map(v => Math.round(v * 10000) / 10000), nw, nh };
    } });
}

const FONT_LABELS = [["sans", "Sans"], ["serif", "Serif"], ["condensed", "Condensed"], ["mono", "Typewriter"], ["script", "Script"],
  ["anton", "Anton (tall & heavy)"], ["bebas", "Bebas Neue (tall caps)"], ["oswald", "Oswald (bold condensed)"], ["archivo", "Archivo Black (extra heavy)"], ["slab", "Alfa Slab (heavy slab)"], ["abril", "Abril Fatface (bold elegant)"], ["bungee", "Bungee (sign letters)"], ["titan", "Titan One (round & chunky)"], ["luckiest", "Luckiest Guy (fun & bold)"], ["bangers", "Bangers (comic)"], ["righteous", "Righteous (retro)"], ["lobster", "Lobster (bold script)"], ["pacifico", "Pacifico (surf script)"], ["marker", "Permanent Marker (hand drawn)"]];
// ---------- uploaded fonts (designer's Font menu) ----------
// The client's own fonts and global ones. Loaded with the designer; the preview gets them through SignageOverlay.useFonts.
let customFonts = [];
async function loadFonts() {
  customFonts = await api("GET", "/fonts").catch(() => []);
  SignageOverlay.useFonts(customFonts);
  return customFonts;
}
const FONT_MANAGE = "__fonts";
/** Font menu: each name shown in its own font (where the browser allows it), then the uploaded fonts. */
const fontOpts = cur => {
  const own = customFonts.filter(f => !f.global), glob = customFonts.filter(f => f.global);
  const opt = f => h("option", { value: f.value, selected: f.value === cur, "data-noi18n": "", style: "font-family:'SOC " + f.id + "', sans-serif;font-size:1.05em" }, f.name);
  return [
    ...FONT_LABELS.map(([v, l]) => h("option", { value: v, selected: v === cur, style: "font-family:" + (SignageOverlay.FONTS[v] || "inherit").replace(/"/g, "'") + ";font-size:1.05em" }, l)),
    own.length ? h("optgroup", { label: "Your fonts" }, own.map(opt)) : null,
    glob.length ? h("optgroup", { label: "Global fonts" }, glob.map(opt)) : null,
    // A font that was deleted: still shown, so the menu matches the text (the TV uses Sans for it).
    /^c:\d+$/.test(cur || "") && !customFonts.some(f => f.value === cur) ? h("option", { value: cur, selected: true }, "(deleted font: shows as Sans)") : null,
    h("option", { value: FONT_MANAGE }, "⬆ Upload or manage fonts…")
  ].filter(Boolean);
};
function uploadFonts(files, toGlobal) {
  const fd = new FormData();
  files.forEach(f => fd.append("files", f));
  return fetch("/api/fonts" + (toGlobal ? "?global=1" : ""), { method: "POST", headers: scopeHeaders(), body: fd, credentials: "same-origin" })
    .then(async r => { const d = await r.json().catch(() => null); if (r.status !== 201) throw new Error((d && d.error) || "Upload failed."); return d; });
}
/** Upload, rename and delete fonts. onPick(font) puts a font on the selected text. */
function fontsDialog(onPick) {
  return new Promise(resolve => {
    const list = h("div", { class: "font-list" });
    const err = h("div", { class: "form-error" });
    const canGlobal = globalAdmin();
    const toGlobal = h("input", { type: "checkbox" });
    const input = h("input", { type: "file", multiple: true, accept: ".ttf,.otf,.woff,.woff2", class: "hidden", onchange: async e => {
      const files = [...e.target.files]; e.target.value = "";
      if (!files.length) return;
      err.textContent = ""; upBtn.disabled = true; upBtn.textContent = "Uploading…";
      try {
        const d = await uploadFonts(files, canGlobal && toGlobal.checked);
        await loadFonts(); draw();
        toast(d.length === 1 ? (d[0].reused ? "That font was already uploaded." : "Font added: " + d[0].name) : "Added " + d.length + " fonts.");
        if (d.length === 1 && onPick) { onPick(customFonts.find(f => f.id === d[0].id) || d[0]); dlg.close(); }
      } catch (ex) { err.textContent = ex.message; }
      upBtn.disabled = false; upBtn.textContent = "⬆ Upload font files";
    } });
    const upBtn = h("button", { type: "button", class: "primary", onclick: () => input.click() }, "⬆ Upload font files");
    const draw = () => list.replaceChildren(...(customFonts.length ? customFonts.map(f => {
      const mine = !f.global || canGlobal;
      return h("div", { class: "font-row" },
        h("div", { class: "font-sample", style: "font-family:'SOC " + f.id + "', sans-serif", "data-noi18n": "" }, f.name),
        h("span", { class: "small muted" }, f.global ? "🌐 Global" : bytes(f.size)),
        h("div", { class: "font-acts" },
          onPick ? h("button", { type: "button", class: "small primary", onclick: () => { onPick(f); dlg.close(); } }, "Use") : null,
          mine ? h("button", { type: "button", class: "small", onclick: async () => {
            const r = await dialog("Rename font", field("Name", h("input", { name: "name", value: f.name, required: true, maxlength: 80 })),
              { onSubmit: fd => api("PATCH", "/fonts/" + f.id, { name: fd.get("name") }) });
            if (r) { await loadFonts(); draw(); }
          } }, "Rename") : null,
          mine ? h("button", { type: "button", class: "small danger", onclick: async () => {
            if (!await confirmDlg("Delete the font “" + f.name + "”?", "Text that uses it will show in Sans instead." + (f.global ? " It's a global font: every client loses it." : ""))) return;
            try { await api("DELETE", "/fonts/" + f.id); await loadFonts(); draw(); toast("Font deleted."); } catch (ex) { fail(ex); }
          } }, "Delete") : null));
    }) : [h("p", { class: "muted small" }, "No uploaded fonts yet.")]));
    const dlg = h("dialog", { class: "fonts-dlg" }, h("form", { method: "dialog", onsubmit: e => e.preventDefault() },
      h("h2", {}, "Your fonts"),
      h("p", { class: "small muted" }, "Upload your brand's fonts (TTF, OTF, WOFF or WOFF2, up to 15 MB each). You can pick several files at once, for example the regular and bold of a font. They show in the Font menu, in the preview and on your TVs."),
      h("div", { class: "dlg-actions", style: "justify-content:flex-start;flex-wrap:wrap" }, upBtn, input,
        canGlobal ? h("label", { class: "check-inline" }, toGlobal, " Global (every client can use it)") : null),
      h("p", { class: "small muted" }, "Only upload fonts you're allowed to use (check the font's license)."),
      err, list,
      h("div", { class: "dlg-actions" }, h("button", { type: "button", onclick: () => dlg.close() }, "Close"))));
    dlg.addEventListener("close", () => { dlg.remove(); resolve(); });
    document.body.append(dlg);
    draw();
    dlg.showModal();
  });
}

const SIZE_EM = { s: 2, m: 2.8, l: 4.2, xl: 6.2 };
const TEXT_PRESETS = [
  ["Heading", "Your heading", { fs: 6, bold: true, bgOpacity: 0 }],
  ["Subheading", "A short subheading", { fs: 3.6, bold: true, bgOpacity: 0 }],
  ["Body text", "Add a little text", { fs: 2.2, bold: false, bgOpacity: 0 }],
  ["Price list", "Picanha      $11.99\nRib Eye      $10.99\nCostela       $9.99", { fs: 2.4, bold: true, font: "mono", bg: "#ffffff", bgOpacity: 85, color: "#111111" }],
  ["Label", "SALE", { fs: 2.6, bold: true, bg: "#b91c1c", bgOpacity: 100 }],
  ["Neon sign", "OPEN", { fs: 8, bold: true, bgOpacity: 0, color: "#ffffff", fx: "neon", fxColor: "#ec4899" }],
  ["Glowing heading", "Happy Hour", { fs: 6, bold: true, bgOpacity: 0, color: "#fff7ed", fx: "glow", fxColor: "#f59e0b" }]
];
const fmtT = sec => Math.floor(sec / 60) + ":" + String(Math.floor(sec % 60)).padStart(2, "0");
const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
const snapH = v => Math.round(v * 2) / 2;

/**
 * Layers editor for a screen, or for a channel (kind = "channel").
 * Toolbar for the selected item, side panel (media, text, specials, effects, video), live preview you can drag text
 * and pictures on, and a timeline with one track per layer. Text and picture bars can be moved to set when they show.
 */
/** A text stretched wider / narrower keeps its stretch while it's dragged (no other transform when placed by hand). */
/** Texts, pictures, shapes and widgets in one design (all scenes together). Same number as layers.js. */
const MAX_ITEMS = 500;
const tfOf = b => b && b.kind === "text" && b.sx && Math.abs(b.sx - 1) > 0.005 ? "scaleX(" + b.sx + ")" : "none";
async function renderLayers(main, id, kind) {
  const isCh = kind === "channel", isSlide = kind === "slide", isWall = kind === "wall";
  const path = (isCh ? "/channels/" : isSlide ? "/slides/" : isWall ? "/walls/" : "/screens/") + id;
  // Templates: global ones (every client) and this client's own. Admins also get the removed ready-made ones (to bring back).
  let removedTpl = [];
  const loadTemplates = () => api("GET", "/layer-templates?withRemoved=1").then(r => { removedTpl = r.removed || []; return r.templates; });
  let [s, media, templates, aiStatus] = await Promise.all([api("GET", path), api("GET", "/media"),
    loadTemplates().catch(() => []), api("GET", "/ai/status").catch(() => ({ enabled: false })), loadFonts(), loadPriceList(true)]);
  if (!isCh && s.channelId) {
    // This screen's layers come from its channel.
    main.replaceChildren(h("a", { href: base() + "/screens/" + id, class: "back" }, "← " + s.name),
      h("div", { class: "card empty" }, h("p", {}, "“" + s.name + "” uses the channel “" + s.channelName + "”, so its layers are designed there."),
        h("a", { class: "btn primary", href: base() + "/channels/" + s.channelId + "/layers" }, "Design the channel's layers")));
    return;
  }
  const L = JSON.parse(JSON.stringify(s.layers));
  // Several tickers (L.text.tickers) and effects (L.effects.items), each with its time on the timeline. The first of each
  // is also kept the old way (L.text.ticker / L.effects), where older TV apps and other pages look.
  const TICKER_KEYS = ["text", "position", "speed", "size", "color", "bg", "from", "to"];
  const EFFECT_KEYS = ["type", "intensity", "color", "every", "snow", "shape", "pattern", "rain", "wipe", "banner", "mediaId", "image", "bannerBg", "bannerColor", "from", "to"];
  const keep = (o, keys) => Object.fromEntries(keys.filter(k => o && o[k] !== undefined).map(k => [k, o[k]]));
  function lists() {
    const tx = L.text, fx = L.effects;
    if (!Array.isArray(tx.tickers) || !tx.tickers.length) tx.tickers = [keep(tx.ticker, TICKER_KEYS)];
    if (!Array.isArray(fx.items) || !fx.items.length) fx.items = [keep(fx, EFFECT_KEYS)];
    Object.assign(tx.ticker, keep(tx.tickers[0], TICKER_KEYS));
    Object.assign(fx, keep(fx.items[0], EFFECT_KEYS));
  }
  lists();
  /** When a ticker or effect shows: from..until seconds on the timeline (the whole timeline when not set). */
  const spanFields = x => {
    const len = T();
    return h("div", {},
      h("div", { class: "row" },
        field("Show from (s)", h("input", { type: "number", min: 0, max: len, step: 0.5, value: x.from || 0,
          oninput: e => { if (!L.text.cycle) L.text.cycle = len; x.from = clampN(Number(e.target.value) || 0, 0, len); if (x.to && x.to <= x.from) x.to = 0; change(); } })),
        field("Until (s)", h("input", { type: "number", min: 0, max: len, step: 0.5, value: x.to || len,
          oninput: e => { if (!L.text.cycle) L.text.cycle = len; const v = clampN(Number(e.target.value) || len, 0, len); x.to = v >= len ? 0 : v; change(); } }))),
      h("p", { class: "small muted", style: "margin:0 0 .4rem" }, "From 0 until the end = the whole time. You can also drag its bar on the timeline."));
  };
  const images = media.filter(m => m.kind === "image");
  let items = [];
  if (s.playlistId) { try { items = (await api("GET", "/playlists/" + s.playlistId)).items || []; } catch (_) {} }
  const itemLen = it => Math.max(1, Number(it.duration) || 10);
  const loop = items.reduce((a, it) => a + itemLen(it), 0);
  const portrait = !isCh && (s.orientation === 90 || s.orientation === 270);
  const T = () => L.text.cycle || clampN(loop || 30, 10, 600);
  const blank = !L.specials.enabled && !L.text.enabled && !L.effects.enabled;
  let efIdx = 0;
  // Simple mode (beginners): only Templates and Media, easy changes in the toolbar, no timeline or guides.
  const SIMPLE = simpleMode();
  // New layout (both modes): the design fills the page; everyday changes sit in a bar under it, everything else opens in a panel.
  const V2 = edLayoutV2();
  let dirty = false, overlay = null, rt = 0, sel = null, tab = blank || SIMPLE ? "templates" : "text", playhead = 0, playing = false, raf = 0, lastTs = 0, shownItem = null;
  let blockNodes = [];
  const isSel = (type, i) => !!sel && sel.type === type && (i === undefined || sel.i === i);
  // Several texts / pictures selected at once (block objects). Empty unless 2 or more.
  let multi = new Set(), multiMode = false;
  const grpOf = b => b.grp ? L.text.blocks.filter(x => x.grp === b.grp) : [b];
  const isSelB = i => isSel("block", i) || multi.has(L.text.blocks[i]);
  const selectedBlocks = () => multi.size ? L.text.blocks.filter(x => multi.has(x)) : isSel("block") ? [L.text.blocks[sel.i]] : [];
  // Dragging doesn't move the keyboard focus by itself; drop it so Delete works on the selected item.
  const unfocus = () => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); };

  // ---------- preview ----------
  const pvVideo = h("div", { class: "pv-video" });
  const pvOverlay = h("div", { class: "pv-overlay" });
  const preview = h("div", { class: "preview ed-preview" + (portrait ? " portrait" : "") }, h("div", { class: "pv-bg" }), pvVideo, pvOverlay);
  // Video wall: the preview has the wall's shape, with lines where the TVs meet (and their frames, if a gap is set).
  if (isWall) {
    const g = (s.bezel || 0) / 100, Wt = s.cols + (s.cols - 1) * g, Ht = s.rows * 9 / 16 + (s.rows - 1) * g;
    preview.style.paddingTop = (Ht / Wt * 100) + "%";
    const seams = h("div", { class: "wall-seams" });
    for (let c = 1; c < s.cols; c++) seams.append(h("div", { class: "wall-seam v", style: "left:" + ((c + (c - 1) * g) / Wt * 100) + "%;width:" + (g / Wt * 100) + "%" }));
    for (let r = 1; r < s.rows; r++) seams.append(h("div", { class: "wall-seam h", style: "top:" + ((r * 9 / 16 + (r - 1) * g) / Ht * 100) + "%;height:" + (g / Ht * 100) + "%" }));
    preview.append(seams);
  }
  // A design slide has no video: its background colour fills the screen.
  let slideBg = isSlide ? s.bg || "#0f172a" : null;
  // Holiday being previewed (Scheduled Backgrounds tab): its picture / colour shows instead of the design's own background.
  // When a holiday is on today, the editor opens showing it, exactly as the screens play it (pvAuto: follows
  // whichever holiday is on as the dates are edited). "Show my normal background" switches back for editing.
  const holToday = () => Holidays.today(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const holNow = () => (isSlide ? null : Holidays.active(L.holidays || [], holToday()));
  let pvHoliday = holNow(), pvAuto = true;
  const shortDay = d => new Date(d + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const holBar = h("div", { class: "hol-bar small", hidden: true });
  const showHoliday = (x, auto) => { pvHoliday = x; pvAuto = !!auto; paintBg(); renderOverlay(); drawSide(); };
  function drawHolBar() {
    if (pvAuto) pvHoliday = holNow();
    const now = holNow(), hp = pvHoliday, t = holToday();
    const btn = (label, fn) => h("button", { type: "button", class: "small", onclick: fn }, label);
    let kids = null;
    if (hp && hp === now) {
      const n = Holidays.next(hp, t);
      kids = [h("span", {}, "▶ Playing now on your screens:"), h("strong", {}, hp.name), n ? h("span", {}, "until " + shortDay(n.end)) : null,
        btn("Show my normal background", () => showHoliday(null))];
    } else if (hp) {
      const n = Holidays.next(hp, t);
      kids = [h("span", {}, "👁 Preview, not playing yet:"), h("strong", {}, hp.name), n ? h("span", {}, shortDay(n.start) + " – " + shortDay(n.end)) : null,
        btn(now ? "▶ Show what's playing" : "Stop preview", () => showHoliday(now, true))];
    } else if (now) {
      kids = [h("span", {}, "Showing your normal background. Your screens are playing:"), h("strong", {}, now.name),
        btn("▶ Show what's playing", () => showHoliday(now, true))];
    }
    holBar.hidden = !kids;
    holBar.replaceChildren(...(kids || []).filter(Boolean));
  }
  const paintBg = () => {
    drawHolBar();
    const hp = pvHoliday;
    preview.querySelector(".pv-bg").style.background = isSlide ? slideBg : (hp && hp.color) || L.background || "#000";
    preview.classList.toggle("hol-preview", !!hp);
  };
  /** Previewing a holiday: its colour and picture on the design layer itself (under the texts and pictures). */
  const paintHoliday = () => {
    const hp = pvHoliday, m = hp && hp.mediaId ? images.find(p => p.id === hp.mediaId) : null;
    if (!hp) return;
    if (hp.color) pvOverlay.style.backgroundColor = hp.color;
    if (m) Object.assign(pvOverlay.style, { backgroundImage: "url(\"" + String(m.src).replace(/"/g, "%22") + "\")", backgroundSize: "100% auto", backgroundRepeat: "no-repeat", backgroundPosition: "left top" });
  };
  paintBg();
  // (the resize frame is added to the preview below, once it exists)
  /** Selecting changes the toolbar above the design; scroll so the design stays still under the pointer. */
  function keepStill() {
    const y0 = preview.getBoundingClientRect().top;
    queueMicrotask(() => { const d = preview.getBoundingClientRect().top - y0; if (Math.abs(d) > 1) { steadyAt = Date.now(); window.scrollBy(0, d); } });
  }
  // (keepStill in the same listener: its check runs right after the selection changed)
  preview.addEventListener("pointerdown", e => { if (!e.target.closest(".so-text") && !e.target.closest(".ed-frame")) keepStill(), select(e.target.closest(".pv-video") ? { type: "video" } : null); });

  function itemAt(t) {
    if (!items.length) return -1;
    let x = t % loop;
    for (let i = 0; i < items.length; i++) { if (x < itemLen(items[i])) return i; x -= itemLen(items[i]); }
    return 0;
  }
  function drawVideo(force) {
    const r = SignageOverlay.REGIONS[L.video.region] || SignageOverlay.REGIONS.full;
    Object.assign(pvVideo.style, { left: r[0] + "%", top: r[1] + "%", width: r[2] + "%", height: r[3] + "%", display: "none" }); // no video layer (screens show only their design)
    pvVideo.classList.toggle("ed-selected", isSel("video"));
    const i = itemAt(playhead);
    if (i === shownItem && !force) return;
    shownItem = i;
    const it = items[i];
    pvVideo.replaceChildren(it && it.kind === "image" ? h("img", { src: it.src, alt: "" })
      : it && it.kind === "video" ? h("video", { src: it.src, muted: true, autoplay: true, loop: true, playsInline: true })
      : h("div", { class: "pv-placeholder" }, it ? it.name : "Video layer",
        h("small", {}, it ? (it.kind === "widget" ? "Widget" : "Web page") : s.playlistName ? "Playlist: " + s.playlistName : "No playlist yet")));
  }

  function hookBlock(node, b, i) {
    // A design with prices is drawn from a copy with the prices filled in (withPrices): work on the real item,
    // or moving / resizing it would change the copy and it would jump back.
    if (L.text.blocks[i]) b = L.text.blocks[i];
    blockNodes[i] = node;
    // Turned: its flat box outline would show beside the turned picture (the frame turns with it instead).
    node.classList.toggle("ed-turned", !!(b && b.rot && (b.kind === "shape" || b.kind === "image" || b.kind === "text")));
    // Locked at the bottom (backgrounds): not clickable on the screen; pick it from its timeline bar to unlock it.
    // Previewing a holiday with a picture: the design's own background is hidden, as on the TV. (A class, not
    // style.visibility: the timeline's playback sets that on every timed item and would show it again.)
    node.classList.toggle("ed-hol-hidden", !!(pvHoliday && pvHoliday.mediaId && Holidays.isBackground(b)));
    // In a locked (finished) scene: shown, but not clickable.
    if (sceneLockedB(b)) { node.style.pointerEvents = "none"; node.classList.remove("ed-selected"); return; }
    if (b.locked || b.bgl) {
      node.style.pointerEvents = "none"; node.classList.toggle("ed-selected", isSelB(i));
      return;
    }
    node.style.pointerEvents = "auto";
    node.style.cursor = b.pin ? "pointer" : "move";
    node.classList.toggle("ed-selected", isSelB(i));
    node.classList.toggle("ed-pinned", !!b.pin);
    { const one = selectedBlocks().length === 1 ? selectedBlocks()[0] : null; node.classList.toggle("ed-linked", !!one && one !== b && linkMates(one).includes(b)); }
    node.addEventListener("pointerdown", e => {
      // Typing in it: clicks place the cursor / pick words, nothing moves.
      if (editing && editing.node === node) { e.stopPropagation(); return; }
      e.preventDefault(); e.stopPropagation(); unfocus();
      // Selecting fills the toolbar above the design, which would push the design down under the finger:
      // scroll by the same amount so the design stays still (and a second tap lands on the same text).
      keepStill();
      // A second click / tap on the same text, quickly: type right on the design.
      const now = Date.now(), twice = b.kind === "text" && lastTap && lastTap.b === b && now - lastTap.t < 450 && Math.abs(e.clientX - lastTap.x) + Math.abs(e.clientY - lastTap.y) < 12;
      lastTap = { b, t: now, x: e.clientX, y: e.clientY };
      if (twice && !(e.ctrlKey || e.metaKey || e.shiftKey || multiMode)) { lastTap = null; startTyping(i); return; }
      // Locked in place: tap selects it (to edit its words, colours…), it never moves.
      if (b.pin && !(e.ctrlKey || e.metaKey || e.shiftKey || multiMode)) {
        const wasSel = isSel("block", i) && !multi.size, sx = e.clientX, sy = e.clientY;
        if (!wasSel) { select({ type: "block", i }); return; }
        const under = document.elementsFromPoint(sx, sy).map(el => el.closest && el.closest(".so-text")).filter(Boolean);
        const order = [...new Set(under)].map(n => blockNodes.indexOf(n)).filter(k => k >= 0);
        if (order.length > 1) select({ type: "block", i: order[(order.indexOf(i) + 1) % order.length] });
        return;
      }
      if (e.ctrlKey || e.metaKey || e.shiftKey || multiMode) { select({ type: "block", i }, false, true); return; }
      const wasSel = isSel("block", i) && !multi.size;
      // Part of the current selection (a group or several picked): keep them all selected and move them together.
      // Otherwise select it (a locked group comes along as a whole).
      if (!multi.has(b) && !isSel("block", i)) select({ type: "block", i });
      const box = pvOverlay.getBoundingClientRect();
      const sx = e.clientX, sy = e.clientY;
      const movers = (multi.has(b) ? selectedBlocks() : [b]).filter(x => !x.pin).map(x => {
        const n = blockNodes[L.text.blocks.indexOf(x)], r = n && n.getBoundingClientRect();
        return n && { b: x, n, x0: (r.left - box.left) / box.width * 100, y0: (r.top - box.top) / box.height * 100, w: r.width / box.width * 100, h: r.height / box.height * 100 };
      }).filter(Boolean);
      let moved = false;
      const mv = ev => {
        if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 4) return;
        moved = true;
        // Snap: edges and middles jump onto nearby guides, margins, columns, the screen's middle and other items.
        const [ddx, ddy] = snapMove(movers, (ev.clientX - sx) / box.width * 100, (ev.clientY - sy) / box.height * 100, ev);
        movers.forEach(m => {
          m.b.x = Math.round((m.x0 + ddx) * 100) / 100;
          m.b.y = Math.round((m.y0 + ddy) * 100) / 100;
          m.n.className = m.n.className.replace(/\bso-pos-\S+/, "").trim();
          m.n.classList.add("so-free");
          Object.assign(m.n.style, { left: m.b.x + "%", top: m.b.y + "%", right: "auto", bottom: "auto", transform: tfOf(m.b), transformOrigin: "0 0" });
        });
      };
      const up = () => {
        window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
        showSnaps([], []);
        if (moved) { change(); drawToolbar(); return; }
        // Clicked an item that was already selected: select the next one underneath at that spot (if any).
        if (wasSel) {
          const under = document.elementsFromPoint(sx, sy).map(el => el.closest && el.closest(".so-text")).filter(Boolean);
          const order = [...new Set(under)].map(n => blockNodes.indexOf(n)).filter(k => k >= 0);
          if (order.length > 1) select({ type: "block", i: order[(order.indexOf(i) + 1) % order.length] });
        }
      };
      window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
    });
  }
  // Weather / news for widgets placed on the design (fetched once per widget, then the preview redraws).
  const wData = {}, wAsked = {};
  function widgetDataFor(b) {
    const t = b.widget && b.widget.type;
    if (t !== "weather" && t !== "rss") return null;
    if (!wAsked[b.mediaId]) {
      wAsked[b.mediaId] = true;
      api("GET", "/media/" + b.mediaId + "/widget-data").then(r => { wData[b.mediaId] = r.data; refresh(); }).catch(() => {});
    }
    return wData[b.mediaId] || null;
  }
  function renderOverlay() {
    if (editing) return;
    if (overlay) overlay.destroy();
    lists();
    blockNodes = [];
    overlay = SignageOverlay.render(pvOverlay, withPrices(L), { time: () => playhead, onBlock: hookBlock, widgetData: widgetDataFor });
    paintHoliday();
    placeFrame();
  }
  const refresh = () => { clearTimeout(rt); rt = setTimeout(renderOverlay, 80); };
  // Scenes (see "scenes" below): the list, where each one starts, which one is at a time, and whether an item's is locked.
  const scenes = () => (L.text.scenes = L.text.scenes || []);
  const hasScenes = () => scenes().length > 0;
  const sceneStart = k => scenes().slice(0, k).reduce((a, x) => a + x.len, 0);
  const sceneIdx = t => { const list = scenes(); let a = 0; for (let k = 0; k < list.length; k++) { if (t < a + list[k].len) return k; a += list[k].len; } return list.length - 1; };
  const sceneOf = b => scenes().find(x => x.id === b.sc) || null;
  const sceneLockedB = b => { const x = b && hasScenes() ? sceneOf(b) : null; return !!(x && x.locked); };
  /** Puts new items in the scene being shown, and writes each scene's times and transitions into its items. */
  function fitScenes() {
    const list = scenes();
    if (!list.length) return;
    const cur = list[sceneIdx(playhead)], rr = v => Math.round(v * 10) / 10;
    let added = 0;
    L.text.blocks.forEach(b => {
      if (!b.sc || !list.some(x => x.id === b.sc)) { b.sc = cur.id; added++; if (!b.from && !b.to) { b.sIn = true; b.sOut = true; } }
    });
    // Something new was put on a locked scene: unlock it, so the new item can be changed.
    if (added && cur.locked) { cur.locked = false; setTimeout(() => toast("“" + cur.name + "” was unlocked to add this. Lock it again from the Scenes row when it's finished."), 0); }
    L.text.cycle = Math.min(3600, Math.max(5, list.reduce((a, x) => a + x.len, 0)));
    list.forEach((x, k) => {
      const S = sceneStart(k), E = S + x.len, inn = SCENE_TR[x.tr] || SCENE_TR.fade, next = list[(k + 1) % list.length], out = SCENE_TR[next.tr] || SCENE_TR.fade;
      const tdIn = Math.min(x.td || 1, x.len / 2), tdOut = Math.min(next.td || 1, x.len / 2);
      // Into the first scene again (the loop starting over) there's nothing before it to overlap with.
      const overlap = k > 0 && inn[2] !== "none" ? tdIn : 0;
      L.text.blocks.forEach(b => {
        if (b.sc !== x.id) return;
        if (b.sIn) { b.from = rr(Math.max(0, S - overlap)); b.enter = inn[2]; }
        if (b.sOut) { b.to = rr(E); b.exit = out[1]; }
        if (b.sOut && out[1] !== "none") b.td = rr(tdOut); else if (b.sIn && inn[2] !== "none") b.td = rr(tdIn);
        if (b.to && b.to <= b.from) b.to = rr(Math.min(E, b.from + 0.5));
      });
    });
  }
  const change = () => { syncLinks(); lists(); fitScenes(); dirty = true; saveBtn.textContent = "Save changes"; refresh(); drawTimeline(); recordSoon(); };
  // ---------- undo / redo, copy / paste, copy / paste the style, duplicate ----------
  // History: a snapshot of the design after each change (typing is grouped: one step per pause). Guides aren't in it.
  const HIST_KEYS = ["video", "background", "specials", "text", "effects", "holidays"];
  const snap = () => JSON.stringify(HIST_KEYS.map(k => L[k]));
  let hist = [snap()], hi = 0, histT = 0;
  function recordNow() {
    clearTimeout(histT); histT = 0;
    const s1 = snap();
    if (s1 === hist[hi]) return;
    hist = hist.slice(0, hi + 1); hist.push(s1);
    if (hist.length > 100) hist.shift();
    hi = hist.length - 1;
    drawEditBtns();
  }
  const recordSoon = () => { clearTimeout(histT); histT = setTimeout(recordNow, 400); };
  function goHist(d) {
    if (histT) recordNow();
    const k = hi + d;
    if (k < 0 || k >= hist.length) { toast(d < 0 ? "Nothing to undo." : "Nothing to redo."); return; }
    hi = k;
    const v = JSON.parse(hist[hi]);
    HIST_KEYS.forEach((key, n) => { if (v[n] !== undefined) L[key] = v[n]; });
    multi.clear(); sel = null;
    dirty = true; saveBtn.textContent = "Save changes";
    renderOverlay(); drawTimeline(); drawSide(); select(null); drawEditBtns();
  }
  const undoStep = () => goHist(-1), redoStep = () => goHist(1);

  /** A copy of a block that can go anywhere: placed by hand where it is now, not locked, not grouped with the original. */
  function cloneBlock(b) {
    const c = JSON.parse(JSON.stringify(b));
    // Not placed by hand yet (top, bottom-right…): use where it sits now (its place on the screen, ignoring any
    // entrance animation playing in the preview).
    const n = blockNodes[L.text.blocks.indexOf(b)], par = n && n.offsetParent, box = pvOverlay.getBoundingClientRect();
    if ((c.x === null || c.x === undefined) && par && box.width) {
      const pr = par.getBoundingClientRect();
      c.x = r2((pr.left + n.offsetLeft - box.left) / box.width * 100); c.y = r2((pr.top + n.offsetTop - box.top) / box.height * 100);
    }
    c.locked = false; c.pin = false;
    return c;
  }
  /** Puts copies on the design, over everything: moved a little (or to the spot that was right-clicked). Groups stay groups. */
  function insertCopies(list, at, keepLink) {
    if (!list.length) return;
    if (L.text.blocks.length + list.length > MAX_ITEMS) { toast("A design can have up to " + MAX_ITEMS + " texts, pictures, shapes and widgets."); return; }
    const free = list.filter(c => typeof c.x === "number");
    let dx = 2, dy = 2 * ratio();
    if (at && free.length) { dx = at.x - Math.min(...free.map(c => c.x)); dy = at.y - Math.min(...free.map(c => c.y)); }
    const grpMap = {};
    let nextGrp = L.text.blocks.reduce((m, x) => Math.max(m, x.grp || 0), 0);
    const added = list.map(src => {
      const c = JSON.parse(JSON.stringify(src));
      if (hasScenes() && c.sc !== scenes()[sceneIdx(playhead)].id) { c.sc = 0; c.from = 0; c.to = 0; }
      if (typeof c.x === "number") { c.x = r2(c.x + dx); c.y = r2(c.y + dy); }
      if (c.grp) c.grp = grpMap[c.grp] || (grpMap[c.grp] = ++nextGrp);
      if (!keepLink || !L.text.blocks.some(x => x.link && x.link === c.link)) { delete c.link; delete c.linkOff; }
      c.track = nextTrack();
      L.text.blocks.push(c);
      return c;
    });
    L.text.enabled = true;
    change();
    const last = L.text.blocks.indexOf(added[added.length - 1]);
    select({ type: "block", i: last });
    // Several pasted: they stay selected together, ready to be moved as one.
    if (added.length > 1) { multi = new Set(added); blockNodes.forEach((n, k) => n && n.classList.toggle("ed-selected", isSelB(k))); placeFrame(); drawToolbar(); }
  }
  // The clipboard is kept while you move between screens of the same client (pictures belong to their client).
  const clipFor = () => (edClip && edClip.client === base() ? edClip : null);
  function copySel(silent) {
    const list = selectedBlocks();
    if (!list.length) { toast("Tap a text, picture or shape first."); return false; }
    edClip = { client: base(), from: location.hash.split("?")[0], items: list.map(cloneBlock) };
    if (!silent) toast(list.length > 1 ? "Copied " + list.length + " items." : "Copied.");
    drawEditBtns();
    return true;
  }
  function pasteClip(at) {
    const c = clipFor();
    if (!c) { toast(edClip ? "Copied items can only be pasted in this client's designs." : "Copy something first (Ctrl+C)."); return; }
    insertCopies(c.items, at, c.from === location.hash.split("?")[0]);
  }
  function duplicateSel() {
    const list = selectedBlocks();
    if (!list.length) { toast("Tap a text, picture or shape first."); return; }
    // Texts: the copy keeps the same look as the original (linked) until one of them is unlinked.
    let fresh = false;
    list.forEach(b => { if (b.kind === "text" && !b.link) { b.link = newLinkId(); fresh = true; } });
    insertCopies(list.map(cloneBlock), null, true);
    if (fresh && !edLinkTold) { edLinkTold = true; toast("Copy made. The copies share one style: change the colour or font of one and they all change. To give one its own style, tap 🔗 Linked."); }
  }
  // ---- Linked styles: duplicated texts share their look (font, size, colours, effects), not their words or place ----
  let edLinkTold = false;
  const LINK_KEYS = ["size", "fs", "font", "align", "bold", "italic", "wt", "color", "grad", "bg", "bgOpacity", "ls", "lh", "fx", "fxColor", "ol", "olc"];
  const newLinkId = () => L.text.blocks.reduce((m, x) => Math.max(m, x.link || 0), 0) + 1;
  /** The other texts that share b's style (none if b is unlinked). */
  const linkMates = b => !b || b.kind !== "text" || !b.link || b.linkOff ? [] : L.text.blocks.filter(x => x !== b && x.kind === "text" && x.link === b.link && !x.linkOff);
  /** Texts that were linked with b before it got its own style. */
  const linkOld = b => !b || b.kind !== "text" || !b.link || !b.linkOff ? [] : L.text.blocks.filter(x => x !== b && x.kind === "text" && x.link === b.link && !x.linkOff);
  function copyLook(from, to) {
    LINK_KEYS.forEach(k => { if (from[k] === undefined) delete to[k]; else to[k] = JSON.parse(JSON.stringify(from[k])); });
  }
  /** After a change: the selected text's look goes to every text linked with it. */
  function syncLinks() {
    const done = new Set();
    selectedBlocks().forEach(b => {
      if (done.has(b.link)) return;
      const m = linkMates(b); if (!m.length) return;
      done.add(b.link); m.forEach(x => copyLook(b, x));
    });
  }
  function unlinkStyle(list) {
    list.forEach(b => { if (b.kind === "text" && b.link) b.linkOff = true; });
    change(); drawToolbar(); markLinks();
    toast(list.length > 1 ? "Unlinked. Each one keeps its own style now." : "Unlinked. This text keeps its own style now: the others won't change it.");
  }
  function relinkStyle(b) {
    const m = linkOld(b); delete b.linkOff;
    if (m[0]) copyLook(m[0], b);
    change(); drawToolbar(); markLinks();
    toast("Linked again: it has the same style as the others.");
  }
  /** Several texts selected: give them one shared style (the one tapped last). */
  function linkSelected() {
    const list = selectedBlocks().filter(x => x.kind === "text");
    if (list.length < 2) return;
    const lead = isSel("block") && L.text.blocks[sel.i].kind === "text" ? L.text.blocks[sel.i] : list[0], id = newLinkId();
    list.forEach(x => { x.link = id; delete x.linkOff; if (x !== lead) copyLook(lead, x); });
    change(); drawToolbar(); markLinks();
    toast("Linked: these " + list.length + " texts now share one style.");
  }
  /** The texts linked with the selected one get a dashed outline. */
  function markLinks() {
    const one = selectedBlocks().length === 1 ? selectedBlocks()[0] : null, m = new Set(linkMates(one));
    blockNodes.forEach((n, i) => n && n.classList.toggle("ed-linked", m.has(L.text.blocks[i])));
  }
  /** Several texts selected: link / unlink their styles. */
  function multiLinkBtn() {
    const t = selectedBlocks().filter(x => x.kind === "text");
    if (t.length < 2) return null;
    const all = !!t[0].link && t.every(x => x.link === t[0].link && !x.linkOff);
    return all ? h("button", { type: "button", class: "small on ed-link-btn", title: "They share one style. Tap to let each have its own.", onclick: () => unlinkStyle(t) }, "🔗 Linked")
      : h("button", { type: "button", class: "small ed-link-btn", title: "Give these texts one shared style: change one and they all change", onclick: linkSelected }, "🔗 Link styles");
  }
  /** The 🔗 button in the text's bar. */
  function linkBtn(b) {
    const m = linkMates(b), old = linkOld(b);
    if (m.length) return h("button", { type: "button", class: "small on ed-link-btn", "aria-label": "Linked style", title: "Same style as " + m.length + " other text" + (m.length > 1 ? "s" : "") + ". Changing the colour, font or size changes them all. Tap to give this one its own style.",
      onclick: () => unlinkStyle([b]) }, "🔗 Linked (" + (m.length + 1) + ")");
    if (old.length) return h("button", { type: "button", class: "small ed-link-btn", "aria-label": "Link the style again", title: "This text has its own style. Tap to give it the same style as its copies again.",
      onclick: () => relinkStyle(b) }, "🔗 Link again");
    return null;
  }
  function deleteSel() {
    if (!selectedBlocks().length) return;
    if (selectedBlocks().some(x => x.pin)) { toast("It's locked in place. Tap Unlock position first, or use its Delete button."); return; }
    removeSelected();
  }
  // The style: how it looks (font, size, colours, effects, how it comes in and goes out), not the words, picture or place.
  const STYLE_KEYS = {
    text: ["size", "fs", "font", "align", "bold", "italic", "wt", "color", "grad", "bg", "bgOpacity", "ls", "lh", "ol", "olc"],
    shape: ["fill", "fillOpacity", "stroke", "sw", "grad", "dp", "da", "dc"],
    any: ["fx", "fxColor", "enter", "exit", "td"]
  };
  function copyStyle() {
    const b = selectedBlocks()[0];
    if (!b) { toast("Tap a text, picture or shape first."); return; }
    const st = { kind: b.kind };
    [...(STYLE_KEYS[b.kind] || []), ...STYLE_KEYS.any].forEach(k => { if (b[k] !== undefined) st[k] = JSON.parse(JSON.stringify(b[k])); });
    edStyle = st;
    toast("Style copied. Select other items and use Paste the style (Ctrl+Alt+V).");
    drawEditBtns();
  }
  function pasteStyle() {
    if (!edStyle) { toast("Copy a style first (Ctrl+Alt+C)."); return; }
    const list = selectedBlocks();
    if (!list.length) { toast("Tap a text, picture or shape first."); return; }
    list.forEach(b => {
      const keys = [...(b.kind === edStyle.kind ? STYLE_KEYS[b.kind] || [] : []), ...STYLE_KEYS.any];
      keys.forEach(k => { if (edStyle[k] !== undefined) b[k] = JSON.parse(JSON.stringify(edStyle[k])); });
      // Letter spacing / thickness set on parts of a text follow the new style.
      if (b.kind === "text" && edStyle.kind === "text") { b.runs = []; b.wruns = []; b.cruns = []; b.fruns = []; b.zruns = []; b.yruns = []; }
    });
    change(); drawToolbar(); drawSide();
  }

  // Right-click (or press and hold on a phone) on the design, or the ⋯ button: the edit menu.
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
  const key = s => MAC ? s.replace(/Ctrl\+/g, "⌘").replace(/Alt\+/g, "⌥") : s;
  let ctxMenu = null, steadyAt = 0;
  function closeMenu() { if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; drawTStyle(); } }
  // ---- Full screen: a small style bar right by the selected text (font, size, colour, colour palettes) ----
  const TEXT_SWATCHES = ["#ffffff", "#000000", "#9ca3af", "#ef4444", "#f97316", "#facc15", "#22c55e", "#14b8a6", "#3b82f6", "#6366f1", "#a855f7", "#ec4899"];
  const isFull = () => document.documentElement.classList.contains("ed-full");
  const tStyle = h("div", { class: "ed-tstyle", hidden: true, role: "toolbar", "aria-label": "Text style" });
  let tsFor = null, tsMix = false, tsLast = null, tsDepth = false, tsOl = false;
  /** The colour-mix row starts closed for each new text. */
  const tsTarget = b => { if (b !== tsLast) { tsLast = b; tsMix = false; tsDepth = false; tsOl = false; } };
  /** Font, size, colour swatches, any colour and colour mixes for a text (in the full-screen style bar and the right-click menu). */
  function styleBox(b) {
    tsTarget(b);
    if (b.kind === "shape") return shapeStyleBox(b);
    const fsNow = () => b.fs || SIZE_EM[b.size] || 2.8;
    const again = () => { const n = styleBox(b); el.replaceWith(n); placeTStyle(); };
    const sb = (txt, on, fn, label) => h("button", { type: "button", class: "small" + (on ? " on" : ""), "aria-label": label || txt, title: label || txt, onclick: fn }, txt);
    const sizeIn = h("input", { type: "number", class: "ts-size", min: 1, max: 30, step: 0.2, value: fsNow(), "aria-label": "Text size",
      oninput: e => { const v = Number(e.target.value); if (v > 0) { b.fs = clampN(v, 1, 30); change(); } } });
    const bump = k => { resizeBy(b, k); sizeIn.value = fsNow(); };
    const setColor = c => { b.color = c; delete b.grad; change(); again(); };
    const cur = String(b.color || "#ffffff").toLowerCase();
    const el = h("div", { class: "ts-box" },
      h("div", { class: "ts-row" },
        h("select", { "aria-label": "Font", title: "Font", onchange: e => {
          if (e.target.value === FONT_MANAGE) { e.target.value = b.font || "sans"; fontsDialog(f2 => { b.font = f2.value; change(); again(); }).then(() => again()); return; }
          b.font = e.target.value; change();
        } }, fontOpts(b.font || "sans")),
        sb("A−", false, () => bump(1 / 1.15), "Smaller"), sizeIn, sb("A+", false, () => bump(1.15), "Bigger"),
        sb("B", !!b.bold, () => { b.bold = !b.bold; b.wt = 0; change(); again(); }, "Bold"),
        sb("I", !!b.italic, () => { b.italic = !b.italic; change(); again(); }, "Italic")),
      h("div", { class: "ts-row" },
        ...TEXT_SWATCHES.map(c => h("button", { type: "button", class: "ts-sw" + (!b.grad && cur === c ? " on" : ""), style: "background:" + c, "aria-label": "Colour " + c, title: c, "data-noi18n": "", onclick: () => setColor(c) })),
        h("label", { class: "ts-any", title: "Any colour" }, h("input", { type: "color", value: /^#[0-9a-f]{6}$/i.test(cur) ? cur : "#ffffff", "aria-label": "Any colour",
          oninput: e => { b.color = e.target.value; delete b.grad; change(); }, onchange: () => again() }), "🎨"),
        sb("🌈", tsMix || !!b.grad, () => { tsMix = !tsMix; again(); }, "Colour mix (a gradient)"),
        sb("🖍", tsOl || !!b.ol, () => { tsOl = !tsOl; again(); }, "Contour round the letters")),
      tsMix || b.grad ? h("div", { class: "ts-row ts-mix" },
        sb("■ One colour", !b.grad, () => { if (b.grad) { delete b.grad; change(); again(); } }),
        gradSwatches(g => { b.grad = g; change(); again(); }, b.grad)) : null,
      tsOl || b.ol ? outlinePanel(b, again) : null);
    return el;
  }
  /** The full-screen bar for a shape: size, colour dots, any colour, colour mixes and depth. */
  function shapeStyleBox(b) {
    const lineOnly = !!(SignageOverlay.SHAPES[b.shape] && SignageOverlay.SHAPES[b.shape][4]);
    const again = () => { const n = styleBox(b); el.replaceWith(n); placeTStyle(); };
    const sb = (txt, on, fn, label) => h("button", { type: "button", class: "small" + (on ? " on" : ""), "aria-label": label || txt, title: label || txt, onclick: fn }, txt);
    const cur = String((lineOnly ? b.stroke : b.fill) || "#ffffff").toLowerCase();
    const setColor = c => { if (lineOnly) b.stroke = c; else { b.fill = c; if (!b.fillOpacity) b.fillOpacity = 100; delete b.grad; } change(); again(); };
    const el = h("div", { class: "ts-box" },
      h("div", { class: "ts-row" }, h("strong", { class: "small" }, "◆ " + shapeLabel(b)),
        sb("−", false, () => resizeBy(b, 1 / 1.15), "Smaller"), sb("+", false, () => resizeBy(b, 1.15), "Bigger"),
        sb("🧊 Depth", tsDepth || !!b.dp, () => { tsDepth = !tsDepth; again(); }, "Depth (3D)")),
      h("div", { class: "ts-row" },
        ...TEXT_SWATCHES.map(c => h("button", { type: "button", class: "ts-sw" + (!b.grad && cur === c ? " on" : ""), style: "background:" + c, "aria-label": "Colour " + c, title: c, "data-noi18n": "", onclick: () => setColor(c) })),
        h("label", { class: "ts-any", title: "Any colour" }, h("input", { type: "color", value: /^#[0-9a-f]{6}$/i.test(cur) ? cur : "#ffffff", "aria-label": "Any colour",
          oninput: e => { if (lineOnly) b.stroke = e.target.value; else { b.fill = e.target.value; if (!b.fillOpacity) b.fillOpacity = 100; delete b.grad; } change(); }, onchange: () => again() }), "🎨"),
        lineOnly ? null : sb("🌈", tsMix || !!b.grad, () => { tsMix = !tsMix; again(); }, "Colour mix (a gradient)")),
      !lineOnly && (tsMix || b.grad) ? h("div", { class: "ts-row ts-mix" },
        sb("■ One colour", !b.grad, () => { if (b.grad) { delete b.grad; change(); again(); } }),
        gradSwatches(g => { b.grad = g; if (!b.fillOpacity) b.fillOpacity = 100; change(); again(); }, b.grad)) : null,
      tsDepth || b.dp ? depthPanel(b, again) : null);
    return el;
  }
  function drawTStyle() {
    const one = isFull() && !cropping && !editing && !multi.size && isSel("block") ? L.text.blocks[sel.i] : null;
    tsFor = one && (one.kind === "text" || one.kind === "shape") && !one.locked && !one.bgl ? one : null;
    if (!tsFor || ctxMenu) { tStyle.hidden = true; tStyle.replaceChildren(); return; }
    tStyle.replaceChildren(styleBox(tsFor)); tStyle.hidden = false;
    if (!tStyle.isConnected) document.body.append(tStyle);
    placeTStyle();
  }
  /** Just under the text (above it if there's no room below), kept on the screen. */
  function placeTStyle() {
    if (tStyle.hidden || !tsFor) return;
    const n = blockNodes[L.text.blocks.indexOf(tsFor)]; if (!n) return;
    const r = n.getBoundingClientRect(), w = tStyle.offsetWidth, hh = tStyle.offsetHeight;
    let top = r.bottom + 14;
    if (top + hh > innerHeight - 8) top = Math.max(56, r.top - hh - 44);
    tStyle.style.left = Math.round(clampN(r.left + r.width / 2 - w / 2, 8, Math.max(8, innerWidth - w - 8))) + "px";
    tStyle.style.top = Math.round(Math.min(top, innerHeight - hh - 8)) + "px";
  }
  function editMenu(x, y, at) {
    closeMenu();
    const has = selectedBlocks().length > 0;
    const row = (icon, label, k, fn, on) => h("button", { type: "button", class: "ctx-item", disabled: !on, onclick: () => { closeMenu(); fn(); } },
      h("span", { class: "ctx-ic", "aria-hidden": "true" }, icon), h("span", { class: "ctx-label" }, label), k ? h("kbd", {}, key(k)) : null);
    const one = selectedBlocks().length === 1 && selectedBlocks()[0].kind === "text" ? selectedBlocks()[0] : null;
    const txts = selectedBlocks().filter(x => x.kind === "text");
    const fsOne = isFull() && selectedBlocks().length === 1 && (selectedBlocks()[0].kind === "text" || selectedBlocks()[0].kind === "shape") && !selectedBlocks()[0].locked ? selectedBlocks()[0] : null;
    const tb = selectedBlocks().length === 1 && turnable(selectedBlocks()[0]) && !selectedBlocks()[0].pin ? selectedBlocks()[0] : null;
    ctxMenu = h("div", { class: "ctx-menu", role: "menu" },
      fsOne ? h("div", { class: "ctx-style" }, styleBox(fsOne)) : null,
      fsOne ? h("hr") : null,
      one ? row("✏️", "Edit the text", "Double-click", () => startTyping(L.text.blocks.indexOf(one)), true) : null,
      one ? h("button", { type: "button", class: "ctx-item", onclick: () => textMenu(x, y, one, 0, one.text.length) },
        h("span", { class: "ctx-ic", "aria-hidden": "true" }, "↕"), h("span", { class: "ctx-label" }, "Spacing: lines and letters"), h("kbd", {}, "›")) : null,
      one && linkMates(one).length ? row("🔗", "Give this text its own style", "", () => unlinkStyle([one]), true) : null,
      one && linkOld(one).length ? row("🔗", "Link the style again", "", () => relinkStyle(one), true) : null,
      txts.length >= 2 ? row("🔗", "Link their styles (change one, all change)", "", linkSelected, true) : null,
      txts.length >= 2 && txts.some(x => linkMates(x).length) ? row("🔓", "Unlink their styles", "", () => unlinkStyle(txts), true) : null,
      one || txts.length >= 2 ? h("hr") : null,
      tb ? row("↻", "Turn right 90°", "", () => turnSel(90), true) : null,
      tb ? row("↺", "Turn left 90°", "", () => turnSel(-90), true) : null,
      tb && flippable(tb) ? row("⇋", "Flip sideways", "", () => flipSel("h"), true) : null,
      tb && flippable(tb) ? row("⇅", "Flip upside down", "", () => flipSel("v"), true) : null,
      tb && tb.kind === "image" && !tb.locked ? row("✂", tb.crop ? "Change the crop" : "Crop the picture", "", () => cropPicture(tb), true) : null,
      tb && tb.kind === "image" && !tb.locked ? row("🪄", "Remove the background", "", () => removeBgOnDesign(tb), true) : null,
      tb ? h("hr") : null,
      row("⧉", "Copy", "Ctrl+C", () => copySel(), has),
      row("🖌", "Copy the style", "Ctrl+Alt+C", copyStyle, has),
      row("📋", "Paste", "Ctrl+V", () => pasteClip(at), !!clipFor()),
      row("🎨", "Paste the style", "Ctrl+Alt+V", pasteStyle, has && !!edStyle),
      row("⊕", "Duplicate", "Ctrl+D", duplicateSel, has),
      row("🗑", "Delete", "Delete", deleteSel, has),
      h("hr"),
      row("↶", "Undo", "Ctrl+Z", undoStep, hi > 0 || !!histT),
      row("↷", "Redo", "Ctrl+Y", redoStep, hi < hist.length - 1));
    document.body.append(ctxMenu);
    tStyle.hidden = true;
    const r = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + "px";
    ctxMenu.style.top = Math.max(6, y + r.height > innerHeight - 6 ? y - r.height : y) + "px";
  }
  document.addEventListener("pointerdown", e => { if (ctxMenu && !ctxMenu.contains(e.target)) closeMenu(); }, true);
  // (not when the design itself scrolled a little to stay still under the pointer)
  // (the spacing menu for highlighted words stays: the toolbar above can change size and shift the page while it is open)
  window.addEventListener("scroll", () => { if (ctxMenu && ctxMenu.classList.contains("ctx-text")) return; if (Date.now() - steadyAt > 300) closeMenu(); }, true);
  window.addEventListener("hashchange", closeMenu);
  preview.addEventListener("contextmenu", e => {
    e.preventDefault();
    // Typing on the design with words highlighted: spacing menu for those lines / letters.
    if (editing && editing.node.contains(e.target)) {
      const ts = typedSel();
      if (ts && ts[1] > ts[0]) { textMenu(e.clientX, e.clientY, editing.b, ts[0], ts[1]); return; }
    }
    const node = e.target.closest(".so-text"), i = node ? blockNodes.indexOf(node) : -1;
    if (i >= 0 && !isSelB(i)) select({ type: "block", i });
    const box = pvOverlay.getBoundingClientRect();
    editMenu(e.clientX, e.clientY, i < 0 && box.width ? { x: r2((e.clientX - box.left) / box.width * 100), y: r2((e.clientY - box.top) / box.height * 100) } : null);
  });
  // Undo / Redo / ⋯ (the menu, for phones) above the design.
  const editBtns = h("span", { class: "gb-group gb-edit" });
  const topEdit = h("span", { class: "gb-group ed-top-edit" }), floatEdit = h("span", { class: "ed-float-edit" });
  function drawEditBtns() {
    const b = (txt, label, fn, on) => h("button", { type: "button", class: "small icon-btn", disabled: !on, title: label, "aria-label": label, onclick: fn }, txt);
    const un = () => b("↶", "Undo (" + key("Ctrl+Z") + ")", undoStep, hi > 0 || !!histT), re = () => b("↷", "Redo (" + key("Ctrl+Y") + ")", redoStep, hi < hist.length - 1);
    const menu = () => b("✂", "Edit menu: copy, paste, style, duplicate, delete", e => { const r = e.currentTarget.getBoundingClientRect(); editMenu(r.left, r.bottom + 4); }, true);
    editBtns.replaceChildren(un(), re(), b("⋯", "Edit menu: copy, paste, style, duplicate, delete", e => { const r = e.currentTarget.getBoundingClientRect(); editMenu(r.left, r.bottom + 4); }, true));
    if (V2) { topEdit.replaceChildren(un(), re(), menu()); floatEdit.replaceChildren(un(), re()); }
  }

  // ---------- selection ----------
  // additive: add / remove this item to the multi-selection (a locked group comes along as a whole).
  function select(next, keepTimeline, additive) {
    if (cropping) finishCrop(true);
    if (next && next.type === "block" && sceneLockedB(L.text.blocks[next.i])) { toast("This scene is locked. Tap it on the timeline's Scenes row to unlock it."); return; }
    if (additive && next && next.type === "block") {
      const b = L.text.blocks[next.i], mem = grpOf(b);
      if (!multi.size && isSel("block")) grpOf(L.text.blocks[sel.i]).forEach(x => multi.add(x));
      if (multi.has(b)) {
        mem.forEach(x => multi.delete(x));
        const rest = L.text.blocks.filter(x => multi.has(x));
        next = rest.length ? { type: "block", i: L.text.blocks.indexOf(rest[rest.length - 1]) } : null;
      } else mem.forEach(x => multi.add(x));
    } else multi = new Set(next && next.type === "block" ? grpOf(L.text.blocks[next.i]) : []);
    if (multi.size < 2) multi.clear();
    sel = next;
    // New layout: "More options" belongs to the selected item; on a phone the panel makes way for the item's bar.
    if (V2 && sheet === "more" && !isSel("block")) sheet = null;
    if (V2 && sheet === "tab" && next && narrowScreen()) sheet = null;
    blockNodes.forEach((n, i) => n && n.classList.toggle("ed-selected", isSelB(i)));
    pvVideo.classList.toggle("ed-selected", isSel("video"));
    markLinks();
    if (typeof placeFrame === "function") placeFrame();
    if (sel) {
      const b = sel.type === "block" ? L.text.blocks[sel.i] : null;
      tab = b ? (b.bgl ? "backgrounds" : b.kind === "image" || b.kind === "video" ? "media" : b.kind === "shape" ? "shapes" : b.kind === "widget" ? "widgets" : "text") : sel.type === "ticker" ? "text" : sel.type;
    }
    drawToolbar(); drawSide();
    if (!keepTimeline) drawTimeline();
  }
  // Timeline rows: a new text or picture gets a row of its own (drag it onto another row to share it).
  const nextTrack = () => L.text.blocks.reduce((m, b) => Math.max(m, (b.track || 0) + 1), 0);
  const shapeLabel = b => ((SignageOverlay.SHAPES[b.shape] || [])[0]) || "Shape";
  const widgetLabel = b => b.widgetName || widgetName(b.widget && b.widget.type) || "Widget";
  /** The client's widgets that can go on a design (not design slides). */
  const designWidgets = () => media.filter(m => m.kind === "widget" && m.widget && m.widget.type !== "design");
  function addWidget(m) {
    const T = { clock: [26, 15], weather: [34, 19], rss: [40, 16], qr: [16, 16], countdown: [32, 15], message: [36, 15] }[m.widget.type] || [30, 17];
    addBlock({ kind: "widget", mediaId: m.id, widget: m.widget, widgetName: m.name, text: "", w: T[0], h: T[1], x: 50 - T[0] / 2, y: 30, bgOpacity: 0, fx: "none" });
  }
  function addBlock(b) {
    L.text.enabled = true;
    L.text.blocks.push(Object.assign({ kind: "text", text: "", position: "center", x: 30, y: 40, w: 0, size: "m", fs: 2.8, font: "sans", align: "",
      bold: true, italic: false, color: "#ffffff", bg: "#000000", bgOpacity: 0, from: 0, to: 0, mediaId: null, image: null,
      track: nextTrack(), enter: "none", exit: "none", td: 1 }, b));
    change();
    select({ type: "block", i: L.text.blocks.length - 1 });
  }
  function addAfter(prev, m) {
    const len = T();
    if (!L.text.cycle) L.text.cycle = len;
    let pt = prev.to || len;
    // A picture that fills the whole timeline becomes a 5-second slide.
    if ((prev.from || 0) <= 0 && pt >= len) { pt = Math.max(2, Math.min(5, snapH(len / 2))); prev.to = pt; }
    const dur = pt - (prev.from || 0), ov = Math.min(prev.td || 1, dur / 2);
    const from = snapH(Math.max(0, pt - ov));
    if (from >= len - 1) return addBlock({ kind: "image", mediaId: m.id, image: { src: m.src, name: m.name }, w: prev.w || 30, x: 35, y: 30, text: "", fx: prev.fx || "none", fxColor: prev.fxColor });
    const to = Math.min(len, from + dur);
    addBlock({ kind: "image", mediaId: m.id, image: { src: m.src, name: m.name }, text: "", w: prev.w, x: prev.x, y: prev.y, position: prev.position,
      bg: prev.bg, bgOpacity: prev.bgOpacity, track: prev.track || 0, from, to: to >= len ? 0 : to,
      enter: prev.enter && prev.enter !== "none" ? prev.enter : "fade", exit: prev.exit || "none", td: prev.td || 1, fx: prev.fx || "none", fxColor: prev.fxColor });
  }
  /** A background: the whole screen, behind everything else. */
  /** Change a widget's settings (it's the same widget in every design that uses it). */
  async function editWidget(b, m) {
    const r = await widgetDialog(m.widget.type, m, { stay: true });
    if (!r) return;
    Object.assign(m, r);
    L.text.blocks.forEach(x => { if (x.kind === "widget" && x.mediaId === m.id) { x.widget = r.widget; x.widgetName = r.name; } });
    delete wAsked[m.id]; delete wData[m.id];
    change(); drawToolbar(); drawSide(); toast("Widget saved.");
  }
  /** Crop a picture: only the part picked shows. Its box shrinks to that part, which stays where it was on the screen. */
  // ---------- crop on the design ----------
  // ✂ Crop shows the whole picture where it is on the design, the cut-off parts dimmed. Drag the box's dots or
  // edges to pick the part to keep, drag inside it to move it; ✓ Done (or Enter, or tapping elsewhere) keeps it.
  // Turned, flipped or reshaped pictures use the crop window instead.
  let cropping = null;
  const CROP_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
  const CROP_SHAPES = [["Free", 0], ["Square", 1], ["16:9 wide", 16 / 9], ["4:3", 4 / 3], ["3:4 tall", 3 / 4], ["9:16 tall", 9 / 16]];
  function cropPicture(b) {
    const src = b.image && b.image.src, i = L.text.blocks.indexOf(b), node = blockNodes[i];
    if (!src || i < 0) return;
    if (cropping) return finishCrop(true);
    if (b.rot || b.quad || b.fh || b.fv || b.sx || b.pin || !node) return cropInDialog(b);
    const el = node.querySelector(".so-crop") || node.querySelector("img") || node;
    const er = el.getBoundingClientRect(), pr = preview.getBoundingClientRect();
    if (!er.width || !pr.width) return cropInDialog(b);
    // Pictures placed with a preset spot get a free position first (the crop moves them so the kept part stays put).
    if (typeof b.x !== "number") { const nr = node.getBoundingClientRect(); b.x = r2((nr.left - pr.left) / pr.width * 100); b.y = r2((nr.top - pr.top) / pr.height * 100); }
    const old = b.crop || [0, 0, 0, 0], ow = 1 - old[0] - old[2], oh = 1 - old[1] - old[3];
    // The whole picture, as a part of the preview (0..1).
    const fw = er.width / pr.width / ow, fh = er.height / pr.height / oh;
    const full = { x: (er.left - pr.left) / pr.width - old[0] * fw, y: (er.top - pr.top) / pr.height - old[1] * fh, w: fw, h: fh };
    const shade = h("div", { class: "ed-crop-shade" }), box = h("div", { class: "cr-box ed-crop-box" }, h("i", { class: "cr-grid" }), ...CROP_HANDLES.map(k => h("span", { class: "cr-h cr-" + k, "data-k": k })));
    const layer = h("div", { class: "ed-crop" }, h("div", { class: "ed-crop-clip" }, h("img", { src, alt: "", draggable: "false" }), shade), box);
    cropping = { b, full, c: old.slice(), lock: 0, layer, shade, box };
    const host = preview.parentNode;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    host.append(layer);
    layer.addEventListener("pointerdown", cropDrag);
    placeCrop(); placeFrame(); drawToolbar();
  }
  /** Put the crop layer over the picture (after zooming or resizing too). */
  function placeCrop() {
    if (!cropping) return;
    const { full, c, layer, shade, box } = cropping, W = preview.offsetWidth, Hh = preview.offsetHeight;
    Object.assign(layer.style, { left: preview.offsetLeft + full.x * W + "px", top: preview.offsetTop + full.y * Hh + "px", width: full.w * W + "px", height: full.h * Hh + "px" });
    [shade, box].forEach(n => Object.assign(n.style, { left: c[0] * 100 + "%", top: c[1] * 100 + "%", right: c[2] * 100 + "%", bottom: c[3] * 100 + "%" }));
  }
  function cropFit(rt) {
    const cr = cropping; cr.lock = rt;
    if (rt) {
      const pr = cr.layer.offsetWidth / cr.layer.offsetHeight, c = cr.c;
      let w = 1, hh = 1;
      if (rt > pr) hh = pr / rt; else w = rt / pr;
      const cx = (c[0] + 1 - c[2]) / 2, cy = (c[1] + 1 - c[3]) / 2;
      const l = clampN(cx - w / 2, 0, 1 - w), t = clampN(cy - hh / 2, 0, 1 - hh);
      cr.c = [l, t, 1 - l - w, 1 - t - hh];
    }
    placeCrop(); drawToolbar();
  }
  function cropDrag(e) {
    const cr = cropping;
    if (!cr || !cr.box.contains(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    const MIN = 0.05, k = e.target.dataset.k || "move", r = cr.layer.getBoundingClientRect(), c0 = cr.c.slice(), x0 = e.clientX, y0 = e.clientY;
    cr.layer.setPointerCapture(e.pointerId);
    const mv = ev => {
      const dx = (ev.clientX - x0) / r.width, dy = (ev.clientY - y0) / r.height;
      let [l, t, rr, bb] = c0;
      if (k === "move") {
        const ddx = clampN(dx, -l, rr), ddy = clampN(dy, -t, bb);
        l += ddx; rr -= ddx; t += ddy; bb -= ddy;
      } else {
        if (k.includes("w")) l = clampN(c0[0] + dx, 0, 1 - rr - MIN);
        if (k.includes("e")) rr = clampN(c0[2] - dx, 0, 1 - l - MIN);
        if (k.includes("n")) t = clampN(c0[1] + dy, 0, 1 - bb - MIN);
        if (k.includes("s")) bb = clampN(c0[3] - dy, 0, 1 - t - MIN);
        if (cr.lock) {
          // Keep the chosen shape: the side being dragged sets the size, the other side follows.
          const pr = r.width / r.height, lock = cr.lock;
          if (k === "n" || k === "s") { const w = (1 - t - bb) * lock / pr; const cx = (l + 1 - rr) / 2; l = cx - w / 2; rr = 1 - cx - w / 2; }
          else { const hh = (1 - l - rr) * pr / lock; if (k.includes("n")) t = 1 - bb - hh; else bb = 1 - t - hh; }
          if (l < -1e-6 || rr < -1e-6 || t < -1e-6 || bb < -1e-6) return;
        }
      }
      cr.c = [l, t, rr, bb].map(v => Math.max(0, v));
      placeCrop();
    };
    const up = () => { cr.layer.removeEventListener("pointermove", mv); cr.layer.removeEventListener("pointerup", up); cr.layer.removeEventListener("pointercancel", up); };
    cr.layer.addEventListener("pointermove", mv); cr.layer.addEventListener("pointerup", up); cr.layer.addEventListener("pointercancel", up);
  }
  /** Leave crop mode: keep the new crop (keep = true) or put it back as it was. */
  function finishCrop(keep) {
    const cr = cropping;
    if (!cr) return;
    cropping = null; cr.layer.remove();
    if (keep) {
      const c = cr.c.map(v => Math.round(v * 10000) / 10000), old = cr.b.crop || [0, 0, 0, 0];
      if (c.some((v, k) => Math.abs(v - old[k]) > 0.0005)) applyCrop(cr.b, c, (cr.full.h * preview.offsetHeight) / (cr.full.w * preview.offsetWidth));
      else { drawToolbar(); placeFrame(); }
    } else { drawToolbar(); placeFrame(); }
  }
  async function cropInDialog(b) {
    const r = await cropDialog(b.image.src, b.crop);
    if (r) applyCrop(b, r.crop, r.nh / r.nw);
  }
  /** Right-click → Remove the background: makes the colour around the edges see-through,
   *  saves it as a new PNG picture (the original stays in the media library) and swaps it in. Undo brings the old one back. */
  let removingBg = false;
  async function removeBgOnDesign(b) {
    if (removingBg || !b.image || !b.image.src) return;
    removingBg = true;
    toast("Removing the background…");
    try {
      const img = new Image(); img.crossOrigin = "anonymous"; img.src = b.image.src;
      try { await img.decode(); } catch (_) { /* checked below */ }
      if (!img.naturalWidth) throw new Error("This picture can't be opened.");
      const sc = Math.min(1, 2400 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = peCanvas(img.naturalWidth * sc, img.naturalHeight * sc);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const seeds = peEdgeSeeds(c, 32);
      if (!seeds.length) { toast("The edges are already see-through."); return; }
      peFlood(c, seeds, 32);
      const base = String(b.image.name || "picture").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/( \(no background\))+$/, "");
      const name = (base + " (no background)").slice(0, 190);
      const blob = await new Promise(r => c.toBlob(r, "image/png"));
      const added = await uploadMediaFiles([new File([blob], name + ".png", { type: "image/png" })], { category: "png" });
      const m = added[0]; if (!m) throw new Error("Upload failed.");
      if (m.name !== name && !m.reused) api("PATCH", "/media/" + m.id, { name }).catch(() => {});
      if (!media.some(x => x.id === m.id)) { media.unshift(m); images.unshift(m); }
      if (L.text.blocks.indexOf(b) < 0) return;
      b.mediaId = m.id; b.image = { src: m.src, name };
      change(); drawToolbar(); drawSide(); setTimeout(placeFrame, 60);
      toast("Background removed. Not right? Press Undo to get the old picture back.");
    } catch (e) { fail(e); } finally { removingBg = false; }
  }
  /** Use a crop ([left, top, right, bottom] cut off, 0..1). hw: the whole picture's height ÷ width. */
  function applyCrop(b, c, hw) {
    const old = b.crop || [0, 0, 0, 0], ow = 1 - old[0] - old[2], oh = 1 - old[1] - old[3];
    const wFull = (b.w || 30) / ow, hFull = b.h ? b.h / oh : wFull * hw;
    const cw = 1 - c[0] - c[2], ch = 1 - c[1] - c[3];
    if (typeof b.x === "number") { b.x = r2(b.x + wFull * (c[0] - old[0])); b.y = r2(b.y + hFull * (c[1] - old[1]) * ratio()); }
    let w = wFull * cw, hh = hFull * ch;
    if (w > 100) { hh *= 100 / w; w = 100; }
    b.w = r2(Math.max(1, w)); b.h = r2(Math.max(0.5, hh));
    if (c.every(v => !v)) delete b.crop; else b.crop = c;
    change(); drawToolbar(); setTimeout(placeFrame, 60);
    toast(b.crop ? "Cropped. Tap ✂ Crop again to change it or get the whole picture back." : "The whole picture is back.");
  }
  /** The bar while cropping on the design. */
  function cropBar() {
    const cr = cropping;
    return [h("strong", { class: "small" }, "✂ Crop"),
      h("span", { class: "small muted ed-q-hint" }, "Drag the dots or edges to pick the part to keep. Drag inside the box to move it."),
      ...CROP_SHAPES.map(([l, rt]) => h("button", { type: "button", class: "small" + (cr.lock === rt ? " on" : ""), onclick: () => cropFit(rt) }, l)),
      h("button", { type: "button", class: "small", onclick: () => { cr.c = [0, 0, 0, 0]; cr.lock = 0; placeCrop(); drawToolbar(); } }, "↺ Whole picture"),
      h("button", { type: "button", class: "small", onclick: () => finishCrop(false) }, "Cancel"),
      h("button", { type: "button", class: "small primary", onclick: () => finishCrop(true) }, "✓ Done")];
  }
  /** A video on the design (loops; muted unless Sound is on). */
  function addVideo(m) {
    addBlock({ kind: "video", mediaId: m.id, image: { src: m.src, name: m.name }, text: "", w: 40, h: 22.5, x: 30, y: 25, fit: "cover", sound: false, bgOpacity: 0, fx: "none" });
  }
  // ---------- holiday backgrounds ----------
  // Between a start and an end date the screens show the holiday's picture (locked at the bottom, like any
  // background) and/or colour; after the end date the design's own background comes back by itself.
  function holidaysPanel() {
    if (!Array.isArray(L.holidays)) L.holidays = [];
    const today = Holidays.today(Intl.DateTimeFormat().resolvedOptions().timeZone);
    // Every-year holidays show their current or next dates.
    L.holidays.forEach(x => { if (x.yearly) { const n = Holidays.next(x, today); if (n) { x.start = n.start; x.end = n.end; } } });
    const pics = images.slice().sort((a, b) => (b.category === "background") - (a.category === "background"));
    const day = d => new Date(d + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    // Short date as a reference next to each holiday ("Nov 26").
    const short = d => d ? new Date(d + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    const now = Holidays.active(L.holidays, today);
    const redraw = () => { paintBg(); renderOverlay(); drawSide(); };
    if (pvAuto && pvHoliday !== now) setTimeout(() => { paintBg(); renderOverlay(); }, 0);
    const card = (x, i) => {
      const inf = x.key ? Holidays.info(x.key) : null, n = Holidays.next(x, today), on = Holidays.isActive(x, today);
      const m = x.mediaId ? images.find(p => p.id === x.mediaId) : null;
      return h("div", { class: "sub-item hol-item" + (on ? " on" : "") },
        h("div", { class: "layer-head" }, h("strong", { class: "small" }, (inf ? inf.emoji : "🎉") + " " + (x.name || "Holiday"),
          h("span", { class: "muted", style: "font-weight:normal" }, " · " + (x.key ? short(Holidays.dayOf(x.key, today)) : short(n ? n.start : x.start)))),
          sw(x.enabled !== false, v => { x.enabled = v; change(); drawSide(); })),
        x.key ? null : field("Name", h("input", { value: x.name, maxlength: 40, placeholder: "Store anniversary", oninput: e => { x.name = e.target.value; change(); } })),
        h("div", { class: "row" },
          field("Starts", h("input", { type: "date", value: x.start, required: true, onchange: e => { if (!e.target.value) return; x.start = e.target.value; if (x.end < x.start) x.end = x.start; change(); drawSide(); } })),
          field("Ends (last day)", h("input", { type: "date", value: x.end, min: x.start, required: true, onchange: e => { if (!e.target.value) return; x.end = e.target.value < x.start ? x.start : e.target.value; change(); drawSide(); } }))),
        h("label", { class: "check-row" }, h("input", { type: "checkbox", checked: !!x.yearly, onchange: e => { x.yearly = e.target.checked; change(); drawSide(); } }),
          x.key ? "Every year (follows the holiday's date)" : "Every year on these dates"),
        field("Background picture", h("select", { onchange: e => { x.mediaId = Number(e.target.value) || null; change(); if (pvHoliday === x) redraw(); else drawSide(); } },
          h("option", { value: "" }, pics.length ? "— No picture —" : "— Upload pictures in Media first —"),
          pics.map(p => h("option", { value: p.id, selected: p.id === x.mediaId }, (p.category === "background" ? "🖼 " : "") + p.name)))),
        m ? h("img", { class: "hol-thumb", src: m.src, alt: "" }) : null,
        h("div", { class: "row", style: "gap:.6rem;align-items:center" },
          colorIn(x.color || L.background || "#000000", v => { x.color = v; change(); if (pvHoliday === x) paintBg(); }, "Background colour"),
          x.color ? h("button", { type: "button", class: "small", onclick: () => { x.color = ""; change(); if (pvHoliday === x) paintBg(); drawSide(); } }, "Keep my colour") : h("span", { class: "small muted" }, "(optional)")),
        !x.mediaId && !x.color ? h("p", { class: "small", style: "color:var(--danger);margin:.25rem 0" }, "Choose a picture or a colour, or nothing changes.") : null,
        h("p", { class: "small muted", style: "margin:.35rem 0" },
          x.enabled === false ? "Off." : on ? (now === x ? "✅ Showing now, until " + day(n ? n.end : x.end) + "." : "Another holiday higher in the list is showing now.")
            : n ? "Next: " + day(n.start) + " – " + day(n.end) + "." : "These dates have passed."),
        h("div", { class: "row", style: "gap:.4rem;flex-wrap:wrap" },
          x.mediaId || x.color ? h("button", { type: "button", class: "small" + (pvHoliday === x ? " primary" : ""), onclick: () => showHoliday(pvHoliday === x ? null : x, pvHoliday !== x && x === now) }, pvHoliday === x ? "Stop preview" : "👁 Preview") : null,
          i > 0 ? h("button", { type: "button", class: "small", title: "If two holidays overlap, the higher one shows", onclick: () => { L.holidays.splice(i - 1, 0, L.holidays.splice(i, 1)[0]); change(); drawSide(); } }, "↑ Move up") : null,
          h("button", { type: "button", class: "small danger", onclick: () => { L.holidays.splice(i, 1); if (pvHoliday === x) { pvHoliday = null; pvAuto = true; } change(); redraw(); } }, "Remove")));
    };
    const used = new Set(L.holidays.map(x => x.key).filter(Boolean));
    const add = h("select", { "aria-label": "Add a holiday", onchange: e => {
      const k = e.target.value; if (!k) return;
      const x = Holidays.create(k === "custom" ? "" : k, today);
      if (k === "custom") x.name = "";
      L.holidays.push(x); change(); drawSide();
      toast("Added. Now choose its background picture" + (k === "custom" ? ", name" : "") + " and dates.");
    } }, h("option", { value: "" }, "+ Add a holiday…"),
      Holidays.list().filter(o => !used.has(o.key)).map(o => h("option", { value: o.key }, o.emoji + " " + o.name + " · " + short(Holidays.dayOf(o.key, today)))),
      h("option", { value: "custom" }, "🎉 Custom holiday or event…"));
    return [
      h("div", { class: "layer-head", style: "margin-top:1.25rem" }, h("strong", {}, "🗓️ Scheduled Backgrounds")),
      h("p", { class: "small muted", style: "margin:0 0 .5rem" }, "Pick a holiday, its background and the dates. Your screens switch to it on the start date (locked at the bottom, under everything, like any background) and go back to your normal background after the last day. Save the design to turn it on."),
      h("p", { class: "small", style: "margin:0 0 .6rem" }, now ? "🎉 Showing on your screens today: " + now.name + "." : "Today your normal background is showing."),
      ...L.holidays.map(card),
      add];
  }

  /**
   * Only one background can be locked at the bottom. Asks before replacing the one that's there (it's removed).
   * Returns false if they'd rather keep it. keep = the block being locked (never removed).
   */
  async function oneBackground(keep) {
    const scId = hasScenes() ? scenes()[sceneIdx(playhead)].id : 0;
    const old = L.text.blocks.filter(x => (x.locked || x.bgl) && x !== keep && (!scId || x.sc === scId));
    if (!old.length) return true;
    const name = old.map(x => x.bgl ? "Background colour" : x.kind === "shape" ? shapeLabel(x) : (x.image && x.image.name) || "Picture").join(", ");
    if (!await confirmDlg("Replace the background?", "Only one background can be locked at the bottom. “" + name + "” will be removed and this one takes its place. You can still leave without saving to get it back.", "Replace")) return false;
    L.text.blocks = L.text.blocks.filter(x => !old.includes(x));
    return true;
  }
  async function addBackground(m) {
    if (!await oneBackground()) return;
    addBlock({ kind: "image", mediaId: m.id, image: { src: m.src, name: m.name }, w: 100, x: 0, y: 0, text: "", fx: "none" });
    const bg = L.text.blocks.pop();
    bg.above = false;
    bg.locked = true;
    L.text.blocks.unshift(bg);
    change(); select(null);
    toast("Background added and locked at the bottom: clicks go to what's on top. To change it, tap its 📌 bar in the timeline, then Unlock.");
  }
  function removeBlock(i) { L.text.blocks.splice(i, 1); sel = null; change(); select(null); }
  // ---------- Backgrounds tab: a solid colour or a colour mix filling the screen (with slides: the slide being shown) ----------
  // A template's own full-screen colour counts as the background too (it's changed, not covered by a new one).
  const fullRect = x => x.kind === "shape" && (x.shape || "square") === "square" && typeof x.x === "number" && Math.abs(x.x) <= 1 && Math.abs(x.y) <= 1
    && x.w >= 99 && x.h >= 100 / ratio() - 1 && !x.rot && !x.quad && !x.above && !x.sw;
  const bgBlock = () => {
    const scId = hasScenes() ? scenes()[sceneIdx(playhead)].id : 0, mine = x => !scId || x.sc === scId;
    return L.text.blocks.find(x => x.bgl && mine(x)) || L.text.blocks.find(x => fullRect(x) && mine(x)) || null;
  };
  async function setBackground(spec) {
    let b = bgBlock();
    if (!b) {
      if (!await oneBackground()) return;
      addBlock({ kind: "shape", shape: "square", text: "", x: 0, y: 0, w: 100, h: r2(100 / ratio()), fill: "#000000", fillOpacity: 100, stroke: "#ffffff", sw: 0, rot: 0,
        bgOpacity: 0, fx: "none", bold: false, above: false, bgl: true });
      b = L.text.blocks.pop();
      L.text.blocks.unshift(b);
    }
    if (spec.grad) b.grad = cloneG(spec.grad);
    else { delete b.grad; b.fill = spec.fill; }
    b.fillOpacity = 100; b.bgl = true;
    sel = null; change(); select(null);
  }
  function removeBackground() {
    const b = bgBlock();
    if (b) { L.text.blocks.splice(L.text.blocks.indexOf(b), 1); sel = null; change(); select(null); }
  }

  // ---------- stacking (what's over / under what) ----------
  // Bottom to top: pictures/text under Specials (list order), the Specials panel, pictures/text over it (list order), ticker, effects.
  const hasSpecials = () => L.specials.enabled && L.specials.items.length > 0;
  const rectOf = node => node && node.style.visibility !== "hidden" ? node.getBoundingClientRect() : null;
  const hits = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const specialsRect = () => { const p = pvOverlay.querySelector(".so-specials"); return p && p.style.display !== "none" ? p.getBoundingClientRect() : null; };
  /** The stack as a list, bottom first: blocks and "S" for the Specials panel. */
  const stack = () => {
    const under = L.text.blocks.filter(x => !x.above && !x.locked && !x.bgl), over = L.text.blocks.filter(x => x.above && !x.locked && !x.bgl);
    return hasSpecials() ? [...under, "S", ...over] : [...under, ...over];
  };
  /** Rebuilds the blocks list (and each block's "above") from a stack order. */
  function setStack(st) {
    const s = st.indexOf("S");
    L.text.blocks = [...L.text.blocks.filter(x => x.locked || x.bgl), ...st.filter(x => x !== "S")];
    L.text.blocks.forEach(x => { x.above = s >= 0 && st.indexOf(x) > s; });
  }
  /** Moves the selected item: "front" / "back" all the way, "up" / "down" past the next thing it overlaps. */
  function restack(dir) {
    const b = L.text.blocks[sel.i];
    if (b.locked) { toast("It's locked at the bottom. Tap Unlock first."); return; }
    const st = stack(), at = st.indexOf(b);
    const rect = x => x === "S" ? specialsRect() : rectOf(blockNodes[L.text.blocks.indexOf(x)]);
    const me = rect(b);
    const name = x => x === "S" ? "the Specials panel" : x.kind === "video" ? "the video" : x.kind === "widget" ? "the " + widgetLabel(x).toLowerCase() + " widget" : x.kind === "shape" ? "the " + shapeLabel(x).toLowerCase() : x.kind === "image" ? "the picture" + (x.image && x.image.name ? " “" + x.image.name + "”" : "") : "“" + (x.text || "").split("\n")[0].slice(0, 24) + "”";
    st.splice(at, 1);
    let to, past = null;
    if (dir === "front") to = st.length;
    else if (dir === "back") to = 0;
    else if (dir === "up") {
      let j = at; while (j < st.length && !hits(me, rect(st[j]))) j++;
      if (j >= st.length) { toast("It's already on top of everything it touches."); return; }
      past = st[j]; to = j + 1;
    } else {
      let j = at - 1; while (j >= 0 && !hits(me, rect(st[j]))) j--;
      if (j < 0) { toast("It's already under everything it touches."); return; }
      past = st[j]; to = j;
    }
    st.splice(to, 0, b);
    setStack(st);
    sel.i = L.text.blocks.indexOf(b);
    change(); drawToolbar();
    if (past) toast((dir === "up" ? "Now over " : "Now under ") + name(past) + ".");
  }

  // ---------- resize handles on the selected text or picture ----------
  // freeStretch: like holding Shift (for phones): width and height change separately.
  // cornerMode: shapes and pictures show a dot on each corner that moves on its own (to reshape them).
  let freeStretch = false, cornerMode = false;
  const frame = h("div", { class: "ed-frame", hidden: true });
  const PLAIN_QUAD = [0, 0, 1, 0, 1, 1, 0, 1];
  // Shapes, pictures and text can be turned (b.rot); shapes and pictures can be mirrored (b.fh sideways, b.fv upside down).
  const turnable = b => !!b && (b.kind === "shape" || b.kind === "image" || b.kind === "text");
  const flippable = b => !!b && (b.kind === "shape" || b.kind === "image");
  /** Shows a turn or mirror right away on the design (the full redraw follows with change()). */
  const showTurn = (b, node) => {
    if (!node) return;
    // Text that wasn't turned yet has no inner box to turn: draw it again.
    if (b.kind === "text" && !node.querySelector(".so-warp")) { clearTimeout(rt); renderOverlay(); return; }
    SignageOverlay.applyWarp(node, b);
  };
  function flipSel(axis) {
    const b = isSel("block") ? L.text.blocks[sel.i] : null;
    if (!flippable(b)) return;
    const k = axis === "v" ? "fv" : "fh";
    if (b[k]) delete b[k]; else b[k] = true;
    showTurn(b, blockNodes[sel.i]); change(); drawToolbar(); placeFrame();
  }
  function turnSel(d) {
    const b = isSel("block") ? L.text.blocks[sel.i] : null;
    if (!turnable(b)) return;
    b.rot = ((((b.rot || 0) + d) + 540) % 360) - 180;
    if (!b.rot) delete b.rot;
    showTurn(b, blockNodes[sel.i]); change(); drawToolbar(); drawSide(); placeFrame();
  }
  const quadDots = [0, 1, 2, 3].map(k => h("span", { class: "ed-q", title: "Drag this corner to reshape", onpointerdown: e => quadDrag(e, k) }));
  const quadBox = h("div", { class: "ed-quad", hidden: true }, ...quadDots);
  /** Where a corner of the box (u, v as fractions) shows on the screen, with the shape's turn. */
  function quadPoint(r, b, u, v) {
    const W = r.width, H = r.height, a = (turnable(b) && b.rot ? b.rot : 0) * Math.PI / 180;
    if (turnable(b) && b.fh) u = 1 - u;
    if (turnable(b) && b.fv) v = 1 - v;
    const px = u * W - W / 2, py = v * H - H / 2;
    return [r.left + W / 2 + px * Math.cos(a) - py * Math.sin(a), r.top + H / 2 + px * Math.sin(a) + py * Math.cos(a)];
  }
  function placeQuad() {
    const host = preview.parentNode, b = isSel("block") ? L.text.blocks[sel.i] : null, node = b && blockNodes[sel.i];
    const on = cornerMode && b && (b.kind === "shape" || b.kind === "image" || b.kind === "text") && !b.pin && !b.locked && multi.size < 2 && node;
    if (!on || !host) { quadBox.hidden = true; return; }
    if (quadBox.parentNode !== host) host.append(quadBox);
    const r = node.getBoundingClientRect(), hb = host.getBoundingClientRect(), q = b.quad || PLAIN_QUAD;
    quadBox.hidden = false;
    quadDots.forEach((d, k) => { const [x, y] = quadPoint(r, b, q[k * 2], q[k * 2 + 1]); d.style.left = (x - hb.left) + "px"; d.style.top = (y - hb.top) + "px"; });
  }
  function quadDrag(e, k) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    const b = L.text.blocks[sel.i], node = blockNodes[sel.i];
    if (!b || !node) return;
    const r = node.getBoundingClientRect(), a = -(turnable(b) && b.rot ? b.rot : 0) * Math.PI / 180;
    const start = (b.quad || PLAIN_QUAD).slice();
    let moved = false;
    const mv = ev => {
      // Back into the box's own (unturned) frame, as fractions of its width and height.
      const px = ev.clientX - (r.left + r.width / 2), py = ev.clientY - (r.top + r.height / 2);
      let u = (px * Math.cos(a) - py * Math.sin(a)) / r.width + 0.5, v = (px * Math.sin(a) + py * Math.cos(a)) / r.height + 0.5;
      if (b.fh) u = 1 - u;
      if (b.fv) v = 1 - v;
      // A little pull back to the corner's own spot (so it's easy to put back).
      if (Math.abs(u - PLAIN_QUAD[k * 2]) < 0.02 && Math.abs(v - PLAIN_QUAD[k * 2 + 1]) < 0.02) { u = PLAIN_QUAD[k * 2]; v = PLAIN_QUAD[k * 2 + 1]; }
      const q = start.slice(); q[k * 2] = Math.round(clampN(u, -3, 4) * 10000) / 10000; q[k * 2 + 1] = Math.round(clampN(v, -3, 4) * 10000) / 10000;
      b.quad = q; moved = true;
      SignageOverlay.applyWarp(node, b); placeQuad();
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (moved) { if (b.quad && b.quad.every((n, j) => Math.abs(n - PLAIN_QUAD[j]) < 0.0005)) delete b.quad; change(); drawToolbar(); }
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  const HANDLES = [["nw", -1, -1], ["ne", 1, -1], ["sw", -1, 1], ["se", 1, 1], ["w", -1, 0], ["e", 1, 0], ["n", 0, -1], ["s", 0, 1]];
  HANDLES.forEach(([k, dx, dy]) => frame.append(h("span", { class: "ed-h ed-h-" + k, title: dx && dy ? "Drag to resize" : dx ? "Drag to change the width" : "Drag to change the height",
    onpointerdown: e => resizeDrag(e, dx, dy) })));
  // Shapes: a handle above the frame turns the shape (around its middle). Shift = steps of 15°.
  const rotHandle = h("span", { class: "ed-rot", title: "Drag to turn it all the way round (hold Shift for steps of 15°)", "aria-label": "Turn", onpointerdown: e => rotateDrag(e) }, "⟳");
  frame.append(rotHandle);
  function rotateDrag(e) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    const b = L.text.blocks[sel.i], node = blockNodes[sel.i];
    if (!turnable(b) || !node) return;
    const r = node.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    // Turns by how far the pointer goes round the middle (from where the drag started): all the way round, either way.
    const ang = ev => Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180 / Math.PI;
    const a0 = ang(e), rot0 = b.rot || 0;
    let moved = false;
    const mv = ev => {
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
      moved = true;
      let a = rot0 + ang(ev) - a0;
      a = ((a % 360) + 540) % 360 - 180;
      if (ev.shiftKey) a = Math.round(a / 15) * 15;
      else { const n = Math.round(a / 45) * 45; if (Math.abs(a - n) < 3) a = n; } // a little pull to straight angles
      b.rot = Math.round(a * 10) / 10;
      showTurn(b, blockNodes[sel.i] || node);
      rotHandle.dataset.deg = Math.round(b.rot) + "°";
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      delete rotHandle.dataset.deg;
      if (!moved) return;
      if (!b.rot) delete b.rot;
      change(); drawToolbar(); drawSide();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  // On a group's frame: lock them together / take the group apart, right on the screen.
  const groupChip = h("button", { type: "button", class: "ed-chip", onpointerdown: e => e.stopPropagation(),
    onclick: e => { e.stopPropagation(); lockGroup(!groupChip.locked); placeFrame(); } });
  frame.append(groupChip);
  let frameRaf = 0;
  /** One rectangle around all the given nodes that are showing now. */
  const unionRect = nodes => nodes.map(rectOf).filter(r => r && r.width).reduce((u, r) => !u ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    : { left: Math.min(u.left, r.left), top: Math.min(u.top, r.top), right: Math.max(u.right, r.right), bottom: Math.max(u.bottom, r.bottom) }, null);
  function placeFrame() {
    cancelAnimationFrame(frameRaf);
    if (cropping) { frame.hidden = true; return; }
    // The frame sits next to the preview (not inside it, which clips), so handles at the screen's edge stay grabbable.
    const host = preview.parentNode;
    if (host && frame.parentNode !== host) { if (getComputedStyle(host).position === "static") host.style.position = "relative"; host.append(frame); }
    const group = multi.size >= 2;
    const pinned = group ? selectedBlocks().some(x => x.pin) : isSel("block") && !!L.text.blocks[sel.i].pin;
    const nodes = pinned ? [] : group ? selectedBlocks().map(x => blockNodes[L.text.blocks.indexOf(x)]) : isSel("block") && !L.text.blocks[sel.i].locked ? [blockNodes[sel.i]] : [];
    const node = nodes.length ? nodes[0] : null;
    const r0 = unionRect(nodes), pv = preview.getBoundingClientRect();
    frame.classList.toggle("group", group);
    if (group) {
      const list = selectedBlocks();
      groupChip.locked = !!list[0].grp && list.every(x => x.grp === list[0].grp);
      groupChip.textContent = groupChip.locked ? "🔓 Ungroup" : "🔒 Group";
      groupChip.title = groupChip.locked ? "Take the group apart: each item moves and sizes on its own again" : "Lock these together: they move and resize as one, on the screen and the timeline";
    }
    // A turned single item: the frame turns with it (around the middle), so it stays the whole box, not cut to the screen.
    const one = !group && isSel("block") ? L.text.blocks[sel.i] : null;
    const turnDeg = one && turnable(one) && one.rot ? one.rot : 0;
    frame.style.transform = turnDeg ? "rotate(" + turnDeg + "deg)" : "";
    frame.classList.toggle("turned", !!turnDeg);
    if (one && blockNodes[sel.i]) blockNodes[sel.i].classList.toggle("ed-turned", !!turnDeg);
    // Only the part that's on the screen.
    const r = r0 && turnDeg ? r0 : r0 && { left: Math.max(r0.left, pv.left), top: Math.max(r0.top, pv.top), right: Math.min(r0.right, pv.right), bottom: Math.min(r0.bottom, pv.bottom) };
    if (!host || !r || r.right - r.left < 2 || r.bottom - r.top < 2) { frame.hidden = true; } else {
      const box = host.getBoundingClientRect();
      frame.hidden = false;
      Object.assign(frame.style, { left: (r.left - box.left) + "px", top: (r.top - box.top) + "px", width: (r.right - r.left) + "px", height: (r.bottom - r.top) + "px" });
      frame.classList.toggle("text", !group && L.text.blocks[sel.i].kind === "text");
      frame.classList.toggle("shape", !group && L.text.blocks[sel.i].kind === "shape");
      frame.classList.toggle("turnable", !group && turnable(L.text.blocks[sel.i]));
      frame.classList.toggle("box", !group && (L.text.blocks[sel.i].kind === "widget" || L.text.blocks[sel.i].kind === "video" || L.text.blocks[sel.i].kind === "image"));
    }
    // Moving corners: the corner dots take over from the resize handles.
    placeQuad();
    frame.classList.toggle("corners", !quadBox.hidden);
    // Keep following it while it's selected (it can animate, the timeline can hide it, the page can resize).
    if (node) frameRaf = requestAnimationFrame(placeFrame);
    placeTStyle();
  }
  /**
   * How much bigger / smaller a corner drag makes something: the pointer's distance from the opposite (fixed) corner,
   * along the diagonal, compared with where the drag started. Smooth whatever the shape's proportions, and never so
   * small that it disappears (at least minPx on its shorter side).
   */
  function cornerFactor(ev, r, dx, dy, sx, sy, minPx) {
    const ax = dx < 0 ? r.right : r.left, ay = dy < 0 ? r.bottom : r.top;
    const vx = sx - ax, vy = sy - ay, len2 = vx * vx + vy * vy || 1;
    const f = ((ev.clientX - ax) * vx + (ev.clientY - ay) * vy) / len2;
    return clampN(f, Math.max(0.02, minPx / Math.max(1, Math.min(r.right - r.left, r.bottom - r.top))), 20);
  }
  /** Corner: bigger / smaller (text size or picture width), the opposite corner stays put. Side (text): wrap width. */
  function resizeDrag(e, dx, dy) {
    if (multi.size >= 2) return resizeGroup(e, dx, dy);
    e.preventDefault(); e.stopPropagation(); unfocus();
    const i = sel.i, b = L.text.blocks[i], node = blockNodes[i];
    if (!node) return;
    const box = pvOverlay.getBoundingClientRect(), r = node.getBoundingClientRect(), unit = box.width / 100;
    // Placed by hand from now on, at its current spot.
    const x0 = (r.left - box.left) / box.width * 100, y0 = (r.top - box.top) / box.height * 100;
    const right = x0 + r.width / box.width * 100, bottom = y0 + r.height / box.height * 100;
    const fs0 = b.fs || SIZE_EM[b.size] || 2.8;
    let sx = e.clientX, sy = e.clientY;
    const boxy = b.kind === "shape" || b.kind === "widget" || b.kind === "video";
    const w0 = boxy ? 0 : b.w || 0;
    // Sizes when the drag started (every move scales from these, not from the last move).
    const sw0 = b.w || r.width / unit, sh0 = b.h || r.height / unit, iw0 = b.w || r.width / unit, ih0 = b.h || r.height / unit;
    // A stretched text's own size before the drag (r is already stretched).
    const sx0 = b.sx || 1;
    node.className = node.className.replace(/\bso-pos-\S+/, "").trim();
    node.classList.add("so-free");
    let moved = false;
    // Pictures and shapes: a side dot dragged right across to the other side mirrors it (like turning a page over).
    const fh0 = !!b.fh, fv0 = !!b.fv;
    let flipX = false, flipY = false;
    // Turned: read the pointer in the item's own (unturned) direction, so dragging along the turned side works.
    const ta = turnable(b) && b.rot ? -b.rot * Math.PI / 180 : 0, tcx = r.left + r.width / 2, tcy = r.top + r.height / 2;
    const unturn = p => { if (!ta) return p; const px = p.clientX - tcx, py = p.clientY - tcy;
      return { clientX: tcx + px * Math.cos(ta) - py * Math.sin(ta), clientY: tcy + px * Math.sin(ta) + py * Math.cos(ta), shiftKey: p.shiftKey }; };
    { const p = unturn(e); sx = p.clientX; sy = p.clientY; }
    const mv = ev0 => {
      const ev = unturn(ev0);
      let d = (ev.clientX - sx) * dx, dv = dy ? (ev.clientY - sy) * dy : 0;
      if (!moved && Math.abs(d) < 2 && Math.abs(dv) < 2) return;
      moved = true;
      if (flippable(b) && !b.pin) {
        const fX = !!dx && !dy && r.width + d < -6, fY = !!dy && !dx && r.height + dv < -6;
        if (fX) d = -2 * r.width - d;
        if (fY) dv = -2 * r.height - dv;
        if (fX !== flipX || fY !== flipY) {
          flipX = fX; flipY = fY;
          if (fh0 !== flipX) b.fh = true; else delete b.fh;
          if (fv0 !== flipY) b.fv = true; else delete b.fv;
          showTurn(b, node);
        }
      }
      const f = dx && dy ? cornerFactor(ev, r, dx, dy, sx, sy, boxy ? 10 : 14) : 1;
      // Shift held (or "Free stretch" on): width and height change separately, so it can be stretched out of shape.
      const loose = ev.shiftKey || freeStretch;
      const fx = clampN((r.width + d) / Math.max(1, r.width), 0.02, 40), fy = clampN((r.height + dv) / Math.max(1, r.height), 0.02, 40);
      if (b.kind === "image" && (loose || b.h || !dx || !dy)) {
        // Pictures: Shift + corner or a side handle stretches; a stretched picture keeps its stretch when a corner resizes it.
        const k = dx && dy && !loose ? f : 1;
        b.w = Math.round(clampN(iw0 * (dx ? (k !== 1 ? k : fx) : 1), 1, 100) * 100) / 100;
        b.h = Math.round(clampN(ih0 * (dy ? (k !== 1 ? k : fy) : 1), 0.5, 400) * 100) / 100;
        node.style.width = b.w + "em"; node.style.height = b.h + "em"; node.classList.add("so-hfix");
        const im = node.querySelector("img"); if (im && !b.crop) { im.style.height = "100%"; im.style.objectFit = "fill"; }
      } else if (b.kind === "text" && loose && dx) {
        // Text: Shift + corner sets the height (text size) and how wide the letters are; Shift + side only how wide.
        const fv = dy ? fy : 1;
        b.fs = Math.round(clampN(fs0 * fv, 0.5, 30) * 10) / 10;
        b.sx = Math.round(clampN(sx0 * fx / (b.fs / fs0), 0.1, 10) * 1000) / 1000;
        if (Math.abs(b.sx - 1) < 0.01) delete b.sx;
        node.style.fontSize = b.fs + "em";
        if (w0) { b.w = Math.round(clampN(w0 * (b.fs / fs0), 3, 100) * 10) / 10; node.style.width = (b.w * unit) + "px"; }
        node.dataset.sx = b.sx ? "scaleX(" + b.sx + ") " : "";
      } else if (boxy) {
        // Shapes and widgets: corners keep the shape, sides stretch the width, top / bottom the height (all in % of the screen width).
        // Never thinner than about 8 px on the screen, so it can't disappear.
        const minW = 8 / unit;
        if (dx && dy && loose) { b.w = Math.max(minW, sw0 * fx); b.h = Math.max(minW, sh0 * fy); }
        else if (dx && dy) { b.w = sw0 * f; b.h = sh0 * f; }
        else if (dx) b.w = Math.max(minW, (r.width + d) / unit);
        else b.h = Math.max(b.shape === "line" ? 2 / unit : minW, (r.height + dv) / unit);
        b.w = Math.round(clampN(b.w, 0.3, 400) * 100) / 100; b.h = Math.round(clampN(b.h, 0.1, 400) * 100) / 100;
        node.style.width = b.w + "em"; node.style.height = b.h + "em";
      } else if (!dy) {
        // Side handle on text: how wide it wraps (in % of the screen).
        b.w = Math.round(clampN((r.width + d) / unit, 3, 100) * 10) / 10;
        node.style.width = (b.w * unit) + "px"; node.style.maxWidth = "none";
      } else if (b.kind === "image") {
        b.w = Math.round(clampN(iw0 * f, 2, 100) * 10) / 10;
        node.style.width = b.w + "em";
      } else {
        b.fs = Math.round(clampN(fs0 * f, 0.5, 30) * 10) / 10;
        node.style.fontSize = b.fs + "em";
        if (w0) { b.w = Math.round(clampN(w0 * f, 3, 100) * 10) / 10; node.style.width = (b.w * unit) + "px"; }
      }
      // Keep the opposite side where it was.
      const nr = node.getBoundingClientRect();
      const nw = nr.width / box.width * 100, nh = nr.height / box.height * 100;
      // Mirrored by dragging across: it now sits on the other side of the side that stayed put.
      b.x = Math.round((flipX ? (dx < 0 ? right : x0 - nw) : dx < 0 ? right - nw : x0) * 10) / 10;
      b.y = Math.round((flipY ? (dy < 0 ? bottom : y0 - nh) : dy < 0 ? bottom - nh : y0) * 10) / 10;
      Object.assign(node.style, { left: b.x + "%", top: b.y + "%", right: "auto", bottom: "auto", transform: tfOf(b), transformOrigin: "0 0" });
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (moved) { change(); drawToolbar(); if (flipX || flipY) toast(flipX ? "Flipped sideways." : "Flipped upside down."); }
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  /** A group (or several selected): everything grows / shrinks together and keeps its place in the group; the opposite corner stays put. */
  function resizeGroup(e, dx, dy) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    const box = pvOverlay.getBoundingClientRect(), unit = box.width / 100;
    const items = selectedBlocks().map(b => {
      const n = blockNodes[L.text.blocks.indexOf(b)], r = rectOf(n);
      return r && r.width ? { b, n, r, fs0: b.fs || SIZE_EM[b.size] || 2.8, w0: b.w || (b.kind !== "text" ? r.width / unit : 0), h0: b.h || r.height / unit } : null;
    }).filter(Boolean);
    if (!items.length) return;
    const U = unionRect(items.map(it => it.n));
    const uw = U.right - U.left, uh = U.bottom - U.top;
    const ax = dx < 0 ? U.right : U.left, ay = dy < 0 ? U.bottom : U.top;
    const sx = e.clientX, sy = e.clientY;
    items.forEach(it => { it.n.className = it.n.className.replace(/\bso-pos-\S+/, "").trim(); it.n.classList.add("so-free"); });
    let moved = false;
    const mv = ev => {
      const d = (ev.clientX - sx) * dx, dv = (ev.clientY - sy) * dy;
      if (!moved && Math.abs(d) < 2 && Math.abs(dv) < 2) return;
      moved = true;
      const f = cornerFactor(ev, U, dx, dy, sx, sy, 14);
      items.forEach(({ b, n, r, fs0, w0, h0 }) => {
        if (b.kind === "image") { b.w = Math.round(clampN(w0 * f, 2, 100) * 10) / 10; n.style.width = b.w + "em"; }
        else if (b.kind === "shape" || b.kind === "widget" || b.kind === "video") {
          b.w = Math.round(clampN(w0 * f, 0.5, 400) * 10) / 10; b.h = Math.round(clampN(h0 * f, 0.2, 400) * 10) / 10;
          n.style.width = b.w + "em"; n.style.height = b.h + "em";
        }
        else {
          b.fs = Math.round(clampN(fs0 * f, 0.5, 30) * 10) / 10; n.style.fontSize = b.fs + "em";
          if (w0) { b.w = Math.round(clampN(w0 * f, 3, 100) * 10) / 10; n.style.width = (b.w * unit) + "px"; }
        }
        // Same spot inside the group, scaled from the fixed corner.
        b.x = Math.round(((ax + (r.left - ax) * f) - box.left) / box.width * 1000) / 10;
        b.y = Math.round(((ay + (r.top - ay) * f) - box.top) / box.height * 1000) / 10;
        Object.assign(n.style, { left: b.x + "%", top: b.y + "%", right: "auto", bottom: "auto", transform: tfOf(b), transformOrigin: "0 0" });
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (moved) { change(); drawToolbar(); }
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  function removeSelected() {
    const del = new Set(selectedBlocks());
    for (let k = L.text.blocks.length - 1; k >= 0; k--) if (del.has(L.text.blocks[k])) L.text.blocks.splice(k, 1);
    sel = null; change(); select(null);
  }
  function lockGroup(on) {
    const list = selectedBlocks();
    const id = on ? L.text.blocks.reduce((m, x) => Math.max(m, x.grp || 0), 0) + 1 : 0;
    list.forEach(x => { x.grp = id; });
    change(); drawToolbar();
    toast(on ? "Grouped: these " + list.length + " move and resize together, and share one row on the timeline (tap ▸ to see each one)." : "Ungrouped. Each one moves and sizes on its own again.");
  }
  function lineUp(edge) {
    const len = T(), list = selectedBlocks();
    if (!L.text.cycle) L.text.cycle = len;
    if (edge === "start") { const f = Math.min(...list.map(x => x.from || 0)); list.forEach(x => { const d = (x.to || len) - (x.from || 0); x.from = f; x.to = Math.min(len, f + d); }); }
    else { const t = Math.max(...list.map(x => x.to || len)); list.forEach(x => { x.to = Math.max((x.from || 0) + 0.5, t); }); }
    list.forEach(x => { if (x.to >= len) x.to = 0; if (x.to && x.to <= x.from) x.to = 0; });
    change(); drawSide();
  }

  // ---------- typing right on the design ----------
  // Double-click (or tap twice) a text: type in place. Click outside to finish; Esc puts the words back.
  let editing = null, lastTap = null;
  function startTyping(i) {
    const b = L.text.blocks[i], node = blockNodes[i];
    if (!b || b.kind !== "text" || !node) return;
    if (editing) finishTyping();
    setPlaying(false);
    if (!isSel("block", i) || multi.size) select({ type: "block", i });
    editing = { i, b, node, before: b.text, parts: JSON.stringify(TYPE_PARTS.map(k => b[k] || [])) };
    drawTStyle();
    // The words keep their look while typing: each part's font, size, colour, spacing and placement stay on screen.
    drawTyping();
    node.style.visibility = "visible";
    node.classList.add("ed-typing");
    frame.classList.add("typing");
    try { node.contentEditable = "plaintext-only"; } catch (_) { node.contentEditable = "true"; }
    if (node.contentEditable !== "plaintext-only") node.contentEditable = "true";
    node.spellcheck = true;
    node.focus();
    const range = document.createRange(); range.selectNodeContents(node);
    const s0 = getSelection(); s0.removeAllRanges(); s0.addRange(range);
    toast("Type the new words. Click outside to finish (Esc cancels).");
  }
  const TYPE_PARTS = ["runs", "wruns", "cruns", "fruns", "zruns", "yruns", "llh"];
  /** Draw the text being typed with all its parts' looks (same drawing as the TV). */
  function drawTyping() {
    const { b, node } = editing;
    node.replaceChildren();
    SignageOverlay.fillText(node, b);
    if (!node.firstChild) node.appendChild(document.createTextNode(""));
    // A new line at the very end needs something after it, or the cursor can only sit before it.
    if (/\n$/.test(b.text) && !node.querySelector(".so-line")) node.appendChild(document.createTextNode("​"));
  }
  const ZW = /​/g;
  /**
   * The words in the text being typed, as the design stores them: lines (.so-line) joined by "\n", <br> = "\n",
   * no zero-width spaces (those only hold empty lines open). pts: [node, offset] points (caret / selection ends)
   * to turn into character positions.
   */
  function typedModel(host, pts) {
    let out = "", first = true;
    const at = pts.map(() => -1);
    const mark = (n, k) => pts.forEach((q, j) => { if (q && q[0] === n && q[1] === k) at[j] = out.length; });
    const visit = n => {
      if (n.nodeType === 3) {
        pts.forEach((q, j) => { if (q && q[0] === n) at[j] = out.length + n.data.slice(0, q[1]).replace(ZW, "").length; });
        out += n.data.replace(ZW, ""); return;
      }
      if (n.nodeName === "BR") { out += "\n"; return; }
      n.childNodes.forEach((c, k) => { mark(n, k); visit(c); });
      mark(n, n.childNodes.length);
    };
    host.childNodes.forEach((c, k) => {
      mark(host, k);
      if (c.nodeType === 1 && c.classList.contains("so-line")) { if (!first) out += "\n"; first = false; }
      visit(c);
    });
    mark(host, host.childNodes.length);
    return { text: out.replace(/\r/g, ""), at };
  }
  /** Put the typing cursor at character position pos (as the design stores the words); with end: highlight pos..end. */
  function placeCaret(host, pos, end) {
    if (end !== undefined && end > pos) {
      const a = pointAt(host, pos), z = pointAt(host, end);
      if (a && z) { const r = document.createRange(); r.setStart(a[0], a[1]); r.setEnd(z[0], z[1]); const sl = getSelection(); sl.removeAllRanges(); sl.addRange(r); return; }
    }
    const hit = pointAt(host, pos);
    const r = document.createRange();
    if (hit) { r.setStart(hit[0], hit[1]); r.collapse(true); } else { r.selectNodeContents(host); r.collapse(false); }
    const sl = getSelection(); sl.removeAllRanges(); sl.addRange(r);
  }
  /** The [text node, offset] at character position pos in the text being typed (or null past the end). */
  function pointAt(host, pos) {
    let left = pos, hit = null, first = true;
    const walk = n => {
      if (hit) return;
      if (n.nodeType === 3) {
        const len = n.data.replace(ZW, "").length;
        // At the end of words that end with a new line: the cursor goes after it (into the next bit).
        if (left < len || (left === len && !/\n$/.test(n.data))) hit = [n, /​/.test(n.data) ? 0 : left]; else left -= len;
        return;
      }
      n.childNodes.forEach(walk);
    };
    for (const c of host.childNodes) {
      if (hit) break;
      if (c.nodeType === 1 && c.classList.contains("so-line")) { if (!first) left -= 1; first = false; }
      walk(c);
    }
    return hit ? [hit[0], Math.min(hit[1], hit[0].data.length)] : null;
  }
  /** The selection inside the text being typed, as character positions [start, end] (or null). */
  function typedSel() {
    const sl = getSelection(), host = editing && editing.node;
    if (!host || !sl || !sl.rangeCount || !host.contains(sl.anchorNode) || !host.contains(sl.focusNode)) return null;
    const m = typedModel(host, [[sl.anchorNode, sl.anchorOffset], [sl.focusNode, sl.focusOffset]]);
    if (m.at[0] < 0 || m.at[1] < 0) return null;
    return [Math.min(m.at[0], m.at[1]), Math.max(m.at[0], m.at[1])];
  }
  /** After the words changed: store them, keep each part on its words, redraw with the looks, cursor back in place. */
  function typingChanged(text, caret) {
    const { b } = editing, old = b.text;
    b.text = text.slice(0, 600);
    remapSpacing(b, old, b.text);
    drawTyping();
    placeCaret(editing.node, Math.min(caret, b.text.length));
    // The text box in the side panel follows along.
    if (textBox && textBox.isConnected && textBox.dataset.i === String(editing.i)) textBox.value = b.text;
    dirty = true; saveBtn.textContent = "Save changes";
  }
  let composing = false;
  function onTypingInput() {
    if (!editing || composing) return;
    const sl = getSelection(), host = editing.node;
    const m = typedModel(host, [sl && sl.rangeCount && host.contains(sl.focusNode) ? [sl.focusNode, sl.focusOffset] : null]);
    typingChanged(m.text, m.at[0] >= 0 ? m.at[0] : m.text.length);
  }
  function finishTyping(cancel) {
    if (!editing) return;
    const editing0 = editing, { b, node, before, i } = editing;
    editing = null;
    node.contentEditable = "false"; node.removeAttribute("contenteditable");
    node.classList.remove("ed-typing"); frame.classList.remove("typing");
    setTimeout(drawTStyle, 0);
    const sl = getSelection(); if (sl && node.contains(sl.anchorNode)) sl.removeAllRanges();
    if (cancel) { b.text = before; JSON.parse(editing0.parts).forEach((v, k) => { b[TYPE_PARTS[k]] = v; }); }
    if (!b.text.trim()) {
      // No words left: the text is removed (Undo brings it back).
      L.text.blocks.splice(L.text.blocks.indexOf(b), 1); sel = null; change(); select(null);
      toast("Empty text removed. Undo brings it back.");
      return;
    }
    if (b.text !== before) change(); else refresh();
    // Typing ended because a toolbar control was picked (e.g. a colour for the highlighted words): keep that control.
    drawSide(); if (!toolbar.contains(document.activeElement)) drawToolbar();
    void i;
  }
  preview.addEventListener("input", e => { if (editing && editing.node.contains(e.target)) onTypingInput(); });
  // Typing with an input method (accents, Asian languages…): redraw once the letters are chosen.
  preview.addEventListener("compositionstart", () => { composing = true; });
  preview.addEventListener("compositionend", () => { composing = false; if (editing) onTypingInput(); });
  preview.addEventListener("keydown", e => {
    if (!editing || e.target !== editing.node) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finishTyping(true); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishTyping(); }
    else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      const r = typedSel(), t = editing.b.text;
      if (!r || t.length >= 600) return;
      typingChanged(t.slice(0, r[0]) + "\n" + t.slice(r[1]), r[0] + 1);
    }
    else if (!e.ctrlKey && !e.metaKey && editing.node.innerText.length >= 600 && e.key.length === 1) e.preventDefault();
  });
  // Pasting: only the words, never formatting.
  preview.addEventListener("paste", e => {
    if (!editing || e.target !== editing.node && !editing.node.contains(e.target)) return;
    e.preventDefault();
    const t = (e.clipboardData || window.clipboardData).getData("text/plain") || "";
    document.execCommand("insertText", false, t.replace(/\r/g, ""));
  });
  preview.addEventListener("focusout", e => { if (editing && e.target === editing.node) setTimeout(() => { if (editing && document.activeElement !== editing.node) finishTyping(); }, 0); });
  // ---------- rulers, guide lines, margins, columns & rows, snapping ----------
  // Only in the designer: the TV never shows them. Positions are in % of the screen; the rulers and the
  // "Margins & columns" window show pixels of the TV picture (1920 × 1080, or 1080 × 1920 when turned).
  const G = L.guides = Object.assign({ rulers: true, show: true, snap: true, v: [], h: [], m: [0, 0, 0, 0], cols: 1, rows: 1, gap: 0 }, L.guides || {});
  const DW = isWall ? s.cols * 1920 : portrait ? 1080 : 1920, DH = isWall ? s.rows * 1080 : portrait ? 1920 : 1080;
  const r2 = v => Math.round(v * 100) / 100;
  const toPx = (p, ax) => Math.round(p * (ax === "x" ? DW : DH) / 100);
  const toPct = (px, ax) => px * 100 / (ax === "x" ? DW : DH);
  const gLayer = h("div", { class: "ed-guides" }), snapLayer = h("div", { class: "ed-snaps" });
  preview.append(gLayer, snapLayer);
  const rulerTop = h("div", { class: "ed-ruler top", title: "Tap to add an up-and-down guide line here. Drag down from it for a sideways line." });
  const rulerLeft = h("div", { class: "ed-ruler left", title: "Tap to add a sideways guide line here. Drag right from it for an up-and-down line." });
  const canvas = h("div", { class: "ed-canvas" + (portrait ? " portrait" : "") }, h("div", { class: "ed-ruler-corner" }), rulerTop, rulerLeft, preview);
  /** Width / height of the preview (a wall's preview includes the gaps between its TVs). */
  const ratio = () => { const r = preview.getBoundingClientRect(); return r.height ? r.width / r.height : DW / DH; };
  /** The columns × rows boxes inside the margins, in % of the screen: [{ x, y, w, h }]. */
  function cells() {
    const [mt, mr, mb, ml] = G.m, gy = G.gap * ratio();
    const cw = (100 - ml - mr - G.gap * (G.cols - 1)) / G.cols, ch = (100 - mt - mb - gy * (G.rows - 1)) / G.rows;
    const out = [];
    for (let r = 0; r < G.rows; r++) for (let c = 0; c < G.cols; c++) out.push({ x: ml + c * (cw + G.gap), y: mt + r * (ch + gy), w: cw, h: ch });
    return out;
  }
  const hasLayout = () => G.m.some(Boolean) || G.cols > 1 || G.rows > 1;
  /** Lines something can snap to along x or y (in %): screen edges and middle, margins, columns / rows, guides, other items. */
  function targets(ax, skip) {
    const out = [0, 50, 100];
    if (G.show) {
      if (hasLayout()) cells().forEach(c => ax === "x" ? out.push(c.x, c.x + c.w, c.x + c.w / 2) : out.push(c.y, c.y + c.h, c.y + c.h / 2));
      out.push(...(ax === "x" ? G.v : G.h));
    }
    const box = pvOverlay.getBoundingClientRect();
    if (box.width) blockNodes.forEach((n, i) => {
      const b = L.text.blocks[i];
      if (!n || !b || (skip && skip.has(b)) || b.locked) return;
      const r = rectOf(n);
      if (!r || !r.width) return;
      if (ax === "x") { const a = (r.left - box.left) / box.width * 100, z = (r.right - box.left) / box.width * 100; out.push(a, z, (a + z) / 2); }
      else { const a = (r.top - box.top) / box.height * 100, z = (r.bottom - box.top) / box.height * 100; out.push(a, z, (a + z) / 2); }
    });
    return out;
  }
  /** The nearest target to any of the given edges, if close enough (about 6 pixels on the screen): { d, t } or null. */
  function nearest(edges, list, thr) {
    let best = null;
    edges.forEach(e => list.forEach(t => { const d = t - e; if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, t }; }));
    return best;
  }
  function showSnaps(xs, ys) {
    snapLayer.replaceChildren(...xs.map(x => h("div", { class: "ed-snap v", style: "left:" + x + "%" })), ...ys.map(y => h("div", { class: "ed-snap h", style: "top:" + y + "%" })));
  }
  /**
   * While dragging items: pulls their left / middle / right and top / middle / bottom onto nearby lines.
   * movers: [{ b, x0, y0, w, h }] in %; returns the adjusted move. Hold Alt to place freely.
   */
  function snapMove(movers, ddx, ddy, ev) {
    if (!G.snap || ev.altKey) { showSnaps([], []); return [ddx, ddy]; }
    const box = pvOverlay.getBoundingClientRect(), skip = new Set(movers.map(m => m.b));
    const x1 = Math.min(...movers.map(m => m.x0)) + ddx, x2 = Math.max(...movers.map(m => m.x0 + m.w)) + ddx;
    const y1 = Math.min(...movers.map(m => m.y0)) + ddy, y2 = Math.max(...movers.map(m => m.y0 + m.h)) + ddy;
    const bx = nearest([x1, (x1 + x2) / 2, x2], targets("x", skip), 6 / box.width * 100);
    const by = nearest([y1, (y1 + y2) / 2, y2], targets("y", skip), 6 / box.height * 100);
    showSnaps(bx ? [bx.t] : [], by ? [by.t] : []);
    return [ddx + (bx ? bx.d : 0), ddy + (by ? by.d : 0)];
  }
  const gLabel = (txt, ax, p) => h("span", { class: "ed-glabel " + ax, style: (ax === "v" ? "left:" : "top:") + p + "%" }, txt);
  function drawGuides(active) {
    canvas.classList.toggle("rulers-on", !!G.rulers && !SIMPLE);
    gLayer.hidden = !G.show || SIMPLE;
    const kids = [];
    if (hasLayout()) {
      const [mt, mr, mb, ml] = G.m;
      if (G.m.some(Boolean)) kids.push(h("div", { class: "ed-margin", style: "left:" + ml + "%;top:" + mt + "%;right:" + mr + "%;bottom:" + mb + "%" }));
      if (G.cols > 1 || G.rows > 1) cells().forEach(c => kids.push(h("div", { class: "ed-cell", style: "left:" + c.x + "%;top:" + c.y + "%;width:" + c.w + "%;height:" + c.h + "%" })));
    }
    ["v", "h"].forEach(ax => G[ax].forEach((p, i) => {
      const on = active && active.ax === ax && active.i === i;
      kids.push(h("div", { class: "ed-guide " + ax + (on ? " on" + (active.gone ? " gone" : "") : ""), style: (ax === "v" ? "left:" : "top:") + p + "%",
        title: "Drag to move. Drag it off the screen (or double-click it) to remove it.",
        onpointerdown: e => guideDrag(e, ax, i), ondblclick: () => { G[ax].splice(i, 1); guidesChanged(); } }));
      if (on) kids.push(gLabel(active.gone ? "✕" : toPx(p, ax === "v" ? "x" : "y") + " px", ax, p));
    }));
    gLayer.replaceChildren(...kids);
    drawRulers();
  }
  /** Ruler marks in TV pixels, with a number every 50 / 100 / 200… pixels depending on how big the preview is. */
  function drawRulers() {
    if (!G.rulers || SIMPLE) return;
    const pv = preview.getBoundingClientRect();
    [[rulerTop, "x", pv.width], [rulerLeft, "y", pv.height]].forEach(([el, ax, len]) => {
      if (!len) return;
      const full = ax === "x" ? DW : DH, scale = len / full;
      const step = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find(v => v * scale >= 46) || 5000;
      const kids = [];
      for (let p = 0; p <= full; p += step / 5) {
        const at = p / full * 100, big = Math.round(p) % step === 0;
        kids.push(h("span", { class: "ed-tick" + (big ? " big" : ""), style: (ax === "x" ? "left:" : "top:") + at + "%" }));
        // (no number right at the end, where it would be cut off)
        if (big && (full - p) * scale > 24) kids.push(h("span", { class: "ed-num", style: (ax === "x" ? "left:" : "top:") + at + "%" }, String(Math.round(p))));
      }
      // The margins on the ruler (shaded), so they line up with the numbers.
      if (G.show && G.m.some(Boolean)) {
        const [mt, mr, mb, ml] = G.m, a = ax === "x" ? ml : mt, z = ax === "x" ? mr : mb;
        if (a) kids.unshift(h("span", { class: "ed-rmargin", style: ax === "x" ? "left:0;width:" + a + "%" : "top:0;height:" + a + "%" }));
        if (z) kids.unshift(h("span", { class: "ed-rmargin", style: ax === "x" ? "right:0;width:" + z + "%" : "bottom:0;height:" + z + "%" }));
      }
      el.replaceChildren(...kids);
    });
  }
  new ResizeObserver(() => { drawRulers(); placeCrop(); if (V2 && typeof placeFrame === "function") placeFrame(); }).observe(preview);
  /** A guide changed: the design has unsaved changes. */
  function guidesChanged() { dirty = true; saveBtn.textContent = "Save changes"; drawGuides(); drawGBar(); }
  /** Move a guide (or a new one coming from a ruler). Off the screen = removed. Snaps to items, margins and the middle. */
  function guideDrag(e, ax, i, fresh) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    const pv = preview.getBoundingClientRect();
    const at = ev => ax === "v" ? (ev.clientX - pv.left) / pv.width * 100 : (ev.clientY - pv.top) / pv.height * 100;
    const off = ev => ax === "v" ? ev.clientX < pv.left - 2 || ev.clientX > pv.right + 2 : ev.clientY < pv.top - 2 || ev.clientY > pv.bottom + 2;
    let gone = !!fresh;
    const mv = ev => {
      let p = clampN(at(ev), 0, 100);
      if (G.snap && !ev.altKey) { const n = nearest([p], targets(ax === "v" ? "x" : "y"), 6 / (ax === "v" ? pv.width : pv.height) * 100); if (n) p = n.t; }
      G[ax][i] = r2(p); gone = off(ev);
      drawGuides({ ax, i, gone });
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (gone) G[ax].splice(i, 1);
      guidesChanged();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
    drawGuides({ ax, i, gone });
  }
  /** Ruler: a tap adds a guide at that spot (top ruler: up-and-down line); dragging out of it brings the other kind. */
  function rulerDown(e, which) {
    e.preventDefault(); e.stopPropagation();
    G.show = true;
    const sx = e.clientX, sy = e.clientY, pv = preview.getBoundingClientRect();
    const mv = ev => {
      if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 5) return;
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      const ax = which === "top" ? "h" : "v";
      G[ax].push(0);
      guideDrag(ev, ax, G[ax].length - 1, true);
    };
    const up = ev => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (which === "top") G.v.push(r2(clampN((ev.clientX - pv.left) / pv.width * 100, 0, 100)));
      else G.h.push(r2(clampN((ev.clientY - pv.top) / pv.height * 100, 0, 100)));
      guidesChanged();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  rulerTop.addEventListener("pointerdown", e => rulerDown(e, "top"));
  rulerLeft.addEventListener("pointerdown", e => rulerDown(e, "left"));

  /** Where the selected items are now, in % of the screen. */
  function selRects() {
    const box = pvOverlay.getBoundingClientRect();
    return selectedBlocks().filter(b => !b.pin && !b.locked).map(b => {
      const n = blockNodes[L.text.blocks.indexOf(b)], r = rectOf(n);
      return r && r.width ? { b, n, x: (r.left - box.left) / box.width * 100, y: (r.top - box.top) / box.height * 100, w: r.width / box.width * 100, h: r.height / box.height * 100 } : null;
    }).filter(Boolean);
  }
  function placeAt(it, x, y) {
    it.b.x = Math.round(x * 100) / 100; it.b.y = Math.round(y * 100) / 100;
    it.n.className = it.n.className.replace(/\bso-pos-\S+/, "").trim();
    it.n.classList.add("so-free");
    Object.assign(it.n.style, { left: it.b.x + "%", top: it.b.y + "%", right: "auto", bottom: "auto", transform: tfOf(it.b), transformOrigin: "0 0" });
  }
  /**
   * Line up the selected items. One item (or a locked group): inside the column / row box it sits in (or the margins,
   * or the whole screen). Several: with each other. "hspace" / "vspace": the same space between 3 or more.
   */
  function alignSel(how) {
    const rs = selRects();
    if (!rs.length) { toast(selectedBlocks().some(b => b.pin) ? "It's locked in place. Unlock its position first." : "Tap a text, picture or shape first (or several, holding Shift)."); return; }
    const U = { x: Math.min(...rs.map(r => r.x)), y: Math.min(...rs.map(r => r.y)) };
    U.w = Math.max(...rs.map(r => r.x + r.w)) - U.x; U.h = Math.max(...rs.map(r => r.y + r.h)) - U.y;
    const together = rs.length === 1 || rs.every(r => r.b.grp && r.b.grp === rs[0].b.grp);
    if (how === "hspace" || how === "vspace") {
      if (rs.length < 3) { toast("Select 3 or more items to space them evenly."); return; }
      const X = how === "hspace", key = X ? "x" : "y", sz = X ? "w" : "h";
      const list = rs.slice().sort((a, c) => a[key] - c[key]), total = list.reduce((a, r) => a + r[sz], 0);
      const gap = ((X ? U.w : U.h) - total) / (list.length - 1);
      let at = X ? U.x : U.y;
      list.forEach(r => { placeAt(r, X ? at : r.x, X ? r.y : at); at += r[sz] + gap; });
    } else if (together) {
      // The box it's in: the column / row box under its middle, else the margins, else the screen.
      const mx = U.x + U.w / 2, my = U.y + U.h / 2;
      const area = (G.show && hasLayout() && cells().find(c => mx >= c.x && mx <= c.x + c.w && my >= c.y && my <= c.y + c.h)) || { x: 0, y: 0, w: 100, h: 100 };
      const dx = how === "left" ? area.x - U.x : how === "center" ? area.x + (area.w - U.w) / 2 - U.x : how === "right" ? area.x + area.w - U.w - U.x : 0;
      const dy = how === "top" ? area.y - U.y : how === "middle" ? area.y + (area.h - U.h) / 2 - U.y : how === "bottom" ? area.y + area.h - U.h - U.y : 0;
      rs.forEach(r => placeAt(r, r.x + dx, r.y + dy));
    } else {
      rs.forEach(r => placeAt(r,
        how === "left" ? U.x : how === "center" ? U.x + (U.w - r.w) / 2 : how === "right" ? U.x + U.w - r.w : r.x,
        how === "top" ? U.y : how === "middle" ? U.y + (U.h - r.h) / 2 : how === "bottom" ? U.y + U.h - r.h : r.y));
    }
    change(); drawToolbar();
  }
  /** Arrow keys: move the selected items 1 TV pixel (10 with Shift). */
  function nudge(dxPx, dyPx) {
    const rs = selRects();
    if (!rs.length) return;
    rs.forEach(r => placeAt(r, r.x + toPct(dxPx, "x"), r.y + toPct(dyPx, "y")));
    change(); drawToolbar();
  }

  /** Margins, columns and rows: typed in TV pixels, or filled in automatically. Changes show on the design as you type. */
  async function layoutDialog() {
    const before = JSON.stringify(G);
    const num = (max, oninput) => h("input", { type: "number", min: 0, max, step: 1, inputmode: "numeric", oninput });
    const same = h("input", { type: "checkbox" });
    const mIn = { t: null, r: null, b: null, l: null };
    const AX = { t: "y", r: "x", b: "y", l: "x" }, IDX = { t: 0, r: 1, b: 2, l: 3 };
    Object.keys(mIn).forEach(k => {
      mIn[k] = num(AX[k] === "x" ? Math.round(DW * 0.45) : Math.round(DH * 0.45), () => {
        if (same.checked) Object.keys(mIn).forEach(o => { if (o !== k) mIn[o].value = mIn[k].value; });
        read();
      });
    });
    const colsIn = h("input", { type: "number", min: 1, max: 24, step: 1, inputmode: "numeric", oninput: () => read() });
    const rowsIn = h("input", { type: "number", min: 1, max: 24, step: 1, inputmode: "numeric", oninput: () => read() });
    const gapIn = num(Math.round(DW * 0.2), () => read());
    const fill = () => {
      Object.keys(mIn).forEach(k => { mIn[k].value = toPx(G.m[IDX[k]], AX[k]); });
      colsIn.value = G.cols; rowsIn.value = G.rows; gapIn.value = toPx(G.gap, "x");
      same.checked = new Set(Object.keys(mIn).map(k => mIn[k].value)).size === 1;
    };
    const read = () => {
      G.m = ["t", "r", "b", "l"].map(k => r2(clampN(toPct(Number(mIn[k].value) || 0, AX[k]), 0, 45)));
      G.cols = clampN(Math.round(Number(colsIn.value) || 1), 1, 24);
      G.rows = clampN(Math.round(Number(rowsIn.value) || 1), 1, 24);
      G.gap = r2(clampN(toPct(Number(gapIn.value) || 0, "x"), 0, 20));
      G.show = true; drawGuides();
    };
    const set = patch => { Object.assign(G, patch); G.show = true; fill(); drawGuides(); };
    // Automatic choices.
    const safe = () => set({ m: [5, 5, 5, 5] });
    const fit = () => {
      const box = pvOverlay.getBoundingClientRect();
      const rs = blockNodes.map((n, i) => (n && !L.text.blocks[i].locked ? rectOf(n) : null)).filter(r => r && r.width);
      if (!rs.length || !box.width) { toast("Add some text or pictures first."); return; }
      const l = (Math.min(...rs.map(r => r.left)) - box.left) / box.width * 100, t = (Math.min(...rs.map(r => r.top)) - box.top) / box.height * 100;
      const rr = (box.right - Math.max(...rs.map(r => r.right))) / box.width * 100, bb = (box.bottom - Math.max(...rs.map(r => r.bottom))) / box.height * 100;
      set({ m: [t, rr, bb, l].map(v => r2(clampN(v, 0, 45))) });
    };
    const cols = n => set({ cols: n, gap: n > 1 && !G.gap ? 1.5 : G.gap });
    const rows = n => set({ rows: n, gap: n > 1 && !G.gap ? 1.5 : G.gap });
    // By hand, line by line: every margin / column / row edge becomes a guide line you can drag on its own.
    const toGuides = () => {
      if (!hasLayout()) { toast("Set margins, columns or rows first."); return; }
      const xs = new Set(G.v.map(r2)), ys = new Set(G.h.map(r2));
      cells().forEach(c => { [c.x, c.x + c.w].forEach(v => xs.add(r2(v))); [c.y, c.y + c.h].forEach(v => ys.add(r2(v))); });
      set({ v: [...xs].filter(v => v > 0 && v < 100), h: [...ys].filter(v => v > 0 && v < 100), m: [0, 0, 0, 0], cols: 1, rows: 1, gap: 0 });
      toast("Done: each line is now a guide. Drag any of them on the design.");
    };
    const chip = (txt, fn, title) => h("button", { type: "button", class: "small", title, onclick: fn }, txt);
    fill();
    const body = h("div", { class: "layout-dlg" },
      h("p", { class: "small muted" }, "In pixels of the TV picture (" + DW + " × " + DH + "). The design shows the changes as you type. Snap pulls items onto these lines."),
      h("h3", { class: "form-sub" }, "Margins"),
      h("div", { class: "chips" },
        chip("📺 TV safe area", safe, "5% on every side: some TVs cut off the edges of the picture"),
        chip("🎯 Fit my items", fit, "Margins that go around everything already on the design"),
        chip("No margins", () => set({ m: [0, 0, 0, 0] }))),
      h("div", { class: "grid two" }, field("Top", mIn.t), field("Bottom", mIn.b), field("Left", mIn.l), field("Right", mIn.r)),
      h("label", { class: "check-row" }, same, "Same on all sides"),
      h("h3", { class: "form-sub" }, "Columns and rows"),
      h("div", { class: "chips" }, h("span", { class: "small muted" }, "Columns:"), [1, 2, 3, 4, 6, 12].map(n => chip(String(n), () => cols(n), n + (n === 1 ? " column" : " columns") + " of the same width"))),
      h("div", { class: "chips" }, h("span", { class: "small muted" }, "Rows:"), [1, 2, 3, 4].map(n => chip(String(n), () => rows(n), n + (n === 1 ? " row" : " rows") + " of the same height"))),
      h("div", { class: "grid two" }, field("Columns", colsIn), field("Rows", rowsIn), field("Space between (pixels)", gapIn)),
      h("p", { class: "small muted" }, "Columns and rows are always the same size. To place each line yourself:"),
      chip("✋ Turn into guide lines I can move", toGuides, "Each margin, column and row edge becomes a guide line you can drag one by one"));
    const ok = await dialog("Margins, columns & rows", body, { submit: "Done" });
    if (!ok) { Object.assign(G, JSON.parse(before)); drawGuides(); drawGBar(); return; }
    if (JSON.stringify(G) !== before) guidesChanged();
  }

  // ---------- more room (hide parts of the page) and zoom — only on this design page ----------
  const HIDE_KEY = "edHide", HIDE_PARTS = [["nav", "Left menu"], ["side", "Tools panel"], ["tool", "Item toolbar"], ["tl", "Timeline"]];
  let hide = {};
  try { if (!SIMPLE && !V2) hide = JSON.parse(localStorage.getItem(HIDE_KEY) || "{}") || {}; } catch (_) { hide = {}; }
  const allHidden = () => HIDE_PARTS.every(([k]) => hide[k]);
  function applyHide() {
    if (V2) { drawGBar(); return; } // the new layout has full screen instead
    const root = document.documentElement, ed = preview.closest(".ed");
    root.classList.toggle("ed-hide-nav", !!hide.nav);
    root.classList.toggle("ed-roomy", HIDE_PARTS.some(([k]) => hide[k]));
    if (ed) ["side", "tool", "tl"].forEach(k => ed.classList.toggle("hide-" + k, !!hide[k]));
    if (!SIMPLE) try { localStorage.setItem(HIDE_KEY, JSON.stringify(hide)); } catch (_) { /* not remembered */ }
    drawGBar();
  }
  const toggleAll = () => { if (V2) return setFull(!full); if (SIMPLE) return; const on = !allHidden(); HIDE_PARTS.forEach(([k]) => { hide[k] = on; }); applyHide(); };
  function spaceMenu(btn) {
    closeMenu();
    const row = (k, label) => h("label", { class: "ctx-item ctx-check" },
      h("input", { type: "checkbox", checked: !!hide[k], onchange: e => { hide[k] = e.target.checked; applyHide(); } }), h("span", { class: "ctx-label" }, label));
    ctxMenu = h("div", { class: "ctx-menu", role: "menu" },
      h("div", { class: "ctx-title" }, "Hide to make the design bigger:"),
      HIDE_PARTS.map(([k, l]) => row(k, l)),
      h("hr"),
      h("button", { type: "button", class: "ctx-item", onclick: () => { toggleAll(); closeMenu(); } },
        h("span", { class: "ctx-ic", "aria-hidden": "true" }, "⛶"), h("span", { class: "ctx-label" }, allHidden() ? "Show everything" : "Hide everything"), h("kbd", {}, "F")));
    document.body.append(ctxMenu);
    const r = btn.getBoundingClientRect(), m = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.max(6, Math.min(r.left, innerWidth - m.width - 6)) + "px";
    ctxMenu.style.top = (r.bottom + m.height + 4 > innerHeight ? Math.max(6, r.top - m.height - 4) : r.bottom + 4) + "px";
  }

  // Zoom: Ctrl + mouse wheel (or a touchpad pinch) zooms only the design, never the page. 25 % to 400 %.
  let zoom = 1;
  const zoomBox = h("div", { class: "ed-zoom" }, canvas);

  // ---------- drag a box to select several ----------
  // Press on an empty part of the design (or on a pinned background) and drag: everything the box touches (even partly)
  // gets selected, ready for "🔒 Group". Mouse: just drag. Touch: hold still a moment first (a quick swipe still scrolls).
  // Shift / Ctrl adds to what is already selected.
  const marquee = h("div", { class: "ed-marquee", hidden: true });
  zoomBox.append(marquee);
  let boxSel = null;
  const BOX_SKIP = ".ed-frame, .ed-ruler, .ed-ruler-corner, .ed-guide, .ed-chip, .ed-q, .ed-h, .ed-rot";
  zoomBox.addEventListener("pointerdown", e => {
    if (e.button !== 0 || editing || boxSel) return;
    const t = e.target;
    if (!preview.contains(t) || t.closest(BOX_SKIP)) return;
    const node = t.closest(".so-text");
    // A background (fills most of the screen) that isn't selected: the box can start on it.
    // Tap it without dragging to select it; once selected, dragging it moves it as before.
    const bi = node ? blockNodes.indexOf(node) : -1;
    const onBack = bi >= 0 && !node.classList.contains("ed-pinned") && isBackdrop(node) && !isSelB(bi);
    if (node && !node.classList.contains("ed-pinned") && !onBack) return;
    if (onBack) { e.stopPropagation(); e.preventDefault(); unfocus(); }
    const touch = e.pointerType !== "mouse";
    boxSel = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, active: false, touch,
      add: e.shiftKey || e.ctrlKey || e.metaKey || multiMode, prev: selectedBlocks(), tapOn: onBack ? bi : -1, timer: 0 };
    if (touch) boxSel.timer = setTimeout(() => { if (boxSel) { boxOn(); if (navigator.vibrate) navigator.vibrate(15); } }, 350);
    window.addEventListener("pointermove", boxMove);
    window.addEventListener("pointerup", boxEnd);
    window.addEventListener("pointercancel", boxEnd);
  }, true);
  // Once the box is showing, a finger drag draws it instead of scrolling the page.
  zoomBox.addEventListener("touchmove", e => { if (boxSel && boxSel.active) e.preventDefault(); }, { passive: false });
  zoomBox.addEventListener("contextmenu", e => { if (boxSel) e.preventDefault(); });
  function boxOn() {
    boxSel.active = true;
    document.body.classList.add("ed-boxing");
    marquee.hidden = false;
    drawBox();
  }
  function drawBox() {
    const z = zoomBox.getBoundingClientRect();
    const l = Math.min(boxSel.sx, boxSel.x), tp = Math.min(boxSel.sy, boxSel.y);
    Object.assign(marquee.style, { left: (l - z.left + zoomBox.scrollLeft) + "px", top: (tp - z.top + zoomBox.scrollTop) + "px",
      width: Math.abs(boxSel.x - boxSel.sx) + "px", height: Math.abs(boxSel.y - boxSel.sy) + "px" });
  }
  function boxMove(ev) {
    if (!boxSel || ev.pointerId !== boxSel.id) return;
    boxSel.x = ev.clientX; boxSel.y = ev.clientY;
    const far = Math.abs(ev.clientX - boxSel.sx) + Math.abs(ev.clientY - boxSel.sy);
    if (!boxSel.active) {
      // Touch: moving before the hold is up means scrolling, not a box.
      if (boxSel.touch) { if (far > 10) boxStop(); return; }
      if (far < 6) return;
      boxOn();
    }
    ev.preventDefault();
    drawBox();
  }
  function boxStop() {
    if (!boxSel) return;
    clearTimeout(boxSel.timer);
    window.removeEventListener("pointermove", boxMove);
    window.removeEventListener("pointerup", boxEnd);
    window.removeEventListener("pointercancel", boxEnd);
    document.body.classList.remove("ed-boxing");
    marquee.hidden = true;
    boxSel = null;
  }
  /** A picture / shape / text box covering 60 % or more of the screen counts as a background. */
  function isBackdrop(n) {
    const pr = preview.getBoundingClientRect(), r = n.getBoundingClientRect(), A = pr.width * pr.height;
    const w = Math.min(r.right, pr.right) - Math.max(r.left, pr.left), hh = Math.min(r.bottom, pr.bottom) - Math.max(r.top, pr.top);
    return A > 0 && w > 0 && hh > 0 && w * hh >= A * 0.6;
  }
  function boxEnd(ev) {
    if (!boxSel || ev.pointerId !== boxSel.id) return;
    const b = boxSel;
    boxStop();
    if (!b.active && b.tapOn >= 0 && ev.type !== "pointercancel") { keepStill(); select({ type: "block", i: b.tapOn }, false, b.add); return; }
    if (!b.active || ev.type === "pointercancel") return;
    const x1 = Math.min(b.sx, b.x), x2 = Math.max(b.sx, b.x), y1 = Math.min(b.sy, b.y), y2 = Math.max(b.sy, b.y);
    // Backgrounds are never picked up by the box, so grouping the things on top doesn't drag the background along.
    // (Shift + click still adds one on purpose.)
    const picked = L.text.blocks.filter((x, i) => {
      const n = blockNodes[i];
      if (!n || x.pin || sceneLockedB(x) || getComputedStyle(n).visibility === "hidden") return false;
      const r = n.getBoundingClientRect();
      if (isBackdrop(n)) return false;
      return r.width > 0 && r.right > x1 && r.left < x2 && r.bottom > y1 && r.top < y2;
    });
    selectMany(picked, b.add ? b.prev : []);
  }
  /** Select all of these at once (locked groups come along whole), plus the ones in keep. */
  function selectMany(list, keep) {
    const set = new Set(keep);
    list.forEach(x => grpOf(x).forEach(y => set.add(y)));
    const all = L.text.blocks.filter(x => set.has(x));
    if (!all.length) { select(null); return; }
    select({ type: "block", i: L.text.blocks.indexOf(all[all.length - 1]) }, true);
    if (all.length > 1) {
      multi = set;
      blockNodes.forEach((n, i) => n && n.classList.toggle("ed-selected", isSelB(i)));
      placeFrame(); drawToolbar();
      const one = all[0].grp && all.every(x => x.grp === all[0].grp);
      if (!one) toast(all.length + " selected. Tap 🔒 Group to keep them together.");
    }
    drawTimeline();
  }
  const zoomLbl = h("button", { type: "button", class: "small zoom-lbl", title: "Back to 100% (Ctrl + mouse wheel zooms the design)", onclick: () => setZoom(1) }, "100%");
  const zoomLbl2 = h("button", { type: "button", class: "small", title: "Back to 100%", "aria-label": "Back to 100%", onclick: () => setZoom(1) }, "100%");
  const zoomChip = h("div", { class: "ed-zoomchip" },
    h("button", { type: "button", class: "small", title: "Zoom out", "aria-label": "Zoom out", onclick: () => setZoom(zoom / 1.25) }, "−"), zoomLbl2,
    h("button", { type: "button", class: "small", title: "Zoom in", "aria-label": "Zoom in", onclick: () => setZoom(zoom * 1.25) }, "+"));
  function sizeCanvas() {
    canvas.style.width = zoom === 1 ? "" : "calc(" + ((portrait && !V2 ? 56.25 : 100) * zoom) + "% + " + (G.rulers ? 20 : 0) + "px)";
    zoomBox.classList.toggle("zoomed", zoom > 1);
    zoomLbl.textContent = zoomLbl2.textContent = Math.round(zoom * 100) + "%";
  }
  function setZoom(z, cx, cy) {
    z = clampN(z, 0.25, 4);
    if (Math.abs(z - zoom) < 0.001) return;
    const sr = zoomBox.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
    // Zoom around the pointer (or the middle of what's showing): that spot stays where it is.
    if (cx == null) { cx = sr.left + sr.width / 2; cy = Math.max(sr.top, 0) + (Math.min(sr.bottom, innerHeight) - Math.max(sr.top, 0)) / 2; }
    const fx = (cx - cr.left) / cr.width, fy = (cy - cr.top) / cr.height;
    zoom = z;
    sizeCanvas();
    const nr = canvas.getBoundingClientRect();
    zoomBox.scrollLeft += nr.left + fx * nr.width - cx;
    zoomBox.scrollTop += nr.top + fy * nr.height - cy;
    closeMenu();
  }
  const onWheel = e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const over = zoomBox.contains(e.target);
    setZoom(zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.04 : 0.0015)), over ? e.clientX : null, over ? e.clientY : null);
  };
  window.addEventListener("wheel", onWheel, { passive: false });

  // The bar above the design: show / hide helpers, margins & columns, and lining up the selected items.
  const gBar = h("div", { class: "guide-bar" });
  const PIN_KEY = "sg-ed-pin";
  let pinStage = true;
  try { pinStage = localStorage.getItem(PIN_KEY) !== "0"; } catch (_) {}
  // The phone menu bar stays at the top; the pinned design sits just under it (the side menu on computers does not count).
  const setNavH = () => { const n = document.querySelector(".layout > .nav"); const st = n && getComputedStyle(n).position === "sticky" && n.offsetWidth > innerWidth / 2; document.documentElement.style.setProperty("--navh", (st ? n.offsetHeight : 0) + "px"); };
  function drawGBar() {
    const tog = (txt, key, title) => h("button", { type: "button", class: "small" + (G[key] ? " on" : ""), "aria-pressed": G[key] ? "true" : "false", title,
      onclick: () => { G[key] = !G[key]; drawGuides(); drawGBar(); } }, txt);
    const al = (txt, how, title) => h("button", { type: "button", class: "small icon-btn", title, "aria-label": title, onclick: () => alignSel(how) }, txt);
    sizeCanvas();
    const zb = (txt, label, fn) => h("button", { type: "button", class: "small icon-btn", title: label, "aria-label": label, onclick: fn }, txt);
    gBar.replaceChildren(
      // Keep the design stuck at the top while scrolling through the settings below it.
      h("button", { type: "button", class: "small gb-pin" + (pinStage ? " on" : ""), "aria-pressed": pinStage ? "true" : "false",
        title: "Keep the design on screen while you scroll down to the settings",
        onclick: () => { pinStage = !pinStage; try { localStorage.setItem(PIN_KEY, pinStage ? "1" : "0"); } catch (_) {} const ed = gBar.closest(".ed"); if (ed) ed.classList.toggle("pin-stage", pinStage); setNavH(); drawGBar(); } },
        pinStage ? "📌 Design stays in view" : "📌 Keep design in view"),
      editBtns,
      h("span", { class: "gb-group gb-zoom" }, zb("−", "Zoom out", () => setZoom(zoom / 1.25)), zoomLbl, zb("+", "Zoom in", () => setZoom(zoom * 1.25))),
      h("button", { type: "button", class: "small gb-room" + (HIDE_PARTS.some(([k]) => hide[k]) ? " on" : ""), "aria-haspopup": "menu",
        onclick: e => spaceMenu(e.currentTarget) }, "⛶ More room"),
      tog("📏 Rulers", "rulers", "Show rulers in TV pixels. Tap a ruler to add a guide line; drag from it to place one."),
      tog("▦ Guides", "show", "Show or hide guide lines, margins, columns and rows (they never show on the TV)"),
      tog("🧲 Snap", "snap", "Items and guide lines jump onto nearby edges, middles, margins, columns and guides. Hold Alt to place freely."),
      h("button", { type: "button", class: "small", onclick: layoutDialog }, "▤ Margins & columns"),
      // Always there (greyed out with no guides), so the design doesn't jump when the first guide is added.
      h("button", { type: "button", class: "small", disabled: !(G.v.length || G.h.length), onclick: () => { G.v = []; G.h = []; guidesChanged(); } }, "✕ Clear guides"),
      h("span", { class: "gb-group" },
        h("span", { class: "small muted" }, "Line up:"),
        al("⇤", "left", "Left edges"), al("↔", "center", "Middles, side to side"), al("⇥", "right", "Right edges"),
        al("⤒", "top", "Top edges"), al("↕", "middle", "Middles, up and down"), al("⤓", "bottom", "Bottom edges"),
        al("⋯", "hspace", "Same space between, side to side (3 or more)"), al("⋮", "vspace", "Same space between, up and down (3 or more)")));
  }
  drawGBar();

  // ---------- spacing (letter spacing sideways, line spacing up and down) ----------
  // For the whole text, or only the part highlighted in the "Selected text" box.
  let spacingOpen = false, textBox = null, curveOpen = false, gradOpen = false;
  // ---------- one option panel at a time, shown in place of the toolbar's buttons (the design keeps its size) ----------
  let panelFor = null;
  const PANEL_NAMES = { gradOpen: "🌈 Colour mix", olOpen: "🖍 Contour", depthOpen: "🧊 Depth", spacingOpen: "↔↕ Spacing & thickness", curveOpen: "◠ Curve" };
  const openPanel = () => gradOpen ? "gradOpen" : olOpen ? "olOpen" : depthOpen ? "depthOpen" : spacingOpen ? "spacingOpen" : curveOpen ? "curveOpen" : "";
  function closePanels() { gradOpen = olOpen = depthOpen = spacingOpen = curveOpen = false; }
  function togglePanel(k) {
    const was = openPanel() === k;
    closePanels();
    if (!was && k) {
      if (k === "gradOpen") gradOpen = true; else if (k === "olOpen") olOpen = true; else if (k === "depthOpen") depthOpen = true;
      else if (k === "spacingOpen") spacingOpen = true; else if (k === "curveOpen") curveOpen = true;
      panelFor = isSel("block") ? L.text.blocks[sel.i] : null;
    }
    drawToolbar();
  }
  /** The toolbar's items: with a panel open, only "← Back" and that panel (no rows of buttons above it). */
  function swapPanels(kids) {
    kids = kids.filter(k => k != null && k !== false);
    const isPanel = k => k.classList && (k.classList.contains("cv-panel") || k.classList.contains("sp-pop"));
    const cur = isSel("block") && !multi.size ? L.text.blocks[sel.i] : null;
    // Another item picked: its panels start closed.
    if (openPanel() && cur !== panelFor) { closePanels(); return kids.filter(k => !isPanel(k)); }
    const panels = kids.filter(isPanel);
    const ed = toolbar.closest(".ed");
    if (ed) ed.classList.remove("pcol-open");
    if (!panels.length) { toolbar.classList.remove("swapped"); return kids; }
    const head = h("div", { class: "tb-swap-head" },
      h("button", { type: "button", class: "small", title: V2 ? "Close" : "Back to all the tools", onclick: () => togglePanel("") }, V2 ? "✕ Close" : "← Back"),
      h("strong", { class: "small" }, PANEL_NAMES[openPanel()] || ""));
    // New layout on a wide screen: the panel opens in a column beside the design, which is limited by the screen's
    // height there, so it keeps its size; the toolbar's buttons stay as they were.
    if (V2 && ed && !sheet && matchMedia("(min-width: 901px)").matches) {
      panelCol.replaceChildren(head, ...panels);
      ed.classList.add("pcol-open");
      toolbar.classList.remove("swapped");
      return kids.filter(k => !isPanel(k));
    }
    toolbar.classList.add("swapped");
    return [head, ...panels];
  }
  // ---------- colour mix (gradient) for a text's letters or a shape's inside ----------
  function gradPanel(b) {
    const on = !!b.grad;
    const pick = g => { b.grad = g; if (b.kind === "shape" && !b.fillOpacity) b.fillOpacity = 100; change(); drawToolbar(); };
    return h("div", { class: "cv-panel" },
      h("div", { class: "cv-row" },
        h("button", { type: "button", class: "small" + (on ? "" : " on"), onclick: () => { if (on) { delete b.grad; change(); drawToolbar(); } } }, "■ One colour"),
        h("button", { type: "button", class: "small" + (on ? " on" : ""), onclick: () => { if (!on) pick(startGrad(b.kind === "text" ? b.color : b.fill)); } }, "🌈 Colour mix"),
        h("span", { class: "small muted" }, "Ready-made:"), gradSwatches(pick, b.grad)),
      on ? gradEditor(b.grad, () => change()) : null,
      on && b.kind === "text" ? h("p", { class: "small muted", style: "margin:0" }, "Parts of the text given their own colour keep it. Curved text gets the mix letter by letter.") : null);
  }
  // ---------- depth (shapes): b.dp how far it reaches out, b.da which way (degrees), b.dc its colour ("" = darker shade) ----------
  // ---------- contour round the letters (b.ol: thickness in em of the letters' size, b.olc: its colour) ----------
  let olOpen = false;
  const OL_SIZES = [["Off", 0], ["Thin", 0.03], ["Medium", 0.06], ["Thick", 0.1]];
  function outlinePanel(b, redraw) {
    redraw = redraw || drawToolbar;
    const ol = Number(b.ol) || 0, olc = String(b.olc || "#000000").toLowerCase();
    const val = h("strong", { class: "cv-val" }, ol ? Math.round(ol * 100) + "%" : "Off");
    const setOl = (v, again) => { v = Math.round(clampN(v, 0, 0.2) * 100) / 100; if (v) { b.ol = v; if (!b.olc) b.olc = "#000000"; } else delete b.ol; val.textContent = v ? Math.round(v * 100) + "%" : "Off"; change(); if (again) redraw(); };
    const setC = c => { b.olc = c; if (!b.ol) b.ol = 0.06; change(); redraw(); };
    return h("div", { class: "cv-panel ol-panel" },
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "🖍 Contour"),
        ...OL_SIZES.map(([l, v]) => h("button", { type: "button", class: "small" + (ol === v ? " on" : ""), onclick: () => setOl(v, true) }, l))),
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "Thickness"),
        h("input", { type: "range", min: 0, max: 20, step: 1, value: Math.round(ol * 100), "aria-label": "Contour thickness", oninput: e => setOl(Number(e.target.value) / 100), onchange: () => redraw() }), val),
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "Colour"),
        ...TEXT_SWATCHES.map(c => h("button", { type: "button", class: "ts-sw" + (ol && olc === c ? " on" : ""), style: "background:" + c, "aria-label": "Contour colour " + c, title: c, "data-noi18n": "", onclick: () => setC(c) })),
        colorIn(/^#[0-9a-f]{6}$/i.test(olc) ? olc : "#000000", v => { b.olc = v; if (!b.ol) b.ol = 0.06; change(); }, "Any")));
  }
  let depthOpen = false;
  const DEPTH_DIRS = [["↖", 315, "Up and left"], ["↑", 0, "Up"], ["↗", 45, "Up and right"], ["←", 270, "Left"], null, ["→", 90, "Right"], ["↙", 225, "Down and left"], ["↓", 180, "Down"], ["↘", 135, "Down and right"]];
  function depthPanel(b, redraw) {
    redraw = redraw || drawToolbar;
    const dp = Number(b.dp) || 0, da = b.da === undefined ? 135 : Number(b.da);
    const val = h("strong", { class: "cv-val" }, dp ? dp.toFixed(1) : "Flat");
    const setDp = (v, again) => { v = Math.round(clampN(v, 0, 10) * 10) / 10; if (v) { b.dp = v; if (b.da === undefined) b.da = 135; } else delete b.dp; val.textContent = v ? v.toFixed(1) : "Flat"; change(); if (again) redraw(); };
    const setDa = v => { b.da = ((Math.round(v) % 360) + 360) % 360; if (!b.dp) b.dp = 1.2; change(); redraw(); };
    const pre = (label, v) => h("button", { type: "button", class: "small" + (dp === v ? " on" : ""), onclick: () => setDp(v, true) }, label);
    return h("div", { class: "cv-panel dp-panel" },
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "🧊 Depth"),
        pre("Flat", 0), pre("Small", 0.6), pre("Medium", 1.5), pre("Big", 3)),
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "Length"),
        h("input", { type: "range", min: 0, max: 10, step: 0.1, value: dp, "aria-label": "Depth length", oninput: e => setDp(Number(e.target.value)), onchange: () => redraw() }), val),
      h("div", { class: "cv-row" },
        h("span", { class: "small muted" }, "Direction"),
        h("div", { class: "dp-dirs" }, DEPTH_DIRS.map(d => d ? h("button", { type: "button", class: "small" + (dp && da === d[1] ? " on" : ""), "aria-label": d[2], title: d[2], onclick: () => setDa(d[1]) }, d[0])
          : h("span", { class: "dp-mid", "aria-hidden": "true" }, "◆"))),
        h("label", { class: "tb-num", title: "Any direction, in degrees (0 = up, 90 = right)" }, h("input", { type: "number", min: 0, max: 359, step: 5, value: da, style: "width:64px", "aria-label": "Depth direction in degrees",
          onchange: e => setDa(Number(e.target.value) || 0) }), "°")),
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "Colour"),
        h("button", { type: "button", class: "small" + (b.dc ? "" : " on"), onclick: () => { delete b.dc; change(); redraw(); } }, "Auto (darker)"),
        colorIn(b.dc || "#555555", v => { b.dc = v; if (!b.dp) b.dp = 1.2; change(); }, "Pick")));
  }
  // ---------- text on a circle (b.curve: -100..100, how much of a full circle; + letters outside, - inside) ----------
  function curvePanel(b) {
    const val = h("strong", { class: "cv-val" });
    const say = v => { val.textContent = !v ? "Straight" : (v > 0 ? "Outside " : "Inside ") + Math.abs(v) + "%"; };
    const set = v => { v = Math.round(clampN(v, -100, 100)); if (v) b.curve = v; else delete b.curve; say(v); slider.value = v; change(); };
    const slider = h("input", { type: "range", min: -100, max: 100, step: 1, value: b.curve || 0, oninput: e => set(Number(e.target.value)), onchange: () => drawToolbar() });
    say(b.curve || 0);
    const pre = (label, v, title) => h("button", { type: "button", class: "small" + ((b.curve || 0) === v ? " on" : ""), title, onclick: () => { set(v); drawToolbar(); } }, label);
    return h("div", { class: "cv-panel" },
      h("div", { class: "cv-row" }, h("span", { class: "small muted" }, "◡ Inside"), slider, h("span", { class: "small muted" }, "Outside ◠"), val),
      h("div", { class: "cv-row" },
        pre("◯ Inside, all round", -100, "The words go all the way round, on the inside of the circle"),
        pre("◡ Smile", -40, "Bent down like a smile: the letters on the inside of the circle"),
        pre("— Straight", 0, "No curve"),
        pre("◠ Arch", 40, "Bent up like an arch: the letters on the outside of the circle"),
        pre("◯ Outside, all round", 100, "The words go all the way round, on the outside of the circle")),
      h("p", { class: "small muted", style: "margin:.2rem 0 0" }, "Drag the ⟳ dot to spin it to any angle. For text that keeps turning on the TV, pick the 🌀 Spin effect. Curved text is one line (new lines become spaces)."));
  }
  const NORMAL_LH = 1.2;
  /** The highlighted part of the selected text: { s, e } character positions, or null for the whole text. */
  function textRange(b) {
    if (textBox && textBox.isConnected && textBox.dataset.i === String(sel && sel.i)) {
      const s = textBox.selectionStart, e = textBox.selectionEnd;
      if (e > s && b.text.slice(s, e).trim()) return { s, e };
    }
    const t = typedRange;
    return t && sel && t.i === sel.i && t.text === b.text && t.e <= b.text.length && b.text.slice(t.s, t.e).trim() ? { s: t.s, e: t.e } : null;
  }
  // Words highlighted while typing right on the design (they stay the "part" after typing ends, until something else is picked).
  let typedRange = null, partKey = "";
  /** Redraw the toolbar when the highlighted part changes (its font / size / colour then apply only to that part). */
  function partMaybeChanged() {
    const b = isSel("block") ? L.text.blocks[sel.i] : null;
    const k = b && b.kind === "text" ? JSON.stringify(textRange(b)) : "";
    if (k !== partKey || spacingOpen) { partKey = k; drawToolbar(); }
  }
  const onSelChange = () => {
    if (!editing) return;
    const sl = getSelection(), node = editing.node;
    if (!sl || !sl.rangeCount || !node.contains(sl.anchorNode) || !node.contains(sl.focusNode)) return;
    const ts = typedSel(); if (!ts) return;
    const s0 = ts[0], e0 = ts[1];
    // All of it highlighted (as typing starts) = the whole text, not a part.
    typedRange = e0 > s0 && !(s0 === 0 && e0 >= editing.b.text.length) ? { i: editing.i, s: s0, e: e0, text: editing.b.text } : null;
    if (textBox && textBox.isConnected && textBox.dataset.i === String(editing.i)) textBox.setSelectionRange(0, 0);
    partMaybeChanged();
  };
  document.addEventListener("selectionchange", onSelChange);
  // Colour / font / size for part of the text.
  const partAt = (b, key, r, whole) => { const x = (b[key] || []).find(q => q.s <= r.s && q.e > r.s); return x ? x[Object.keys(x).find(k => k !== "s" && k !== "e")] : whole; };
  const lineOf = (text, pos) => text.slice(0, pos).split("\n").length - 1;
  /** Letter spacing for part of the text: replaces whatever was set for those letters. */
  function setRun(b, s, e, ls) { setPart(b, "runs", "ls", s, e, ls, b.ls || 0); }
  /** A setting for part of the text (list b[listKey] of { s, e, [key] }): replaces whatever was set for those letters. */
  function setPart(b, listKey, key, s, e, val, whole) {
    const out = [];
    (b[listKey] || []).forEach(r => {
      if (r.e <= s || r.s >= e) return out.push(r);
      if (r.s < s) out.push({ s: r.s, e: s, [key]: r[key] });
      if (r.e > e) out.push({ s: e, e: r.e, [key]: r[key] });
    });
    if (val !== whole) out.push({ s, e, [key]: val });
    b[listKey] = out.sort((a, c) => a.s - c.s);
  }
  /** Thickness of the whole text: 100 (thin) to 900 (heavy). */
  const weightOf = b => b.wt || (b.bold ? 700 : 400);
  const WEIGHT_NAMES = [[150, "Thin"], [250, "Extra light"], [350, "Light"], [450, "Normal"], [550, "Medium"], [650, "Semi-bold"], [750, "Bold"], [850, "Extra bold"], [901, "Black"]];
  const weightName = v => WEIGHT_NAMES.find(([m]) => v < m)[1];
  /** After typing in the text: keep each part's spacing on the same letters / lines. */
  function remapSpacing(b, a, z) {
    const PARTS = ["runs", "wruns", "cruns", "fruns", "zruns", "yruns"];
    if (!PARTS.some(k => b[k] && b[k].length) && !(b.llh && b.llh.some(Boolean))) return;
    let p = 0; while (p < a.length && p < z.length && a[p] === z[p]) p++;
    let q = 0; while (q < a.length - p && q < z.length - p && a[a.length - 1 - q] === z[z.length - 1 - q]) q++;
    const d = z.length - a.length;
    let endOld = a.length - q;
    // Pure insertion: the same letters could have gone in a bit earlier (e.g. a new line typed between two lines).
    // Take the earliest spot, so a part right after it moves along instead of taking in the new words.
    if (d > 0 && endOld === p) { while (p > 0 && a[p - 1] === z[p - 1 + d]) p--; endOld = p; }
    const mv = x => x <= p ? x : x >= endOld ? x + d : Math.min(x, z.length - q);
    // Letters typed right at the end of a part take that part's look (like a word processor).
    const mvEnd = r => (d > 0 && endOld === p && r.e === p && r.s < p ? r.e + d : mv(r.e));
    PARTS.forEach(k => { if (b[k]) b[k] = b[k].map(r => Object.assign({}, r, { s: mv(r.s), e: mvEnd(r) })).filter(r => r.e > r.s); });
    const nl = t => t.split("\n").length - 1, dl = nl(z) - nl(a), at = lineOf(a, p) + 1;
    if (dl > 0) (b.llh = b.llh || []).splice(at, 0, ...Array(dl).fill(null));
    else if (dl < 0 && b.llh) b.llh.splice(at, -dl);
  }
  function spacingPanel(b) {
    const r = textRange(b);
    const lines = r ? [lineOf(b.text, r.s), lineOf(b.text, r.e - 1)] : null;
    const runAt = r && (b.runs || []).find(x => x.s <= r.s && x.e > r.s);
    const lsNow = r ? (runAt ? runAt.ls : b.ls || 0) : b.ls || 0;
    const lhNow = r ? ((b.llh || [])[lines[0]] || b.lh || NORMAL_LH) : b.lh || NORMAL_LH;
    const wAt = r && (b.wruns || []).find(x => x.s <= r.s && x.e > r.s);
    const wtNow = r ? (wAt ? wAt.wt : weightOf(b)) : weightOf(b);
    const wtVal = h("span", { class: "sp-val sp-wname" }, weightName(wtNow));
    const show = (v, unit) => h("span", { class: "sp-val" }, unit === "×" ? Number(v).toFixed(2) : (v > 0 ? "+" : "") + Math.round(v * 100));
    const lsVal = show(lsNow), lhVal = show(lhNow, "×");
    const slider = (min, max, step, value, oninput) => h("input", { type: "range", min, max, step, value, oninput });
    // Quick buttons (same as the right-click menu): a step closer / further, or a ready-made amount.
    const r2s = v => Math.round(v * 100) / 100;
    const setLs = v => { v = r2s(Math.min(1, Math.max(-0.1, v))); if (r) setRun(b, r.s, r.e, v); else b.ls = v; change(); drawToolbar(); };
    const setLh = v => {
      v = r2s(Math.min(3, Math.max(0.5, v)));
      if (r) { b.llh = b.llh || []; for (let l = lines[0]; l <= lines[1]; l++) b.llh[l] = Math.abs(v - (b.lh || NORMAL_LH)) < 0.005 ? null : v; }
      else b.lh = Math.abs(v - NORMAL_LH) < 0.005 ? 0 : v;
      change(); drawToolbar();
    };
    const qb = (label, fn, title) => h("button", { type: "button", class: "small", title: title || label, onclick: fn }, label);
    const preview = r ? b.text.slice(r.s, r.e).replace(/\s+/g, " ").trim() : "";
    return h("div", { class: "sp-pop" },
      h("div", { class: "sp-scope small" }, r
        ? [h("strong", {}, "Only the highlighted part: "), "“" + (preview.length > 30 ? preview.slice(0, 30) + "…" : preview) + "”",
          h("button", { type: "button", class: "small", onclick: () => { textBox.setSelectionRange(0, 0); drawToolbar(); } }, "Use the whole text")]
        : [h("strong", {}, "Whole text. "), h("span", { class: "muted" }, "To change only part of it, highlight that part in the “Selected text” box on the left.")]),
      h("label", { class: "sp-row" }, h("span", {}, "↔ Letter spacing"),
        slider(-0.1, 1, 0.01, lsNow, e => {
          const v = Number(e.target.value);
          if (r) setRun(b, r.s, r.e, v); else b.ls = v;
          lsVal.textContent = (v > 0 ? "+" : "") + Math.round(v * 100); change();
        }), lsVal),
      h("div", { class: "sp-quick" },
        qb("− Closer", () => setLs(lsNow - 0.02), "Letters closer together"),
        qb("+ Further", () => setLs(lsNow + 0.02), "Letters further apart"),
        qb("Normal", () => setLs(r ? b.ls || 0 : 0), r ? "Same as the rest of the text" : "Normal letter spacing")),
      h("label", { class: "sp-row" }, h("span", {}, "↕ Line spacing" + (r && lines[1] > lines[0] ? " (lines " + (lines[0] + 1) + "–" + (lines[1] + 1) + ")" : r ? " (line " + (lines[0] + 1) + ")" : "")),
        slider(0.6, 3, 0.02, lhNow, e => {
          const v = Number(e.target.value);
          if (r) { b.llh = b.llh || []; for (let l = lines[0]; l <= lines[1]; l++) b.llh[l] = Math.abs(v - (b.lh || NORMAL_LH)) < 0.005 ? null : v; }
          else b.lh = Math.abs(v - NORMAL_LH) < 0.005 ? 0 : v;
          lhVal.textContent = v.toFixed(2); change();
        }), lhVal),
      h("div", { class: "sp-quick" },
        qb("− Closer", () => setLh(lhNow - 0.1), "Lines closer together"),
        qb("+ Further", () => setLh(lhNow + 0.1), "Lines further apart"),
        qb("Tight", () => setLh(0.9), "Lines almost touching"),
        qb("Normal", () => setLh(r ? b.lh || NORMAL_LH : NORMAL_LH), r ? "Same as the rest of the text" : "Normal line spacing"),
        qb("Loose", () => setLh(1.6), "More room between lines"),
        qb("Double", () => setLh(2.2), "Lots of room between lines")),
      h("label", { class: "sp-row" }, h("span", {}, "𝐁 Thickness"),
        slider(100, 900, 10, wtNow, e => {
          const v = Number(e.target.value);
          if (r) setPart(b, "wruns", "wt", r.s, r.e, v, weightOf(b));
          else { b.wt = v; b.bold = v >= 600; }
          wtVal.textContent = weightName(v); change();
        }), wtVal),
      h("div", { class: "sp-acts" },
        h("button", { type: "button", class: "small", onclick: () => {
          if (r) { setRun(b, r.s, r.e, b.ls || 0); setPart(b, "wruns", "wt", r.s, r.e, weightOf(b), weightOf(b)); if (b.llh) for (let l = lines[0]; l <= lines[1]; l++) b.llh[l] = null; }
          else { b.ls = 0; b.lh = 0; b.runs = []; b.llh = []; b.wruns = []; b.wt = 0; }
          change(); drawToolbar();
        } }, r ? "Reset this part" : "Reset all")));
  }

  /**
   * Right-click on highlighted words (in the "Selected text" box, or on the design while typing): line spacing for
   * just those lines (closer together / further apart), letter spacing for those letters, copy and cut.
   * The menu stays open so +/- can be tapped several times; the highlight stays.
   */
  function textMenu(x, y, b, s, e) {
    closeMenu();
    const typing = !!editing;
    const all = s <= 0 && e >= b.text.length;
    const l0 = lineOf(b.text, s), l1 = lineOf(b.text, Math.max(s, e - 1));
    const wholeLh = () => b.lh || NORMAL_LH;
    const lhNow = () => (all ? wholeLh() : (b.llh || [])[l0] || wholeLh());
    const val = h("span", { class: "ctx-val" });
    const showVal = () => { val.textContent = lhNow().toFixed(1) + "×"; slider.value = lhNow(); };
    // After a change: redraw (keeping the words highlighted while typing on the design).
    const redraw = () => {
      change();
      if (typing && editing) { drawTyping(); placeCaret(editing.node, s, e); }
      showVal(); drawToolbar();
    };
    const setLh = v => {
      v = Math.round(Math.min(3, Math.max(0.5, v)) * 10) / 10;
      if (all) b.lh = Math.abs(v - NORMAL_LH) < 0.05 ? 0 : v;
      else { b.llh = b.llh || []; for (let l = l0; l <= l1; l++) b.llh[l] = Math.abs(v - wholeLh()) < 0.05 ? null : v; }
      redraw();
    };
    const lsAt = () => { if (all) return b.ls || 0; const r = (b.runs || []).find(q => q.s <= s && q.e > s); return r ? r.ls : b.ls || 0; };
    const setLs = v => { v = Math.round(Math.min(1, Math.max(-0.1, v)) * 100) / 100; if (all) b.ls = v; else setRun(b, s, e, v); redraw(); };
    const btn = (label, fn, title) => h("button", { type: "button", class: "small", title: title || label, onclick: fn }, label);
    const slider = h("input", { type: "range", min: 0.5, max: 3, step: 0.1, value: lhNow(), "aria-label": "Space between these lines",
      oninput: ev => setLh(Number(ev.target.value)) });
    const multi = l1 > l0;
    const words = b.text.slice(s, e);
    const row = (icon, label, fn) => h("button", { type: "button", class: "ctx-item", onclick: () => { closeMenu(); fn(); } },
      h("span", { class: "ctx-ic", "aria-hidden": "true" }, icon), h("span", { class: "ctx-label" }, label));
    ctxMenu = h("div", { class: "ctx-menu ctx-text", role: "menu",
      // Clicking in the menu doesn't take the cursor away from the words (so the highlight and typing stay).
      onpointerdown: ev => { if (!(ev.target.matches && ev.target.matches("input"))) ev.preventDefault(); } },
      h("div", { class: "ctx-head" }, all ? "↕ Space between lines (whole text)" : multi ? "↕ Space between lines " + (l0 + 1) + "–" + (l1 + 1) : "↕ Line spacing (line " + (l0 + 1) + ")"),
      h("div", { class: "ctx-row" },
        btn("− Closer", () => setLh(lhNow() - 0.1), "Bring these lines closer together"),
        val,
        btn("+ Further", () => setLh(lhNow() + 0.1), "Move these lines further apart")),
      h("div", { class: "ctx-row" }, slider),
      h("div", { class: "ctx-row ctx-presets" },
        btn("Tight", () => setLh(0.9), "Lines almost touching"),
        btn("Normal", () => setLh(all ? NORMAL_LH : wholeLh()), all ? "Normal line spacing" : "Same as the rest of the text"),
        btn("Loose", () => setLh(1.6), "More room between lines"),
        btn("Double", () => setLh(2.2), "Lots of room between lines")),
      h("hr"),
      h("div", { class: "ctx-head" }, all ? "↔ Letter spacing (whole text)" : "↔ Letter spacing (highlighted letters)"),
      h("div", { class: "ctx-row" },
        btn("− Closer", () => setLs(lsAt() - 0.02), "Letters closer together"),
        btn("+ Further", () => setLs(lsAt() + 0.02), "Letters further apart"),
        btn("Normal", () => setLs(all ? 0 : b.ls || 0), all ? "Normal letter spacing" : "Same as the rest of the text")),
      h("hr"),
      row("⧉", "Copy", () => { if (navigator.clipboard) navigator.clipboard.writeText(words).catch(() => {}); }),
      typing || all ? null : row("✂", "Cut", () => {
        if (navigator.clipboard) navigator.clipboard.writeText(words).catch(() => {});
        const old = b.text; b.text = old.slice(0, s) + old.slice(e); remapSpacing(b, old, b.text);
        if (textBox && textBox.isConnected) { textBox.value = b.text; textBox.setSelectionRange(s, s); }
        change(); drawToolbar();
      }));
    document.body.append(ctxMenu);
    showVal();
    const r = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + "px";
    ctxMenu.style.top = Math.max(6, y + r.height > innerHeight - 6 ? y - r.height : y) + "px";
  }

  /**
   * Where a part sits in its line (handy when it's smaller or bigger than the rest): top, middle or bottom of the
   * line's letters, or raised / lowered by any amount (b.yruns v: "top" / "middle" / "bottom" / em, + = higher).
   */
  function partPlace(b, pr, endTyping) {
    const now = partAt(b, "yruns", pr, "");
    const num = typeof now === "number" ? now : 0;
    const val = h("span", { class: "sp-val" }, (num > 0 ? "+" : "") + Math.round(num * 100));
    const put = v => { endTyping(); setPart(b, "yruns", "v", pr.s, pr.e, v, ""); change(); drawToolbar(); };
    const pb = (label, v, title) => tbBtn(label, now === v, () => put(v), title);
    return h("div", { class: "tb-place" },
      h("span", {}, "Place in the line:"),
      pb("⤒ Top", "top", "Line up the top of these letters with the top of the rest"),
      pb("↕ Middle", "middle", "Center these letters up and down in the line"),
      pb("⤓ Bottom", "bottom", "Line up the bottom of these letters with the bottom of the rest"),
      pb("Normal", "", "Sit on the same line as the rest (as usual)"),
      h("label", { class: "sp-row tb-nudge", title: "Raise or lower these letters by any amount" }, h("span", {}, "⇕ Up / down"),
        h("input", { type: "range", min: -1, max: 1, step: 0.02, value: num, "aria-label": "Raise or lower the highlighted part",
          oninput: e => { endTyping(); const v = Math.round(Number(e.target.value) * 100) / 100; setPart(b, "yruns", "v", pr.s, pr.e, v || "", ""); val.textContent = (v > 0 ? "+" : "") + Math.round(v * 100); change(); },
          onchange: () => drawToolbar() }), val));
  }

  // ---------- toolbar ----------
  const toolbar = h("div", { class: "card ed-toolbar" });
  const panelCol = h("div", { class: "card ed-pcol", role: "region", "aria-label": "Options" });
  // New layout: which panel is open (null, "tab" = a tab from the bottom row, "more" = More options for the selected item).
  let sheet = null;
  const moreBox = h("div", { class: "ed-more-tools" });
  const openTab = k => { tab = k; if (V2) sheet = "tab"; drawSide(); if (V2) drawToolbar(); };
  const tbBtn = (label, on, onclick, title) => h("button", { type: "button", class: "small" + (on ? " on" : ""), title: title || label, onclick }, label);
  const sw = (checked, onchange) => h("label", { class: "switch", title: "On / off" }, h("input", { type: "checkbox", checked, onchange: e => onchange(e.target.checked) }), h("span", {}));
  // ---------- simple mode toolbar: only the everyday changes, in big plain buttons ----------
  function resizeBy(b, k) {
    if (b.kind === "text") b.fs = Math.round(clampN((b.fs || SIZE_EM[b.size] || 2.8) * k, 1, 30) * 10) / 10;
    else {
      const w0 = b.w || 30, w1 = clampN(w0 * k, 3, 100);
      b.x = clampN((b.x || 0) - (w1 - w0) / 2, -50, 100); b.w = Math.round(w1 * 10) / 10;
      if (b.h) { const h0 = b.h, h1 = clampN(h0 * k, 3, 100); b.y = clampN((b.y || 0) - (h1 - h0) / 2, -50, 100); b.h = Math.round(h1 * 10) / 10; }
    }
    change(); setTimeout(placeFrame, 120);
  }
  function simpleTools() {
    const sizeBtns = b => [
      h("button", { type: "button", class: "small", onclick: () => resizeBy(b, 1 / 1.15) }, b.kind === "text" ? "A− Smaller" : "− Smaller"),
      h("button", { type: "button", class: "small", onclick: () => resizeBy(b, 1.15) }, b.kind === "text" ? "A+ Bigger" : "+ Bigger")];
    const delBtn = h("button", { type: "button", class: "small danger", onclick: () => removeSelected() }, "🗑 Delete");
    if (multi.size >= 2) {
      return [h("strong", { class: "small" }, selectedBlocks().length + " selected"),
        h("button", { type: "button", class: "small", onclick: () => select(null) }, "Unselect"), multiLinkBtn(),
        h("button", { type: "button", class: "small danger", onclick: async () => {
          if (await confirmDlg("Delete " + selectedBlocks().length + " items?", "You can still leave without saving to get them back.", "Delete")) removeSelected();
        } }, "🗑 Delete all"),
        h("span", { class: "small muted" }, "Drag any of them to move them together.")];
    }
    if (!isSel("block")) {
      const body = TEXT_PRESETS.find(p => p[0] === "Body text") || TEXT_PRESETS[0];
      return [h("ol", { class: "simple-steps" },
          h("li", {}, "Pick a template in the Templates tab, or keep this design."),
          h("li", {}, touchScreen() ? "Tap words or a picture on the screen to change them." : "Click words or a picture on the screen to change them."),
          h("li", {}, "Press Save at the top when you're done.")),
        h("button", { type: "button", class: "small", onclick: () => addBlock(Object.assign({ text: "Your words here" }, body[2], { fs: 3.6 })) }, "✏️ + Add words")];
    }
    const b = L.text.blocks[sel.i];
    if (b.kind === "text") {
      const swTa = h("textarea", { rows: 2, maxlength: 600, wrap: "off", class: "one-line-ta", oninput: e => { const old = b.text; b.text = e.target.value; remapSpacing(b, old, b.text); change(); } }, b.text);
      return [h("label", { class: "simple-words" }, h("strong", { class: "small" }, "✏️ Words"), swTa),
        priceButton(swTa, (v, lines) => { const old = b.text; b.text = v; remapSpacing(b, old, b.text); if (lines && !b.cols) { b.cols = "space"; drawToolbar(); } change(); }),
        ...sizeBtns(b),
        colorIn(b.color || "#ffffff", v => { b.color = v; change(); }, "Color"),
        h("button", { type: "button", class: "small" + (gradOpen || b.grad ? " on" : ""), title: "Mix several colours across the letters", onclick: () => togglePanel("gradOpen") }, "🌈 Colour mix"),
        h("button", { type: "button", class: "small" + (olOpen || b.ol ? " on" : ""), title: "A coloured line round the letters, to make them stand out", onclick: () => togglePanel("olOpen") }, "🖍 Contour"),
        linkBtn(b), delBtn,
        h("span", { class: "small muted" }, "Drag it on the screen to move it."),
        gradOpen ? gradPanel(b) : null, olOpen ? outlinePanel(b) : null];
    }
    if (b.kind === "image") {
      return [h("strong", { class: "small" }, "🖼 Picture"), ...sizeBtns(b),
        h("button", { type: "button", class: "small", title: "Turn a quarter to the right", onclick: () => turnSel(90) }, "↻ Turn"),
        h("button", { type: "button", class: "small" + (b.fh ? " on" : ""), title: "Mirror it sideways", onclick: () => flipSel("h") }, "⇋ Flip"),
        h("button", { type: "button", class: "small" + (b.crop ? " on" : ""), title: "Keep only part of the picture", onclick: () => cropPicture(b) }, "✂ Crop"), delBtn,
        h("span", { class: "small muted" }, "To swap it, tap another picture in the Media tab. Drag it on the screen to move it.")];
    }
    const name = b.kind === "video" ? "🎬 Video" : b.kind === "widget" ? "🧩 " + widgetLabel(b) : b.kind === "shape" ? "◆ " + shapeLabel(b) : "Item";
    if (b.kind === "shape") {
      const lineOnly = !!(SignageOverlay.SHAPES[b.shape] && SignageOverlay.SHAPES[b.shape][4]);
      return [h("strong", { class: "small" }, name), ...sizeBtns(b),
        lineOnly ? colorIn(b.stroke || "#ffffff", v => { b.stroke = v; change(); }, "Color") : colorIn(b.fill || "#ffffff", v => { b.fill = v; if (!b.fillOpacity) b.fillOpacity = 100; change(); }, "Color"),
        lineOnly ? null : h("button", { type: "button", class: "small" + (gradOpen || b.grad ? " on" : ""), onclick: () => togglePanel("gradOpen") }, "🌈 Colour mix"),
        h("button", { type: "button", class: "small" + (depthOpen || b.dp ? " on" : ""), onclick: () => togglePanel("depthOpen") }, "🧊 Depth"),
        delBtn, h("span", { class: "small muted" }, "Drag it on the screen to move it."),
        gradOpen && !lineOnly ? gradPanel(b) : null, depthOpen ? depthPanel(b) : null];
    }
    return [h("strong", { class: "small" }, name), ...sizeBtns(b), delBtn, h("span", { class: "small muted" }, "Drag it on the screen to move it.")];
  }
  /** Turn and flip: the angle, a quarter turn either way, and mirror sideways / upside down. */
  function turnTools(b, withAngle) {
    return [
      withAngle ? h("label", { class: "tb-num", title: "Turn (degrees, clockwise). Or drag the ⟳ dot above it, all the way round." }, "⟳", h("input", { type: "number", min: -180, max: 180, step: 1, value: Math.round(b.rot || 0), style: "width:64px",
        oninput: e => { b.rot = (((Number(e.target.value) || 0) % 360) + 540) % 360 - 180; if (!b.rot) delete b.rot; showTurn(b, blockNodes[sel.i]); change(); } }), "°") : null,
      tbBtn("↺", false, () => turnSel(-90), "Turn a quarter to the left (90°)"),
      tbBtn("↻", false, () => turnSel(90), "Turn a quarter to the right (90°)"),
      flippable(b) ? tbBtn("⇋ Flip", !!b.fh, () => flipSel("h"), "Mirror it sideways (left ↔ right). Or drag a side dot across to the other side.") : null,
      flippable(b) ? tbBtn("⇅ Flip", !!b.fv, () => flipSel("v"), "Turn it upside down as a mirror image (top ↔ bottom). Or drag the top or bottom dot across.") : null];
  }
  function drawToolbar() {
    drawTStyle();
    toolbar.classList.remove("swapped");
    { const ed = toolbar.closest(".ed"); if (ed) ed.classList.remove("pcol-open"); panelCol.replaceChildren(); }
    if (cropping) { toolbar.replaceChildren(...cropBar()); return; }
    if (V2) return drawQuick();
    if (SIMPLE) { toolbar.replaceChildren(...swapPanels(simpleTools())); return; }
    toolbar.replaceChildren(...swapPanels(fullTools()));
  }
  /** Every setting for what's selected (Expert mode's toolbar; in the new layout it's under ⚙ More options). */
  function fullTools() {
    const kids = [];
    if (multi.size >= 2) {
      const list = selectedBlocks(), locked = !!list[0].grp && list.every(x => x.grp === list[0].grp);
      kids.push(h("strong", { class: "small" }, list.length + " selected"),
        locked ? tbBtn("🔓 Unlock group", false, () => lockGroup(false), "Let them move on their own again")
          : h("button", { type: "button", class: "small primary", title: "Keep them together: on the screen and the timeline they move and resize as one", onclick: () => lockGroup(true) }, "🔒 Lock as group"),
        tbBtn("⇤ Same start", false, () => lineUp("start"), "Start them all at the same time"),
        tbBtn("⇥ Same end", false, () => lineUp("end"), "End them all at the same time"),
        tbBtn("Clear selection", false, () => select(null)), multiLinkBtn(),
        h("button", { type: "button", class: "small danger", onclick: async () => {
          if (await confirmDlg("Delete " + list.length + " items?", "You can still leave without saving to get them back.", "Delete")) removeSelected();
        } }, "Delete all"),
        h("span", { class: "small muted" }, "On the screen: drag any of them to move them together, drag a corner dot to resize them all. On the timeline: drag a bar to move them, an end to stretch them."));
    } else if (isSel("block")) {
      const i = sel.i, b = L.text.blocks[i];
      const upd = fn => e => { fn(e); change(); };
      if (b.kind === "text") {
        // Part of the text highlighted (in the "Selected text" box, or on the design while typing):
        // font, size and text colour change only those letters / lines.
        const pr = textRange(b), fsW = b.fs || SIZE_EM[b.size] || 2.8;
        // Typing on the design ends first; the toolbar is then redrawn to show the new value.
        let redraw = false;
        const endTyping = () => { if (editing) { finishTyping(); redraw = true; } };
        const after = () => { if (redraw) { redraw = false; setTimeout(drawToolbar, 0); } };
        const setFont = v => { endTyping(); if (pr) setPart(b, "fruns", "f", pr.s, pr.e, v, b.font || "sans"); else b.font = v; };
        if (pr) {
          const txt = b.text.slice(pr.s, pr.e).replace(/\s+/g, " ").trim();
          kids.push(h("div", { class: "tb-part small" }, h("strong", {}, "✂ Only the highlighted part:"), " “" + (txt.length > 30 ? txt.slice(0, 30) + "…" : txt) + "” ",
            h("span", { class: "muted" }, "Font, size and text colour change just these letters."),
            tbBtn("Use the whole text", false, () => { typedRange = null; if (textBox && textBox.isConnected) textBox.setSelectionRange(0, 0); partKey = ""; drawToolbar(); }),
            tbBtn("↺ Plain again", false, () => {
              setPart(b, "cruns", "c", pr.s, pr.e, null, null); setPart(b, "fruns", "f", pr.s, pr.e, null, null); setPart(b, "zruns", "z", pr.s, pr.e, null, null);
              setPart(b, "yruns", "v", pr.s, pr.e, null, null);
              change(); drawToolbar();
            }, "Take this part's own font, size, colour and placement away"),
            partPlace(b, pr, endTyping)));
        }
        kids.push(
          h("select", { title: pr ? "Font of the highlighted part" : "Font", onchange: e => {
            if (e.target.value === FONT_MANAGE) {
              e.target.value = pr ? partAt(b, "fruns", pr, b.font || "sans") : b.font || "sans";
              fontsDialog(f => { setFont(f.value); change(); drawToolbar(); }).then(() => drawToolbar());
              return;
            }
            setFont(e.target.value); change(); after();
          } }, fontOpts(pr ? partAt(b, "fruns", pr, b.font || "sans") : b.font || "sans")),
          h("label", { class: "tb-num", title: pr ? "Size of the highlighted part" : "Text size" }, "Size", h("input", { type: "number", min: 0.5, max: 60, step: 0.2,
            value: pr ? Math.round(fsW * partAt(b, "zruns", pr, 1) * 10) / 10 : fsW,
            oninput: upd(e => {
              endTyping();
              if (pr) { const v = Number(e.target.value); if (v > 0) setPart(b, "zruns", "z", pr.s, pr.e, Math.round(Math.min(5, Math.max(0.2, v / fsW)) * 100) / 100, 1); }
              else b.fs = clampN(Number(e.target.value) || 2.8, 1, 30);
            }) })),
          tbBtn("B", b.bold, () => { b.bold = !b.bold; b.wt = 0; change(); drawToolbar(); }, "Bold (for any thickness, use Spacing & thickness)"),
          tbBtn("I", b.italic, () => { b.italic = !b.italic; change(); drawToolbar(); }, "Italic"),
          ...[["left", "⇤"], ["center", "↔"], ["right", "⇥"]].map(([a, l]) => tbBtn(l, b.align === a, () => { b.align = b.align === a ? "" : a; change(); drawToolbar(); }, "Align " + a)),
          tbBtn(menuLabel(b), !!b.cols, () => { b.cols = MENU_NEXT[b.cols || ""]; if (!b.cols) delete b.cols; change(); drawToolbar(); }, MENU_TITLE),
          pr ? colorIn(partAt(b, "cruns", pr, b.color), v => { endTyping(); setPart(b, "cruns", "c", pr.s, pr.e, v, b.color); change(); after(); }, "Part")
            : colorIn(b.color, v => { b.color = v; change(); }, "Text"),
          colorIn(b.bg, v => { b.bg = v; if (!b.bgOpacity) { b.bgOpacity = 100; drawToolbar(); } change(); }, "Box"),
          h("label", { class: "tb-num", title: "Box opacity" }, "Box", h("input", { type: "range", min: 0, max: 100, value: b.bgOpacity, style: "width:80px", oninput: upd(e => { b.bgOpacity = Number(e.target.value); }) })),
          h("label", { class: "tb-num", title: "Width in % of the screen (0 = fit the text)" }, "Width", h("input", { type: "number", min: 0, max: 100, step: 1, value: b.w || 0,
            oninput: upd(e => { b.w = clampN(Number(e.target.value) || 0, 0, 100); }) })),
          tbBtn("↔↕ Spacing & thickness", spacingOpen, () => togglePanel("spacingOpen"), "Letter spacing (sideways), line spacing (up and down) and thickness (thin to heavy)"));
        kids.push(tbBtn("🌈 Colour mix", gradOpen || !!b.grad, () => togglePanel("gradOpen"), "Mix several colours across the letters (a gradient)"),
          tbBtn("🖍 Contour", olOpen || !!b.ol, () => togglePanel("olOpen"), "A coloured line round the letters, to make them stand out: thickness and colour"), linkBtn(b));
        kids.push(...turnTools(b, true),
          tbBtn("◠ Curve", curveOpen || !!b.curve, () => togglePanel("curveOpen"), "Bend the words round a circle: the letters on the outside (an arch) or the inside (a smile), up to all the way round"));
        if (spacingOpen) kids.push(spacingPanel(b));
        if (curveOpen) kids.push(curvePanel(b));
        if (olOpen && !V2) kids.push(outlinePanel(b));
        if (gradOpen && !V2) kids.push(gradPanel(b));
      } else if (b.kind === "video") {
        kids.push(h("strong", { class: "small" }, "🎬 " + ((b.image && b.image.name) || "Video")),
          h("select", { title: "How the video fills its box", onchange: upd(e => { b.fit = e.target.value; }) },
            h("option", { value: "cover", selected: b.fit !== "contain" }, "Fill the box (edges may be cut)"), h("option", { value: "contain", selected: b.fit === "contain" }, "Whole video (bars if needed)")),
          tbBtn(b.sound ? "🔊 Sound on" : "🔇 Muted", !!b.sound, () => {
            b.sound = !b.sound;
            if (b.sound) L.text.blocks.forEach(x => { if (x !== b && x.kind === "video") x.sound = false; }); // one video with sound at a time
            change(); drawToolbar();
          }, "Sound plays on the TV (one video at a time; on a video wall it comes from the top-left TV)"),
          h("span", { class: "small muted" }, "Drag the dots to size it."));
      } else if (b.kind === "widget") {
        const m = media.find(x => x.id === b.mediaId);
        kids.push(h("strong", { class: "small" }, "🧩 " + widgetLabel(b)),
          m ? h("button", { type: "button", class: "small", onclick: () => editWidget(b, m) }, "⚙ Widget settings") : null,
          h("span", { class: "small muted" }, "Drag the dots to size it."));
      } else if (b.kind === "shape") {
        kids.push(h("strong", { class: "small" }, "◆ " + shapeLabel(b)),
          colorIn(b.fill, v => { b.fill = v; if (!b.fillOpacity) { b.fillOpacity = 100; drawToolbar(); } change(); drawSide(); }, "Inside"),
          h("label", { class: "tb-num", title: "How see-through the inside is (0 = no inside, only the border)" }, "", h("input", { type: "range", min: 0, max: 100, value: b.fillOpacity, style: "width:70px", oninput: upd(e => { b.fillOpacity = Number(e.target.value); }) })),
          colorIn(b.stroke, v => { b.stroke = v; if (!b.sw) { b.sw = 0.4; drawToolbar(); } change(); drawSide(); }, "Border"),
          h("label", { class: "tb-num", title: "Border thickness" }, "Thickness", h("input", { type: "range", min: 0, max: 3, step: 0.05, value: b.sw || 0, style: "width:90px", oninput: upd(e => { b.sw = Number(e.target.value); }) })),
          ...turnTools(b, true),
          SignageOverlay.SHAPES[b.shape] && SignageOverlay.SHAPES[b.shape][4] ? null : tbBtn("🌈 Colour mix", gradOpen || !!b.grad, () => togglePanel("gradOpen"), "Mix several colours inside the shape (a gradient)"),
          tbBtn("🧊 Depth", depthOpen || !!b.dp, () => togglePanel("depthOpen"), "Make it look solid (3D): how far, which way and what colour"));
        if (depthOpen && !V2) kids.push(depthPanel(b));
        if (gradOpen && !V2 && !(SignageOverlay.SHAPES[b.shape] && SignageOverlay.SHAPES[b.shape][4])) kids.push(gradPanel(b));
      } else {
        kids.push(h("strong", { class: "small" }, "Picture"),
          h("label", { class: "tb-num", title: "Width in % of the screen" }, "Width", h("input", { type: "range", min: 3, max: 100, value: b.w || 30, style: "width:120px",
            oninput: upd(e => { b.w = Number(e.target.value); }) })),
          colorIn(b.bg, v => { b.bg = v; if (!b.bgOpacity) { b.bgOpacity = 100; drawToolbar(); } change(); }, "Frame"),
          h("label", { class: "tb-num" }, "", h("input", { type: "range", min: 0, max: 100, value: b.bgOpacity, style: "width:70px", title: "Frame opacity", oninput: upd(e => { b.bgOpacity = Number(e.target.value); }) })),
          tbBtn("✂ Crop", !!b.crop, () => cropPicture(b), "Keep only part of the picture"),
          ...turnTools(b, true));
      }
      if (b.bgl) {
        kids.length = 0;
        kids.push(h("strong", { class: "small" }, "🎨 Background"),
          h("span", { class: "small muted" }, "It stays under everything. Change it in the Backgrounds tab."),
          h("button", { type: "button", class: "small primary", onclick: () => openTab("backgrounds") }, "Open Backgrounds"),
          h("button", { type: "button", class: "small danger", onclick: () => removeBlock(i) }, "Delete"));
        return kids;
      }
      if (b.locked) {
        kids.length = 0;
        kids.push(h("strong", { class: "small" }, "📌 " + (b.kind === "shape" ? shapeLabel(b) : (b.image && b.image.name) || "Picture") + " is locked at the bottom"),
          h("span", { class: "small muted" }, "It stays under everything and can't be clicked or moved on the screen."),
          h("button", { type: "button", class: "small primary", onclick: () => { b.locked = false; change(); drawToolbar(); placeFrame(); toast("Unlocked: you can move and resize it again."); } }, "🔓 Unlock"),
          h("button", { type: "button", class: "small danger", onclick: () => removeBlock(i) }, "Delete"));
        return kids;
      }
      const free = typeof b.x === "number";
      kids.push(b.pin
        ? h("button", { type: "button", class: "small primary", title: "Let it be dragged and resized again", onclick: () => { b.pin = false; change(); drawToolbar(); placeFrame(); refresh(); toast("Unlocked: you can move and resize it again."); } }, "🔓 Unlock position")
        : tbBtn("🔒 Lock in place", false, () => {
          if (typeof b.x !== "number") { const n = blockNodes[i], box = pvOverlay.getBoundingClientRect(), r = n && n.getBoundingClientRect();
            if (r && box.width) { b.x = Math.round((r.left - box.left) / box.width * 1000) / 10; b.y = Math.round((r.top - box.top) / box.height * 1000) / 10; } }
          b.pin = true; change(); drawToolbar(); placeFrame(); refresh();
          toast("Locked in place: it can't be dragged or resized by accident. You can still change its words and colours.");
        }, "Keep it exactly where it is: it can't be dragged or resized by accident (you can still change its words, colours…)"));
      if (b.pin) {
        // Size and place can't change while it's locked.
        kids.forEach(k => k.querySelectorAll && k.matches && (k.matches("label.tb-num") ? [k] : []).forEach(l => { if (/^(Width|Height|Turn|Text size)/.test(l.title || "")) l.querySelectorAll("input").forEach(x => { x.disabled = true; }); }));
      }
      if (b.kind !== "text" && !b.pin) kids.push(tbBtn("📌 Lock at bottom", false, async () => {
        if (!await oneBackground(b)) return;
        const k = L.text.blocks.indexOf(b);
        b.locked = true; b.above = false; b.grp = 0;
        L.text.blocks.splice(k, 1); L.text.blocks.unshift(b); sel.i = 0;
        change(); drawToolbar(); placeFrame(); toast("Locked at the bottom: it stays under everything and clicks go to what's on top.");
      }, "Keep it under everything and stop it being clicked or moved on the screen (for backgrounds)"));
      kids.push(
        b.pin ? null : h("select", { title: "Snap to a spot", onchange: e => { b.position = e.target.value; b.x = null; b.y = null; change(); drawToolbar(); } },
          free ? h("option", { value: "", selected: true }, "Placed by hand") : null, opts(POSITION_LABELS, free ? "" : b.position)),
        h("span", { class: "tb-group", title: "What's over / under what when things overlap" },
          h("span", { class: "small muted" }, "Order"),
          tbBtn("⤒", false, () => restack("front"), "Bring to front (over everything)"),
          tbBtn("↑", false, () => restack("up"), "Bring forward (over the next thing it overlaps)"),
          tbBtn("↓", false, () => restack("down"), "Send backward (under the next thing it overlaps)"),
          tbBtn("⤓", false, () => restack("back"), "Send to back (under everything)")),
        tbBtn("Duplicate", false, duplicateSel, "Duplicate (" + key("Ctrl+D") + ")"),
        h("button", { type: "button", class: "small danger", onclick: () => removeBlock(i) }, "Delete"));
      // Stretching and reshaping.
      if (!b.pin) {
        const stretched = !!(b.sx || (b.kind === "image" && b.h) || b.quad);
        kids.push(h("span", { class: "tb-group", title: "Stretch and reshape" },
          tbBtn("⇔ Free stretch", freeStretch, () => { freeStretch = !freeStretch; drawToolbar(); if (freeStretch) toast("Free stretch on: corners change the width and height separately. On a keyboard you can also hold Shift while dragging a corner."); },
            "Corners change the width and height separately (same as holding Shift while you drag a corner)"),
          b.kind === "shape" || b.kind === "image" || b.kind === "text" ? tbBtn("◇ Move corners", cornerMode, () => {
            cornerMode = !cornerMode; drawToolbar(); placeFrame();
            if (cornerMode) toast("Drag any corner dot to reshape it. Tap ◇ Move corners again when you're done.");
          }, "Drag each corner on its own to reshape it (slant, taper, perspective)") : null,
          stretched ? tbBtn("↺ Reset shape", false, () => {
            delete b.sx; delete b.quad; if (b.kind === "image") delete b.h;
            change(); drawToolbar(); toast("Back to its normal shape.");
          }, "Undo stretching and moved corners") : null));
      }
    } else if (isSel("video")) {
      kids.push(h("strong", { class: "small" }, "Video layer"), sw(L.video.enabled, v => { L.video.enabled = v; drawVideo(true); change(); }),
        field("", h("select", { onchange: e => { L.video.region = e.target.value; drawVideo(true); change(); } }, opts(REGION_LABELS, L.video.region))));
    } else if (sel) {
      const names = { specials: "Specials", ticker: "Scrolling ticker", effects: "Effects" };
      const obj = sel.type === "ticker" ? L.text.ticker : L[sel.type];
      kids.push(h("strong", { class: "small" }, names[sel.type]), sw(obj.enabled, v => { obj.enabled = v; if (v && sel.type === "ticker") L.text.enabled = true; change(); drawSide(); }),
        V2 ? h("button", { type: "button", class: "small primary", onclick: () => openTab(tab) }, "⚙ Settings")
          : h("span", { class: "small muted" }, narrowScreen() ? "Settings are in the panel below." : "Settings are in the panel on the left."));
    } else if (touchScreen()) {
      kids.push(h("span", { class: "small muted" }, "Tap something on the screen or a bar in the timeline to edit it. Drag text and pictures to move them, drag the corner dots to resize. Tap again to pick what's underneath. Hold your finger on an empty spot, then drag, to pick several."), h("span", { class: "small muted" }, "Double-tap a text to type on it"));
    } else {
      kids.push(h("span", { class: "small muted" }, "Click something on the screen or a bar in the timeline to edit it. Drag text and pictures to move them, drag the corner dots to resize (hold Shift to stretch the width and height separately). Click again to pick what's underneath."), h("span", { class: "small muted" }, "Double-click a text to type on it"));
    }
    return kids.filter(k => k != null && k !== false);
  }

  // ---------- new layout: the everyday changes in the bar under the design ----------
  const addWords = () => { const body = TEXT_PRESETS.find(p => p[0] === "Body text") || TEXT_PRESETS[0]; addBlock(Object.assign({ text: "Your words here" }, body[2], { fs: 3.6 })); };
  function quickTools(b) {
    const qb = (txt, on, fn, title) => h("button", { type: "button", class: "small" + (on ? " on" : ""), title: title || txt, onclick: fn }, txt);
    const sizeBtns = [qb(b.kind === "text" ? "A−" : "− Smaller", false, () => resizeBy(b, 1 / 1.15), "Smaller"), qb(b.kind === "text" ? "A+" : "+ Bigger", false, () => resizeBy(b, 1.15), "Bigger")];
    const mixable = b.kind === "text" || (b.kind === "shape" && !(SignageOverlay.SHAPES[b.shape] && SignageOverlay.SHAPES[b.shape][4]));
    const mix = mixable ? qb("🌈 Colour mix", gradOpen || !!b.grad, () => togglePanel("gradOpen"), "Mix several colours (a gradient)") : null;
    let kids;
    if (b.kind === "text") {
      kids = [h("textarea", { class: "ed-q-words", rows: 1, maxlength: 600, "aria-label": "Words", oninput: e => { const old = b.text; b.text = e.target.value; remapSpacing(b, old, b.text); change(); } }, b.text),
        h("select", { "aria-label": "Font", title: "Font", onchange: e => {
          if (e.target.value === FONT_MANAGE) { e.target.value = b.font || "sans"; fontsDialog(f2 => { b.font = f2.value; change(); drawToolbar(); }).then(() => drawToolbar()); return; }
          b.font = e.target.value; change();
        } }, fontOpts(b.font || "sans")),
        ...sizeBtns, colorIn(b.color || "#ffffff", v => { b.color = v; change(); }, "Colour"), mix,
        qb("B", !!b.bold, () => { b.bold = !b.bold; b.wt = 0; change(); drawToolbar(); }, "Bold"),
        ...[["left", "⇤"], ["center", "↔"], ["right", "⇥"]].map(([a, l]) => qb(l, b.align === a, () => { b.align = b.align === a ? "" : a; change(); drawToolbar(); }, "Align " + a)),
        qb(menuLabel(b), !!b.cols, () => { b.cols = MENU_NEXT[b.cols || ""]; if (!b.cols) delete b.cols; change(); drawToolbar(); }, MENU_TITLE),
        qb("🖍 Contour", olOpen || !!b.ol, () => togglePanel("olOpen"), "A coloured line round the letters"), linkBtn(b)];
    } else if (b.kind === "image") {
      kids = [h("strong", { class: "small" }, "🖼 Picture"), ...sizeBtns, qb("↻ Turn", false, () => turnSel(90), "Turn a quarter to the right"),
        qb("⇋ Flip", !!b.fh, () => flipSel("h"), "Mirror it sideways"), qb("✂ Crop", !!b.crop, () => cropPicture(b), "Keep only part of the picture")];
    } else {
      const name = b.kind === "video" ? "🎬 Video" : b.kind === "widget" ? "🧩 " + widgetLabel(b) : b.kind === "shape" ? "◆ " + shapeLabel(b) : "Item";
      kids = [h("strong", { class: "small" }, name), ...sizeBtns,
        b.kind === "shape" ? colorIn(b.fill || "#ffffff", v => { b.fill = v; if (!b.fillOpacity) b.fillOpacity = 100; change(); }, "Colour") : null, mix,
        b.kind === "shape" ? qb("🧊 Depth", depthOpen || !!b.dp, () => togglePanel("depthOpen"), "Make it look solid (3D)") : null];
    }
    kids.push(h("button", { type: "button", class: "small danger", title: "Delete", "aria-label": "Delete", onclick: () => removeSelected() }, "🗑"),
      SIMPLE ? null : h("button", { type: "button", class: "small ed-more-btn" + (sheet === "more" ? " on" : ""), onclick: () => { sheet = sheet === "more" ? null : "more"; drawSide(); drawToolbar(); } }, "⚙ More options"),
      qb("✓ Done", false, () => select(null), "Unselect it"));
    if (gradOpen && mixable) kids.push(gradPanel(b));
    if (depthOpen && b.kind === "shape") kids.push(depthPanel(b));
    if (olOpen && b.kind === "text") kids.push(outlinePanel(b));
    return kids;
  }
  function drawQuick() {
    const b = isSel("block") && !multi.size ? L.text.blocks[sel.i] : null;
    let kids;
    if (b && !b.bgl && !b.locked) kids = quickTools(b);
    else if (!sel && !multi.size) kids = [h("span", { class: "small muted ed-q-hint" }, touchScreen() ? "Tap words or a picture on the design to change them. Double-tap text to type on it." : "Click words or a picture on the design to change them. Double-click text to type on it."),
      h("button", { type: "button", class: "small", onclick: addWords }, "✏️ + Add words")];
    else kids = SIMPLE ? simpleTools() : fullTools();
    toolbar.replaceChildren(...swapPanels(kids));
    if (sheet === "more") moreBox.replaceChildren(...(b ? fullTools() : []).filter(k => k != null && k !== false));
  }

  // ---------- side panel ----------
  const TABS = SIMPLE ? [["templates", "Templates"], ["media", "Media"], ["backgrounds", "Backgrounds"], ["ticker", "Ticker"], ["effects", "Effects"]]
    : [["templates", "Templates"], ["ai", "✨ AI"], ["media", "Media"], ["backgrounds", "Backgrounds"], ["shapes", "Shapes"], ["widgets", "Widgets"], ["text", "Text"], ["specials", "Specials"], ["effects", "Effects"], ["video", "Scheduled Backgrounds"]];
  let simpleTab = "templates";
  let chainNext = true;
  // Effect for pictures when none is selected: applied to every picture in the design and to the ones added next.
  const firstPic = L.text.blocks.find(x => x.kind === "image" && x.fx && x.fx !== "none");
  const picFx = { kind: "image", fx: firstPic ? firstPic.fx : "none", fxColor: firstPic ? firstPic.fxColor : "#facc15" };
  let thumbs = [], undo = null, aiBusy = false, aiNote = "", aiPrompt = "", edCat = "all", medScope = "";
  // Templates tab: this client's own templates, or global ones (starts on the client's if it has any).
  let tplScope = templates.some(tp => !tp.global) ? "mine" : "global";
  const LAYER_KEYS = ["video", "specials", "text", "effects"];
  /** Replace the whole design (template or AI). The previous one is kept for Undo until saved or replaced again. */
  function applyDesign(next, label) {
    if (hasScenes()) return applyIntoScene(next, label);
    undo = { layers: JSON.parse(JSON.stringify(L)), label };
    LAYER_KEYS.forEach(k => { L[k] = JSON.parse(JSON.stringify(next[k])); });
    sel = null; drawVideo(true); change(); select(null);
  }
  function undoBar() {
    if (!undo) return null;
    return h("div", { class: "ed-undo" }, h("span", { class: "small" }, undo.label + " applied. Not saved yet."),
      h("button", { type: "button", class: "small", onclick: () => {
        const prev = undo.layers; undo = null;
        LAYER_KEYS.forEach(k => { L[k] = prev[k]; });
        sel = null; drawVideo(true); change(); select(null);
      } }, "Undo"));
  }
  async function saveAsTemplate() {
    const where = (v, title, sub, on) => h("label", { class: "check-row" }, h("input", { type: "radio", name: "where", value: v, checked: on }),
      h("span", {}, h("strong", {}, title), h("div", { class: "small muted" }, sub)));
    const r = await dialog("Save as template",
      h("div", {}, field("Template name", h("input", { name: "name", required: true, maxlength: 60, placeholder: "e.g. Lunch specials" })),
        field("Description (optional)", h("input", { name: "description", maxlength: 200, placeholder: "What it's for" })),
        globalAdmin() ? h("div", { class: "tpl-where" },
          where("mine", "📁 " + clientName() + " templates", "Only this client sees it.", tplScope !== "global"),
          where("global", "🌐 Global templates", "Every client sees it, with all its text, pictures, videos and timing. This client's own pictures and videos in it are added to Global media. Clients who use it get their own copy to change: the template itself never changes.", tplScope === "global")) : null,
        h("p", { class: "small muted", style: "margin:.5rem 0 0" }, "Saves the layers as they are now (text, pictures, specials, effects, timing). The screen itself doesn't change.")),
      { submit: "Save template", onSubmit: f => api("POST", "/layer-templates", { name: f.get("name"), description: f.get("description"), global: f.get("where") === "global", layers: L }) });
    if (!r) return;
    templates = await loadTemplates().catch(() => templates);
    tplScope = r.global ? "global" : "mine"; openTab("templates");
    toast("Saved as template “" + r.name + "”. It's in " + (r.global ? "Global templates, for every client." : clientName() + " templates.")
      + (r.copiedToGlobal ? " " + r.copiedToGlobal + " picture(s)/video(s) were added to Global media." : ""));
  }
  function templatesPanel() {
    const mineT = templates.filter(tp => !tp.global), globalT = templates.filter(tp => tp.global);
    const isG = tplScope === "global";
    const pick = v => { tplScope = v; drawSide(); };
    const out = [undoBar(),
      SIMPLE ? null : h("button", { type: "button", class: "primary", style: "width:100%;margin-bottom:.6rem", onclick: saveAsTemplate }, "💾 Save this design as a template"),
      h("div", { class: "scope-tabs ed-scope", role: "tablist", "aria-label": "Which templates" },
        h("button", { type: "button", role: "tab", class: isG ? "" : "on", "aria-selected": String(!isG), onclick: () => pick("mine") },
          h("strong", {}, "📁 " + clientName()), h("span", { class: "small" }, "This client · " + mineT.length)),
        h("button", { type: "button", role: "tab", class: isG ? "on" : "", "aria-selected": String(isG), onclick: () => pick("global") },
          h("strong", {}, "🌐 Global"), h("span", { class: "small" }, "All clients · " + globalT.length))),
      h("p", { class: "small muted" }, isG
        ? "Templates every client can use. " + (globalAdmin() && !SIMPLE ? "As an admin you can add them (💾 Save → Global) and remove them (×)." : "Pick one to start from, then change the words, colors and positions.")
        : "Templates saved for this client only. Pick one to start from, then change the words, colors and positions.")];
    const shownT = isG ? globalT : mineT;
    if (!shownT.length) out.push(h("div", { class: "sub-item small" }, isG ? "No global templates." : SIMPLE ? "No templates for this client yet. Tap 🌐 Global above for ready-made ones." : "No templates for this client yet. Make a design, then tap 💾 Save this design as a template."));
    const byCat = {};
    shownT.forEach(tp => (byCat[tp.category] = byCat[tp.category] || []).push(tp));
    for (const [cat, list] of Object.entries(byCat)) {
      out.push(h("div", { class: "small muted ed-cat" }, cat));
      out.push(h("div", { class: "ed-templates" }, list.map(tp => {
        const ov = h("div", { class: "pv-overlay" });
        const r = SignageOverlay.REGIONS[tp.layers.video.region] || SignageOverlay.REGIONS.full;
        const box = h("div", { class: "preview ed-thumb" }, h("div", { class: "pv-bg" }),
          h("div", { class: "pv-video ed-thumb-video", style: `left:${r[0]}%;top:${r[1]}%;width:${r[2]}%;height:${r[3]}%` }), ov);
        // Thumbnails skip the animation; the effect is named under the picture instead.
        const still = JSON.parse(JSON.stringify(tp.layers)); still.effects.enabled = false;
        requestAnimationFrame(() => { if (ov.isConnected) thumbs.push(SignageOverlay.render(ov, still, { time: () => 2 })); });
        const fx = tp.layers.effects.enabled ? (EFFECT_LABELS.find(e => e[0] === tp.layers.effects.type) || [, ""])[1] : "";
        const btn = h("button", { type: "button", class: "ed-template", title: tp.description, onclick: async () => {
          if (SIMPLE) return simpleTemplatePick(tp);
          const has = L.specials.enabled || L.text.enabled || L.effects.enabled;
          if (has && !await confirmDlg("Use the “" + tp.name + "” template?", "It replaces this design. You can undo it until you save.", "Use template")) return;
          applyDesign(tp.layers, "Template “" + tp.name + "”");
          toast(tp.global ? "Template applied. Your changes stay on this design only: the global template doesn't change." : "Template applied. Change the words, then save.");
        } }, box, h("strong", { class: "small" }, tp.name), fx ? h("span", { class: "small muted" }, " · " + fx) : null);
        if (!tp.canDelete || SIMPLE) return btn;
        // Saved templates can be deleted; admins remove ready-made ones from the global templates (and can bring them back).
        return h("div", { class: "ed-template-wrap" }, btn, h("button", { type: "button", class: "ed-template-del", title: tp.builtIn ? "Remove from global templates" : "Delete this template", "aria-label": tp.builtIn ? "Remove from global templates" : "Delete this template", onclick: async () => {
          const msg = tp.builtIn ? "It disappears for every client. Screens that used it keep their design. You can bring it back at the bottom of Global templates."
            : tp.global ? "It disappears for every client. Screens that used it keep their design." : "Screens that used it keep their design.";
          if (!await confirmDlg((tp.builtIn ? "Remove the template “" : "Delete the template “") + tp.name + "”?", msg, tp.builtIn ? "Remove" : "Delete")) return;
          try {
            await api("DELETE", tp.builtIn ? "/layer-templates/builtin/" + tp.id : "/layer-templates/" + tp.savedId);
            templates = templates.filter(x => x.id !== tp.id);
            if (tp.builtIn) removedTpl.push({ id: tp.id, name: tp.name, category: tp.category });
            drawSide(); toast(tp.builtIn ? "Removed from global templates." : "Template deleted.");
          } catch (e) { fail(e); }
        } }, "×"));
      })));
    }
    if (isG && globalAdmin() && !SIMPLE && removedTpl.length) out.push(h("div", { class: "sub-item tpl-removed" },
      h("strong", { class: "small" }, "Removed ready-made templates"),
      h("p", { class: "small muted", style: "margin:.2rem 0 .4rem" }, "Clients don't see these. Bring one back to show it again."),
      removedTpl.map(t => h("div", { class: "layer-head" }, h("span", { class: "small" }, t.name + " · " + t.category),
        h("button", { type: "button", class: "small", onclick: async () => {
          try { await api("POST", "/layer-templates/builtin/" + t.id + "/restore"); templates = await loadTemplates(); drawSide(); toast("“" + t.name + "” is back in global templates."); } catch (e) { fail(e); }
        } }, "Bring back")))));
    return out;
  }
  const AI_EXAMPLES = ["Taco Tuesday: 3 tacos and a drink for $7.99, festive look",
    "Morning coffee menu: latte $4.50, cold brew $4, croissant $3.25",
    "Grand opening this Saturday at 10 AM, free samples all day",
    "Holiday hours: Dec 24 close at 3 PM, closed Dec 25, gift cards available"];
  function aiPanel() {
    const out = [undoBar()];
    if (!aiStatus.enabled) {
      out.push(h("div", { class: "sub-item" }, h("strong", {}, "The AI designer is off"),
        h("p", { class: "small muted" }, isStaff()
          ? "To turn it on, add ANTHROPIC_API_KEY (from console.anthropic.com) in Render → signage-portal → Environment. Each request is billed by Anthropic to that account, usually a few cents. Each client can make " + (aiStatus.limit || 40) + " requests a day (AI_DAILY_LIMIT)."
          : "Ask your provider to turn it on."),
        h("p", { class: "small muted" }, "Meanwhile, the Templates tab has ready-made designs.")));
      return out;
    }
    const ta = h("textarea", { rows: 5, maxlength: 2000, placeholder: "Describe the screen: what to promote, prices, dates, the look you want…",
      oninput: e => { aiPrompt = e.target.value; } }, aiPrompt);
    const note = h("p", { class: "small" }, aiNote);
    const go = mode => async () => {
      if (!ta.value.trim()) return fail(new Error("Describe what the screen should show first."));
      if (mode === "design" && (L.specials.enabled || L.text.enabled || L.effects.enabled)
        && !await confirmDlg("Replace this design?", "The AI makes a whole new design. You can undo it until you save.", "Design it")) return;
      aiBusy = true; aiNote = ""; drawSide();
      try {
        const r = await api("POST", "/ai/design", { prompt: ta.value, mode, current: L });
        aiStatus.left = r.left;
        aiNote = r.summary;
        applyDesign(r.layers, mode === "design" ? "AI design" : "AI words");
      } catch (e) { fail(e); } finally { aiBusy = false; drawSide(); }
    };
    if (aiNote) out.push(h("div", { class: "sub-item ed-ai-note" }, h("strong", { class: "small" }, "✨ "), note));
    out.push(h("p", { class: "small muted" }, "Describe the screen and Claude (AI) designs it with your words, prices and pictures. Check the result before saving: the AI only uses prices you give it."),
      field("What should the screen show?", ta),
      h("div", { class: "ed-examples" }, AI_EXAMPLES.map(x => h("button", { type: "button", class: "small", onclick: () => { aiPrompt = x; ta.value = x; } }, x))),
      aiBusy ? h("p", { class: "small" }, h("span", { class: "spinner" }), " The AI is designing… this takes about 20 to 60 seconds.")
        : h("div", { class: "stack", style: "gap:.5rem" },
          h("button", { type: "button", class: "primary", onclick: go("design") }, "✨ Design the whole screen"),
          h("button", { type: "button", onclick: go("content") }, "Write new words, keep my layout")),
      aiStatus.left !== null && aiStatus.left !== undefined ? h("p", { class: "small muted" }, aiStatus.left + " AI requests left today for this client.") : null);
    return out;
  }
  const tabsBar = h("div", { class: "ed-tabs" });
  const panel = h("div", { class: "ed-panel" });
  const sheetHead = h("div", { class: "ed-sheet-head" }), dockTabs = h("div", { class: "ed-dock-tabs", role: "tablist" });
  const side = h("div", { class: "card ed-side" }, V2 ? sheetHead : tabsBar, panel);
  // ---- Media tab: upload pictures and videos from the computer without leaving the designer.
  let uploading = false;
  const upLabel = h("div", { class: "small" }), upProg = h("div", {});
  const upInput = h("input", { type: "file", multiple: true, accept: "image/*,video/*", class: "hidden",
    onchange: e => { const files = [...e.target.files]; e.target.value = ""; uploadHere(files); } });
  /** Put a library picture or video on the design (the same as clicking it in the Media tab). */
  function placeMedia(m) {
    const b = isSel("block") && L.text.blocks[sel.i].kind === "image" ? L.text.blocks[sel.i] : null;
    // Simple mode: with a picture selected, a library picture takes its place (same spot and size).
    if (SIMPLE && b && m.kind !== "video" && m.category !== "background") {
      b.mediaId = m.id; b.image = { src: m.src, name: m.name }; change(); drawSide(); toast("Picture swapped.");
      return;
    }
    if (m.kind === "video") return addVideo(m);
    if (b && chainNext) return addAfter(b, m);
    if (m.category === "background") return addBackground(m);
    return addBlock({ kind: "image", mediaId: m.id, image: { src: m.src, name: m.name }, w: m.category === "shape" ? 20 : 30, x: 35, y: 30, text: "", fx: picFx.fx, fxColor: picFx.fxColor });
  }
  async function uploadHere(files) {
    if (uploading || !files.length) return;
    const ok = files.filter(f => /^(image|video)\//.test(f.type));
    if (!ok.length) return fail(new Error("Choose pictures or videos (JPG, PNG, GIF, WebP, MP4, WebM, MOV)."));
    if (ok.length > 20) return fail(new Error("Upload up to 20 files at a time."));
    uploading = true;
    upLabel.textContent = "Uploading " + ok.length + " file(s)…"; upProg.style.width = "0%";
    drawSide();
    try {
      // On a picture category (Backgrounds, PNG files, Shapes), new pictures go into that category.
      const cat = PICTURE_CATS.some(([k]) => k === edCat) ? edCat : null;
      const toGlobal = medScope === "global" && globalAdmin();
      const added = await uploadMediaFiles(ok, { category: cat, global: toGlobal, onProgress: p => { upProg.style.width = p + "%"; upLabel.textContent = "Uploading… " + p + "%"; } });
      uploading = false;
      const fresh = added.filter(m => !media.some(x => x.id === m.id));
      media.unshift(...fresh);
      images.unshift(...fresh.filter(m => m.kind === "image"));
      if (added.length && added.every(m => m.global)) medScope = "global";
      if (edCat !== "all" && !added.some(m => m.category === edCat)) edCat = "all";
      const reused = added.some(m => m.reused) ? " (already in Global media, so it was used from there: no extra space)" : "";
      if (added.length === 1) { placeMedia(added[0]); toast(reused ? "Placed on the screen" + reused + "." : toGlobal ? "Uploaded to global media and placed on the screen. Every client can use it now." : "Uploaded and placed on the screen. It's in the Media library too."); }
      else toast("Uploaded " + added.length + " file(s)" + reused + ". Click one to place it on the screen.");
      drawSide();
    } catch (e) { uploading = false; drawSide(); fail(e); }
  }
  side.addEventListener("dragover", e => { if (tab !== "media" || !e.dataTransfer.types.includes("Files")) return; e.preventDefault(); side.classList.add("drop-over"); });
  side.addEventListener("dragleave", e => { if (!side.contains(e.relatedTarget)) side.classList.remove("drop-over"); });
  side.addEventListener("drop", e => {
    side.classList.remove("drop-over");
    if (tab !== "media" || !e.dataTransfer.files.length || (medScope === "global" && !globalAdmin())) return;
    e.preventDefault(); uploadHere([...e.dataTransfer.files]);
  });
  function looksFields(b, title, after) {
    const on = b.fx && b.fx !== "none";
    const done = () => { if (after) after(); change(); };
    return h("div", {},
      h("div", { class: "small muted ed-cat" }, title || (b.kind === "image" ? "Picture effect" : b.kind === "shape" ? "Shape effect" : "Text effect")),
      h("div", { class: "ed-fx" }, TEXT_FX_LABELS.map(([v, l]) => h("button", { type: "button", class: (b.fx || "none") === v ? "on" : "",
        onclick: () => { if (b.fx !== v && TEXT_FX_COLORS[v]) b.fxColor = TEXT_FX_COLORS[v]; b.fx = v; done(); drawSide(); } }, l))),
      on && b.fx !== "grow" && b.fx !== "spin" ? h("div", { class: "colors" }, colorIn(b.fxColor || "#facc15", v => { b.fxColor = v; done(); },
        b.fx === "shadow" ? "Shadow color" : b.fx === "shine" ? "Shine color" : "Glow color")) : null,
      b.fx === "neon" && b.kind !== "image" ? h("p", { class: "small muted", style: "margin:.25rem 0 0" }, "Tip: neon looks best with white or light text and no box.") : null);
  }
  function timingFields(b) {
    const len = T();
    const tracks = [...new Set(L.text.blocks.map(x => x.track || 0))].sort((a, c) => c - a);
    const timed = () => { if (!L.text.cycle) L.text.cycle = len; };
    return h("div", {},
      h("div", { class: "row" },
        field("Entrance", h("select", { onchange: e => { b.enter = e.target.value; timed(); change(); } }, opts(ENTER_LABELS, b.enter || "none"))),
        field("Exit", h("select", { onchange: e => { b.exit = e.target.value; timed(); change(); } }, opts(EXIT_LABELS, b.exit || "none")))),
      h("div", { class: "row", style: "align-items:flex-end" },
        field("Transition length", h("select", { onchange: e => { b.td = Number(e.target.value); change(); } }, opts(TD_OPTIONS, b.td || 1))),
        field("Timeline row", h("select", { onchange: e => { b.track = e.target.value === "new" ? nextTrack() : Number(e.target.value); change(); } },
          tracks.map((t, k) => h("option", { value: t, selected: t === (b.track || 0) }, "Row " + (k + 1))), h("option", { value: "new" }, "+ New row"))),
        h("button", { type: "button", class: "small", style: "margin-bottom:.75rem", title: "Play this part of the timeline",
          onclick: () => { playhead = Math.max(0, (b.from || 0) - 0.5); updatePlayhead(); setPlaying(true); } }, "▶ Preview")),
      h("p", { class: "small muted", style: "margin:0 0 .5rem" }, "Tip: put pictures on the same timeline row and let their bars overlap. The overlap becomes the transition (a crossfade unless you pick one)."),
      h("div", { class: "row" },
      h("div", { class: "field" }, h("label", {}, "Show from (s)"), h("input", { type: "number", min: 0, max: len, step: 0.5, value: b.from || 0,
        oninput: e => { if (!L.text.cycle) L.text.cycle = len; b.from = clampN(Number(e.target.value) || 0, 0, len); if (b.to && b.to <= b.from) b.to = 0; change(); } })),
      h("div", { class: "field" }, h("label", {}, "Until (s)"), h("input", { type: "number", min: 0, max: len, step: 0.5, value: b.to || len,
        oninput: e => { if (!L.text.cycle) L.text.cycle = len; const v = clampN(Number(e.target.value) || len, 0, len); b.to = v >= len ? 0 : v; change(); } }))));
  }
  function drawSide() {
    thumbs.forEach(o => o.destroy()); thumbs = [];
    // Simple mode has only two tabs: anything else (e.g. after selecting a text) keeps the last one.
    if (SIMPLE) { if (TABS.some(([k]) => k === tab)) simpleTab = tab; else tab = simpleTab; }
    tabsBar.replaceChildren(...TABS.map(([k, l]) => h("button", { type: "button", class: tab === k ? "on" : "", onclick: () => { tab = k; drawSide(); } }, l)));
    const kids = [];
    if (tab === "media") {
      const b = isSel("block") && L.text.blocks[sel.i].kind === "image" ? L.text.blocks[sel.i] : null;
      // Two libraries, like Templates: this client's own pictures and videos, and global media shared with every client.
      const allPics = images.concat(media.filter(m => m.kind === "video"));
      const mineN = allPics.filter(m => !m.global).length, globalN = allPics.length - mineN;
      if (!medScope) medScope = !mineN && globalN ? "global" : "mine";
      const isG = medScope === "global";
      const pickScope = v => { medScope = v; edCat = "all"; drawSide(); };
      kids.push(h("div", { class: "scope-tabs ed-scope", role: "tablist", "aria-label": "Which media" },
        h("button", { type: "button", role: "tab", class: isG ? "" : "on", "aria-selected": String(!isG), onclick: () => pickScope("mine") },
          h("strong", {}, "📁 " + clientName()), h("span", { class: "small" }, "This client · " + mineN)),
        h("button", { type: "button", role: "tab", class: isG ? "on" : "", "aria-selected": String(isG), onclick: () => pickScope("global") },
          h("strong", {}, "🌐 Global"), h("span", { class: "small" }, "All clients · " + globalN))),
        h("p", { class: "small muted" }, isG
          ? "Pictures and videos every client can use. They're used straight from Global media, so nothing is copied and no extra space is taken."
          : "Pictures and videos for this client only."));
      if (!isG || globalAdmin()) kids.push(h("div", { class: "ed-upload" },
        h("button", { type: "button", class: "primary small", disabled: uploading, onclick: () => upInput.click() }, isG ? "⬆ Upload to global media" : "⬆ Upload from computer"),
        h("div", { class: "small muted" }, uploading ? "" : "or drag pictures and videos here"),
        uploading ? h("div", { class: "ed-upload-prog" }, upLabel, h("div", { class: "progress" }, upProg)) : null, upInput));
      if (SIMPLE) kids.push(h("p", { class: "small simple-hint" }, b ? "👇 Tap a picture to put it in place of the selected one." : "👇 Tap a picture or video to put it on the screen."));
      else if (b) kids.push(h("div", { class: "sub-item" }, h("div", { class: "layer-head" }, h("strong", { class: "small" }, "Selected picture"),
        h("button", { type: "button", class: "small", onclick: () => { sel = null; select(null); drawSide(); } }, "Unselect")), looksFields(b), timingFields(b)));
      else kids.push(h("div", { class: "sub-item" }, looksFields(picFx, "Picture effect (all pictures)", () =>
        L.text.blocks.forEach(x => { if (x.kind === "image") { x.fx = picFx.fx; x.fxColor = picFx.fxColor; } })),
        h("p", { class: "small muted", style: "margin:.25rem 0 0" }, "Applies to every picture on this design and the ones you add. Tap one picture first to give it its own effect.")));
      if (b && !SIMPLE) kids.push(h("label", { class: "check-row" }, h("input", { type: "checkbox", checked: chainNext, onchange: e => { chainNext = e.target.checked; drawSide(); } }),
        "Add the next picture after this one (same spot, same row: a slideshow)"));
      if (!SIMPLE) kids.push(h("p", { class: "small muted" }, b && chainNext ? "Click a picture to show it after the selected one." : "Click a picture to place it on the screen (logos, food photos, price boards)."));
      // Library categories: pictures, backgrounds (fill the screen, behind everything), PNG files, shapes.
      const pics = allPics.filter(m => !!m.global === isG);
      if (pics.length) kids.push(categoryChips(pics, edCat, k => { edCat = k; drawSide(); }, ["all", "video", "picture", "background", "png", "shape"]));
      const catImgs = edCat === "all" ? pics : pics.filter(m => m.category === edCat);
      if (edCat === "video") kids.push(h("p", { class: "small muted", style: "margin:0 0 .4rem" }, isWall ? "A video can go anywhere on the wall, even across the TVs: they all keep it in step." : "Tap a video to put it on the screen. It loops; size it with the dots."));
      if (edCat === "background") kids.push(h("p", { class: "small muted", style: "margin:0 0 .4rem" }, "A background fills the screen, behind all the other pictures and text."));
      kids.push(catImgs.length ? h("div", { class: "ed-imgs" }, catImgs.map(m => h("button", { type: "button", title: m.name + (m.global ? " · Global media" : ""), class: m.global ? "ed-global" : null, onclick: () => placeMedia(m) },
        m.kind === "video" ? h("span", { class: "ed-vthumb" }, h("video", { src: m.src + "#t=1", muted: true, preload: "metadata" }), h("span", {}, "🎬")) : h("img", { src: m.src, alt: m.name, loading: "lazy" }))))
        : h("p", { class: "small" }, pics.length ? "Nothing in this category yet." + (!isG || globalAdmin() ? " Upload some with the button above." : "")
          : isG ? "No global media yet." + (globalAdmin() ? " Upload some with the button above." : "") : "No pictures yet. Upload some with the button above, or use one from 🌐 Global."));
      kids.push(h("p", { class: "small muted" }, "For pictures that take turns, add them one after another (keep a picture selected and tap the next one)."));
    } else if (tab === "widgets") {
      const b = isSel("block") && L.text.blocks[sel.i].kind === "widget" ? L.text.blocks[sel.i] : null;
      if (b) {
        const m = media.find(x => x.id === b.mediaId);
        kids.push(h("div", { class: "sub-item" },
          h("div", { class: "layer-head" }, h("strong", { class: "small" }, "Selected widget: " + widgetLabel(b)),
            h("button", { type: "button", class: "small", onclick: () => { sel = null; select(null); drawSide(); } }, "Unselect")),
          m ? h("button", { type: "button", class: "small", onclick: () => editWidget(b, m) }, "⚙ Widget settings (colours, city, feed…)") : null,
          h("p", { class: "small muted", style: "margin:.4rem 0 0" }, "Changing its settings changes this widget everywhere it's used. Drag the dots on the screen to size it."),
          timingFields(b)));
      }
      const mine = designWidgets();
      kids.push(h("p", { class: "small muted" }, mine.length ? "Tap a widget to put it on the screen. Then move it, size it, order it, time it, like a picture." : "No widgets yet: make one below."));
      if (mine.length) kids.push(h("div", { class: "ed-widgets" }, mine.map(m => h("button", { type: "button", title: m.name, onclick: () => addWidget(m) },
        thumb(m, "mini"), h("span", { class: "small" }, m.name)))));
      kids.push(h("div", { class: "small muted ed-cat", style: "margin-top:.6rem" }, "Make a new widget"),
        h("div", { class: "ed-newwidgets" }, Object.entries(WIDGET_TYPES).map(([type, T]) => h("button", { type: "button", class: "small", onclick: async () => {
          const r = await widgetDialog(type, null, { stay: true });
          if (r) { media.unshift(r); addWidget(r); toast("Widget made and placed on the screen."); }
        } }, T.icon + " " + T.name))));
    } else if (tab === "backgrounds") {
      const bgb = bgBlock();
      // (a template's own background becomes a Backgrounds-tab one once it's changed here)
      const bgChanged = () => { bgb.bgl = true; change(); };
      kids.push(h("p", { class: "small muted" }, "A background fills the whole screen, behind everything else. " + (hasScenes() ? "Each slide can have its own: this one is for the slide being shown. " : "") + "Pick one below, or make your own."));
      if (bgb) {
        const mixed = !!bgb.grad;
        kids.push(h("div", { class: "sub-item" },
          h("div", { class: "layer-head" }, h("strong", { class: "small" }, "🎨 " + (hasScenes() ? "This slide's background" : "This design's background")),
            h("button", { type: "button", class: "small danger", onclick: removeBackground }, "Remove")),
          h("div", { class: "ge-row" },
            h("button", { type: "button", class: "small" + (mixed ? "" : " on"), onclick: () => { if (mixed) { bgb.fill = bgb.grad.stops[0][0]; delete bgb.grad; bgChanged(); drawSide(); } } }, "■ One colour"),
            h("button", { type: "button", class: "small" + (mixed ? " on" : ""), onclick: () => { if (!mixed) { bgb.grad = lin(135, [[bgb.fill || "#2563eb", 0], ["#7c3aed", 100]]); bgChanged(); drawSide(); } } }, "🌈 Colour mix")),
          mixed ? gradEditor(bgb.grad, () => bgChanged())
            : h("div", {}, h("div", { class: "ge-row" }, colorIn(bgb.fill || "#000000", v => { bgb.fill = v; bgChanged(); }, "Colour")),
              h("div", { class: "ge-palette" }, PALETTE.map(c => h("button", { type: "button", class: "ge-sw" + (c === bgb.fill ? " on" : ""), title: c, "aria-label": c, style: "background:" + c, onclick: () => { bgb.fill = c; bgChanged(); drawSide(); } }))))));
      }
      kids.push(h("div", { class: "small muted ed-cat" }, "Solid colours"),
        h("div", { class: "bg-grid" }, SOLID_BGS.map(c => h("button", { type: "button", class: "bg-tile", title: c, "aria-label": "Background " + c, style: "background:" + c, onclick: () => setBackground({ fill: c }) }))),
        h("div", { class: "small muted ed-cat" }, "Colour mixes"),
        h("div", { class: "bg-grid" }, GRADIENTS.map(([name, g]) => h("button", { type: "button", class: "bg-tile", title: name, "aria-label": name, style: "background-image:" + SignageOverlay.gradCss(g), onclick: () => setBackground({ grad: g }) },
          h("span", {}, name)))),
        bgb ? null : h("button", { type: "button", class: "small", style: "margin-top:.6rem", onclick: () => setBackground({ grad: lin(135, [["#2563eb", 0], ["#7c3aed", 100]]) }) }, "🌈 Make my own colour mix"),
        h("p", { class: "small muted", style: "margin-top:.6rem" }, "For a photo behind everything, use Media → Backgrounds."));
    } else if (tab === "shapes") {
      const b = isSel("block") && L.text.blocks[sel.i].kind === "shape" ? L.text.blocks[sel.i] : null;
      if (b) {
        const num = (label, min, max, step, val, set, fmt) => {
          const out = h("span", { class: "sp-val" }, fmt(val));
          return h("label", { class: "sp-row" }, h("span", {}, label), h("input", { type: "range", min, max, step, value: val, oninput: e => { set(Number(e.target.value)); out.textContent = fmt(Number(e.target.value)); change(); } }), out);
        };
        const pct = v => Math.round(v) + "%";
        kids.push(h("div", { class: "sub-item" },
          h("div", { class: "layer-head" }, h("strong", { class: "small" }, "Selected shape: " + shapeLabel(b)),
            h("button", { type: "button", class: "small", onclick: () => { sel = null; select(null); drawSide(); } }, "Unselect")),
          h("div", { class: "small muted ed-cat" }, "Inside"),
          h("div", { class: "row", style: "gap:.6rem;align-items:center" }, colorIn(b.fill, v => { b.fill = v; if (!b.fillOpacity) b.fillOpacity = 100; change(); drawToolbar(); }, "Colour"),
            h("button", { type: "button", class: "small" + (b.fillOpacity ? "" : " on"), onclick: () => { b.fillOpacity = b.fillOpacity ? 0 : 100; change(); drawSide(); drawToolbar(); } }, b.fillOpacity ? "No inside" : "Fill the inside")),
          num("See-through", 0, 100, 1, 100 - b.fillOpacity, v => { b.fillOpacity = 100 - v; }, pct),
          h("div", { class: "small muted ed-cat" }, "Border"),
          h("div", { class: "row", style: "gap:.6rem;align-items:center" }, colorIn(b.stroke, v => { b.stroke = v; if (!b.sw) b.sw = 0.4; change(); drawSide(); drawToolbar(); }, "Colour")),
          num("Thickness", 0, 3, 0.05, b.sw || 0, v => { b.sw = v; }, v => v ? v.toFixed(2) : "none"),
          h("div", { class: "small muted ed-cat" }, "Size (or drag the dots on the screen)"),
          num("Width", 0.5, 300, 0.5, b.w || 18, v => { b.w = v; }, pct),
          num("Height", 0.2, 200, 0.2, b.h || 18, v => { b.h = v; }, v => v.toFixed(1)),
          h("p", { class: "small muted", style: "margin:.1rem 0 .4rem" }, "It can be bigger than the screen or hang off the edge: the screen cuts it off."),
          h("div", { class: "small muted ed-cat" }, "Turn"),
          num("Angle", -180, 180, 1, b.rot || 0, v => { b.rot = v; drawToolbar(); }, v => Math.round(v) + "°"),
          h("div", { class: "row", style: "gap:.35rem;flex-wrap:wrap" },
            ...[["↺ 90°", -90], ["↻ 90°", 90], ["↻ 45°", 45]].map(([l, d]) => h("button", { type: "button", class: "small", onclick: () => { b.rot = (((b.rot || 0) + d) + 540) % 360 - 180; change(); drawSide(); drawToolbar(); } }, l)),
            h("button", { type: "button", class: "small", onclick: () => { b.rot = 0; change(); drawSide(); drawToolbar(); } }, "Straight"))),
          h("div", { class: "sub-item" }, looksFields(b, "Shape effect"), timingFields(b)));
      }
      kids.push(h("p", { class: "small muted" }, "Tap a shape to put it on the screen. Then change its inside colour, its border and its size."));
      kids.push(h("div", { class: "ed-shapes" }, Object.keys(SignageOverlay.SHAPES).map(k => {
        const S = SignageOverlay.SHAPES[k];
        return h("button", { type: "button", title: S[0], "aria-label": S[0], onclick: () => addBlock({ kind: "shape", shape: k, text: "", w: S[2], h: S[3], x: 50 - S[2] / 2, y: 35,
          fill: "#dc2626", fillOpacity: 100, stroke: "#ffffff", sw: S[4] ? 0.6 : 0, bgOpacity: 0, fx: "none" }) },
          h("span", { class: "ed-shape-ic", html: SignageOverlay.shapeSvg({ shape: k, fill: "#94a3b8", fillOpacity: 100, stroke: "#94a3b8", sw: S[4] ? 0.25 : 0 }) }),
          h("span", { class: "small" }, S[0]));
      })));
    } else if (tab === "text" || tab === "ticker") {
      // Simple mode's Ticker tab: only the scrolling ticker part of the Text tab.
      const b = tab === "text" && isSel("block") && L.text.blocks[sel.i].kind === "text" ? L.text.blocks[sel.i] : null;
      if (b) {
        kids.push(h("div", { class: "sub-item" },
          field("Selected text", textBox = h("textarea", { rows: 4, maxlength: 600, "data-i": String(sel.i), wrap: "off", class: "one-line-ta",
            oninput: e => { const old = b.text; b.text = e.target.value; remapSpacing(b, old, b.text); change(); },
            // Highlighting part of the text: the Spacing sliders then change only that part.
            onselect: () => { typedRange = null; partMaybeChanged(); },
            onkeyup: () => partMaybeChanged(),
            onmouseup: () => setTimeout(partMaybeChanged, 0),
            ontouchend: () => setTimeout(partMaybeChanged, 300),
            // Right-click on highlighted words: line spacing for those lines, letter spacing for those letters.
            oncontextmenu: e => {
              const t = e.currentTarget, s0 = t.selectionStart, e0 = t.selectionEnd;
              if (e0 <= s0) return;
              e.preventDefault();
              textMenu(e.clientX, e.clientY, b, s0, e0);
            } }, b.text)),
          priceButton(textBox, (v, lines) => { const old = b.text; b.text = v; remapSpacing(b, old, b.text); if (lines && !b.cols) { b.cols = "space"; drawToolbar(); } change(); }),
          looksFields(b), timingFields(b)));
      }
      if (tab === "text") kids.push(h("div", { class: "ed-presets" }, h("div", { class: "small muted", style: "margin-bottom:.4rem" }, "Add text"),
        TEXT_PRESETS.map(([label, text, st]) => h("button", { type: "button", onclick: () => addBlock(Object.assign({ text }, st)) },
          h("span", { style: "font-weight:" + (st.bold ? 700 : 400) + ";font-size:" + Math.min(1.3, 0.75 + st.fs / 12) + "rem" }, label)))));
      lists();
      const tx = L.text, many = tx.tickers.length > 1;
      kids.push(h("div", { class: "layer-head", style: "margin-top:1rem" }, h("strong", {}, many ? "Scrolling tickers" : "Scrolling ticker"),
        sw(tx.ticker.enabled, v => { tx.ticker.enabled = v; if (v) L.text.enabled = true; change(); drawToolbar(); })));
      tx.tickers.forEach((tk, k) => kids.push(h("div", { class: "sub-item" + (isSel("ticker", k) ? " ed-cur" : "") },
        many ? h("div", { class: "layer-head" }, h("strong", { class: "small" }, "Ticker " + (k + 1)),
          h("button", { type: "button", class: "small danger", onclick: () => { tx.tickers.splice(k, 1); if (isSel("ticker")) sel = null; change(); drawSide(); drawToolbar(); } }, "Remove")) : null,
        field("Messages (one per line)", h("textarea", { rows: 3, maxlength: 1000, placeholder: "Free Wi-Fi\nAsk about catering!", oninput: e => { tk.text = e.target.value; change(); } }, tk.text)),
        h("div", { class: "row" },
          field("Where", h("select", { onchange: e => { tk.position = e.target.value; change(); } }, opts([["bottom", "Bottom"], ["top", "Top"]], tk.position))),
          field("Speed", h("select", { onchange: e => { tk.speed = e.target.value; change(); } }, opts([["slow", "Slow"], ["normal", "Normal"], ["fast", "Fast"]], tk.speed))),
          field("Size", h("select", { onchange: e => { tk.size = e.target.value; change(); } }, opts(SIZE_LABELS, tk.size)))),
        h("div", { class: "colors" }, colorIn(tk.color, v => { tk.color = v; change(); }, "Text"), colorIn(tk.bg, v => { tk.bg = v; change(); }, "Bar")),
        SIMPLE ? null : spanFields(tk))));
      if (tx.tickers.length < 8 && !SIMPLE) kids.push(h("button", { type: "button", class: "small", onclick: () => {
        const last = tx.tickers[tx.tickers.length - 1];
        tx.tickers.push(Object.assign({}, last, { text: "", from: 0, to: 0 }));
        tx.ticker.enabled = true; L.text.enabled = true; sel = { type: "ticker", i: tx.tickers.length - 1 }; change(); drawSide(); drawToolbar();
      } }, "+ Add another ticker"));
      if (!SIMPLE) kids.push(h("p", { class: "small muted" }, "Tickers can take turns or show together: set each one's time here or drag its bar on the timeline. Two at the same edge at the same time sit one above the other."));
    } else if (tab === "templates") {
      kids.push(...templatesPanel().filter(Boolean));
    } else if (tab === "ai") {
      kids.push(...aiPanel().filter(Boolean));
    } else if (tab === "specials") {
      kids.push(specialsPanel());
    } else if (tab === "effects") {
      lists();
      const fxAll = L.effects;
      if (isSel("effects") && sel.i !== undefined) efIdx = sel.i;
      if (efIdx >= fxAll.items.length) efIdx = 0;
      const ef = Object.assign(fxAll.items[efIdx], { enabled: fxAll.enabled });
      const pickFx = k => { efIdx = k; sel = { type: "effects", i: k }; drawSide(); drawTimeline(); };
      // Several effects: each one has its own time on the timeline (or runs the whole time).
      if (fxAll.enabled && !SIMPLE) kids.push(h("div", { class: "ed-fxlist" },
        fxAll.items.map((x, k) => h("button", { type: "button", class: k === efIdx ? "on" : "", onclick: () => pickFx(k) },
          h("span", {}, (k + 1) + ". "), h("span", {}, effectName(x.type)), x.from || x.to ? h("span", {}, " · " + fmtT(x.from || 0) + "–" + fmtT(x.to || T())) : null)),
        fxAll.items.length < 6 ? h("button", { type: "button", class: "small", onclick: () => {
          const used = new Set(fxAll.items.map(x => x.type)), next = (EFFECT_LABELS.find(([v]) => !used.has(v)) || EFFECT_LABELS[0])[0];
          fxAll.items.push(Object.assign({}, fxAll.items[efIdx], { type: next, from: 0, to: 0, banner: "", mediaId: null, image: null }));
          change(); pickFx(fxAll.items.length - 1);
        } }, "+ Add another effect") : null));
      if (fxAll.enabled && fxAll.items.length > 1 && !SIMPLE) kids.push(h("div", { class: "layer-head" }, h("strong", { class: "small" }, "Effect " + (efIdx + 1)),
        h("button", { type: "button", class: "small danger", onclick: () => { fxAll.items.splice(efIdx, 1); efIdx = 0; if (isSel("effects")) sel = null; change(); drawSide(); drawToolbar(); } }, "Remove")));
      const setOn = v => { fxAll.enabled = v; ef.enabled = v; };
      kids.push(h("div", { class: "ed-fx" },
        h("button", { type: "button", class: ef.enabled ? "" : "on", title: "Turn all effects off", onclick: () => { setOn(false); change(); drawSide(); drawToolbar(); } }, "None"),
        EFFECT_LABELS.concat(SCENE_LABELS).map(([v, l]) => h("button", { type: "button", class: ef.enabled && ef.type === v ? "on" : "",
          onclick: () => { setOn(true); ef.type = v; change(); drawSide(); drawToolbar(); } }, l))),
        ef.enabled && !SIMPLE ? spanFields(ef) : null,
        ef.enabled && ef.type === "santa" ? h("div", { class: "row" },
          field("Santa flies by", h("select", { onchange: e => { ef.every = Number(e.target.value); change(); } }, opts(EVERY_OPTIONS, ef.every))),
          h("label", { class: "check-row", style: "align-self:flex-end" }, h("input", { type: "checkbox", checked: ef.snow, onchange: e => { ef.snow = e.target.checked; change(); } }), "Falling snow too")) : null,
        ef.enabled && ef.type === "plane" ? planeFields(ef, images, change) : null,
        ef.enabled && ef.type === "lights" ? field("How the lights blink", h("select", { onchange: e => { ef.pattern = e.target.value; change(); } }, opts(LIGHT_PATTERNS, ef.pattern || "twinkle"))) : null,
        ef.enabled && ef.type === "fireworks" ? field("Firework shape", h("select", { onchange: e => { ef.shape = e.target.value; change(); } }, opts(FIREWORK_SHAPES, ef.shape || "mixed"))) : null,
        ef.enabled && (ef.type === "rain" || ef.type === "wiper") ? field("How much rain", h("select", { onchange: e => { ef.rain = Number(e.target.value); change(); } }, opts(RAIN_LEVELS, ef.rain || 3))) : null,
        ef.enabled && ef.type === "wiper" ? field("The wiper cleans the screen", h("select", { onchange: e => { ef.wipe = Number(e.target.value); change(); } }, opts(WIPE_OPTIONS, ef.wipe || 10))) : null,
        ef.enabled && (ef.type === "plane" || ef.type === "rain" || ef.type === "wiper") ? null : field("Amount", h("select", { onchange: e => { ef.intensity = e.target.value; change(); } }, opts([["light", "Light"], ["medium", "Medium"], ["heavy", "Heavy"]], ef.intensity))),
        ef.enabled && (ef.type === "plane" || ef.type === "rain" || ef.type === "wiper" || ef.type === "lights") ? null : h("div", { class: "colors" }, colorIn(ef.color, v => { ef.color = v; change(); }, "Color (snow, sparkles, bubbles, hearts, stars)")),
        h("div", { class: "sub-item" }, h("strong", { class: "small" }, "🧱 Video wall effects"),
          h("p", { class: "small muted", style: "margin:.25rem 0 .5rem" }, "On a video wall, effects fly across all its screens: Santa's sleigh or the plane enters on one TV and leaves on the next. Set them on the wall's page."),
          h("a", { class: "btn small", href: base() + "/walls" }, "Open video walls")));
    } else if (!isSlide) {
      // Screens and channels: the design fills the screen on this background colour (or a background picture from Media).
      kids.push(h("div", { class: "layer-head" }, h("strong", {}, "Background")),
        h("div", { class: "row", style: "gap:.6rem;align-items:center" }, colorIn(L.background || "#000000", v => { L.background = v; paintBg(); change(); }, "Background colour"),
          L.background ? h("button", { type: "button", class: "small", onclick: () => { L.background = ""; paintBg(); change(); drawSide(); } }, "Black (none)") : null),
        h("p", { class: "small muted" }, "The design fills the whole screen on this colour. For a picture behind everything, use Media → Backgrounds."),
        ...holidaysPanel());
    } else if (isSlide) {
      kids.push(h("div", { class: "layer-head" }, h("strong", {}, "Slide background")),
        field("Background colour", colorIn(slideBg, v => { slideBg = v; paintBg(); change(); }, "Background")),
        h("p", { class: "small muted" }, "This is a full-screen slide made from a template. Its pictures, text, specials and effects go on top of this colour."),
        s.usedIn && s.usedIn.length ? h("p", { class: "small muted" }, "In: " + s.usedIn.map(p => p.name).join(", ")) : null);
    } else {
      kids.push(h("div", { class: "layer-head" }, h("strong", {}, "Video layer"), sw(L.video.enabled, v => { L.video.enabled = v; drawVideo(true); change(); drawToolbar(); })),
        field("Area on the screen", h("select", { onchange: e => { L.video.region = e.target.value; drawVideo(true); change(); } }, opts(REGION_LABELS, L.video.region))),
        null);
    }
    panel.replaceChildren(...kids.filter(k => k != null && k !== false));
    if (V2) drawDock();
  }
  // New layout: the row of big buttons under the design, and the panel they open.
  const TAB_ICONS = { templates: "🧩", ai: "🪄", media: "🖼", backgrounds: "🎨", shapes: "⬛", widgets: "🕒", text: "🅣", specials: "⭐", ticker: "📰", effects: "✨", video: "📅" };
  const TAB_SHORT = { video: "Scheduled", ai: "AI" };
  function drawDock() {
    const ed = side.closest(".ed");
    if (ed) ed.classList.toggle("sheet-open", !!sheet);
    dockTabs.replaceChildren(...TABS.map(([k, l]) => { const on = sheet === "tab" && tab === k;
      return h("button", { type: "button", role: "tab", class: on ? "on" : "", "aria-selected": String(on),
        onclick: () => { if (on) sheet = null; else { tab = k; sheet = "tab"; } drawSide(); drawToolbar(); } },
        h("span", { class: "ed-dock-ic", "aria-hidden": "true" }, TAB_ICONS[k] || "•"), h("span", {}, TAB_SHORT[k] || l)); }));
    const title = sheet === "more" ? "More options" : (TABS.find(([k]) => k === tab) || ["", ""])[1];
    sheetHead.replaceChildren(h("strong", {}, title), h("button", { type: "button", class: "small icon-btn", title: "Close", "aria-label": "Close", onclick: () => { sheet = null; drawSide(); drawToolbar(); } }, "✕"));
    if (sheet === "more") { moreBox.replaceChildren(...(isSel("block") ? fullTools() : []).filter(k => k != null && k !== false)); panel.prepend(moreBox); }
  }

  function specialsPanel() {
    const sp = L.specials;
    const list = h("div", {});
    const draw = () => {
      list.replaceChildren(...sp.items.map((it, i) => h("div", { class: "sub-item" },
        h("div", { class: "row" },
          field("Title", h("input", { value: it.title, maxlength: 80, placeholder: "e.g. Taco Tuesday", oninput: e => { it.title = e.target.value; change(); } })),
          h("div", { class: "field", style: "flex:0 1 150px" }, h("label", {}, "Price"), (() => {
            const pIn = h("input", { value: it.price, maxlength: 40, placeholder: "$2.99", oninput: e => { it.price = e.target.value; change(); } });
            return h("div", { class: "row-inline" }, pIn, priceButton(pIn, v => { it.price = v; change(); }, true));
          })())),
        field("Description", h("input", { value: it.description, maxlength: 200, placeholder: "optional", oninput: e => { it.description = e.target.value; change(); } })),
        field("Photo", h("select", { onchange: e => {
          const m = images.find(x => x.id === Number(e.target.value));
          it.mediaId = m ? m.id : null; it.image = m ? { src: m.src } : null; change();
        } }, h("option", { value: "" }, images.length ? "— no photo —" : "— upload images in Media first —"),
          images.map(m => h("option", { value: m.id, selected: m.id === it.mediaId }, m.name)))),
        h("div", { class: "days", style: "margin-bottom:.5rem" }, DAYS.map((d, b) => h("button", { type: "button", class: it.days & (1 << b) ? "on" : "",
          onclick: e => { const n = it.days ^ (1 << b); if (!n) return; it.days = n; e.target.classList.toggle("on"); change(); } }, d))),
        h("div", { class: "row", style: "align-items:center" },
          h("div", { class: "times" },
            h("input", { type: "time", value: it.start, "aria-label": "From", onchange: e => { it.start = e.target.value; change(); } }), "to",
            h("input", { type: "time", value: it.end, "aria-label": "Until", onchange: e => { it.end = e.target.value; change(); } })),
          h("button", { type: "button", class: "small danger", onclick: () => { sp.items.splice(i, 1); draw(); change(); } }, "Remove")))));
      if (!sp.items.length) list.append(h("p", { class: "small muted" }, "No specials yet."));
    };
    draw();
    return h("div", {},
      h("div", { class: "layer-head" }, h("strong", {}, "Specials"), sw(sp.enabled, v => { sp.enabled = v; change(); drawToolbar(); })),
      field("Heading", h("input", { value: sp.heading, maxlength: 60, oninput: e => { sp.heading = e.target.value; change(); } })),
      h("div", { class: "row" },
        field("Where", h("select", { onchange: e => { sp.position = e.target.value; change(); } }, opts(SPECIAL_POSITIONS, sp.position))),
        h("div", { class: "field", style: "flex:0 1 110px" }, h("label", {}, "Seconds each"),
          h("input", { type: "number", min: 3, max: 120, value: sp.seconds, oninput: e => { sp.seconds = clampN(Number(e.target.value) || 8, 3, 120); change(); } }))),
      h("div", { class: "colors" },
        colorIn(sp.bg, v => { sp.bg = v; change(); }, "Background"),
        colorIn(sp.color, v => { sp.color = v; change(); }, "Text"),
        colorIn(sp.accent, v => { sp.accent = v; change(); }, "Price & heading")),
      h("p", { class: "small muted" }, "Specials take turns. Leave the times empty to show a special all day."),
      list,
      h("button", { type: "button", onclick: () => { sp.enabled = true; sp.items.push({ title: "", price: "", description: "", mediaId: null, image: null, days: 127, start: "", end: "" }); draw(); change(); drawToolbar(); } }, "+ Add special"));
  }

  // ---------- timeline ----------
  const timeLabel = h("span", { class: "ed-time" });
  const playBtn = h("button", { type: "button", class: "ed-play", title: "Play / pause", onclick: () => setPlaying(!playing) }, "▶");
  const tlBody = h("div", { class: "tl-body" });
  const cycleIn = h("input", { type: "number", min: 5, max: 3600, step: 1, style: "width:80px",
    onchange: e => {
      const v = Math.round(Number(e.target.value)), oldLen = T();
      if (hasScenes()) { const k = scenes().length - 1; setSceneLen(k, clampN(scenes()[k].len + v - oldLen, 1, 600)); return; }
      // A longer timeline doesn't stretch anything: items that ran "until the end" keep ending where they did.
      if (v > oldLen) L.text.blocks.forEach(b => { if (!b.to) b.to = oldLen; });
      L.text.cycle = v >= 5 ? Math.min(3600, v) : 0;
      L.text.blocks.forEach(b => { if (b.from >= T()) b.from = 0; if (b.to >= T()) b.to = 0; });
      playhead = playhead % T(); change();
      if (v > oldLen) toast("Timeline is " + v + " s. Everything keeps its times: drag a bar's end to make it longer.");
    } });
  const setLen = v => { cycleIn.value = v; cycleIn.dispatchEvent(new Event("change")); };
  const lenPick = h("select", { class: "small", "aria-label": "Quick length", title: "Pick a length", onchange: e => { if (e.target.value) setLen(Number(e.target.value)); e.target.value = ""; } },
    h("option", { value: "" }, "Quick…"), [[10, "10 s"], [15, "15 s"], [30, "30 s"], [60, "1 min"], [120, "2 min"], [300, "5 min"]].map(([v, l]) => h("option", { value: v }, l)));
  /** Fit: the timeline ends where the last timed item, ticker or effect ends. */
  const fitBtn = h("button", { type: "button", class: "small", title: "Make the timeline end where the last item ends", onclick: () => {
    lists();
    const len = T();
    const ends = [...L.text.blocks, ...(L.text.tickers || []), ...((L.effects && L.effects.items) || [])].map(x => x.to || 0);
    const end = Math.max(0, ...ends);
    if (!end || end >= len) { toast(end ? "The timeline already ends where the last item ends." : "Nothing has its own time yet: everything shows the whole time. Drag a bar's end on the timeline first."); return; }
    setLen(Math.max(5, Math.ceil(end)));
    toast("Timeline is now " + fmtT(T()) + ": it ends where the last item ends.");
  } }, "⤢ Fit");
  const multiBtn = h("button", { type: "button", class: "small", title: "Tap bars to pick several (or hold Ctrl / Shift and click)",
    onclick: () => { multiMode = !multiMode; multiBtn.classList.toggle("on", multiMode); multiBtn.textContent = multiMode ? "☑ Selecting several: tap bars" : "☐ Select several"; } }, "☐ Select several");
  const timeline = h("div", { class: "card ed-timeline" },
    h("div", { class: "tl-head" }, playBtn, timeLabel, multiBtn,
      h("button", { type: "button", class: "small", title: "Lock this design (finished) and add the next one after it, with a transition between them", onclick: () => lockAndNext() }, "🎬 Lock design & add next"),
      h("label", { class: "tb-num" }, "Timeline length (s)", cycleIn), lenPick, fitBtn,
      h("span", { class: "small muted" }, "On the TV, timed text and pictures repeat every " + "this many seconds.")),
    tlBody);
  // New layout: the timeline folds to one line (play, time); "▴ Timeline" opens it. Remembered on this device.
  const TL_KEY = "sg-ed-tl";
  let tlOpen = false;
  try { tlOpen = localStorage.getItem(TL_KEY) === "1"; } catch (_) { /* closed */ }
  const tlTog = h("button", { type: "button", class: "small tl-keep tl-tog", onclick: () => { tlOpen = !tlOpen; try { localStorage.setItem(TL_KEY, tlOpen ? "1" : "0"); } catch (_) { /* not remembered */ } drawTlTog(); } });
  function drawTlTog() { timeline.classList.toggle("tl-open", tlOpen); tlTog.textContent = tlOpen ? "▾ Hide timeline" : "▴ Timeline"; tlTog.setAttribute("aria-expanded", String(tlOpen)); }
  if (V2) { playBtn.classList.add("tl-keep"); timeLabel.classList.add("tl-keep"); timeline.querySelector(".tl-head").append(tlTog); drawTlTog(); }

  function updatePlayhead() {
    const len = T();
    tlBody.style.setProperty("--p", String(playhead / len));
    timeLabel.textContent = fmtT(playhead) + " / " + fmtT(len);
    if (SIMPLE) moveSimplePlayhead();
    drawVideo();
  }
  function setPlaying(on) {
    playing = on; playBtn.textContent = on ? "❚❚" : "▶"; lastTs = 0;
    cancelAnimationFrame(raf);
    if (on) raf = requestAnimationFrame(function step(ts) {
      if (!playing) return;
      if (lastTs) playhead = (playhead + (ts - lastTs) / 1000) % T();
      lastTs = ts; updatePlayhead();
      raf = requestAnimationFrame(step);
    });
  }
  function seekFrom(e, lane) {
    const r = lane.getBoundingClientRect();
    playhead = clampN((e.clientX - r.left) / r.width, 0, 0.999) * T();
    updatePlayhead();
  }
  function tlClip(cls, from, to, label, len, extra) {
    const c = h("div", Object.assign({ class: "tl-clip " + cls, title: label }, extra || {}), label);
    c.style.left = (from / len * 100) + "%";
    c.style.width = Math.max(0.5, (Math.min(to, len) - from) / len * 100) + "%";
    return c;
  }
  // ---------- transitions between two items taking turns on a row ----------
  // [name, how the first one leaves, how the next one arrives]. "cut" = no overlap: the next one just replaces it.
  const TRANS_PAIRS = [["Crossfade", "fade", "fade"], ["Cut (no transition)", "none", "none"], ["Push left", "left", "right"], ["Push right", "right", "left"],
    ["Push up", "top", "bottom"], ["Push down", "bottom", "top"], ["Zoom in", "big", "small"], ["Zoom out", "small", "big"], ["Flip", "flip", "flip"],
    ["Spin", "spin", "spin"], ["Pop", "small", "pop"]];
  const transName = (a, b) => { const p = TRANS_PAIRS.find(x => x[1] === (a.exit || "none") && x[2] === (b.enter || "none")); return p ? (p[0] === "Cut (no transition)" ? "Crossfade" : p[0]) : "Custom"; };
  async function transitionDialog(a, b) {
    const len = T(), aEnd = a.to || len, now = Math.max(0.2, aEnd - (b.from || 0));
    let pick = TRANS_PAIRS.find(x => x[1] === (a.exit || "none") && x[2] === (b.enter || "none")) || TRANS_PAIRS[0];
    if (pick[1] === "none" && pick[2] === "none") pick = TRANS_PAIRS[0];
    const lenVal = h("span", { class: "small muted" }, now.toFixed(1) + " s");
    const lenIn = h("input", { type: "range", min: 0.2, max: 5, step: 0.1, value: Math.min(5, now), oninput: e => { lenVal.textContent = Number(e.target.value).toFixed(1) + " s"; } });
    const grid = h("div", { class: "trans-grid" });
    const draw = () => grid.replaceChildren(...TRANS_PAIRS.map(p => h("button", { type: "button", class: "small" + (p === pick ? " on" : ""), onclick: () => { pick = p; draw(); } }, p[0])));
    draw();
    const label = x => x.kind === "widget" ? widgetLabel(x) : x.kind === "image" ? (x.image && x.image.name) || "Picture" : x.kind === "shape" ? shapeLabel(x) : (x.text || "").split("\n")[0].slice(0, 24);
    const ok = await dialog("Transition: " + label(a) + " → " + label(b), h("div", {}, grid,
      h("label", { class: "row", style: "align-items:center;gap:.6rem;margin-top:.8rem" }, h("span", { class: "small" }, "Length"), lenIn, lenVal),
      h("p", { class: "small muted" }, "How “" + label(a) + "” leaves and “" + label(b) + "” arrives. The length is how long they overlap on the timeline.")),
      { submit: "Use this transition", onSubmit: () => true });
    if (!ok) return;
    a.sOut = false; b.sIn = false;
    if (pick[0] === "Cut (no transition)") { b.from = aEnd; a.exit = "none"; b.enter = "none"; }
    else {
      a.exit = pick[1]; b.enter = pick[2];
      // Overlap = the transition's length (the next one starts that much before the first one ends).
      const d = Number(lenIn.value);
      b.from = Math.max((a.from || 0) + 0.2, Math.round((aEnd - d) * 10) / 10);
      a.td = b.td = d;
    }
    if (!L.text.cycle) L.text.cycle = len;
    change(); drawSide(); toast(pick[0] === "Cut (no transition)" ? "Cut: the next one replaces it right away." : pick[0] + " (" + Number(lenIn.value).toFixed(1) + " s).");
  }

  // ---------- scenes: finished designs one after another on the timeline, with a transition between them ----------
  // L.text.scenes = [{ id, name, len, tr, td, locked }] in playing order; each item belongs to one (b.sc).
  // Items that start / end with their scene (b.sIn / b.sOut) get the scene's times and transition written into their
  // own from / to / entrance / exit, so the TV plays scenes and transitions with nothing new to learn.
  const SCENE_TR = { fade: ["Crossfade", "fade", "fade"], cut: ["Cut (no transition)", "none", "none"], pushl: ["Push left", "left", "right"],
    pushr: ["Push right", "right", "left"], pushu: ["Push up", "top", "bottom"], pushd: ["Push down", "bottom", "top"], zoomin: ["Zoom in", "big", "small"],
    zoomout: ["Zoom out", "small", "big"], flip: ["Flip", "flip", "flip"], spin: ["Spin", "spin", "spin"], pop: ["Pop", "small", "pop"] };
  const r1 = v => Math.round(v * 10) / 10;
  function sceneMoveBlocks(fromK, delta) {
    // Items of the scenes from index fromK on move later (or earlier) by delta seconds.
    const ids = new Set(scenes().slice(fromK).map(x => x.id));
    L.text.blocks.forEach(b => { if (ids.has(b.sc)) { b.from = r1(Math.max(0, (b.from || 0) + delta)); if (b.to) b.to = r1(Math.max(0.5, b.to + delta)); } });
  }
  const renameScenes = () => scenes().forEach((x, k) => { if (/^Scene \d+$/.test(x.name)) x.name = "Scene " + (k + 1); });
  /** Shows a scene in the preview (just after its entrance, so everything is fully in). */
  function seekScene(k) {
    const x = scenes()[k], tr = SCENE_TR[x.tr] || SCENE_TR.fade;
    playhead = sceneStart(k) + (k === 0 && tr[2] !== "none" ? Math.min(x.td || 1, x.len / 2) : 0) + 0.05;
    setPlaying(false); updatePlayhead(); refresh(); drawTimeline();
  }
  /** "Lock this design & add the next": the scene being shown is locked, a new empty one starts right after it. */
  function lockAndNext() {
    finishTyping();
    const list = scenes();
    if (!list.length) {
      if (!L.text.blocks.length) { toast("Design something first: a template, text or pictures."); return; }
      const len = Math.max(5, Math.round(T()));
      list.push({ id: 1, name: "Scene 1", len, tr: "fade", td: 1, locked: false });
      L.text.blocks.forEach(b => { b.sc = 1; b.sIn = !b.from; b.sOut = !b.to || b.to >= len; });
      L.text.enabled = true;
    }
    const k = sceneIdx(playhead), x = list[k];
    x.locked = true;
    const len = clampN(x.len, 5, 60), id = list.reduce((m, s1) => Math.max(m, s1.id), 0) + 1;
    sceneMoveBlocks(k + 1, len);
    list.splice(k + 1, 0, { id, name: "Scene " + (k + 2), len, tr: "fade", td: 1, locked: false });
    renameScenes();
    sel = null; multi.clear(); tab = "templates";
    change(); select(null); drawSide(); seekScene(k + 1);
    toast("“" + x.name + "” is locked. Now design “" + list[k + 1].name + "”: pick a template or add text and pictures.");
  }
  function setSceneLen(k, v) {
    const x = scenes()[k], d = Math.round(v) - x.len;
    if (!d) return;
    const E = sceneStart(k) + x.len + d;
    sceneMoveBlocks(k + 1, d);
    L.text.blocks.forEach(b => { if (b.sc === x.id && !b.sOut && b.to && b.to > E) b.to = r1(E); if (b.sc === x.id && b.from >= E) b.from = r1(Math.max(sceneStart(k), E - 1)); });
    x.len = Math.round(v);
    change();
  }
  function reorderScenes(next) {
    const before = {}; scenes().forEach((x, k) => { before[x.id] = sceneStart(k); });
    L.text.scenes = next;
    const after = {}; next.forEach((x, k) => { after[x.id] = sceneStart(k); });
    L.text.blocks.forEach(b => { const d = (after[b.sc] || 0) - (before[b.sc] || 0); if (d) { b.from = r1((b.from || 0) + d); if (b.to) b.to = r1(b.to + d); } });
    renameScenes(); change();
  }
  async function deleteScene(k) {
    const list = scenes(), x = list[k];
    if (!await confirmDlg("Delete “" + x.name + "”?", "Its texts, pictures and shapes are removed from the design (Undo brings them back).")) return;
    L.text.blocks = L.text.blocks.filter(b => b.sc !== x.id);
    sceneMoveBlocks(k + 1, -x.len);
    list.splice(k, 1);
    if (!list.length) L.text.cycle = Math.max(5, x.len);
    renameScenes(); sel = null; multi.clear();
    change(); select(null); if (list.length) seekScene(Math.min(k, list.length - 1));
  }
  function duplicateScene(k) {
    const list = scenes(), x = list[k];
    if (L.text.blocks.filter(b => b.sc === x.id).length + L.text.blocks.length > MAX_ITEMS) { toast("A design can have up to " + MAX_ITEMS + " texts, pictures, shapes and widgets."); return; }
    const id = list.reduce((m, s1) => Math.max(m, s1.id), 0) + 1;
    sceneMoveBlocks(k + 1, x.len);
    let g = L.text.blocks.reduce((m, b) => Math.max(m, b.grp || 0), 0); const gm = {};
    L.text.blocks.filter(b => b.sc === x.id).forEach(b => {
      const c = JSON.parse(JSON.stringify(b));
      c.sc = id; c.from = r1((c.from || 0) + x.len); if (c.to) c.to = r1(c.to + x.len);
      if (c.grp) c.grp = gm[c.grp] || (gm[c.grp] = ++g);
      L.text.blocks.push(c);
    });
    list.splice(k + 1, 0, Object.assign({}, x, { id, name: /^Scene \d+$/.test(x.name) ? "Scene" : x.name + " (copy)", locked: false }));
    renameScenes(); change(); seekScene(k + 1);
  }
  /** Tapping a scene on the timeline: its menu (lock / unlock, name, length, copy, order, delete). */
  function sceneMenu(btn, k) {
    closeMenu();
    const list = scenes(), x = list[k];
    const item = (icon, label, fn, on = true) => h("button", { type: "button", class: "ctx-item", disabled: !on, onclick: () => { closeMenu(); fn(); } },
      h("span", { class: "ctx-ic", "aria-hidden": "true" }, icon), h("span", { class: "ctx-label" }, label));
    ctxMenu = h("div", { class: "ctx-menu", role: "menu" },
      h("div", { class: "ctx-title", "data-noi18n": "" }, x.name + " · " + x.len + " s"),
      x.locked ? item("🔓", "Unlock to change it", () => { x.locked = false; change(); renderOverlay(); toast("Unlocked: you can change “" + x.name + "” again."); })
        : item("🔒", "Lock it (finished)", () => { x.locked = true; sel = null; multi.clear(); change(); select(null); }),
      item("➕", "Lock it & add the next scene", () => { seekScene(k); lockAndNext(); }),
      item("✏️", "Rename", async () => {
        const inp = h("input", { name: "n", value: x.name, maxlength: 40, required: true });
        if (await dialog("Rename the scene", field("Name", inp), { onSubmit: f => { x.name = String(f.get("n")).trim().slice(0, 40) || x.name; } })) { change(); }
      }),
      item("⏱", "Length…", async () => {
        const inp = h("input", { name: "s", type: "number", min: 1, max: 600, step: 1, value: x.len, required: true });
        let v = 0;
        if (await dialog("How long “" + x.name + "” shows", field("Seconds", inp), { onSubmit: f => { v = Number(f.get("s")); } })) setSceneLen(k, clampN(v, 1, 600));
      }),
      item("⧉", "Duplicate scene", () => duplicateScene(k)),
      item("←", "Move earlier", () => { const n = list.slice(); [n[k - 1], n[k]] = [n[k], n[k - 1]]; reorderScenes(n); seekScene(k - 1); }, k > 0),
      item("→", "Move later", () => { const n = list.slice(); [n[k + 1], n[k]] = [n[k], n[k + 1]]; reorderScenes(n); seekScene(k + 1); }, k < list.length - 1),
      h("hr"),
      item("🗑", "Delete scene", () => deleteScene(k)));
    document.body.append(ctxMenu);
    const r = btn.getBoundingClientRect(), m = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.max(6, Math.min(r.left, innerWidth - m.width - 6)) + "px";
    ctxMenu.style.top = (r.bottom + m.height + 4 > innerHeight ? Math.max(6, r.top - m.height - 4) : r.bottom + 4) + "px";
  }
  /** The transition into scene k (from the one before it; for the first scene, from the last one as the loop starts over). */
  async function sceneTransitionDialog(k) {
    const list = scenes(), x = list[k], prev = list[(k - 1 + list.length) % list.length];
    let pick = x.tr || "fade";
    const lenVal = h("span", { class: "small muted" }, (x.td || 1).toFixed(1) + " s");
    const lenIn = h("input", { type: "range", min: 0.2, max: 5, step: 0.1, value: x.td || 1, oninput: e => { lenVal.textContent = Number(e.target.value).toFixed(1) + " s"; } });
    const grid = h("div", { class: "trans-grid" });
    const draw = () => grid.replaceChildren(...Object.keys(SCENE_TR).map(key => h("button", { type: "button", class: "small" + (key === pick ? " on" : ""), onclick: () => { pick = key; draw(); } }, SCENE_TR[key][0])));
    draw();
    const ok = await dialog("Transition: " + prev.name + " → " + x.name, h("div", {}, grid,
      h("label", { class: "row", style: "align-items:center;gap:.6rem;margin-top:.8rem" }, h("span", { class: "small" }, "Length"), lenIn, lenVal),
      h("p", { class: "small muted" }, k === 0 ? "This one plays when the design starts over (after the last scene)." : "The two scenes overlap this long while one changes into the other.")),
      { submit: "Use this transition", onSubmit: () => true });
    if (!ok) return;
    x.tr = pick; x.td = Number(lenIn.value);
    change();
    // Show it happening: play from just before the change.
    playhead = Math.max(0, sceneStart(k) - (x.td || 1) - 0.8); updatePlayhead(); refresh(); setPlaying(true);
    setTimeout(() => setPlaying(false), ((x.td || 1) + 1.8) * 1000);
    toast(SCENE_TR[pick][0] + (pick === "cut" ? "" : " (" + x.td.toFixed(1) + " s)") + ".");
  }
  /** A template (or AI design) chosen while working on a scene goes into that scene only; the other scenes stay. */
  function applyIntoScene(next, label) {
    const list = scenes(), k = sceneIdx(playhead), x = list[k];
    if (x.locked) { toast("“" + x.name + "” is locked. Unlock it (tap it on the timeline) or add a new scene first."); return; }
    const src = JSON.parse(JSON.stringify((next.text && next.text.blocks) || []));
    if (L.text.blocks.filter(b => b.sc !== x.id).length + src.length + 1 > MAX_ITEMS) { toast("A design can have up to " + MAX_ITEMS + " texts, pictures, shapes and widgets."); return; }
    undo = { layers: JSON.parse(JSON.stringify(L)), label };
    L.text.blocks = L.text.blocks.filter(b => b.sc !== x.id);
    // The template's own timing: the scene takes its length.
    const tc = next.text && next.text.cycle ? Math.round(next.text.cycle) : 0;
    if (tc >= 3) setSceneLen(k, Math.min(600, tc));
    const S = sceneStart(k), len = list[k].len, base = nextTrack();
    const add = [];
    // Its background colour: a full-screen rectangle at the bottom of this scene (each scene can have its own).
    if (next.background) add.push({ kind: "shape", shape: "square", text: "", x: 0, y: 0, w: 100, h: r2(100 / ratio()), fill: next.background, fillOpacity: 100, stroke: "#ffffff", sw: 0, rot: 0,
      bg: "#000000", bgOpacity: 0, track: base, enter: "none", exit: "none", td: 1, fx: "none", sIn: true, sOut: true, from: 0, to: 0 });
    src.forEach(b => {
      const f = b.from || 0, t = b.to || 0;
      b.locked = false; b.sc = x.id;
      b.sIn = !f; b.sOut = !t || (tc && t >= tc);
      b.from = r1(S + Math.min(f, len - 0.5)); b.to = t && !b.sOut ? r1(S + Math.min(t, len)) : 0;
      b.track = base + 1 + (b.track || 0); b.grp = 0;
      add.push(b);
    });
    add.forEach(b => { b.sc = x.id; L.text.blocks.push(b); });
    L.text.enabled = true;
    sel = null; multi.clear(); drawVideo(true); change(); select(null); seekScene(k);
    // Specials, the ticker and effects belong to the whole design (every scene), so a template's own aren't copied in.
    if ((next.specials && next.specials.enabled) || (next.text && next.text.ticker && next.text.ticker.enabled) || (next.effects && next.effects.enabled))
      setTimeout(() => toast("This template's specials, ticker or effects are shared by every scene, so they weren't added. Turn them on in their tabs to show them on all scenes."), 50);
  }

  function row(name, type, on, toggle, clips, group) {
    const lane = h("div", { class: "tl-lane", onpointerdown: e => { if (e.target === lane) { seekFrom(e, lane); if (type) select({ type }); } } }, clips);
    return h("div", { class: "tl-row" + (group ? " tl-group" : "") },
      h("div", { class: "tl-name", onclick: () => type && select({ type }) },
        toggle ? h("input", { type: "checkbox", checked: on, title: "On / off", onclick: e => e.stopPropagation(), onchange: e => { toggle(e.target.checked); change(); drawToolbar(); drawSide(); } }) : null,
        h("span", {}, name)),
      lane);
  }
  const markBars = () => tlBody.querySelectorAll(".tl-clip[data-i]").forEach(x => x.classList.toggle("sel", isSelB(Number(x.dataset.i))));
  /** A ticker's or an effect's bar on the timeline. */
  function spanBar(type, k, len) {
    const x = type === "ticker" ? L.text.tickers[k] : L.effects.items[k];
    const on = type === "ticker" ? L.text.ticker.enabled && L.text.enabled : L.effects.enabled;
    const label = type === "ticker" ? ((x.text || "").split("\n").join("  •  ") || "Ticker") : effectName(x.type);
    const from = x.from || 0, to = x.to || len;
    const bar = tlClip((type === "ticker" ? "tl-ticker" : "tl-effects") + (on ? "" : " off") + (isSel(type, k) ? " sel" : ""), from, to, label, len,
      { onpointerdown: e => spanDrag(e, type, k, "move") });
    bar.title = label + " · " + fmtT(from) + " – " + fmtT(to);
    bar.append(h("span", { class: "tl-h l", onpointerdown: e => spanDrag(e, type, k, "l") }), h("span", { class: "tl-h r", onpointerdown: e => spanDrag(e, type, k, "r") }));
    return bar;
  }
  function spanDrag(e, type, k, mode) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    const x = type === "ticker" ? L.text.tickers[k] : L.effects.items[k];
    if (!x) return;
    const bar = e.currentTarget.closest(".tl-clip"), lane = bar.parentNode;
    const len = T(), w = lane.getBoundingClientRect().width, sx = e.clientX;
    const f0 = x.from || 0, t0 = x.to || len;
    let moved = false;
    const mv = ev => {
      const d = (ev.clientX - sx) / w * len;
      if (!moved && Math.abs(ev.clientX - sx) < 3) return;
      moved = true;
      let f = f0, t = t0;
      if (mode === "move") { f = snapH(clampN(f0 + d, 0, len - (t0 - f0))); t = f + (t0 - f0); }
      else if (mode === "l") f = snapH(clampN(f0 + d, 0, t0 - 0.5));
      else t = snapH(clampN(t0 + d, f0 + 0.5, len));
      x.from = f; x.to = t;
      bar.style.left = (f / len * 100) + "%"; bar.style.width = ((t - f) / len * 100) + "%";
      bar.title = fmtT(f) + " – " + fmtT(t);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (type === "effects") efIdx = k;
      if (!moved) { select({ type, i: k }); return; }
      if (!L.text.cycle) L.text.cycle = len;
      if (x.from <= 0 && x.to >= len) { x.from = 0; x.to = 0; }
      else if (x.to >= len) x.to = 0;
      sel = { type, i: k };
      change(); drawSide(); drawToolbar();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  function barDrag(e, b, i, mode) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    if (sceneLockedB(b)) { seekFrom(e, e.currentTarget.closest(".tl-lane")); toast("This scene is locked. Tap it on the timeline's Scenes row to unlock it."); return; }
    const bar = e.currentTarget.closest(".tl-clip"), lane = bar.parentNode;
    const add = e.ctrlKey || e.metaKey || e.shiftKey || multiMode;
    let toggleOff = false;
    if (add) { if (isSelB(i)) toggleOff = true; else { select({ type: "block", i }, true, true); markBars(); } }
    else if (!isSelB(i)) { select({ type: "block", i }, true); markBars(); }
    else if (!isSel("block", i)) { sel = { type: "block", i }; drawSide(); }
    const len = T();
    const w = lane.getBoundingClientRect().width, sx = e.clientX;
    const f0 = b.from || 0, t0 = b.to || len, sy = e.clientY;
    // Everything selected (or the locked group) moves / stretches by the same amount.
    const group = (multi.has(b) ? L.text.blocks.filter(x => multi.has(x)) : grpOf(b)).map(x => ({ x, f: x.from || 0, t: x.to || len, bar: tlBody.querySelector('.tl-clip[data-i="' + L.text.blocks.indexOf(x) + '"]') }));
    const lo = mode === "move" ? Math.max(...group.map(g => -g.f)) : mode === "l" ? Math.max(...group.map(g => -g.f)) : Math.max(...group.map(g => g.f + 0.5 - g.t));
    const hi = mode === "move" ? Math.min(...group.map(g => len - g.t)) : mode === "l" ? Math.min(...group.map(g => g.t - 0.5 - g.f)) : Math.min(...group.map(g => len - g.t));
    let moved = false, dropRow = null;
    const mv = ev => {
      const d = (ev.clientX - sx) / w * len;
      if (!moved && Math.abs(ev.clientX - sx) < 3 && Math.abs(ev.clientY - sy) < 6) return;
      moved = true;
      if (group.length > 1) {
        const dd = clampN(snapH(d), lo, hi);
        group.forEach(g => {
          const f = mode === "r" ? g.f : g.f + dd, t = mode === "l" ? g.t : g.t + dd;
          g.x.from = f; g.x.to = t;
          if (g.bar) { g.bar.style.left = (f / len * 100) + "%"; g.bar.style.width = ((t - f) / len * 100) + "%"; g.bar.title = fmtT(f) + " – " + fmtT(t); }
        });
        return;
      }
      if (mode === "move") {
        // Up or down: onto another timeline row.
        const hit = document.elementFromPoint(ev.clientX, ev.clientY);
        const r0 = hit && hit.closest(".tl-row[data-track]");
        const r = r0 && r0.dataset.section === (b.kind === "widget" ? "widgets" : "main") ? r0 : null;
        if (dropRow && dropRow !== r) dropRow.classList.remove("tl-drop");
        dropRow = r && Number(r.dataset.track) !== (b.track || 0) ? r : null;
        if (dropRow) dropRow.classList.add("tl-drop");
      }
      let f = f0, t = t0;
      if (mode === "move") { f = snapH(clampN(f0 + d, 0, len - (t0 - f0))); t = f + (t0 - f0); }
      else if (mode === "l") f = snapH(clampN(f0 + d, 0, t0 - 0.5));
      else t = snapH(clampN(t0 + d, f0 + 0.5, len));
      b.from = f; b.to = t;
      bar.style.left = (f / len * 100) + "%"; bar.style.width = ((t - f) / len * 100) + "%";
      bar.title = fmtT(f) + " – " + fmtT(t);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (!moved) { if (toggleOff) { select({ type: "block", i }, true, true); markBars(); } return; }
      if (dropRow) b.track = Number(dropRow.dataset.track);
      if (!L.text.cycle) L.text.cycle = len;
      group.forEach(g => { if (g.x.from !== g.f) g.x.sIn = false; if (g.x.to !== g.t) g.x.sOut = false; });
      if (!hasScenes()) group.forEach(g => { if (g.x.from <= 0 && g.x.to >= len) { g.x.from = 0; g.x.to = 0; } });
      change(); drawSide();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  /** A folded group's one bar: dragging moves every item in the group by the same amount. */
  function foldDrag(e, list, bar) {
    e.preventDefault(); e.stopPropagation(); unfocus();
    select({ type: "block", i: L.text.blocks.indexOf(list[0]) }, true); markBars();
    const len = T(), lane = bar.parentNode, w = lane.getBoundingClientRect().width, sx = e.clientX;
    const start = list.map(x => ({ x, f: x.from || 0, t: x.to || len }));
    const lo = Math.max(...start.map(g => -g.f)), hi = Math.min(...start.map(g => len - g.t));
    const f0 = Math.min(...start.map(g => g.f)), t0 = Math.max(...start.map(g => g.t));
    let moved = false;
    const mv = ev => {
      if (!moved && Math.abs(ev.clientX - sx) < 3) return;
      moved = true;
      const dd = clampN(snapH((ev.clientX - sx) / w * len), lo, hi);
      start.forEach(g => { g.x.from = g.f + dd; g.x.to = g.t + dd; });
      bar.style.left = ((f0 + dd) / len * 100) + "%";
    };
    const up = () => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
      if (!moved) return;
      if (!L.text.cycle) L.text.cycle = len;
      start.forEach(g => { if (g.x.from !== g.f) g.x.sIn = false; if (g.x.to !== g.t) g.x.sOut = false; });
      if (!hasScenes()) start.forEach(g => { if (g.x.from <= 0 && g.x.to >= len) { g.x.from = 0; g.x.to = 0; } });
      change(); drawSide();
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }
  // Groups and scenes opened into their own rows on the timeline (they start folded into one row each).
  const openRows = new Set();
  // ---------- simple mode timeline: one row of slides (each a template), with times and thumbnails ----------
  // Built on scenes: every template added becomes the next scene. With no scenes the whole design is one slide.
  let slideSel = null, addingSlide = false, sPps = 10;
  const sThumbs = new Map(); // scene id (0 = whole design) → { key, el, view }
  const sHead = h("div", { class: "stl-head" }), sScroll = h("div", { class: "stl-scroll" }), sBar = h("div", { class: "stl-bar" });
  const sTrack = h("div", { class: "stl-track" }), sRuler = h("div", { class: "stl-ruler" }), sPlay = h("div", { class: "stl-playhead" });
  sScroll.append(sRuler, sTrack, sPlay);
  const slideList = () => hasScenes() ? scenes().map((x, k) => ({ id: x.id, k, x, S: sceneStart(k), len: x.len }))
    : [{ id: 0, k: 0, x: null, S: 0, len: T() }];
  function slideThumb(sl) {
    const blocks = L.text.blocks.filter(b => !sl.x || b.sc === sl.id);
    const key = JSON.stringify([blocks, L.background, L.specials, L.video && L.video.region, ratio()]);
    let t = sThumbs.get(sl.id);
    if (t && t.key === key) return t.el;
    if (t && t.view) t.view.destroy();
    const still = JSON.parse(JSON.stringify(L));
    still.text.blocks = JSON.parse(JSON.stringify(blocks)).map(b => Object.assign(b, { from: 0, to: 0, enter: "none", exit: "none" }));
    still.text.scenes = []; still.effects.enabled = false;
    if (still.text.ticker) still.text.ticker.enabled = false;
    const ov = h("div", { class: "pv-overlay" });
    const el = h("div", { class: "preview stl-thumb" + (portrait ? " portrait" : "") }, h("div", { class: "pv-bg" }), ov);
    t = { key, el, view: null };
    sThumbs.set(sl.id, t);
    requestAnimationFrame(() => { if (ov.isConnected && !t.view) t.view = SignageOverlay.render(ov, still, { time: () => 1 }); });
    return el;
  }
  /** The Specials panel (shared by every scene) as plain items of one slide: a box, its heading and the list with prices. */
  function specialsToBlocks(sp) {
    if (!sp || !sp.enabled || !(sp.items || []).length) return [];
    const R = ratio(), P = { right: [70, 0, 30, 1], left: [0, 0, 30, 1], "bottom-right": [69.5, 50, 28, .45], "bottom-left": [2.5, 50, 28, .45],
      "top-right": [69.5, 5, 28, .45], center: [27, 20, 46, .6] }[sp.position] || [70, 0, 30, 1];
    const [x, y, w, hf] = P, base = { position: "center", size: "m", font: "sans", align: "", italic: false, mediaId: null, image: null, from: 0, to: 0, enter: "none", exit: "none", td: 1, fx: "none", bgOpacity: 0, bg: "#000000" };
    let text = "", cruns = [];
    sp.items.forEach((it, k) => {
      if (k) text += "\n";
      text += it.title || "";
      if (it.price) { text += "  "; cruns.push({ s: text.length, e: text.length + it.price.length, c: sp.accent || "#f59e0b" }); text += it.price; }
    });
    return [
      Object.assign({}, base, { kind: "shape", shape: "square", text: "", x, y, w, h: r2(hf * 100 / R), fill: sp.bg || "#111827", fillOpacity: 100, stroke: "#ffffff", sw: 0, rot: 0 }),
      sp.heading ? Object.assign({}, base, { kind: "text", text: sp.heading, x: x + 2, y: y + 4, w: w - 4, fs: 2.6, bold: true, color: sp.accent || "#f59e0b" }) : null,
      Object.assign({}, base, { kind: "text", text, cruns, x: x + 2, y: y + (sp.heading ? 14 : 5), w: w - 4, fs: 1.8, bold: false, lh: 1.5, color: sp.color || "#ffffff" })
    ].filter(Boolean);
  }
  /** A template as one slide: its Specials panel becomes items of the slide (so it doesn't show on the other slides). */
  function asSlide(layers) {
    const c = JSON.parse(JSON.stringify(layers));
    const extra = specialsToBlocks(c.specials);
    if (extra.length) { c.text.blocks = extra.concat(c.text.blocks || []).map((b, k) => Object.assign(b, { track: k })); c.specials.enabled = false; }
    return c;
  }
  function addTemplateSlide(layers, label) {
    const before = JSON.parse(JSON.stringify(L)), list = scenes();
    if (!list.length) {
      if (!L.text.blocks.length && !(L.specials && L.specials.enabled)) { applyDesign(layers, label); return; }
      // The design so far becomes slide 1 (its Specials panel too, so it stays on that slide only).
      const sp = specialsToBlocks(L.specials);
      if (sp.length) { const t0 = nextTrack(); sp.forEach((b, k) => { b.track = t0 + k; }); L.text.blocks.unshift(...sp); L.specials.enabled = false; }
      const len = Math.max(5, Math.round(T()));
      list.push({ id: 1, name: "Scene 1", len, tr: "fade", td: 1, locked: false });
      L.text.blocks.forEach(b => { b.sc = 1; b.sIn = !b.from; b.sOut = !b.to || b.to >= len; });
    }
    layers = asSlide(layers);
    if (L.text.blocks.length + ((layers.text && layers.text.blocks) || []).length + 1 > MAX_ITEMS) { toast("A design can have up to " + MAX_ITEMS + " texts, pictures, shapes and widgets."); return; }
    const id = list.reduce((m, x) => Math.max(m, x.id), 0) + 1;
    list.push({ id, name: "Scene " + (list.length + 1), len: 10, tr: "fade", td: 1, locked: false });
    L.text.enabled = true;
    seekScene(list.length - 1);
    applyIntoScene(layers, label);
    if (undo) undo.layers = before;
    slideSel = list.length - 1;
    drawTimeline();
    requestAnimationFrame(() => { sScroll.scrollLeft = sScroll.scrollWidth; });
  }
  /** Simple mode: a template picked from the Templates tab is added as the next slide, or replaces the one showing. */
  async function simpleTemplatePick(tp) {
    const label = "Template “" + tp.name + "”";
    if (addingSlide || (!L.text.blocks.length && !hasScenes() && !(L.specials && L.specials.enabled))) { addingSlide = false; return addTemplateSlide(tp.layers, label); }
    const choice = await new Promise(resolve => {
      let answer = null;
      const d = h("dialog", { class: "dlg" },
        h("h3", {}, "“" + tp.name + "”"),
        h("div", { class: "stack", style: "gap:.5rem" },
          h("button", { type: "button", class: "primary", onclick: () => { answer = "add"; d.close(); } }, "➕ Add it as the next slide"),
          h("button", { type: "button", onclick: () => { answer = "replace"; d.close(); } }, "↺ Replace the slide being shown"),
          h("button", { type: "button", onclick: () => d.close() }, "Cancel")));
      d.addEventListener("close", () => { d.remove(); resolve(answer); });
      document.body.append(d); d.showModal();
    });
    if (choice === "add") addTemplateSlide(tp.layers, label);
    else if (choice === "replace") { applyDesign(hasScenes() ? asSlide(tp.layers) : tp.layers, label); toast("Template applied. Change the words, then save."); }
  }
  function drawSimpleTimeline() {
    if (timeline.firstChild !== sHead) timeline.replaceChildren(sHead, sScroll, sBar);
    const list = slideList(), total = T();
    const minLen = Math.max(1, Math.min(...list.map(s1 => s1.len)));
    sPps = clampN(130 / minLen, 4, 40);
    sHead.replaceChildren(playBtn, timeLabel,
      h("button", { type: "button", class: "small primary", onclick: () => {
        addingSlide = true; openTab("templates");
        toast("Pick a template: it's added at the end of the timeline.");
        const sd = side.getBoundingClientRect(); if (!V2 && (sd.top < 0 || sd.top > innerHeight - 80)) side.scrollIntoView({ behavior: "smooth", block: "start" });
      } }, "➕ Add template"),
      h("span", { class: "small muted" }, list.length > 1 ? list.length + " slides, " + fmtT(total) + " in all. They play one after another, then start over." : "Add templates to show them one after another."),
      ...(V2 ? [tlTog] : []));
    if (V2) sHead.children[2].classList.add("tl-keep");
    const step = total <= 20 ? 2 : total <= 60 ? 5 : total <= 180 ? 15 : total <= 600 ? 60 : 300;
    const ticks = [];
    for (let t = 0; t < total; t += step) ticks.push(h("span", { class: "stl-tick", style: "left:" + (t * sPps) + "px" }, fmtT(t)));
    sRuler.replaceChildren(...ticks);
    const W = Math.ceil(total * sPps);
    sRuler.style.width = sTrack.style.width = W + "px";
    const cur = hasScenes() ? sceneIdx(playhead) : 0;
    if (slideSel != null && slideSel >= list.length) slideSel = null;
    sTrack.replaceChildren(...list.map((sl, k) => h("button", { type: "button", class: "stl-slide" + (k === cur ? " cur" : "") + (k === slideSel ? " sel" : ""), "data-k": k,
      style: "left:" + (sl.S * sPps) + "px;width:" + Math.max(40, sl.len * sPps - 4) + "px",
      onclick: () => { slideSel = k; if (hasScenes()) seekScene(k); else { playhead = 0.05; setPlaying(false); updatePlayhead(); refresh(); } drawTimeline(); } },
      slideThumb(sl),
      h("span", { class: "stl-lbl" }, h("strong", {}, String(k + 1)), " " + (sl.x && sl.x.locked ? "🔒 " : "") + sl.len + " s"))));
    // Thumbnails of slides that are gone.
    const ids = new Set(list.map(s1 => s1.id));
    sThumbs.forEach((t, id) => { if (!ids.has(id)) { if (t.view) t.view.destroy(); sThumbs.delete(id); } });
    drawSlideBar(list);
    moveSimplePlayhead();
  }
  function drawSlideBar(list) {
    if (slideSel == null) { sBar.replaceChildren(h("span", { class: "small muted" }, "Tap a slide to change how long it shows, move it or delete it.")); return; }
    const k = slideSel, sl = list[k], n = list.length;
    const setL = v => { v = clampN(Math.round(v), 2, 600); if (sl.x) setSceneLen(k, v); else setLen(v); drawTimeline(); };
    sBar.replaceChildren(
      h("strong", { class: "small" }, "Slide " + (k + 1)),
      h("span", { class: "small muted" }, fmtT(sl.S) + "–" + fmtT(sl.S + sl.len)),
      h("span", { class: "stl-len" }, h("span", { class: "small" }, "Shows for"),
        h("button", { type: "button", class: "small", "aria-label": "Shorter", onclick: () => setL(sl.len - (sl.len > 20 ? 5 : 1)) }, "−"),
        h("strong", {}, sl.len + " s"),
        h("button", { type: "button", class: "small", "aria-label": "Longer", onclick: () => setL(sl.len + (sl.len >= 20 ? 5 : 1)) }, "+")),
      sl.x && sl.x.locked ? h("button", { type: "button", class: "small", onclick: () => { sl.x.locked = false; change(); renderOverlay(); } }, "🔓 Unlock") : null,
      n > 1 ? h("button", { type: "button", class: "small", disabled: k === 0, onclick: () => { const nx = scenes().slice(); [nx[k - 1], nx[k]] = [nx[k], nx[k - 1]]; reorderScenes(nx); slideSel = k - 1; seekScene(k - 1); } }, "← Earlier") : null,
      n > 1 ? h("button", { type: "button", class: "small", disabled: k === n - 1, onclick: () => { const nx = scenes().slice(); [nx[k + 1], nx[k]] = [nx[k], nx[k + 1]]; reorderScenes(nx); slideSel = k + 1; seekScene(k + 1); } }, "Later →") : null,
      sl.x ? h("button", { type: "button", class: "small", onclick: () => { duplicateScene(k); slideSel = k + 1; drawTimeline(); } }, "⧉ Copy") : null,
      sl.x ? h("button", { type: "button", class: "small danger", onclick: async () => { await deleteScene(k); slideSel = null; drawTimeline(); } }, "🗑 Delete slide") : null);
  }
  function moveSimplePlayhead() {
    sPlay.style.left = (playhead * sPps) + "px";
    const cur = hasScenes() ? sceneIdx(playhead) : 0;
    sTrack.querySelectorAll(".stl-slide").forEach(el => el.classList.toggle("cur", Number(el.dataset.k) === cur));
  }
  function drawTimeline() {
    if (SIMPLE) return drawSimpleTimeline();
    const len = T();
    // With scenes the length is the scenes added up, so these aren't needed.
    fitBtn.style.display = lenPick.style.display = hasScenes() ? "none" : "";
    cycleIn.value = len;
    const step = len <= 20 ? 2 : len <= 60 ? 5 : len <= 180 ? 15 : len <= 600 ? 60 : 300;
    const ticks = [];
    for (let t = 0; t < len; t += step) ticks.push(h("span", { class: "tl-tick", style: "left:" + (t / len * 100) + "%" }, fmtT(t)));
    const rows = [row("", null, false, null, ticks)];
    rows[0].classList.add("tl-ruler");
    // Scenes: finished designs one after another, with the transition between them.
    {
      const list = scenes(), cur = list.length ? sceneIdx(playhead) : -1, clips = [];
      list.forEach((x, k) => {
        const S = sceneStart(k);
        clips.push(tlClip("tl-scene" + (x.locked ? " locked" : "") + (k === cur ? " sel" : ""), S, S + x.len, (x.locked ? "🔒 " : "") + x.name, len,
          { onpointerdown: e => { e.stopPropagation(); const el = e.currentTarget; seekScene(k); sceneMenu(el.isConnected ? el : tlBody, k); } }));
      });
      list.forEach((x, k) => {
        if (list.length < 2) return;
        const S = k ? sceneStart(k) : len, tr = SCENE_TR[x.tr] || SCENE_TR.fade, d = x.tr === "cut" ? Math.min(0.6, len / 40) : Math.min(x.td || 1, x.len / 2);
        clips.push(tlClip("tl-overlap tl-scene-tr", Math.max(0, S - d), S, (k ? "" : "↻ ") + tr[0].replace(" (no transition)", ""), len, {
          title: (k ? list[k - 1].name : list[list.length - 1].name) + " → " + x.name + ": tap to change the transition",
          onpointerdown: e => { e.stopPropagation(); e.preventDefault(); sceneTransitionDialog(k); } }));
      });
      if (!list.length) clips.push(h("span", { class: "tl-empty" }, "Finished this design? Lock it and add the next one: they play one after another, with a transition."));
      const r = row("Scenes", null, false, null, clips); r.classList.add("tl-scenes");
      r.querySelector(".tl-name").append(h("button", { type: "button", class: "tl-add", title: "Lock this design (finished) and add the next one after it", onclick: e => { e.stopPropagation(); lockAndNext(); } }, "+"));
      rows.push(r);
    }
    // video: the playlist, repeated to fill the timeline
    const vClips = [];
    if (items.length) {
      for (let t = 0, k = 0; t < len && k < 400; k++) {
        const it = items[k % items.length], d = itemLen(it);
        vClips.push(tlClip("tl-video" + (L.video.enabled ? "" : " off") + (isSel("video") ? " sel" : ""), t, t + d, it.name, len, { onpointerdown: e => { e.stopPropagation(); seekFrom(e, e.currentTarget.parentNode); select({ type: "video" }); } }));
        t += d;
      }
    }

    // specials: each one for `seconds`, taking turns
    const sp = L.specials, spClips = [];
    if (sp.items.length) {
      for (let t = 0, k = 0; t < len && k < 400; k++, t += sp.seconds) {
        const it = sp.items[k % sp.items.length];
        spClips.push(tlClip("tl-specials" + (sp.enabled ? "" : " off") + (isSel("specials") ? " sel" : ""), t, t + sp.seconds, it.title || it.price || "Special", len,
          { onpointerdown: e => { e.stopPropagation(); select({ type: "specials" }); } }));
      }
    }
    rows.push(row("Specials", "specials", sp.enabled, v => { sp.enabled = v; }, spClips));
    // text and pictures: one row each, top of the stack first
    rows.push(row("Text & pictures", null, L.text.enabled, v => { L.text.enabled = v; }, [], true));
    // One timeline row per track; several texts or pictures can share a row and take turns.
    const blockLabel = b => b.kind === "image" ? "🖼 " + ((b.image && b.image.name) || "Picture") : b.kind === "shape" ? "◆ " + shapeLabel(b) : b.kind === "widget" ? "🧩 " + widgetLabel(b) : b.kind === "video" ? "🎬 " + ((b.image && b.image.name) || "Video") : (b.text.split("\n")[0] || "Text");
    // Widgets have their own section (and their own rows) below the text and pictures.
    const isW = b => b.kind === "widget";
    const itemBar = i => {
      const b = L.text.blocks[i], from = b.from || 0, to = b.to || len, label = blockLabel(b);
      const bar = tlClip((b.kind === "text" ? "tl-text" : b.kind === "widget" ? "tl-image tl-widget" : "tl-image") + (L.text.enabled ? "" : " off") + (isSelB(i) ? " sel" : "") + (b.grp ? " tl-grp" : "") + (sceneLockedB(b) ? " tl-scenelocked" : ""),
        from, to, (b.locked ? "📌 " : "") + (b.pin ? "📍 " : "") + (b.grp ? "🔒 " : "") + label, len, { onpointerdown: e => barDrag(e, b, i, "move") });
      bar.dataset.i = i;
      if (b.grp) bar.style.setProperty("--gh", String((b.grp * 67) % 360));
      // Light ends: the entrance and exit transitions.
      const pct = d => Math.min(50, d / Math.max(0.1, to - from) * 100) + "%";
      if (b.enter && b.enter !== "none") bar.append(h("span", { class: "tl-tr in", style: "width:" + pct(b.td || 1), title: "Entrance" }));
      if (b.exit && b.exit !== "none") bar.append(h("span", { class: "tl-tr out", style: "width:" + pct(b.td || 1), title: "Exit" }));
      bar.append(h("span", { class: "tl-h l", onpointerdown: e => barDrag(e, b, i, "l") }), h("span", { class: "tl-h r", onpointerdown: e => barDrag(e, b, i, "r") }));
      return bar;
    };
    /** An opened row's items, right under it: one row each, with a ↳ on the left to show they belong together. */
    const childRows = (section, list) => {
      const sorted = list.slice().sort((a, c) => (c.track || 0) - (a.track || 0) || (a.from || 0) - (c.from || 0));
      sorted.forEach((b, n) => {
        const i = L.text.blocks.indexOf(b), r = row(blockLabel(b), null, false, null, [itemBar(i)]);
        r.classList.add("tl-child"); if (n === sorted.length - 1) r.classList.add("tl-last");
        r.dataset.track = b.track || 0; r.dataset.section = section;
        r.querySelector(".tl-name").addEventListener("click", () => select({ type: "block", i }));
        rows.push(r);
      });
    };
    const trackRows = (section, inSection) => {
    const tracks = [...new Set(L.text.blocks.filter(inSection).map(b => b.track || 0))].sort((a, c) => c - a);
    for (const tr of tracks) {
      const idx = L.text.blocks.map((b, i) => i).filter(i => (L.text.blocks[i].track || 0) === tr && inSection(L.text.blocks[i]));
      // Several items sharing this row: an arrow on the left shows it, and opens them into a row each.
      const key = "t" + section + tr, shared = idx.length > 1, open = shared && openRows.has(key);
      const clips = [];
      if (!open) idx.forEach(i => clips.push(itemBar(i)));
      // Where two bars on the row overlap: a transition marker.
      const spans = idx.map(i => [L.text.blocks[i].from || 0, L.text.blocks[i].to || len, i]).sort((a, c) => a[0] - c[0]);
      if (!open) for (let k = 1; k < spans.length; k++) {
        const o0 = spans[k][0], o1 = Math.min(spans[k - 1][1], spans[k][1]);
        const ia = spans[k - 1][2], ib = spans[k][2];
        if (o1 > o0) clips.push(tlClip("tl-overlap", o0, o1, transName(L.text.blocks[ia], L.text.blocks[ib]), len, {
          title: "Transition (" + Math.round((o1 - o0) * 10) / 10 + " s): tap to change it",
          onpointerdown: e => { e.stopPropagation(); e.preventDefault(); transitionDialog(L.text.blocks[ia], L.text.blocks[ib]); } }));
      }
      const name = idx.length === 1 ? blockLabel(L.text.blocks[idx[0]]) : idx.length + " " + (idx.every(i => L.text.blocks[i].kind === "image") ? "pictures" : idx.every(i => isW(L.text.blocks[i])) ? "widgets" : idx.every(i => L.text.blocks[i].kind === "text") ? "texts" : "items");
      const r = row(name, null, false, null, clips);
      r.dataset.track = tr; r.dataset.section = section;
      r.querySelector(".tl-name").addEventListener("click", () => {
        const cur = isSel("block") ? idx.indexOf(sel.i) : -1;
        select({ type: "block", i: idx[(cur + 1) % idx.length] });
      });
      if (shared) { r.classList.add("tl-foldrow", "tl-shared"); r.querySelector(".tl-name").prepend(foldBtn(key, open)); }
      rows.push(r);
      if (open) childRows(section, idx.map(i => L.text.blocks[i]));
    }
    };
    // Groups and locked scenes fold into one row each (▸ opens them), so a design with many items keeps a short timeline.
    const sceneFolded = b => hasScenes() && b.sc && sceneLockedB(b) && !openRows.has("s" + b.sc);
    const foldBtn = (key, open) => h("button", { type: "button", class: "tl-fold", "aria-expanded": String(open), title: open ? "Show as one row" : "Show each item on its own row",
      onclick: e => { e.stopPropagation(); if (open) openRows.delete(key); else openRows.add(key); drawTimeline(); } }, open ? "▾" : "▸");
    const count = list => list.length + " " + (list.every(x => x.kind === "text") ? (list.length === 1 ? "text" : "texts") : list.length === 1 ? "item" : "items");
    scenes().forEach((x, k) => {
      const list = L.text.blocks.filter(b => b.sc === x.id && !isW(b));
      if (!x.locked || !list.length) return;
      const open = openRows.has("s" + x.id), S = sceneStart(k);
      const bar = open ? null : tlClip("tl-text tl-folded tl-scenelocked" + (L.text.enabled ? "" : " off"), S, S + x.len, "🎬 " + x.name + " · " + count(list), len,
        { title: "Locked scene: tap ▸ to see each item", onpointerdown: e => { e.stopPropagation(); seekScene(k); } });
      const r = row("🎬 " + x.name + " · " + count(list), null, false, null, bar ? [bar] : []);
      r.classList.add("tl-foldrow"); r.querySelector(".tl-name").prepend(foldBtn("s" + x.id, open));
      rows.push(r);
      if (open) childRows("main", list.filter(b => !b.grp));
    });
    [...new Set(L.text.blocks.filter(b => b.grp && !isW(b) && !sceneFolded(b)).map(b => b.grp))].forEach(g => {
      const list = L.text.blocks.filter(b => b.grp === g), open = openRows.has("g" + g);
      const from = Math.min(...list.map(b => b.from || 0)), to = Math.max(...list.map(b => b.to || len));
      const clips = [];
      if (!open) {
        const bar = tlClip("tl-text tl-grp tl-folded" + (L.text.enabled ? "" : " off") + (list.some(b => isSelB(L.text.blocks.indexOf(b))) ? " sel" : ""), from, to,
          "🔒 Group · " + count(list), len, { onpointerdown: e => foldDrag(e, list, bar) });
        bar.style.setProperty("--gh", String((g * 67) % 360));
        bar.title = "Group of " + list.length + " · " + fmtT(from) + " – " + fmtT(to) + ". Drag to move them all; tap ▸ to see each one.";
        clips.push(bar);
      }
      const r = row("🔒 Group · " + count(list), null, false, null, clips);
      r.classList.add("tl-foldrow"); r.querySelector(".tl-name").prepend(foldBtn("g" + g, open));
      r.querySelector(".tl-name").addEventListener("click", () => { select({ type: "block", i: L.text.blocks.indexOf(list[0]) }); });
      rows.push(r);
      if (open) childRows("main", list.filter(b => !isW(b)));
    });
    // Items of groups and locked scenes are under their own row above (or folded into it).
    trackRows("main", b => !isW(b) && !b.grp && !sceneLockedB(b));
    if (!L.text.blocks.some(b => !isW(b))) rows.push(row("", null, false, null, [h("span", { class: "tl-empty" }, "Empty. Add text, pictures or shapes in their tabs.")]));
    else {
      const r = row("+ New row", null, false, null, [h("span", { class: "tl-empty" }, "Drag a bar here to give it a row of its own.")]);
      r.dataset.track = nextTrack(); r.dataset.section = "main"; r.classList.add("tl-newrow");
      rows.push(r);
    }
    // Widgets: drag a bar anywhere on its row to set when it shows; drag its ends to make it longer or shorter.
    const wHead = row("Widgets", null, false, null, [], true);
    wHead.querySelector(".tl-name").append(h("button", { type: "button", class: "tl-add", title: "Put a widget on the screen", onclick: e => { e.stopPropagation(); openTab("widgets"); } }, "+"));
    rows.push(wHead);
    trackRows("widgets", isW);
    if (!L.text.blocks.some(isW)) rows.push(row("", null, false, null, [h("span", { class: "tl-empty" }, "No widgets yet. Tap + (or the Widgets tab) to put a clock, the weather, news… on the screen.")]));
    else {
      const r = row("+ New row", null, false, null, [h("span", { class: "tl-empty" }, "Drag a widget's bar here to give it a row of its own.")]);
      r.dataset.track = nextTrack(); r.dataset.section = "widgets"; r.classList.add("tl-newrow");
      rows.push(r);
    }
    // Tickers and effects: one bar each (several get a row each). Drag a bar to move it, its ends to make it longer or shorter.
    lists();
    const tk = L.text.ticker, tks = L.text.tickers, ef = L.effects, fxs = ef.items;
    // Several share one row, one after another; only ones that overlap in time get another row below.
    const lanesOf = list => {
      const order = list.map((x, k) => [x.from || 0, x.to || len, k]).sort((a, c) => a[0] - c[0] || a[1] - c[1]), lanes = [];
      order.forEach(([f, t, k]) => { const ln = lanes.find(l => l.end <= f + 0.001); if (ln) { ln.ks.push(k); ln.end = t; } else lanes.push({ end: t, ks: [k] }); });
      return lanes.length ? lanes.map(l => l.ks) : [[]];
    };
    const addBtn = (title, fn) => h("button", { type: "button", class: "tl-add", title, onclick: e => { e.stopPropagation(); fn(); } }, "+");
    const group = (label, type, on, toggle, list, add, addTitle, show) => {
      lanesOf(list).forEach((ks, n) => {
        const bars = show ? ks.map(k => spanBar(type, k, len)) : [];
        const r = n ? row("", null, false, null, bars) : row(label, type, on, toggle, bars);
        if (n) r.classList.add("tl-sub"); else r.querySelector(".tl-name").append(addBtn(addTitle, add));
        rows.push(r);
      });
    };
    // A new one starts at the playhead and lasts 10 seconds (it can be dragged and stretched like the others).
    const newSpan = () => { const f = clampN(snapH(playhead), 0, Math.max(0, len - 1)), t = Math.min(len, f + 10); if (!L.text.cycle) L.text.cycle = len; return { from: f, to: t >= len ? 0 : t }; };
    const addTicker = () => {
      if (tks.length >= 8) return toast("A design can have up to 8 tickers.");
      // The design's one ticker isn't used yet: that one becomes the new one.
      if (tks.length === 1 && !tks[0].text.trim() && !tk.enabled) Object.assign(tks[0], newSpan());
      else tks.push(Object.assign({}, tks[tks.length - 1], { text: "" }, newSpan()));
      tk.enabled = true; L.text.enabled = true; change(); select({ type: "ticker", i: tks.length - 1 });
      setTimeout(() => { const ta = [...panel.querySelectorAll("textarea")].pop(); if (ta) ta.focus(); }, 50);
    };
    const addEffect = () => {
      if (fxs.length >= 6) return toast("A design can have up to 6 effects.");
      const used = new Set(fxs.map(x => x.type)), type = (EFFECT_LABELS.find(([v]) => !used.has(v)) || EFFECT_LABELS[0])[0];
      // Effects are off: the first one is set up again instead of adding another.
      if (!ef.enabled) { fxs.splice(1); Object.assign(fxs[0], newSpan()); }
      else fxs.push(Object.assign({}, fxs[fxs.length - 1], { type, banner: "", mediaId: null, image: null }, newSpan()));
      ef.enabled = true; efIdx = fxs.length - 1; change(); select({ type: "effects", i: fxs.length - 1 });
    };
    group(tks.length > 1 ? "Tickers" : "Ticker", "ticker", tk.enabled, v => { tk.enabled = v; if (v) L.text.enabled = true; }, tks, addTicker, "Add another ticker at the playhead",
      tk.enabled || tks.some(x => x.text));
    group("Effects", "effects", ef.enabled, v => { ef.enabled = v; }, fxs, addEffect, "Add another effect at the playhead", true);
    tlBody.replaceChildren(...rows, h("div", { class: "tl-playhead" }));
    rows[0].querySelector(".tl-lane").addEventListener("pointerdown", e => seekFrom(e, e.currentTarget));
    if (playhead >= len) playhead = 0;
    updatePlayhead();
  }

  // ---------- save ----------
  /** Saves the design. leaving = we're going to another page: no reload, the caller shows the message. Throws on failure. */
  async function saveDesign(leaving) {
    finishTyping();
    lists();
    saveBtn.disabled = true;
    try {
      const saved = await api("PUT", path + "/layers", isSlide ? { layers: L, bg: slideBg } : L);
      dirty = false; saveBtn.textContent = "Saved";
      if (leaving) return;
      if (undo) { undo = null; if (tab === "templates" || tab === "ai") drawSide(); }
      toast(isWall ? "Wall design saved. Its screens update within 30 seconds." : isSlide ? "Slide saved. Screens playing it update within 30 seconds." : isCh ? "Layers saved. Every screen on this channel updates within 30 seconds." : "Layers saved. The screen updates within 30 seconds.");
      // The server drops empty text and unknown pictures: reload if it changed anything we show.
      if (saved.text.blocks.length !== L.text.blocks.length || saved.specials.items.length !== L.specials.items.length) route();
    } finally { saveBtn.disabled = false; }
  }
  const saveBtn = h("button", { class: "primary", onclick: () => saveDesign(false).catch(fail) }, "Save");
  // Leaving with unsaved changes: ask, or save on its own when this is ticked (remembered in this browser).
  const autoBox = h("label", { class: "small ed-autosave", title: "When you go to another page, or switch to another window, app or browser tab, with unsaved changes: save them without asking." },
    h("input", { type: "checkbox", checked: autoSaveOn(), onchange: e => setAutoSave(e.target.checked) }), "Save automatically when I leave or switch windows");

  const onKey = e => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || "") || e.target.isContentEditable || document.querySelector("dialog[open]")) return;
    if (cropping && (e.key === "Escape" || e.key === "Enter")) { e.preventDefault(); finishCrop(e.key === "Enter"); return; }
    if (e.key === "Escape") closeMenu();
    if (e.key === "Escape" && V2 && full && !isSel("block") && !multi.size) { setFull(false); return; }
    const mod = e.ctrlKey || e.metaKey, k = (e.key || "").toLowerCase();
    if (mod) {
      // Text highlighted on the page: let the browser copy it as usual.
      const pageSel = String(window.getSelection ? window.getSelection() : "").trim();
      if (k === "z" && !e.shiftKey) { e.preventDefault(); undoStep(); return; }
      if (k === "y" || (k === "z" && e.shiftKey)) { e.preventDefault(); redoStep(); return; }
      if (k === "v" && e.altKey) { e.preventDefault(); pasteStyle(); return; }
      if (k === "v") { if (clipFor()) { e.preventDefault(); pasteClip(); } return; }
      if (!isSel("block") && !multi.size) return;
      if (k === "c" && e.altKey) { e.preventDefault(); copyStyle(); return; }
      if (k === "c" && !pageSel) { e.preventDefault(); copySel(); return; }
      if (k === "x" && !pageSel) { e.preventDefault(); if (copySel(true)) { deleteSel(); toast("Cut. Paste it with Ctrl+V."); } return; }
      if (k === "d") { e.preventDefault(); duplicateSel(); return; }
      return;
    }
    // F: hide / show everything around the design.
    if (!e.altKey && (e.key === "f" || e.key === "F")) { e.preventDefault(); toggleAll(); return; }
    if (!isSel("block") && !multi.size) return;
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); if (selectedBlocks().some(x => x.pin)) { toast("It's locked in place. Tap Unlock position first, or use its Delete button."); return; } removeSelected(); }
    if (e.key === "Escape") select(null);
    // Arrow keys: move 1 TV pixel (Shift: 10).
    const AR = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (AR) { e.preventDefault(); const k = e.shiftKey ? 10 : 1; nudge(AR[0] * k, AR[1] * k); }
  };
  document.addEventListener("keydown", onKey);

  const backHref = isSlide ? (state.slideBack || base() + "/widgets") : base() + path;
  const subTitle = (isCh ? "Channel " : isSlide ? "Slide " : isWall ? "Video wall " + wallSize(s) + " · " : "") + s.name + " · " + clientName();
  /** Switch between the new and the old designer layout (after saving or dropping changes). */
  const switchLayout = async toNew => {
    if (!(await settleLeave())) return;
    state.leaveGuard = null; window.onbeforeunload = null;
    try { localStorage.setItem(ED_LAYOUT_KEY, toNew ? "new" : "classic"); } catch (_) { /* private window */ }
    location.reload();
  };
  // Full screen (new layout): only the design, with a small floating bar.
  let full = false;
  function setFull(on) {
    full = on; const root = document.documentElement;
    root.classList.toggle("ed-full", on);
    drawTStyle();
    try {
      if (on && root.requestFullscreen && !document.fullscreenElement) root.requestFullscreen().catch(() => {});
      else if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    } catch (_) { /* the page still fills the window */ }
  }
  const onFs = () => { if (!document.fullscreenElement && full) setFull(false); };
  let onDocDown = null;
  if (V2) {
    const arV = String(isWall ? (s.cols + (s.cols - 1) * (s.bezel || 0) / 100) / (s.rows * 9 / 16 + (s.rows - 1) * (s.bezel || 0) / 100) : portrait ? 9 / 16 : 16 / 9);
    const edMenu = h("div", { class: "card ed-menu", hidden: true },
      gBar,
      h("div", { class: "ed-menu-row" }, autoBox),
      h("div", { class: "ed-menu-row" }, modeSwitch(), h("button", { type: "button", class: "small", onclick: () => switchLayout(false) }, "Use the old layout")));
    const menuBtn = h("button", { type: "button", class: "small icon-btn", title: "More: guides, rulers, lining up and settings", "aria-label": "More", "aria-haspopup": "menu",
      onclick: () => { edMenu.hidden = !edMenu.hidden; } }, "⋯");
    onDocDown = e => { if (!edMenu.hidden && !e.target.closest(".ed-menu-wrap") && !e.target.closest(".ctx-menu") && !e.target.closest("dialog")) edMenu.hidden = true; };
    document.addEventListener("pointerdown", onDocDown, true);
    document.addEventListener("fullscreenchange", onFs);
    const topBar = h("div", { class: "ed-top" },
      h("a", { href: backHref, class: "ed-back", title: "Back", "aria-label": "Back" }, "←"),
      h("div", { class: "ed-top-title" }, h("strong", {}, "Design"), h("span", { class: "small muted" }, subTitle)),
      topEdit,
      h("button", { type: "button", class: "small icon-btn", title: "Full screen: only the design", "aria-label": "Full screen", onclick: () => setFull(true) }, "⛶"),
      h("span", { class: "ed-menu-wrap" }, menuBtn, edMenu), saveBtn);
    const floatBar = h("div", { class: "ed-float" },
      h("button", { type: "button", class: "small", onclick: () => setFull(false) }, "✕ Exit full screen"), floatEdit,
      h("button", { type: "button", class: "small primary", onclick: () => saveDesign(false).catch(fail) }, "Save"));
    document.documentElement.classList.add("ed-v2");
    main.replaceChildren(h("div", { class: "ed v2" + (SIMPLE ? " simple" : "") + (portrait ? " pt" : ""), style: "--ar:" + arV },
      topBar,
      h("div", { class: "card ed-stage" }, floatBar, holBar, h("div", { class: "ed-fit" }, zoomBox), zoomChip),
      side, panelCol,
      h("div", { class: "ed-dock" }, toolbar, timeline, dockTabs)));
  } else main.replaceChildren(
    h("a", { href: backHref, class: "back" }, "← " + (isSlide ? "Back" : s.name)),
    pageHead("Design", subTitle, h("button", { type: "button", class: "small", onclick: () => switchLayout(true) }, "✨ Try the new layout"), autoBox, saveBtn),
    h("div", { class: "ed" + (pinStage ? " pin-stage" : "") + (SIMPLE ? " simple" : "") },
      toolbar, side,
      h("div", { class: "card ed-stage" }, holBar, gBar, zoomBox,
        h("p", { class: "small muted", style: "margin:.5rem 0 0" }, "Bottom to top: Background → Specials → Text, pictures, shapes & widgets → Effects.")),
      timeline));
  drawToolbar(); drawSide(); drawTimeline(); drawVideo(true); renderOverlay(); drawGuides(); drawEditBtns(); applyHide();
  setNavH(); window.addEventListener("resize", setNavH);
  window.onbeforeunload = () => (dirty ? true : undefined);
  state.leaveGuard = { isDirty: () => dirty, save: leaving => saveDesign(leaving) };
  const myHash = location.hash;
  // Switching to another window, app or browser tab with unsaved changes: save on the way out when
  // "Save automatically" is ticked; otherwise ask once on coming back (a page that's away can't show a question).
  let awayAsked = "";
  const onVis = async () => {
    if (location.hash !== myHash || !dirty || saveBtn.disabled) return;
    if (document.visibilityState === "hidden") {
      if (autoSaveOn()) { try { await saveDesign(true); toast("Changes saved automatically."); } catch (e) { fail(e); } }
      return;
    }
    if (autoSaveOn() || document.querySelector("dialog[open]")) return;
    if (JSON.stringify(L) === awayAsked) return; // already asked about these same changes
    const choice = await leaveDlg({ away: true });
    autoBox.querySelector("input").checked = autoSaveOn();
    if (choice === "save" && dirty) { try { await saveDesign(false); } catch (e) { fail(e); } }
    else awayAsked = JSON.stringify(L);
  };
  document.addEventListener("visibilitychange", onVis);
  // Stop the preview animations when leaving the page.
  const stop = () => {
    if (location.hash === myHash) return; // still here (e.g. "Keep editing" on unsaved changes)
    // Leaving the design: the page goes back to normal (the choice is remembered for next time).
    document.documentElement.classList.remove("ed-hide-nav", "ed-roomy", "ed-v2", "ed-full"); window.removeEventListener("wheel", onWheel);
    tStyle.remove();
    if (onDocDown) document.removeEventListener("pointerdown", onDocDown, true);
    document.removeEventListener("fullscreenchange", onFs); if (full && document.fullscreenElement) document.exitFullscreen().catch(() => {}); window.removeEventListener("resize", setNavH);
    finishCrop(false); finishTyping(); closeMenu(); clearTimeout(histT); setPlaying(false); if (overlay) overlay.destroy(); document.removeEventListener("keydown", onKey); document.removeEventListener("selectionchange", onSelChange); document.removeEventListener("visibilitychange", onVis); window.removeEventListener("hashchange", stop); };
  window.addEventListener("hashchange", stop);
}

// ---------- inside a client: playlists ----------
async function renderPlaylists(main) {
  const pls = await api("GET", "/playlists");
  const create = async () => {
    const r = await dialog("New playlist", field("Name", h("input", { name: "name", required: true, maxlength: 100, placeholder: "e.g. Lunch menu" })),
      { submit: "Create", onSubmit: f => api("POST", "/playlists", Object.fromEntries(f)) });
    if (r) go("/playlists/" + r.id);
  };
  main.replaceChildren(
    pageHead("Playlists", clientName(), h("button", { class: "primary", onclick: create }, "+ New playlist")),
    pls.length ? h("div", { class: "card table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Items"), h("th", {}, "Loop length"), h("th", {}, "Used on"), h("th", {}))),
      h("tbody", {}, pls.map(p => h("tr", { class: "click", onclick: e => { if (!e.target.closest("button")) go("/playlists/" + p.id); } },
        h("td", {}, h("strong", {}, p.name)),
        h("td", {}, p.itemCount),
        h("td", { class: "small" }, dur(p.loopSeconds), p.videoCount ? h("span", { class: "muted" }, " + " + p.videoCount + " video" + (p.videoCount > 1 ? "s" : "")) : null),
        h("td", { class: "small" }, p.screens.length ? p.screens.map(x => x.name).join(", ") : h("span", { class: "muted" }, "—"),
          p.scheduledOn ? h("div", { class: "muted" }, "scheduled on " + p.scheduledOn) : null),
        h("td", { style: "text-align:right" },
          h("button", { class: "small", onclick: async () => { try { const r = await api("POST", "/playlists/" + p.id + "/duplicate"); toast("Duplicated."); go("/playlists/" + r.id); } catch (e) { fail(e); } } }, "Duplicate"), " ",
          h("button", { class: "small danger", onclick: async () => {
            if (!await confirmDlg("Delete “" + p.name + "”?", "Screens using it will have no main playlist, and its schedule slots are removed. Media files are kept.")) return;
            try { await api("DELETE", "/playlists/" + p.id); toast("Deleted."); route(); } catch (e) { fail(e); }
          } }, "Delete")))))))
      : h("div", { class: "card empty" }, h("p", {}, "No playlists yet. A playlist is a list of images, videos and web pages that loops on a screen."),
        h("button", { class: "primary", onclick: create }, "+ New playlist")));
}

async function renderPlaylist(main, id) {
  const [pl, media] = await Promise.all([api("GET", "/playlists/" + id), api("GET", "/media")]);
  const items = pl.items.map(i => ({ ...i }));
  let dirty = false;
  const nameIn = h("input", { value: pl.name, maxlength: 100, style: "font-size:1.2rem;font-weight:700;max-width:420px", oninput: () => mark() });
  const totalEl = h("span", { class: "muted" });
  const saveBtn = h("button", { class: "primary", onclick: save }, "Save");
  const list = h("ul", { class: "pl-items" });
  function mark() { dirty = true; saveBtn.textContent = "Save changes"; }
  function total() {
    const secs = items.filter(i => i.kind !== "video").reduce((a, i) => a + (Number(i.duration) || 0), 0);
    const v = items.filter(i => i.kind === "video").length;
    totalEl.textContent = items.length + " items · loop " + dur(secs) + (v ? " + " + v + " video" + (v > 1 ? "s" : "") + " (full length)" : "");
  }
  let dragFrom = null;
  function draw() {
    list.replaceChildren(...items.map((it, i) => {
      const li = h("li", { class: "pl-item", draggable: true },
        h("span", { class: "handle", title: "Drag to reorder" }, "⠿"),
        thumb(it, "mini"),
        h("div", { class: "info" }, h("div", { class: "name" }, it.name), h("div", { class: "small muted" }, it.kind === "web" ? "Web page" : it.kind === "video" ? "Video" : it.kind === "widget" && it.widget && it.widget.type === "design" ? "Design slide" : it.kind === "widget" ? "Widget" : "Image")),
        // Design slides (from a template): change their words, prices and pictures in the designer.
        it.kind === "widget" && it.widget && it.widget.type === "design" ? h("button", { class: "small", title: "Change the words, prices and pictures", onclick: async () => {
          if (dirty) { await save(); if (dirty) return; }
          state.slideBack = location.hash; go("/slides/" + it.mediaId);
        } }, "✏️ Edit") : null,
        it.kind === "video" ? h("div", { class: "dur" }, "full length")
          : h("div", { class: "dur" }, h("input", { type: "number", min: 1, max: 86400, value: it.duration, "aria-label": "Seconds",
            oninput: e => { it.duration = Number(e.target.value); mark(); total(); } }), "sec"),
        h("button", { class: "icon small", title: "Move up", disabled: i === 0, onclick: () => { [items[i - 1], items[i]] = [items[i], items[i - 1]]; mark(); draw(); } }, "↑"),
        h("button", { class: "icon small", title: "Move down", disabled: i === items.length - 1, onclick: () => { [items[i + 1], items[i]] = [items[i], items[i + 1]]; mark(); draw(); } }, "↓"),
        h("button", { class: "icon small danger", title: "Remove", onclick: () => { items.splice(i, 1); mark(); draw(); } }, "✕"));
      li.addEventListener("dragstart", e => { dragFrom = i; li.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; });
      li.addEventListener("dragend", () => li.classList.remove("dragging"));
      li.addEventListener("dragover", e => { e.preventDefault(); li.classList.add("drop-before"); });
      li.addEventListener("dragleave", () => li.classList.remove("drop-before"));
      li.addEventListener("drop", e => {
        e.preventDefault(); li.classList.remove("drop-before");
        if (dragFrom == null || dragFrom === i) return;
        const [m] = items.splice(dragFrom, 1);
        items.splice(dragFrom < i ? i - 1 : i, 0, m);
        dragFrom = null; mark(); draw();
      });
      return li;
    }));
    if (!items.length) list.append(h("li", { class: "empty" }, "This playlist is empty. Add media from the right."));
    total();
  }
  async function save() {
    saveBtn.disabled = true;
    try {
      await api("PUT", "/playlists/" + id, { name: nameIn.value, items: items.map(i => ({ mediaId: i.mediaId, duration: i.duration })) });
      dirty = false; saveBtn.textContent = "Saved"; toast("Playlist saved. Screens update within 30 seconds.");
    } catch (e) { fail(e); } finally { saveBtn.disabled = false; }
  }
  const search = h("input", { type: "search", placeholder: "Search media…" });
  const picker = h("div", { class: "picker" });
  // The right panel: your media, or the design templates (added as slides).
  let pickTab = "media", templates = null, adding = false;
  const pickTabs = h("div", { class: "seg pick-tabs" });
  const drawTabs = () => pickTabs.replaceChildren(...[["media", "Media"], ["templates", "Templates"]].map(([k, l]) =>
    h("button", { type: "button", class: pickTab === k ? "on" : "", onclick: () => {
      pickTab = k; search.value = ""; search.placeholder = k === "media" ? "Search media…" : "Search templates…"; drawTabs(); drawPicker();
    } }, l)));
  async function addTemplate(tp) {
    if (adding) return;
    adding = true;
    try {
      const m = await api("POST", "/media/widget", { type: "design", name: tp.name, config: { bg: "#0f172a", layers: tp.layers } });
      media.unshift(m);
      items.push({ mediaId: m.id, name: m.name, kind: m.kind, src: m.src, widget: m.widget, duration: 15 }); mark(); draw();
      list.lastElementChild.scrollIntoView({ block: "nearest" });
      drawPicker(); // it now shows under "Your design slides"
      toast("Added “" + tp.name + "” as a slide. Tap ✏️ Edit on it to change the words and prices.");
    } catch (e) { fail(e); } finally { adding = false; }
  }
  const drawTemplates = () => {
    if (!templates) {
      picker.replaceChildren(h("p", { class: "muted small" }, "Loading templates…"));
      api("GET", "/layer-templates").then(t => { templates = t; }, () => { templates = []; }).then(() => { if (pickTab === "templates") drawPicker(); });
      return;
    }
    const q = search.value.toLowerCase();
    const list2 = templates.filter(tp => (tp.name + " " + (tp.description || "")).toLowerCase().includes(q));
    const mine = media.filter(m => m.category === "slide" && m.name.toLowerCase().includes(q));
    const addMine = m => { items.push({ mediaId: m.id, name: m.name, kind: m.kind, src: m.src, widget: m.widget, duration: 15 }); mark(); draw(); list.lastElementChild.scrollIntoView({ block: "nearest" }); toast("Added your slide “" + m.name + "”."); };
    picker.replaceChildren(
      mine.length ? h("div", { class: "small muted ed-cat", style: "margin:.25rem .4rem" }, "Your design slides (already edited)") : null,
      ...mine.map(m => h("div", { class: "pick", title: "Add this slide", onclick: () => addMine(m) }, thumb(m, "mini"),
        h("div", { class: "info", style: "flex:1;min-width:0" }, h("div", { class: "small", style: "font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, m.name),
          h("div", { class: "small muted" }, m.usedIn.length ? "In " + m.usedIn.map(p => p.name).join(", ") : "Not in a playlist")), h("span", { class: "btn small" }, "+ Add"))),
      h("div", { class: "small muted ed-cat", style: "margin:.6rem .4rem .25rem" }, "Templates"),
      h("p", { class: "small muted", style: "margin:.25rem .4rem .5rem" }, "A template becomes a new full-screen slide in this playlist. Change its words and prices with ✏️ Edit."),
      ...list2.map(tp => h("div", { class: "pick", title: "Add as a slide", onclick: () => addTemplate(tp) },
        thumb({ kind: "widget", widget: { type: "design", config: { bg: "#0f172a", layers: tp.layers } } }, "mini"),
        h("div", { class: "info", style: "flex:1;min-width:0" }, h("div", { class: "small", style: "font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, tp.name),
          h("div", { class: "small muted", style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, tp.global ? "🌐 Global" + (tp.builtIn ? " · " + tp.category : "") : "📁 " + clientName() + " template")),
        h("span", { class: "btn small" }, "+ Add"))));
    if (!list2.length) picker.append(h("p", { class: "muted small" }, templates.length ? "No templates match." : "No templates."));
  };
  let pickCat = "all";
  const drawPicker = () => {
    if (pickTab === "templates") return drawTemplates();
    const q = search.value.toLowerCase();
    const inCat = pickCat === "all" ? media : media.filter(m => m.category === pickCat);
    picker.replaceChildren(categoryChips(media, pickCat, k => { pickCat = k; drawPicker(); }), ...inCat.filter(m => m.name.toLowerCase().includes(q)).map(m => h("div", { class: "pick", title: "Add to playlist", onclick: () => {
      items.push({ mediaId: m.id, name: m.name, kind: m.kind, src: m.src, widget: m.widget, duration: m.kind === "web" ? 30 : m.kind === "widget" ? 15 : 10 }); mark(); draw();
      list.lastElementChild.scrollIntoView({ block: "nearest" });
    } }, thumb(m, "mini"), h("div", { class: "info", style: "flex:1;min-width:0" }, h("div", { class: "small", style: "font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, m.name),
      h("div", { class: "small muted" }, m.kind === "widget" ? widgetName(m.widget && m.widget.type) || "widget" : m.kind)), h("span", { class: "btn small" }, "+ Add"))));
    if (!media.length) picker.append(h("p", { class: "muted small" }, "No media yet. ", h("a", { href: base() + "/media" }, "Upload some"), "."));
  };
  search.addEventListener("input", drawPicker);
  main.replaceChildren(
    h("a", { href: base() + "/playlists", class: "back", onclick: e => { if (dirty && !confirm("Leave without saving your changes?")) e.preventDefault(); } }, "← All playlists"),
    h("div", { class: "page-head" }, h("div", {}, nameIn, h("div", { class: "muted small", style: "margin-top:.25rem" }, clientName())), h("div", { class: "actions" }, saveBtn)),
    h("div", { class: "grid", style: "grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); align-items:start" },
      h("div", { class: "card", style: "grid-column: span 2; min-width:0" }, h("div", { style: "margin-bottom:.75rem" }, totalEl), list),
      h("div", { class: "card" }, h("h2", {}, "Add to playlist"), pickTabs, h("div", { class: "field" }, search), picker)));
  drawTabs();
  // On narrow screens the 2-column span would overflow.
  if (window.innerWidth < 760) main.querySelector(".card").style.gridColumn = "auto";
  draw(); drawPicker();
  window.onbeforeunload = () => (dirty ? true : undefined);
}

// ---------- inside a client: media ----------
// ---------- media library categories ----------
const MEDIA_TABS = [["all", "All"], ["video", "Videos"], ["picture", "Pictures"], ["background", "Backgrounds"], ["png", "PNG files"], ["shape", "Shapes"], ["web", "Web pages"], ["widget", "Widgets"], ["slide", "Design slides"]];
const PICTURE_CATS = [["picture", "Picture"], ["background", "Background"], ["png", "PNG file"], ["shape", "Shape"]];
const CAT_HINT = {
  background: "Full-screen pictures to put behind a design. In the designer they fill the screen behind everything.",
  png: "PNG files, usually with a see-through background: logos, cut-out food photos, stickers.",
  shape: "Shapes for designs: banners, price bursts, arrows, circles… Make one in any colour with “+ Add shape”, or upload your own.",
  video: "Videos play in the playlist (the Video layer), to their end.",
  slide: "Full-screen slides made from templates for the old playlists. Screens don't play them any more; you can delete them, or start a screen's design from the same template in Design → Templates."
};
/** Category chips with counts; onpick(key). Empty extra tabs (web pages, widgets) are hidden. */
function categoryChips(media, current, onpick, keys) {
  const count = k => k === "all" ? media.length : media.filter(m => m.category === k).length;
  return h("div", { class: "cat-chips", role: "tablist" }, MEDIA_TABS.filter(([k]) => (!keys || keys.includes(k)) && (count(k) || ["all", "video", "picture", "background", "png", "shape"].includes(k)))
    .map(([k, l]) => h("button", { type: "button", role: "tab", class: "chip" + (current === k ? " on" : ""), "aria-selected": String(current === k), onclick: () => onpick(k) }, l, h("span", { class: "chip-n" }, String(count(k))))));
}

// Ready-made shapes, drawn as see-through PNG pictures in the colour you pick: [name, viewBox width, height, SVG inside].
const SHAPES = [
  ["Rectangle", 200, 100, () => '<rect x="4" y="4" width="192" height="92"/>'],
  ["Rounded box", 200, 100, () => '<rect x="4" y="4" width="192" height="92" rx="22"/>'],
  ["Circle", 100, 100, () => '<circle cx="50" cy="50" r="46"/>'],
  ["Price burst", 100, 100, () => { const p = []; for (let i = 0; i < 32; i++) { const a = Math.PI * i / 16 - Math.PI / 2, r = i % 2 ? 38 : 48; p.push((50 + r * Math.cos(a)).toFixed(1) + "," + (50 + r * Math.sin(a)).toFixed(1)); } return '<polygon points="' + p.join(" ") + '"/>'; }],
  ["Star", 100, 100, () => { const p = []; for (let i = 0; i < 10; i++) { const a = Math.PI * i / 5 - Math.PI / 2, r = i % 2 ? 20 : 47; p.push((50 + r * Math.cos(a)).toFixed(1) + "," + (52 + r * Math.sin(a)).toFixed(1)); } return '<polygon points="' + p.join(" ") + '"/>'; }],
  ["Banner", 240, 80, () => '<polygon points="4,8 236,8 216,40 236,72 4,72 24,40"/>'],
  ["Tag", 220, 90, () => '<path d="M4 14 Q4 4 14 4 H176 L216 45 L176 86 H14 Q4 86 4 76 Z"/>'],
  ["Arrow", 200, 100, () => '<polygon points="4,32 130,32 130,6 196,50 130,94 130,68 4,68"/>'],
  ["Speech bubble", 200, 140, () => '<path d="M24 4 H176 Q196 4 196 24 V88 Q196 108 176 108 H80 L44 136 L52 108 H24 Q4 108 4 88 V24 Q4 4 24 4 Z"/>'],
  ["Heart", 100, 92, () => '<path d="M50 88 C20 66 4 50 4 30 C4 14 16 4 30 4 C40 4 46 10 50 16 C54 10 60 4 70 4 C84 4 96 14 96 30 C96 50 80 66 50 88 Z"/>'],
  ["Triangle", 100, 90, () => '<polygon points="50,4 96,86 4,86"/>'],
  ["Bar", 200, 24, () => '<rect x="2" y="2" width="196" height="20" rx="10"/>'],
  ["Ring", 100, 100, () => '<circle cx="50" cy="50" r="42"/>']
];
const shapeSvg = (sh, fill, outline, k) => {
  const ring = sh[0] === "Ring";
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + sh[1] + ' ' + sh[2] + '" width="' + Math.round(sh[1] * k) + '" height="' + Math.round(sh[2] * k) + '">' +
    '<g fill="' + (ring ? "none" : fill) + '" stroke="' + (ring ? fill : outline || "none") + '" stroke-width="' + (ring ? 10 : outline ? 4 : 0) + '" stroke-linejoin="round">' + sh[3]() + '</g></svg>';
};
/** A shape → a see-through PNG file (longest side 1200 px). */
function shapePng(sh, fill, outline) {
  return new Promise((resolve, reject) => {
    const k = 1200 / Math.max(sh[1], sh[2]);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = Math.round(sh[1] * k); c.height = Math.round(sh[2] * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      c.toBlob(b => b ? resolve(new File([b], sh[0] + ".png", { type: "image/png" })) : reject(new Error("Couldn't draw the shape.")), "image/png");
    };
    img.onerror = () => reject(new Error("Couldn't draw the shape."));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(shapeSvg(sh, fill, outline, k));
  });
}
async function shapeDialog() {
  let pick = SHAPES[0];
  const fill = h("input", { type: "color", value: "#dc2626" }), outOn = h("input", { type: "checkbox" }), out = h("input", { type: "color", value: "#ffffff" });
  const name = h("input", { name: "name", maxlength: 200, placeholder: "e.g. Red price burst" });
  const grid = h("div", { class: "shape-grid" });
  const draw = () => grid.replaceChildren(...SHAPES.map(sh => h("button", { type: "button", class: "shape-pick" + (sh === pick ? " on" : ""), title: sh[0], "aria-label": sh[0],
    onclick: () => { pick = sh; draw(); }, html: shapeSvg(sh, fill.value, outOn.checked ? out.value : null, 1).replace("<svg ", '<svg style="max-width:100%;max-height:52px" ') })));
  [fill, out].forEach(x => x.addEventListener("input", draw)); outOn.addEventListener("change", draw);
  draw();
  const r = await dialog("Add a shape", h("div", {}, grid,
    h("div", { class: "row", style: "gap:1rem;flex-wrap:wrap;margin:.75rem 0" }, h("label", { class: "color-in" }, fill, "Colour"),
      h("label", { class: "check-row" }, outOn, "Outline"), h("label", { class: "color-in" }, out, "Outline colour")),
    field("Name", name)),
  { submit: "Add shape", onSubmit: async () => {
    const file = await shapePng(pick, fill.value, outOn.checked ? out.value : null);
    const fd = new FormData(); fd.append("category", "shape"); fd.append("files", file, (name.value.trim() || pick[0]) + ".png");
    return api("POST", "/media", fd);
  } });
  if (r) { toast("Shape added. Use it in the designer's Media tab."); route(); }
}

/**
 * Uploads pictures/videos from the computer into the current client's media library.
 * category: put pictures in a library category (background, png, shape…). Resolves with the new media items.
 */
function uploadMediaFiles(files, { category = null, onProgress = null, global = false } = {}) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    if (category) fd.append("category", category);
    files.forEach(f => fd.append("files", f));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/media" + (global ? "?global=1" : ""));
    for (const [k, v] of Object.entries(scopeHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = e => { if (e.lengthComputable && onProgress) onProgress(Math.round(e.loaded / e.total * 100)); };
    xhr.onload = () => {
      let d = null; try { d = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status === 201 && Array.isArray(d)) resolve(d);
      else reject(new Error((d && d.error) || "Upload failed."));
    };
    xhr.onerror = () => reject(new Error("Upload failed: network error."));
    xhr.send(fd);
  });
}

// ---------- picture editor (Media library): AI text changes, background removal, adjustments; saves a new picture ----------
// Everything is drawn in the browser on a canvas. The AI (Claude) only looks at the picture and says what to change;
// the original picture is never changed: the result is saved as a new picture (JPG or see-through PNG).
const PE_FONTS = { sans: "Arial, Helvetica, sans-serif", serif: "Georgia, 'Times New Roman', serif",
  condensed: "'Arial Narrow', 'Roboto Condensed', 'Oswald', sans-serif", script: "'Brush Script MT', 'Segoe Script', cursive" };
const peCanvas = (w, h) => { const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
const peCopy = src => { const c = peCanvas(src.width, src.height); c.getContext("2d").drawImage(src, 0, 0); return c; };
/** Brightness / contrast / color strength (-100..100) and black and white, pixel by pixel (works on every browser). */
function peAdjust(src, a) {
  const c = peCopy(src);
  if (!a.brightness && !a.contrast && !a.saturation && !a.grayscale) return c;
  const ctx = c.getContext("2d", { willReadFrequently: true }), im = ctx.getImageData(0, 0, c.width, c.height), d = im.data;
  const b = a.brightness * 2.55, k = a.contrast * 2.55, f = (259 * (k + 255)) / (255 * (259 - k)), s = a.grayscale ? 0 : 1 + a.saturation / 100;
  for (let i = 0; i < d.length; i += 4) {
    let r = f * (d[i] - 128) + 128 + b, g = f * (d[i + 1] - 128) + 128 + b, bl = f * (d[i + 2] - 128) + 128 + b;
    const y = 0.299 * r + 0.587 * g + 0.114 * bl;
    d[i] = y + (r - y) * s; d[i + 1] = y + (g - y) * s; d[i + 2] = y + (bl - y) * s;
  }
  ctx.putImageData(im, 0, 0);
  return c;
}
/** Makes the area around the seed points see-through, spreading over colors close to each seed's color. Soft edge of 1 pixel. */
function peFlood(c, seeds, tol) {
  const W = c.width, H = c.height, ctx = c.getContext("2d", { willReadFrequently: true }), im = ctx.getImageData(0, 0, W, H), d = im.data;
  const done = new Uint8Array(W * H), q = new Int32Array(W * H), lim = tol * tol * 3;
  let removed = 0;
  for (const [sx, sy] of seeds) {
    const p0 = sy * W + sx;
    if (done[p0] || d[p0 * 4 + 3] === 0 && seeds.length > 1) continue;
    const r0 = d[p0 * 4], g0 = d[p0 * 4 + 1], b0 = d[p0 * 4 + 2];
    let head = 0, tail = 0; q[tail++] = p0; done[p0] = 1;
    while (head < tail) {
      const p = q[head++], x = p % W, y = (p / W) | 0;
      d[p * 4 + 3] = 0; removed++;
      for (const n of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (n < 0 || done[n]) continue;
        const dr = d[n * 4] - r0, dg = d[n * 4 + 1] - g0, db = d[n * 4 + 2] - b0, dist = dr * dr + dg * dg + db * db;
        if (dist <= lim || d[n * 4 + 3] === 0) { done[n] = 1; q[tail++] = n; }
        else if (dist <= lim * 2.6) { done[n] = 2; d[n * 4 + 3] = Math.min(d[n * 4 + 3], Math.round(255 * (Math.sqrt(dist / lim) - 1) / 0.62)); }
      }
    }
  }
  ctx.putImageData(im, 0, 0);
  return removed;
}
/** Seeds for "remove background": the edge pixels close to the most common edge color. */
function peEdgeSeeds(c, tol) {
  const W = c.width, H = c.height, d = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const pts = [];
  for (let x = 0; x < W; x += 1) pts.push([x, 0], [x, H - 1]);
  for (let y = 0; y < H; y += 1) pts.push([0, y], [W - 1, y]);
  const counts = new Map();
  for (const [x, y] of pts) { const i = (y * W + x) * 4; if (d[i + 3] < 10) continue; const k = (d[i] >> 4) + "," + (d[i + 1] >> 4) + "," + (d[i + 2] >> 4); counts.set(k, (counts.get(k) || 0) + 1); }
  if (!counts.size) return [];
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0].split(",").map(v => v * 16 + 8);
  const lim = (tol + 12) * (tol + 12) * 3;
  return pts.filter(([x, y]) => { const i = (y * W + x) * 4, dr = d[i] - top[0], dg = d[i + 1] - top[1], db = d[i + 2] - top[2]; return d[i + 3] >= 10 && dr * dr + dg * dg + db * db <= lim; });
}
/** The middle color of the thin ring just outside a box (what the letters sit on). */
function peRingColor(c, x, y, w, h) {
  const W = c.width, H = c.height, d = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data, px = [];
  const add = (X, Y) => { X = Math.round(X); Y = Math.round(Y); if (X < 0 || Y < 0 || X >= W || Y >= H) return; const i = (Y * W + X) * 4; px.push([d[i], d[i + 1], d[i + 2], d[i + 3]]); };
  const step = Math.max(1, Math.round((w + h) / 200));
  for (let o = 1; o <= 3; o++) {
    for (let X = x - o; X <= x + w + o; X += step) { add(X, y - o); add(X, y + h + o); }
    for (let Y = y - o; Y <= y + h + o; Y += step) { add(x - o, Y); add(x + w + o, Y); }
  }
  if (!px.length) return "rgba(255,255,255,1)";
  const mid = k => px.map(p => p[k]).sort((a, b) => a - b)[px.length >> 1];
  return "rgba(" + mid(0) + "," + mid(1) + "," + mid(2) + "," + (mid(3) / 255).toFixed(3) + ")";
}

async function pictureEditor(m, { toGlobal = false } = {}) {
  const img = new Image();
  img.src = m.src;
  try { await img.decode(); } catch (_) { /* checked below */ }
  if (!img.naturalWidth) { toast("This picture can't be opened in the editor.", true); return; }
  const MAX = 2400, sc = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
  let work = peCanvas(img.naturalWidth * sc, img.naturalHeight * sc);
  work.getContext("2d").drawImage(img, 0, 0, work.width, work.height);
  const original = peCopy(work);
  const undo = [];
  let adjBase = null, found = [], tapMode = false, changed = false;
  const adj = { brightness: 0, contrast: 0, saturation: 0, grayscale: false };

  const view = h("canvas", { class: "pe-canvas" });
  const boxes = h("div", { class: "pe-boxes" });
  const stage = h("div", { class: "pe-stage" }, view, boxes);
  const status = h("p", { class: "small muted pe-status" });
  const show = () => {
    view.width = work.width; view.height = work.height;
    view.getContext("2d").drawImage(work, 0, 0);
    boxes.replaceChildren(...found.map((t, i) => h("div", { class: "pe-box", "data-i": i, style: `left:${t.x}%;top:${t.y}%;width:${t.w}%;height:${t.h}%` })));
    undoBtn.disabled = !undo.length;
    stage.classList.toggle("tap", tapMode);
  };
  const commitAdj = () => {
    if (!adjBase) return;
    adjBase = null; Object.assign(adj, { brightness: 0, contrast: 0, saturation: 0, grayscale: false });
    sliders.forEach(([k, el]) => { el.value = 0; }); bw.checked = false;
  };
  const push = () => { commitAdj(); undo.push(peCopy(work)); if (undo.length > 15) undo.shift(); changed = true; };
  const geometry = () => { found = []; renderFound(); };

  // --- text ---
  const replaceText = t => {
    const W = work.width, H = work.height, x = t.x / 100 * W, y = t.y / 100 * H, w = t.w / 100 * W, hh = t.h / 100 * H;
    // A little extra around the box (the AI's boxes are close, not exact), more to the sides.
    const pad = Math.max(2, hh * 0.15), padX = Math.max(3, hh * 0.3), ctx = work.getContext("2d");
    // Whole pixels, so the cover has no half-see-through edge.
    const rx = Math.floor(x - padX), ry = Math.floor(y - pad), rw = Math.ceil(x + w + padX) - rx, rh = Math.ceil(y + hh + pad) - ry;
    const bg = peRingColor(work, rx, ry, rw, rh);
    ctx.save(); ctx.clearRect(rx, ry, rw, rh); ctx.fillStyle = bg; ctx.fillRect(rx, ry, rw, rh);
    const txt = String(t.newText || "").trim();
    if (txt) {
      let size = hh * 0.92;
      const font = () => (t.bold ? "bold " : "") + Math.max(4, size) + "px " + (PE_FONTS[t.font] || PE_FONTS.sans);
      ctx.font = font();
      const room = Math.max(w, Math.min(W * 0.96, w * 1.25));
      while (ctx.measureText(txt).width > room && size > 4) { size *= 0.94; ctx.font = font(); }
      ctx.fillStyle = t.color || "#000000"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(txt, Math.min(W - room / 2, Math.max(room / 2, x + w / 2)), y + hh / 2 + size * 0.04);
    }
    ctx.restore();
  };
  const foundList = h("div", { class: "pe-found" });
  const renderFound = () => {
    foundList.replaceChildren(...(found.length ? [
      ...found.map((t, i) => h("div", { class: "pe-text-row" },
        h("input", { value: t.newText, "data-noi18n": "", "aria-label": "Text", maxlength: 200,
          onfocus: () => boxes.querySelector(`[data-i="${i}"]`)?.classList.add("on"), onblur: () => boxes.querySelector(`[data-i="${i}"]`)?.classList.remove("on"),
          oninput: e => { t.newText = e.target.value; } }),
        h("button", { type: "button", class: "small", title: "Remove this text from the picture", onclick: () => { t.newText = ""; renderFound(); } }, "✕"))),
      h("button", { type: "button", class: "small primary", onclick: () => {
        const todo = found.filter(t => t.newText !== t.text);
        if (!todo.length) { toast("Change some words first."); return; }
        push(); todo.forEach(replaceText);
        found = found.filter(t => t.newText.trim()).map(t => Object.assign(t, { text: t.newText }));
        show(); renderFound(); toast("Text changed.");
      } }, "Apply text changes")]
      : [h("p", { class: "small muted" }, "Tap ✨ Find text and the AI lists the words in the picture so you can change them.")]));
  };

  // --- AI ---
  const aiReq = h("textarea", { rows: 2, maxlength: 1000, placeholder: I18N.t("For example: change “Open” to “Closed”, remove the white background, make it brighter") });
  const aiNote = h("p", { class: "small pe-ai-note" });
  const aiLeft = h("span", { class: "small muted" });
  const aiBtns = [];
  const runAi = async request => {
    aiBtns.forEach(b => (b.disabled = true)); aiNote.textContent = "The AI is looking at the picture…";
    try {
      commitAdj();
      const big = Math.max(work.width, work.height), s = Math.min(1, 1568 / big), small = peCanvas(work.width * s, work.height * s);
      small.getContext("2d").drawImage(work, 0, 0, small.width, small.height);
      const r = await api("POST", "/ai/picture", { image: small.toDataURL("image/png").length < 6e6 ? small.toDataURL("image/png") : small.toDataURL("image/jpeg", 0.9), request,
        lang: I18N.lang ? I18N.lang() : "en" });
      aiLeft.textContent = r.left + " AI request(s) left today";
      aiNote.textContent = r.summary || "";
      if (!request) { found = r.texts.map(t => Object.assign(t, { newText: t.text })); renderFound(); show(); return; }
      const edits = r.texts.filter(t => t.newText !== t.text);
      const any = edits.length || r.crop || r.brightness || r.contrast || r.saturation || r.grayscale || r.rotate || r.flip || r.removeBackground;
      if (!any) { found = r.texts.map(t => Object.assign(t, { newText: t.text })); renderFound(); show(); return; }
      push();
      edits.forEach(replaceText);
      found = r.texts.filter(t => t.newText.trim()).map(t => Object.assign(t, { text: t.newText }));
      if (r.crop) { const c = r.crop, nw = peCanvas(c.w / 100 * work.width, c.h / 100 * work.height); nw.getContext("2d").drawImage(work, -c.x / 100 * work.width, -c.y / 100 * work.height); work = nw; found = []; }
      if (r.brightness || r.contrast || r.saturation || r.grayscale) work = peAdjust(work, r);
      if (r.removeBackground) peFlood(work, peEdgeSeeds(work, Number(tolEl.value)), Number(tolEl.value));
      if (r.rotate) { rotate(r.rotate, true); }
      if (r.flip) { flip(true); }
      renderFound(); show();
    } catch (e) { aiNote.textContent = ""; fail(e); }
    finally { aiBtns.forEach(b => (b.disabled = false)); }
  };
  const doBtn = h("button", { type: "button", class: "primary small", onclick: () => { const v = aiReq.value.trim(); if (!v) { toast("Type what to change first."); aiReq.focus(); return; } runAi(v); } }, "✨ Do it");
  const findBtn = h("button", { type: "button", class: "small", onclick: () => runAi("") }, "✨ Find text");
  aiBtns.push(doBtn, findBtn);
  const aiBox = h("section", { class: "pe-sec" }, h("h3", {}, "✨ Edit with AI"), aiReq, h("div", { class: "pe-row" }, doBtn, findBtn, aiLeft), aiNote);
  api("GET", "/ai/status").then(s => {
    if (!s.enabled) aiBox.replaceChildren(h("h3", {}, "✨ Edit with AI"), h("p", { class: "small muted" }, "AI editing isn't set up on this portal yet. You can still remove backgrounds and adjust the picture below."));
    else if (s.left !== null) aiLeft.textContent = s.left + " AI request(s) left today";
  }).catch(() => {});

  // --- background ---
  const tolEl = h("input", { type: "range", min: 4, max: 90, value: 32, "aria-label": "How close a color must be" });
  const tapBtn = h("button", { type: "button", class: "small", onclick: () => { tapMode = !tapMode; tapBtn.classList.toggle("on", tapMode); show(); status.textContent = tapMode ? "Tap the color to remove on the picture." : ""; } }, "👆 Tap a color to remove");
  view.addEventListener("click", e => {
    if (!tapMode) return;
    const r = view.getBoundingClientRect(), x = Math.floor((e.clientX - r.left) / r.width * work.width), y = Math.floor((e.clientY - r.top) / r.height * work.height);
    if (x < 0 || y < 0 || x >= work.width || y >= work.height) return;
    push(); peFlood(work, [[x, y]], Number(tolEl.value)); show();
  });
  const autoBg = () => {
    const seeds = peEdgeSeeds(work, Number(tolEl.value));
    if (!seeds.length) { toast("The edges are already see-through."); return; }
    push(); peFlood(work, seeds, Number(tolEl.value)); show();
    toast("Background removed. Save as PNG to keep it see-through.");
  };
  const trim = () => {
    const W = work.width, H = work.height, d = work.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) { toast("The picture is empty."); return; }
    if (x0 === 0 && y0 === 0 && x1 === W - 1 && y1 === H - 1) { toast("There are no empty edges to trim."); return; }
    push(); const nw = peCanvas(x1 - x0 + 1, y1 - y0 + 1); nw.getContext("2d").drawImage(work, -x0, -y0); work = nw; geometry(); show();
  };
  const bgBox = h("section", { class: "pe-sec" }, h("h3", {}, "Background"),
    h("div", { class: "pe-row" }, h("button", { type: "button", class: "small", onclick: autoBg }, "Remove background"), tapBtn, h("button", { type: "button", class: "small", onclick: trim }, "Trim empty edges")),
    h("label", { class: "small pe-slider" }, "Color match", tolEl),
    h("p", { class: "small muted" }, "Works best on a plain background (white or one color). If too much or too little goes, Undo and move Color match."));

  // --- adjust ---
  const slider = (k, label) => {
    const el = h("input", { type: "range", min: -100, max: 100, value: 0, "aria-label": label, oninput: () => {
      if (!adjBase) { undo.push(peCopy(work)); if (undo.length > 15) undo.shift(); adjBase = peCopy(work); changed = true; }
      adj[k] = Number(el.value); work = peAdjust(adjBase, adj); show();
    } });
    return [k, el, h("label", { class: "small pe-slider" }, label, el)];
  };
  const sliders = [slider("brightness", "Brightness"), slider("contrast", "Contrast"), slider("saturation", "Color")];
  const bw = h("input", { type: "checkbox", onchange: () => {
    if (!adjBase) { undo.push(peCopy(work)); adjBase = peCopy(work); changed = true; }
    adj.grayscale = bw.checked; work = peAdjust(adjBase, adj); show();
  } });
  function rotate(deg, inAi) {
    if (!inAi) push();
    const turn = deg % 180 !== 0, nw = peCanvas(turn ? work.height : work.width, turn ? work.width : work.height), ctx = nw.getContext("2d");
    ctx.translate(nw.width / 2, nw.height / 2); ctx.rotate(deg * Math.PI / 180); ctx.drawImage(work, -work.width / 2, -work.height / 2);
    work = nw; geometry(); if (!inAi) show();
  }
  function flip(inAi) {
    if (!inAi) push();
    const nw = peCanvas(work.width, work.height), ctx = nw.getContext("2d"); ctx.translate(nw.width, 0); ctx.scale(-1, 1); ctx.drawImage(work, 0, 0);
    work = nw; geometry(); if (!inAi) show();
  }
  const adjBox = h("section", { class: "pe-sec" }, h("h3", {}, "Adjust"), ...sliders.map(s => s[2]),
    h("label", { class: "small check-inline" }, bw, " Black and white"),
    h("div", { class: "pe-row" }, h("button", { type: "button", class: "small", onclick: () => rotate(90) }, "↻ Rotate"), h("button", { type: "button", class: "small", onclick: () => flip() }, "⇋ Flip")));

  const undoBtn = h("button", { type: "button", class: "small", onclick: () => { if (!undo.length) return; adjBase = null; Object.assign(adj, { brightness: 0, contrast: 0, saturation: 0, grayscale: false }); sliders.forEach(s => (s[1].value = 0)); bw.checked = false; work = undo.pop(); geometry(); show(); } }, "↶ Undo");
  const resetBtn = h("button", { type: "button", class: "small", onclick: () => { push(); work = peCopy(original); geometry(); show(); } }, "Start over");

  // --- save ---
  const base = String(m.name || "picture").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/( \(edited\))+$/, "");
  const nameIn = h("input", { value: (base + " (edited)").slice(0, 200), maxlength: 200, "aria-label": "Name of the new picture", "data-noi18n": "" });
  const save = async (png, btn) => {
    commitAdj();
    const name = (nameIn.value.trim() || base + " (edited)").slice(0, 190);
    let out = work;
    if (!png) { out = peCanvas(work.width, work.height); const c = out.getContext("2d"); c.fillStyle = "#ffffff"; c.fillRect(0, 0, out.width, out.height); c.drawImage(work, 0, 0); }
    btn.disabled = true;
    try {
      const blob = await new Promise(r => out.toBlob(r, png ? "image/png" : "image/jpeg", 0.92));
      const file = new File([blob], name + (png ? ".png" : ".jpg"), { type: png ? "image/png" : "image/jpeg" });
      const cat = png ? (m.category === "picture" || !m.category ? "png" : m.category) : (m.category === "png" ? "picture" : m.category || "picture");
      const d = await uploadMediaFiles([file], { global: toGlobal, category: cat });
      // The upload keeps the file name as the picture's name.
      if (d[0] && d[0].name !== name && !d[0].reused) await api("PATCH", "/media/" + d[0].id, { name }).catch(() => {});
      changed = false; dlg.close();
      toast(toGlobal ? "Saved as a new picture in Global media." : "Saved as a new picture. The original didn't change.");
      route();
    } catch (e) { fail(e); btn.disabled = false; }
  };
  const jpgBtn = h("button", { type: "button", class: "primary", onclick: e => save(false, e.currentTarget) }, "Save as new picture (JPG)");
  const pngBtn = h("button", { type: "button", class: "primary", onclick: e => save(true, e.currentTarget) }, "Save as PNG (see-through)");
  const dlg = h("dialog", { class: "pe-dlg" },
    h("div", { class: "pe-head" }, h("h2", {}, "Edit picture"), h("span", { class: "small muted", "data-noi18n": "" }, m.name),
      h("button", { type: "button", class: "small pe-close", "aria-label": "Close", onclick: () => close() }, "✕")),
    h("div", { class: "pe-body" },
      h("div", { class: "pe-left" }, stage, status, h("div", { class: "pe-row" }, undoBtn, resetBtn)),
      h("div", { class: "pe-right" }, aiBox, h("section", { class: "pe-sec" }, h("h3", {}, "Text in the picture"), foundList), bgBox, adjBox)),
    h("div", { class: "pe-foot" }, field("Name of the new picture", nameIn),
      h("div", { class: "pe-row" }, h("button", { type: "button", onclick: () => close() }, "Cancel"), jpgBtn, pngBtn),
      h("p", { class: "small muted" }, toGlobal ? "The new picture goes into Global media. The original stays as it is." : "The new picture goes into this client's media. The original stays as it is.")));
  const close = async () => {
    if (changed && !await confirmDlg("Close without saving?", "Your changes to this picture will be lost.", "Close")) return;
    changed = false; dlg.close();
  };
  dlg.addEventListener("cancel", e => { e.preventDefault(); close(); });
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  renderFound(); show();
  dlg.showModal();
}

/** Your team's admins manage global media (shared with every client). */
const globalAdmin = () => isStaff() && isAdmin();
async function renderMedia(main) {
  const all = await api("GET", "/media");
  // Two libraries: this client's own media, and global media that every client can use.
  const isGlobal = state.libScope === "global";
  const media = all.filter(m => !!m.global === isGlobal);
  const canUpload = !isGlobal || globalAdmin();
  const canEdit = m => !m.global || globalAdmin();
  const tab = state.libTab && MEDIA_TABS.some(([k]) => k === state.libTab) ? state.libTab : "all";
  const pictureTab = PICTURE_CATS.some(([k]) => k === tab);
  const input = h("input", { type: "file", multiple: true, accept: tab === "video" ? "video/*" : pictureTab ? "image/*" : "image/*,video/*", class: "hidden", onchange: e => upload([...e.target.files]) });
  const bar = h("div", {});
  const zone = h("div", { class: "dropzone" }, h("div", {}, "Drag images or videos here, or "),
    h("button", { class: "small", onclick: () => input.click(), style: "margin-top:.5rem" }, "Choose files"),
    h("div", { class: "small", style: "margin-top:.5rem" }, "JPG, PNG, GIF, WebP · MP4, WebM, MOV · up to 2 GB each"), bar, input);
  zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", e => { e.preventDefault(); zone.classList.remove("over"); upload([...e.dataTransfer.files]); });

  function upload(files) {
    if (!files.length) return;
    const prog = h("div", {}); const label = h("div", { class: "small" }, "Uploading " + files.length + " file(s)…");
    bar.replaceChildren(label, h("div", { class: "progress" }, prog));
    // Uploading from a picture tab (Backgrounds, Shapes…) puts the pictures in that category.
    uploadMediaFiles(files, { global: isGlobal, category: pictureTab ? tab : null, onProgress: p => { prog.style.width = p + "%"; label.textContent = "Uploading… " + p + "%"; } })
      .then(d => { toast(isGlobal ? "Uploaded " + d.length + " file(s) to global media. Every client can use them now." : d.some(m => m.reused) ? "Uploaded " + d.length + " file(s). Some were already in Global media, so they're used from there (no extra space)." : "Uploaded " + d.length + " file(s)."); route(); })
      .catch(e => { bar.replaceChildren(); fail(e); });
  }
  const addWeb = async () => {
    const r = await dialog("Add a web page", h("div", {},
      h("p", { class: "muted small" }, "Shows a live web page on the screen, for example a menu board, dashboard or news feed. The page must allow being shown full-screen."),
      field("Web address", h("input", { name: "url", type: "url", required: true, placeholder: "https://" })),
      field("Name", h("input", { name: "name", maxlength: 200, placeholder: "optional" }))),
    { submit: "Add", onSubmit: f => api("POST", "/media/web", Object.fromEntries(f)) });
    if (r) { toast("Web page added."); route(); }
  };
  const shown = tab === "all" ? media : media.filter(m => m.category === tab);
  const tabLabel = (MEDIA_TABS.find(([k]) => k === tab) || [])[1];
  const nMine = all.filter(m => !m.global).length, nGlobal = all.length - nMine;
  const pickScope = v => { state.libScope = v; route(); };
  const scopeBar = h("div", { class: "scope-tabs", role: "tablist", "aria-label": "Which media" },
    h("button", { type: "button", role: "tab", class: isGlobal ? "" : "on", "aria-selected": String(!isGlobal), onclick: () => pickScope("mine") },
      h("strong", {}, "📁 " + clientName() + " media"), h("span", { class: "small" }, "Only this client · " + nMine)),
    h("button", { type: "button", role: "tab", class: isGlobal ? "on" : "", "aria-selected": String(isGlobal), onclick: () => pickScope("global") },
      h("strong", {}, "🌐 Global media"), h("span", { class: "small" }, "Shared with all clients · " + nGlobal)));
  const scopeNote = isGlobal ? h("p", { class: "small muted scope-note" }, globalAdmin()
      ? "Pictures and videos here are shared with every client: they can use them in designs and playlists, but can't change or delete them. Only your team's admins can upload here."
      : isStaff() ? "Pictures and videos here are shared with every client. Only your team's admins can upload, rename or delete them."
      : "Pictures and videos shared with every account. Use them in your designs and playlists.") : null;
  main.replaceChildren(
    pageHead("Media", clientName(), !isGlobal && tab === "shape" ? h("button", { onclick: shapeDialog }, "+ Add shape") : null, isGlobal ? null : h("button", { onclick: addWeb }, "+ Web page"),
      canUpload ? h("button", { class: "primary", onclick: () => input.click() }, isGlobal ? "Upload to global media" : pictureTab ? "Upload to " + tabLabel : "Upload") : null),
    scopeBar, scopeNote,
    categoryChips(media, tab, k => { state.libTab = k; route(); }, isGlobal ? ["all", "video", "picture", "background", "png", "shape"] : null),
    CAT_HINT[tab] ? h("p", { class: "small muted", style: "margin:-.25rem 0 .75rem" }, CAT_HINT[tab]) : null,
    canUpload ? zone : null,
    shown.length ? h("div", { class: "media-grid" }, shown.map(m => h("div", { class: "media-card" },
      m.kind === "widget" ? h("a", { href: "#", onclick: e => { e.preventDefault(); widgetDialog(m.widget.type, m); } }, thumb(m)) : h("a", { href: m.src, target: "_blank", rel: "noopener" }, thumb(m)),
      h("div", { class: "meta" }, h("div", { class: "name", title: m.name }, m.name),
        h("div", { class: "small muted" }, m.kind === "web" ? new URL(m.src).hostname : m.category === "slide" ? "Design slide (from a template)" : m.kind === "widget" ? "Widget · " + widgetName(m.widget && m.widget.type) : m.kind + " · " + bytes(m.size)),
        m.usedIn.length ? h("div", { class: "small muted" }, "In " + m.usedIn.map(p => p.name).join(", ")) : null,
        // Pictures: move to another category.
        m.kind === "image" && canEdit(m) ? h("label", { class: "cat-move small" }, "Category ", h("select", { "aria-label": "Category", onchange: async e => {
          try { await api("PATCH", "/media/" + m.id, { category: e.target.value }); toast("Moved to " + PICTURE_CATS.find(([k]) => k === e.target.value)[1] + "s."); route(); } catch (er) { fail(er); }
        } }, PICTURE_CATS.map(([k, l]) => h("option", { value: k, selected: m.category === k }, l)))) : null),
      m.kind === "image" || canEdit(m) ? h("div", { class: "acts" },
        m.kind === "image" ? h("button", { class: "small", title: "Change text with AI, remove the background, adjust. Saves a new picture.", onclick: () => pictureEditor(m, { toGlobal: isGlobal && globalAdmin() }) }, "✨ Edit") : null,
        canEdit(m) ? h("button", { class: "small", onclick: async () => {
          const r = await dialog("Rename", field("Name", h("input", { name: "name", value: m.name, required: true, maxlength: 200 })),
            { onSubmit: f => api("PATCH", "/media/" + m.id, { name: f.get("name") }) });
          if (r) route();
        } }, "Rename") : null,
        canEdit(m) ? h("button", { class: "small danger", onclick: async () => {
          const warn = m.global ? " It's global media: it will be removed from every client's playlists and designs that use it."
            : m.usedIn.length ? " It will be removed from: " + m.usedIn.map(p => p.name).join(", ") + "." : "";
          if (!await confirmDlg("Delete “" + m.name + "”?", "This can't be undone." + warn)) return;
          try { await api("DELETE", "/media/" + m.id); toast("Deleted."); route(); } catch (e) { fail(e); }
        } }, "Delete") : null) : null)))
      : isGlobal && !media.length ? h("div", { class: "card empty" }, globalAdmin() ? "No global media yet. Upload pictures and videos here to share them with every client." : "No global media yet.")
      : h("div", { class: "card empty" }, media.length ? "Nothing in " + tabLabel + " yet." + (tab === "shape" ? " Tap “+ Add shape” to make one." : pictureTab ? " Upload pictures here, or move them here from another category." : "")
        : "No media yet. Upload images and videos to use in playlists."));
}

// ---------- inside a client: channels ----------
const layerChips = on => h("div", { class: "chips" }, [["specials", "Specials"], ["text", "Text & pictures"], ["effects", "Effects"]].map(([k, l]) =>
  h("span", { class: "pill" + (on.includes(k) ? " ok" : "") }, (on.includes(k) ? "● " : "○ ") + l)));

/** Design (menu): every screen, channel and design slide of the client, with its layers and a Design button. */
async function renderDesign(main) {
  const [screens, channels, media, walls] = await Promise.all([api("GET", "/screens"), api("GET", "/channels"), api("GET", "/media"), api("GET", "/walls")]);
  const slides = media.filter(m => m.kind === "widget" && m.widget && m.widget.type === "design");
  const row = (title, sub, chips, href, label, primary) => h("tr", { class: "click", onclick: e => { if (!e.target.closest("a")) location.hash = href; } },
    h("td", {}, h("strong", {}, title), sub ? h("div", { class: "small muted" }, sub) : null),
    h("td", {}, chips),
    h("td", { style: "text-align:right" }, h("a", { class: "btn small" + (primary ? " primary" : ""), href }, label)));
  const table = rows => h("div", { class: "table-wrap" }, h("table", { class: "design-list" }, h("tbody", {}, rows)));
  main.replaceChildren(
    pageHead("Design", clientName() + " · what shows on top of the playlists: specials, text, pictures, effects"),
    h("div", { class: "card" }, h("h2", {}, "Screens"),
      screens.length ? table(screens.map(s => s.wallId && !s.wallOwn
        ? row(s.name, "In the video wall “" + s.wallName + "”: it shows its part of the wall's design.", h("span", { class: "muted small" }, "—"), base() + "/walls/" + s.wallId + "/layers", "Design wall")
        : s.channelId
          ? row(s.name, "Uses the channel “" + s.channelName + "” (its design is shared).", layerChips((channels.find(c => c.id === s.channelId) || {}).layersOn || []), base() + "/channels/" + s.channelId + "/layers", "Design channel")
          : row(s.name, [s.location, s.planned ? "No TV yet" : null].filter(Boolean).join(" · "), layerChips(s.layersOn || []), base() + "/screens/" + s.id + "/layers", "Design", true)))
        : h("p", { class: "muted" }, "No screens yet. ", h("a", { href: "#", onclick: e => { e.preventDefault(); pairDialog(); } }, "Add a screen"), " (it can be set up before the TV is connected).")),
    walls.some(w => w.mode !== "own") ? h("div", { class: "card" }, h("h2", {}, "Video walls"),
      table(walls.filter(w => w.mode !== "own").map(w => row(w.name, wallSize(w) + " · " + w.tiles.length + " TV(s) placed", layerChips(w.layersOn || []), base() + "/walls/" + w.id + "/layers", "Design", true)))) : null,
    channels.length ? h("div", { class: "card" }, h("h2", {}, "Channels"),
      table(channels.map(c => row(c.name, c.screens.length + " screen(s)", layerChips(c.layersOn), base() + "/channels/" + c.id + "/layers", "Design", true)))) : null,
    // Slides made for the old playlists: only listed if there are any (screens don't play them any more).
    slides.length ? h("div", { class: "card" }, h("h2", {}, "Old design slides"),
      h("p", { class: "small muted" }, "These were made from templates for playlists, which screens no longer use. You can delete them in Media → Design slides."),
      table(slides.map(m => row(m.name, "Full-screen slide", h("span", { class: "small muted" }, ""), base() + "/slides/" + m.id, "Open", false)))) : null);
  state.slideBack = location.hash;
}

async function renderChannels(main) {
  const channels = await api("GET", "/channels");
  const create = async () => {
    const r = await dialog("New channel", h("div", {},
      h("p", { class: "muted small" }, "A channel is one design you can put on many screens. Change the channel once and every screen on it updates."),
      field("Name", h("input", { name: "name", required: true, maxlength: 100, placeholder: "e.g. Lunch menu boards" })),
      ),
    { submit: "Create channel", onSubmit: f => api("POST", "/channels", Object.fromEntries(f)) });
    if (r) go("/channels/" + r.id);
  };
  main.replaceChildren(
    pageHead("Channels", clientName() + " · one design for many screens", h("button", { class: "primary", onclick: create }, "+ New channel")),
    channels.length ? h("div", { class: "card table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Channel"), h("th", {}, "Design"), h("th", {}, "Screens"))),
      h("tbody", {}, channels.map(c => h("tr", { class: "click", onclick: () => go("/channels/" + c.id) },
        h("td", {}, h("strong", {}, c.name)),
        h("td", {}, layerChips(c.layersOn)),
        h("td", { class: "small" }, c.screens.length ? c.screens.length + " (" + c.screens.filter(s => s.online).length + " online)" : h("span", { class: "muted" }, "—")))))))
      : h("div", { class: "card empty" }, h("p", {}, "No channels yet. Use a channel when several screens should show the same thing, like all the menu boards in one store."),
        h("button", { class: "primary", onclick: create }, "+ New channel")));
}

async function renderChannel(main, id) {
  const [c, screens] = await Promise.all([api("GET", "/channels/" + id), api("GET", "/screens")]);
  const nameIn = h("input", { value: c.name, maxlength: 100 });
  const picked = new Set(c.screens.map(s => s.id));
  const saveBtn = h("button", { class: "primary", onclick: async () => {
    saveBtn.disabled = true;
    try {
      await api("PATCH", "/channels/" + id, { name: nameIn.value });
      await api("PUT", "/channels/" + id + "/screens", { screenIds: [...picked] });
      toast("Channel saved. Its screens update within 30 seconds."); route();
    } catch (e) { fail(e); } finally { saveBtn.disabled = false; }
  } }, "Save");
  main.replaceChildren(
    h("a", { href: base() + "/channels", class: "back" }, "← All channels"),
    pageHead(c.name, "Channel · " + clientName(), h("button", { class: "danger", onclick: async () => {
      if (!await confirmDlg("Delete channel “" + c.name + "”?", "Its screens go back to their own design. Media is kept.")) return;
      try { await api("DELETE", "/channels/" + id); toast("Channel deleted."); go("/channels"); } catch (e) { fail(e); }
    } }, "Delete"), saveBtn),
    h("div", { class: "grid two" },
      h("div", { class: "stack" },
        h("div", { class: "card" }, h("h2", {}, "Channel"), field("Name", nameIn)),
        h("div", { class: "card" }, h("div", { class: "layer-head" }, h("h2", { style: "margin:0" }, "Layers"),
          h("a", { class: "btn primary small", href: base() + "/channels/" + id + "/layers" }, "Design layers")), layerChips(c.layersOn))),
      h("div", { class: "card" }, h("h2", {}, "Screens on this channel"),
        screens.length ? h("div", { class: "check-list" }, screens.map(s => h("label", { class: "check-row" },
          h("input", { type: "checkbox", checked: picked.has(s.id), onchange: e => { e.target.checked ? picked.add(s.id) : picked.delete(s.id); } }),
          h("span", { style: "flex:1" }, h("strong", {}, s.name), h("span", { class: "small muted" }, s.channelId && s.channelId !== c.id ? " · now on “" + s.channelName + "”" : s.location ? " · " + s.location : "")),
          statusPill(s))))
          : h("p", { class: "muted" }, "No screens yet."),
        h("p", { class: "small muted", style: "margin-bottom:0" }, "Ticked screens show this channel's design. Click Save to apply."))));
}

// ---------- inside a client: video walls ----------
const wallSize = w => w.cols + " × " + w.rows;

async function renderWalls(main) {
  const walls = await api("GET", "/walls");
  const create = async () => {
    const r = await dialog("New video wall", h("div", {},
      h("p", { class: "muted small" }, "A video wall shows one big picture across several screens mounted next to each other. Each screen shows its own part, and they play in step."),
      field("Name", h("input", { name: "name", required: true, maxlength: 100, placeholder: "e.g. Front window wall" })),
      field("What the TVs show", h("select", { name: "mode" },
        h("option", { value: "wall" }, "One picture or design across all the TVs"),
        h("option", { value: "own" }, "Each TV keeps its own design, with effects across all of them"))),
      h("div", { class: "row" },
        field("Screens across", h("select", { name: "cols" }, [1, 2, 3, 4, 5, 6].map(n => h("option", { value: n, selected: n === 2 }, n)))),
        field("Screens down", h("select", { name: "rows" }, [1, 2, 3, 4, 5, 6].map(n => h("option", { value: n, selected: n === 1 }, n)))))),
    { submit: "Create wall", onSubmit: f => api("POST", "/walls", Object.fromEntries(f)) });
    if (r) go("/walls/" + r.id);
  };
  main.replaceChildren(
    pageHead("Video walls", clientName() + " · one picture across several screens", h("button", { class: "primary", onclick: create }, "+ New video wall")),
    walls.length ? h("div", { class: "card table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Wall"), h("th", {}, "Size"), h("th", {}, "Content"), h("th", {}, "Screens"))),
      h("tbody", {}, walls.map(w => h("tr", { class: "click", onclick: () => go("/walls/" + w.id) },
        h("td", {}, h("strong", {}, w.name)),
        h("td", { class: "small" }, wallSize(w)),
        h("td", { class: "small" }, w.mode === "own" ? "Each TV's own design + effects" : w.playlistId ? "Pictures & videos" : (w.layersOn || []).length ? "Design" : h("span", { class: "pill warn" }, "None yet")),
        h("td", { class: "small" }, w.tiles.length + " of " + (w.cols * w.rows) + " placed (" + w.tiles.filter(t => t.online).length + " online)"))))))
      : h("div", { class: "card empty" }, h("p", {}, "No video walls yet. Use one when two or more TVs hang side by side and should show one big picture or video."),
        h("button", { class: "primary", onclick: create }, "+ New video wall")));
}

async function renderWall(main, id) {
  const [w, screens, media] = await Promise.all([api("GET", "/walls/" + id), api("GET", "/screens"), api("GET", "/media")]);
  const images = media.filter(m => m.kind === "image");
  const nameIn = h("input", { value: w.name, maxlength: 100 });
  // The wall's pictures and videos, in order (kept as the wall's own list behind the scenes).
  let wallItems = [];
  if (w.playlistId) { try { wallItems = (await api("GET", "/playlists/" + w.playlistId)).items.filter(i => i.kind === "image" || i.kind === "video").map(i => ({ mediaId: i.mediaId, name: i.name, kind: i.kind, src: i.src, duration: i.duration })); } catch (_) {} }
  const wallList = h("div", { class: "wall-items" });
  const addable = media.filter(m => m.kind === "image" || m.kind === "video");
  const addSel = h("select", { "aria-label": "Picture or video to add" }, h("option", { value: "" }, addable.length ? "Add a picture or video…" : "No pictures or videos yet (upload in the Media library)"),
    addable.map(m => h("option", { value: m.id }, (m.kind === "video" ? "🎬 " : "🖼 ") + m.name)));
  addSel.addEventListener("change", () => {
    const m = addable.find(x => x.id === Number(addSel.value)); addSel.value = "";
    if (m) { wallItems.push({ mediaId: m.id, name: m.name, kind: m.kind, src: m.src, duration: 10 }); drawWallItems(); }
  });
  function drawWallItems() {
    wallList.replaceChildren(...wallItems.map((it, k) => h("div", { class: "wall-item" }, thumb(it, "mini"), h("span", { class: "small wall-item-name" }, it.name),
      it.kind === "video" ? h("span", { class: "small muted" }, "plays to the end")
        : h("label", { class: "small" }, h("input", { type: "number", min: 1, max: 3600, value: it.duration, style: "width:64px", "aria-label": "Seconds", oninput: e => { it.duration = Math.max(1, Number(e.target.value) || 10); } }), " s"),
      h("button", { type: "button", class: "icon small", title: "Move up", disabled: k === 0, onclick: () => { [wallItems[k - 1], wallItems[k]] = [wallItems[k], wallItems[k - 1]]; drawWallItems(); } }, "↑"),
      h("button", { type: "button", class: "icon small danger", title: "Remove", onclick: () => { wallItems.splice(k, 1); drawWallItems(); } }, "✕"))));
    if (!wallItems.length) wallList.append(h("p", { class: "small muted" }, "Nothing yet. Add the pictures and videos to show across the wall."));
  }
  drawWallItems();
  const num = (v, max) => h("select", {}, Array.from({ length: max }, (_, i) => i + 1).map(n => h("option", { value: n, selected: n === v }, n)));
  const colsSel = num(w.cols, 6), rowsSel = num(w.rows, 6);
  const bezelIn = h("input", { type: "number", min: 0, max: 10, step: 0.1, value: w.bezel });
  // What the TVs show: one picture across them all, or each its own design with only the effects across the wall.
  let mode = w.mode === "own" ? "own" : "wall";
  const modeBox = h("div", { class: "ed-fx wall-mode", role: "radiogroup", "aria-label": "What the TVs show" });
  const ownLayers = new Map(); // screenId -> its own design (or its channel's), for the preview
  async function loadOwn() {
    const want = [...spots.values()].filter(sid => !ownLayers.has(sid));
    await Promise.all(want.map(async sid => {
      const s = byId.get(sid); ownLayers.set(sid, null);
      try { ownLayers.set(sid, (s && s.channelId ? await api("GET", "/channels/" + s.channelId) : await api("GET", "/screens/" + sid)).layers || null); } catch (_) {}
    }));
    if (want.length) drawPreview();
  }
  function drawMode() {
    const pick = (v, label) => h("button", { type: "button", role: "radio", "aria-checked": String(mode === v), class: mode === v ? "on" : "",
      onclick: () => { mode = v; drawMode(); drawPreview(); if (mode === "own") loadOwn(); } }, label);
    modeBox.replaceChildren(pick("wall", "🖼 One picture across all the TVs"), pick("own", "📺 Each TV keeps its own design + effects across all"));
    const own = mode === "own";
    wallOnly.forEach(x => { x.style.display = own ? "none" : ""; });
    modeNote.textContent = own
      ? "Each TV keeps showing its own design (or its channel's). Only the wall effects below move across all the TVs, e.g. Santa flies from one TV to the next over each TV's own menu."
      : "The wall's pictures, videos and design are shown across all the TVs as one big picture. While in the wall, a screen's own design and channel are not used.";
    fxNote.textContent = own ? "An animation on top of each TV's own design that moves across all the wall's TVs. Preview of the whole wall:"
      : "An animation on top of the wall's pictures and videos that moves across all its screens, like Santa's sleigh flying from one TV to the next. Preview of the whole wall:";
  }
  const modeNote = h("p", { class: "small muted", style: "margin:.5rem 0 0" });
  const fxNote = h("p", { class: "small muted" });
  const wallOnly = [];
  const fitSel = h("select", {}, h("option", { value: "fill", selected: w.fit === "fill" }, "Fill the whole wall (edges may be cut off)"),
    h("option", { value: "fit", selected: w.fit === "fit" }, "Show the whole picture (black bars if the shape differs)"));
  // Which screen is in each spot: key "col:row" -> screenId.
  const spots = new Map(w.tiles.map(t => [t.col + ":" + t.row, t.screenId]));
  const gridBox = h("div", { class: "wall-grid" });
  const byId = new Map(screens.map(s => [s.id, s]));
  function drawGrid() {
    const cols = Number(colsSel.value), rows = Number(rowsSel.value);
    for (const k of [...spots.keys()]) { const [c, r] = k.split(":").map(Number); if (c >= cols || r >= rows) spots.delete(k); }
    gridBox.style.gridTemplateColumns = "repeat(" + cols + ", minmax(0, 1fr))";
    const cells = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const key = c + ":" + r, cur = spots.get(key);
      const sel = h("select", { "aria-label": "Screen in column " + (c + 1) + ", row " + (r + 1), onchange: e => {
        const v = Number(e.target.value) || null;
        // A screen can only be in one spot: take it out of any other.
        for (const [k, sid] of spots) if (sid === v) spots.delete(k);
        if (v) spots.set(key, v); else spots.delete(key);
        drawGrid();
        if (mode === "own") { loadOwn(); drawPreview(); }
      } }, h("option", { value: "" }, "— empty —"),
        screens.map(s => h("option", { value: s.id, selected: s.id === cur },
          s.name + (s.wallId && s.wallId !== w.id ? " (in “" + s.wallName + "”)" : ""))));
      const s = cur && byId.get(cur);
      cells.push(h("div", { class: "wall-cell" + (cur ? " filled" : "") },
        h("div", { class: "small muted" }, "Column " + (c + 1) + ", row " + (r + 1) + (c === 0 && r === 0 ? " · sound" : "")),
        sel, s ? statusPill(s) : null));
    }
    gridBox.replaceChildren(...cells);
  }
  colsSel.addEventListener("change", drawGrid);
  rowsSel.addEventListener("change", drawGrid);
  drawGrid();
  // ---- wall effects: one animation across every screen of the wall ----
  const fx = Object.assign({}, w.effects);
  const fxBox = h("div", {}), preview = h("div", { class: "wall-preview" });
  let renders = [];
  function drawPreview() {
    renders.forEach(r => r.destroy()); renders = [];
    const cols = Number(colsSel.value), rows = Number(rowsSel.value), gap = Math.max(0, Number(bezelIn.value) || 0) / 100;
    preview.style.gridTemplateColumns = "repeat(" + cols + ", minmax(0, 1fr))";
    preview.style.gap = "calc(" + (gap * 100 / cols) + "% + 3px)";
    const tiles = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const ov = h("div", { class: "pv-overlay" });
      tiles.push(h("div", { class: "wall-tile" }, ov));
      const own = mode === "own" && ownLayers.get(spots.get(c + ":" + r));
      if (own) {
        // This TV's own design, with the wall's effects across the wall on top.
        const L = Object.assign({}, own, { video: { enabled: false, region: "full" }, effects: fx.enabled ? fx : { enabled: false } },
          fx.enabled ? { view: { cols, rows, col: c, row: r, gap, design: false } } : {});
        requestAnimationFrame(() => { if (ov.isConnected) renders.push(SignageOverlay.render(ov, L)); });
      } else if (fx.enabled) requestAnimationFrame(() => { if (ov.isConnected) renders.push(SignageOverlay.render(ov, { video: { enabled: true, region: "full" }, specials: { enabled: false }, text: { enabled: false }, effects: fx, view: { cols, rows, col: c, row: r, gap } })); });
    }
    preview.replaceChildren(...tiles);
  }
  function drawFx() {
    const all = EFFECT_LABELS.concat(SCENE_LABELS);
    fxBox.replaceChildren(
      h("div", { class: "small muted ed-cat" }, "Templates"),
      h("div", { class: "ed-fx" }, WALL_FX_TEMPLATES.map(tp => h("button", { type: "button", title: tp.desc,
        class: fx.enabled && fx.type === tp.fx.type && fx.intensity === tp.fx.intensity ? "on" : "",
        onclick: () => { Object.assign(fx, tp.fx, { enabled: true }, tp.fx.type === "plane" && fx.banner ? { banner: fx.banner } : {}); drawFx(); drawPreview(); } }, tp.name))),
      h("div", { class: "small muted ed-cat" }, "Or pick an effect"),
      h("div", { class: "ed-fx" },
        h("button", { type: "button", class: fx.enabled ? "" : "on", onclick: () => { fx.enabled = false; drawFx(); drawPreview(); } }, "None"),
        all.map(([v, l]) => h("button", { type: "button", class: fx.enabled && fx.type === v ? "on" : "", onclick: () => { fx.enabled = true; fx.type = v; drawFx(); drawPreview(); } }, l))),
      fx.enabled && fx.type === "plane" ? planeFields(fx, images, drawPreview) : null,
      fx.enabled && fx.type !== "plane" ? h("div", { class: "row" },
        fx.type === "wiper" ? field("The wiper cleans the screen", h("select", { onchange: e => { fx.wipe = Number(e.target.value); drawPreview(); } }, opts(WIPE_OPTIONS, fx.wipe || 10))) : null,
        fx.type === "rain" || fx.type === "wiper" ? field("How much rain", h("select", { onchange: e => { fx.rain = Number(e.target.value); drawPreview(); } }, opts(RAIN_LEVELS, fx.rain || 3)))
          : field("Amount", h("select", { onchange: e => { fx.intensity = e.target.value; drawPreview(); } }, opts([["light", "Light"], ["medium", "Medium"], ["heavy", "Heavy"]], fx.intensity))),
        fx.type === "santa" ? field("Santa flies by", h("select", { onchange: e => { fx.every = Number(e.target.value); drawPreview(); } }, opts(EVERY_OPTIONS, fx.every))) : null,
        fx.type === "lights" ? field("How the lights blink", h("select", { onchange: e => { fx.pattern = e.target.value; drawPreview(); } }, opts(LIGHT_PATTERNS, fx.pattern || "twinkle"))) : null,
        fx.type === "fireworks" ? field("Firework shape", h("select", { onchange: e => { fx.shape = e.target.value; drawPreview(); } }, opts(FIREWORK_SHAPES, fx.shape || "mixed"))) : null) : null,
      fx.enabled && fx.type === "santa" ? h("label", { class: "check-row" }, h("input", { type: "checkbox", checked: fx.snow, onchange: e => { fx.snow = e.target.checked; drawPreview(); } }), "Falling snow too") : null,
      fx.enabled && ["snow", "sparkles", "bubbles", "hearts", "stars", "shooting", "balloons"].includes(fx.type) ? h("div", { class: "colors" }, colorIn(fx.color, v => { fx.color = v; drawPreview(); }, "Color")) : null);
  }
  [colsSel, rowsSel].forEach(x => x.addEventListener("change", drawPreview));
  bezelIn.addEventListener("input", drawPreview);
  const saveBtn = h("button", { class: "primary", onclick: async () => {
    saveBtn.disabled = true;
    try {
      let plId = w.playlistId;
      if (!plId && wallItems.length) plId = (await api("POST", "/playlists", { name: "Video wall: " + nameIn.value })).id;
      if (plId) await api("PUT", "/playlists/" + plId, { name: "Video wall: " + nameIn.value, items: wallItems.map(i => ({ mediaId: i.mediaId, duration: i.duration })) });
      w.playlistId = plId;
      await api("PATCH", "/walls/" + id, { name: nameIn.value, playlistId: plId || null, cols: colsSel.value, rows: rowsSel.value, bezel: bezelIn.value || 0, fit: fitSel.value, mode, effects: fx });
      await api("PUT", "/walls/" + id + "/screens", { tiles: [...spots].map(([k, screenId]) => { const [col, row] = k.split(":").map(Number); return { screenId, col, row }; }) });
      toast("Video wall saved. Its screens update within 30 seconds."); route();
    } catch (e) { fail(e); } finally { saveBtn.disabled = false; }
  } }, "Save");
  main.replaceChildren(
    h("a", { href: base() + "/walls", class: "back" }, "← All video walls"),
    pageHead(w.name, "Video wall · " + clientName(), h("button", { class: "danger", onclick: async () => {
      if (!await confirmDlg("Delete video wall “" + w.name + "”?", "Its screens go back to their own design. Media is kept.")) return;
      try { await api("DELETE", "/walls/" + id); toast("Video wall deleted."); go("/walls"); } catch (e) { fail(e); }
    } }, "Delete"), saveBtn),
    h("div", { class: "card" }, h("h2", {}, "What the TVs show"), modeBox, modeNote),
    h("div", { class: "grid two" },
      wallOnly[wallOnly.push(h("div", { class: "card" }, h("div", { class: "layer-head" }, h("h2", { style: "margin:0" }, "Design across the wall"),
          h("a", { class: "btn primary", href: base() + "/walls/" + id + "/layers" }, "🎨 Design the wall")),
        h("p", { class: "small muted" }, "One design (text, pictures, shapes, widgets, specials) stretched across all the wall's TVs: each TV shows its part, lined up across the frames."),
        layerChips(w.layersOn || []))) - 1],
      h("div", { class: "card" }, h("h2", {}, "Content"), field("Name", nameIn),
        wallOnly[wallOnly.push(h("div", { class: "field" }, h("label", {}, "Pictures and videos under the design (optional; in order, then it repeats)"), wallList, addSel)) - 1],
        h("div", { class: "row" }, field("Screens across", colsSel), field("Screens down", rowsSel)),
        wallOnly[wallOnly.push(field("Picture", fitSel)) - 1],
        field("Gap between screens (% of a screen's width)", bezelIn),
        wallOnly[wallOnly.push(h("p", { class: "small muted", style: "margin-bottom:0" }, "Pictures and videos are shown across the wall. Only the top-left screen plays sound. Make videos and pictures in the wall's shape for the best result, e.g. 3840 × 1080 for two screens side by side. Gap: measure the frame between two screens' pictures and divide by one screen's picture width (e.g. 1 cm ÷ 120 cm ≈ 0.8). 0 if the frames don't matter.")) - 1]),
      h("div", { class: "card" }, h("h2", {}, "Where each screen hangs"),
        h("p", { class: "small muted" }, "As seen from the front. Pick the screen in each spot."),
        screens.length ? gridBox : h("p", { class: "muted" }, "No screens yet."),
        h("p", { class: "small muted", style: "margin-bottom:0" }, "Screens play in step using the portal's clock. Click Save to apply."))),
    h("div", { class: "card" }, h("h2", {}, "Wall effects"), fxNote,
      preview, fxBox,
      h("p", { class: "small muted", style: "margin-bottom:0" }, "Click Save to send it to the screens.")));
  drawMode(); drawFx(); drawPreview(); if (mode === "own") loadOwn();
}
const WALL_FX_TEMPLATES = [
  { name: "🎅 Santa & reindeer", desc: "Santa's sleigh and reindeer fly across every screen, with falling snow.", fx: { type: "santa", intensity: "medium", every: 20, snow: true, color: "#ffffff" } },
  { name: "✈ Plane with banner", desc: "A small plane pulls your message or logo across every screen.", fx: { type: "plane", intensity: "medium", every: 30, banner: "Grand opening this Saturday!", bannerBg: "#ffffff", bannerColor: "#b91c1c", color: "#ffffff" } },
  { name: "🎄 Christmas lights", desc: "Coloured Christmas lights strung around the edge of the whole wall.", fx: { type: "lights", intensity: "medium", pattern: "twinkle", color: "#ffffff" } },
  { name: "💧 Rainy window", desc: "Raindrops on the glass running down across the whole wall.", fx: { type: "rain", intensity: "medium", rain: 3, color: "#ffffff" } },
  { name: "🚗 Rainy windshield", desc: "Rain builds up on the glass, then a big car wiper sweeps it clean across the whole wall.", fx: { type: "wiper", intensity: "medium", rain: 3, wipe: 10, color: "#ffffff" } },
  { name: "🎆 New Year fireworks", desc: "Fireworks bursting all over the wall.", fx: { type: "fireworks", intensity: "medium", color: "#ffffff" } },
  { name: "🌠 Starry night", desc: "Shooting stars streak from screen to screen over twinkling stars.", fx: { type: "shooting", intensity: "medium", color: "#ffffff" } },
  { name: "🎈 Party balloons", desc: "Colorful balloons float up across the wall.", fx: { type: "balloons", intensity: "medium", color: "#ffffff" } },
  { name: "❄ Snow storm", desc: "Heavy snow falling across every screen.", fx: { type: "snow", intensity: "heavy", color: "#ffffff" } },
  { name: "🎉 Confetti party", desc: "Confetti raining down across the wall.", fx: { type: "confetti", intensity: "medium", color: "#ffffff" } },
  { name: "💕 Valentine hearts", desc: "Pink hearts floating up.", fx: { type: "hearts", intensity: "medium", color: "#fb7185" } },
  { name: "🍂 Autumn leaves", desc: "Falling autumn leaves.", fx: { type: "leaves", intensity: "medium", color: "#ffffff" } }
];

// ---------- inside a client: widgets ----------
const WIDGET_TYPES = {
  clock: { name: "Clock", icon: "🕒", desc: "Digital or analog clock with the date.", config: { style: "digital", hours: "12", showDate: true, showSeconds: false, label: "", bg: "#0f172a", fg: "#ffffff", accent: "#f59e0b" } },
  weather: { name: "Weather", icon: "⛅", desc: "Current weather and a 3-day forecast for any place.", config: { place: "", lat: "", lng: "", units: "f", forecast: true, bg: "#0b3b66", fg: "#ffffff", accent: "#fbbf24" } },
  rss: { name: "News feed", icon: "📰", desc: "Rotating headlines from an RSS or Atom feed.", config: { url: "", title: "News", seconds: 8, bg: "#111827", fg: "#ffffff", accent: "#60a5fa" } },
  qr: { name: "QR code", icon: "🔳", desc: "A scannable code for your website, menu, Wi-Fi or reviews.", config: { text: "", title: "Scan me", caption: "", bg: "#ffffff", fg: "#111827", accent: "#2563eb" } },
  countdown: { name: "Countdown", icon: "⏳", desc: "Days, hours, minutes and seconds to an opening, sale or event.", config: { title: "Grand opening", target: "", done: "We're open!", bg: "#7c2d12", fg: "#ffffff", accent: "#fde68a" } },
  message: { name: "Message", icon: "💬", desc: "A full-screen announcement with a title and text.", config: { title: "", body: "", align: "center", bg: "#1e3a8a", fg: "#ffffff", accent: "#fbbf24" } }
};

async function widgetDialog(type, existing, dlg = {}) {
  if (type === "design" && existing) { state.slideBack = location.hash; go("/slides/" + existing.id); return null; }
  const T = WIDGET_TYPES[type];
  const c = Object.assign({}, T.config, existing ? existing.widget.config : {});
  let data = null, live = null, loadT = 0;
  const pv = h("div", {});
  const pvBox = h("div", { class: "widget-preview" }, pv);
  const status = h("div", { class: "small muted", style: "min-height:1.2em" });
  const draw = () => { if (live) live.destroy(); live = SignageWidgets.render(pv, { type, config: c }, data); };
  const needsData = type === "weather" || type === "rss";
  // QR codes are drawn by the server; weather/news are fetched by it.
  const refreshFromServer = () => {
    clearTimeout(loadT);
    loadT = setTimeout(async () => {
      if (type === "weather" && c.lat === "") { status.textContent = "Pick a place to see the weather."; return; }
      if (type === "rss" && !c.url) { status.textContent = "Enter a feed address to see headlines."; return; }
      if (type === "qr" && !c.text) { c.svg = ""; draw(); return; }
      if (type === "countdown" || type === "clock" || type === "message") return;
      status.textContent = "Loading preview…";
      try { const r = await api("POST", "/widget-preview", { type, config: c }); if (r.config.svg) c.svg = r.config.svg; data = r.data; status.textContent = ""; draw(); }
      catch (e) { status.textContent = e.message; }
    }, 500);
  };
  const set = (k, v, server) => { c[k] = v; draw(); if (server) refreshFromServer(); };
  const inp = (k, label, attrs, server) => field(label, h("input", Object.assign({ value: c[k] == null ? "" : c[k], oninput: e => set(k, e.target.value, server) }, attrs || {})));
  const sel = (k, label, list) => field(label, h("select", { onchange: e => set(k, e.target.value) }, opts(list, c[k])));
  const chk = (k, label) => h("label", { class: "color-in" }, h("input", { type: "checkbox", checked: !!c[k], onchange: e => set(k, e.target.checked) }), label);
  if (c.bgOpacity === undefined) c.bgOpacity = 100;
  const opVal = h("span", { class: "small muted", style: "min-width:3rem;text-align:right" }, (100 - c.bgOpacity) + "%");
  const colors = h("div", {}, h("div", { class: "colors" }, colorIn(c.bg, v => set("bg", v), "Background"), colorIn(c.fg, v => set("fg", v), "Text"), colorIn(c.accent, v => set("accent", v), "Accent")),
    h("label", { class: "row wd-opacity", title: "0% = solid background, 100% = no background (only the clock / text shows)" }, h("span", { class: "small" }, "Background see-through"),
      h("input", { type: "range", min: 0, max: 100, step: 1, value: 100 - c.bgOpacity, oninput: e => { opVal.textContent = e.target.value + "%"; set("bgOpacity", 100 - Number(e.target.value)); } }), opVal));

  let fields;
  if (type === "clock") fields = [h("div", { class: "row" }, sel("style", "Style", [["digital", "Digital"], ["analog", "Analog"]]), sel("hours", "Hours", [["12", "12-hour"], ["24", "24-hour"]])),
    inp("label", "Label (optional)", { maxlength: 60, placeholder: "e.g. Boston" }), h("div", { class: "colors" }, chk("showDate", "Show date"), chk("showSeconds", "Show seconds"))];
  else if (type === "weather") {
    const q = h("input", { type: "search", placeholder: "City or address…", value: c.place });
    const hits = h("div", { class: "geo-results" });
    const find = async () => {
      hits.replaceChildren(h("div", { class: "small muted" }, "Searching…"));
      try {
        const list = await api("GET", "/geocode?q=" + encodeURIComponent(q.value));
        hits.replaceChildren(...(list.length ? list.map(r => h("button", { type: "button", class: "geo-hit", onclick: () => {
          c.lat = r.lat; c.lng = r.lng; c.place = r.label.split(",")[0]; placeIn.value = c.place; hits.replaceChildren(); draw(); refreshFromServer();
        } }, r.label)) : [h("div", { class: "small muted" }, "No match.")]));
      } catch (e) { hits.replaceChildren(h("div", { class: "small form-error" }, e.message)); }
    };
    q.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); find(); } });
    const placeIn = h("input", { value: c.place, maxlength: 80, oninput: e => set("place", e.target.value) });
    fields = [field("Location", h("div", { class: "row", style: "align-items:center" }, h("div", { style: "flex:1" }, q), h("button", { type: "button", onclick: find }, "Find"))), hits,
      h("div", { class: "row" }, field("Name shown", placeIn), sel("units", "Units", [["f", "°F, mph"], ["c", "°C, km/h"]])), h("div", { class: "colors" }, chk("forecast", "Show 3-day forecast"))];
    // units change needs new data
    fields[2].querySelector("select").addEventListener("change", refreshFromServer);
  }
  else if (type === "rss") fields = [inp("url", "Feed address (RSS or Atom)", { type: "url", placeholder: "https://…/rss", required: true }, true),
    h("div", { class: "row" }, inp("title", "Heading", { maxlength: 60 }), inp("seconds", "Seconds per headline", { type: "number", min: 4, max: 60 }))];
  else if (type === "qr") fields = [inp("text", "Web address or text", { maxlength: 600, placeholder: "https://example.com/menu", required: true }, true),
    inp("title", "Title", { maxlength: 80 }), inp("caption", "Caption under the code", { maxlength: 160, placeholder: "e.g. See our full menu" })];
  else if (type === "countdown") fields = [inp("title", "Title", { maxlength: 80 }), inp("target", "Count down to", { type: "datetime-local", required: true }), inp("done", "Text when it's done", { maxlength: 80 })];
  else fields = [inp("title", "Title", { maxlength: 120, placeholder: "e.g. Now hiring!" }),
    field("Text", h("textarea", { rows: 3, maxlength: 600, oninput: e => set("body", e.target.value) }, c.body)), sel("align", "Alignment", [["center", "Centered"], ["left", "Left"]])];

  if (existing && needsData) { try { data = (await api("GET", "/media/" + existing.id + "/widget-data")).data; } catch (e) { status.textContent = e.message; } }
  const pending = dialog((existing ? "Edit " : "New ") + T.name.toLowerCase() + " widget", h("div", { class: "widget-dialog" },
    h("div", {}, pvBox, status),
    h("div", {}, field("Name", h("input", { name: "name", value: existing ? existing.name : T.name, maxlength: 200, required: true })), fields, colors)),
  { submit: existing ? "Save" : "Add widget", onSubmit: f => existing
      ? api("PATCH", "/media/" + existing.id, { name: f.get("name"), config: c })
      : api("POST", "/media/widget", { type, name: f.get("name"), config: c }) });
  // The dialog is on the page now: draw the first preview (QR codes need the server).
  requestAnimationFrame(() => { draw(); if (type === "qr" && c.text && !c.svg) refreshFromServer(); else if (needsData && !data) refreshFromServer(); });
  const r = await pending;
  if (live) live.destroy();
  if (r && !dlg.stay) { toast(existing ? "Widget saved." : "Widget added. Add it to a playlist to show it on screens."); route(); }
  return r;
}

const widgetName = type => type === "design" ? "Design slide" : (WIDGET_TYPES[type] || {}).name;
// ---------- prices: a price list designs show with tags like {price:ribeye} ----------
// The tags are filled in on the server for the TVs; here the designer preview fills them in from this list.
const PRICE_TAG = /\{price:([A-Za-z0-9][A-Za-z0-9-]{0,29})\}/g;
const priceState = { cid: null, list: [], keys: null, at: 0 };
async function loadPriceList(force) {
  if (!force && priceState.cid === state.cid && Date.now() - priceState.at < 30e3) return priceState.list;
  try {
    const r = await api("GET", "/prices");
    Object.assign(priceState, { cid: state.cid, list: r.prices, keys: r.keys, at: Date.now() });
  } catch (_) { if (priceState.cid !== state.cid) Object.assign(priceState, { cid: state.cid, list: [], keys: null, at: 0 }); }
  return priceState.list;
}
/** A copy of a design with the price tags filled in (the design itself when it has none). */
function withPrices(L) {
  const json = JSON.stringify(L);
  if (json.indexOf("{price:") < 0) return L;
  const map = new Map(priceState.list.map(p => [p.key, p.shows]));
  const fill = v => typeof v === "string" ? v.replace(PRICE_TAG, (_, k) => map.has(k.toLowerCase()) ? map.get(k.toLowerCase()) : "")
    : Array.isArray(v) ? v.map(fill) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
  return fill(JSON.parse(json));
}
const PRICE_SUFFIXES = [["", "Nothing after"], ["/lb", "/lb"], [" lb", " lb"], ["/kg", "/kg"], [" ea", " ea"], ["/ea", "/ea"], [" each", " each"], ["/dz", "/dz"]];
function priceDialog(p) {
  const custom = p && !PRICE_SUFFIXES.some(([v]) => v === p.suffix);
  const sfx = h("select", { name: "suffix" }, PRICE_SUFFIXES.map(([v, l]) => h("option", { value: v, selected: p ? p.suffix === v : v === "" }, l)),
    custom ? h("option", { value: p.suffix, selected: true }, p.suffix) : null);
  const priceIn = h("input", { name: "price", inputmode: "decimal", value: p && p.price !== null ? p.price.toFixed(2) : "", placeholder: "6.99", maxlength: 10 });
  const dollar = h("input", { type: "checkbox", name: "dollar", checked: !p || p.dollar });
  const tagIn = h("input", { name: "key", value: p ? p.key : "", maxlength: 30, placeholder: "made from the name", pattern: "[A-Za-z0-9][A-Za-z0-9-]*" });
  const sample = h("strong", {});
  const show = () => { const n = Number(String(priceIn.value).replace(/[$,\s]/g, "")); sample.textContent = priceIn.value.trim() && Number.isFinite(n) ? (dollar.checked ? "$" : "") + n.toFixed(2) + sfx.value : "(nothing until it has a price)"; };
  [priceIn, dollar, sfx].forEach(x => x.addEventListener(x.tagName === "SELECT" || x.type === "checkbox" ? "change" : "input", show));
  show();
  return dialog(p ? "Edit price" : "New price", h("div", {},
    field("Name", h("input", { name: "name", required: true, maxlength: 80, value: p ? p.name : "", placeholder: "e.g. Ribeye" })),
    h("div", { class: "row-inline", style: "gap:.75rem;align-items:flex-end;flex-wrap:wrap" },
      field("Price", priceIn), field("After the price", sfx),
      h("label", { class: "check-row", style: "margin-bottom:.6rem" }, dollar, "$ sign")),
    h("p", { class: "small muted" }, "The TV shows: ", sample),
    p && p.linked ? h("p", { class: "small" }, "🔗 Kept up to date from the register item ", h("strong", {}, p.linked.name || p.linked.code),
      " (" + p.linked.code + "). A price typed here is replaced the next time that item's price changes in the register.") : null,
    field("Tag", tagIn),
    h("p", { class: "small muted" }, p ? "Changing the tag breaks designs that use the old one: change them too." : "Designs show this price with its tag, like {price:ribeye}. Leave it empty to make one from the name.")),
  { onSubmit: fd => {
    const b = { name: fd.get("name"), price: fd.get("price"), suffix: fd.get("suffix"), dollar: fd.get("dollar") === "on" };
    if (fd.get("key")) b.key = fd.get("key");
    return p ? api("PATCH", "/prices/" + p.id, b) : api("POST", "/prices", b);
  } });
}
function copyTag(tag) {
  const done = () => toast("Copied " + tag + ". Paste it into words on a design.");
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(tag).then(done, () => toast(tag));
  else toast(tag);
}
async function renderPrices(main) {
  await loadPriceList(true);
  const posInfo = priceState.keys ? await api("GET", "/pos-links").catch(() => null) : null;
  let q = "";
  const body = h("tbody", {});
  const drawRows = () => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = priceState.list.filter(p => words.every(w => (p.name + " " + p.key + " " + (p.linked ? p.linked.name + " " + p.linked.code : "")).toLowerCase().includes(w)));
    body.replaceChildren(...rows.map(p => h("tr", {},
      h("td", {}, h("strong", {}, p.name)),
      h("td", {}, h("button", { type: "button", class: "small tag-chip", title: "Copy the tag", onclick: () => copyTag(p.tag) }, p.tag)),
      h("td", { class: "price-shows" }, p.shows || h("span", { class: "muted" }, "no price")),
      h("td", { class: "small" }, p.source ? h("span", { title: "Imported from a file" }, "📄 " + p.source, p.linked ? h("div", { class: "muted" }, "Item " + p.linked.code) : null)
        : p.linked ? h("span", { title: "Updated by the register" }, "🔗 " + (p.linked.name || p.linked.code), h("div", { class: "muted" }, "Item " + p.linked.code)) : h("span", { class: "muted" }, "Typed here")),
      h("td", { class: "small" }, p.usedIn ? p.usedIn + (p.usedIn === 1 ? " design" : " designs") : h("span", { class: "muted" }, "Not used")),
      h("td", { class: "small muted", title: p.changedBy ? "By " + p.changedBy : "" }, ago(p.updatedAt), p.changedBy ? h("div", {}, p.changedBy) : null),
      h("td", { style: "text-align:right;white-space:nowrap" },
        h("button", { class: "small", onclick: async () => { if (await priceDialog(p)) { toast("Saved. TVs showing it change within 30 seconds."); route(); } } }, "Edit"), " ",
        h("button", { class: "small danger", onclick: async () => {
          if (!await confirmDlg("Delete “" + p.name + "”?", p.usedIn ? "It's on " + p.usedIn + (p.usedIn === 1 ? " design" : " designs") + ": the price disappears from those screens." : "It isn't on any design.")) return;
          try { await api("DELETE", "/prices/" + p.id); toast("Deleted."); route(); } catch (e) { fail(e); }
        } }, "Delete")))));
    if (!rows.length) body.append(h("tr", {}, h("td", { colspan: 7, class: "muted" }, "No price matches “" + q + "”.")));
  };
  const add = async () => { if (await priceDialog()) { toast("Price added. Put it on a design with 💲 Insert prices PCA."); route(); } };
  const list = priceState.list;
  const imp = () => importPricesDialog();
  main.replaceChildren(
    pageHead("Prices", clientName() + " · prices your designs show", h("button", { onclick: imp }, "📄 Import prices from a file"), h("button", { class: "primary", onclick: add }, "+ New price")),
    h("div", { class: "card" },
      h("p", { style: "margin-top:0" }, "Put a price on a design with its tag, like ", h("code", {}, "{price:ribeye}"),
        ". In the designer, click the words and press ", h("strong", {}, "💲 Insert prices PCA"), "."),
      h("p", { class: "small muted", style: "margin-bottom:0" }, "Change a price here, or let your store's register keep it up to date (see Store connection below): every TV showing it changes within 30 seconds.")),
    list.length ? h("div", { class: "card table-wrap" },
      list.length > 8 ? h("input", { type: "search", placeholder: "Search prices…", style: "max-width:320px;margin-bottom:.75rem", oninput: e => { q = e.target.value; drawRows(); } }) : null,
      h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Tag"), h("th", {}, "Shows"), h("th", {}, "Comes from"), h("th", {}, "Used on"), h("th", {}, "Changed"), h("th", {}))), body))
      : h("div", { class: "card empty" }, h("p", {}, "No prices yet. Add one for each item your screens show, like Ribeye or Chicken thighs, or import your menu from a file (for example from Shift4 Dine)."),
        h("div", { class: "row-inline", style: "justify-content:center" }, h("button", { class: "primary", onclick: add }, "+ New price"), h("button", { onclick: imp }, "📄 Import prices from a file"))),
    posInfo ? posLinkCard(posInfo) : null,
    priceState.keys ? storeCard(priceState.keys) : null);
  drawRows();
  // Prices sent by the register show up here without reloading.
  state.timer = setInterval(async () => {
    if (document.querySelector("dialog[open]")) return;
    const before = JSON.stringify(priceState.list);
    await loadPriceList(true);
    if (JSON.stringify(priceState.list) !== before && location.hash.endsWith("/prices")) drawRows();
  }, 30e3);
}
/** Store connection: keys for the inventory app on the store's PC (admins only). */
function storeCard(keys) {
  const make = async () => {
    const r = await dialog("Make a store key", h("div", {},
      h("p", { class: "small muted" }, "The inventory app on the store's PC uses this key to keep these prices in step with the register. It can only read and change this price list, nothing else."),
      field("Name", h("input", { name: "name", maxlength: 60, value: "Store PC", required: true }))),
    { submit: "Make key", onSubmit: fd => api("POST", "/price-keys", { name: fd.get("name") }) });
    if (!r) return;
    const keyBox = h("input", { readonly: true, value: r.key, style: "width:100%;font-family:monospace", onfocus: e => e.target.select() });
    const urlBox = h("input", { readonly: true, value: location.origin, style: "width:100%;font-family:monospace", onfocus: e => e.target.select() });
    const copy = v => navigator.clipboard && navigator.clipboard.writeText(v).then(() => toast("Copied."), () => {});
    await dialog("Your store key", h("div", {},
      h("p", {}, "In the inventory app on the store's PC, open ", h("strong", {}, "Tools → Signage prices"), " and paste these two:"),
      field("Signage address", h("div", { class: "row-inline" }, urlBox, h("button", { type: "button", class: "small", onclick: () => copy(location.origin) }, "Copy"))),
      field("Store key", h("div", { class: "row-inline" }, keyBox, h("button", { type: "button", class: "small", onclick: () => copy(r.key) }, "Copy"))),
      h("p", { class: "small", style: "color:var(--danger,#b91c1c)" }, "Copy the key now: it's only shown this once. If it's lost, delete it and make a new one.")),
    { submit: "Done" });
    route();
  };
  return h("div", { class: "card" },
    h("div", { class: "page-head", style: "margin-bottom:.5rem" },
      h("div", {}, h("h2", { style: "margin:0" }, "Store connection"), h("div", { class: "small muted" }, "Let the inventory app on the store's PC send register prices here")),
      h("button", { class: "small primary", onclick: make }, "+ Make a store key")),
    keys.length ? h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, keys.map(k => h("tr", {},
      h("td", {}, h("strong", {}, k.name), h("div", { class: "small muted" }, "Key ending …" + k.hint)),
      h("td", { class: "small" }, k.lastUsedAt ? "Last used " + ago(k.lastUsedAt) : h("span", { class: "muted" }, "Not used yet")),
      h("td", { style: "text-align:right" }, h("button", { class: "small danger", onclick: async () => {
        if (!await confirmDlg("Delete the key “" + k.name + "”?", "The store PC using it stops updating prices until it gets a new key.")) return;
        try { await api("DELETE", "/price-keys/" + k.id); toast("Deleted."); route(); } catch (e) { fail(e); }
      } }, "Delete")))))))
      : h("p", { class: "muted small" }, "No store keys yet. Make one, then paste it in the inventory app on the store's PC (Tools → Signage prices)."));
}
// ---------- import prices from a file (a menu exported from Shift4 Dine or another program) ----------
/** Rows of a spreadsheet file: CSV / TSV / TXT, or Excel .xlsx (its first sheet). Every cell as text. */
async function readSheetFile(file) {
  const name = file.name.toLowerCase();
  if (/\.xls$/.test(name)) throw new Error("That's an old Excel file (.xls). Open it in Excel and save it as .xlsx or CSV, then try again.");
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));
  if (head[0] === 0x50 && head[1] === 0x4b) return readXlsx(buf);
  if (head[0] === 0xd0 && head[1] === 0xcf) throw new Error("That's an old Excel file (.xls). Open it in Excel and save it as .xlsx or CSV, then try again.");
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.indexOf("\ufffd") >= 0) text = new TextDecoder("windows-1252").decode(buf);
  return parseCsv(text);
}
function parseCsv(text) {
  text = text.replace(/^\ufeff/, "");
  const first = text.split(/\r?\n/).find(l => l.trim()) || "";
  const delim = ["\t", ";", ","].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"' && cell === "") q = true;
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(c => c.trim())).filter(r => r.some(c => c));
}
async function readXlsx(buf) {
  const dv = new DataView(buf), td = new TextDecoder();
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This file couldn't be read. Save it as CSV or .xlsx and try again.");
  const files = new Map();
  for (let k = 0, n = dv.getUint16(eocd + 10, true), off = dv.getUint32(eocd + 16, true); k < n && dv.getUint32(off, true) === 0x02014b50; k++) {
    const nlen = dv.getUint16(off + 28, true);
    files.set(td.decode(new Uint8Array(buf, off + 46, nlen)), { method: dv.getUint16(off + 10, true), size: dv.getUint32(off + 20, true), at: dv.getUint32(off + 42, true) });
    off += 46 + nlen + dv.getUint16(off + 30, true) + dv.getUint16(off + 32, true);
  }
  const read = async nm => {
    const f = files.get(nm); if (!f) return null;
    const data = new Uint8Array(buf, f.at + 30 + dv.getUint16(f.at + 26, true) + dv.getUint16(f.at + 28, true), f.size);
    if (f.method === 0) return td.decode(data);
    return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
  };
  const xml = s => new DOMParser().parseFromString(s, "application/xml");
  const shared = [];
  const ss = await read("xl/sharedStrings.xml");
  if (ss) for (const si of xml(ss).getElementsByTagName("si")) shared.push([...si.getElementsByTagName("t")].map(t => t.textContent).join(""));
  const sheet = files.has("xl/worksheets/sheet1.xml") ? "xl/worksheets/sheet1.xml" : [...files.keys()].filter(k => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort()[0];
  if (!sheet) throw new Error("No sheet found in this Excel file.");
  const colOf = ref => { let n = 0; for (const ch of String(ref).replace(/\d+/g, "")) n = n * 26 + ch.toUpperCase().charCodeAt(0) - 64; return n - 1; };
  const rows = [];
  for (const r of xml(await read(sheet)).getElementsByTagName("row")) {
    const row = [];
    [...r.getElementsByTagName("c")].forEach((c, i) => {
      const t = c.getAttribute("t"), v = c.getElementsByTagName("v")[0], ref = c.getAttribute("r");
      let val = t === "inlineStr" ? [...c.getElementsByTagName("t")].map(x => x.textContent).join("") : v ? v.textContent : "";
      if (t === "s") val = shared[Number(val)] || "";
      row[ref ? colOf(ref) : i] = String(val).trim();
    });
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = "";
    if (row.some(x => x)) rows.push(row);
  }
  return rows;
}
/** Which column holds the names, prices and item numbers (from the header words). -1 = none. */
function guessPriceColumns(header) {
  const hs = header.map(x => String(x || "").toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim());
  const find = (...res) => { for (const re of res) { const i = hs.findIndex(x => re.test(x)); if (i >= 0) return i; } return -1; };
  const price = find(/^(price|base price|item price|default price|menu price|unit price|regular price|sell price|selling price|retail|retail price)$/, /price/, /^amount$/);
  const name = find(/^(name|item name|menu item|menu item name|product name|display name|button name)$/, /^(item|product|description|item description)$/, /name/);
  const code = find(/^(id|item id|item #|item no|item number|plu|plu #|sku|code|item code|product id|barcode|upc)$/, /(^| )(plu|sku|upc)( |$)/);
  return { name, price: price === name ? -1 : price, code: code === name || code === price ? -1 : code };
}
async function importPricesDialog(preset, onDone) {
  let rows = null, cols = null, source = preset || "Shift4 Dine", addNew = true, result = null, busy = false, timer = 0;
  const status = h("div", { class: "imp-status" }), mapBox = h("div", {}), resBox = h("div", { class: "imp-result" });
  const fileIn = h("input", { type: "file", accept: ".csv,.txt,.tsv,.xlsx,text/csv", "aria-label": "Price file" });
  const goBtn = h("button", { type: "button", class: "primary", disabled: true }, "Import");
  const srcSel = h("select", { "aria-label": "Where the prices come from", onchange: e => { source = e.target.value; check(); } },
    [["Shift4 Dine", "Shift4 Dine"], ["Acadia POS", "Acadia POS"], ["Other file", "Another program"]].map(([v, l]) => h("option", { value: v, selected: v === source }, l)));
  const send = preview => api("POST", "/prices/import", { source, addNew, preview,
    rows: rows.slice(1).map(r => ({ name: r[cols.name] || "", price: r[cols.price] || "", code: cols.code >= 0 ? r[cols.code] || "" : "" })) });
  const check = () => { clearTimeout(timer); if (rows && cols && cols.name >= 0 && cols.price >= 0) timer = setTimeout(doCheck, 150); else { result = null; drawRes(); } };
  async function doCheck() {
    try { result = await send(true); } catch (e) { result = null; resBox.replaceChildren(h("p", { class: "small", style: "color:var(--danger,#b91c1c)" }, e.message)); goBtn.disabled = true; return; }
    drawRes();
  }
  function drawRes() {
    if (!result) { resBox.replaceChildren(); goBtn.disabled = true; return; }
    const c = result.counts, todo = c.changed + c.added;
    resBox.replaceChildren(...importResultNodes(result));
    goBtn.disabled = !todo;
    goBtn.textContent = todo ? "Import " + todo + (todo === 1 ? " price" : " prices") : "Nothing to change";
  }
  function drawMap() {
    if (!rows) { mapBox.replaceChildren(); return; }
    const header = rows[0];
    const colSel = (label, k, optional) => field(label, h("select", { onchange: e => { cols[k] = Number(e.target.value); drawMap(); check(); } },
      optional ? h("option", { value: -1, selected: cols[k] < 0 }, "— none —") : h("option", { value: -1, selected: cols[k] < 0 }, "— pick a column —"),
      header.map((x, i) => { const eg = (rows.slice(1).find(r => r[i]) || [])[i];
        return h("option", { value: i, selected: cols[k] === i }, (x || "Column " + (i + 1)) + (eg ? "  (e.g. " + String(eg).replace(/\s+/g, " ").slice(0, 24) + ")" : "")); })));
    const show = [cols.name, cols.price, cols.code].filter(i => i >= 0);
    mapBox.replaceChildren(
      h("p", { class: "small muted", style: "margin:.25rem 0 .5rem" }, (rows.length - 1) + " rows found. Check the columns:"),
      h("div", { class: "row" }, colSel("Item name", "name"), colSel("Price", "price")),
      colSel("Item number (optional, keeps the link if a name changes)", "code", true),
      show.length ? h("div", { class: "table-wrap imp-sample" }, h("table", { class: "small" },
        h("thead", {}, h("tr", {}, show.map(i => h("th", {}, header[i] || "Column " + (i + 1))))),
        h("tbody", {}, rows.slice(1).filter(r => cols.name < 0 || r[cols.name]).slice(0, 5).map(r => h("tr", {}, show.map(i => h("td", {}, r[i] || ""))))))) : null,
      h("label", { class: "check-row" }, h("input", { type: "checkbox", checked: addNew, onchange: e => { addNew = e.target.checked; check(); } }),
        "Add items that aren't on my price list yet"));
  }
  fileIn.addEventListener("change", async () => {
    const f = fileIn.files[0]; if (!f) return;
    status.replaceChildren(h("span", { class: "small muted" }, "Reading " + f.name + "…")); rows = null; result = null; drawMap(); drawRes();
    try {
      const r = await readSheetFile(f);
      if (r.length < 2) throw new Error("The file needs a header row and at least one item.");
      rows = r; cols = guessPriceColumns(r[0]);
      status.replaceChildren(h("span", { class: "small" }, "📄 " + f.name));
      drawMap(); check();
    } catch (e) { status.replaceChildren(h("span", { class: "small", style: "color:var(--danger,#b91c1c)" }, e.message)); }
  });
  const d = h("dialog", { class: "imp-dlg" }, h("form", { method: "dialog", onsubmit: e => e.preventDefault() },
    h("h2", {}, "Import prices from a file"),
    h("p", { class: "small muted" }, "Export your menu items with their prices from your register's back office (in Shift4 Dine: the menu or item list, as CSV or Excel), then pick the file here. Nothing changes until you press Import."),
    field("Where are these prices from?", srcSel),
    field("File (CSV or Excel .xlsx)", fileIn), status, mapBox, resBox,
    h("p", { class: "small muted" }, "Prices are matched by item number, or else by name. Matching prices change on every TV within 30 seconds. Import the file again whenever prices change."),
    h("div", { class: "dlg-actions" }, h("button", { type: "button", onclick: () => d.close() }, "Cancel"), goBtn)));
  goBtn.addEventListener("click", async () => {
    if (busy) return; busy = true; goBtn.disabled = true;
    try {
      const r = await send(false), c = r.counts;
      d.close();
      toast("Imported: " + c.changed + " price changes, " + c.added + " new prices. TVs update within 30 seconds.");
      if (onDone) onDone(); else route();
    } catch (e) { fail(e); goBtn.disabled = false; } finally { busy = false; }
  });
  d.addEventListener("close", () => { clearTimeout(timer); d.remove(); });
  document.body.append(d);
  d.showModal();
}

/** What an import / connection would do (or did): the counts, then the lists. */
function importResultNodes(result) {
  const c = result.counts;
  const list = (title, items, fmt) => items.length ? h("details", { class: "imp-list" }, h("summary", {}, title), h("ul", { class: "small" }, items.slice(0, 100).map(x => h("li", {}, fmt(x))))) : null;
  return [
    h("div", { class: "imp-counts" },
      h("div", {}, h("strong", {}, c.changed), h("span", { class: "small" }, "price changes")),
      h("div", {}, h("strong", {}, c.added), h("span", { class: "small" }, "new prices")),
      h("div", {}, h("strong", {}, c.same), h("span", { class: "small" }, "already right")),
      h("div", {}, h("strong", {}, c.skipped + c.full), h("span", { class: "small" }, "skipped"))),
    list("Price changes", result.changed, x => [x.name + ": ", h("s", {}, x.from || "no price"), " → ", h("strong", {}, x.to)]),
    list("New prices", result.added, x => x.name + ": " + x.shows),
    list("Skipped", result.skipped, x => (x.name || "Row " + x.line) + ": " + x.why),
    c.full ? h("p", { class: "small", style: "color:var(--danger,#b91c1c)" }, c.full + " new prices didn't fit: the price list holds 500. Untick “Add items” to update only the prices you already have.") : null
  ].filter(Boolean);
}

// ---------- register connections: Acadia POS prices update by themselves ----------
/** The "Register connections" card on the Prices page (admins). */
function posLinkCard(info) {
  const box = h("div", { class: "card pos-card" });
  const red = t => h("p", { class: "small", style: "color:var(--danger,#b91c1c);margin:.25rem 0" }, t);
  const link = info.links.find(l => l.source === "Acadia POS");
  const head = h("div", { class: "page-head", style: "margin-bottom:.5rem" },
    h("div", {}, h("h2", { style: "margin:0" }, "Register connections"),
      h("div", { class: "small muted" }, "Prices come straight from the register and update by themselves")),
    link ? null : h("button", { class: "small primary", disabled: !info.ready, onclick: () => acadiaDialog(null) }, "🔌 Connect Acadia POS"));
  if (!link) {
    box.append(head, info.ready
      ? h("p", { class: "small muted", style: "margin:0" }, "Acadia POS: paste a “Products only” API key from Acadia and the prices update here every 5 minutes. Shift4 Dine and others: use 📄 Import prices from a file.")
      : h("p", { class: "small muted", style: "margin:0" }, "Not switched on for this portal yet. The portal owner needs to add the POS_LINK_SECRET setting on the server."));
    return box;
  }
  const c = link.lastCounts;
  const act = (label, fn, cls) => h("button", { class: "small" + (cls ? " " + cls : ""), onclick: async e => {
    const b = e.currentTarget; b.disabled = true;
    try { await fn(); } catch (ex) { fail(ex); } finally { b.disabled = false; }
  } }, label);
  box.append(head, h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, h("tr", {},
    h("td", {}, h("strong", {}, "Acadia POS"), " ", link.enabled ? (link.lastError ? h("span", { class: "pill danger" }, h("span", { class: "dot" }), "Needs attention") : h("span", { class: "pill ok" }, h("span", { class: "dot" }), "Connected")) : h("span", { class: "pill warn" }, "Paused"),
      h("div", { class: "small muted" }, "Key ending …" + link.hint + (link.host !== "manage.acadiapos.com" ? " · " + link.host : "")),
      link.lastError ? red(link.lastError) : null),
    h("td", { class: "small" },
      link.lastSyncAt ? "Checked " + ago(link.lastSyncAt) : h("span", { class: "muted" }, "Not checked yet"),
      c && !link.lastError ? h("div", { class: "muted" }, c.changed + " changed, " + c.added + " added last time") : null,
      link.enabled ? h("div", { class: "muted" }, "Every 5 minutes") : null),
    h("td", { style: "text-align:right" }, h("div", { class: "row-inline pos-actions" },
      act("↻ Update now", async () => {
        const r = await api("POST", "/pos-links/acadia/sync", {});
        if (r.result) toast("Updated from Acadia: " + r.result.counts.changed + " price changes, " + r.result.counts.added + " new prices.");
        else toast("Couldn't update: " + r.link.lastError);
        route();
      }),
      act(link.enabled ? "Pause" : "Resume", async () => { await api("PATCH", "/pos-links/acadia", { enabled: !link.enabled }); route(); }),
      act("Change key", () => acadiaDialog(link)),
      act("Disconnect", async () => {
        if (!await confirmDlg("Disconnect Acadia POS?", "The saved key is deleted from this portal and prices stop updating from Acadia. The prices stay on your list and on the TVs.", "Disconnect")) return;
        await api("DELETE", "/pos-links/acadia"); toast("Disconnected."); route();
      }, "danger"))))))));
  return box;
}
/** Connect Acadia POS (or change its key): steps, the key, a preview, then Connect. */
async function acadiaDialog(link, onDone) {
  let result = null, busy = false, timer = 0;
  const keyIn = h("input", { type: "password", autocomplete: "off", spellcheck: "false", maxlength: 200, placeholder: link ? "Leave empty to keep the key ending …" + link.hint : "Paste the API key", style: "width:100%;font-family:monospace" });
  const hostIn = h("input", { value: link ? link.host : "manage.acadiapos.com", maxlength: 100, style: "width:100%" });
  const addIn = h("input", { type: "checkbox", checked: link ? link.addNew : true });
  const resBox = h("div", { class: "imp-result" }), status = h("div", { class: "small", style: "margin:.25rem 0" });
  const goBtn = h("button", { type: "button", class: "primary", disabled: true }, link ? "Save" : "Connect");
  const body = () => ({ token: keyIn.value.trim() || undefined, host: hostIn.value.trim(), addNew: addIn.checked });
  const check = () => {
    clearTimeout(timer); result = null; resBox.replaceChildren(); goBtn.disabled = true;
    if (!keyIn.value.trim() && !link) { status.replaceChildren(); return; }
    status.replaceChildren(h("span", { class: "muted" }, "Checking with Acadia…"));
    timer = setTimeout(async () => {
      try {
        result = await api("POST", "/pos-links/acadia/preview", body());
        status.replaceChildren(h("span", {}, "✅ The key works: " + result.items + " items in Acadia. If you connect now:"));
        resBox.replaceChildren(...importResultNodes(result));
        goBtn.disabled = false;
      } catch (e) { status.replaceChildren(h("span", { style: "color:var(--danger,#b91c1c)" }, e.message)); }
    }, 400);
  };
  keyIn.addEventListener("input", check); hostIn.addEventListener("change", check); addIn.addEventListener("change", check);
  const d = h("dialog", { class: "imp-dlg" }, h("form", { method: "dialog", onsubmit: e => e.preventDefault() },
    h("h2", {}, link ? "Acadia POS connection" : "Connect Acadia POS"),
    h("ol", { class: "small pos-steps" },
      h("li", {}, "In the Acadia back office, open ", h("strong", {}, "Settings → API Keys & Integrations"), " and press ", h("strong", {}, "+ New API Key"), "."),
      h("li", {}, "Set ", h("strong", {}, "Permission"), " to ", h("strong", {}, "Products only"), " and save."),
      h("li", {}, "Copy the new key and paste it here.")),
    field("Acadia API key", keyIn),
    h("p", { class: "small muted", style: "margin-top:-.25rem" }, "🔒 Kept encrypted and never shown again. The portal only reads your products and prices; it never changes anything in Acadia."),
    h("label", { class: "check-row" }, addIn, "Add Acadia items that aren't on my price list yet"),
    h("details", { class: "small" }, h("summary", {}, "Acadia address"), field("Only change this if Acadia gave you a different address", hostIn)),
    status, resBox,
    h("div", { class: "dlg-actions" }, h("button", { type: "button", onclick: () => d.close() }, "Cancel"), goBtn)));
  goBtn.addEventListener("click", async () => {
    if (busy) return; busy = true; goBtn.disabled = true;
    try {
      const r = await api("PUT", "/pos-links/acadia", body()), c = r.result.counts;
      d.close();
      toast("Acadia POS connected: " + c.changed + " price changes, " + c.added + " new prices. It checks again every 5 minutes.");
      if (onDone) onDone(); else route();
    } catch (e) { fail(e); goBtn.disabled = false; } finally { busy = false; }
  });
  d.addEventListener("close", () => { clearTimeout(timer); d.remove(); });
  document.body.append(d);
  d.showModal();
  if (link) check(); else keyIn.focus();
}

/** Short names for the price buttons: "" = typed here or from the register (pcAmerica). */
const PRICE_SRC_SHORT = { "": "PCA", "Shift4 Dine": "Shift4", "Acadia POS": "Acadia", "Other file": "file" };
/** The price lists a client has: PCA (typed / register) and one per program prices were imported from. */
function priceGroups() {
  const fixed = ["", "Shift4 Dine", "Acadia POS"];
  return [...fixed, ...[...new Set(priceState.list.map(p => p.source || ""))].filter(g => !fixed.includes(g)).sort()];
}
/** 💲 Insert prices PCA / Shift4 / …: puts a price tag where the cursor is in a words box. One button per price list. */
/** Menu lines: off → names left / prices right → with dots → off. */
const MENU_NEXT = { "": "space", space: "dots", dots: "" };
const menuLabel = b => b.cols === "dots" ? "⇹ Menu lines ···" : "⇹ Menu lines";
const MENU_TITLE = "Menu lines: each item's name on the left and its price on the right, lined up (tap again for dots between, again to turn off). Put two spaces between the name and the price.";
function priceButton(input, apply, compact) {
  const groups = compact ? [null] : priceGroups();
  // Where the prices go: where the cursor was put in the words, or else at the end.
  let placed = false;
  for (const ev of ["click", "keyup", "select"]) input.addEventListener(ev, () => { placed = true; });
  const btns = groups.map(g => h("button", { type: "button", class: "small", title: "Put a price from your price list here. It changes on the TV when the price changes.",
    onclick: () => pricePicker((tag, lines) => {
      const v = input.value, a = !placed || input.selectionStart == null ? v.length : input.selectionStart, z = !placed || input.selectionEnd == null ? a : input.selectionEnd;
      // Items with their names (one per line) start on a line of their own.
      if (!compact && (lines || tag.includes("\n"))) { if (a > 0 && v[a - 1] !== "\n") tag = "\n" + tag; if (z < v.length && v[z] !== "\n") tag += "\n"; }
      // A special's price box holds just the price.
      const nv = compact ? tag : v.slice(0, a) + tag + v.slice(z);
      input.value = nv; apply(nv, !compact && (lines || tag.includes("\n")));
      const at = compact ? nv.length : a + tag.length;
      input.focus(); try { input.setSelectionRange(at, at); } catch (_) {}
    }, g, { multi: !compact && input.tagName === "TEXTAREA" }) }, compact ? "💲" : "💲 Insert prices " + (PRICE_SRC_SHORT[g] || g)));
  return btns.length === 1 ? btns[0] : h("span", { class: "price-btns" }, ...btns);
}
/** group: "" = PCA prices, "Shift4 Dine" = prices imported from it…; null/undefined = every price. */
/** opts.multi: tick several prices and insert them together, one per line (with their names if wanted). */
async function pricePicker(onPick, group, opts = {}) {
  await loadPriceList(true);
  let q = "";
  const multi = !!opts.multi;
  const sel = []; // ticked prices, in the order they were ticked
  const listBox = h("div", { class: "price-pick" });
  let d;
  const pick = p => { d.close(); onPick(p.tag); toast("Added " + p.name + ". The TV shows " + (p.shows || "nothing until it has a price") + "."); };
  let withNames = localStorage.getItem("sg-price-names") !== "0";
  const namesBox = h("label", { class: "check-row small" }, h("input", { type: "checkbox", checked: withNames, onchange: e => { withNames = e.target.checked; localStorage.setItem("sg-price-names", withNames ? "1" : "0"); } }),
    "Put the item names in too (Picanha  $11.99)");
  const goBtn = h("button", { type: "button", class: "primary", disabled: true, onclick: () => {
    if (!sel.length) return;
    const text = sel.map(p => withNames ? p.name + "  " + p.tag : p.tag).join("\n");
    d.close(); onPick(text, withNames || sel.length > 1); // a lone price without its name goes right where the cursor is
    toast(sel.length === 1 ? "Added " + sel[0].name + "." : "Added " + sel.length + " prices, one per line.");
  } }, "Insert");
  const allBtn = h("button", { type: "button", class: "small" }, "Select all");
  const syncBtns = () => {
    goBtn.disabled = !sel.length;
    goBtn.textContent = sel.length ? "Insert " + sel.length + (sel.length === 1 ? " price" : " prices") : "Insert";
  };
  const toggle = (p, row) => {
    const i = sel.indexOf(p);
    if (i >= 0) sel.splice(i, 1); else sel.push(p);
    row.classList.toggle("on", i < 0); row.querySelector("input").checked = i < 0;
    syncBtns();
  };
  let shown = [];
  const draw = () => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = shown = priceState.list.filter(p => (group == null || (p.source || "") === group) && words.every(w => (p.name + " " + p.key).toLowerCase().includes(w)));
    listBox.replaceChildren(...rows.map(p => {
      if (!multi) return h("button", { type: "button", class: "price-pick-row", onclick: () => pick(p) },
        h("span", {}, p.name, p.linked ? h("span", { class: "small muted" }, " 🔗") : null), h("strong", {}, p.shows || "—"));
      const on = sel.includes(p);
      const row = h("button", { type: "button", class: "price-pick-row multi" + (on ? " on" : ""), "aria-pressed": String(on), onclick: () => { toggle(p, row); row.setAttribute("aria-pressed", String(sel.includes(p))); } },
        h("span", { class: "pp-name" }, h("input", { type: "checkbox", checked: on, tabindex: -1, "aria-hidden": "true" }), p.name, p.linked ? h("span", { class: "small muted" }, " 🔗") : null),
        h("strong", {}, p.shows || "—"));
      return row;
    }));
    allBtn.style.display = multi && rows.length > 1 ? "" : "none";
    if (rows.length) return;
    const has = priceState.list.some(p => group == null || (p.source || "") === group);
    if (has || q) { listBox.append(h("p", { class: "muted small" }, "No price matches.")); return; }
    const again = () => { loadPriceList(true).then(() => pricePicker(onPick, group, opts)); };
    if (group === "Shift4 Dine") listBox.append(h("div", { class: "price-empty" },
      h("p", { class: "small" }, "No Shift4 Dine prices yet. Export your menu from the Shift4 Dine back office (CSV or Excel) and import it here."),
      h("button", { type: "button", class: "primary", onclick: () => { d.close(); importPricesDialog("Shift4 Dine", again); } }, "📄 Import your Shift4 menu file")));
    else if (group === "Acadia POS") listBox.append(h("div", { class: "price-empty" },
      h("p", { class: "small" }, "No Acadia POS prices yet. Connect Acadia and the prices come in by themselves (or import an Acadia file)."),
      h("div", { class: "row-inline" },
        priceState.keys ? h("button", { type: "button", class: "primary", onclick: () => { d.close(); acadiaDialog(null, again); } }, "🔌 Connect Acadia POS") : null,
        h("button", { type: "button", onclick: () => { d.close(); importPricesDialog("Acadia POS", again); } }, "📄 Import an Acadia file")),
      priceState.keys ? null : h("p", { class: "small muted" }, "To connect Acadia, ask the account admin to open Prices → Register connections.")));
    else listBox.append(h("p", { class: "muted small" }, "Your price list is empty."));
  };
  const search = h("input", { type: "search", placeholder: "Search prices…", oninput: e => { q = e.target.value; draw(); } });
  allBtn.addEventListener("click", () => {
    const all = shown.every(p => sel.includes(p));
    for (const p of shown) { const i = sel.indexOf(p); if (all && i >= 0) sel.splice(i, 1); else if (!all && i < 0) sel.push(p); }
    draw(); syncBtns();
  });
  d = h("dialog", {}, h("form", { method: "dialog", onsubmit: e => e.preventDefault() },
    h("h2", {}, group == null ? "Insert a price" : "Insert prices " + (PRICE_SRC_SHORT[group] || group)),
    h("p", { class: "small muted" }, "The price on the TV changes by itself when it changes on the Prices page or in the register.", multi ? " " : null, multi ? h("strong", {}, "Tick as many as you want.") : null),
    multi ? h("div", { class: "row-inline pp-top" }, search, allBtn) : search, listBox,
    multi ? namesBox : null,
    h("div", { class: "dlg-actions" },
      group && group !== "" ? null : h("button", { type: "button", onclick: async () => {
        d.close();
        const p = await priceDialog();
        if (p) { await loadPriceList(true); onPick(p.tag); toast("Price added."); }
      } }, "+ New price"),
      h("button", { type: "button", onclick: () => d.close() }, "Cancel"),
      multi ? goBtn : null)));
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  draw();
  search.focus();
}

async function renderWidgets(main) {
  const media = (await api("GET", "/media")).filter(m => m.kind === "widget" && !(m.widget && m.widget.type === "design")); // design slides are listed in the Media library and Design, not here
  main.replaceChildren(
    pageHead("Widgets", clientName() + " · ready-made slides for your playlists"),
    h("div", { class: "widget-gallery" }, Object.entries(WIDGET_TYPES).map(([type, T]) => h("button", { type: "button", class: "widget-type", onclick: () => widgetDialog(type) },
      h("div", { class: "wt-icon" }, T.icon), h("div", { class: "wt-name" }, T.name), h("div", { class: "small muted" }, T.desc), h("span", { class: "btn small primary" }, "+ Add")))),
    h("h2", { style: "margin:1.5rem 0 .75rem" }, "Your widgets"),
    media.length ? h("div", { class: "media-grid" }, media.map(m => h("div", { class: "media-card" },
      h("a", { href: "#", onclick: e => { e.preventDefault(); widgetDialog(m.widget.type, m); } }, thumb(m)),
      h("div", { class: "meta" }, h("div", { class: "name", title: m.name }, m.name),
        h("div", { class: "small muted" }, widgetName(m.widget.type)),
        h("div", { class: "small muted" }, m.usedIn.length ? "In " + m.usedIn.map(p => p.name).join(", ") : "Not in a playlist")),
      h("div", { class: "acts" },
        h("button", { class: "small", onclick: () => widgetDialog(m.widget.type, m) }, "Edit"),
        h("button", { class: "small danger", onclick: async () => {
          if (!await confirmDlg("Delete “" + m.name + "”?", "It will be removed from any playlists.")) return;
          try { await api("DELETE", "/media/" + m.id); toast("Deleted."); route(); } catch (e) { fail(e); }
        } }, "Delete")))))
      : h("div", { class: "card empty" }, "No widgets yet. Pick one above, then add it to a playlist like any image or video."));
}

// ---------- logins (a client's logins inside the client; your team's in Settings) ----------
function usersCard(users, title, hint) {
  const userDlg = u => dialog(u ? "Edit login" : "Add a login", h("div", {},
    u ? h("p", { class: "muted" }, u.email) : field("Email", h("input", { name: "email", type: "email", required: true })),
    field("Name", h("input", { name: "name", value: u ? u.name : "", maxlength: 100 })),
    field("Role", h("select", { name: "role" },
      h("option", { value: "admin", selected: !u || u.role === "admin" }, "Admin: everything, including logins"),
      h("option", { value: "editor", selected: u && u.role === "editor" }, "Editor: screens, playlists and media"))),
    field(u ? "New password (leave empty to keep)" : "Password (8+ characters)", h("input", { name: "password", type: "password", minlength: 8, required: !u, autocomplete: "new-password" })),
    u && isStaff() && u.customerId ? h("label", { class: "check-row" }, h("input", { type: "checkbox", name: "skipCode", checked: !!u.skipCode }),
      "Don't ask this login for a code (only for a demo login you give to an app store reviewer)") : null),
  { onSubmit: f => {
    const b = Object.fromEntries(f); if (u && !b.password) delete b.password;
    if (u && isStaff() && u.customerId) b.skipCode = f.get("skipCode") === "on"; else delete b.skipCode;
    return u ? api("PATCH", "/users/" + u.id, b) : api("POST", "/users", b);
  } });

  return h("div", { class: "card" },
    h("div", { class: "page-head", style: "margin-bottom:.5rem" }, h("div", {}, h("h2", { style: "margin:0" }, title), h("div", { class: "small muted" }, hint)),
      h("button", { class: "small primary", onclick: async () => { const r = await userDlg(); if (r) { toast("Login created for " + r.email + "."); route(); } } }, "+ Add login")),
    users.length ? h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, users.map(u => h("tr", {},
      h("td", {}, h("strong", {}, u.name || u.email), h("div", { class: "small muted" }, u.email)),
      h("td", {}, h("span", { class: "pill" + (u.role === "admin" ? " ok" : "") }, u.role)),
      h("td", { style: "text-align:right" },
        h("button", { class: "small", onclick: async () => { if (await userDlg(u)) { toast("Saved."); route(); } } }, "Edit"), " ",
        u.id === state.user.id ? null : h("button", { class: "small danger", onclick: async () => {
          if (!await confirmDlg("Delete " + u.email + "?", "They will no longer be able to log in.")) return;
          try { await api("DELETE", "/users/" + u.id); toast("Deleted."); route(); } catch (e) { fail(e); }
        } }, "Delete")))))))
      : h("p", { class: "muted" }, "No logins yet."));
}

async function renderLogins(main) {
  if (!isAdmin()) { go("/"); return; }
  const users = await api("GET", "/users");
  main.replaceChildren(
    pageHead("Logins", clientName()),
    usersCard(users, "Logins for " + clientName(),
      "These people log in at " + location.origin + " and only see " + clientName() + "'s screens, playlists and media."));
}

// ---------- wizard (inside a client) ----------
async function renderWizard(main) {
  const [media, playlists, screens] = await Promise.all([api("GET", "/media"), api("GET", "/playlists"), api("GET", "/screens")]);
  const filled = playlists.filter(p => p.itemCount > 0);
  let layered = false;
  if (screens.length) { try { const d = await api("GET", "/screens/" + screens[0].id); layered = ["specials", "text", "effects"].some(k => d.layers[k].enabled); } catch (_) {} }
  const steps = [
    { title: "Add your content", done: media.length > 0, text: media.length ? `${media.length} file(s) and web page(s) in the media library.` : "Upload the images and videos you want on the screens, or add a web page.",
      action: () => { const inp = h("input", { type: "file", multiple: true, accept: "image/*,video/*", class: "hidden" });
        inp.onchange = () => wizardUpload([...inp.files]); document.body.append(inp); inp.click(); }, label: "Upload files", alt: [base() + "/media", "Open media library"] },
    { title: "Design the screen", done: layered, text: layered ? "Your first screen has extra layers (specials, text or effects)."
        : "Pick a ready-made template or add specials with prices, a scrolling ticker, text or effects. No TV yet? That's fine: the screen is set up now and the TV connects later.",
      action: async () => {
        if (screens.length) return go("/screens/" + screens[0].id + "/layers");
        // No screen yet: set one up without a TV (connect it in the "Connect a TV" step), then design it.
        try { const sc = await api("POST", "/screens/plan", { name: "Main screen" }); loadCustomers().catch(() => {}); go("/screens/" + sc.id + "/layers"); }
        catch (e) { fail(e); }
      }, label: "Design layers", optional: true },
    { title: "Connect a TV", done: screens.some(s => !s.planned), text: screens.some(s => !s.planned) ? `${screens.filter(s => !s.planned).length} screen(s) connected.`
        : screens.length ? "Your screen is set up. Install the player app on the TV, open it, then click Connect TV on the screen's page and type the code it shows."
        : "Install the player app on the TV, open it, and type the code it shows. No TV yet? Choose “Set up now, connect the TV later” to design the screen first.",
      action: () => pairDialog(), label: "Add screen", alt: [isStaff() ? "#/download" : "#/download", "Get the app"] },
  ];
  const doneCount = steps.filter(s => s.done).length;
  main.replaceChildren(
    pageHead("Setup wizard", clientName() + " · " + doneCount + " of " + steps.length + " done"),
    h("div", { class: "progress", style: "margin:0 0 1.25rem;height:8px" }, h("div", { style: `width:${doneCount / steps.length * 100}%` })),
    h("div", { class: "stack" }, steps.map((st, i) => h("div", { class: "card wizard-step" + (st.done ? " done" : "") },
      h("div", { class: "step-num" }, st.done ? "✓" : String(i + 1)),
      h("div", { style: "flex:1;min-width:0" }, h("h2", { style: "margin:0 0 .25rem" }, st.title, st.optional ? h("span", { class: "pill", style: "margin-left:.5rem" }, "optional") : null),
        h("p", { class: "muted", style: "margin:0" }, st.text)),
      h("div", { class: "actions" }, st.alt ? h("a", { class: "btn small", href: st.alt[0] }, st.alt[1]) : null,
        h("button", { class: st.done ? "small" : "small primary", onclick: st.action }, st.label))))),
    doneCount === steps.length ? h("div", { class: "card", style: "margin-top:1rem;text-align:center" }, h("h2", {}, "🎉 All set!"), h("p", { class: "muted" }, "Your screen is playing. Changes you make reach it within 30 seconds.")) : null);

  function wizardUpload(files) {
    if (!files.length) return;
    const fd = new FormData(); files.forEach(f => fd.append("files", f));
    toast("Uploading " + files.length + " file(s)…");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/media");
    for (const [k, v] of Object.entries(scopeHeaders())) xhr.setRequestHeader(k, v);
    xhr.onload = () => { let d = null; try { d = JSON.parse(xhr.responseText); } catch (_) {} if (xhr.status === 201) { toast("Uploaded."); route(); } else fail(new Error((d && d.error) || "Upload failed.")); };
    xhr.onerror = () => fail(new Error("Upload failed: network error."));
    xhr.send(fd);
  }
}

// ---------- screen monitoring ----------
async function renderMonitoring(main) {
  const list = await api("GET", "/monitoring");
  const inClient = !isStaff() || state.cid;
  const screenLink = s => (isStaff() ? "#/c/" + s.customerId : "#") + "/screens/" + s.id;
  const pctPill = v => v === null ? h("span", { class: "muted" }, "—") : h("span", { class: "pill " + (v >= 99 ? "ok" : v >= 90 ? "warn" : "danger") }, v + "%");
  const bars = s => h("div", { class: "uptime-bars", title: "Last 24 hours, one bar per hour" }, s.last24.map(m =>
    h("span", { class: m === null ? "na" : m >= 55 ? "up" : m > 0 ? "part" : "down", style: m ? `height:${Math.max(15, m / 60 * 100)}%` : "" })));
  let wall = false;
  const body = h("div", {});
  const draw = () => body.replaceChildren(!list.length ? h("div", { class: "card empty" }, "No screens yet.")
    : wall ? h("div", { class: "shot-wall" }, list.map(s => h("a", { class: "shot-tile", href: screenLink(s) },
        s.screenshot ? h("img", { src: s.screenshot, alt: "", loading: "lazy" }) : h("div", { class: "noshot" }, "No screenshot yet"),
        h("div", { class: "shot-meta" }, statusPill(s), h("strong", {}, s.name), h("span", { class: "small muted" }, [inClient ? null : s.customerName, s.screenshotAt ? ago(s.screenshotAt) : null].filter(Boolean).join(" · "))))))
    : h("div", { class: "card table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Screen"), h("th", {}, "Status"), h("th", {}, "Last 24 hours"), h("th", {}, "Uptime 24h"), h("th", {}, "7 days"), h("th", {}, "Device"))),
        h("tbody", {}, list.map(s => h("tr", { class: "click", onclick: () => (location.hash = screenLink(s)) },
          h("td", {}, h("strong", {}, s.name), h("div", { class: "small muted" }, [inClient ? null : s.customerName, s.location].filter(Boolean).join(" · "))),
          h("td", {}, statusPill(s), h("div", { class: "small muted" }, s.online ? "" : ago(s.lastSeen)), s.status.error ? h("div", { class: "small", style: "color:var(--danger)" }, "⚠ " + s.status.error) : null),
          h("td", {}, bars(s)),
          h("td", {}, pctPill(s.uptime24h)), h("td", {}, pctPill(s.uptime7d)),
          h("td", { class: "small muted" }, [s.appVersion && "v" + s.appVersion, s.status.freeBytes ? bytes(s.status.freeBytes) + " free" : null].filter(Boolean).join(" · ") || "—")))))));
  draw();
  const online = list.filter(s => s.online).length;
  const toggle = h("button", { onclick: () => { wall = !wall; toggle.textContent = wall ? "Table view" : "Screenshot wall"; draw(); } }, "Screenshot wall");
  main.replaceChildren(
    pageHead("Screen Monitoring", inClient ? clientName() : "All clients",
      toggle,
      h("button", { class: "primary", onclick: async () => {
        try { const r = await api("POST", "/screens-commands", { type: "screenshot" }); toast(`Screenshots requested from ${r.screens} screen(s). They arrive within about 30 seconds.`); } catch (e) { fail(e); }
      } }, "📷 Screenshot all")),
    h("div", { class: "grid stats", style: "margin-bottom:1rem" },
      stat(list.length, "Screens"), stat(online, "Online now"), stat(list.length - online, "Offline"),
      stat(list.length ? (Math.round(list.filter(s => s.uptime24h !== null).reduce((a, s) => a + s.uptime24h, 0) / Math.max(1, list.filter(s => s.uptime24h !== null).length) * 10) / 10) + "%" : "—", "Average uptime (24h)")),
    body);
  poll(async () => { try { const fresh = await api("GET", "/monitoring"); list.splice(0, list.length, ...fresh); draw(); } catch (_) {} }, 20000);
}

// ---------- reports (proof of play) ----------
const hours = sec => sec >= 3600 ? (sec / 3600).toFixed(sec >= 36000 ? 0 : 1) + " h" : Math.round(sec / 60) + " min";
const isoDay = d => new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 10);
const reportState = { from: null, to: null, screenId: "" };

async function renderReports(main) {
  const inClient = !isStaff() || state.cid;
  if (!reportState.to) { const d = new Date(); reportState.to = isoDay(d); d.setDate(d.getDate() - 6); reportState.from = isoDay(d); }
  const q = () => new URLSearchParams({ from: reportState.from, to: reportState.to, tz: new Date().getTimezoneOffset(), ...(reportState.screenId ? { screenId: reportState.screenId } : {}) });
  const [r, screens] = await Promise.all([api("GET", "/reports?" + q()), api("GET", "/screens")]);
  const preset = days => () => { const d = new Date(); reportState.to = isoDay(d); d.setDate(d.getDate() - days + 1); reportState.from = isoDay(d); route(); };
  const fromIn = h("input", { type: "date", value: reportState.from, onchange: e => { reportState.from = e.target.value; route(); } });
  const toIn = h("input", { type: "date", value: reportState.to, onchange: e => { reportState.to = e.target.value; route(); } });
  const scrSel = h("select", { onchange: e => { reportState.screenId = e.target.value; route(); } }, h("option", { value: "" }, "All screens"),
    screens.map(s => h("option", { value: s.id, selected: String(s.id) === String(reportState.screenId) }, (inClient ? "" : s.customerName + ": ") + s.name)));
  const csvHref = "/api/reports.csv?" + q() + (isStaff() && state.cid ? "&customerId=" + state.cid : "");
  const max = Math.max(1, ...r.byDay.map(d => d.plays));
  const screenLink = s => (isStaff() ? "#/c/" + s.customerId : "#") + "/screens/" + s.screenId;
  const kindLabel = k => ({ image: "Image", video: "Video", web: "Web page", widget: "Widget" }[k] || k || "—");

  main.replaceChildren(
    pageHead("Reports", (inClient ? clientName() : "All clients") + " · proof of play", h("a", { class: "btn", href: csvHref }, "⬇ Export CSV")),
    h("div", { class: "card" },
      h("div", { class: "row", style: "align-items:end" },
        h("div", { class: "field", style: "flex:0 1 170px" }, h("label", {}, "From"), fromIn),
        h("div", { class: "field", style: "flex:0 1 170px" }, h("label", {}, "To"), toIn),
        h("div", { class: "field", style: "flex:1 1 200px" }, h("label", {}, "Screen"), scrSel),
        h("div", { class: "field", style: "flex:0 0 auto" }, h("label", {}, "Quick pick"),
          h("div", { class: "cmds" }, h("button", { class: "small", onclick: preset(1) }, "Today"), h("button", { class: "small", onclick: preset(7) }, "7 days"), h("button", { class: "small", onclick: preset(30) }, "30 days"))))),
    h("div", { class: "grid stats", style: "margin:1rem 0" },
      stat(r.totals.plays.toLocaleString(), "Plays"), stat(hours(r.totals.seconds), "Time on screen"),
      stat(r.totals.screens, "Screens reporting"), stat(r.totals.items, "Different items")),
    h("div", { class: "card" }, h("h2", {}, "Plays per day"),
      r.totals.plays ? h("div", { class: "day-chart" }, r.byDay.map(d => h("div", { class: "day-col", title: `${d.day}: ${d.plays} plays, ${hours(d.seconds || 0)}` },
        h("div", { class: "day-val" }, d.plays ? d.plays : ""), h("div", { class: "day-bar", style: `height:${d.plays / max * 100}%` }),
        h("div", { class: "day-lbl" }, new Date(d.day + "T12:00").toLocaleDateString(undefined, r.byDay.length > 14 ? { day: "numeric" } : { weekday: "short", day: "numeric" })))))
        : h("p", { class: "muted" }, "Nothing played in this period. Screens send what they played with every check-in (this needs the latest player app).")),
    h("div", { class: "grid two", style: "margin-top:1rem" },
      h("div", { class: "card table-wrap" }, h("h2", {}, "By content"),
        r.byMedia.length ? h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Content"), h("th", {}, "Plays"), h("th", {}, "Time"), h("th", {}, "Screens"))),
          h("tbody", {}, r.byMedia.map(m => h("tr", {}, h("td", {}, h("strong", {}, m.name || "(deleted)"), h("div", { class: "small muted" }, [kindLabel(m.kind), inClient ? null : m.customerName].filter(Boolean).join(" · "))),
            h("td", {}, m.plays.toLocaleString()), h("td", {}, hours(m.seconds)), h("td", {}, m.screens))))) : h("p", { class: "muted" }, "—")),
      h("div", { class: "card table-wrap" }, h("h2", {}, "By screen"),
        r.byScreen.length ? h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Screen"), h("th", {}, "Plays"), h("th", {}, "Time"), h("th", {}, "Last play"))),
          h("tbody", {}, r.byScreen.map(s => h("tr", { class: "click", onclick: () => (location.hash = screenLink(s)) },
            h("td", {}, h("strong", {}, s.name), inClient ? null : h("div", { class: "small muted" }, s.customerName)),
            h("td", {}, s.plays.toLocaleString()), h("td", {}, hours(s.seconds)), h("td", { class: "small muted" }, ago(s.lastPlay)))))) : h("p", { class: "muted" }, "—"))));
}

// ---------- billing (from the Premier Signage Billing app) ----------
const money = n => "$" + (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const INVOICE = { paid: ["ok", "Paid"], upcoming: ["", "Upcoming"], due: ["warn", "Due"], partial: ["warn", "Partly paid"], overdue: ["danger", "Overdue"] };
const invoicePill = b => {
  if (!b) return h("span", { class: "muted" }, "—");
  if (b.overdue && b.overdue.balance > 0) return h("span", { class: "pill danger" }, "Overdue " + money(b.overdue.balance));
  if (!b.thisMonth) return h("span", { class: "pill" }, ({ pending: "Awaiting setup", paused: "Paused", cancelled: "Cancelled" })[b.status] || "Not billed");
  const [cls, label] = INVOICE[b.thisMonth.status] || ["", b.thisMonth.status];
  return h("span", { class: "pill " + cls }, label);
};
const dateText = d => d ? new Date(d + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "—";

async function renderBilling(main) {
  const inClient = !isStaff() || state.cid;
  const d = await api("GET", "/billing");
  const head = pageHead("Billing", inClient ? clientName() : "All clients",
    isStaff() && isAdmin() && d.billingUrl ? h("button", { onclick: openBilling, title: "Opens the billing app logged in as you (same email)" }, "Open billing app ↗") : null);

  if (!d.configured) {
    main.replaceChildren(head, h("div", { class: "card" },
      isStaff() ? [h("h2", {}, "Connect your billing app"),
        h("p", {}, "This page shows each client's plan, monthly amount and whether they're paid up, read from your Premier Signage Billing app. It only reads; payments stay in the billing app."),
        h("ol", { style: "padding-left:1.2rem;line-height:1.8" },
          h("li", {}, "Make up a long random key (40+ characters)."),
          h("li", {}, "In the billing app's host, set ", h("span", { class: "mono" }, "SIGNAGE_INTEGRATION_KEY"), " to that key."),
          h("li", {}, "In this portal's host (Render → Environment), set ", h("span", { class: "mono" }, "BILLING_URL"), " to the billing app's address and ", h("span", { class: "mono" }, "BILLING_KEY"), " to the same key."),
          h("li", {}, "Come back here and link each client."))]
        : h("p", { class: "muted" }, "Billing details aren't available yet.")));
    return;
  }
  const warn = !d.ok ? h("div", { class: "card", style: "border-color:var(--danger);margin-bottom:1rem" }, h("strong", { style: "color:var(--danger)" }, "⚠ "), d.error,
    d.stale ? h("span", { class: "muted" }, " Showing the last details received " + ago(d.at) + ".") : null) : null;

  if (inClient) {
    const row = d.rows[0] || {};
    const b = row.billing;
    const trialNote = row.trial === "on" ? h("div", { class: "trial-note" }, h("strong", {}, "Free trial: " + row.trialDaysLeft + " day(s) left"),
        h("p", {}, "You can use " + row.trialScreens + " TV for free until " + new Date(row.trialEnds).toLocaleDateString() + ". After that, your TV shows a \"free trial ended\" message until you set up your monthly payment. Nothing is charged unless you set it up."))
      : row.trial === "over" ? h("div", { class: "trial-note over" }, h("strong", {}, "Your free trial has ended"),
        h("p", {}, "Set up your monthly payment to keep showing your designs on your TV.")) : null;
    const setupCard = row.canSetup ? h("div", { class: "card", style: "margin-bottom:1rem;border-color:var(--accent, #2563eb)" },
      trialNote,
      h("h2", {}, b ? "Finish setting up your monthly payment" : "Choose your screens and set up monthly payment"),
      h("p", {}, "On our secure billing page you choose how many screens you want and your plan, see the monthly price, and set up automatic payment by bank account or card."),
      h("p", { class: "small muted" }, "Your card or bank number is entered on Authorize.net's secure page. We never see or store it."),
      h("button", { class: "primary", onclick: async e => {
        const btn = e.currentTarget; btn.disabled = true;
        // Open the tab right away (phones block tabs opened later), then send it to the setup page.
        const w = window.open("", "_blank");
        try {
          const r = await api("POST", "/billing/setup", { lang: ["es", "pt"].includes(I18N.lang()) ? I18N.lang() : "en" });
          if (w) { w.location = r.url; toast("Your billing page opened in a new tab. Come back here when you're done."); } else location.href = r.url;
        } catch (ex) { if (w) w.close(); toast(ex.message, true); }
        btn.disabled = false;
      } }, b ? "Continue to billing ↗" : "Choose screens & set up payment ↗"),
      row.screenLimit != null && row.trial !== "on" ? h("p", { class: "small muted", style: "margin-top:.75rem" }, (row.screenLimit === 0 ? "You can connect your TVs once your monthly payment is set up." : "Right now you can connect " + row.screenLimit + " TV" + (row.screenLimit === 1 ? "" : "s") + ".") + " After you finish, the number of TVs you can connect matches the screens you chose (it can take a few minutes).") : null) : null;
    if (setupCard && !b) { main.replaceChildren(head, warn || "", setupCard); return; }
    // A client's own login: only whether the account is active and how they pay.
    if (!isStaff()) {
      const [cls, label] = b ? BILLING_STATUS[b.status] || ["", b.status] : ["", ""];
      main.replaceChildren(head, warn || "", setupCard || "",
        !b ? h("div", { class: "card empty" }, "Billing details aren't available yet.")
          : h("div", { class: "card" }, h("h2", {}, "Your account"), h("dl", { class: "kv" },
            h("dt", {}, "Account"), h("dd", {}, h("span", { class: "pill " + cls }, label)),
            h("dt", {}, "Payment method"), h("dd", {}, payText(b) || "Not set up yet"),
            h("dt", {}, "Automatic payments"), h("dd", {}, b.autopay ? "On" : "Off")),
            h("p", { class: "small muted", style: "margin-top:1rem" }, "To change your payment method or plan, please contact us.")));
      return;
    }
    const setupLinkBtn = isAdmin() && row.linked && b && b.status === "pending" ? h("button", { class: "small", onclick: async () => {
      try {
        const r = await api("POST", "/customers/" + row.customerId + "/billing-setup-link", {}, { "X-Customer-Id": "" });
        if (navigator.clipboard) await navigator.clipboard.writeText(r.url).catch(() => {});
        await dialog("Setup link for " + row.name, h("div", {}, h("p", { class: "small" }, "Send this to the client. On it they confirm their details and set up monthly payment."),
          h("input", { value: r.url, readonly: true, onfocus: e => e.target.select(), style: "width:100%" })), { submit: "Done" });
      } catch (e) { fail(e); }
    } }, "Copy setup link") : null;
    main.replaceChildren(head, warn || "", setupCard || "",
      !b ? h("div", { class: "card empty" }, isStaff()
          ? [h("p", {}, row.linked ? "This client's record wasn't found in the billing app." : "This client isn't linked to the billing app yet."), linkControl(row, d.choices)]
          : "Billing details aren't available yet.")
        : h("div", { class: "stack" },
          h("div", { class: "grid stats" },
            stat(money(b.monthly), "Monthly" + (b.plan ? " · " + b.plan + " plan" : "")),
            stat(b.screens, "Screens on plan"),
            h("div", { class: "card stat" }, h("div", { class: "num", style: "font-size:1.3rem;padding:.35rem 0" }, invoicePill(b)), h("div", { class: "lbl" }, b.thisMonth ? "This month · due " + dateText(b.thisMonth.due) : "This month")),
            stat(b.lastPayment ? money(b.lastPayment.amount) : "—", b.lastPayment ? "Last payment · " + dateText(b.lastPayment.date) : "Last payment")),
          h("div", { class: "card" }, h("h2", {}, "Details"), h("dl", { class: "kv" },
            h("dt", {}, "Pays by"), h("dd", {}, b.payMethod === "ach" ? "Bank account (ACH)" : b.payMethod === "card" ? "Card" : "Not set up yet"),
            h("dt", {}, "Automatic payments"), h("dd", {}, b.autopay ? "On" : "Off"),
            h("dt", {}, "Billing day"), h("dd", {}, b.billingDay ? "The " + b.billingDay + ordinal(b.billingDay) + " of each month" : "—"),
            b.thisMonth ? [h("dt", {}, "This month"), h("dd", {}, money(b.thisMonth.amount) + (b.thisMonth.paid ? " · paid " + money(b.thisMonth.paid) : "") + (b.thisMonth.balance ? " · balance " + money(b.thisMonth.balance) : ""))] : null,
            b.overdue && b.overdue.invoices ? [h("dt", {}, "Overdue"), h("dd", { style: "color:var(--danger)" }, money(b.overdue.balance) + " (" + b.overdue.invoices + " invoice" + (b.overdue.invoices > 1 ? "s" : "") + ", oldest due " + dateText(b.overdue.oldestDue) + ")")] : null),
            isStaff() ? h("div", { class: "row", style: "margin-top:1rem;gap:.5rem;align-items:center;flex-wrap:wrap" }, linkControl(row, d.choices), setupLinkBtn,
              b.payMethod ? h("span", { class: "small muted" }, payText(b)) : null) : null)));
    return;
  }

  // Your team, all clients
  const linked = d.rows.filter(r => r.billing);
  const mrr = linked.filter(r => r.billing.status === "active").reduce((a, r) => a + (Number(r.billing.monthly) || 0), 0);
  const overdue = linked.filter(r => r.billing.overdue && r.billing.overdue.balance > 0);
  main.replaceChildren(head, warn || "",
    h("div", { class: "grid stats", style: "margin-bottom:1rem" },
      stat(money(mrr), "Monthly recurring"), stat(money(overdue.reduce((a, r) => a + r.billing.overdue.balance, 0)), "Overdue"),
      stat(overdue.length, "Clients overdue"), stat(d.rows.filter(r => !r.linked).length, "Not linked yet")),
    h("div", { class: "card table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Client"), h("th", {}, "Plan"), h("th", {}, "Status"), h("th", {}, "Last payment"), h("th", {}, "Billing app record"))),
      h("tbody", {}, d.rows.map(r => h("tr", {},
        h("td", {}, h("a", { href: "#/c/" + r.customerId + "/billing" }, h("strong", {}, r.name))),
        h("td", { class: "small" }, r.billing ? [money(r.billing.monthly) + "/mo", h("div", { class: "muted" }, [r.billing.plan, r.billing.screens + " screens"].filter(Boolean).join(" · "))] : "—"),
        h("td", {}, invoicePill(r.billing)),
        h("td", { class: "small muted" }, r.billing && r.billing.lastPayment ? money(r.billing.lastPayment.amount) + " · " + dateText(r.billing.lastPayment.date) : "—"),
        h("td", {}, linkControl(r, d.choices))))))),
    d.unlinked && d.unlinked.length ? h("p", { class: "small muted", style: "margin-top:.75rem" },
      "In the billing app but not linked to a client here: " + d.unlinked.map(u => u.name).join(", ") + ".") : null);
}

function ordinal(n) { const s = ["th", "st", "nd", "rd"], v = n % 100; return s[(v - 20) % 10] || s[v] || s[0]; }

/** Pick which billing-app client this signage client is (your team's admins). */
function linkControl(row, choices) {
  if (!isAdmin() || !choices) return row.linked ? h("span", { class: "small muted" }, row.missing ? "⚠ Linked record not found" : "Linked") : null;
  const save = async id => {
    try { await api("PUT", "/customers/" + row.customerId + "/billing-link", { billingClientId: id || null }, { "X-Customer-Id": "" }); toast(id ? "Linked." : "Unlinked."); route(); }
    catch (e) { fail(e); }
  };
  const sel = h("select", { class: "link-select", onchange: e => save(e.target.value) },
    h("option", { value: "" }, row.linked ? "— unlink —" : "— not linked —"),
    choices.map(c => h("option", { value: c.id, selected: row.billing && row.billing.id === c.id }, c.name)));
  if (row.linked && !row.billing) sel.prepend(h("option", { value: "", selected: true, disabled: true }, "⚠ record not found"));
  return h("div", { class: "link-cell" }, sel,
    row.suggest ? h("button", { class: "small primary", onclick: () => save(row.suggest.id) }, "Link to “" + row.suggest.name + "”") : null);
}

// ---------- profile & admins ----------
async function renderProfile(main) {
  const users = isAdmin() ? await api("GET", "/users") : null;
  const pw = { current: h("input", { type: "password", autocomplete: "current-password" }), next: h("input", { type: "password", autocomplete: "new-password", minlength: 8 }) };
  const pwBtn = h("button", { class: "primary", onclick: async () => {
    try { await api("POST", "/auth/password", { current: pw.current.value, next: pw.next.value }); pw.current.value = pw.next.value = ""; toast("Password changed."); } catch (e) { fail(e); }
  } }, "Change password");
  main.replaceChildren(
    pageHead("Profile & Admins", isStaff() ? "Your team" : clientName(),
      h("button", { onclick: async () => { await api("POST", "/auth/logout"); state.user = null; location.hash = "#/"; renderLogin(); } }, "Log out")),
    h("div", { class: "grid two" },
      h("div", { class: "card" }, h("h2", {}, "My profile"),
        h("dl", { class: "kv", style: "margin-bottom:1rem" }, h("dt", {}, "Email"), h("dd", {}, state.user.email), h("dt", {}, "Name"), h("dd", {}, state.user.name || "—"),
          h("dt", {}, "Role"), h("dd", {}, state.user.role), h("dt", {}, "Account"), h("dd", {}, isStaff() ? "Your team (all clients)" : clientName())),
        h("h3", {}, "Change password"), field("Current password", pw.current), field("New password (8+ characters)", pw.next), pwBtn),
      isStaff() ? null : twoStepCard(),
      users ? usersCard(users, isStaff() ? "Admins (your team)" : "Admins & logins",
        isStaff() ? "Your staff see every client. A client's own logins are under that client → Logins." : "People who can log in to " + clientName() + ".") : null));
}

/** A client's own login: how login codes are sent (email, or text to their cell). */
function twoStepCard() {
  const card = h("div", { class: "card" }, h("h2", {}, "Two-step login"), h("p", { class: "muted small" }, "Loading…"));
  api("GET", "/auth/two-step").then(t => {
    const cell = h("input", { type: "tel", autocomplete: "tel", maxlength: 20, value: t.cell || "", placeholder: "(555) 555-0100" });
    const via = h("select", {}, h("option", { value: "email", selected: t.via !== "sms" }, "Email (" + state.user.email + ")"),
      t.sms ? h("option", { value: "sms", selected: t.via === "sms" }, "Text message to my cell") : null);
    card.replaceChildren(h("h2", {}, "Two-step login"),
      h("p", { class: "small muted" }, "When you log in on a new phone or computer, we also ask for a 6-digit code. Tick “Don't ask for a code on this device” to skip it there for 30 days."),
      field("Send my login codes by", via),
      field("Cell number" + (t.sms ? "" : " (for texts, when available)"), cell),
      t.sms ? null : h("p", { class: "small muted" }, "Codes by text aren't turned on yet, so they come by email."),
      h("button", { class: "primary", onclick: async () => {
        try { await api("PUT", "/auth/two-step", { cell: cell.value, via: via.value }); toast("Saved."); } catch (e) { fail(e); }
      } }, "Save"));
  }).catch(e => card.replaceChildren(h("h2", {}, "Two-step login"), h("p", { class: "muted" }, e.message)));
  return card;
}

/** Your team's admins: open the billing app logged in as the same email (opens the tab first so phones allow it). */
async function openBilling() {
  const w = window.open("", "_blank");
  try { const r = await api("POST", "/billing/sso", {}, { "X-Customer-Id": "" }); if (w) w.location = r.url; else location.href = r.url; }
  catch (e) { if (w) w.close(); fail(e); }
}
const BILLING_STATUS = { active: ["ok", "Active"], pending: ["warn", "Awaiting setup"], paused: ["warn", "Paused"], cancelled: ["danger", "Cancelled"] };
// Only once a payment method is really on file (billing marks new clients "bank" by default).
const payText = b => !b.last4 && !b.autopay ? "" : b.payMethod === "card" ? (b.cardBrand || "Card") + (b.last4 ? " ending " + b.last4 : "")
  : b.payMethod === "ach" ? "Bank account" + (b.achBank ? " (" + b.achBank + ")" : "") + (b.last4 ? " ending " + b.last4 : "") : "";

// ---------- download app ----------
async function renderDownload(main) {
  const apk = await api("GET", "/apk");
  const crashes = isAdmin() && isStaff() ? await api("GET", "/app-crashes").catch(() => []) : [];
  const portalUrl = location.origin;
  main.replaceChildren(
    pageHead("Download App", "The Premier Signage app for Android TVs, TV boxes and tablets"),
    h("div", { class: "grid two" },
      h("div", { class: "card" }, h("h2", {}, "Player app (Android)"),
        apk.available
          ? h("div", {}, h("p", {}, h("a", { class: "btn primary", href: apk.url }, "⬇ Download player app"), " ", h("span", { class: "small muted" }, apk.file + " · " + bytes(apk.size))),
            h("p", { class: "small" }, "On a new TV or Android box, type this short address in its browser or the Downloader app: ", h("strong", { class: "mono" }, location.host + "/apk")),
            h("p", { class: "small muted" }, "Phones and iPhones can't install it on a TV: it's installed on the TV itself, with its remote."))
          : h("p", { class: "muted" }, "No player app uploaded yet."),
        isAdmin() && isStaff() ? h("div", { style: "margin-top:.5rem" },
          h("p", { class: "small muted", style: "margin:0 0 .4rem" }, "New versions are built and published here automatically when the app changes, and every TV updates itself. Upload by hand only as a backup (for example a version built on your PC)."),
          h("input", { type: "file", accept: ".apk", class: "hidden", id: "apkFile", onchange: async e => {
            const file = e.target.files[0]; if (!file) return;
            e.target.value = "";
            if (!await confirmDlg("Send " + file.name + " to every TV?", "Each TV with app 1.2 or later downloads and installs it within about a minute. It must be signed with the same key and be newer than the current version, or the TVs won't install it.", "Upload and update TVs")) return;
            const fd = new FormData(); fd.append("file", file);
            toast("Uploading " + file.name + "…");
            try {
              const res = await fetch("/api/apk", { method: "POST", body: fd });
              const d = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(d.error || "Upload failed.");
              toast("Player app uploaded."); route();
            } catch (ex) { fail(ex); }
          } }),
          h("button", { class: "small", onclick: () => $("#apkFile").click() }, apk.available ? "Upload a newer version" : "Upload player app (.apk)")) : null,
        h("h3", { style: "margin-top:1rem" }, "Setting up a TV"),
        h("ol", { class: "small", style: "padding-left:1.2rem;margin:0" },
          h("li", {}, "Install the app (allow installing from unknown sources if asked)."),
          h("li", {}, "Open it and enter this portal's address: ", h("span", { class: "mono" }, portalUrl)),
          h("li", {}, isStaff() ? "The TV shows a 6-character code. Open the client, go to Screens → Add screen and type it in."
            : "The TV shows a 6-character code. Go to Screens → Add screen and type it in."))),
      h("div", { class: "card" }, h("h2", {}, "Tips for TVs on a wall"),
        h("ul", { class: "small", style: "padding-left:1.2rem;margin:0;line-height:1.7" },
          h("li", {}, "The app starts by itself when the TV or box powers on."),
          h("li", {}, "While content plays, the remote's buttons do nothing (only volume and power work), so it can't be stopped by mistake. Press BACK three times (or hold it 3 seconds) for the player menu: Update app when an update is ready, portal address, kiosk mode, Exit."),
          h("li", {}, "Kiosk mode makes the player the home screen, so it can't be closed by accident."),
          h("li", {}, "Content is saved on the device and keeps playing if the internet drops."),
          h("li", {}, "Wired internet is more reliable than Wi-Fi for screens."))),
      h("div", { class: "card" }, h("h2", {}, "Fire TV Stick"),
        // Amazon's stick made for business screens: it gets the app through Amazon Signage, not Downloader.
        h("div", { class: "stick-buy" },
          h("img", { src: "/icons/signage-stick.svg", alt: "A streaming stick that plugs into the TV, with its remote", width: 240, height: 120 }),
          h("div", {},
            h("h3", { style: "margin:0 0 .25rem" }, "Amazon Signage Stick"),
            h("p", { class: "small muted", style: "margin:0 0 .5rem" }, "Amazon's stick made for business screens. It plugs into the TV's HDMI port."),
            h("a", { class: "btn primary small", href: "https://www.amazon.com/dp/B0D4FCG9MX", target: "_blank", rel: "noopener noreferrer" }, "Buy the Signage Stick on Amazon ↗"))),
        h("p", { class: "small", style: "margin:.75rem 0 .3rem" }, h("strong", {}, "Find Premier Signage on the Signage Stick")),
        h("ol", { class: "small", style: "padding-left:1.2rem;margin:0;line-height:1.7" },
          h("li", {}, "Plug the stick into the TV and into power."),
          h("li", {}, "On your phone, install the free Amazon Signage app (App Store or Google Play) and log in with your Amazon account."),
          h("li", {}, "Turn on Bluetooth, tap + in the app to find the stick, and choose your Wi-Fi."),
          h("li", {}, "When it asks for your signage app (CMS), choose Premier Signage. The stick installs it by itself in about 5 to 10 minutes."),
          h("li", {}, "The TV then shows a 6-character code. Go to Screens → Add screen and type it in.")),
        h("p", { class: "small muted", style: "margin:.4rem 0 0" }, "Premier Signage not in the list? Contact us. Updates come from Amazon automatically."))),
    crashes.length ? h("div", { class: "card" }, h("h2", {}, "App problems reported by TVs"),
      h("p", { class: "small muted" }, "When the player app crashes it sends the error here, even before the TV is paired. Show this to whoever maintains the app."),
      h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Device"), h("th", {}, "Error"))),
        h("tbody", {}, crashes.map(c => h("tr", {},
          h("td", { class: "small", style: "white-space:nowrap" }, ago(c.at)),
          h("td", { class: "small" }, h("strong", {}, c.screenName ? c.screenName + (c.customerName ? " · " + c.customerName : "") : "Not paired yet"),
            h("div", { class: "muted" }, c.model), h("div", { class: "muted" }, "Android " + c.android + " · app " + c.appVersion)),
          h("td", { class: "small" }, c.stopped ? h("span", { class: "pill danger" }, "kept crashing, stopped") : null,
            h("div", { class: "mono", style: "word-break:break-word" }, c.error),
            h("details", {}, h("summary", { class: "muted" }, "Details"), h("pre", { class: "mono", style: "white-space:pre-wrap;font-size:.72rem;max-height:240px;overflow:auto" }, c.trace))))))))) : null);
}

// ---------- start ----------
(async () => {
  await loadBrand();
  try { state.user = (await api("GET", "/auth/me")).user; await loadCustomers(); setTimeout(refreshIcons, 1500); } catch (_) { state.user = null; }
  route();
})();
