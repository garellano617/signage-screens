"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "signage-test-"));
process.env.ADMIN_EMAIL = "admin@test.local";
process.env.ADMIN_PASSWORD = "admin-pass-123";

const { createApp } = require("../src/server");
const { ensureAdmin } = require("../src/auth");

let base, server, cookie = "", scopeId = null;

async function call(method, url, body, headers = {}) {
  const opt = { method, headers: { ...headers } };
  if (cookie) opt.headers.cookie = cookie;
  if (scopeId) opt.headers["x-customer-id"] = String(scopeId);
  if (body instanceof FormData || Buffer.isBuffer(body)) opt.body = body;
  else if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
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

test("full flow: login, media, playlist, pairing, player config, commands", async () => {
  assert.equal((await call("GET", "/api/dashboard")).status, 401);
  assert.equal((await call("POST", "/api/auth/login", { email: "admin@test.local", password: "nope" })).status, 401);
  const login = await call("POST", "/api/auth/login", { email: "ADMIN@test.local", password: "admin-pass-123" });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, "admin");
  assert.equal(login.body.user.isStaff, true);

  // Work inside one customer.
  const nofile = new FormData(); nofile.append("files", new Blob(["x"], { type: "image/png" }), "a.png");
  assert.equal((await call("POST", "/api/media", nofile)).status, 400, "staff must pick a customer first");
  const cust = await call("POST", "/api/customers", { name: "Taqueria Uno", screenLimit: 1 });
  assert.equal(cust.status, 201);
  scopeId = cust.body.id;

  // Upload an image.
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const fd = new FormData();
  fd.append("files", new Blob([png], { type: "image/png" }), "Lunch Menu.png");
  const up = await call("POST", "/api/media", fd);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body[0].kind, "image");
  assert.equal(up.body[0].name, "Lunch Menu");
  assert.match(up.body[0].sha256, /^[0-9a-f]{64}$/);
  const img = up.body[0];
  assert.equal((await fetch(base + img.src)).status, 200);

  // Reject a non-media file.
  const bad = new FormData();
  bad.append("files", new Blob(["hi"], { type: "text/plain" }), "x.txt");
  assert.equal((await call("POST", "/api/media", bad)).status, 400);

  const web = await call("POST", "/api/media/web", { url: "https://example.com/menu" });
  assert.equal(web.status, 201);
  assert.equal((await call("POST", "/api/media/web", { url: "javascript:alert(1)" })).status, 400);

  // Playlist.
  const pl = (await call("POST", "/api/playlists", { name: "Lunch" })).body;
  const put = await call("PUT", "/api/playlists/" + pl.id, { items: [{ mediaId: img.id, duration: 8 }, { mediaId: web.body.id, duration: 30 }] });
  assert.equal(put.status, 200);
  assert.equal(put.body.loopSeconds, 38);
  const dup = await call("POST", "/api/playlists/" + pl.id + "/duplicate");
  assert.equal(dup.body.itemCount, 2);

  // A player registers and shows a code.
  const reg = await call("POST", "/api/player/register", { deviceId: "android-abc12345", model: "Test TV", appVersion: "1.0.0" });
  assert.equal(reg.status, 200);
  assert.equal(reg.body.paired, false);
  assert.match(reg.body.pairingCode, /^[A-HJ-NP-Z2-9]{6}$/);
  const auth = { authorization: "Bearer " + reg.body.token };
  assert.equal((await call("GET", "/api/player/config", undefined, { authorization: "Bearer wrong" })).status, 401);
  let hb = await call("POST", "/api/player/heartbeat", { playing: "" }, auth);
  assert.equal(hb.body.paired, false);

  // Pair it.
  assert.equal((await call("POST", "/api/screens/pair", { code: "ZZZZZZ" })).status, 400);
  const paired = await call("POST", "/api/screens/pair", { code: reg.body.pairingCode.toLowerCase(), name: "Lobby", playlistId: pl.id });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  const sid = paired.body.id;

  let cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.equal(cfg.paired, true);
  assert.equal(cfg.screen.name, "Lobby");
  // Screens show only their design: no playlist, no schedule, no video layer underneath.
  assert.equal(cfg.defaultPlaylist, null);
  assert.deepEqual(cfg.schedules, []);
  assert.equal(cfg.layers.video.enabled, false);
  const v1 = cfg.version;
  // (Schedules are still checked and stored, but not sent to the TV.)
  assert.equal((await call("PUT", "/api/screens/" + sid + "/schedules", [{ playlistId: dup.body.id, days: 0, start: "09:00", end: "17:00" }])).status, 400);
  assert.equal((await call("PUT", "/api/screens/" + sid + "/schedules", [{ playlistId: dup.body.id, days: 31, start: "22:00", end: "06:00" }])).status, 200);
  cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.deepEqual(cfg.schedules, []);
  // A design change changes the config version.
  await call("PUT", "/api/screens/" + sid + "/layers", { background: "#123456", text: { enabled: true, blocks: [{ kind: "text", text: "Hi" }] } });
  cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.notEqual(cfg.version, v1);
  assert.equal(cfg.layers.background, "#123456");

  // Re-registering keeps the device paired.
  const reg2 = await call("POST", "/api/player/register", { deviceId: "android-abc12345" });
  assert.equal(reg2.body.paired, true);
  const auth2 = { authorization: "Bearer " + reg2.body.token };
  assert.equal((await call("GET", "/api/player/config", undefined, auth)).status, 401, "old token is revoked");

  // Commands are delivered once.
  assert.equal((await call("POST", "/api/screens/" + sid + "/commands", { type: "format_disk" })).status, 400);
  await call("POST", "/api/screens/" + sid + "/commands", { type: "screenshot" });
  await call("POST", "/api/screens/" + sid + "/commands", { type: "screenshot" });
  hb = await call("POST", "/api/player/heartbeat", { playing: "Lunch Menu", playlist: "Lunch", configVersion: cfg.version }, auth2);
  assert.deepEqual(hb.body.commands.map(c => c.type), ["screenshot"]);
  assert.equal(hb.body.configVersion, cfg.version);
  hb = await call("POST", "/api/player/heartbeat", { playing: "Lunch Menu", playlist: "Lunch" }, auth2);
  assert.equal(hb.body.commands.length, 0);

  // Screenshot upload, visible only when logged in.
  const shot = await call("POST", "/api/player/screenshot", png, { ...auth2, "content-type": "image/png" });
  assert.equal(shot.status, 200);
  const detail = (await call("GET", "/api/screens/" + sid)).body;
  assert.equal(detail.online, true);
  assert.equal(detail.status.playing, "Lunch Menu");
  assert.ok(detail.screenshot);
  assert.equal((await call("GET", detail.screenshot)).status, 200);
  assert.equal((await fetch(base + detail.screenshot)).status, 401);

  // Settings and bulk assign.
  assert.equal((await call("PATCH", "/api/screens/" + sid, { orientation: 45 })).status, 400);
  assert.equal((await call("PATCH", "/api/screens/" + sid, { orientation: 90, volume: 40 })).body.orientation, 90);
  // Newer apps report remote lock, coming back, kiosk and the time zone result; the screen page gets them.
  await call("POST", "/api/player/heartbeat", { remoteLock: "on", comeBack: "remote lock", kiosk: "on", timeZoneSet: "ok" }, auth2);
  const st2 = (await call("GET", "/api/screens/" + sid)).body.status;
  assert.deepEqual([st2.remoteLock, st2.comeBack, st2.kiosk, st2.timeZoneSet], ["on", "remote lock", "on", "ok"]);
  // Time zone for the TV: a real zone is saved and sent to the player; nonsense is refused; empty clears it.
  assert.equal((await call("PATCH", "/api/screens/" + sid, { timeZone: "Mars/Olympus" })).status, 400);
  assert.equal((await call("PATCH", "/api/screens/" + sid, { timeZone: "America/New_York" })).body.timeZone, "America/New_York");
  assert.equal((await call("GET", "/api/player/config", undefined, auth2)).body.screen.timeZone, "America/New_York");
  assert.equal((await call("PATCH", "/api/screens/" + sid, { name: "Renamed" })).body.timeZone, "America/New_York", "other changes keep it");
  assert.equal((await call("PATCH", "/api/screens/" + sid, { timeZone: "" })).body.timeZone, "");
  assert.equal((await call("GET", "/api/player/config", undefined, auth2)).body.screen.timeZone, undefined);
  assert.equal((await call("POST", "/api/screens/bulk-assign", { screenIds: [sid], playlistId: dup.body.id })).status, 200);
  assert.equal((await call("GET", "/api/screens/" + sid)).body.playlistId, dup.body.id);

  // Dashboard.
  const dash = (await call("GET", "/api/dashboard")).body;
  assert.equal(dash.screens, 1);
  assert.equal(dash.online, 1);

  // Deleting media removes it from playlists.
  await call("DELETE", "/api/media/" + img.id);
  assert.equal((await call("GET", "/api/playlists/" + pl.id)).body.itemCount, 1);
  assert.equal((await fetch(base + img.src)).status, 404);

  // Removing the screen makes the device unknown, so it re-registers and gets a new code.
  await call("DELETE", "/api/screens/" + sid);
  assert.equal((await call("GET", "/api/player/config", undefined, auth2)).status, 401);
  const reg3 = await call("POST", "/api/player/register", { deviceId: "android-abc12345" });
  assert.equal(reg3.body.paired, false);
});

test("browser script has no syntax errors", () => {
  const vm = require("node:vm");
  for (const f of ["app.js", "overlay/overlay.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");
    assert.doesNotThrow(() => new vm.Script(src, { filename: f }), f);
  }
});

test("admins upload the player APK and anyone can download it", async () => {
  assert.equal((await call("GET", "/api/apk")).body.available, false);
  const notApk = new FormData();
  notApk.append("file", new Blob(["hello"]), "player.apk");
  assert.equal((await call("POST", "/api/apk", notApk)).status, 400);
  const fd = new FormData();
  fd.append("file", new Blob([Buffer.from("PK\x03\x04fake-apk", "latin1")]), "signage-player-1.0.0.apk");
  const up = await call("POST", "/api/apk", fd);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.file, "signage-player-1.0.0.apk");
  const dl = await fetch(base + "/download/player.apk");
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("content-type"), "application/vnd.android.package-archive");
});

test("automatic builds upload the player app; players are told its fingerprint", async () => {
  const crypto = require("node:crypto");
  const body = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), crypto.randomBytes(4000)]);
  const post = headers => fetch(base + "/api/player-app", { method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body });
  // Off until PLAYER_UPLOAD_KEY is set; then the key must match.
  assert.equal((await post({ "x-upload-key": "x".repeat(40) })).status, 404);
  process.env.PLAYER_UPLOAD_KEY = "k".repeat(40);
  try {
    assert.equal((await post({ "x-upload-key": "x".repeat(40) })).status, 401);
    assert.equal((await post({})).status, 401);
    const ok = await post({ "x-upload-key": "k".repeat(40), "x-file-name": "signage-player-1.2.0-release.apk" });
    assert.equal(ok.status, 201);
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    assert.equal((await ok.json()).sha256, sha);
    assert.equal((await call("GET", "/api/apk")).body.file, "signage-player-1.2.0-release.apk");
    // A player's heartbeat says which app to have.
    const reg = (await call("POST", "/api/player/register", { deviceId: "android-update-0001" })).body;
    const hb = (await call("POST", "/api/player/heartbeat", { update: "Up to date" }, { authorization: "Bearer " + reg.token })).body;
    assert.deepEqual(hb.app, { sha256: sha, size: body.length, url: "/download/player.apk" });
  } finally {
    delete process.env.PLAYER_UPLOAD_KEY;
  }
});

test("users: editors can't manage users; last admin protected", async () => {
  scopeId = null;
  const add = await call("POST", "/api/users", { email: "ed@test.local", password: "editor-pass-1", role: "editor" });
  assert.equal(add.status, 201);
  const me = (await call("GET", "/api/auth/me")).body.user;
  assert.equal((await call("PATCH", "/api/users/" + me.id, { role: "editor" })).status, 400);
  assert.equal((await call("DELETE", "/api/users/" + me.id)).status, 400);
  cookie = "";
  await call("POST", "/api/auth/login", { email: "ed@test.local", password: "editor-pass-1" });
  assert.equal((await call("GET", "/api/users")).status, 403);
  assert.equal((await call("GET", "/api/playlists")).status, 200);
  assert.equal((await call("POST", "/api/auth/password", { current: "wrong", next: "whatever123" })).status, 400);
  assert.equal((await call("POST", "/api/auth/password", { current: "editor-pass-1", next: "new-pass-456" })).status, 200);
  await call("POST", "/api/auth/logout");
  assert.equal((await call("GET", "/api/auth/me")).status, 401);
});

test("customer sub-accounts are kept apart", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Alpha Grocery", screenLimit: 1 })).body;
  const B = (await call("POST", "/api/customers", { name: "Beta Office" })).body;

  // Staff create a user + content for each customer.
  scopeId = A.id;
  assert.equal((await call("POST", "/api/users", { email: "owner@alpha.test", password: "alpha-pass-1", role: "admin" })).status, 201);
  const aPl = (await call("POST", "/api/playlists", { name: "Alpha menu" })).body;
  const aWeb = (await call("POST", "/api/media/web", { url: "https://alpha.example/" })).body;
  scopeId = B.id;
  const bPl = (await call("POST", "/api/playlists", { name: "Beta lobby" })).body;
  const bWeb = (await call("POST", "/api/media/web", { url: "https://beta.example/" })).body;

  // Pair a TV to B (staff on "All customers" pick the customer in the request).
  scopeId = null;
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-beta-0001" })).body;
  assert.equal((await call("POST", "/api/screens/pair", { code: reg.pairingCode })).status, 400, "needs a customer");
  assert.equal((await call("POST", "/api/screens/pair", { code: reg.pairingCode, customerId: B.id, playlistId: aPl.id })).status, 400, "A's playlist on B's screen");
  const bScreen = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, customerId: B.id, playlistId: bPl.id })).body;
  assert.equal(bScreen.customerName, "Beta Office");
  // Mixing customers in a playlist is refused.
  assert.equal((await call("PUT", "/api/playlists/" + aPl.id, { items: [{ mediaId: bWeb.id }] })).status, 400);
  // Staff on "All customers" see both.
  assert.equal((await call("GET", "/api/playlists")).body.filter(p => [aPl.id, bPl.id].includes(p.id)).length, 2);

  // Screen limit.
  scopeId = A.id;
  const r1 = (await call("POST", "/api/player/register", { deviceId: "android-alpha-0001" })).body;
  const r2 = (await call("POST", "/api/player/register", { deviceId: "android-alpha-0002" })).body;
  assert.equal((await call("POST", "/api/screens/pair", { code: r1.pairingCode })).status, 201);
  const over = await call("POST", "/api/screens/pair", { code: r2.pairingCode });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /1 of 1/);

  // Alpha's own login only sees Alpha.
  cookie = ""; scopeId = B.id; // a customer user can't switch customers with the header
  const me = (await call("POST", "/api/auth/login", { email: "owner@alpha.test", password: "alpha-pass-1" })).body.user;
  assert.equal(me.isStaff, false);
  assert.equal(me.customerName, "Alpha Grocery");
  assert.deepEqual((await call("GET", "/api/playlists")).body.map(p => p.name), ["Alpha menu"]);
  assert.deepEqual((await call("GET", "/api/media")).body.map(m => m.id), [aWeb.id]);
  assert.equal((await call("GET", "/api/screens")).body.length, 1);
  assert.equal((await call("GET", "/api/screens/" + bScreen.id)).status, 404);
  assert.equal((await call("PATCH", "/api/screens/" + bScreen.id, { name: "hacked" })).status, 404);
  assert.equal((await call("POST", "/api/screens/" + bScreen.id + "/commands", { type: "restart_app" })).status, 404);
  assert.equal((await call("DELETE", "/api/playlists/" + bPl.id)).status, 404);
  assert.equal((await call("DELETE", "/api/media/" + bWeb.id)).status, 404);
  assert.equal((await call("GET", "/api/customers")).status, 403);
  assert.equal((await call("POST", "/api/apk", new FormData())).status, 403);
  // Their admin manages only their own users.
  const users = (await call("GET", "/api/users")).body;
  assert.deepEqual(users.map(u => u.email), ["owner@alpha.test"]);
  assert.equal((await call("POST", "/api/users", { email: "staff@alpha.test", password: "alpha-pass-2" })).body.customerName, "Alpha Grocery");
  const dash = (await call("GET", "/api/dashboard")).body;
  assert.equal(dash.screens, 1);
  assert.equal(dash.customers, null);

  // Pausing the customer logs them out and blocks login.
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  assert.equal((await call("PATCH", "/api/customers/" + A.id, { active: false })).status, 200);
  cookie = "";
  assert.equal((await call("POST", "/api/auth/login", { email: "owner@alpha.test", password: "alpha-pass-1" })).status, 403);

  // A customer with screens can't be deleted; without screens it can (and takes its users along).
  cookie = "";
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  assert.equal((await call("DELETE", "/api/customers/" + B.id)).status, 400);
  await call("DELETE", "/api/screens/" + bScreen.id);
  assert.equal((await call("DELETE", "/api/customers/" + B.id)).status, 200);
  assert.equal((await call("GET", "/api/playlists/" + bPl.id)).status, 404);
});

