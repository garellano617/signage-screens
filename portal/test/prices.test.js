"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "signage-prices-"));
process.env.ADMIN_EMAIL = "admin@test.local";
process.env.ADMIN_PASSWORD = "admin-pass-123";

const { createApp } = require("../src/server");
const { ensureAdmin } = require("../src/auth");
const prices = require("../src/prices");

let base, server, cookie = "", scopeId = null;

async function call(method, url, body, headers = {}) {
  const opt = { method, headers: { ...headers } };
  if (cookie && !headers.authorization) opt.headers.cookie = cookie;
  if (scopeId && !headers.authorization) opt.headers["x-customer-id"] = String(scopeId);
  if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
  const res = await fetch(base + url, opt);
  const sc = res.headers.get("set-cookie");
  if (sc && sc.startsWith("sid=")) cookie = sc.split(";")[0];
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch (_) { json = text; }
  return { status: res.status, body: json };
}

test.before(async () => {
  ensureAdmin();
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => { server.close(); });

test("formatting and keys", () => {
  assert.equal(prices.formatPrice({ cents: 699, dollar: 1, suffix: "/lb" }), "$6.99/lb");
  assert.equal(prices.formatPrice({ cents: 1000, dollar: 0, suffix: "" }), "10.00");
  assert.equal(prices.formatPrice({ cents: null, dollar: 1, suffix: "/lb" }), "");
  assert.equal(prices.keyFrom("Ground Beef 80/20"), "ground-beef-80-20");
  assert.equal(prices.keyFrom("Carne Asada Ñ"), "carne-asada-n");
  assert.equal(prices.keyFrom("!!!"), "price");
});

test("price list, store key, store program and TVs", async () => {
  assert.equal((await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" })).status, 200);
  const a = await call("POST", "/api/customers", { name: "Meat Market", screenLimit: 2 });
  const b = await call("POST", "/api/customers", { name: "Other Store", screenLimit: 2 });
  scopeId = a.body.id;

  // Prices in the portal.
  const rib = await call("POST", "/api/prices", { name: "Ribeye", price: "12.99", suffix: "/lb" });
  assert.equal(rib.status, 201, JSON.stringify(rib.body));
  assert.equal(rib.body.key, "ribeye");
  assert.equal(rib.body.tag, "{price:ribeye}");
  assert.equal(rib.body.shows, "$12.99/lb");
  const rib2 = await call("POST", "/api/prices", { name: "Ribeye" });
  assert.equal(rib2.body.key, "ribeye-2", "same name gets a free tag");
  assert.equal(rib2.body.shows, "", "no price yet shows nothing");
  assert.equal((await call("POST", "/api/prices", { name: "X", key: "ribeye" })).status, 400, "tag already used");
  assert.equal((await call("POST", "/api/prices", { name: "X", key: "bad tag!" })).status, 400);
  assert.equal((await call("POST", "/api/prices", { name: "X", price: -1 })).status, 400);
  assert.equal((await call("POST", "/api/prices", { name: "" })).status, 400);
  const ed = await call("PATCH", "/api/prices/" + rib2.body.id, { name: "Chicken thighs", key: "thighs", price: 2.49, suffix: "/lb" });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal(ed.body.key, "thighs");

  // Another client can't see or change them.
  scopeId = b.body.id;
  assert.equal((await call("GET", "/api/prices")).body.prices.length, 0);
  assert.equal((await call("PATCH", "/api/prices/" + rib.body.id, { price: 1 })).status, 404);
  assert.equal((await call("DELETE", "/api/prices/" + rib.body.id)).status, 404);
  scopeId = a.body.id;

  // A TV with a design using the tags (text, special, ticker).
  const reg = await call("POST", "/api/player/register", { deviceId: "android-prices01", model: "TV", appVersion: "1.0" });
  const tv = { authorization: "Bearer " + reg.body.token };
  const paired = await call("POST", "/api/screens/pair", { code: reg.body.pairingCode, name: "Meat case" });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  const put = await call("PUT", "/api/screens/" + paired.body.id + "/layers", {
    text: { enabled: true, ticker: { enabled: true, text: "Thighs only {price:THIGHS} today" },
      blocks: [{ kind: "text", text: "Ribeye {price:ribeye}\nGone {price:nothing}" }] },
    specials: { enabled: true, items: [{ title: "Ribeye", price: "{price:ribeye}" }] }
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  let cfg = (await call("GET", "/api/player/config", undefined, tv)).body;
  assert.equal(cfg.layers.text.blocks[0].text, "Ribeye $12.99/lb\nGone ");
  assert.equal(cfg.layers.specials.items[0].price, "$12.99/lb");
  assert.match(JSON.stringify(cfg.layers.text), /Thighs only \$2\.49\/lb today/);
  const v1 = cfg.version;

  // The portal shows where each price is used; the saved design keeps the tags.
  let list = (await call("GET", "/api/prices")).body;
  assert.equal(list.prices.find(p => p.key === "ribeye").usedIn, 1);
  assert.equal(list.keys.length, 0);

  // Store key (admin only); shown once.
  const k = await call("POST", "/api/price-keys", { name: "Office PC" });
  assert.equal(k.status, 201);
  assert.match(k.body.key, /^sgp_[\w-]{30,}$/);
  list = (await call("GET", "/api/prices")).body;
  assert.equal(list.keys.length, 1);
  assert.equal(list.keys[0].key, undefined, "the key itself isn't shown again");
  const store = { authorization: "Bearer " + k.body.key };

  // The store program.
  assert.equal((await call("GET", "/api/store/prices", undefined, { authorization: "Bearer sgp_wrongwrongwrongwrongwrongwrong" })).status, 401);
  assert.equal((await call("GET", "/api/store/prices")).status, 401, "no key");
  const sl = await call("GET", "/api/store/prices", undefined, store);
  assert.equal(sl.status, 200);
  assert.equal(sl.body.customer, "Meat Market");
  assert.equal(sl.body.prices.length, 2);
  const up = await call("POST", "/api/store/prices", { prices: [
    { key: "ribeye", price: 13.49, item: { code: "200123", name: "RIBEYE STEAK" } },
    { key: "thighs", price: 2.49 },
    { key: "gone", price: 1 }] }, store);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.deepEqual(up.body, { updated: 1, unchanged: 1, unknown: ["gone"] });
  assert.equal((await call("POST", "/api/store/prices", { prices: [{ key: "ribeye", price: "abc" }] }, store)).status, 400);
  cfg = (await call("GET", "/api/player/config", undefined, tv)).body;
  assert.equal(cfg.layers.text.blocks[0].text, "Ribeye $13.49/lb\nGone ");
  assert.notEqual(cfg.version, v1, "a new price changes the TV's version, so it reloads");
  const hb = (await call("POST", "/api/player/heartbeat", {}, tv)).body;
  assert.equal(hb.configVersion, cfg.version);
  list = (await call("GET", "/api/prices")).body;
  const r = list.prices.find(p => p.key === "ribeye");
  assert.deepEqual(r.linked, { code: "200123", name: "RIBEYE STEAK" });
  assert.equal(r.changedBy, "Store: Office PC");
  assert.ok(list.keys[0].lastUsedAt);

  // New price from the store program, then taking a link off.
  const nw = await call("POST", "/api/store/prices/new", { name: "Pork Chops", price: 3.99, suffix: "/lb" }, store);
  assert.equal(nw.status, 201);
  assert.equal(nw.body.key, "pork-chops");
  // Many new prices in one request, each linked; a bad one is listed and the rest still go in.
  const many = Array.from({ length: 70 }, (_, i) => ({ name: "Cut " + i, price: 1 + i / 100, suffix: "/lb", item: { code: "2001" + String(i).padStart(2, "0"), name: "CUT " + i } }));
  many.push({ name: "Bad Price", price: "abc", item: { code: "299999", name: "BAD" } }, { name: "Pork Chops", price: 2.5, item: { code: "200555", name: "PORK CHOPS" } });
  const nm = await call("POST", "/api/store/prices/new-many", { prices: many }, store);
  assert.equal(nm.status, 201, JSON.stringify(nm.body));
  assert.equal(nm.body.created.length, 71, "70 cuts and a second Pork Chops in one request (more than the 60 a minute limit)");
  assert.deepEqual(nm.body.failed.map(f => f.name), ["Bad Price"]);
  assert.equal(nm.body.created.find(p => p.code === "200555").key, "pork-chops-2", "a taken tag gets -2");
  list = (await call("GET", "/api/prices")).body;
  assert.deepEqual(list.prices.find(p => p.key === "cut-5").linked, { code: "200105", name: "CUT 5" });
  assert.equal(list.prices.find(p => p.key === "cut-5").shows, "$1.05/lb");
  assert.equal((await call("POST", "/api/store/prices/new-many", { prices: Array(101).fill({ name: "x" }) }, store)).status, 400);
  assert.equal((await call("POST", "/api/store/prices/new-many", { prices: [] }, store)).status, 400);

  await call("POST", "/api/store/prices", { prices: [{ key: "ribeye", item: null }] }, store);
  list = (await call("GET", "/api/prices")).body;
  assert.equal(list.prices.find(p => p.key === "ribeye").linked, null);
  assert.equal(list.prices.find(p => p.key === "ribeye").price, 13.49, "unlinking keeps the price");

  // The key only reaches its own client's prices: other clients' TVs aren't touched.
  scopeId = b.body.id;
  await call("POST", "/api/prices", { name: "Ribeye", price: 1 });
  scopeId = a.body.id;
  cfg = (await call("GET", "/api/player/config", undefined, tv)).body;
  assert.equal(cfg.layers.text.blocks[0].text, "Ribeye $13.49/lb\nGone ");

  // Deleting the key stops it.
  assert.equal((await call("DELETE", "/api/price-keys/" + k.body.id)).status, 200);
  assert.equal((await call("GET", "/api/store/prices", undefined, store)).status, 401);

  // Deleting a price: the TV shows nothing there.
  assert.equal((await call("DELETE", "/api/prices/" + rib.body.id)).status, 200);
  cfg = (await call("GET", "/api/player/config", undefined, tv)).body;
  assert.equal(cfg.layers.text.blocks[0].text, "Ribeye \nGone ");
});

test("import prices from a file (Shift4 Dine): preview, match by item number / name, add new, skip bad rows", async () => {
  assert.equal(prices.looseCents("$1,234.50"), 123450);
  assert.equal(prices.looseCents("12,99"), 1299);
  assert.equal(prices.looseCents(" 7 "), 700);
  assert.equal(prices.looseCents("abc"), null);
  assert.equal(prices.looseCents("-2"), null);
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const c = (await call("POST", "/api/customers", { name: "Import Grill", billing: false })).body;
  scopeId = c.id;
  // A price typed by hand (adopted by name) and one linked to the PCA register (left alone).
  const typed = (await call("POST", "/api/prices", { name: "Burger", price: "9.00" })).body;
  const pca = (await call("POST", "/api/prices", { name: "Fries", price: "3.00" })).body;
  const { run } = require("../src/db");
  run("UPDATE price_items SET linked_code = 'R1', linked_name = 'Fries' WHERE id = ?", pca.id);
  const rows = [
    { name: "burger", price: "$9.50", code: "S100" },
    { name: "Fries", price: "4.00", code: "S200" },
    { name: "Shake", price: "5", code: "S300" },
    { name: "Soda", price: "", code: "S400" },
    { name: "", price: "2", code: "" },
    { name: "Shake", price: "5", code: "S300" },
    { name: "", price: "", code: "" },
    { name: "Open  Food", price: "0", code: "" }
  ];
  let r = await call("POST", "/api/prices/import", { source: "Shift4 Dine", rows, preview: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.counts, { changed: 1, added: 2, same: 0, skipped: 4, full: 0, headings: 1 });
  assert.equal(r.body.changed[0].to, "$9.50");
  let list = (await call("GET", "/api/prices")).body.prices;
  assert.equal(list.find(p => p.id === typed.id).price, 9, "preview saves nothing");
  r = await call("POST", "/api/prices/import", { source: "Shift4 Dine", rows, preview: false });
  assert.deepEqual(r.body.counts, { changed: 1, added: 2, same: 0, skipped: 4, full: 0, headings: 1 });
  list = (await call("GET", "/api/prices")).body.prices;
  const burger = list.find(p => p.id === typed.id);
  assert.equal(burger.price, 9.5); assert.equal(burger.source, "Shift4 Dine"); assert.equal(burger.linked.code, "S100");
  assert.equal(list.find(p => p.id === pca.id).price, 3, "a register-linked PCA price isn't taken by the file");
  const fries2 = list.find(p => p.source === "Shift4 Dine" && p.name === "Fries");
  assert.ok(fries2 && fries2.price === 4 && fries2.key !== pca.key, "the file's Fries is its own price");
  // Again with a renamed item: found by item number; the same file twice changes nothing.
  r = await call("POST", "/api/prices/import", { source: "Shift4 Dine", rows: [{ name: "Big Shake", price: "5.25", code: "S300" }], preview: false });
  assert.deepEqual(r.body.counts, { changed: 1, added: 0, same: 0, skipped: 0, full: 0, headings: 0 });
  r = await call("POST", "/api/prices/import", { source: "Shift4 Dine", rows, preview: true, addNew: false });
  assert.equal(r.body.counts.added, 0);
  assert.equal(r.body.counts.same, 2);
  // Bad requests
  assert.equal((await call("POST", "/api/prices/import", { source: "Nope", rows })).status, 400);
  assert.equal((await call("POST", "/api/prices/import", { source: "Shift4 Dine", rows: [] })).status, 400);
});
