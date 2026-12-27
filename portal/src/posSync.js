// Register connections: the portal reads a client's prices straight from their register program's API
// (Acadia POS for now) every few minutes. Only reads: it never creates or changes anything in the register.
// The client's API key is kept encrypted (AES-256-GCM, master secret in the POS_LINK_SECRET environment variable)
// and is never sent back to the browser, only its last 4 characters.
"use strict";
const crypto = require("node:crypto");
const { all, get, run, now } = require("./db");
const prices = require("./prices");

const SYNC_EVERY = 5 * 60e3;
const PAGE = 100, MAX_PAGES = 30; // 3000 items at most, the same as a file import
const bad = (msg, status = 400) => new prices.PriceError(status, msg);

// ---------- the encrypted key ----------
const secret = () => String(process.env.POS_LINK_SECRET || "");
const ready = () => secret().length >= 16;
const masterKey = () => crypto.createHash("sha256").update("pos-link:" + secret()).digest();
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString("base64")).join(".");
}
function unseal(box) {
  const [iv, tag, enc] = String(box).split(".").map(s => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", masterKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

// ---------- Acadia POS ----------
const ACADIA_HOST = "manage.acadiapos.com";
// Only Acadia's own sites: the portal must never be pointed at another address.
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.acadiapos\.com$/;
function cleanHost(v) {
  const h = String(v || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") || ACADIA_HOST;
  if (!HOST_RE.test(h)) throw bad("The Acadia address must end in acadiapos.com (normally " + ACADIA_HOST + ").");
  return h;
}
function cleanToken(v) {
  const t = String(v || "").trim();
  if (!t) throw bad("Paste the API key from Acadia.");
  if (t.length > 200 || !/^[\x21-\x7e]+$/.test(t)) throw bad("That doesn't look like an Acadia API key.");
  return t;
}

let fetchImpl = (...a) => fetch(...a); // tests swap this out
/** Every item in the store's Acadia catalog: [{ name, price, code }]. Throws a plain-language error. */
async function acadiaItems(host, token) {
  const rows = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = "https://" + host + "/api/v2/items?" + new URLSearchParams({ token, limit: String(PAGE), offset: String(offset) });
    let res, body;
    try {
      res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20e3), redirect: "error" });
      body = await res.json();
    } catch (e) {
      throw bad(res ? "Acadia sent back something unexpected (status " + res.status + "). Try again later." : "Couldn't reach Acadia. Check the address, or try again later.", 502);
    }
    if (!body || body.result === "error" || !Array.isArray(body.data)) {
      const why = String((body && (body.error || body.message)) || "");
      if (/not allowed|permission|token|unauthor|forbidden|invalid/i.test(why) || res.status === 401 || res.status === 403)
        throw bad("Acadia didn't accept the key. Make sure it's copied whole and its Permission is \"Products only\" (or Full access).", 400);
      throw bad("Acadia answered with an error" + (why ? ": " + why.slice(0, 120) : "") + ".", 502);
    }
    for (const it of body.data) {
      if (!it || it.id == null) continue;
      rows.push({ name: it.name, price: it.default_price == null ? "" : it.default_price, code: String(it.id) });
    }
    const next = body.paging && body.paging.next_offset;
    if (next == null || !body.data.length || Number(next) <= offset) return rows;
    offset = Number(next);
  }
  return rows; // stop at MAX_PAGES: importPrices takes 3000 rows at most
}

// ---------- links ----------
const SOURCE = "Acadia POS";
const linkOut = l => l && ({
  id: l.id, source: l.source, host: l.host, hint: l.token_hint, addNew: !!l.add_new, enabled: !!l.enabled,
  lastSyncAt: l.last_sync_at, lastOkAt: l.last_ok_at, lastError: l.last_error || "",
  lastCounts: l.last_counts ? JSON.parse(l.last_counts) : null, createdAt: l.created_at, createdBy: l.created_by
});
const loadLink = cid => get("SELECT * FROM pos_links WHERE customer_id = ? AND source = ?", cid, SOURCE);
function listLinks(cid) { return { ready: ready(), links: all("SELECT * FROM pos_links WHERE customer_id = ? ORDER BY id", cid).map(linkOut) }; }