test("screen layers: saved, cleaned, kept per client, sent to the player", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Layer Cafe" })).body;
  const B = (await call("POST", "/api/customers", { name: "Other Client" })).body;
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const up = async cid => { scopeId = cid; const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), "special.png"); return (await call("POST", "/api/media", fd)).body[0]; };
  const imgA = await up(A.id), imgB = await up(B.id);

  scopeId = A.id;
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-layers-0001" })).body;
  const scr = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body;
  const auth = { authorization: "Bearer " + reg.token };

  // New screens start with the video layer only.
  const d = (await call("GET", "/api/screens/" + scr.id)).body.layers;
  assert.equal(d.video.enabled, true);
  assert.equal(d.specials.enabled || d.text.enabled || d.effects.enabled, false);
  const v1 = (await call("GET", "/api/player/config", undefined, auth)).body.version;

  const put = await call("PUT", "/api/screens/" + scr.id + "/layers", {
    video: { enabled: true, region: "left70" },
    specials: { enabled: true, heading: "Lunch", position: "right", seconds: 1, accent: "red", items: [
      { title: "Taco plate", price: "$8.99", mediaId: imgA.id, days: 31, start: "11:00", end: "14:00" },
      { title: "Stolen photo", mediaId: imgB.id },
      { title: "", price: "", description: "" }
    ] },
    text: { enabled: true, blocks: [{ text: "Open late", position: "nowhere", size: "huge", color: "#00ff00", bgOpacity: 500 }, { text: "   " }],
      ticker: { enabled: true, text: "Free Wi-Fi\nCatering available", speed: "warp" } },
    effects: { enabled: true, type: "lava", intensity: "heavy" },
    extra: "<script>"
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const L = put.body;
  assert.equal(L.video.region, "left70");
  assert.equal(L.specials.seconds, 3, "clamped");
  assert.equal(L.specials.accent, "#f59e0b", "bad color -> default");
  assert.equal(L.specials.items.length, 2, "empty special dropped");
  assert.equal(L.specials.items[0].image.src, imgA.src);
  assert.equal(L.specials.items[1].mediaId, null, "another client's photo is refused");
  assert.deepEqual([L.text.blocks.length, L.text.blocks[0].position, L.text.blocks[0].size, L.text.blocks[0].bgOpacity], [1, "top", "m", 100]);
  assert.equal(L.text.ticker.speed, "normal");
  assert.equal(L.effects.type, "snow");
  assert.equal(L.extra, undefined);

  // The player gets the layers, with the photo's checksum so it can download it for offline use.
  const cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.notEqual(cfg.version, v1);
  assert.equal(cfg.layers.video.enabled, false, "no video layer: screens show only their design");
  assert.equal(cfg.layers.specials.items[0].image.sha256, imgA.sha256);

  // Text & pictures: placed by hand, fonts, timing within a cycle, pictures from this client only.
  const put2 = await call("PUT", "/api/screens/" + scr.id + "/layers", Object.assign({}, L, { text: Object.assign({}, L.text, { cycle: 20, blocks: [
    { kind: "text", text: "Picanha  $11.99", x: 12.345, y: 150, fs: 99, font: "comic", align: "right", italic: true, from: 5, to: 12 },
    { kind: "image", mediaId: imgA.id, x: 60, y: 10, w: 25, from: 15, to: 3 },
    { kind: "image", mediaId: imgB.id, x: 1, y: 1 },
    { kind: "image" }
  ] }) }));
  assert.equal(put2.status, 200, JSON.stringify(put2.body));
  const [tb, ib] = put2.body.text.blocks;
  assert.equal(put2.body.text.blocks.length, 2, "another client's picture and an empty picture are dropped");
  assert.equal(put2.body.text.cycle, 20);
  assert.deepEqual([tb.x, tb.y, tb.fs, tb.font, tb.align, tb.italic, tb.from, tb.to], [12.35, 150, 30, "sans", "right", true, 5, 12]); // may hang off the screen (up to 200); 2 decimals for exact lining up
  assert.deepEqual(put2.body.guides, { rulers: true, show: true, snap: true, v: [], h: [], m: [0, 0, 0, 0], cols: 1, rows: 1, gap: 0 }, "no guides yet: the defaults");

  // Designer guides (rulers, guide lines, margins, columns / rows): saved with the design, cleaned, never needed by the TV.
  const put3 = await call("PUT", "/api/screens/" + scr.id + "/layers", Object.assign({}, put2.body, { guides: {
    rulers: false, snap: false, v: [10, 50.555, "x", 250, -3], h: Array(60).fill(20), m: [5, 99, -1, "2.5"], cols: 30, rows: 0, gap: 1.5, evil: "<b>" } }));
  assert.equal(put3.status, 200, JSON.stringify(put3.body));
  const g = put3.body.guides;
  assert.deepEqual([g.rulers, g.show, g.snap, g.v, g.h.length, g.m, g.cols, g.rows, g.gap, g.evil],
    [false, true, false, [10, 50.56, 100, 0], 40, [5, 45, 0, 2.5], 24, 1, 1.5, undefined]);
  assert.equal(put3.body.text.blocks.length, 2, "the design itself is unchanged");

  // Scenes: finished designs one after another; the timeline is as long as all of them, items keep their scene.
  const put4 = await call("PUT", "/api/screens/" + scr.id + "/layers", Object.assign({}, put3.body, { text: Object.assign({}, put3.body.text, { cycle: 99,
    scenes: [{ id: 1, name: "Lunch", len: 8, tr: "fade", td: 1, locked: true }, { id: 2, name: "<b>Dinner</b>", len: 6.4, tr: "pushl", td: 9 }, { id: 2, len: 3 }, "junk"],
    blocks: [
      { kind: "text", text: "Lunch", sc: 1, sIn: true, sOut: true, from: 0, to: 8, exit: "left", td: 1.5 },
      { kind: "text", text: "Dinner", sc: 2, sIn: true, sOut: true, from: 6.5, to: 14, enter: "right", td: 1.5 },
      { kind: "text", text: "Lost", sc: 77, sIn: true, sOut: true }
    ] }) }));
  assert.equal(put4.status, 200, JSON.stringify(put4.body));
  const T4 = put4.body.text;
  assert.deepEqual(T4.scenes.map(x => [x.id, x.len, x.tr, x.td, x.locked]), [[1, 8, "fade", 1, true], [2, 6, "pushl", 5, false]], "cleaned: whole seconds, known transitions, no repeats");
  assert.equal(T4.scenes[1].name, "<b>Dinner</b>", "names are stored as text (shown with textContent)");
  assert.equal(T4.cycle, 14, "timeline = sum of the scenes");
  assert.deepEqual(T4.blocks.map(b => [b.text, b.sc, b.sIn, b.sOut, b.from, b.to, b.enter, b.exit]),
    [["Lunch", 1, true, true, 0, 8, "none", "left"], ["Dinner", 2, true, true, 6.5, 14, "right", "none"], ["Lost", 0, false, false, 0, 0, "none", "none"]]);
  const cfg4 = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.deepEqual(cfg4.layers.text.blocks.slice(0, 2).map(b => [b.from, b.to, b.enter, b.exit]), [[0, 8, "none", "left"], [6.5, 14, "right", "none"]], "the TV gets plain timed items");
  assert.equal((await call("PUT", "/api/screens/" + scr.id + "/layers", put2.body)).status, 200, "back to the design above for the next checks");
  assert.deepEqual([ib.kind, ib.w, ib.from, ib.to, ib.image.src], ["image", 25, 0, 0, imgA.src], "end before start -> whole cycle");
  const cfg2 = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.equal(cfg2.layers.text.blocks[1].image.sha256, imgA.sha256, "the player can cache the picture");

  // Another client's login can't read or change these layers.
  scopeId = B.id;
  assert.equal((await call("GET", "/api/screens/" + scr.id + "/layers")).status, 404);
  assert.equal((await call("PUT", "/api/screens/" + scr.id + "/layers", {})).status, 404);

  // Deleting the photo leaves the special, without the photo.
  scopeId = A.id;
  await call("DELETE", "/api/media/" + imgA.id);
  const after = (await call("GET", "/api/screens/" + scr.id + "/layers")).body;
  assert.equal(after.specials.items[0].title, "Taco plate");
  assert.equal(after.specials.items[0].image, null);
  assert.deepEqual(after.text.blocks.map(b => b.kind), ["text"], "a picture block whose picture was deleted is dropped");
});

test("screen map location, monitoring uptime, screenshot all", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const C = (await call("POST", "/api/customers", { name: "Monitor Mart" })).body;
  scopeId = C.id;
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-monitor-0001" })).body;
  const scr = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, name: "Door" })).body;

  // Location
  assert.equal((await call("PATCH", "/api/screens/" + scr.id, { lat: 95, lng: 10 })).status, 400);
  const loc = (await call("PATCH", "/api/screens/" + scr.id, { lat: 42.3601, lng: -71.0589, address: "Boston, MA" })).body;
  assert.deepEqual([loc.lat, loc.lng, loc.address], [42.3601, -71.0589, "Boston, MA"]);
  assert.equal((await call("PATCH", "/api/screens/" + scr.id, { lat: null })).body.lat, null);
  assert.equal((await call("GET", "/api/geocode?q=ab")).status, 400);

  // Uptime: two heartbeats in the same minute count once.
  const auth = { authorization: "Bearer " + reg.token };
  await call("POST", "/api/player/heartbeat", {}, auth);
  await call("POST", "/api/player/heartbeat", {}, auth);
  const mon = (await call("GET", "/api/monitoring")).body;
  assert.equal(mon.length, 1);
  assert.equal(mon[0].online, true);
  assert.equal(mon[0].last24.length, 24);
  assert.equal(mon[0].last24[23], 1);
  assert.ok(mon[0].uptime24h > 0 && mon[0].uptime24h <= 100, "uptime " + mon[0].uptime24h);

  // Screenshot all: one pending command per screen, only this client's screens.
  const r = (await call("POST", "/api/screens-commands", { type: "screenshot" })).body;
  assert.equal(r.screens, 1);
  await call("POST", "/api/screens-commands", { type: "screenshot" });
  const hb = (await call("POST", "/api/player/heartbeat", {}, auth)).body;
  assert.deepEqual(hb.commands.map(c => c.type), ["screenshot"]);
  assert.equal((await call("POST", "/api/screens-commands", { type: "restart_app" })).status, 400);
});

test("widgets: create each type, cleaned settings, feed parsing, private-network block, player config", async () => {
  const widgets = require("../src/widgets");
  // Feed parsing (RSS + Atom, CDATA, entities)
  const rss = `<rss><channel><title>Site</title><item><title><![CDATA[Big <b>sale</b> today]]></title></item><item><title>Caf&eacute; &amp; more &#8212; open</title></item></channel></rss>`;
  assert.deepEqual(widgets.parseFeed(rss).map(i => i.title), ["Big sale today", "Café & more — open"]);
  assert.deepEqual(widgets.parseFeed(`<feed><entry><title type="html">Atom one</title></entry></feed>`).map(i => i.title), ["Atom one"]);
  // Feeds on private networks are refused (protects the server's own network).
  for (const host of ["127.0.0.1", "10.1.2.3", "192.168.1.5", "169.254.169.254", "::1"]) {
    await assert.rejects(widgets.assertPublicHost(host), /isn't allowed/, host);
  }

  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const C = (await call("POST", "/api/customers", { name: "Widget Diner" })).body;
  const D = (await call("POST", "/api/customers", { name: "Other Diner" })).body;
  scopeId = C.id;
  const mk = (type, config, name) => call("POST", "/api/media/widget", { type, config, name });

  assert.equal((await mk("bogus", {})).status, 400);
  assert.equal((await mk("weather", { place: "Nowhere" })).status, 400, "weather needs a location");
  assert.equal((await mk("rss", { url: "ftp://x" })).status, 400);
  assert.equal((await mk("countdown", { target: "soon" })).status, 400);
  assert.equal((await mk("qr", { text: "" })).status, 400);

  const clock = (await mk("clock", { style: "analog", hours: "99", bg: "red", label: "Front desk" })).body;
  assert.equal(clock.kind, "widget");
  assert.deepEqual([clock.widget.type, clock.widget.config.style, clock.widget.config.hours, clock.widget.config.bg], ["clock", "analog", "12", "#0f172a"]);
  const qr = (await mk("qr", { text: "https://example.com/menu", caption: "Menu" })).body;
  assert.match(qr.widget.config.svg, /^<svg/);
  const weather = (await mk("weather", { lat: 42.36, lng: -71.06, place: "Boston", units: "c" })).body;
  assert.equal(weather.widget.config.units, "c");
  const cd = (await mk("countdown", { target: "2030-01-01T09:00", title: "Opening" })).body;
  const msg = (await mk("message", { title: "Now hiring", body: "Ask inside", align: "left" })).body;
  assert.equal(msg.widget.config.align, "left");

  // Edit keeps the type, re-cleans settings.
  const ed = (await call("PATCH", "/api/media/" + clock.id, { config: { style: "digital", hours: "24" } })).body;
  assert.deepEqual([ed.widget.type, ed.widget.config.style, ed.widget.config.hours], ["clock", "digital", "24"]);
  assert.equal((await call("PATCH", "/api/media/" + cd.id, { config: { target: "bad" } })).status, 400);

  // On a design the player gets the widget settings; nothing to download.
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-widget-0001" })).body;
  const ws = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body;
  await call("PUT", "/api/screens/" + ws.id + "/layers", { text: { enabled: true, blocks: [clock, qr, weather, cd, msg].map((m, k) => ({ kind: "widget", mediaId: m.id, x: k * 10, y: 0 })) } });
  const auth = { authorization: "Bearer " + reg.token };
  const cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  const items = cfg.layers.text.blocks;
  assert.deepEqual(items.map(i => i.kind), ["widget", "widget", "widget", "widget", "widget"]);
  assert.equal(items[0].mediaId, clock.id);
  assert.equal(items[0].widget.type, "clock");

  // Widgets without live data return null; other clients' widgets are hidden from this screen.
  assert.deepEqual((await call("GET", "/api/player/widget-data/" + clock.id, undefined, auth)).body, { data: null });
  scopeId = D.id;
  const other = (await mk("clock", {})).body;
  assert.equal((await call("GET", "/api/player/widget-data/" + other.id, undefined, auth)).status, 404);
  assert.equal((await call("GET", "/api/media/" + clock.id + "/widget-data")).status, 404);
});

test("channels: one design on many screens, per client", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Channel Cafe" })).body;
  const B = (await call("POST", "/api/customers", { name: "Channel Other" })).body;
  scopeId = B.id;
  const bPl = (await call("POST", "/api/playlists", { name: "B list" })).body;
  scopeId = A.id;
  const own = (await call("POST", "/api/playlists", { name: "Own" })).body;
  const menu = (await call("POST", "/api/playlists", { name: "Menu" })).body;
  const web = (await call("POST", "/api/media/web", { url: "https://example.com/menu" })).body;
  await call("PUT", "/api/playlists/" + menu.id, { items: [{ mediaId: web.id, duration: 20 }] });

  assert.equal((await call("POST", "/api/channels", { name: "x", playlistId: bPl.id })).status, 400, "other client's playlist");
  const ch = (await call("POST", "/api/channels", { name: "Menu boards", playlistId: menu.id })).body;
  assert.equal(ch.playlistName, "Menu");
  await call("PUT", "/api/channels/" + ch.id + "/layers", { text: { enabled: true, ticker: { enabled: true, text: "Fresh daily" } } });

  const pair = async dev => {
    const reg = (await call("POST", "/api/player/register", { deviceId: dev })).body;
    const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, playlistId: own.id })).body;
    return { s, auth: { authorization: "Bearer " + reg.token } };
  };
  const one = await pair("android-channel-0001"), two = await pair("android-channel-0002");

  // Put both screens on the channel.
  const assigned = (await call("PUT", "/api/channels/" + ch.id + "/screens", { screenIds: [one.s.id, two.s.id] })).body;
  assert.equal(assigned.screens.length, 2);
  for (const t of [one, two]) {
    const cfg = (await call("GET", "/api/player/config", undefined, t.auth)).body;
    assert.equal(cfg.defaultPlaylist, null);
    assert.equal(cfg.layers.text.ticker.text, "Fresh daily");
  }
  // Changing the channel changes every screen's config.
  const v1 = (await call("GET", "/api/player/config", undefined, one.auth)).body.version;
  await call("PUT", "/api/channels/" + ch.id + "/layers", { text: { enabled: true, ticker: { enabled: true, text: "New ticker" } } });
  const after = (await call("GET", "/api/player/config", undefined, two.auth)).body;
  assert.equal(after.layers.text.ticker.text, "New ticker");
  assert.notEqual((await call("GET", "/api/player/config", undefined, one.auth)).body.version, v1);

  // Taking a screen off (via the screen page) restores its own settings.
  assert.equal((await call("PATCH", "/api/screens/" + one.s.id, { channelId: null })).body.channelId, null);
  assert.equal((await call("GET", "/api/player/config", undefined, one.auth)).body.layers.text.enabled, false);
  assert.equal((await call("GET", "/api/screens/" + two.s.id)).body.channelName, "Menu boards");

  // Another client can't see or use it.
  scopeId = B.id;
  assert.equal((await call("GET", "/api/channels/" + ch.id)).status, 404);
  assert.deepEqual((await call("GET", "/api/channels")).body, []);
  scopeId = A.id;
  const bReg = (await call("POST", "/api/player/register", { deviceId: "android-channel-b001" })).body;
  scopeId = B.id;
  const bScr = (await call("POST", "/api/screens/pair", { code: bReg.pairingCode })).body;
  assert.equal((await call("PATCH", "/api/screens/" + bScr.id, { channelId: ch.id })).status, 400);
  scopeId = A.id;
  assert.equal((await call("PUT", "/api/channels/" + ch.id + "/screens", { screenIds: [bScr.id] })).status, 400);

  // Deleting the channel puts its screens back on their own settings.
  await call("DELETE", "/api/channels/" + ch.id);
  assert.equal((await call("GET", "/api/screens/" + two.s.id)).body.channelId, null);
  assert.equal((await call("GET", "/api/player/config", undefined, two.auth)).body.defaultPlaylist, null);
});

test("reports: proof of play from heartbeats, no double counting, per client, CSV", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Report Bakery" })).body;
  const B = (await call("POST", "/api/customers", { name: "Report Other" })).body;
  const pair = async (cid, dev) => {
    scopeId = cid;
    const reg = (await call("POST", "/api/player/register", { deviceId: dev })).body;
    const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, name: dev })).body;
    return { s, auth: { authorization: "Bearer " + reg.token } };
  };
  const a = await pair(A.id, "android-report-a001"), b = await pair(B.id, "android-report-b001");
  const t = Date.now() - 3600e3;
  const plays = [
    { mediaId: 501, name: "Croissant", kind: "image", playlist: "Main", at: t, sec: 10 },
    { mediaId: 502, name: "Promo video", kind: "video", playlist: "Main", at: t + 10e3, sec: 30 },
    { mediaId: 501, name: "Croissant", kind: "image", playlist: "Main", at: t + 40e3, sec: 10 },
    { mediaId: 501, name: "bad", at: Date.now() + 864e5, sec: 10 },          // in the future: ignored
    { mediaId: 501, name: "bad", at: t, sec: -5 }                             // negative: ignored
  ];
  await call("POST", "/api/player/heartbeat", { plays }, a.auth);
  await call("POST", "/api/player/heartbeat", { plays }, a.auth);       // a retry of the same batch
  await call("POST", "/api/player/heartbeat", { plays: [{ mediaId: 900, name: "Other ad", kind: "image", at: t, sec: 8 }] }, b.auth);

  scopeId = A.id;
  const rep = (await call("GET", "/api/reports?tz=0")).body;
  assert.deepEqual([rep.totals.plays, rep.totals.seconds, rep.totals.screens], [3, 50, 1]);
  assert.equal(rep.byDay.length, 7);
  assert.deepEqual(rep.byMedia.map(m => [m.name, m.plays, m.seconds]), [["Croissant", 2, 20], ["Promo video", 1, 30]]);
  assert.equal(rep.byScreen[0].name, "android-report-a001");

  // Staff on "all clients" see both; a screen filter narrows it.
  scopeId = null;
  assert.equal((await call("GET", "/api/reports")).body.totals.plays, 4);
  assert.equal((await call("GET", "/api/reports?screenId=" + b.s.id)).body.totals.plays, 1);
  assert.equal((await call("GET", "/api/reports?from=2026-02-10&to=2026-01-01")).status, 400);

  // CSV (client named in the address, as a download link does).
  const csv = await fetch(base + "/api/reports.csv?tz=0&customerId=" + A.id, { headers: { cookie } });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-disposition"), /proof-of-play/);
  const lines = (await csv.text()).trim().split("\r\n");
  assert.equal(lines.length, 4);
  assert.match(lines[1], /Croissant,image,Main,android-report-a001,Report Bakery$/);
});

