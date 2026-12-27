"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "signage-pos-"));
process.env.POS_LINK_SECRET = "test-secret-0123456789";

const { run, get, now } = require("../src/db");
const prices = require("../src/prices");
const pos = require("../src/posSync");

// A pretend Acadia: items in pages of 2, the key "good-key-1234" works, anything else gets "Not allowed".
let catalog = [], calls = [];
pos._setFetch(async (url, opt) => {
  calls.push({ url, opt });
  const u = new URL(url);
  assert.equal(u.pathname, "/api/v2/items");
  assert.equal(opt.method, undefined); // GET only: never changes anything in Acadia
  if (u.searchParams.get("token") !== "good-key-1234") return { status: 200, json: async () => ({ result: "error", error: "Not allowed" }) };
  const off = Number(u.searchParams.get("offset")), data = catalog.slice(off, off + 2);
  return { status: 200, json: async () => ({ data, paging: { limit: 2, offset: off, total: catalog.length, next_offset: off + 2 < catalog.length ? off + 2 : null } }) };
});

test("Acadia POS connection: encrypted key, preview, sync by item id, errors", async () => {
  run("INSERT INTO customers (name, created_at) VALUES ('Acadia Deli', ?)", now());
  const cid = get("SELECT id FROM customers WHERE name = 'Acadia Deli'").id;
  prices.createPrice(cid, { name: "Hash Brown", cents: 250 }, "t"); // typed here: adopted by name
  catalog = [
    { id: 5, name: "HASH BROWN", default_price: 3.01 },
    { id: 6, name: "Coffee", default_price: 1.5 },
    { id: 7, name: "Open Item", default_price: 0 },
    { id: 8, name: "Bagel", default_price: "2.25" },
    { id: 9, name: "Muffin", default_price: null }
  ];

  // Encryption round trip; the saved box doesn't contain the key.
  const box = pos.seal("good-key-1234");
  assert.ok(!box.includes("good-key"));
  assert.equal(pos.unseal(box), "good-key-1234");

  // Only Acadia's own sites.
  assert.equal(pos.cleanHost(""), "manage.acadiapos.com");
  assert.equal(pos.cleanHost("https://Manage.AcadiaPOS.com/product"), "manage.acadiapos.com");
  assert.throws(() => pos.cleanHost("evil.com"), /acadiapos\.com/);
  assert.throws(() => pos.cleanHost("acadiapos.com.evil.com"), /acadiapos\.com/);

  // Wrong key: plain message, nothing saved.
  await assert.rejects(pos.previewLink(cid, { token: "wrong" }), /didn't accept the key/);
  await assert.rejects(pos.saveLink(cid, { token: "wrong" }, "t"), /didn't accept the key/);
  assert.equal(pos.listLinks(cid).links.length, 0);

  // Preview: reads every page, saves nothing.
  calls = [];
  const pv = await pos.previewLink(cid, { token: "good-key-1234" });
  assert.equal(calls.length, 3);
  assert.equal(pv.items, 5);
  assert.deepEqual(pv.counts, { changed: 1, added: 2, same: 0, skipped: 2, full: 0, headings: 0 });
  assert.equal(prices.listPrices(cid).length, 1);

  // Connect: key kept encrypted, prices in.
  const s = await pos.saveLink(cid, { token: "good-key-1234" }, "t");
  assert.equal(s.link.hint, "1234");
  assert.equal(s.link.token_enc, undefined);
  const row = get("SELECT * FROM pos_links WHERE customer_id = ?", cid);
  assert.ok(!row.token_enc.includes("good-key"));
  const list = () => Object.fromEntries(prices.listPrices(cid).map(p => [p.name, p]));
  let l = list();
  assert.equal(l["Hash Brown"].shows, "$3.01");
  assert.equal(l["Hash Brown"].source, "Acadia POS");
  assert.equal(l["Hash Brown"].linked.code, "5");
  assert.equal(l.Coffee.shows, "$1.50");
  assert.equal(l.Bagel.shows, "$2.25");
  assert.ok(!l["Open Item"] && !l.Muffin);
  assert.ok(!JSON.stringify(pos.listLinks(cid)).includes("good-key"));

  // Acadia renames and reprices item 6: same price row, matched by item id.
  catalog[1] = { id: 6, name: "House Coffee", default_price: 1.75 };
  await pos.syncAll();
  l = list();
  assert.equal(l.Coffee.shows, "$1.75");
  assert.equal(pos.listLinks(cid).links[0].lastError, "");
  assert.equal(pos.listLinks(cid).links[0].lastCounts.changed, 1);

  // The key stops working (deleted in Acadia): the error is shown, prices stay.
  run("UPDATE pos_links SET token_enc = ? WHERE customer_id = ?", pos.seal("revoked"), cid);
  await pos.syncAll();
  assert.match(pos.listLinks(cid).links[0].lastError, /didn't accept the key/);
  assert.equal(list().Coffee.shows, "$1.75");

  // Paused: not synced.
  pos.setEnabled(cid, false);
  calls = [];
  await pos.syncAll();
  assert.equal(calls.length, 0);

  // Disconnect: key gone, prices stay.
  pos.deleteLink(cid);
  assert.equal(get("SELECT COUNT(*) n FROM pos_links WHERE customer_id = ?", cid).n, 0);
  assert.equal(prices.listPrices(cid).length, 3);

  // Without the server secret the connection can't be saved.
  const keep = process.env.POS_LINK_SECRET;
  delete process.env.POS_LINK_SECRET;
  await assert.rejects(pos.saveLink(cid, { token: "good-key-1234" }, "t"), /POS_LINK_SECRET/);
  process.env.POS_LINK_SECRET = keep;
});