/** Try a key without saving it: reads Acadia and shows what an import would do. */
async function previewLink(cid, b) {
  b = b || {};
  const host = cleanHost(b.host);
  const old = loadLink(cid);
  const token = b.token ? cleanToken(b.token) : old && ready() ? unseal(old.token_enc) : cleanToken("");
  const rows = await acadiaItems(host, token);
  if (!rows.length) throw bad("Acadia sent back no items for this key.");
  const r = prices.importPrices(cid, { source: SOURCE, rows, addNew: b.addNew !== false, preview: true });
  r.items = rows.length;
  return r;
}

/** Save the connection (encrypted key) and bring the prices in now. */
async function saveLink(cid, b, by) {
  if (!ready()) throw bad("Register connections aren't switched on for this portal yet (the server needs its POS_LINK_SECRET setting).", 503);
  b = b || {};
  const host = cleanHost(b.host), addNew = b.addNew !== false ? 1 : 0;
  const old = loadLink(cid);
  const token = b.token ? cleanToken(b.token) : old ? unseal(old.token_enc) : cleanToken("");
  const rows = await acadiaItems(host, token); // the key must work before it's kept
  if (!rows.length) throw bad("Acadia sent back no items for this key.");
  if (old) run("UPDATE pos_links SET host = ?, token_enc = ?, token_hint = ?, add_new = ?, enabled = 1 WHERE id = ?", host, seal(token), token.slice(-4), addNew, old.id);
  else run(`INSERT INTO pos_links (customer_id, source, host, token_enc, token_hint, add_new, enabled, created_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`, cid, SOURCE, host, seal(token), token.slice(-4), addNew, now(), by || "");
  const link = loadLink(cid);
  const r = applyRows(link, rows);
  return { link: linkOut(loadLink(cid)), result: r };
}

function setEnabled(cid, on) {
  const l = loadLink(cid);
  if (!l) throw bad("There's no Acadia connection.", 404);
  run("UPDATE pos_links SET enabled = ? WHERE id = ?", on ? 1 : 0, l.id);
  return linkOut(loadLink(cid));
}
function deleteLink(cid) {
  const l = loadLink(cid);
  if (!l) throw bad("There's no Acadia connection.", 404);
  run("DELETE FROM pos_links WHERE id = ?", l.id); // the key goes with it; the prices stay on the list
}

function applyRows(link, rows) {
  const r = prices.importPrices(link.customer_id, { source: link.source, rows, addNew: !!link.add_new, preview: false }, "Acadia POS");
  run("UPDATE pos_links SET last_sync_at = ?, last_ok_at = ?, last_error = '', last_counts = ? WHERE id = ?", now(), now(), JSON.stringify(r.counts), link.id);
  return r;
}
async function syncLink(link) {
  try {
    if (!ready()) throw bad("The server's POS_LINK_SECRET setting is missing.");
    const rows = await acadiaItems(link.host, unseal(link.token_enc));
    return applyRows(link, rows);
  } catch (e) {
    const msg = e instanceof prices.PriceError ? e.message : "The saved key couldn't be read. Connect again with the key.";
    run("UPDATE pos_links SET last_sync_at = ?, last_error = ? WHERE id = ?", now(), msg.slice(0, 300), link.id);
    return null;
  }
}
/** "Update now" from the Prices page. */
async function syncNow(cid) {
  const l = loadLink(cid);
  if (!l) throw bad("There's no Acadia connection.", 404);
  const r = await syncLink(l);
  return { link: linkOut(loadLink(cid)), result: r };
}

let running = false;
async function syncAll() {
  if (running || !ready()) return;
  running = true;
  try { for (const l of all("SELECT * FROM pos_links WHERE enabled = 1 ORDER BY id")) await syncLink(l); }
  finally { running = false; }
}
function start() { setInterval(() => syncAll().catch(() => {}), SYNC_EVERY).unref(); setTimeout(() => syncAll().catch(() => {}), 30e3).unref(); }

module.exports = { listLinks, previewLink, saveLink, setEnabled, deleteLink, syncNow, syncAll, start, acadiaItems, seal, unseal, cleanHost,
  _setFetch: f => { fetchImpl = f; } };