test("white label: public branding, staff admins only, logo types", async () => {
  cookie = ""; scopeId = null;
  const pub = await call("GET", "/api/branding");
  assert.equal(pub.status, 200);
  assert.equal(pub.body.name, "Signage");
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  assert.equal((await call("PUT", "/api/branding", { name: "", color: "#ff0000" })).status, 400);
  assert.equal((await call("PUT", "/api/branding", { name: "Premier Screens", color: "red" })).status, 400);
  const saved = (await call("PUT", "/api/branding", { name: "Premier Screens", color: "#1A72B4" })).body;
  assert.deepEqual([saved.name, saved.color], ["Premier Screens", "#1a72b4"]);
  // Logo: PNG accepted, SVG refused (could carry scripts).
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  assert.equal((await call("POST", "/api/branding/logo", Buffer.from("<svg onload=alert(1)>"), { "content-type": "image/svg+xml" })).status, 400);
  const up = await call("POST", "/api/branding/logo", png, { "content-type": "image/png" });
  assert.equal(up.status, 201);
  assert.match(up.body.logo, /^\/branding\/logo\?v=/);
  const logo = await fetch(base + "/branding/logo");
  assert.equal(logo.headers.get("content-type"), "image/png");
  // A client's admin can't change the portal's branding.
  const C = (await call("POST", "/api/customers", { name: "Brand Client" })).body;
  scopeId = C.id;
  await call("POST", "/api/users", { email: "boss@brandclient.test", password: "client-pass-1", role: "admin" });
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "boss@brandclient.test", password: "client-pass-1" });
  assert.equal((await call("PUT", "/api/branding", { name: "Hacked", color: "#000000" })).status, 403);
  assert.equal((await call("DELETE", "/api/branding/logo")).status, 403);
  cookie = "";
  assert.equal((await call("GET", "/api/branding")).body.name, "Premier Screens");
});

test("billing: reads the billing app, links clients, client logins see only their own summary", async () => {
  const http = require("node:http");
  const billingLink = require("../src/billingLink");
  const KEY = "b".repeat(40);
  const fake = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + KEY) { res.writeHead(401); return res.end("{}"); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ clients: [
      { id: "wendy", name: "Billing Taco", status: "active", screens: 2, plan: "Plus", monthly: 110, billingDay: 1, payMethod: "ach", autopay: true, subscription: "active",
        thisMonth: { month: "2026-11", amount: 110, paid: 0, balance: 110, status: "overdue", due: "2026-11-01" }, overdue: { invoices: 1, balance: 110, oldestDue: "2026-11-01" }, lastPayment: { date: "2026-10-01", amount: 110 } },
      { id: "other", name: "Somebody Else", status: "active", screens: 1, plan: "Basic", monthly: 35 }
    ] }));
  });
  await new Promise(r => fake.listen(0, r));
  t_after: {
    cookie = ""; scopeId = null;
    await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });

    // Not set up yet.
    delete process.env.BILLING_URL; delete process.env.BILLING_KEY; billingLink.resetCache();
    assert.equal((await call("GET", "/api/billing")).body.configured, false);

    // Wrong key -> clear message.
    process.env.BILLING_URL = "http://127.0.0.1:" + fake.address().port; process.env.BILLING_KEY = "wrong"; billingLink.resetCache();
    const bad = (await call("GET", "/api/billing")).body;
    assert.equal(bad.ok, false);
    assert.match(bad.error, /refused the key/);

    process.env.BILLING_KEY = KEY; billingLink.resetCache();
    const C = (await call("POST", "/api/customers", { name: "Billing Taco", billing: false })).body;
    // Same business name: linked by itself.
    let all = (await call("GET", "/api/billing")).body;
    let row = all.rows.find(r => r.customerId === C.id);
    assert.equal(row.linked, true, "linked automatically by name");
    // Unlinked by hand: it stays unlinked (not matched again).
    await call("PUT", "/api/customers/" + C.id + "/billing-link", { billingClientId: null });
    billingLink.resetCache();
    assert.equal((await call("GET", "/api/billing")).body.rows.find(r => r.customerId === C.id).linked, false);
    assert.equal((await call("PUT", "/api/customers/" + C.id + "/billing-link", { billingClientId: "wendy" })).body.billingClientId, "wendy");
    all = (await call("GET", "/api/billing")).body;
    row = all.rows.find(r => r.customerId === C.id);
    assert.equal(row.billing.thisMonth.status, "overdue");
    assert.ok(all.unlinked.some(u => u.id === "other"));
    assert.ok(!all.unlinked.some(u => u.id === "wendy"));

    // The client's own login: just their summary, no link to the billing app, no other clients.
    scopeId = C.id;
    await call("POST", "/api/users", { email: "owner@billingtaco.test", password: "taco-pass-12", role: "admin" });
    cookie = ""; scopeId = null;
    await call("POST", "/api/auth/login", { email: "owner@billingtaco.test", password: "taco-pass-12" });
    const mine = (await call("GET", "/api/billing")).body;
    assert.equal(mine.rows.length, 1);
    // Only whether the account is active and how they pay.
    assert.equal(mine.rows[0].billing.status, "active");
    assert.equal(mine.rows[0].billing.payMethod, "ach");
    assert.equal(mine.rows[0].billing.monthly, undefined);
    assert.equal(mine.rows[0].billing.thisMonth, undefined);
    assert.equal(mine.billingUrl, null);
    assert.equal(mine.unlinked, undefined);
    assert.equal(mine.rows[0].billing.subscription, undefined);
    assert.equal((await call("PUT", "/api/customers/" + C.id + "/billing-link", { billingClientId: "other" })).status, 403);
  }
  fake.close();
  delete process.env.BILLING_URL; delete process.env.BILLING_KEY; billingLink.resetCache();
});

test("screens set up before the TV is connected, then paired into", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const P = (await call("POST", "/api/customers", { name: "Planned Diner", screenLimit: 2 })).body;
  const O = (await call("POST", "/api/customers", { name: "Elsewhere Inc" })).body;
  scopeId = O.id;
  const otherPlanned = (await call("POST", "/api/screens/plan", { name: "Not yours" })).body;
  scopeId = P.id;
  const pl = (await call("POST", "/api/playlists", { name: "Diner menu" })).body;

  assert.equal((await call("POST", "/api/screens/plan", { name: "" })).status, 400, "needs a name");
  const plan = await call("POST", "/api/screens/plan", { name: "Front counter", location: "Main St", playlistId: pl.id });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  assert.equal(plan.body.planned, true);
  assert.equal(plan.body.online, false);
  const sid = plan.body.id;

  // Design it and give it a schedule before any TV exists.
  const L = (await call("GET", "/api/screens/" + sid + "/layers")).body;
  L.text.enabled = true; L.text.blocks = [{ text: "Grand opening", position: "top" }];
  assert.equal((await call("PUT", "/api/screens/" + sid + "/layers", L)).status, 200);
  assert.equal((await call("PUT", "/api/screens/" + sid + "/schedules", [{ playlistId: pl.id, days: 127, start: "06:00", end: "11:00" }])).status, 200);
  assert.equal((await call("POST", "/api/screens/" + sid + "/commands", { type: "reload" })).status, 400, "no TV to command");
  const dash = (await call("GET", "/api/dashboard")).body;
  assert.equal(dash.offline.length, 0, "a planned screen isn't 'offline'");
  assert.deepEqual(dash.planned.map(s => s.id), [sid]);
  assert.ok(!(await call("GET", "/api/monitoring")).body.some(s => s.id === sid), "not in monitoring");

  // The TV arrives and shows a code. Pairing into another client's planned screen is refused.
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-planned-0001", model: "Counter TV" })).body;
  const auth = { authorization: "Bearer " + reg.token };
  assert.equal((await call("POST", "/api/screens/pair", { code: reg.pairingCode, screenId: otherPlanned.id })).status, 404);
  const pr = await call("POST", "/api/screens/pair", { code: reg.pairingCode, screenId: sid });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  assert.equal(pr.body.id, sid);
  assert.equal(pr.body.planned, false);
  assert.equal(pr.body.name, "Front counter");
  assert.equal(pr.body.model, "Counter TV");

  // The TV now plays what was prepared, with the token it already had.
  const cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
  assert.equal(cfg.paired, true);
  assert.equal(cfg.screen.name, "Front counter");
  assert.equal(cfg.layers.text.blocks[0].text, "Grand opening");
  assert.deepEqual(cfg.schedules, [], "schedules aren't sent any more");
  const hb = (await call("POST", "/api/player/heartbeat", { playing: "" }, auth)).body;
  assert.equal(hb.paired, true);
  // Restarting the app (re-register) keeps it on the same screen.
  assert.equal((await call("POST", "/api/player/register", { deviceId: "android-planned-0001" })).body.paired, true);
  assert.equal((await call("GET", "/api/screens")).body.filter(s => s.id === sid).length, 1);

  // Replacing the TV: the new one takes over, the old one goes back to a pairing code.
  const reg2 = (await call("POST", "/api/player/register", { deviceId: "android-planned-0002", model: "New TV" })).body;
  assert.equal((await call("POST", "/api/screens/pair", { code: reg2.pairingCode, screenId: sid })).body.model, "New TV");
  const old = (await call("POST", "/api/player/register", { deviceId: "android-planned-0001" })).body;
  assert.equal(old.paired, false);
  assert.match(old.pairingCode, /^[A-HJ-NP-Z2-9]{6}$/);

  // Planned screens count toward the screen limit (2): one used, one more planned is fine, a third is not.
  assert.equal((await call("POST", "/api/screens/plan", { name: "Patio" })).status, 201);
  assert.match((await call("POST", "/api/screens/plan", { name: "Bar" })).body.error, /2 of 2/);
  assert.match((await call("POST", "/api/screens/pair", { code: old.pairingCode })).body.error, /2 of 2/);
});

test("layout templates and the AI designer (fake AI client, no paid calls)", async () => {
  const ai = require("../src/ai");
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const C = (await call("POST", "/api/customers", { name: "AI Taqueria" })).body;
  const O = (await call("POST", "/api/customers", { name: "AI Other" })).body;
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const up = async cid => { scopeId = cid; const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), "logo.png"); return (await call("POST", "/api/media", fd)).body[0]; };
  const otherImg = await up(O.id), logo = await up(C.id);
  scopeId = C.id;

  // Templates: a good set, each already a clean design.
  const tpl = (await call("GET", "/api/layer-templates")).body;
  assert.ok(tpl.length >= 10);
  for (const t of tpl) {
    assert.ok(t.id && t.name && t.category && t.description);
    assert.ok(t.layers.specials.enabled || t.layers.text.enabled, t.id + " has content");
    assert.deepEqual(Object.keys(t.layers), ["video", "background", "holidays", "guides", "specials", "text", "effects"]);
  }
  assert.equal(new Set(tpl.map(t => t.id)).size, tpl.length);

  // Off without a key.
  ai.setClient(null); delete process.env.ANTHROPIC_API_KEY;
  assert.equal((await call("GET", "/api/ai/status")).body.enabled, false);
  assert.equal((await call("POST", "/api/ai/design", { prompt: "Taco Tuesday" })).status, 503);

  // A fake Claude that answers with a design using one good and one foreign picture.
  let sent = null, answer = null;
  ai.setClient({ beta: { messages: { parse: async p => { sent = p; return answer; } } } });
  const block = (o = {}) => Object.assign({ kind: "text", text: "TACO TUESDAY", mediaId: null, position: "top", fs: 7, w: 0, font: "condensed", align: "center",
    bold: true, italic: false, color: "#ffffff", bg: "#dc2626", bgOpacity: 90, from: 0, to: 0 }, o);
  const design = {
    summary: "A bold Taco Tuesday screen.",
    video: { enabled: true, region: "left70" },
    specials: { enabled: true, heading: "Specials", position: "right", seconds: 8, accent: "#f59e0b", bg: "#111827", color: "#ffffff",
      items: [{ title: "3 tacos + drink", price: "$7.99", description: "", mediaId: null }] },
    text: { enabled: true, cycle: 0, blocks: [block(), block({ kind: "image", text: "", mediaId: logo.id, position: "top-left", w: 15 }),
      block({ kind: "image", text: "", mediaId: otherImg.id, position: "bottom-left", w: 15 })],
      ticker: { enabled: true, text: "Every Tuesday", position: "bottom", speed: "normal", size: "m", color: "#ffffff", bg: "#111827" } },
    effects: { enabled: true, type: "confetti", intensity: "light", color: "#ffffff" }
  };
  answer = { stop_reason: "end_turn", parsed_output: design };
  process.env.AI_DAILY_LIMIT = "3";
  assert.equal((await call("POST", "/api/ai/design", { prompt: "" })).status, 400);
  let r = await call("POST", "/api/ai/design", { prompt: "Taco Tuesday: 3 tacos + drink $7.99" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sent.model, "claude-opus-5-5");
  assert.equal(sent.fallbacks, "default");
  assert.ok(sent.output_config.format, "structured output");
  assert.match(sent.messages[0].content, /AI Taqueria/);
  assert.match(sent.messages[0].content, new RegExp("mediaId " + logo.id + ": logo"));
  assert.doesNotMatch(sent.messages[0].content, new RegExp("mediaId " + otherImg.id + ":"), "only this client's pictures are offered");
  assert.equal(r.body.summary, "A bold Taco Tuesday screen.");
  assert.equal(r.body.layers.video.region, "left70");
  assert.deepEqual(r.body.layers.text.blocks.map(b => b.kind), ["text", "image"], "another client's picture is dropped");
  assert.equal(r.body.layers.text.blocks[1].image.mediaId, logo.id);
  assert.equal(r.body.left, 2);

  // Content mode keeps the layout and takes only the words.
  const current = r.body.layers;
  current.text.blocks[0].position = "bottom-right"; current.text.blocks[0].x = 10; current.text.blocks[0].y = 20;
  answer = { stop_reason: "end_turn", parsed_output: { ...design, video: { enabled: true, region: "full" },
    specials: { ...design.specials, heading: "Hoy", items: [{ title: "Tres tacos", price: "$7.99", description: "con bebida", mediaId: null }] },
    text: { ...design.text, blocks: [block({ text: "MARTES DE TACOS", position: "center", fs: 3 })], ticker: { ...design.text.ticker, text: "Cada martes" } } } };
  r = await call("POST", "/api/ai/design", { prompt: "in Spanish", mode: "content", current });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(sent.messages[0].content, /Rewrite only the words/);
  const b0 = r.body.layers.text.blocks[0];
  assert.equal(b0.text, "MARTES DE TACOS");
  assert.deepEqual([b0.position, b0.x, b0.y, b0.fs], ["bottom-right", 10, 20, 7], "layout kept");
  assert.equal(r.body.layers.video.region, "left70", "video area kept");
  assert.equal(r.body.layers.text.blocks.length, 2, "picture kept");
  assert.equal(r.body.layers.specials.items[0].title, "Tres tacos");
  assert.equal(r.body.layers.text.ticker.text, "Cada martes");

  // A refusal is reported, and the daily limit holds.
  answer = { stop_reason: "refusal", parsed_output: null };
  assert.equal((await call("POST", "/api/ai/design", { prompt: "x" })).status, 422);
  const over = await call("POST", "/api/ai/design", { prompt: "x" });
  assert.equal(over.status, 429);
  assert.match(over.body.error, /all 3 AI requests/);
  scopeId = O.id;
  assert.equal((await call("GET", "/api/ai/status")).body.left, 3, "limits are per client");
  ai.setClient(null); delete process.env.AI_DAILY_LIMIT;
});

test("AI help: answers from the guide, keeps the chat, daily limit per login", async () => {
  const ai = require("../src/ai");
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  ai.setClient(null); delete process.env.ANTHROPIC_API_KEY;
  assert.equal((await call("GET", "/api/ai/help")).body.enabled, false);
  assert.equal((await call("POST", "/api/ai/help", { question: "How do I pair a TV?" })).status, 503);
  let sent = null;
  ai.setClient({ beta: { messages: { create: async p => { sent = p; return { stop_reason: "end_turn", content: [{ type: "text", text: "1. Go to **Screens → Add screen**." }] }; } } } });
  process.env.AI_HELP_DAILY_LIMIT = "4";
  assert.equal((await call("POST", "/api/ai/help", { question: "  " })).status, 400);
  const r = await call("POST", "/api/ai/help", { question: "How do I pair a TV?", page: "Screens · /screens",
    history: [{ role: "assistant", content: "skipped: must start with the user" }, { role: "user", content: "Hi" }, { role: "assistant", content: "Hello!" }, { role: "user", content: "unanswered, dropped" }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.answer, /Add screen/);
  assert.equal(r.body.left, 3);
  assert.match(sent.system[0].text, /Video walls/, "the guide is in the system prompt");
  assert.deepEqual(sent.system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(sent.messages.map(m => m.role), ["user", "assistant", "user"]);
  assert.match(sent.messages[2].content[0].text, /Screens · \/screens/);
  assert.match(sent.messages[2].content[0].text, /staff/);
  // A picture the person attached goes to the AI with the question.
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  assert.equal((await call("POST", "/api/ai/help", { question: "What's this?", image: "data:text/html;base64,PGI+" })).status, 400);
  assert.equal((await call("POST", "/api/ai/help", { question: "What's this?", image: "data:image/png;base64," + png.toString("base64") })).status, 200);
  let last = sent.messages[sent.messages.length - 1].content;
  assert.equal(last[0].type, "image"); assert.equal(last[0].source.media_type, "image/png");
  assert.match(last[1].text, /Attached: a screenshot or photo/);
  // The TV's latest screenshot, for a screen the login can see.
  const C = (await call("POST", "/api/customers", { name: "Help Shop" })).body;
  scopeId = C.id;
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-help-0001" })).body;
  const scr = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, name: "Front TV" })).body;
  await call("POST", "/api/ai/help", { question: "What's on it?", screenId: scr.id });
  last = sent.messages[sent.messages.length - 1].content;
  assert.equal(last.length, 1); assert.match(last[0].text, /no screenshot yet/);
  assert.equal((await call("POST", "/api/player/screenshot", png, { authorization: "Bearer " + reg.token, "content-type": "image/png" })).status, 200);
  await call("POST", "/api/ai/help", { question: "What's on it?", screenId: scr.id });
  last = sent.messages[sent.messages.length - 1].content;
  assert.equal(last[0].source.data, png.toString("base64"));
  assert.match(last[1].text, /latest screenshot from the TV "Front TV"/);
  assert.equal((await call("POST", "/api/ai/help", { question: "Over the limit" })).status, 429);
  scopeId = null;
  ai.setClient(null); delete process.env.AI_HELP_DAILY_LIMIT;
});

