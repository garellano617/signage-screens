"use strict";
// Price list: named prices a design shows with a tag like {price:ribeye}. The tags are filled in on the server when a
// TV asks for its design, so a changed price reaches the TVs at their next check-in (about 30 seconds) and the TV app
// needs nothing new. A store program (the inventory app on the store's PC) keeps prices in step with the register
// through /api/store with a store key that can only read and change this client's price list.
const crypto = require("node:crypto");
const express = require("express");
const { all, get, run, tx, now } = require("./db");

const MAX_ITEMS = 500;
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;
// {price:ribeye}. Letters are matched in any case; the key is stored in lower case.
const TAG_RE = /\{price:([A-Za-z0-9][A-Za-z0-9-]{0,29})\}/g;

class PriceError extends Error { constructor(status, msg) { super(msg); this.status = status; this.expose = true; } }
const bad = msg => new PriceError(400, msg);

const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);

/** A key made from a name: "Ground Beef 80/20" -> "ground-beef-80-20". */
function keyFrom(name) {
  const k = String(name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/, "");
  return k || "price";
}
/** A key not used yet by this client (adds -2, -3…). */
function freeKey(cid, want) {
  const base = keyFrom(want);
  let k = base;
  for (let n = 2; get("SELECT id FROM price_items WHERE customer_id = ? AND key = ?", cid, k); n++) k = (base.slice(0, 30 - String(n).length - 1) + "-" + n);
  return k;
}

/** Dollars (number or "6.99" / "$6.99") to cents; null = no price. Throws on anything else. */
function toCents(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 99999.99) throw bad("A price must be between 0 and 99999.99.");
  return Math.round(n * 100);
}

/** What the TV shows for a price: "$6.99/lb". No price yet: nothing. */
function formatPrice(p) {
  if (!p || p.cents === null || p.cents === undefined) return "";
  return (p.dollar ? "$" : "") + (p.cents / 100).toFixed(2) + (p.suffix || "");
}

const out = p => ({
  id: p.id, key: p.key, tag: "{price:" + p.key + "}", name: p.name,
  price: p.cents === null ? null : p.cents / 100, dollar: !!p.dollar, suffix: p.suffix, shows: formatPrice(p),
  linked: p.linked_code ? { code: p.linked_code, name: p.linked_name || "" } : null,
  source: p.source || "",
  changedBy: p.changed_by, updatedAt: p.updated_at
});

/** key -> shown text for one client. */
function priceMap(cid) {
  const m = new Map();
  if (cid) for (const p of all("SELECT key, cents, dollar, suffix FROM price_items WHERE customer_id = ?", cid)) m.set(p.key, formatPrice(p));
  return m;
}

/** Fills {price:key} tags in every string of obj (a TV's config), in place. Unknown keys show nothing. */
function fillPrices(obj, cid) {
  if (!obj || !cid) return obj;
  let map = null;
  const fill = s => s.replace(TAG_RE, (_, k) => {
    if (!map) map = priceMap(cid);
    return map.get(k.toLowerCase()) || "";
  });
  const walk = v => {
    if (typeof v === "string") return v.indexOf("{price:") >= 0 ? fill(v) : v;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = walk(v[i]); return v; }
    if (v && typeof v === "object") { for (const k of Object.keys(v)) v[k] = walk(v[k]); return v; }
    return v;
  };
  // Quick check first: most designs have no price tags.
  if (JSON.stringify(obj).indexOf("{price:") < 0) return obj;
  return walk(obj);
}

/** How many of this client's designs use each key. */
function usage(cid) {
  const count = new Map();
  const rows = [
    ...all("SELECT layers_json AS j FROM screens WHERE customer_id = ? AND layers_json LIKE '%{price:%'", cid),
    ...all("SELECT layers_json AS j FROM channels WHERE customer_id = ? AND layers_json LIKE '%{price:%'", cid),
    ...all("SELECT layers_json AS j FROM walls WHERE customer_id = ? AND layers_json LIKE '%{price:%'", cid),
    ...all("SELECT widget_json AS j FROM media WHERE customer_id = ? AND kind = 'widget' AND widget_json LIKE '%{price:%'", cid)
  ];
  for (const r of rows) {
    const seen = new Set();
    for (const m of String(r.j || "").matchAll(TAG_RE)) seen.add(m[1].toLowerCase());
    seen.forEach(k => count.set(k, (count.get(k) || 0) + 1));
  }
  return count;
}

