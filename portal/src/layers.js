"use strict";
// A screen's design is four stacked layers (bottom -> top): video, specials, text, effects.
// Everything coming from the browser is cleaned here, so the player only ever gets known values.

const REGIONS = ["full", "left70", "right70", "top85", "left70top85"];
const POSITIONS = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];
const SIZES = ["s", "m", "l", "xl"];
// The last four are animated scenes (Santa's sleigh, fireworks…). On a video wall every effect spans all its screens.
const FIREWORK_SHAPES = ["mixed", "peony", "chrysanthemum", "willow", "palm", "ring", "heart", "star"];
const EFFECTS = ["snow", "confetti", "sparkles", "bubbles", "hearts", "leaves", "stars", "santa", "fireworks", "shooting", "balloons", "plane", "lights", "rain", "wiper"];
const SPECIAL_POSITIONS = ["right", "left", "bottom-right", "bottom-left", "top-right", "center"];

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const color = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(v || "") ? String(v).toLowerCase() : d);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const num = (v, min, max, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
/** Letter spacing in em, -0.2 to 2, to 0.01 (fine steps: 0.1 em is a big jump). */
const ls2 = v => num2(v, -0.2, 2, 0);
/** Settings for parts of a text: [{ s, e, ...value }] by character position (up to 200 parts). */
const partRuns = (list, val) => (Array.isArray(list) ? list.slice(0, 200).filter(r => r && typeof r === "object")
  .map(r => Object.assign({ s: num(r.s, 0, 600, 0), e: num(r.e, 0, 600, 0) }, val(r))).filter(r => r.e > r.s) : []);
const numf = (v, min, max, d) => { const n = Math.round(Number(v) * 10) / 10; return v !== null && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const num2 = (v, min, max, d) => { const n = Math.round(Number(v) * 100) / 100; return v !== null && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
/** Moved corners: 8 numbers (each corner may go a little outside the box), or null when they're where they started. */
function cleanQuad(q) {
  if (!Array.isArray(q) || q.length !== 8) return null;
  const v = q.map(n => Math.round(Math.max(-3, Math.min(4, Number(n) || 0)) * 10000) / 10000);
  const plain = [0, 0, 1, 0, 1, 1, 0, 1];
  return v.every((n, i) => Math.abs(n - plain[i]) < 0.0005) ? null : v;
}
/** Colour mix (gradient) for shapes and text: straight (an angle) or round, 2 to 8 colours at 0..100 %. */
function cleanGrad(g) {
  if (!g || typeof g !== "object" || !Array.isArray(g.stops)) return null;
  const stops = g.stops.filter(x => Array.isArray(x) && /^#[0-9a-fA-F]{6}$/.test(String(x[0])))
    .slice(0, 8).map(x => [String(x[0]).toLowerCase(), Math.round(Math.max(0, Math.min(100, Number(x[1]) || 0)) * 10) / 10]);
  if (stops.length < 2) return null;
  const radial = g.type === "radial";
  return { type: radial ? "radial" : "linear", angle: radial ? 0 : ((Math.round(Number(g.angle) || 0) % 360) + 360) % 360, stops };
}
/** Cropped picture: [left, top, right, bottom] cut off, fractions of the picture (at least 5 % of it stays). */
function cleanCrop(c) {
  if (!Array.isArray(c) || c.length !== 4) return null;
  const v = c.map(n => Math.round(Math.max(0, Math.min(0.95, Number(n) || 0)) * 10000) / 10000);
  if (v[0] + v[2] > 0.95 || v[1] + v[3] > 0.95 || v.every(n => !n)) return null;
  return v;
}
const CUSTOM_FONT = /^c:\d{1,9}$/;
const FONTS = ["sans", "serif", "condensed", "mono", "script", "anton", "bebas", "oswald", "archivo", "slab", "abril", "bungee", "titan", "luckiest", "bangers", "righteous", "lobster", "pacifico", "marker"];
// (several scenes can share one design, so a little more room than one screenful needs)
const MAX_BLOCKS = 500;
// Scenes: finished designs playing one after another on the timeline, with a transition between them.
const SCENE_TRANSITIONS = ["fade", "cut", "pushl", "pushr", "pushu", "pushd", "zoomin", "zoomout", "flip", "spin", "pop"];
function sanitizeScenes(a) {
  const seen = new Set();
  return (Array.isArray(a) ? a : []).filter(x => x && typeof x === "object" && !Array.isArray(x)).slice(0, 20).map((x, k) => ({
    id: num(x.id, 1, 999, k + 1),
    name: clip(x.name, 40) || "Scene " + (k + 1),
    // Whole seconds, so the timeline length (their sum) stays a whole number too.
    len: num(x.len, 1, 600, 10),
    tr: pick(x.tr, SCENE_TRANSITIONS, "fade"),
    td: numf(x.td, 0.2, 5, 1),
    locked: !!x.locked
  })).filter(x => !seen.has(x.id) && seen.add(x.id));
}
// How a text or picture comes in and goes out. small = small to big on the way in, big to small on the way out; big = the opposite.
// Looks for a text or picture: glow, neon glow (flickers a little), shadow, shine (a light sweeps across), grow (gentle pulse).
const TEXT_FX = ["none", "glow", "neon", "shadow", "shine", "grow", "spin"];
const TRANSITIONS = ["none", "fade", "small", "big", "left", "right", "top", "bottom", "spin", "pop", "flip"];
const time = v =>(/^([01]\d|2[0-3]):[0-5]\d$/.test(v || "") ? v : "");

function defaultLayers() {
  return {
    video: { enabled: true, region: "full" },
    specials: { enabled: false, heading: "Today's specials", position: "right", seconds: 8, accent: "#f59e0b", bg: "#111827", color: "#ffffff", items: [] },
    holidays: [],
    text: { enabled: false, cycle: 0, blocks: [], ticker: { enabled: false, text: "", position: "bottom", speed: "normal", size: "m", color: "#ffffff", bg: "#111827" } },
    effects: { enabled: false, type: "snow", intensity: "medium", color: "#ffffff", every: 30, snow: true, shape: "mixed", pattern: "twinkle", rain: 3, wipe: 10, banner: "", mediaId: null, bannerBg: "#ffffff", bannerColor: "#b91c1c" }
  };
}

/**
 * Cleans a layers object from the editor.
 * checkImage(mediaId) must return true if that image belongs to the screen's client.
 */
/** Vector shapes (drawn by overlay.js). */
const SHAPE_NAMES = ["square", "rect", "rounded", "circle", "oval", "triangle", "rtriangle", "diamond", "wave", "waves", "waveline", "star", "burst", "arrow", "banner", "bubble", "heart", "line"];

const Holidays = require("../public/holidays");
const HOLIDAY_KEYS = Holidays.list().map(h => h.key);
const MAX_HOLIDAYS = 40;
// Several tickers and several effects can be on one design, each shown from..to seconds into the timeline.
const MAX_TICKERS = 8, MAX_EFFECTS = 6;
const without = (o, keys) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !keys.includes(k)));

/** Holiday backgrounds: cleaned list (see public/holidays.js). */
function sanitizeHolidays(list, checkImage) {
  const ymd = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !isNaN(Holidays.parse(v)) ? String(v) : "");
  return (Array.isArray(list) ? list : []).slice(0, MAX_HOLIDAYS).map(raw => {
    const x = raw && typeof raw === "object" ? raw : {};
    const key = HOLIDAY_KEYS.includes(x.key) ? x.key : "";
    let start = ymd(x.start), end = ymd(x.end);
    if (!start) return null;
    if (!end || end < start) end = start;
    // At most a year long.
    if (Holidays.parse(end) - Holidays.parse(start) > 365 * 864e5) end = Holidays.fmt(Holidays.parse(start) + 365 * 864e5);
    const mediaId = x.mediaId ? Number(x.mediaId) : null;
    return {
      key,
      name: clip(x.name, 40) || (key ? Holidays.info(key).name : "Holiday"),
      start, end,
      yearly: !!x.yearly,
      // Background picture (the client's own) and/or background colour while it's on.
      mediaId: mediaId && Number.isInteger(mediaId) && checkImage(mediaId) ? mediaId : null,
      color: /^#[0-9a-f]{6}$/i.test(String(x.color || "")) ? String(x.color) : "",
      enabled: x.enabled !== false
    };
  }).filter(Boolean);
}

/**
 * The design as it shows on date ymd: when a holiday is on, its picture replaces the design's own background
 * (the locked pictures at the bottom, and full-screen pictures / videos / shapes even if not locked), locked at the bottom the same way, and its colour replaces the background
 * colour. Once the holiday is over, the design's own background is back (nothing is changed in the saved design).
 */
function applyHolidays(layers, ymd) {
  const h = Holidays.active(layers.holidays, ymd);
  if (!h) return layers;
  const out = JSON.parse(JSON.stringify(layers));
  if (h.color) out.background = h.color;
  if (h.mediaId) {
    const keep = out.text.enabled ? out.text.blocks.filter(b => !Holidays.isBackground(b)) : [];
    const bg = sanitizeLayers({ text: { blocks: [{ kind: "image", mediaId: h.mediaId, w: 100, x: 0, y: 0, locked: true, bgOpacity: 0 }] } }, () => true).text.blocks[0];
    bg.track = 0;
    if (!out.text.enabled) out.text = { ...out.text, enabled: true, cycle: 0, ticker: { ...out.text.ticker, enabled: false } };
    out.text.blocks = [bg, ...keep];
  }
  out.holiday = { name: h.name, key: h.key };
  return out;
}

/**
 * Designer helpers (never shown on the TV): rulers, guide lines (in % of the screen), margins (% of the screen:
 * top, right, bottom, left), columns and rows with the space between them (% of the screen width), snapping.
 */
function sanitizeGuides(g) {
  g = g && typeof g === "object" ? g : {};
  // Two decimals: 0.01 % of a 1920-pixel screen is about a fifth of a pixel.
  const pct = (v, min, max, d) => { const n = Math.round(Number(v) * 100) / 100; return v !== null && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const lines = a => (Array.isArray(a) ? a : []).slice(0, 40).map(v => pct(v, 0, 100, null)).filter(v => v !== null);
  const m = Array.isArray(g.m) ? g.m : [];
  return {
    rulers: g.rulers !== false,
    show: g.show !== false,
    snap: g.snap !== false,
    v: lines(g.v),
    h: lines(g.h),
    m: [0, 1, 2, 3].map(k => pct(m[k], 0, 45, 0)),
    cols: num(g.cols, 1, 24, 1),
    rows: num(g.rows, 1, 24, 1),
    gap: pct(g.gap, 0, 20, 0)
  };
}

function sanitizeLayers(input, checkImage) {
  const d = defaultLayers();
  const i = input && typeof input === "object" ? input : {};
  const v = i.video || {}, sp = i.specials || {}, tx = i.text || {}, ef = i.effects || {}, tk = tx.ticker || {};
  const items = (Array.isArray(sp.items) ? sp.items : []).slice(0, 30).map(x => {
    const mediaId = x && x.mediaId ? Number(x.mediaId) : null;
    return {
      title: clip(x && x.title, 80),
      price: clip(x && x.price, 40),
      description: clip(x && x.description, 200),
      mediaId: mediaId && Number.isInteger(mediaId) && checkImage(mediaId) ? mediaId : null,
      days: num(x && x.days, 1, 127, 127),
      start: time(x && x.start),
      end: time(x && x.end)
    };
  }).filter(x => x.title || x.price || x.description || x.mediaId);
  const scenes = sanitizeScenes(tx.scenes);
  // With scenes, the timeline is exactly as long as all of them together.
  const cycle = scenes.length ? Math.min(3600, Math.max(5, scenes.reduce((a, x) => a + x.len, 0))) : num(tx.cycle, 0, 3600, 0);
  const sceneIds = new Set(scenes.map(x => x.id));
  // A ticker's or effect's time on the timeline (from..to seconds; 0..0 = the whole timeline).
  const span = x => {
    const from = cycle ? numf(x.from, 0, cycle, 0) : 0, to = cycle ? numf(x.to, 0, cycle, 0) : 0;
    return to && to <= from ? { from: 0, to: 0 } : { from, to: to >= cycle ? 0 : to };
  };
  // The first one is also stored the old way (text.ticker / effects): pages that only know one ticker or effect
  // change it there, so those settings win for the first one.
  const first = (list, top) => [{ ...(list[0] && typeof list[0] === "object" ? list[0] : {}), ...without(top, ["enabled", "items", "image"]) }, ...list.slice(1)];
  const tickers = (Array.isArray(tx.tickers) && tx.tickers.length ? first(tx.tickers, tk) : [tk]).slice(0, MAX_TICKERS).map(raw => {
    const t = raw && typeof raw === "object" ? raw : {};
    return {
      text: clip(t.text, 1000),
      position: pick(t.position, ["top", "bottom"], "bottom"),
      speed: pick(t.speed, ["slow", "normal", "fast"], "normal"),
      size: pick(t.size, SIZES, "m"),
      color: color(t.color, "#ffffff"),
      bg: color(t.bg, "#111827"),
      ...span(t)
    };
  });
  const fxItems = (Array.isArray(ef.items) && ef.items.length ? first(ef.items, ef) : [ef]).slice(0, MAX_EFFECTS)
    .map(raw => sanitizeEffect(raw && typeof raw === "object" ? raw : {}, d, checkImage, span));
  const blocks = (Array.isArray(tx.blocks) ? tx.blocks : []).slice(0, MAX_BLOCKS).map((raw, index) => {
    const b = raw && typeof raw === "object" ? raw : {};
    const kind = b.kind === "image" ? "image" : b.kind === "shape" ? "shape" : b.kind === "widget" ? "widget" : b.kind === "video" ? "video" : "text";
    // Pictures and widgets point to a media item (checked: it must be the client's own).
    const mediaId = (kind === "image" || kind === "widget" || kind === "video") && b.mediaId ? Number(b.mediaId) : null;
    const free = b.x !== null && b.x !== undefined && b.x !== "" && b.y !== null && b.y !== undefined && b.y !== "";
    const from = cycle ? numf(b.from, 0, cycle, 0) : 0;
    const to = cycle ? numf(b.to, 0, cycle, 0) : 0;
    return {
      kind,
      text: kind === "text" ? clip(b.text, 600) : "",
      mediaId: mediaId && Number.isInteger(mediaId) && checkImage(mediaId, kind) ? mediaId : null,
      position: pick(b.position, POSITIONS, "top"),
      // Free placement: top-left corner in % of the screen (null = use position).
      // (can be partly or mostly off the screen: the screen cuts it off)
      // (two decimals: 0.01 % is about a fifth of a TV pixel, so lining up and 1-pixel nudges stay exact)
      x: free ? num2(b.x, -300, 200, 0) : null,
      y: free ? num2(b.y, -300, 200, 0) : null,
      // Width in % of the screen (0 = as wide as the text).
      w: numf(b.w, 0, kind === "shape" || kind === "video" ? 400 : 100, kind === "image" ? 30 : kind === "shape" ? 18 : kind === "widget" ? 30 : kind === "video" ? 40 : 0),
      // Pictures stretched out of shape: their own height (in % of the screen width, like w; 0 = keep the picture's shape).
      ...(kind === "image" && Number(b.h) > 0 ? { h: numf(b.h, 0.5, 400, 0) } : {}),
      // Text stretched wider (> 1) or narrower (< 1) than its font.
      ...(kind === "text" && Number(b.sx) > 0 && Math.abs(Number(b.sx) - 1) > 0.005 ? { sx: Math.round(numf(b.sx, 0.1, 10, 1) * 1000) / 1000 } : {}),
      // Shapes, pictures and text with moved corners: [x, y] × 4 (top-left, top-right, bottom-right, bottom-left) as fractions of the box.
      ...((kind === "image" || kind === "shape" || kind === "text") && cleanQuad(b.quad) ? { quad: cleanQuad(b.quad) } : {}),
      // Pictures turned (degrees clockwise, -180..180); pictures and shapes mirrored sideways (fh) / upside down (fv).
      ...((kind === "image" || kind === "text") && Number(b.rot) ? { rot: Math.round((((Number(b.rot) % 360) + 540) % 360 - 180) * 10) / 10 } : {}),
      ...((kind === "image" || kind === "shape") && b.fh === true ? { fh: true } : {}),
      // Text on a circle: -100..100 = how much of a full circle it goes round (+ letters outside, - inside).
      ...(kind === "text" && Math.round(Number(b.curve)) ? { curve: Math.max(-100, Math.min(100, Math.round(Number(b.curve)))) } : {}),
      ...((kind === "image" || kind === "shape") && b.fv === true ? { fv: true } : {}),
      // Colour mix (gradient) for a shape's inside or a text's letters.
      ...((kind === "shape" || kind === "text") && cleanGrad(b.grad) ? { grad: cleanGrad(b.grad) } : {}),
      // Cropped picture (only with its own height, which the designer sets when cropping).
      ...(kind === "image" && Number(b.h) > 0 && cleanCrop(b.crop) ? { crop: cleanCrop(b.crop) } : {}),
      // A background made in Design → Backgrounds (a full-screen rectangle at the bottom).
      ...(kind === "shape" && b.bgl === true ? { bgl: true } : {}),
      // Widgets: their box's height (in % of the screen width, like w).
      ...(kind === "widget" ? { h: numf(b.h, 2, 100, 17) } : {}),
      // Videos: their box (h in % of the screen width, like w), how they fill it, and sound (TV only; one video at a time).
      ...(kind === "video" ? { h: numf(b.h, 2, 300, 22.5), fit: b.fit === "contain" ? "contain" : "cover", sound: !!b.sound } : {}),
      // Shapes: which one, height (in % of the screen width, like w), inside colour + see-through, border colour + thickness.
      ...(kind === "shape" ? {
        shape: pick(b.shape, SHAPE_NAMES, "square"),
        h: numf(b.h, 0.2, 400, 18),
        // Turned this many degrees (clockwise) around its middle.
        rot: (v => Math.round((((v % 360) + 540) % 360 - 180) * 10) / 10)(Number(b.rot) || 0),
        fill: color(b.fill, "#dc2626"),
        fillOpacity: num(b.fillOpacity, 0, 100, 100),
        stroke: color(b.stroke, "#ffffff"),
        sw: numf(b.sw, 0, 10, 0),
        // Depth: how far it reaches out (in % of the screen width, 0 = flat), which way (degrees, 0 = up, 90 = right),
        // and its colour ("" = a darker shade of the shape).
        dp: numf(b.dp, 0, 10, 0),
        da: num(b.da, 0, 359, 135),
        dc: color(b.dc, "")
      } : {}),
      size: pick(b.size, SIZES, "m"),
      // Font size in % of the screen width (0 = use size).
      fs: numf(b.fs, 0, 30, 0),
      // A built-in font, or one the client uploaded ("c:<font id>"; checked when the TV's config is made).
      font: CUSTOM_FONT.test(String(b.font)) ? String(b.font) : pick(b.font, FONTS, "sans"),
      align: pick(b.align, ["left", "center", "right"], ""),
      // Menu lines: name on the left, price on the right ("space"), with dots between ("dots"); "" = off.
      ...(kind === "text" && (b.cols === "space" || b.cols === "dots") ? { cols: b.cols } : {}),
      bold: !!b.bold,
      italic: !!b.italic,
      color: color(b.color, "#ffffff"),
      bg: color(b.bg, "#000000"),
      bgOpacity: num(b.bgOpacity, 0, 100, kind === "text" ? 50 : 0),
      // Shown from..to seconds into each cycle (to = 0: until the end).
      from: to && to <= from ? 0 : from,
      to: to && to <= from ? 0 : to,
      // Timeline row: blocks on the same row play one after another; where they overlap, that is the transition.
      track: num(b.track, 0, 49, Math.min(49, index)),
      // Locked group (0 = none): the timeline moves and stretches the group's bars together.
      grp: num(b.grp, 0, 999, 0),
      // Linked style (texts, 0 = none): texts with the same number share their look in the designer;
      // linkOff = this one was unlinked and keeps its own style (it can be linked back).
      link: kind === "text" ? num(b.link, 0, 999, 0) : 0,
      linkOff: kind === "text" && num(b.link, 0, 999, 0) > 0 && !!b.linkOff,
      // Contour round the letters: thickness in em of the letters' size (0 = none) and its colour.
      ol: kind === "text" ? num2(b.ol, 0, 0.2, 0) : 0,
      olc: kind === "text" ? color(b.olc, "#000000") : "#000000",
      // Scene it belongs to (0 = none), and whether it starts / ends with its scene (then the scene sets its times
      // and its entrance / exit, which is how the TV plays the transition between scenes).
      sc: sceneIds.has(Number(b.sc)) ? Number(b.sc) : 0,
      sIn: sceneIds.has(Number(b.sc)) && !!b.sIn,
      sOut: sceneIds.has(Number(b.sc)) && !!b.sOut,
      // Spacing (text): letter spacing in em and line spacing (0 = normal) for the whole text; letter spacing for
      // parts (character positions s..e) and line spacing per line (null = the text's own).
      ls: kind === "text" ? ls2(b.ls) : 0,
      lh: kind === "text" ? (v => (v && v < 0.5 ? 0.5 : v))(num2(b.lh, 0, 4, 0)) : 0,
      runs: kind === "text" && Array.isArray(b.runs) ? b.runs.slice(0, 60).map(r => ({ s: num(r && r.s, 0, 600, 0), e: num(r && r.e, 0, 600, 0), ls: ls2(r && r.ls) })).filter(r => r.e > r.s) : [],
      llh: kind === "text" && Array.isArray(b.llh) ? b.llh.slice(0, 100).map(v => (v === null || v === undefined || v === "" || !Number(v) ? null : num2(v, 0.5, 4, 1.2))) : [],
      // Thickness 100 (thin) to 900 (heavy) for the whole text (0 = bold or normal) and for parts.
      wt: kind === "text" ? (v => (v ? Math.round(Math.min(900, Math.max(100, v))) : 0))(Number(b.wt) || 0) : 0,
      wruns: kind === "text" && Array.isArray(b.wruns) ? b.wruns.slice(0, 60).map(r => ({ s: num(r && r.s, 0, 600, 0), e: num(r && r.e, 0, 600, 0), wt: num(r && r.wt, 100, 900, 400) })).filter(r => r.e > r.s) : [],
      // Colour, font and size for parts of the text (size z = times the text's own size).
      cruns: kind === "text" ? partRuns(b.cruns, r => ({ c: color(r.c, "") })).filter(r => r.c) : [],
      fruns: kind === "text" ? partRuns(b.fruns, r => ({ f: CUSTOM_FONT.test(String(r.f)) ? String(r.f) : pick(r.f, FONTS, "") })).filter(r => r.f) : [],
      // Up / down placement for parts: "top" / "middle" / "bottom" of the line, or a nudge in em (+ = higher).
      yruns: kind === "text" ? partRuns(b.yruns, r => ({ v: ["top", "middle", "bottom"].includes(r.v) ? r.v
        : (n => (Number.isFinite(n) && n ? Math.round(Math.min(2, Math.max(-2, n)) * 100) / 100 : null))(Number(r.v)) })).filter(r => r.v !== null && r.v !== 0) : [],
      zruns: kind === "text" ? partRuns(b.zruns, r => ({ z: (n => (Number.isFinite(n) && n > 0 ? Math.round(Math.min(5, Math.max(0.2, n)) * 100) / 100 : 0))(Number(r.z)) })).filter(r => r.z && r.z !== 1) : [],
      // Locked at the bottom (backgrounds): always under everything, can't be clicked or dragged in the designer.
      locked: kind !== "text" && !!b.locked,
      // Locked in place (any item): stays where it is, can't be dragged or resized in the designer (still editable).
      pin: !!b.pin,
      // Stacking: true = over the Specials panel (and over the pictures/text under it). Order among blocks = list order.
      above: !!b.above,
      enter: pick(b.enter, TRANSITIONS, "none"),
      exit: pick(b.exit, TRANSITIONS, "none"),
      // Transition length in seconds.
      td: numf(b.td, 0.2, 5, 1),
      fx: pick(b.fx, TEXT_FX, "none"),
      fxColor: color(b.fxColor, "#facc15")
    };
  }).filter(b => (b.kind === "text" ? b.text.trim() : b.kind === "shape" ? true : b.mediaId))
    .map(b => (b.locked ? Object.assign(b, { above: false }) : b))
    // Only one background locked at the bottom (the first one); any others become normal items.
    .map((b, k, all) => (b.locked && all.findIndex(x => x.locked) !== k ? Object.assign(b, { locked: false }) : b))
    .sort((a, c) => (c.locked ? 1 : 0) - (a.locked ? 1 : 0));
  return {
    video: { enabled: v.enabled !== false, region: pick(v.region, REGIONS, d.video.region) },
    // Background colour of the design (screens show only their design now). "" = none (black on the TV).
    background: /^#[0-9a-f]{6}$/i.test(String(i.background || "")) ? String(i.background) : "",
    // Holiday backgrounds: switch the background automatically between a start and an end date.
    holidays: sanitizeHolidays(i.holidays, checkImage),
    guides: sanitizeGuides(i.guides),
    specials: {
      enabled: !!sp.enabled,
      heading: clip(sp.heading !== undefined ? sp.heading : d.specials.heading, 60),
      position: pick(sp.position, SPECIAL_POSITIONS, d.specials.position),
      seconds: num(sp.seconds, 3, 120, d.specials.seconds),
      accent: color(sp.accent, d.specials.accent), bg: color(sp.bg, d.specials.bg), color: color(sp.color, d.specials.color),
      items
    },
    text: {
      enabled: !!tx.enabled,
      // Text timing repeats every `cycle` seconds (0 = every block shows all the time).
      cycle,
      blocks,
      scenes,
      // The ticker layer: on/off, and the first ticker (older TV apps show only this one, all the time).
      ticker: { enabled: !!tk.enabled, ...tickers[0] },
      // Every ticker, each with its own messages, look and time on the timeline (from..to; 0 = the whole timeline).
      tickers
    },
    // The effects layer: on/off and the first effect (older TV apps show only this one), plus every effect with its time.
    effects: { enabled: !!ef.enabled, ...fxItems[0], items: fxItems }
  };
}

/** One effect (snow, Santa, plane…) with its settings and its time on the timeline. */
function sanitizeEffect(ef, d, checkImage, span) {
  return {
      type: pick(ef.type, EFFECTS, d.effects.type),
      intensity: pick(ef.intensity, ["light", "medium", "heavy"], "medium"),
      color: color(ef.color, "#ffffff"),
      // Santa: seconds between fly-bys, and falling snow behind him.
      every: Math.min(300, Math.max(10, Math.round(Number(ef.every)) || 30)),
      snow: ef.snow === undefined ? true : !!ef.snow,
      // Fireworks: one kind of burst, or a random kind for every burst.
      shape: pick(ef.shape, FIREWORK_SHAPES, "mixed"),
      // Christmas lights: how they blink.
      pattern: pick(ef.pattern, ["twinkle", "steady", "chase", "flash"], "twinkle"),
      // Rain on the window: 1 drizzle … 5 downpour.
      rain: Math.min(5, Math.max(1, Math.round(Number(ef.rain)) || 3)),
      // Rain & wiper: seconds between wipes.
      wipe: Math.min(60, Math.max(4, Math.round(Number(ef.wipe)) || 10)),
      // Plane: the banner it pulls (text and/or a small logo picture) and its colors.
      banner: clip(ef.banner, 60),
      mediaId: ef.mediaId && Number.isInteger(Number(ef.mediaId)) && checkImage(Number(ef.mediaId)) ? Number(ef.mediaId) : null,
      bannerBg: color(ef.bannerBg, "#ffffff"),
      bannerColor: color(ef.bannerColor, "#b91c1c"),
      ...span(ef)
  };
}

/** Stored JSON -> layers (old or empty rows get the defaults). */
function parseLayers(json) {
  let raw = null;
  try { raw = JSON.parse(json || "null"); } catch (_) {}
  return sanitizeLayers(raw || defaultLayers(), () => true);
}

/** Adds each special's and image block's image (src, sha256, size) so the portal can preview it and the player can cache it. */
/** x with its picture attached as x.image (or no picture if it is gone). */
function attachImage(x, getMedia) {
  const m = x.mediaId ? getMedia(x.mediaId) : null;
  return { ...x, mediaId: m ? x.mediaId : null, image: m ? { mediaId: m.id, src: "/media/" + m.file, sha256: m.sha256, size: m.size, name: m.name } : null };
}
/** A widget block with its widget ({ type, config }) attached, or null when the widget is gone. */
function attachWidget(b, getWidget) {
  const m = b.mediaId ? getWidget(b.mediaId) : null;
  let w = null; try { w = m && JSON.parse(m.widget_json || "null"); } catch (_) {}
  return w && w.type !== "design" ? { ...b, widget: w, widgetName: m.name } : null;
}
function withImages(layers, getMedia, getWidget, getVideo) {
  const out = JSON.parse(JSON.stringify(layers));
  const attach = x => attachImage(x, getMedia);
  // The logo on the plane's banner.
  if (out.effects) { out.effects = attach(out.effects); if (Array.isArray(out.effects.items)) out.effects.items = out.effects.items.map(attach); }
  out.specials.items = out.specials.items.map(attach);
  // An image block whose picture was deleted is dropped.
  out.text.blocks = out.text.blocks.map(b => (b.kind === "image" ? attach(b) : b)).filter(b => b.kind !== "image" || b.image);
  // Videos: the file attached the same way (b.image = { src, sha256, size }), so the TV downloads it. Gone → dropped.
  if (getVideo) out.text.blocks = out.text.blocks.map(b => (b.kind === "video" ? attachImage(b, getVideo) : b)).filter(b => b.kind !== "video" || b.image);
  // Widgets (clock, weather…) placed on the design: their settings, for the preview and the TV. Gone → dropped.
  if (getWidget) out.text.blocks = out.text.blocks.map(b => (b.kind === "widget" ? attachWidget(b, getWidget) : b)).filter(Boolean);
  return out;
}

/**
 * Uploaded fonts used by the text: attached as layers.fonts [{ id, family, name, src, sha256, size }] so the TV can download
 * them. getFont(id) returns the font row if this client may use it; a font that's gone (or not theirs) falls back to Sans.
 */
function withFonts(layers, getFont) {
  const out = layers;
  const ids = new Set();
  for (const b of (out.text && out.text.blocks) || []) {
    if (b.kind !== "text") continue;
    if (CUSTOM_FONT.test(String(b.font))) ids.add(Number(String(b.font).slice(2)));
    for (const r of b.fruns || []) if (CUSTOM_FONT.test(String(r.f))) ids.add(Number(String(r.f).slice(2)));
  }
  const fonts = [];
  for (const id of ids) {
    const f = getFont(id);
    if (f) fonts.push({ id: f.id, family: "SOC " + f.id, name: f.name, src: "/media/" + f.file, sha256: f.sha256 || null, size: f.size || 0 });
  }
  const ok = new Set(fonts.map(f => "c:" + f.id));
  const gone = f => CUSTOM_FONT.test(String(f)) && !ok.has(f);
  out.text.blocks = out.text.blocks.map(b => {
    if (b.kind !== "text") return b;
    if (gone(b.font)) b = { ...b, font: "sans" };
    if ((b.fruns || []).some(r => gone(r.f))) b = { ...b, fruns: b.fruns.filter(r => !gone(r.f)) };
    return b;
  });
  if (fonts.length) out.fonts = fonts; else delete out.fonts;
  return out;
}

module.exports = { withFonts, CUSTOM_FONT, applyHolidays, sanitizeHolidays, TEXT_FX, TRANSITIONS, defaultLayers, sanitizeLayers, parseLayers, withImages, attachImage, REGIONS, POSITIONS, SIZES, EFFECTS, SPECIAL_POSITIONS, FONTS };