test("video walls: tiles, cropped config per screen, sound from the first screen, per client", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Wall Shop" })).body;
  const B = (await call("POST", "/api/customers", { name: "Wall Other" })).body;
  scopeId = A.id;
  const own = (await call("POST", "/api/playlists", { name: "Own" })).body;
  const big = (await call("POST", "/api/playlists", { name: "Big picture" })).body;
  const pair = async dev => {
    const reg = (await call("POST", "/api/player/register", { deviceId: dev })).body;
    const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode, playlistId: own.id })).body;
    return { s, auth: { authorization: "Bearer " + reg.token } };
  };
  const left = await pair("android-wall-0001"), right = await pair("android-wall-0002"), extra = await pair("android-wall-0003");

  assert.equal((await call("POST", "/api/walls", { name: "" })).status, 400);
  const w = (await call("POST", "/api/walls", { name: "Window", cols: 2, rows: 1, playlistId: big.id, bezel: 0.8 })).body;
  assert.deepEqual([w.cols, w.rows, w.bezel, w.fit, w.playlistName], [2, 1, 0.8, "fill", "Big picture"]);

  // Bad placements are refused.
  const put = tiles => call("PUT", "/api/walls/" + w.id + "/screens", { tiles });
  assert.equal((await put([{ screenId: left.s.id, col: 2, row: 0 }])).status, 400, "outside the grid");
  assert.equal((await put([{ screenId: left.s.id, col: 0, row: 0 }, { screenId: right.s.id, col: 0, row: 0 }])).status, 400, "same spot");
  assert.equal((await put([{ screenId: left.s.id, col: 0, row: 0 }, { screenId: left.s.id, col: 1, row: 0 }])).status, 400, "screen twice");
  const placed = (await put([{ screenId: left.s.id, col: 0, row: 0 }, { screenId: right.s.id, col: 1, row: 0 }])).body;
  assert.equal(placed.tiles.length, 2);

  // Each screen gets the wall's playlist and its own tile; only the first one has sound; no schedule or layers.
  await call("PATCH", "/api/screens/" + right.s.id, { volume: 80 });
  const lc = (await call("GET", "/api/player/config", undefined, left.auth)).body;
  const rc = (await call("GET", "/api/player/config", undefined, right.auth)).body;
  assert.equal(lc.defaultPlaylist.name, "Big picture");
  assert.deepEqual(lc.wall, { id: w.id, cols: 2, rows: 1, col: 0, row: 0, bezel: 0.8, fit: "fill" });
  assert.deepEqual([rc.wall.col, rc.wall.row, rc.screen.volume], [1, 0, 0]);
  assert.equal(lc.screen.volume, 100);
  assert.deepEqual(rc.schedules, []);
  assert.equal(rc.layers.text.enabled, false);
  // The heartbeat carries the portal's clock, so the screens can play in step.
  const hb = (await call("POST", "/api/player/heartbeat", {}, left.auth)).body;
  assert.ok(Math.abs(hb.serverTime - Date.now()) < 5000);
  // The screen page says which wall it's in.
  const sp = (await call("GET", "/api/screens/" + left.s.id)).body;
  assert.deepEqual([sp.wallName, sp.wallCol, sp.wallRow], ["Window", 0, 0]);

  // Making the grid smaller lets go of screens that no longer fit; they go back to their own playlist.
  const small = (await call("PATCH", "/api/walls/" + w.id, { cols: 1 })).body;
  assert.deepEqual(small.tiles.map(t => t.screenId), [left.s.id]);
  const rc2 = (await call("GET", "/api/player/config", undefined, right.auth)).body;
  assert.equal(rc2.wall, undefined);
  assert.equal(rc2.defaultPlaylist, null, "back to its own design");
  // Moving a screen to another wall takes it out of the first.
  const w2 = (await call("POST", "/api/walls", { name: "Counter", cols: 2, rows: 2 })).body;
  await call("PUT", "/api/walls/" + w2.id + "/screens", { tiles: [{ screenId: left.s.id, col: 1, row: 1 }, { screenId: extra.s.id, col: 0, row: 0 }] });
  assert.equal((await call("GET", "/api/walls/" + w.id)).body.tiles.length, 0);

  // Another client can't see or use it.
  scopeId = B.id;
  assert.equal((await call("GET", "/api/walls/" + w2.id)).status, 404);
  assert.equal((await call("GET", "/api/walls")).body.length, 0);
  scopeId = A.id;
  // Deleting a wall frees its screens.
  await call("DELETE", "/api/walls/" + w2.id);
  assert.equal((await call("GET", "/api/player/config", undefined, extra.auth)).body.wall, undefined);
  scopeId = null;
});

test("text and pictures: timeline rows and entrance/exit transitions are kept and cleaned", () => {
  const { sanitizeLayers } = require("../src/layers");
  const img = { kind: "image", mediaId: 5, w: 30 };
  const out = sanitizeLayers({ text: { enabled: true, cycle: 20, blocks: [
    { ...img, track: 2, from: 0, to: 6, enter: "small", exit: "left", td: 0.8 },
    { ...img, track: 2, from: 5, to: 11, enter: "warp", exit: "big", td: 99 },
    { kind: "text", text: "Old block" }
  ] } }, () => true).text.blocks;
  assert.deepEqual(out.map(b => [b.track, b.from, b.to, b.enter, b.exit, b.td]),
    [[2, 0, 6, "small", "left", 0.8], [2, 5, 11, "none", "big", 5], [2, 0, 0, "none", "none", 1]]);
  const fx = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "OPEN", fx: "neon", fxColor: "#ec4899" }, { kind: "text", text: "x", fx: "lasers", fxColor: "red" }] } }, () => true).text.blocks;
  assert.deepEqual(fx.map(b => [b.fx, b.fxColor]), [["neon", "#ec4899"], ["none", "#facc15"]]);
  // Locked groups on the timeline.
  const g = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "a", grp: 3 }, { kind: "text", text: "b", grp: "x" }, { kind: "text", text: "c", grp: 5000 }] } }, () => true).text.blocks;
  assert.deepEqual(g.map(b => b.grp), [3, 0, 999]);
  // Over / under the Specials panel.
  const st = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "a", above: true }, { kind: "text", text: "b" }, { kind: "text", text: "c", above: "yes" }] } }, () => true).text.blocks;
  assert.deepEqual(st.map(b => b.above), [true, false, true]);
  // Spacing: whole text, parts (letter spacing) and lines (line spacing), cleaned.
  const sp = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "Feliz Navidad\na todos", ls: 9, lh: 0.1,
    runs: [{ s: 6, e: 13, ls: 0.4 }, { s: 5, e: 2, ls: 1 }, "x"], llh: [null, 1.6, "abc", 99] }] } }, () => true).text.blocks[0];
  assert.equal(sp.ls, 2);
  assert.equal(sp.lh, 0.5);
  assert.deepEqual(sp.runs, [{ s: 6, e: 13, ls: 0.4 }]);
  // Fine letter spacing (0.01 em steps) is kept as it is.
  const fine = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "abc", ls: 0.15, runs: [{ s: 0, e: 2, ls: 0.02 }] }] } }, () => true).text.blocks[0];
  assert.deepEqual([fine.ls, fine.runs[0].ls], [0.15, 0.02]);
  assert.deepEqual(sp.llh, [null, 1.6, null, 4]);
  // Thickness: whole text 100-900 (0 = bold / normal) and parts.
  const wt = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "CARNE BEEF", wt: 2000, wruns: [{ s: 6, e: 10, wt: 850 }, { s: 1, e: 1, wt: 300 }] }, { kind: "text", text: "x", wt: "abc" }] } }, () => true).text.blocks;
  assert.equal(wt[0].wt, 900);
  assert.deepEqual(wt[0].wruns, [{ s: 6, e: 10, wt: 850 }]);
  assert.equal(wt[1].wt, 0);
  // Colour, font and size for parts of a text: bad values dropped; size is times the text's size (0.2-5).
  const pt = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "Big SALE today",
    cruns: [{ s: 4, e: 8, c: "#FF0000" }, { s: 0, e: 3, c: "red" }],
    fruns: [{ s: 4, e: 8, f: "serif" }, { s: 9, e: 14, f: "c:7" }, { s: 0, e: 3, f: "comic" }],
    zruns: [{ s: 4, e: 8, z: 1.5 }, { s: 0, e: 3, z: 99 }, { s: 9, e: 14, z: 1 }] }] } }, () => true).text.blocks[0];
  assert.deepEqual(pt.cruns, [{ s: 4, e: 8, c: "#ff0000" }]);
  assert.deepEqual(pt.fruns, [{ s: 4, e: 8, f: "serif" }, { s: 9, e: 14, f: "c:7" }]);
  assert.deepEqual(pt.zruns, [{ s: 4, e: 8, z: 1.5 }, { s: 0, e: 3, z: 5 }]);
  // Up / down placement of parts: top / middle / bottom, or a nudge in em (-2..2); anything else dropped.
  const yp = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "$9.99 each",
    yruns: [{ s: 3, e: 5, v: "top" }, { s: 6, e: 8, v: 0.456 }, { s: 0, e: 1, v: "up" }, { s: 1, e: 2, v: 9 }, { s: 8, e: 9, v: 0 }] }] } }, () => true).text.blocks[0];
  assert.deepEqual(yp.yruns, [{ s: 3, e: 5, v: "top" }, { s: 6, e: 8, v: 0.46 }, { s: 1, e: 2, v: 2 }]);
  // An uploaded font used only on a part goes to the TV; one that's gone falls back to the text's font.
  const { withFonts } = require("../src/layers");
  const wf = withFonts({ text: { blocks: [{ kind: "text", text: "Big SALE today", font: "sans", fruns: [{ s: 4, e: 8, f: "c:7" }, { s: 9, e: 14, f: "c:8" }] }] } },
    id => (id === 7 ? { id: 7, name: "Brand", file: "f7.woff2" } : null));
  assert.deepEqual(wf.fonts.map(f => f.id), [7]);
  assert.deepEqual(wf.text.blocks[0].fruns, [{ s: 4, e: 8, f: "c:7" }]);
  // Vector shapes: kept without text; shape name, colours, see-through and border cleaned.
  const sh = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "shape", shape: "wave", w: 100, h: 18, fill: "#2563eb", fillOpacity: 40, stroke: "#facc15", sw: 1.5 },
    { kind: "shape", shape: "blob", fill: "red", sw: 99, fillOpacity: 300 }] } }, () => true).text.blocks;
  assert.equal(sh.length, 2);
  assert.deepEqual([sh[0].shape, sh[0].w, sh[0].h, sh[0].fill, sh[0].fillOpacity, sh[0].stroke, sh[0].sw, sh[0].bgOpacity], ["wave", 100, 18, "#2563eb", 40, "#facc15", 1.5, 0]);
  assert.deepEqual([sh[1].shape, sh[1].fill, sh[1].sw, sh[1].fillOpacity], ["square", "#dc2626", 10, 100]);
  // Turned any angle (kept between -180 and 180), bigger than the screen, partly off it.
  const big = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "shape", shape: "wave", rot: 270, w: 350, h: 500, x: -120, y: 150 },
    { kind: "shape", shape: "circle", rot: -45.25 }, { kind: "image", mediaId: 1, w: 350, x: -999, y: 0 }] } }, () => true).text.blocks;
  assert.deepEqual([big[0].rot, big[0].w, big[0].h, big[0].x, big[0].y], [-90, 350, 400, -120, 150]);
  assert.equal(big[1].rot, -45.2);
  assert.deepEqual([big[2].w, big[2].x], [100, -300], "pictures stay at most the screen's width");
  // Locked at the bottom: always first in the list and never over the Specials panel; text can't be locked.
  const lk = sanitizeLayers({ text: { enabled: true, blocks: [{ kind: "text", text: "Hi", locked: true }, { kind: "shape", shape: "circle" },
    { kind: "image", mediaId: 1, locked: true, above: true }] } }, () => true).text.blocks;
  assert.deepEqual(lk.map(b => [b.kind, b.locked, b.above]), [["image", true, false], ["text", false, false], ["shape", false, false]]);
  // Transitions: the new "flip" is kept, unknown ones become "none".
  const tr = sanitizeLayers({ text: { enabled: true, cycle: 30, blocks: [{ kind: "text", text: "A", exit: "flip", enter: "wobble", from: 0, to: 12 }] } }, () => true).text.blocks[0];
  assert.deepEqual([tr.exit, tr.enter], ["flip", "none"]);
});

test("player app crashes are reported, even before pairing, and listed for admins", async () => {
  cookie = ""; scopeId = null;
  const bad = await call("POST", "/api/player/crash", { deviceId: "x" });
  assert.equal(bad.status, 400);
  const ok = await call("POST", "/api/player/crash", { deviceId: "android-crash-0001", appVersion: "1.2.9", android: "9 (SDK 28)", model: "Amazon AFTMM",
    error: "java.lang.NoSuchMethodError: boom", trace: "at com.signage.player.MainActivity.onCreate", stopped: true });
  assert.equal(ok.status, 200);
  assert.equal((await call("GET", "/api/app-crashes")).status, 401);
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const list = (await call("GET", "/api/app-crashes")).body;
  assert.equal(list[0].model, "Amazon AFTMM");
  assert.equal(list[0].stopped, true);
  assert.equal(list[0].screenName, null);
  // Too many from one device are refused.
  let last;
  for (let i = 0; i < 12; i++) last = await call("POST", "/api/player/crash", { deviceId: "android-crash-0002", error: "x" });
  assert.equal(last.status, 429);
});

test("designs saved as templates: per client with pictures, or shared without", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const A = (await call("POST", "/api/customers", { name: "Tpl Shop A" })).body, B = (await call("POST", "/api/customers", { name: "Tpl Shop B" })).body;
  scopeId = A.id;
  const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), "A logo.png");
  const logo = (await call("POST", "/api/media", fd)).body[0];
  const layers = { text: { enabled: true, cycle: 0, blocks: [{ kind: "text", text: "Lunch", fx: "neon" }, { kind: "image", mediaId: logo.id, w: 20 }] }, effects: { enabled: true, type: "plane", mediaId: logo.id } };
  assert.equal((await call("POST", "/api/layer-templates", { name: "", layers })).status, 400);
  const mine = await call("POST", "/api/layer-templates", { name: "Lunch board", description: "Weekdays", layers });
  assert.equal(mine.status, 201);
  assert.equal(mine.body.category, "My templates");
  assert.equal(mine.body.layers.text.blocks[1].image.name, "A logo");
  const shared = (await call("POST", "/api/layer-templates", { name: "Shared lunch", shared: true, layers })).body;
  assert.equal(shared.category, "Global templates");
  assert.equal(shared.global, true);
  // Global templates are complete: the client's picture is copied into global media (one copy, used twice).
  assert.equal(shared.layers.text.blocks.length, 2, "picture kept");
  assert.equal(shared.copiedToGlobal, 1);
  const gCopy = shared.layers.text.blocks[1].mediaId;
  assert.notEqual(gCopy, logo.id);
  assert.equal(shared.layers.effects.mediaId, gCopy);
  // (Clean up: the other tests upload the same picture and expect it to be the client's own.)
  assert.equal((await call("DELETE", "/api/layer-templates/" + shared.savedId)).status, 200);
  assert.equal((await call("DELETE", "/api/media/" + gCopy)).status, 200);
  await call("POST", "/api/layer-templates", { name: "Shared lunch", shared: true, layers: { text: { enabled: true, blocks: [{ kind: "text", text: "Lunch" }] } } });
  let list = (await call("GET", "/api/layer-templates")).body;
  assert.deepEqual(list.slice(0, 2).map(t => t.name).sort(), ["Lunch board", "Shared lunch"]);
  assert.ok(list.length > 10, "ready-made templates still there");
  // Client B sees the shared one but not A's.
  scopeId = B.id;
  list = (await call("GET", "/api/layer-templates")).body;
  assert.ok(list.some(t => t.name === "Shared lunch"));
  assert.ok(!list.some(t => t.name === "Lunch board"));
  // A client login can't remove another client's template, only its own.
  const pw = "client-pass-123";
  const u = await call("POST", "/api/users", { email: "tplb@test.local", password: pw, role: "admin", customerId: B.id });
  assert.ok(u.status < 300, JSON.stringify(u.body));
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "tplb@test.local", password: pw });
  assert.equal((await call("DELETE", "/api/layer-templates/" + mine.body.savedId)).status, 404);
  const own = (await call("POST", "/api/layer-templates", { name: "B board", layers: { text: { enabled: true, blocks: [{ kind: "text", text: "Hi" }] } } })).body;
  assert.equal(own.canDelete, true);
  assert.equal((await call("GET", "/api/layer-templates")).body.find(t => t.name === "Shared lunch").canDelete, false);
  assert.equal((await call("DELETE", "/api/layer-templates/" + own.savedId)).status, 200);
  cookie = ""; scopeId = null;
});