function listPrices(cid) {
  const used = usage(cid);
  return all("SELECT * FROM price_items WHERE customer_id = ? ORDER BY name COLLATE NOCASE, key", cid)
    .map(p => ({ ...out(p), usedIn: used.get(p.key) || 0 }));
}

function readFields(b, old) {
  const name = b.name !== undefined ? clip(b.name, 80) : old ? old.name : "";
  if (!name) throw bad("Give the price a name, like Ribeye.");
  const suffix = b.suffix !== undefined ? clip(b.suffix, 10) : old ? old.suffix : "";
  const dollar = b.dollar !== undefined ? (b.dollar ? 1 : 0) : old ? old.dollar : 1;
  const cents = b.price !== undefined ? toCents(b.price) : old ? old.cents : null;
  return { name, suffix, dollar, cents };
}

function createPrice(cid, b, by) {
  if (get("SELECT COUNT(*) AS n FROM price_items WHERE customer_id = ?", cid).n >= MAX_ITEMS) throw bad("The price list is full (" + MAX_ITEMS + " prices).");
  const f = readFields(b || {});
  let key;
  if (b.key !== undefined && String(b.key).trim()) {
    key = String(b.key).trim().toLowerCase();
    if (!KEY_RE.test(key)) throw bad("The tag can only have letters, numbers and dashes (up to 30), like ribeye or ground-beef.");
    if (get("SELECT id FROM price_items WHERE customer_id = ? AND key = ?", cid, key)) throw bad("There's already a price with the tag " + key + ".");
  } else key = freeKey(cid, f.name);
  const r = run(`INSERT INTO price_items (customer_id, key, name, cents, dollar, suffix, changed_by, updated_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, cid, key, f.name, f.cents, f.dollar, f.suffix, by || "", now(), now());
  return out(get("SELECT * FROM price_items WHERE id = ?", r.lastInsertRowid));
}

function loadPrice(cid, id) {
  const p = get("SELECT * FROM price_items WHERE id = ?" + (cid ? " AND customer_id = ?" : ""), ...(cid ? [id, cid] : [id]));
  if (!p) throw new PriceError(404, "Price not found.");
  return p;
}

function updatePrice(cid, id, b, by) {
  const p = loadPrice(cid, id);
  const f = readFields(b || {}, p);
  let key = p.key;
  if (b.key !== undefined && String(b.key).trim().toLowerCase() !== p.key) {
    key = String(b.key).trim().toLowerCase();
    if (!KEY_RE.test(key)) throw bad("The tag can only have letters, numbers and dashes (up to 30), like ribeye or ground-beef.");
    if (get("SELECT id FROM price_items WHERE customer_id = ? AND key = ? AND id <> ?", p.customer_id, key, p.id)) throw bad("There's already a price with the tag " + key + ".");
  }
  const unlink = b.unlink === true;
  run(`UPDATE price_items SET key = ?, name = ?, cents = ?, dollar = ?, suffix = ?, changed_by = ?, updated_at = ?,
       linked_code = CASE WHEN ? THEN NULL ELSE linked_code END, linked_name = CASE WHEN ? THEN NULL ELSE linked_name END WHERE id = ?`,
    key, f.name, f.cents, f.dollar, f.suffix, by || "", now(), unlink ? 1 : 0, unlink ? 1 : 0, p.id);
  return out(loadPrice(null, p.id));
}

function deletePrice(cid, id) {
  const p = loadPrice(cid, id);
  run("DELETE FROM price_items WHERE id = ?", p.id);
}

// ---------- import from a file (a menu exported from another register program, like Shift4 Dine) ----------
const SOURCES = ["Shift4 Dine", "Acadia POS", "Other file"];
const MAX_ROWS = 3000;
const norm = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
/** "$1,234.50" / "12.99" / 12.99 -> cents; anything else (empty, words, negative) -> null. */
function looseCents(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 && v <= 99999.99 ? Math.round(v * 100) : null;
  const t = String(v == null ? "" : v).replace(/[$\s]/g, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(",", ".");
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= 99999.99 ? Math.round(n * 100) : null;
}

/**
 * Prices from a file: { source, rows: [{ name, price, code }], addNew, preview }.
 * Each row finds its price by the item number from the same program, else by name (that program's prices, then ones
 * typed here that aren't linked to a register). With addNew, the rest become new prices. preview: nothing is saved,
 * only what would happen comes back.
 */
function importPrices(cid, b, by) {
  b = b || {};
  const source = SOURCES.includes(b.source) ? b.source : null;
  if (!source) throw bad("Pick where the prices come from.");
  const rows = Array.isArray(b.rows) ? b.rows : null;
  if (!rows || !rows.length) throw bad("The file has no rows to import.");
  if (rows.length > MAX_ROWS) throw bad("The file has too many rows (" + MAX_ROWS + " at most).");
  const preview = b.preview !== false, addNew = b.addNew !== false;
  const result = { preview, source, changed: [], added: [], same: 0, skipped: [], full: 0, headings: 0 };
  const run1 = () => {
    const mine = all("SELECT * FROM price_items WHERE customer_id = ?", cid);
    const byCode = new Map(), byName = new Map(), typedByName = new Map();
    for (const p of mine) {
      if (p.source === source && p.linked_code) byCode.set(p.linked_code, p);
      if (p.source === source) byName.set(norm(p.name), p);
      else if (!p.source && !p.linked_code && !typedByName.has(norm(p.name))) typedByName.set(norm(p.name), p);
    }
    let count = mine.length;
    const seen = new Set();
    rows.forEach((r, i) => {
      const name = clip(String((r && r.name) || "").replace(/\s+/g, " "), 80), code = clip(r && r.code, 40) || null, line = i + 1;
      const noPrice = r == null || r.price == null || String(r.price).trim() === "";
      // A row with neither a name nor a price is a heading (like a department name in Shift4 Dine's export) or blank.
      if (!name && noPrice) { result.headings++; return; }
      if (!name) { result.skipped.push({ line, name: code || "", why: "no name" }); return; }
      const cents = looseCents(r.price);
      if (cents === null) { result.skipped.push({ line, name, why: "no price" }); return; }
      // $0 items are the register's open / placeholder buttons (Open Food, Open Beer…), not prices to show.
      if (cents === 0) { result.skipped.push({ line, name, why: "price is 0" }); return; }
      const id = code ? "c:" + code : "n:" + norm(name);
      if (seen.has(id)) { result.skipped.push({ line, name, why: "listed twice" }); return; }
      seen.add(id);
      const p = (code && byCode.get(code)) || byName.get(norm(name)) || typedByName.get(norm(name));
      if (p) {
        const relink = p.source !== source || (code && p.linked_code !== code);
        if (p.cents === cents && !relink) { result.same++; return; }
        if (p.cents !== cents) result.changed.push({ name: p.name, from: formatPrice(p), to: formatPrice({ ...p, cents }) });
        else result.same++;
        if (!preview) run("UPDATE price_items SET cents = ?, source = ?, linked_code = ?, linked_name = ?, changed_by = ?, updated_at = ? WHERE id = ?",
          cents, source, code || p.linked_code, code ? name : p.linked_name, by || "", now(), p.id);
        // Taken by this row: another row with the same name can't take it too.
        byName.delete(norm(p.name)); typedByName.delete(norm(p.name));
        return;
      }
      if (!addNew) { result.skipped.push({ line, name, why: "not on the price list" }); return; }
      if (count >= MAX_ITEMS) { result.full++; return; }
      count++;
      result.added.push({ name, shows: formatPrice({ cents, dollar: 1, suffix: "" }) });
      if (!preview) {
        const key = freeKey(cid, name);
        run(`INSERT INTO price_items (customer_id, key, name, cents, dollar, suffix, source, linked_code, linked_name, changed_by, updated_at, created_at)
             VALUES (?, ?, ?, ?, 1, '', ?, ?, ?, ?, ?, ?)`, cid, key, name, cents, source, code, code ? name : null, by || "", now(), now());
      }
    });
  };
  if (preview) run1(); else tx(run1);
  // Long lists: the counts are exact, the lists show the first ones.
  result.counts = { changed: result.changed.length, added: result.added.length, same: result.same, skipped: result.skipped.length, full: result.full, headings: result.headings };
  for (const k of ["changed", "added", "skipped"]) result[k] = result[k].slice(0, 300);
  return result;
}

// ---------- store keys ----------
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const keyOut = k => ({ id: k.id, name: k.name, hint: k.hint, createdAt: k.created_at, lastUsedAt: k.last_used_at, lastIp: k.last_ip });

function listKeys(cid) { return all("SELECT * FROM price_keys WHERE customer_id = ? ORDER BY id", cid).map(keyOut); }

/** A new store key. The key itself is shown once; only its fingerprint is kept. */
function createKey(cid, name) {
  name = clip(name, 60) || "Store PC";
  if (get("SELECT COUNT(*) AS n FROM price_keys WHERE customer_id = ?", cid).n >= 20) throw bad("This client already has 20 store keys. Delete one first.");
  const key = "sgp_" + crypto.randomBytes(24).toString("base64url");
  const r = run("INSERT INTO price_keys (customer_id, name, key_hash, hint, created_at) VALUES (?, ?, ?, ?, ?)", cid, name, sha(key), key.slice(-4), now());
  return { ...keyOut(get("SELECT * FROM price_keys WHERE id = ?", r.lastInsertRowid)), key };
}

function deleteKey(cid, id) {
  const r = run("DELETE FROM price_keys WHERE id = ? AND customer_id = ?", id, cid);
  if (!r.changes) throw new PriceError(404, "Store key not found.");
}

// ---------- the store program's address (/api/store) ----------
const storeRouter = express.Router();
storeRouter.use(express.json({ limit: "256kb" }));

// A few wrong keys per address, and a request limit per key.
const misses = new Map(), hits = new Map();
storeRouter.use((req, res, next) => {
  const ip = req.ip || "?", t = now();
  const miss = misses.get(ip);
  if (miss && miss.n >= 20 && miss.until > t) return res.status(429).json({ error: "Too many wrong store keys. Try again later." });
  const m = /^Bearer\s+(sgp_[\w-]{20,60})$/.exec(req.get("authorization") || "");
  const row = m && get("SELECT k.*, c.name AS customer_name, c.active FROM price_keys k JOIN customers c ON c.id = k.customer_id WHERE k.key_hash = ?", sha(m[1]));
  if (!row) {
    misses.set(ip, { n: miss && miss.until > t ? miss.n + 1 : 1, until: t + 15 * 60e3 });
    if (misses.size > 5000) misses.clear();
    return res.status(401).json({ error: "That store key isn't valid. Make a new one on the Prices page of the signage portal." });
  }
  if (!row.active) return res.status(403).json({ error: "This signage account is paused." });
  const list = (hits.get(row.id) || []).filter(x => t - x < 60e3);
  if (list.length >= 60) return res.status(429).json({ error: "Too many requests. Try again in a minute." });
  list.push(t); hits.set(row.id, list);
  if (hits.size > 5000) hits.clear();
  if (!row.last_used_at || t - row.last_used_at > 60e3 || row.last_ip !== ip) run("UPDATE price_keys SET last_used_at = ?, last_ip = ? WHERE id = ?", t, ip, row.id);
  req.priceKey = row;
  next();
});

storeRouter.get("/prices", (req, res) => {
  res.json({ customer: req.priceKey.customer_name, keyName: req.priceKey.name, prices: listPrices(req.priceKey.customer_id) });
});

/** A new price from the store program (named after a register item). */
storeRouter.post("/prices/new", (req, res) => {
  const b = req.body || {};
  const p = createPrice(req.priceKey.customer_id, { name: b.name, key: b.key, price: b.price, suffix: b.suffix, dollar: b.dollar }, "Store: " + req.priceKey.name);
  res.status(201).json(p);
});

/**
 * Several new prices at once, each linked to its register item: { prices: [{ name, price, suffix, item: { code, name } }] }.
 * One request for the whole batch (up to 100), so adding many items does not run into the request limit.
 * Each one is made on its own: a bad one is listed in failed, the others still go in.
 */
const MAX_BATCH = 100;
storeRouter.post("/prices/new-many", (req, res) => {
  const cid = req.priceKey.customer_id, by = "Store: " + req.priceKey.name;
  const list = Array.isArray(req.body && req.body.prices) ? req.body.prices : null;
  if (!list || !list.length) throw bad("Send { prices: [...] }.");
  if (list.length > MAX_BATCH) throw bad("Too many new prices in one request (max " + MAX_BATCH + ").");
  const created = [], failed = [];
  tx(() => {
    for (const x of list) {
      const b = x && typeof x === "object" ? x : {};
      try {
        const p = createPrice(cid, { name: b.name, price: b.price, suffix: b.suffix, dollar: b.dollar }, by);
        const code = b.item && typeof b.item === "object" ? clip(b.item.code, 40) || null : null;
        if (code) run("UPDATE price_items SET linked_code = ?, linked_name = ? WHERE id = ?", code, clip(b.item.name, 80) || null, p.id);
        created.push({ ...out(get("SELECT * FROM price_items WHERE id = ?", p.id)), code });
      } catch (e) {
        if (!(e instanceof PriceError)) throw e;
        failed.push({ name: clip(b.name, 80), code: b.item && clip(b.item.code, 40), error: e.message });
      }
    }
  });
  res.status(201).json({ created, failed });
});

/**
 * Prices from the register: { prices: [{ key, price, item: { code, name } | null }] }. item null takes the link off.
 * Only what changed is written. Unknown keys are listed back (the price was deleted in the portal).
 */
storeRouter.post("/prices", (req, res) => {
  const cid = req.priceKey.customer_id, by = "Store: " + req.priceKey.name;
  const list = Array.isArray(req.body && req.body.prices) ? req.body.prices : null;
  if (!list) throw bad("Send { prices: [...] }.");
  if (list.length > MAX_ITEMS) throw bad("Too many prices in one request (max " + MAX_ITEMS + ").");
  const result = { updated: 0, unchanged: 0, unknown: [] };
  tx(() => {
    for (const x of list) {
      const key = String((x && x.key) || "").trim().toLowerCase();
      const p = KEY_RE.test(key) && get("SELECT * FROM price_items WHERE customer_id = ? AND key = ?", cid, key);
      if (!p) { result.unknown.push(key.slice(0, 30)); continue; }
      const cents = x.price === undefined ? p.cents : toCents(x.price);
      let code = p.linked_code, name = p.linked_name;
      if (x.item === null) { code = null; name = null; }
      else if (x.item && typeof x.item === "object") { code = clip(x.item.code, 40) || null; name = code ? clip(x.item.name, 80) : null; }
      if (cents === p.cents && code === p.linked_code && name === p.linked_name) { result.unchanged++; continue; }
      run("UPDATE price_items SET cents = ?, linked_code = ?, linked_name = ?, changed_by = ?, updated_at = ? WHERE id = ?", cents, code, name, by, now(), p.id);
      result.updated++;
    }
  });
  res.json(result);
});

storeRouter.use((req, res) => res.status(404).json({ error: "Not found." }));
// eslint-disable-next-line no-unused-vars
storeRouter.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON." });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Something went wrong on the server." : err.message });
});

module.exports = { importPrices, SOURCES, looseCents, fillPrices, formatPrice, listPrices, createPrice, updatePrice, deletePrice, listKeys, createKey, deleteKey, storeRouter, keyFrom, PriceError };