test("wall effects: saved, cleaned, sent to each screen with its part of the wall", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Santa Shop" })).body;
  scopeId = A.id;
  const pair = async dev => {
    const reg = (await call("POST", "/api/player/register", { deviceId: dev })).body;
    const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body;
    return { s, auth: { authorization: "Bearer " + reg.token } };
  };
  const a = await pair("android-wallfx-0001"), b = await pair("android-wallfx-0002");
  const w = (await call("POST", "/api/walls", { name: "Xmas", cols: 2, rows: 1, bezel: 1.5 })).body;
  assert.equal(w.effects.enabled, false);
  await call("PUT", "/api/walls/" + w.id + "/screens", { tiles: [{ screenId: a.s.id, col: 0, row: 0 }, { screenId: b.s.id, col: 1, row: 0 }] });
  // Unknown values are cleaned: bad type -> default, "every" kept within 10..300 seconds.
  const saved = (await call("PATCH", "/api/walls/" + w.id, { effects: { enabled: true, type: "santa", every: 5, snow: false, intensity: "loud" } })).body;
  const one = { type: "santa", intensity: "medium", color: "#ffffff", every: 10, snow: false, shape: "mixed", pattern: "twinkle", rain: 3, wipe: 10, banner: "", mediaId: null, bannerBg: "#ffffff", bannerColor: "#b91c1c", from: 0, to: 0 };
  assert.deepEqual(saved.effects, { enabled: true, ...one, image: null, items: [{ ...one, image: null }] });
  const cb = (await call("GET", "/api/player/config", undefined, b.auth)).body;
  assert.equal(cb.layers.effects.type, "santa");
  assert.deepEqual(cb.layers.view, { cols: 2, rows: 1, col: 1, row: 0, gap: 0.015, design: false }); // no wall design yet
  assert.equal(cb.layers.text.enabled, false);
  // Changing other settings keeps the effects.
  await call("PATCH", "/api/walls/" + w.id, { name: "Christmas" });
  assert.equal((await call("GET", "/api/walls/" + w.id)).body.effects.type, "santa");
  assert.equal((await call("PATCH", "/api/walls/" + w.id, { effects: { enabled: true, type: "nonsense" } })).body.effects.type, "snow");
  // Single screens can use the new scene effects too.
  await call("PUT", "/api/walls/" + w.id + "/screens", { tiles: [] });
  await call("PUT", "/api/screens/" + a.s.id + "/layers", { effects: { enabled: true, type: "fireworks" } });
  const ca = (await call("GET", "/api/player/config", undefined, a.auth)).body;
  assert.equal(ca.layers.effects.type, "fireworks");
  assert.equal(ca.layers.view, undefined);
  scopeId = null;
});

test("plane effect: banner text and the client's own logo reach the screens", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const upload = async name => { const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), name + ".png"); return (await call("POST", "/api/media", fd)).body[0]; };
  const other = (await call("POST", "/api/customers", { name: "Other Shop" })).body;
  scopeId = other.id;
  const foreign = await upload("Not yours");
  const A = (await call("POST", "/api/customers", { name: "Plane Shop" })).body;
  scopeId = A.id;
  const logo = await upload("Logo");
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-plane-0001" })).body;
  const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body;
  const auth = { authorization: "Bearer " + reg.token };
  // Single screen: banner text is trimmed to 60 characters, the logo is attached for preview and caching.
  await call("PUT", "/api/screens/" + s.id + "/layers", { effects: { enabled: true, type: "plane", banner: "x".repeat(80), mediaId: logo.id, bannerBg: "#000000", bannerColor: "#ffff00" } });
  let ef = (await call("GET", "/api/player/config", undefined, auth)).body.layers.effects;
  assert.equal(ef.type, "plane");
  assert.equal(ef.banner.length, 60);
  assert.equal(ef.bannerBg, "#000000");
  assert.equal(ef.image.sha256, logo.sha256);
  // Another client's picture is refused.
  await call("PUT", "/api/screens/" + s.id + "/layers", { effects: { enabled: true, type: "plane", banner: "Hi", mediaId: foreign.id } });
  ef = (await call("GET", "/api/player/config", undefined, auth)).body.layers.effects;
  assert.equal(ef.mediaId, null);
  assert.equal(ef.image, null);
  // Video wall: same banner, across the screens.
  const w = (await call("POST", "/api/walls", { name: "Front", cols: 1, rows: 1 })).body;
  await call("PUT", "/api/walls/" + w.id + "/screens", { tiles: [{ screenId: s.id, col: 0, row: 0 }] });
  assert.equal((await call("PATCH", "/api/walls/" + w.id, { effects: { enabled: true, type: "plane", banner: "Sale", mediaId: foreign.id } })).body.effects.mediaId, null);
  const saved = (await call("PATCH", "/api/walls/" + w.id, { effects: { enabled: true, type: "plane", banner: "Sale", mediaId: logo.id } })).body;
  assert.equal(saved.effects.image.name, "Logo");
  ef = (await call("GET", "/api/player/config", undefined, auth)).body.layers.effects;
  assert.equal(ef.banner, "Sale");
  assert.equal(ef.image.sha256, logo.sha256);
  // Deleting the picture drops it from the banner.
  await call("DELETE", "/api/media/" + logo.id);
  ef = (await call("GET", "/api/player/config", undefined, auth)).body.layers.effects;
  assert.equal(ef.image, null);
  scopeId = null;
});

test("design slides: a template as a playlist slide, with its pictures, editable in the designer", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const upload = async name => { const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), name + ".png"); return (await call("POST", "/api/media", fd)).body[0]; };
  const other = (await call("POST", "/api/customers", { name: "Slide Other" })).body;
  scopeId = other.id;
  const foreign = await upload("Not yours");
  const A = (await call("POST", "/api/customers", { name: "Slide Shop" })).body;
  scopeId = A.id;
  const pic = await upload("Taco photo");
  // A template becomes a slide: video layer off, own pictures kept, other clients' pictures dropped.
  const r = await call("POST", "/api/media/widget", { type: "design", name: "Menu board", config: { bg: "#112233", layers: {
    video: { enabled: true, region: "right70" },
    text: { enabled: true, blocks: [{ kind: "text", text: "Tacos $3" }, { kind: "image", mediaId: pic.id }, { kind: "image", mediaId: foreign.id }] } } } });
  assert.equal(r.status, 201);
  const m = r.body;
  assert.equal(m.kind, "widget");
  assert.equal(m.widget.type, "design");
  assert.equal(m.widget.config.bg, "#112233");
  assert.equal(m.widget.config.layers.video.enabled, false);
  assert.deepEqual(m.widget.config.layers.text.blocks.map(b => b.kind), ["text", "image"]);
  assert.equal(m.widget.config.layers.text.blocks[1].image.name, "Taco photo");
  const pl = (await call("POST", "/api/playlists", { name: "Slides" })).body;
  await call("PUT", "/api/playlists/" + pl.id, { name: "Slides", items: [{ mediaId: m.id, duration: 12 }] });
  // Edit in the designer: new words, new background.
  const s = (await call("GET", "/api/slides/" + m.id)).body;
  assert.equal(s.name, "Menu board");
  assert.equal(s.usedIn[0].name, "Slides");
  s.layers.text.blocks[0].text = "Tacos $4";
  s.layers.video.enabled = true;
  const saved = await call("PUT", "/api/slides/" + m.id + "/layers", { layers: s.layers, bg: "#000000" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.video.enabled, false, "slides never have a video layer");
  const again = (await call("GET", "/api/slides/" + m.id)).body;
  assert.equal(again.layers.text.blocks[0].text, "Tacos $4");
  assert.equal(again.bg, "#000000");
  // Not a design slide → 404; another client's slide → 404.
  const clock = (await call("POST", "/api/media/widget", { type: "clock", config: {} })).body;
  assert.equal((await call("GET", "/api/slides/" + clock.id)).status, 404);
  scopeId = other.id;
  assert.equal((await call("GET", "/api/slides/" + m.id)).status, 404);
  scopeId = null;
});

test("media library categories: automatic from the file type, upload into a category, move between them", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const C = (await call("POST", "/api/customers", { name: "Category Shop" })).body;
  scopeId = C.id;
  const up = async (name, type, category) => {
    const fd = new FormData(); if (category) fd.append("category", category);
    fd.append("files", new Blob([png], { type }), name); return (await call("POST", "/api/media", fd)).body[0];
  };
  const p = await up("logo.png", "image/png");
  assert.equal(p.category, "png", "PNG files on their own");
  const j = await up("photo.jpg", "image/jpeg");
  assert.equal(j.category, "picture");
  const bg = await up("wall.jpg", "image/jpeg", "background");
  assert.equal(bg.category, "background", "uploaded from the Backgrounds tab");
  assert.equal((await up("x.png", "image/png", "nonsense")).category, "png", "unknown category → automatic");
  const web = (await call("POST", "/api/media/web", { url: "https://example.com/" })).body;
  assert.equal(web.category, "web");
  // Move: picture → shape, back to automatic, unknown refused.
  assert.equal((await call("PATCH", "/api/media/" + j.id, { category: "shape" })).body.category, "shape");
  assert.equal((await call("PATCH", "/api/media/" + j.id, { category: "auto" })).body.category, "picture");
  assert.equal((await call("PATCH", "/api/media/" + j.id, { category: "video" })).status, 400);
  const list = (await call("GET", "/api/media")).body;
  assert.deepEqual(list.map(m => m.category).sort(), ["background", "picture", "png", "png", "web"]);
  scopeId = null;
});

test("widgets on a design: the client's own widgets only, attached for the preview and the TV", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const other = (await call("POST", "/api/customers", { name: "Widget Other" })).body;
  scopeId = other.id;
  const foreign = (await call("POST", "/api/media/widget", { type: "message", name: "Not yours", config: { text: "x" } })).body;
  const A = (await call("POST", "/api/customers", { name: "Widget Shop" })).body;
  scopeId = A.id;
  const clock = (await call("POST", "/api/media/widget", { type: "clock", name: "Front clock", config: {} })).body;
  assert.equal(clock.widget.config.bgOpacity, 100, "solid background unless asked");
  const seeThrough = (await call("POST", "/api/media/widget", { type: "clock", config: { bgOpacity: 30 } })).body;
  assert.equal(seeThrough.widget.config.bgOpacity, 30);
  assert.equal((await call("POST", "/api/media/widget", { type: "clock", config: { bgOpacity: 500 } })).body.widget.config.bgOpacity, 100);
  const slide = (await call("POST", "/api/media/widget", { type: "design", name: "Slide", config: { layers: {} } })).body;
  const reg = (await call("POST", "/api/player/register", { deviceId: "android-wblock-0001" })).body;
  const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body;
  const put = await call("PUT", "/api/screens/" + s.id + "/layers", { text: { enabled: true, blocks: [
    { kind: "widget", mediaId: clock.id, x: 60, y: 5, w: 30, h: 16 },
    { kind: "widget", mediaId: foreign.id, x: 0, y: 0 },
    { kind: "widget", mediaId: slide.id, x: 0, y: 0 }] } });
  assert.equal(put.status, 200);
  const b = put.body.text.blocks;
  assert.equal(b.length, 1, "another client's widget and a design slide can't be placed");
  assert.deepEqual([b[0].kind, b[0].mediaId, b[0].w, b[0].h, b[0].widget.type, b[0].widgetName], ["widget", clock.id, 30, 16, "clock", "Front clock"]);
  // The TV gets the widget's settings with the design.
  const cfg = (await call("GET", "/api/player/config", undefined, { authorization: "Bearer " + reg.token })).body;
  assert.equal(cfg.layers.text.blocks[0].widget.type, "clock");
  // Deleting the widget drops it from the design.
  await call("DELETE", "/api/media/" + clock.id);
  assert.equal((await call("GET", "/api/screens/" + s.id + "/layers")).body.text.blocks.length, 0);
  scopeId = null;
});

test("wall design: one design across the wall, each screen gets the whole design plus its part", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Wall Design Shop" })).body;
  scopeId = A.id;
  const pair = async dev => { const reg = (await call("POST", "/api/player/register", { deviceId: dev })).body; const s = (await call("POST", "/api/screens/pair", { code: reg.pairingCode })).body; return { s, auth: { authorization: "Bearer " + reg.token } }; };
  const l = await pair("android-walldesign-01"), r = await pair("android-walldesign-02");
  const w = (await call("POST", "/api/walls", { name: "Menu wall", cols: 2, rows: 1 })).body;
  await call("PUT", "/api/walls/" + w.id + "/screens", { tiles: [{ screenId: l.s.id, col: 0, row: 0 }, { screenId: r.s.id, col: 1, row: 0 }] });
  const put = await call("PUT", "/api/walls/" + w.id + "/layers", { background: "#7c2d12", text: { enabled: true, blocks: [{ kind: "text", text: "MENU", x: 40, y: 10, fs: 8 }] } });
  assert.equal(put.status, 200);
  const got = (await call("GET", "/api/walls/" + w.id)).body;
  assert.equal(got.layers.text.blocks[0].text, "MENU");
  assert.deepEqual(got.layersOn, ["text"]);
  for (const [t, col] of [[l, 0], [r, 1]]) {
    const cfg = (await call("GET", "/api/player/config", undefined, t.auth)).body;
    assert.equal(cfg.layers.text.blocks[0].text, "MENU", "every screen gets the whole design");
    assert.equal(cfg.layers.background, "#7c2d12");
    assert.deepEqual([cfg.layers.view.col, cfg.layers.view.design], [col, true]);
    assert.equal(cfg.layers.video.enabled, false, "no pictures / videos on this wall: no video layer");
  }
  // A video on the wall design: the file is attached for downloading; sound only from the top-left TV.
  const vfd = new FormData(); vfd.append("files", new Blob([Buffer.from("1a45dfa3", "hex")], { type: "video/webm" }), "promo.webm");
  const vid = (await call("POST", "/api/media", vfd)).body[0];
  await call("PUT", "/api/walls/" + w.id + "/layers", { text: { enabled: true, blocks: [{ kind: "video", mediaId: vid.id, x: 30, y: 10, w: 80, h: 45, sound: true, fit: "contain" }] } });
  const lv = (await call("GET", "/api/player/config", undefined, l.auth)).body.layers.text.blocks[0];
  const rv = (await call("GET", "/api/player/config", undefined, r.auth)).body.layers.text.blocks[0];
  assert.deepEqual([lv.kind, lv.w, lv.h, lv.fit, lv.image.sha256, lv.sound], ["video", 80, 45, "contain", vid.sha256, true]);
  assert.equal(rv.sound, false, "the right TV doesn't echo the sound");
  // Another client can't change it.
  const B = (await call("POST", "/api/customers", { name: "Wall Design Other" })).body;
  scopeId = B.id;
  assert.equal((await call("PUT", "/api/walls/" + w.id + "/layers", { text: { enabled: false } })).status, 404);
  // …nor use this client's video in its own designs.
  const bReg = (await call("POST", "/api/player/register", { deviceId: "android-walldesign-b1" })).body;
  const bs = (await call("POST", "/api/screens/pair", { code: bReg.pairingCode })).body;
  assert.equal((await call("PUT", "/api/screens/" + bs.id + "/layers", { text: { enabled: true, blocks: [{ kind: "video", mediaId: vid.id }] } })).body.text.blocks.length, 0);
  scopeId = null;
});

test("sign up: a new client makes their own account and only sees their own side", async () => {
  const saved = { cookie, scopeId };
  cookie = ""; scopeId = null;
  try {
    assert.equal((await call("GET", "/api/auth/signup")).body.open, true);
    assert.equal((await call("GET", "/api/auth/signup")).body.trialDays, 30);
    const noAgree = await call("POST", "/api/auth/signup", { business: "Cafe Sol", name: "Ana", email: "ana2@cafesol.test", password: "longenough1" });
    assert.equal(noAgree.status, 400);
    assert.match(noAgree.body.error, /tick the box/);
    assert.equal((await call("POST", "/api/auth/signup", { business: "Cafe Sol", name: "Ana", email: "bad", password: "longenough1", agree: true })).status, 400);
    assert.equal((await call("POST", "/api/auth/signup", { business: "Cafe Sol", name: "Ana", email: "ana@cafesol.test", password: "short", agree: true })).status, 400);
    assert.equal((await call("POST", "/api/auth/signup", { business: "Cafe Sol", name: "Ana", email: "admin@test.local", password: "longenough1", agree: true })).status, 400, "email already used");
    const r = await call("POST", "/api/auth/signup", { business: "Cafe Sol", name: "Ana", email: "Ana@CafeSol.test", phone: "555-0100", password: "longenough1", agree: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.isStaff, false);
    assert.equal(r.body.user.role, "admin");
    assert.equal(r.body.user.customerName, "Cafe Sol");
    assert.ok(cookie, "logged in right away");
    assert.equal((await call("GET", "/api/auth/me")).body.user.email, "ana@cafesol.test");
    assert.equal((await call("GET", "/api/customers")).status, 403, "no staff pages");
    assert.equal((await call("GET", "/api/dashboard")).status, 200);
    cookie = "";
    const again = await call("POST", "/api/auth/login", { email: "ana@cafesol.test", password: "longenough1" });
    assert.equal(again.status, 200);
  } finally { cookie = saved.cookie; scopeId = saved.scopeId; }
});

test("forgot password: emailed one-time link sets a new password and logs out everywhere", async () => {
  const { setMailer } = require("../src/adminRoutes");
  const sent = [];
  setMailer({ configured: true, async send(m) { sent.push(m); } });
  const saved = { cookie, scopeId };
  cookie = ""; scopeId = null;
  try {
    // A login to reset (made through sign-up).
    await call("POST", "/api/auth/signup", { business: "Reset Co", name: "Bo", email: "bo@reset.test", password: "first-pass-1", agree: true });
    const oldCookie = cookie; cookie = "";
    assert.equal((await call("POST", "/api/auth/forgot", { email: "nobody@reset.test" })).status, 200, "same answer for unknown emails");
    assert.equal((await call("POST", "/api/auth/forgot", { email: "BO@reset.test" })).status, 200);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(sent.length, 1, "only the real account gets an email");
    assert.equal(sent[0].to, "bo@reset.test");
    const token = (sent[0].text.match(/#\/reset\/([\w-]+)/) || [])[1];
    assert.ok(token, sent[0].text);
    assert.match(sent[0].text, /^.*https:\/\/signage\.precom\.net\/#\/reset\//m);
    assert.equal((await call("GET", "/api/auth/reset?t=" + token)).body.email, "bo@reset.test");
    assert.equal((await call("POST", "/api/auth/reset", { token, password: "short" })).status, 400);
    assert.equal((await call("POST", "/api/auth/reset", { token: "x".repeat(40), password: "new-pass-123" })).status, 400);
    assert.equal((await call("POST", "/api/auth/reset", { token, password: "new-pass-123" })).status, 200);
    assert.equal((await call("POST", "/api/auth/reset", { token, password: "again-pass-123" })).status, 400, "link works once");
    assert.equal((await call("POST", "/api/auth/login", { email: "bo@reset.test", password: "first-pass-1" })).status, 401);
    cookie = "";
    assert.equal((await call("POST", "/api/auth/login", { email: "bo@reset.test", password: "new-pass-123" })).status, 200);
    cookie = oldCookie;
    assert.equal((await call("GET", "/api/auth/me")).status, 401, "old sessions are logged out");
    // Without email set up it says to ask for help.
    setMailer({ configured: false, async send() { throw new Error("no"); } });
    cookie = "";
    assert.equal((await call("POST", "/api/auth/forgot", { email: "bo@reset.test" })).status, 400);
  } finally { cookie = saved.cookie; scopeId = saved.scopeId; }
});

test("self sign-up client opens their billing setup page; screen limit follows what they pay for", async () => {
  const http = require("node:http");
  const KEY = "b".repeat(40);
  let status = "pending", screens = 1;
  const calls = [];
  const fake = http.createServer((req, res) => {
    let body = ""; req.on("data", d => body += d);
    req.on("end", () => {
      calls.push([req.method, req.url, req.headers.authorization, body]);
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer " + KEY) { res.statusCode = 401; return res.end("{}"); }
      if (req.url === "/api/integration/self-signup") return res.end(JSON.stringify({ id: "sg-" + JSON.parse(body).signageId, portalUrl: "https://billing.test/s/TOKEN", setupDone: false }));
      if (req.url === "/api/integration/billing-status") {
        const su = calls.find(x => x[1] === "/api/integration/self-signup");
        if (!su) return res.end(JSON.stringify({ clients: [] }));
        const c = JSON.parse(su[3]);
        return res.end(JSON.stringify({ clients: [{ id: "sg-" + c.signageId, name: c.name, status, screens, plan: "Basic", monthly: 35 * screens }] }));
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise(r => fake.listen(0, r));
  process.env.BILLING_URL = "http://127.0.0.1:" + fake.address().port; process.env.BILLING_KEY = KEY;
  const billing = require("../src/billingLink");
  const saved = { cookie, scopeId };
  cookie = ""; scopeId = null;
  try {
    const r = await call("POST", "/api/auth/signup", { business: "Pay Co", name: "Cy", email: "cy@pay.test", password: "pay-pass-123", agree: true });
    assert.equal(r.body.next, "billing");
    let b = await call("GET", "/api/billing");
    assert.equal(b.body.rows[0].canSetup, true);
    assert.equal(b.body.rows[0].screenLimit, 0, "no TV until they pay");
    assert.equal(b.body.rows[0].trial, "on");
    assert.equal(b.body.rows[0].trialDaysLeft, 30);
    // Free trial: 1 screen, the second is blocked.
    assert.equal((await call("POST", "/api/screens/plan", { name: "Trial TV" })).status, 201);
    const blocked = await call("POST", "/api/screens/plan", { name: "Front" });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /monthly payment under Billing/);
    const s = await call("POST", "/api/billing/setup", { lang: "es" });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.url, "https://billing.test/s/TOKEN");
    const sent = JSON.parse(calls.find(x => x[1] === "/api/integration/self-signup")[3]);
    assert.equal(sent.name, "Pay Co"); assert.equal(sent.email, "cy@pay.test"); assert.equal(sent.lang, "es");
    // They chose 4 screens and payment is running: the limit goes up to 4.
    status = "active"; screens = 4; billing.resetCache();
    b = await call("GET", "/api/billing");
    assert.equal(b.body.rows[0].canSetup, false);
    assert.equal(b.body.rows[0].screenLimit, 4);
    assert.equal(b.body.rows[0].trial, "none", "paying: the trial doesn't matter any more");
    assert.equal(b.body.rows[0].billing.status, "active");
    // Customers your team made can't use self setup.
    cookie = saved.cookie;
    const made = await call("POST", "/api/customers", { name: "Staff Made" });
    await call("POST", "/api/users", { email: "sm@made.test", password: "made-pass-123", role: "admin" }, { "x-customer-id": String(made.body.id) });
    cookie = "";
    await call("POST", "/api/auth/login", { email: "sm@made.test", password: "made-pass-123" });
    assert.equal((await call("POST", "/api/billing/setup", {})).status, 400);
  } finally {
    cookie = saved.cookie; scopeId = saved.scopeId;
    delete process.env.BILLING_URL; delete process.env.BILLING_KEY; billing.resetCache();
    fake.close();
  }
});

test("holiday backgrounds: American dates, yearly repeat, and the TV's design switches and switches back", async () => {
  const H = require("../public/holidays");
  const { sanitizeLayers, applyHolidays } = require("../src/layers");
  // American holiday dates.
  assert.deepEqual(H.create("thanksgiving", "2026-01-05"), { key: "thanksgiving", name: "Thanksgiving", start: "2026-11-20", end: "2026-11-27", yearly: true, mediaId: null, color: "", enabled: true });
  assert.equal(H.create("easter", "2027-01-01").end, "2027-03-29"); // Easter 2027 is March 28
  assert.equal(H.create("memorial", "2026-01-01").end, "2026-05-25");
  assert.equal(H.create("christmas", "2026-12-27").start, "2027-12-01", "already over this year: next year's");
  // Every year: Thanksgiving follows the 4th Thursday; New Year's crosses the new year.
  const L = sanitizeLayers({ holidays: [{ ...H.create("thanksgiving", "2026-01-01"), color: "#ff8800" }, { key: "newyear", start: "2026-12-31", end: "2027-01-01", yearly: true, color: "#112233" }] }, () => true);
  const on = d => (applyHolidays(L, d).holiday || {}).name || "";
  assert.equal(on("2027-11-18"), ""); assert.equal(on("2027-11-19"), "Thanksgiving"); assert.equal(on("2027-11-26"), "Thanksgiving"); assert.equal(on("2027-11-27"), "");
  assert.equal(on("2029-12-31"), "New Year's"); assert.equal(on("2030-01-01"), "New Year's"); assert.equal(on("2030-01-02"), "");
  // One-time custom dates; nothing to show = ignored; switched off = ignored.
  const once = sanitizeLayers({ holidays: [{ name: "Anniversary", start: "2026-03-01", end: "2026-03-03", color: "#00ff00" }, { name: "Empty", start: "2026-01-01", end: "2026-12-31" }] }, () => true);
  assert.equal((applyHolidays(once, "2026-03-03").holiday || {}).name, "Anniversary");
  assert.equal(applyHolidays(once, "2027-03-02").holiday, undefined);
  assert.equal(applyHolidays(once, "2026-06-01").holiday, undefined);
  assert.equal(applyHolidays(sanitizeLayers({ holidays: [{ name: "X", start: "2026-03-01", end: "2026-03-03", color: "#00ff00", enabled: false }] }, () => true), "2026-03-02").holiday, undefined);
  // A full-screen background that was never locked is replaced too; a smaller picture and a picture over Specials stay.
  const unl = sanitizeLayers({ text: { enabled: true, blocks: [
    { kind: "image", mediaId: 5, w: 100, x: 0, y: 0 }, { kind: "video", mediaId: 6, w: 120, h: 70, x: -2, y: -1 },
    { kind: "image", mediaId: 7, w: 30, x: 60, y: 10 }, { kind: "image", mediaId: 8, w: 100, x: 0, y: 0, above: true }, { kind: "text", text: "Hi" }] },
    holidays: [{ name: "Sale", start: "2026-03-01", end: "2026-03-03", mediaId: 9 }] }, () => true);
  assert.deepEqual(applyHolidays(unl, "2026-03-02").text.blocks.map(b => b.mediaId || b.text), [9, 7, 8, "Hi"]);
  assert.deepEqual(applyHolidays(unl, "2026-03-04").text.blocks.map(b => b.mediaId || b.text), [5, 6, 7, 8, "Hi"]);

  // On a real screen: the holiday picture replaces the locked background (locked too), then the normal one is back.
  const { get, run } = require("../src/db");
  const { buildConfig } = require("../src/playerConfig");
  const saved = { scopeId };
  const cust = await call("POST", "/api/customers", { name: "Holiday Cafe" });
  scopeId = cust.body.id;
  try {
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
    const up = async name => { const fd = new FormData(); fd.append("files", new Blob([png], { type: "image/png" }), name); return (await call("POST", "/api/media", fd)).body[0].id; };
    const normalBg = await up("normal.png"), xmasBg = await up("xmas.png");
    const scr = await call("POST", "/api/screens/plan", { name: "Front TV" });
    assert.equal(scr.status, 201, JSON.stringify(scr.body));
    const id = scr.body.id;
    run("UPDATE screens SET paired_at = ?, planned = 0, status_json = ? WHERE id = ?", Date.now(), JSON.stringify({ timeZone: "America/Chicago (UTC-06:00)" }), id);
    const today = H.today("America/Chicago"), DAY = 864e5;
    const d = n => H.fmt(H.parse(today) + n * DAY);
    const design = holidays => call("PUT", "/api/screens/" + id + "/layers", {
      background: "#000000",
      text: { enabled: true, blocks: [{ kind: "image", mediaId: normalBg, w: 100, x: 0, y: 0, locked: true }, { kind: "text", text: "Open late" }] },
      holidays
    });
    let r = await design([{ name: "Big Sale", start: d(-1), end: d(1), mediaId: xmasBg, color: "#aa0000" }]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("GET", "/api/screens/" + id + "/layers")).body.holidays[0].name, "Big Sale");
    let cfg = buildConfig(get("SELECT * FROM screens WHERE id = ?", id));
    const bgs = cfg.layers.text.blocks.filter(b => b.locked);
    assert.equal(bgs.length, 1);
    assert.equal(bgs[0].mediaId, xmasBg, "holiday picture shows");
    assert.ok(bgs[0].image && bgs[0].image.src, "with its file for the TV");
    assert.equal(cfg.layers.background, "#aa0000");
    assert.ok(cfg.layers.text.blocks.some(b => b.text === "Open late"), "the rest of the design stays");
    const holidayVersion = cfg.version;
    // It ended yesterday: the normal background is back.
    await design([{ name: "Big Sale", start: d(-5), end: d(-1), mediaId: xmasBg, color: "#aa0000" }]);
    cfg = buildConfig(get("SELECT * FROM screens WHERE id = ?", id));
    assert.equal(cfg.layers.text.blocks.find(b => b.locked).mediaId, normalBg);
    assert.equal(cfg.layers.background, "#000000");
    assert.notEqual(cfg.version, holidayVersion, "the TV sees a new version and reloads");
    // Someone else's picture can't be used.
    const other = await call("POST", "/api/customers", { name: "Other Client" });
    scopeId = other.body.id;
    const foreign = await up("theirs.png");
    scopeId = cust.body.id;
    await design([{ name: "Sneaky", start: d(-1), end: d(1), mediaId: foreign }]);
    assert.equal((await call("GET", "/api/screens/" + id + "/layers")).body.holidays[0].mediaId, null);
  } finally { scopeId = saved.scopeId; }
});

test("billing link: clients match and are created both ways, one-tap billing for admins, deleted stays deleted", async () => {
  const http = require("node:http");
  const billingLink = require("../src/billingLink");
  const { get } = require("../src/db");
  const KEY = "c".repeat(40);
  const later = new Date(Date.now() + 60e3).toISOString(), earlier = "2020-01-01T00:00:00Z";
  let clients = [
    { id: "b-mail", name: "Totally Different Name", email: "Owner@MailMatch.test", status: "active", screens: 3, payMethod: "card", last4: "4242", cardBrand: "Visa", createdAt: earlier },
    { id: "b-old", name: "Old Unmatched", status: "active", screens: 1, createdAt: earlier },
    { id: "b-new", name: "Brand New Diner", contactName: "Dee", email: "dee@diner.test", phone: "555-0101", status: "pending", screens: 2, createdAt: later },
    { id: "b-gone", name: "Gone Cafe", status: "cancelled", screens: 1, createdAt: later }
  ];
  const calls = [];
  const fake = http.createServer((req, res) => {
    let body = ""; req.on("data", d => body += d);
    req.on("end", () => {
      calls.push([req.url, body]);
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer " + KEY) { res.statusCode = 401; return res.end("{}"); }
      if (req.url === "/api/integration/billing-status") return res.end(JSON.stringify({ clients }));
      if (req.url === "/api/integration/self-signup") { const b = JSON.parse(body); return res.end(JSON.stringify({ id: "sg-" + b.signageId, portalUrl: "https://billing.test/s/X" })); }
      if (req.url === "/api/integration/sso") { const b = JSON.parse(body); if (b.email !== "admin@test.local") { res.statusCode = 404; return res.end(JSON.stringify({ error: "There's no billing login for " + b.email })); } return res.end(JSON.stringify({ url: "https://billing.test/auth/sso?t=ONE" })); }
      if (req.url === "/api/integration/setup-link") return res.end(JSON.stringify({ url: "https://billing.test/s/SETUP", setupDone: false }));
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise(r => fake.listen(0, r));
  const saved = { cookie, scopeId };
  try {
    cookie = ""; scopeId = null;
    await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
    const pre = (await call("POST", "/api/customers", { name: "Mail Match Inc", email: "owner@mailmatch.test" })).body;
    process.env.BILLING_URL = "http://127.0.0.1:" + fake.address().port; process.env.BILLING_KEY = KEY; billingLink.resetCache();
    // New client here -> billing record (keeps the screens your team set).
    const made = await call("POST", "/api/customers", { name: "Staff Added Grill", screenLimit: 3, type: "grocery", lang: "pt", cell: "(617) 555-0101", smsOk: true, address: "1 Main St, Boston, MA 02129" });
    assert.equal(made.status, 201);
    assert.equal(made.body.billingClientId, "sg-" + made.body.id);
    const sent = JSON.parse(calls.find(c => c[0] === "/api/integration/self-signup")[1]);
    assert.equal(sent.selfServe, false); assert.equal(sent.screens, 3);
    assert.equal(sent.type, "grocery"); assert.equal(sent.lang, "pt"); assert.equal(sent.cell, "(617) 555-0101");
    assert.equal(sent.smsOk, true); assert.equal(sent.address, "1 Main St, Boston, MA 02129");
    assert.equal(made.body.type, "grocery"); assert.equal(made.body.address, "1 Main St, Boston, MA 02129");
    // Untick "also add to billing": not added.
    const noBill = await call("POST", "/api/customers", { name: "Cash Only Corner", billing: false });
    assert.equal(noBill.body.billingClientId, null);
    // Listing clients links by email, and adds billing clients created after the link was turned on.
    const list = (await call("GET", "/api/customers")).body;
    const byName = n => list.find(c => c.name === n);
    assert.equal(byName("Mail Match Inc").billingClientId, "b-mail", "matched by email");
    assert.equal(byName("Mail Match Inc").billing.last4, "4242");
    // (b-new was "created" a minute from now, so after the first sync: it is added here)
    assert.ok(byName("Brand New Diner"), "billing client added here");
    assert.equal(byName("Brand New Diner").screenLimit, 2);
    assert.equal(byName("Brand New Diner").email, "dee@diner.test");
    assert.ok(!byName("Old Unmatched"), "older billing clients are only matched, not added");
    assert.ok(!byName("Gone Cafe"), "cancelled ones are left alone");
    assert.equal(byName("Cash Only Corner").billing.linked, false);
    // + Add to billing for an existing client.
    assert.equal((await call("POST", "/api/customers/" + noBill.body.id + "/billing-create", {})).body.billingClientId, "sg-" + noBill.body.id);
    // Setup link to send to a client.
    assert.equal((await call("POST", "/api/customers/" + byName("Brand New Diner").id + "/billing-setup-link", {})).body.url, "https://billing.test/s/SETUP");
    // Deleted here: not added back from billing.
    await call("DELETE", "/api/customers/" + byName("Brand New Diner").id);
    billingLink.resetCache();
    assert.ok(!(await call("GET", "/api/customers")).body.some(c => c.name === "Brand New Diner"));
    // One tap into billing for your team's admins (same email).
    const sso = await call("POST", "/api/billing/sso", {});
    assert.equal(sso.status, 200, JSON.stringify(sso.body));
    assert.equal(sso.body.url, "https://billing.test/auth/sso?t=ONE");
    // Not for client logins.
    scopeId = pre.id;
    await call("POST", "/api/users", { email: "boss@mailmatch.test", password: "match-pass-12", role: "admin" });
    cookie = ""; scopeId = null;
    await call("POST", "/api/auth/login", { email: "boss@mailmatch.test", password: "match-pass-12" });
    assert.equal((await call("POST", "/api/billing/sso", {})).status, 403);
    assert.equal(get("SELECT billing_client_id id FROM customers WHERE id = ?", pre.id).id, "b-mail");
  } finally {
    cookie = saved.cookie; scopeId = saved.scopeId;
    delete process.env.BILLING_URL; delete process.env.BILLING_KEY; billingLink.resetCache();
    fake.close(); fake.closeAllConnections && fake.closeAllConnections();
  }
});

test("two-step login for client accounts: code by email, wrong codes, remember this device, staff unaffected", async () => {
  const { setMailer } = require("../src/adminRoutes");
  const sentMail = [];
  setMailer({ configured: true, async send(m) { sentMail.push(m); } });
  // A tiny browser that keeps every cookie.
  const jar = {};
  const go = async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { "content-type": "application/json", cookie: Object.entries(jar).map(([k, v]) => k + "=" + v).join("; ") }, body: body ? JSON.stringify(body) : undefined });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); const i = kv.indexOf("="); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v) jar[k] = v; else delete jar[k]; }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const saved = { cookie, scopeId };
  try {
    cookie = ""; scopeId = null;
    await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
    // Staff: no code.
    assert.ok((await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" })).body.user);
    const C = (await call("POST", "/api/customers", { name: "Two Step Bakery" })).body;
    scopeId = C.id;
    await call("POST", "/api/users", { email: "baker@twostep.test", password: "bake-pass-123", role: "admin" });
    scopeId = null;
    // Right password: a code is emailed instead of logging in.
    let r = await go("POST", "/api/auth/login", { email: "baker@twostep.test", password: "bake-pass-123" });
    assert.equal(r.body.needCode, true);
    assert.equal(r.body.via, "email");
    assert.ok(!jar.sid, "not logged in yet");
    assert.equal((await go("GET", "/api/auth/me")).status, 401);
    const code = (sentMail[sentMail.length - 1].text.match(/\b(\d{6})\b/) || [])[1];
    assert.ok(code);
    const wrong = code === "000000" ? "111111" : "000000";
    r = await go("POST", "/api/auth/verify", { code: wrong });
    assert.equal(r.status, 400); assert.match(r.body.error, /4 tries left/);
    r = await go("POST", "/api/auth/verify", { code, remember: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await go("GET", "/api/auth/me")).body.user.email, "baker@twostep.test");
    // The code works once.
    assert.equal((await go("POST", "/api/auth/verify", { code })).status, 401);
    // Remembered device: next login needs no code.
    await go("POST", "/api/auth/logout", {});
    r = await go("POST", "/api/auth/login", { email: "baker@twostep.test", password: "bake-pass-123" });
    assert.ok(r.body.user, "remembered device skips the code");
    // Changing the password forgets remembered devices.
    assert.equal((await go("POST", "/api/auth/password", { current: "bake-pass-123", next: "bake-pass-456" })).status, 200);
    await go("POST", "/api/auth/logout", {});
    r = await go("POST", "/api/auth/login", { email: "baker@twostep.test", password: "bake-pass-456" });
    assert.equal(r.body.needCode, true);
    // Too many wrong codes: start over.
    for (let i = 0; i < 4; i++) await go("POST", "/api/auth/verify", { code: wrong });
    r = await go("POST", "/api/auth/verify", { code: wrong });
    assert.equal(r.body.code, "restart");
    // Settings: text needs a valid cell, and texting turned on.
    jar.sid = undefined; delete jar.sid;
    const login = await go("POST", "/api/auth/login", { email: "baker@twostep.test", password: "bake-pass-456" });
    const c2 = (sentMail[sentMail.length - 1].text.match(/\b(\d{6})\b/) || [])[1];
    await go("POST", "/api/auth/verify", { code: c2 });
    assert.ok(login.body.needCode);
    assert.equal((await go("GET", "/api/auth/two-step")).body.sms, false);
    assert.equal((await go("PUT", "/api/auth/two-step", { cell: "12", via: "email" })).status, 400);
    assert.equal((await go("PUT", "/api/auth/two-step", { cell: "(555) 555-0100", via: "sms" })).status, 400, "texting isn't set up");
    assert.equal((await go("PUT", "/api/auth/two-step", { cell: "(555) 555-0100", via: "email" })).status, 200);
    // A reviewer's demo login: your staff can turn the code off for that one login; the client can't.
    scopeId = C.id;
    const rv = (await call("POST", "/api/users", { email: "reviewer@twostep.test", password: "review-pass-1", role: "editor" })).body;
    assert.equal((await go("PATCH", "/api/users/" + rv.id, { skipCode: true })).body.skipCode, false, "the client's own admin can't");
    assert.equal((await call("PATCH", "/api/users/" + rv.id, { skipCode: true })).body.skipCode, true);
    scopeId = null;
    for (const k of Object.keys(jar)) delete jar[k];
    r = await go("POST", "/api/auth/login", { email: "reviewer@twostep.test", password: "review-pass-1" });
    assert.ok(r.body.user, "no code for the reviewer login");
    r = await go("POST", "/api/auth/login", { email: "baker@twostep.test", password: "bake-pass-456" });
    assert.equal(r.body.needCode, true, "other client logins still get a code");
  } finally {
    setMailer({ configured: false, async send() { throw new Error("no"); } });
    cookie = saved.cookie; scopeId = saved.scopeId;
  }
});

test("staff admins move a screen to another client; nobody else can", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const From = (await call("POST", "/api/customers", { name: "Move From Cafe" })).body;
  const To = (await call("POST", "/api/customers", { name: "Move To Bakery", screenLimit: 1 })).body;
  const Full = (await call("POST", "/api/customers", { name: "Full Shop", screenLimit: 0 })).body;
  scopeId = From.id;
  const pl = (await call("POST", "/api/playlists", { name: "From menu" })).body;
  assert.equal((await call("POST", "/api/users", { email: "owner@movefrom.test", password: "from-pass-123", role: "admin" })).status, 201);
  const scr = (await call("POST", "/api/screens/plan", { name: "Counter TV", playlistId: pl.id })).body;
  await call("PUT", "/api/screens/" + scr.id + "/layers", { text: { enabled: true, blocks: [{ kind: "text", text: "Old client" }] } });
  scopeId = null;

  assert.equal((await call("POST", "/api/screens/" + scr.id + "/move", { customerId: From.id })).status, 400, "same client");
  assert.equal((await call("POST", "/api/screens/" + scr.id + "/move", { customerId: Full.id })).status, 400, "screen limit");
  assert.equal((await call("POST", "/api/screens/" + scr.id + "/move", {})).status, 400, "needs a client");

  // A staff editor can't.
  assert.equal((await call("POST", "/api/users", { email: "ed-move@test.local", password: "editor-pass-1", role: "editor" })).status, 201);
  const adminCookie = cookie; cookie = "";
  await call("POST", "/api/auth/login", { email: "ed-move@test.local", password: "editor-pass-1" });
  assert.equal((await call("POST", "/api/screens/" + scr.id + "/move", { customerId: To.id })).status, 403);
  // A client's own admin can't.
  cookie = "";
  await call("POST", "/api/auth/login", { email: "owner@movefrom.test", password: "from-pass-123" });
  assert.equal((await call("POST", "/api/screens/" + scr.id + "/move", { customerId: To.id })).status, 403);

  cookie = adminCookie;
  const mv = await call("POST", "/api/screens/" + scr.id + "/move", { customerId: To.id });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  assert.equal(mv.body.customerId, To.id);
  scopeId = To.id;
  const s = (await call("GET", "/api/screens/" + scr.id)).body;
  assert.equal(s.name, "Counter TV");
  assert.equal(s.playlistId, null);
  assert.ok(!JSON.stringify(s.layers || {}).includes("Old client"), "old design cleared");
  scopeId = From.id;
  assert.equal((await call("GET", "/api/screens/" + scr.id)).status, 404, "gone from the old client");
  scopeId = null;
});

test("client details like billing: type, language, cell + consent, address; lookups are staff only", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const c = (await call("POST", "/api/customers", { name: "Detail Diner", type: "office", lang: "es", cell: "555-1", smsOk: true, address: "2 Elm St", billing: false })).body;
  assert.deepEqual([c.type, c.lang, c.cell, c.smsOk, c.address], ["office", "es", "555-1", true, "2 Elm St"]);
  const e = (await call("PATCH", "/api/customers/" + c.id, { type: "nonsense", smsOk: false, lang: "xx" })).body;
  assert.deepEqual([e.type, e.lang, e.smsOk, e.cell], ["restaurant", "en", false, "555-1"]);
  assert.deepEqual((await call("GET", "/api/lookup/config")).body, { places: false });
  assert.equal((await call("GET", "/api/lookup/business?q=Detail%20Diner")).status, 400, "no Google key: a plain message");
  assert.equal((await call("GET", "/api/lookup/address?q=ab")).body.items.length, 0, "too short: no lookup");
  // Client logins can't use the lookups.
  scopeId = c.id;
  assert.equal((await call("POST", "/api/users", { email: "own@detail.test", password: "detail-pass-1", role: "admin" })).status, 201);
  const keep = cookie; cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "own@detail.test", password: "detail-pass-1" });
  assert.equal((await call("GET", "/api/lookup/config")).status, 403);
  cookie = keep;
});

test("global media: staff admins upload it, every client can use it, nobody else can change it", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const file = (name, bytes = png) => { const fd = new FormData(); fd.append("files", new Blob([bytes], { type: "image/png" }), name); return fd; };
  const A = (await call("POST", "/api/customers", { name: "Glob Shop A" })).body, B = (await call("POST", "/api/customers", { name: "Glob Shop B" })).body;
  // A staff admin uploads to global media (no client needed) and to A's own media.
  const g = await call("POST", "/api/media?global=1", file("Holiday banner.png"));
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.equal(g.body[0].global, true);
  assert.equal(g.body[0].customerId, null);
  scopeId = A.id;
  const own = (await call("POST", "/api/media", file("A only.png", Buffer.concat([png, Buffer.from([0])])))).body[0];
  assert.equal(own.global, false);
  // A client uploads a file that's already in global media: the global one is used, no second copy is kept.
  const before = (await call("GET", "/api/media")).body.length;
  const again = await call("POST", "/api/media", file("Same banner.png"));
  assert.equal(again.status, 201);
  assert.equal(again.body[0].id, g.body[0].id);
  assert.equal(again.body[0].reused, true);
  assert.equal((await call("GET", "/api/media")).body.length, before, "no new media item");
  // Client B: sees global media, not A's.
  scopeId = B.id;
  let list = (await call("GET", "/api/media")).body;
  assert.ok(list.some(m => m.id === g.body[0].id && m.global));
  assert.ok(!list.some(m => m.id === own.id));
  // B can use it in a playlist and a design; A's picture is refused.
  const pl = (await call("POST", "/api/playlists", { name: "B lobby" })).body;
  assert.equal((await call("PUT", "/api/playlists/" + pl.id, { items: [{ mediaId: g.body[0].id, duration: 10 }] })).status, 200);
  assert.equal((await call("PUT", "/api/playlists/" + pl.id, { items: [{ mediaId: own.id }] })).status, 400);
  const scr = (await call("POST", "/api/screens/plan", { name: "B TV" })).body;
  const lay = await call("PUT", "/api/screens/" + scr.id + "/layers", { text: { enabled: true, blocks: [{ kind: "image", mediaId: g.body[0].id, w: 20 }, { kind: "image", mediaId: own.id, w: 20 }] } });
  assert.equal(lay.status, 200, JSON.stringify(lay.body));
  assert.deepEqual(lay.body.text.blocks.map(b => b.image && b.image.name), ["Holiday banner"], "global picture kept, another client's dropped");
  // Where it's used: only B's own playlists are listed to B.
  scopeId = A.id;
  const aPl = (await call("POST", "/api/playlists", { name: "A secret menu" })).body;
  await call("PUT", "/api/playlists/" + aPl.id, { items: [{ mediaId: g.body[0].id }] });
  scopeId = B.id;
  assert.deepEqual((await call("GET", "/api/media")).body.find(m => m.id === g.body[0].id).usedIn.map(p => p.name), ["B lobby"]);
  // A shared template keeps the global picture but not A's own.
  scopeId = A.id;
  const tpl = (await call("POST", "/api/layer-templates", { name: "Global tpl", shared: true,
    layers: { text: { enabled: true, blocks: [{ kind: "image", mediaId: g.body[0].id, w: 20 }, { kind: "image", mediaId: own.id, w: 20 }] } } })).body;
  // (A's own picture is copied into global media, so the global template is complete.)
  assert.deepEqual(tpl.layers.text.blocks.map(b => b.image && b.image.name), ["Holiday banner", "A only"]);
  assert.equal(tpl.copiedToGlobal, 1);
  assert.equal(tpl.layers.text.blocks[0].mediaId, g.body[0].id);
  assert.notEqual(tpl.layers.text.blocks[1].mediaId, own.id);
  // A client login: can see and use it, can't upload to global, rename or delete it.
  const pw = "glob-pass-123";
  assert.ok((await call("POST", "/api/users", { email: "globb@test.local", password: pw, role: "admin", customerId: B.id })).status < 300);
  // A staff editor (not an admin) can't upload to global either.
  scopeId = null;
  assert.ok((await call("POST", "/api/users", { email: "globed@test.local", password: pw, role: "editor" })).status < 300);
  for (const email of ["globb@test.local", "globed@test.local"]) {
    cookie = ""; scopeId = email === "globed@test.local" ? B.id : null;
    await call("POST", "/api/auth/login", { email, password: pw });
    assert.ok((await call("GET", "/api/media")).body.some(m => m.id === g.body[0].id), email + " sees it");
    assert.equal((await call("POST", "/api/media?global=1", file("x.png"))).status, 403, email + " can't upload to global");
    const rn = await call("PATCH", "/api/media/" + g.body[0].id, { name: "hacked" });
    assert.ok(rn.status === 403 || rn.status === 404, email + " can't rename: " + rn.status);
    const del = await call("DELETE", "/api/media/" + g.body[0].id);
    assert.ok(del.status === 403 || del.status === 404, email + " can't delete: " + del.status);
  }
  // The staff admin can rename it.
  cookie = ""; scopeId = B.id;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  assert.equal((await call("PATCH", "/api/media/" + g.body[0].id, { name: "Holiday banner 2" })).body.name, "Holiday banner 2");
  // Restarting the server doesn't move global media into a client (old media without a client is moved on start).
  const { execFileSync } = require("node:child_process");
  execFileSync(process.execPath, ["-e", "require(" + JSON.stringify(path.join(__dirname, "../src/db.js")) + ")"], { env: process.env });
  const after = (await call("GET", "/api/media")).body.find(m => m.id === g.body[0].id);
  assert.equal(after.global, true);
  assert.equal(after.customerId, null);
  cookie = ""; scopeId = null;
});

test("global template: keeps the client's pictures, videos, text and timeline; clients change only their own copy", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082", "hex");
  const up = async (name, bytes, type) => { const fd = new FormData(); fd.append("files", new Blob([bytes], { type }), name); return (await call("POST", "/api/media", fd)).body[0]; };
  const Maker = (await call("POST", "/api/customers", { name: "Tpl Maker" })).body, User = (await call("POST", "/api/customers", { name: "Tpl User" })).body;
  scopeId = Maker.id;
  const pic = await up("Maker logo.png", Buffer.concat([png, Buffer.from("maker")]), "image/png");
  const vid = await up("Maker clip.mp4", Buffer.from("not really a video, but stored like one"), "video/mp4");
  const design = { text: { enabled: true, cycle: 20,
    scenes: [{ id: 1, name: "Open", len: 12, tr: "fade" }, { id: 2, name: "Deals", len: 8, tr: "slide" }],
    blocks: [{ kind: "text", text: "Fresh bread", from: 1, to: 9, enter: "fade", sc: 1, track: 0 },
      { kind: "image", mediaId: pic.id, w: 25, x: 5, y: 5, sc: 1, track: 1 },
      { kind: "video", mediaId: vid.id, w: 40, h: 22.5, sc: 2, track: 2, from: 12, to: 20 }] } };
  const t = await call("POST", "/api/layer-templates", { name: "Bakery promo", global: true, layers: design });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  assert.equal(t.body.copiedToGlobal, 2, "the picture and the video were added to global media");
  const tb = t.body.layers.text.blocks;
  assert.deepEqual(tb.map(b => b.kind), ["text", "image", "video"], "text, picture and video all kept");
  assert.ok(tb[1].image && tb[2].image, "files attached");
  assert.deepEqual(t.body.layers.text.scenes.map(s => s.name), ["Open", "Deals"]);
  assert.equal(t.body.layers.text.cycle, 20);
  assert.deepEqual([tb[0].from, tb[0].to, tb[0].enter], [1, 9, "fade"], "timing kept");
  // The maker's originals stay private; the copies are global.
  const gl = (await call("GET", "/api/media")).body.filter(m => m.global);
  assert.ok(gl.some(m => m.id === tb[1].mediaId && m.name === "Maker logo") && gl.some(m => m.id === tb[2].mediaId && m.kind === "video"));
  assert.ok(![pic.id, vid.id].includes(tb[1].mediaId) && ![pic.id, vid.id].includes(tb[2].mediaId));
  // Saving it again uses the same global files (no more copies).
  const t2 = (await call("POST", "/api/layer-templates", { name: "Bakery promo 2", global: true, layers: design })).body;
  assert.equal(t2.copiedToGlobal, 0);
  assert.deepEqual(t2.layers.text.blocks.map(b => b.mediaId), tb.map(b => b.mediaId));
  // Deleting the maker's original doesn't break the global template.
  assert.equal((await call("DELETE", "/api/media/" + pic.id)).status, 200);
  // Another client uses it: the whole design, then changes the words on their own copy.
  scopeId = User.id;
  const fromList = (await call("GET", "/api/layer-templates")).body.find(x => x.name === "Bakery promo");
  assert.deepEqual(fromList.layers.text.blocks.map(b => b.kind), ["text", "image", "video"]);
  const scr = (await call("POST", "/api/screens/plan", { name: "User TV" })).body;
  const mineCopy = JSON.parse(JSON.stringify(fromList.layers));
  mineCopy.text.blocks[0].text = "Our own words";
  const saved = await call("PUT", "/api/screens/" + scr.id + "/layers", mineCopy);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.text.blocks.map(b => b.kind), ["text", "image", "video"], "client's screen gets the global picture and video");
  assert.equal(saved.body.text.blocks[0].text, "Our own words");
  assert.deepEqual(saved.body.text.scenes.map(s => s.name), ["Open", "Deals"]);
  // The global template is unchanged.
  const after = (await call("GET", "/api/layer-templates")).body.find(x => x.name === "Bakery promo");
  assert.equal(after.layers.text.blocks[0].text, "Fresh bread");
  assert.ok(after.layers.text.blocks[1].image, "still has its picture");
});

test("global templates: only staff admins add or remove them; ready-made ones can be removed and brought back", async () => {
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const C = (await call("POST", "/api/customers", { name: "Tpl Glob Cafe" })).body;
  scopeId = C.id;
  const layers = { text: { enabled: true, blocks: [{ kind: "text", text: "Hello" }] } };
  const g = await call("POST", "/api/layer-templates", { name: "Global hello", global: true, layers });
  assert.equal(g.status, 201);
  assert.equal(g.body.global, true);
  const mine = (await call("POST", "/api/layer-templates", { name: "Cafe hello", layers })).body;
  assert.equal(mine.global, false);
  // Admin removes a ready-made one: gone from the list, listed as removed for admins.
  assert.equal((await call("DELETE", "/api/layer-templates/builtin/menu-board")).status, 200);
  let r = (await call("GET", "/api/layer-templates?withRemoved=1")).body;
  assert.ok(!r.templates.some(t => t.id === "menu-board"));
  assert.deepEqual(r.removed.map(t => t.id), ["menu-board"]);
  assert.ok(r.templates.filter(t => t.builtIn).every(t => t.global && t.canDelete));
  // Logins that aren't your team's admins.
  const pw = "tplglob-pass-1";
  assert.ok((await call("POST", "/api/users", { email: "tglc@test.local", password: pw, role: "admin", customerId: C.id })).status < 300);
  scopeId = null;
  assert.ok((await call("POST", "/api/users", { email: "tgle@test.local", password: pw, role: "editor" })).status < 300);
  for (const email of ["tglc@test.local", "tgle@test.local"]) {
    cookie = ""; scopeId = email === "tgle@test.local" ? C.id : null;
    await call("POST", "/api/auth/login", { email, password: pw });
    const list = (await call("GET", "/api/layer-templates?withRemoved=1")).body;
    assert.ok(list.templates.some(t => t.name === "Global hello" && !t.canDelete), email + " sees the global one, can't delete it");
    assert.ok(list.templates.some(t => t.name === "Cafe hello" && t.canDelete), email + " can delete the client's own");
    assert.ok(!list.templates.some(t => t.id === "menu-board"), email + ": removed ready-made one is gone");
    assert.deepEqual(list.removed, [], email + ": no removed list");
    assert.equal((await call("POST", "/api/layer-templates", { name: "x", global: true, layers })).status, 403, email + " can't add global");
    assert.ok([403, 404].includes((await call("DELETE", "/api/layer-templates/" + g.body.savedId)).status), email + " can't delete global");
    assert.equal((await call("DELETE", "/api/layer-templates/builtin/daily-deal")).status, 403, email + " can't remove ready-made");
    assert.equal((await call("POST", "/api/layer-templates/builtin/menu-board/restore")).status, 403, email + " can't bring back");
  }
  // The admin brings it back and deletes the global one.
  cookie = ""; scopeId = C.id;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  assert.equal((await call("POST", "/api/layer-templates/builtin/menu-board/restore")).status, 200);
  assert.ok((await call("GET", "/api/layer-templates")).body.some(t => t.id === "menu-board"));
  assert.equal((await call("DELETE", "/api/layer-templates/" + g.body.savedId)).status, 200);
  assert.equal((await call("DELETE", "/api/layer-templates/builtin/nope")).status, 404);
  cookie = ""; scopeId = null;
});

test("several tickers and effects, each with its time on the timeline; the first also stored the old way", () => {
  const { sanitizeLayers } = require("../src/layers");
  const ok = () => true;
  // An old design (one ticker, one effect) becomes a list of one, shown the whole time.
  let l = sanitizeLayers({ text: { enabled: true, ticker: { enabled: true, text: "Hi" } }, effects: { enabled: true, type: "hearts" } }, ok);
  assert.deepEqual(l.text.tickers.map(t => [t.text, t.from, t.to]), [["Hi", 0, 0]]);
  assert.deepEqual(l.effects.items.map(x => [x.type, x.from, x.to]), [["hearts", 0, 0]]);
  // Several, with times (kept inside the timeline; "until the end" is stored as 0).
  l = sanitizeLayers({ text: { enabled: true, cycle: 30,
    ticker: { enabled: true }, tickers: [{ text: "A", to: 10 }, { text: "B", from: 10, to: 30, position: "top" }, { text: "C", from: 20, to: 5 }] },
    effects: { enabled: true, items: [{ type: "snow" }, { type: "fireworks", from: 5, to: 15 }] } }, ok);
  assert.deepEqual(l.text.tickers.map(t => [t.text, t.from, t.to, t.position]), [["A", 0, 10, "bottom"], ["B", 10, 0, "top"], ["C", 0, 0, "bottom"]]);
  assert.equal(l.text.ticker.text, "A", "older TV apps see the first ticker");
  assert.equal(l.text.ticker.enabled, true);
  assert.deepEqual(l.effects.items.map(x => [x.type, x.from, x.to]), [["snow", 0, 0], ["fireworks", 5, 15]]);
  assert.equal(l.effects.type, "snow", "older TV apps see the first effect");
  // A page that only knows one ticker / effect changes the old fields: that wins for the first one, the others stay.
  const again = sanitizeLayers({ ...l, text: { ...l.text, ticker: { ...l.text.ticker, text: "A2" } }, effects: { ...l.effects, type: "confetti" } }, ok);
  assert.deepEqual(again.text.tickers.map(t => t.text), ["A2", "B", "C"]);
  assert.deepEqual(again.effects.items.map(x => x.type), ["confetti", "fireworks"]);
  // No timeline length: no times.
  l = sanitizeLayers({ text: { enabled: true, tickers: [{ text: "A", from: 3, to: 9 }] }, effects: { enabled: true, items: [{ type: "snow", from: 2, to: 4 }] } }, ok);
  assert.deepEqual([l.text.tickers[0].from, l.text.tickers[0].to, l.effects.items[0].from], [0, 0, 0]);
  // Limits: 8 tickers, 6 effects; another client's picture on an effect is dropped.
  l = sanitizeLayers({ text: { tickers: Array.from({ length: 12 }, (_, i) => ({ text: "T" + i })) },
    effects: { items: Array.from({ length: 9 }, () => ({ type: "plane", mediaId: 77 })) } }, id => id !== 77);
  assert.equal(l.text.tickers.length, 8);
  assert.equal(l.effects.items.length, 6);
  assert.ok(l.effects.items.every(x => x.mediaId === null));
});

test("free trial: 1 TV for 30 days, then the TV shows a 'trial ended' message until they pay", async () => {
  const { get, run } = require("../src/db");
  const saved = { cookie, scopeId };
  cookie = ""; scopeId = null;
  try {
    const r = await call("POST", "/api/auth/signup", { business: "Trial Taco", name: "Tia", email: "tia@trial.test", password: "trial-pass-1", agree: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.trialDays, 30);
    const c = get("SELECT * FROM customers WHERE name = 'Trial Taco'");
    assert.ok(Math.abs(c.trial_ends - (Date.now() + 30 * 864e5)) < 60e3, "ends in 30 days");
    assert.match(c.notes, /agreed to the 30-day free trial terms/);
    // Connect a TV during the trial.
    const reg = await call("POST", "/api/player/register", { deviceId: "android-trial0001", model: "Trial TV", appVersion: "1.0.0" });
    const paired = await call("POST", "/api/screens/pair", { code: reg.body.pairingCode, name: "Counter" });
    assert.equal(paired.status, 201, JSON.stringify(paired.body));
    const auth = { authorization: "Bearer " + reg.body.token };
    let cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
    assert.ok(!cfg.trialOver);
    // The trial ends without payment: the TV shows only the message, and no TV can be added.
    run("UPDATE customers SET trial_ends = ? WHERE id = ?", Date.now() - 1000, c.id);
    cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
    assert.equal(cfg.trialOver, true);
    assert.equal(cfg.layers.video.enabled, false);
    assert.match(cfg.layers.text.blocks.map(x => x.text).join(" "), /free trial has ended/);
    const blocked = await call("POST", "/api/screens/plan", { name: "Another" });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /free trial has ended/);
    // Once they pay (your team or billing raises the limit), the TV goes back to their design.
    run("UPDATE customers SET screen_limit = 1 WHERE id = ?", c.id);
    cfg = (await call("GET", "/api/player/config", undefined, auth)).body;
    assert.ok(!cfg.trialOver);
    assert.doesNotMatch(JSON.stringify(cfg.layers), /free trial has ended/);
  } finally { cookie = saved.cookie; scopeId = saved.scopeId; }
});

test("AI picture editing: sends the picture, cleans the answer, counts toward the daily limit", async () => {
  const ai = require("../src/ai");
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const c = await call("POST", "/api/customers", { name: "Picture Edit Co" });
  scopeId = c.body.id;
  const png = "data:image/png;base64," + Buffer.from("fakepng").toString("base64");
  ai.setClient(null); delete process.env.ANTHROPIC_API_KEY;
  assert.equal((await call("POST", "/api/ai/picture", { image: png })).status, 503);
  let sent = null;
  ai.setClient({ beta: { messages: { parse: async p => { sent = p; return { stop_reason: "end_turn", parsed_output: {
    summary: "Changed Open to Closed.",
    texts: [{ text: "Open", newText: "Closed", x: 10, y: 20, w: 30, h: 10, color: "#FF0000", bold: true, font: "sans" },
      { text: "bad box", newText: "x", x: 95, y: 5, w: 50, h: 0, color: "red", bold: false, font: "comic" }],
    crop: { x: 0, y: 0, w: 100, h: 100 }, brightness: 250, contrast: 0, saturation: -10, grayscale: false, rotate: 45, flip: false, removeBackground: true } }; } } } });
  process.env.AI_DAILY_LIMIT = "2";
  assert.equal((await call("POST", "/api/ai/picture", { image: "data:text/html;base64,AAAA" })).status, 400);
  const r = await call("POST", "/api/ai/picture", { image: png, request: "Change Open to Closed" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sent.messages[0].content[0].type, "image");
  assert.equal(sent.messages[0].content[0].source.media_type, "image/png");
  assert.match(sent.messages[0].content[1].text, /Change Open to Closed/);
  assert.ok(sent.output_config.format, "structured output");
  assert.equal(r.body.texts.length, 1, "a zero-height box is dropped");
  assert.deepEqual(r.body.texts[0], { text: "Open", newText: "Closed", x: 10, y: 20, w: 30, h: 10, color: "#ff0000", bold: true, font: "sans" });
  assert.equal(r.body.crop, null, "a whole-picture crop is no crop");
  assert.equal(r.body.brightness, 100);
  assert.equal(r.body.rotate, 0);
  assert.equal(r.body.removeBackground, true);
  assert.equal(r.body.left, 1);
  assert.equal((await call("POST", "/api/ai/picture", { image: png })).status, 200);
  assert.equal((await call("POST", "/api/ai/picture", { image: png })).status, 429, "daily limit");
  ai.setClient(null); delete process.env.AI_DAILY_LIMIT;
  await call("DELETE", "/api/customers/" + c.body.id);
  scopeId = null;
});

test("uploaded fonts: per client and global, used by text, sent to the TV, gone when deleted", async () => {
  const fsx = require("node:fs"), pathx = require("node:path");
  const { get } = require("../src/db");
  cookie = ""; scopeId = null;
  await call("POST", "/api/auth/login", { email: "admin@test.local", password: "admin-pass-123" });
  const A = (await call("POST", "/api/customers", { name: "Font Shop A" })).body, B = (await call("POST", "/api/customers", { name: "Font Shop B" })).body;
  const woff2 = fsx.readFileSync(pathx.join(__dirname, "../public/overlay/fonts/lobster.woff2"));
  const form = (name, bytes) => { const fd = new FormData(); fd.append("files", new Blob([bytes]), name); return fd; };
  scopeId = A.id;
  assert.equal((await call("POST", "/api/fonts", form("logo.png", woff2))).status, 400, "only font file names");
  assert.equal((await call("POST", "/api/fonts", form("fake.ttf", Buffer.from("not a font at all")))).status, 400, "only real fonts");
  const up = await call("POST", "/api/fonts", form("Brand_Script.woff2", woff2));
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const f = up.body[0];
  assert.equal(f.name, "Brand Script");
  assert.equal(f.value, "c:" + f.id);
  assert.equal(f.global, false);
  assert.equal((await call("POST", "/api/fonts", form("again.woff2", woff2))).body[0].reused, true, "same file isn't stored twice");
  assert.equal((await fetch(base + f.src)).status, 200, "font file served");
  assert.deepEqual((await call("GET", "/api/fonts")).body.map(x => x.id), [f.id]);
  scopeId = B.id;
  assert.equal((await call("GET", "/api/fonts")).body.length, 0, "other clients don't see it");
  assert.equal((await call("DELETE", "/api/fonts/" + f.id)).status, 404);
  // Used on a screen: the TV's config carries the font; another client's screen can't use it.
  const plan = async name => (await call("POST", "/api/screens/plan", { name })).body;
  const textLayers = { text: { enabled: true, cycle: 0, blocks: [{ kind: "text", text: "Hello", font: "c:" + f.id, position: "center" }] } };
  scopeId = A.id;
  const sA = await plan("Front A");
  const put = await call("PUT", "/api/screens/" + sA.id + "/layers", textLayers);
  assert.ok(put.status < 300, JSON.stringify(put.body));
  const { buildConfig } = require("../src/playerConfig");
  let cfg = buildConfig(get("SELECT * FROM screens WHERE id = ?", sA.id));
  assert.equal(cfg.layers.text.blocks[0].font, "c:" + f.id);
  assert.deepEqual(cfg.layers.fonts.map(x => [x.id, x.family, x.src]), [[f.id, "SOC " + f.id, f.src]]);
  assert.ok(cfg.layers.fonts[0].sha256 && cfg.layers.fonts[0].size > 0);
  scopeId = B.id;
  const sB = await plan("Front B");
  await call("PUT", "/api/screens/" + sB.id + "/layers", textLayers);
  cfg = buildConfig(get("SELECT * FROM screens WHERE id = ?", sB.id));
  assert.equal(cfg.layers.text.blocks[0].font, "sans", "not theirs: Sans");
  assert.equal(cfg.layers.fonts, undefined);
  // Global fonts: only your team's admins upload them; every client can use them.
  scopeId = null;
  const g = (await call("POST", "/api/fonts?global=1", form("Shared.ttf", Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(64)])))).body[0];
  assert.equal(g.global, true);
  scopeId = B.id;
  assert.ok((await call("GET", "/api/fonts")).body.some(x => x.id === g.id));
  // Deleting the font: the text goes back to Sans and the file is removed.
  scopeId = A.id;
  assert.equal((await call("PATCH", "/api/fonts/" + f.id, { name: "Brand" })).body.name, "Brand");
  assert.equal((await call("DELETE", "/api/fonts/" + f.id)).status, 200);
  cfg = buildConfig(get("SELECT * FROM screens WHERE id = ?", sA.id));
  assert.equal(cfg.layers.text.blocks[0].font, "sans");
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await fetch(base + f.src)).status, 404);
  scopeId = null;
  await call("DELETE", "/api/fonts/" + g.id);
  await call("DELETE", "/api/customers/" + A.id); await call("DELETE", "/api/customers/" + B.id);
});

test("stretch and moved corners: text sx, picture height and corners are kept and cleaned", () => {
  const { sanitizeLayers } = require("../src/layers");
  const out = sanitizeLayers({ text: { enabled: true, blocks: [
    { kind: "text", text: "Wide", sx: 2.5 }, { kind: "text", text: "Normal", sx: 1 }, { kind: "text", text: "Too", sx: 99 },
    { kind: "shape", shape: "star", quad: [0, 0, 1, 0.25, 1, 1, 0.1, 1] }, { kind: "shape", shape: "star", quad: [0, 0, 1, 0, 1, 1, 0, 1] },
    { kind: "shape", shape: "star", quad: [0, 0, 1] }, { kind: "image", mediaId: 5, h: 14, quad: [0, 0, 9, 0, 1, 1, 0, -9] },
    { kind: "text", text: "Text corners too", quad: [0, 0, 1, 0.2, 1, 1, 0, 1] }, { kind: "widget", mediaId: 3, quad: [0, 0, 1, 0.2, 1, 1, 0, 1] }] } }, () => true).text.blocks;
  assert.equal(out[0].sx, 2.5);
  assert.equal(out[1].sx, undefined, "1 = not stretched");
  assert.equal(out[2].sx, 10, "at most 10× wider");
  assert.deepEqual(out[3].quad, [0, 0, 1, 0.25, 1, 1, 0.1, 1]);
  assert.equal(out[4].quad, undefined, "corners where they started = no corners");
  assert.equal(out[5].quad, undefined, "8 numbers only");
  assert.equal(out[6].h, 14);
  assert.deepEqual(out[6].quad, [0, 0, 4, 0, 1, 1, 0, -3], "corners stay near the box");
  assert.deepEqual(out[7].quad, [0, 0, 1, 0.2, 1, 1, 0, 1], "text can have moved corners");
  assert.equal(out[8].quad, undefined, "not widgets");
});

test("pictures can be turned all the way round; pictures and shapes can be mirrored", () => {
  const { sanitizeLayers } = require("../src/layers");
  const out = sanitizeLayers({ text: { enabled: true, blocks: [
    { kind: "image", mediaId: 5, rot: 270, fh: true }, { kind: "image", mediaId: 5, rot: -45.26, fv: true }, { kind: "image", mediaId: 5, rot: 0, fh: "yes" },
    { kind: "shape", shape: "arrow", rot: 190, fh: true, fv: true }, { kind: "text", text: "No", rot: 30, fh: true }] } }, () => true).text.blocks;
  assert.equal(out[0].rot, -90, "270° = a quarter to the left");
  assert.equal(out[0].fh, true);
  assert.equal(out[1].rot, -45.3);
  assert.equal(out[1].fv, true);
  assert.equal(out[2].rot, undefined, "not turned");
  assert.equal(out[2].fh, undefined, "only true flips");
  assert.equal(out[3].rot, -170);
  assert.ok(out[3].fh && out[3].fv, "shapes flip both ways");
  assert.equal(out[4].rot, 30, "text turns too");
  assert.equal(out[4].fh, undefined, "but text isn't mirrored");
});

test("text on a circle: curve -100..100, and the spin effect", () => {
  const { sanitizeLayers } = require("../src/layers");
  const out = sanitizeLayers({ text: { enabled: true, blocks: [
    { kind: "text", text: "Arch", curve: 40.4 }, { kind: "text", text: "Ring", curve: -250, fx: "spin" }, { kind: "text", text: "Flat", curve: 0 },
    { kind: "image", mediaId: 5, curve: 50, fx: "spin" }, { kind: "text", text: "Odd", curve: "x", fx: "twirl" }] } }, () => true).text.blocks;
  assert.equal(out[0].curve, 40);
  assert.equal(out[1].curve, -100, "at most a full circle");
  assert.equal(out[1].fx, "spin");
  assert.equal(out[2].curve, undefined, "straight = no curve");
  assert.equal(out[3].curve, undefined, "only text curves");
  assert.equal(out[3].fx, "spin", "pictures can spin");
  assert.equal(out[4].curve, undefined);
  assert.equal(out[4].fx, "none");
});

test("a design keeps up to 500 texts, pictures and shapes", () => {
  const { sanitizeLayers } = require("../src/layers");
  const many = n => sanitizeLayers({ text: { enabled: true, blocks: Array.from({ length: n }, (_, k) => ({ kind: "text", text: "Line " + k, grp: k < 10 ? 1 : 0 })) } }, () => true).text.blocks;
  assert.equal(many(300).length, 300);
  assert.equal(many(600).length, 500);
  assert.equal(many(300).filter(b => b.grp === 1).length, 10);
});
