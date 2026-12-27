"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const { all, get, run, tx, now, DATA_DIR } = require("./db");
const auth = require("./auth");
const { createPlaces, PlacesError } = require("./places");
const { createAddressLookup } = require("./address");
const places = createPlaces({ apiKey: process.env.GOOGLE_PLACES_API_KEY || "" });
const addressLookup = createAddressLookup({ log: { warn: () => {} } });
const BIZ_TYPES = ["restaurant", "grocery", "office"];
const { isOnline, wallEffects } = require("./playerConfig");
const { sanitizeLayers, parseLayers, withImages } = require("./layers");
const widgets = require("./widgets");

const router = express.Router();
// AI help questions can carry a screenshot (resized in the browser, base64): a bigger limit for that one address.
router.use("/ai/help", express.json({ limit: "8mb" }));
router.use("/ai/picture", express.json({ limit: "8mb" }));
router.use("/prices/import", express.json({ limit: "4mb" })); // a whole menu exported from a register program
router.use(express.json({ limit: "1mb" }));
router.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = msg => new HttpError(400, msg);
const notFound = what => new HttpError(404, what + " not found.");
const intId = v => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw bad("Invalid id."); return n; };
const str = (v, max, label) => {
  const s = String(v == null ? "" : v).trim();
  if (s.length > max) throw bad(`${label} is too long (max ${max}).`);
  return s;
};

// ---------- auth ----------
const twostep = require("./twostep");
const trial = require("./trial");
const failures = new Map(); // ip -> { count, until }
router.post("/auth/login", async (req, res) => {
  const key = req.ip || "?";
  const f = failures.get(key);
  if (f && f.count >= 10 && f.until > now()) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
  const email = str(req.body.email, 200, "Email");
  const user = get(`SELECT u.*, c.name AS customer_name, c.active AS customer_active
                    FROM users u LEFT JOIN customers c ON c.id = u.customer_id WHERE u.email = ?`, email);
  if (!user || !auth.verifyPassword(String(req.body.password || ""), user.password_hash)) {
    const c = f && f.until > now() ? f.count + 1 : 1;
    failures.set(key, { count: c, until: now() + 15 * 60e3 });
    throw new HttpError(401, "Wrong email or password.");
  }
  failures.delete(key);
  if (user.customer_id && !user.customer_active) throw new HttpError(403, "This account is paused. Please contact your provider.");
  // Client accounts: a code by email or text too, unless this device is remembered.
  if (user.customer_id && !user.skip_code && twostep.methodFor(user, mailer) && !twostep.trusted(req, user)) {
    const r = await twostep.start(req, res, user, mailer, require("./branding").branding().name);
    return res.json({ needCode: true, via: r.via, sentTo: r.sentTo });
  }
  res.cookie("sid", auth.createSession(user.id), auth.sessionCookieOptions(req));
  res.json({ user: auth.publicUser(user) });
});

// Second step: the code. remember = don't ask again on this device for 30 days.
router.post("/auth/verify", (req, res) => {
  const key = req.ip || "?";
  const f = failures.get(key);
  if (f && f.count >= 10 && f.until > now()) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
  let userId;
  try { userId = twostep.check(req, req.body.code); }
  catch (e) {
    failures.set(key, { count: f && f.until > now() ? f.count + 1 : 1, until: now() + 15 * 60e3 });
    if (e.restart) res.clearCookie(twostep.PENDING, { path: "/" });
    return res.status(e.status || 400).json({ error: e.message, code: e.restart ? "restart" : undefined });
  }
  const user = get(`SELECT u.*, c.name AS customer_name, c.active AS customer_active FROM users u LEFT JOIN customers c ON c.id = u.customer_id WHERE u.id = ?`, userId);
  if (!user || (user.customer_id && !user.customer_active)) throw new HttpError(403, "This account is paused. Please contact your provider.");
  res.clearCookie(twostep.PENDING, { path: "/" });
  if (req.body.remember) twostep.trust(req, res, user);
  res.cookie("sid", auth.createSession(user.id), auth.sessionCookieOptions(req));
  res.json({ user: auth.publicUser(user) });
});

router.post("/auth/resend", async (req, res) => {
  const userId = twostep.canResend(req);
  if (userId === null) return res.status(401).json({ error: "Your code expired. Log in again to get a new one.", code: "restart" });
  if (userId === -1) throw new HttpError(429, "We just sent a code. Wait 30 seconds before asking for another.");
  const user = get("SELECT * FROM users WHERE id = ?", userId);
  const r = await twostep.start(req, res, user, mailer, require("./branding").branding().name);
  res.json({ via: r.via, sentTo: r.sentTo });
});

// Self sign-up: a new client makes their own account (a client + its first admin login) and is logged in.
// They only ever see their own client's pages. Turn it off with SIGNUP_OPEN=false. New accounts get
// SIGNUP_SCREEN_LIMIT screens (default 0: no TV until they pay; empty = no limit). Once their monthly payment
// is running on the billing app, the limit rises to the screens they chose. You can also raise it on the Clients page.
const signups = new Map(); // ip -> { count, until }
const signupOpen = () => String(process.env.SIGNUP_OPEN || "true").toLowerCase() !== "false";
router.get("/auth/signup", (req, res) => res.json({ open: signupOpen(), trialDays: trial.trialDays(), trialScreens: trial.TRIAL_SCREENS }));
router.post("/auth/signup", (req, res) => {
  if (!signupOpen()) throw new HttpError(403, "New accounts are closed. Please contact us.");
  const key = req.ip || "?", s = signups.get(key);
  if (s && s.count >= 5 && s.until > now()) throw new HttpError(429, "Too many new accounts from here. Try again later.");
  const business = str(req.body.business, 120, "Business name");
  const name = str(req.body.name, 100, "Your name");
  const email = str(req.body.email, 200, "Email").toLowerCase();
  const phone = str(req.body.phone, 40, "Phone");
  const password = String(req.body.password || "");
  if (!business) throw bad("Enter your business name.");
  if (!name) throw bad("Enter your name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad("Enter a valid email.");
  if (password.length < 8) throw bad("Password must be at least 8 characters.");
  if (password.length > 200) throw bad("Password is too long.");
  if (req.body.agree !== true && req.body.agree !== "on" && req.body.agree !== "true") throw bad("Please read the free trial and billing terms and tick the box to agree.");
  if (get("SELECT id FROM users WHERE email = ?", email)) throw bad("There is already an account with that email. Log in instead.");
  const lim = process.env.SIGNUP_SCREEN_LIMIT === undefined ? "0" : String(process.env.SIGNUP_SCREEN_LIMIT).trim();
  const screenLimit = lim === "" ? null : Math.max(0, Math.min(10000, parseInt(lim, 10) || 0));
  // Free trial: 1 screen for TRIAL_DAYS days while they haven't paid (only when new accounts start with 0 screens).
  const days = screenLimit === 0 ? trial.trialDays() : 0;
  const trialEnds = days ? now() + days * trial.DAY : null;
  const uid = tx(() => {
    const c = run("INSERT INTO customers (name, contact_name, email, phone, notes, screen_limit, active, created_at, self_signup, trial_ends) VALUES (?,?,?,?,?,?,1,?,1,?)",
      business, name, email, phone, "Signed up online " + new Date().toISOString().slice(0, 10) + (days ? "; agreed to the " + days + "-day free trial terms." : "; agreed to the billing terms."), screenLimit, now(), trialEnds);
    return run("INSERT INTO users (email, name, password_hash, role, customer_id, created_at) VALUES (?, ?, ?, 'admin', ?, ?)",
      email, name, auth.hashPassword(password), c.lastInsertRowid, now()).lastInsertRowid;
  });
  signups.set(key, { count: s && s.until > now() ? s.count + 1 : 1, until: now() + 60 * 60e3 });
  const user = get("SELECT u.*, c.name AS customer_name FROM users u JOIN customers c ON c.id = u.customer_id WHERE u.id = ?", uid);
  res.cookie("sid", auth.createSession(user.id), auth.sessionCookieOptions(req));
  // With the billing app connected, they go on to choose their screens and set up monthly payment.
  res.status(201).json({ user: auth.publicUser(user), next: require("./billingLink").configured() ? "billing" : "", trialDays: days });
});

// ---------- forgot password (emailed one-time link) ----------
let mailer = require("./mailer").createMailer({
  host: process.env.SMTP_HOST, port: process.env.SMTP_PORT, user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, from: process.env.MAIL_FROM
});
const RESET_MINUTES = 30;
const resetTries = new Map(); // ip -> { count, until }
// The link always points at this portal's real address (never at whatever address the request claims).
const publicUrl = () => String(process.env.PUBLIC_URL || "https://signage.precom.net").replace(/\/$/, "");
router.post("/auth/forgot", (req, res) => {
  if (!mailer.configured) throw new HttpError(400, "Password reset by email isn't set up yet. Ask your provider (or your account's admin) to reset your password.");
  const key = req.ip || "?", t = resetTries.get(key);
  if (t && t.count >= 5 && t.until > now()) throw new HttpError(429, "Too many tries. Wait 15 minutes and try again.");
  resetTries.set(key, { count: t && t.until > now() ? t.count + 1 : 1, until: now() + 15 * 60e3 });
  const email = str(req.body.email, 200, "Email").toLowerCase();
  // Same answer whether or not the email has a login, so nobody can use this to find out who has an account.
  res.json({ ok: true });
  const u = email && get(`SELECT u.id, u.email, u.customer_id, c.active AS customer_active FROM users u
                          LEFT JOIN customers c ON c.id = u.customer_id WHERE u.email = ?`, email);
  if (!u || (u.customer_id && !u.customer_active)) return;
  const last = get("SELECT created_at FROM password_resets WHERE user_id = ? ORDER BY created_at DESC LIMIT 1", u.id);
  if (last && now() - last.created_at < 60e3) return; // one email a minute
  run("DELETE FROM password_resets WHERE expires_at < ? OR user_id = ?", now() - 864e5, u.id); // a new link replaces the old one
  const token = crypto.randomBytes(32).toString("base64url");
  run("INSERT INTO password_resets (user_id, token_hash, created_at, expires_at) VALUES (?,?,?,?)", u.id, auth.sha256(token), now(), now() + RESET_MINUTES * 60e3);
  const brandName = require("./branding").branding().name;
  mailer.send({
    to: u.email, subject: "Reset your " + brandName + " password",
    text: `Someone (hopefully you) asked to reset the password for ${u.email}.\n\n` +
      `Choose a new password here (the link works once, for ${RESET_MINUTES} minutes):\n${publicUrl()}/#/reset/${token}\n\n` +
      `If you didn't ask for this, ignore this email. Your password stays the same.\n\n${brandName}`
  }).catch(e => console.error("Forgot-password email failed:", e.message));
});

function resetRow(token) {
  if (!/^[\w-]{20,100}$/.test(String(token || ""))) return null;
  return get(`SELECT r.id, r.user_id, u.email FROM password_resets r JOIN users u ON u.id = r.user_id
              WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ?`, auth.sha256(String(token)), now()) || null;
}
const badLink = () => new HttpError(400, "This reset link has expired or was already used. Go back to the login page and tap “Forgot password?” again.");
router.get("/auth/reset", (req, res) => {
  const r = resetRow(req.query.t);
  if (!r) throw badLink();
  res.json({ email: r.email });
});
router.post("/auth/reset", (req, res) => {
  const password = String(req.body.password || "");
  if (password.length < 8) throw bad("Password must be at least 8 characters.");
  if (password.length > 200) throw bad("Password is too long.");
  const r = resetRow(req.body.token);
  if (!r) throw badLink();
  tx(() => {
    run("UPDATE password_resets SET used_at = ? WHERE id = ?", now(), r.id);
    run("UPDATE users SET password_hash = ? WHERE id = ?", auth.hashPassword(password), r.user_id);
    run("DELETE FROM sessions WHERE user_id = ?", r.user_id); // logged out everywhere
    twostep.forgetDevices(r.user_id);
  });
  mailer.send({ to: r.email, subject: "Your password was changed",
    text: `The password for ${r.email} was just changed using a reset link.\n\nIf this wasn't you, contact us right away.`
  }).catch(e => console.error("Password-changed email failed:", e.message));
  res.json({ ok: true });
});

router.post("/auth/logout", (req, res) => {
  auth.destroySession(req.cookies && req.cookies.sid);
  res.clearCookie("sid", { path: "/" });
  res.json({ ok: true });
});

router.use(auth.requireUser);

/**
 * Which customer this request works in (req.cid):
 * - a customer's user: always their own customer;
 * - your staff: the customer picked in the switcher (X-Customer-Id header), or null = all customers.
 */
router.use((req, res, next) => {
  req.isStaff = !req.user.customer_id;
  if (!req.isStaff) req.cid = req.user.customer_id;
  else {
    // Download links can't send headers, so a GET may name the client in the address instead.
    const h = req.get("x-customer-id") || (req.method === "GET" ? req.query.customerId : "");
    req.cid = h ? intId(h) : null;
    if (req.cid && !get("SELECT id FROM customers WHERE id = ?", req.cid)) req.cid = null;
  }
  next();
});

/** SQL filter for the current customer, e.g. scope("s") -> [" AND s.customer_id = ?", [5]] */
const scope = (req, alias) => req.cid ? [` AND ${alias ? alias + "." : ""}customer_id = ?`, [req.cid]] : ["", []];

/** The customer new things are created for. Staff viewing "All customers" pass customerId in the request. */
function targetCustomer(req) {
  if (req.cid) return req.cid;
  const id = req.body.customerId || req.query.customerId;
  if (!id) throw bad("Choose a customer first (switcher at the top of the page).");
  const n = intId(id);
  if (!get("SELECT id FROM customers WHERE id = ?", n)) throw bad("That customer doesn't exist.");
  return n;
}

router.get("/auth/me", (req, res) => res.json({ user: auth.publicUser(req.user) }));

/** Two-step login settings for a client's own login: cell number and how codes are sent. */
router.get("/auth/two-step", (req, res) => {
  const u = get("SELECT cell, code_via FROM users WHERE id = ?", req.user.id);
  res.json({ required: !!req.user.customer_id, email: mailer.configured, sms: twostep.smsReady(), cell: u.cell, via: u.code_via === "sms" ? "sms" : "email" });
});
router.put("/auth/two-step", (req, res) => {
  const cell = String(req.body.cell || "").trim();
  if (cell && !twostep.e164(cell)) throw bad("Enter a 10-digit US cell number.");
  const via = req.body.via === "sms" ? "sms" : "email";
  if (via === "sms" && !cell) throw bad("Add your cell number to get codes by text.");
  if (via === "sms" && !twostep.smsReady()) throw bad("Codes by text aren't available yet. Use email for now.");
  run("UPDATE users SET cell = ?, code_via = ? WHERE id = ?", cell.slice(0, 20), via, req.user.id);
  res.json({ ok: true });
});

router.post("/auth/password", (req, res) => {
  const row = get("SELECT password_hash FROM users WHERE id = ?", req.user.id);
  if (!auth.verifyPassword(String(req.body.current || ""), row.password_hash)) throw bad("Current password is wrong.");
  const next = String(req.body.next || "");
  if (next.length < 8) throw bad("New password must be at least 8 characters.");
  run("UPDATE users SET password_hash = ? WHERE id = ?", auth.hashPassword(next), req.user.id);
  twostep.forgetDevices(req.user.id);
  // Log out other devices.
  run("DELETE FROM sessions WHERE user_id = ? AND id != ?", req.user.id, auth.sha256(req.cookies.sid));
  res.json({ ok: true });
});

// ---------- customers (your staff only) ----------
function customerOut(c) {
  const screens = all("SELECT last_seen FROM screens WHERE customer_id = ? AND paired_at IS NOT NULL", c.id);
  return {
    id: c.id, name: c.name, contactName: c.contact_name, email: c.email, phone: c.phone, notes: c.notes,
    type: c.biz_type || "restaurant", lang: c.lang || "en", cell: c.cell || "", smsOk: !!c.sms_ok, address: c.address || "",
    screenLimit: c.screen_limit, active: !!c.active, createdAt: c.created_at, billingClientId: c.billing_client_id || null,
    trial: trial.trialState(c), trialEnds: c.trial_ends || null,
    screens: screens.length, online: screens.filter(isOnline).length,
    users: get("SELECT COUNT(*) n FROM users WHERE customer_id = ?", c.id).n,
    playlists: get("SELECT COUNT(*) n FROM playlists WHERE customer_id = ?", c.id).n,
    mediaBytes: get("SELECT COALESCE(SUM(size),0) n FROM media WHERE customer_id = ?", c.id).n
  };
}
function customerFields(b, old) {
  const f = {
    name: b.name !== undefined ? str(b.name, 120, "Name") : old.name,
    contact_name: b.contactName !== undefined ? str(b.contactName, 120, "Contact") : old.contact_name,
    email: b.email !== undefined ? str(b.email, 200, "Email") : old.email,
    phone: b.phone !== undefined ? str(b.phone, 40, "Phone") : old.phone,
    biz_type: b.type !== undefined ? (BIZ_TYPES.includes(b.type) ? b.type : "restaurant") : (old.biz_type || "restaurant"),
    lang: b.lang !== undefined ? (["en", "es", "pt"].includes(b.lang) ? b.lang : "en") : (old.lang || "en"),
    cell: b.cell !== undefined ? str(b.cell, 40, "Cell") : (old.cell || ""),
    sms_ok: b.smsOk !== undefined ? (b.smsOk === true || b.smsOk === "on" ? 1 : 0) : (old.sms_ok || 0),
    address: b.address !== undefined ? str(b.address, 300, "Address") : (old.address || ""),
    notes: b.notes !== undefined ? str(b.notes, 2000, "Notes") : old.notes,
    screen_limit: b.screenLimit !== undefined ? (b.screenLimit === "" || b.screenLimit === null ? null : Number(b.screenLimit)) : old.screen_limit,
    active: b.active !== undefined ? (b.active ? 1 : 0) : old.active
  };
  if (!f.name) throw bad("Give the customer a name.");
  if (f.screen_limit !== null && !(Number.isInteger(f.screen_limit) && f.screen_limit >= 0 && f.screen_limit <= 10000)) throw bad("Screen limit must be a whole number (or empty for no limit).");
  return f;
}

router.get("/customers", auth.requireStaff, async (req, res) => {
  // Each client's billing status (from the billing app, cached a minute), linking new matches on the way.
  const st = billing.configured() ? await billing.billingStatus() : null;
  if (st) billing.syncClients(st);
  const byId = new Map(st && st.ok ? st.clients.map(b => [b.id, b]) : []);
  res.json(all("SELECT * FROM customers ORDER BY name COLLATE NOCASE").map(c => {
    const o = customerOut(c), b = c.billing_client_id ? byId.get(c.billing_client_id) : null;
    o.billing = !st ? null : { linked: !!c.billing_client_id, status: b ? b.status : null, payMethod: b ? b.payMethod : "", last4: b ? b.last4 : "" };
    return o;
  }));
});

router.post("/customers", auth.requireStaff, auth.requireAdmin, async (req, res) => {
  const f = customerFields(req.body, { contact_name: "", email: "", phone: "", notes: "", screen_limit: null, active: 1 });
  const r = run(`INSERT INTO customers (name, contact_name, email, phone, notes, screen_limit, active, created_at, biz_type, lang, cell, sms_ok, address)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, f.name, f.contact_name, f.email, f.phone, f.notes, f.screen_limit, f.active, now(),
    f.biz_type, f.lang, f.cell, f.sms_ok, f.address);
  const c = get("SELECT * FROM customers WHERE id = ?", r.lastInsertRowid);
  // Also add them to the billing app (awaiting setup), unless your team unticked it.
  let billingNote = null;
  if (billing.configured() && req.body.billing !== false && req.body.billing !== "off") {
    try { const j = await billing.addClient(c); run("UPDATE customers SET billing_client_id = ? WHERE id = ?", j.id, c.id); }
    catch (e) { billingNote = "Added here, but not in billing: " + e.message; }
  }
  res.status(201).json(Object.assign(customerOut(loadCustomer(c.id)), { billingNote }));
});

// Filling in a new client: business lookup (Google, only when "Find online" is tapped) and address suggestions (free).
router.get("/lookup/config", auth.requireStaff, (req, res) => res.json({ places: places.configured }));
router.get("/lookup/address", auth.requireStaff, async (req, res) => res.json({ items: await addressLookup.suggest(req.query.q) }));
router.get("/lookup/business", auth.requireStaff, auth.requireAdmin, async (req, res) => {
  try { res.json({ items: await places.search(req.query.q) }); }
  catch (e) { if (e instanceof PlacesError) throw bad(e.message); throw e; }
});

/** Add an existing client to the billing app (and link them). */
router.post("/customers/:id/billing-create", auth.requireStaff, auth.requireAdmin, async (req, res) => {
  const c = loadCustomer(intId(req.params.id));
  if (c.billing_client_id) throw bad("Already linked to billing.");
  const j = await billing.addClient(c);
  run("UPDATE customers SET billing_client_id = ? WHERE id = ?", j.id, c.id);
  billing.unignore(j.id);
  res.json(customerOut(loadCustomer(c.id)));
});

/** A linked client's personal billing setup page (to send them), while it isn't set up yet. */
router.post("/customers/:id/billing-setup-link", auth.requireStaff, auth.requireAdmin, async (req, res) => {
  const c = loadCustomer(intId(req.params.id));
  if (!c.billing_client_id) throw bad("Link this client to billing first.");
  res.json(await billing.setupLink(c.billing_client_id));
});

/** Your team's admins: one tap into the billing app as the same email (billing's own login code still applies). */
router.post("/billing/sso", auth.requireStaff, auth.requireAdmin, async (req, res) => {
  res.json({ url: await billing.ssoLink(req.user.email) });
});

function loadCustomer(id) {
  const c = get("SELECT * FROM customers WHERE id = ?", id);
  if (!c) throw notFound("Customer");
  return c;
}

router.patch("/customers/:id", auth.requireStaff, auth.requireAdmin, (req, res) => {
  const c = loadCustomer(intId(req.params.id));
  const f = customerFields(req.body, c);
  run("UPDATE customers SET name=?, contact_name=?, email=?, phone=?, notes=?, screen_limit=?, active=?, biz_type=?, lang=?, cell=?, sms_ok=?, address=? WHERE id=?",
    f.name, f.contact_name, f.email, f.phone, f.notes, f.screen_limit, f.active, f.biz_type, f.lang, f.cell, f.sms_ok, f.address, c.id);
  if (!f.active) run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE customer_id = ?)", c.id);
  res.json(customerOut(loadCustomer(c.id)));
});

router.delete("/customers/:id", auth.requireStaff, auth.requireAdmin, (req, res) => {
  const c = loadCustomer(intId(req.params.id));
  const n = get("SELECT COUNT(*) n FROM screens WHERE customer_id = ? AND paired_at IS NOT NULL", c.id).n;
  if (n) throw bad(`Remove this customer's ${n} screen(s) first.`);
  const files = all("SELECT file FROM media WHERE customer_id = ? AND file IS NOT NULL", c.id);
  tx(() => {
    // Explicit deletes (not only ON DELETE CASCADE): the customer_id columns were added by ALTER TABLE.
    run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE customer_id = ?)", c.id);
    for (const t of ["users", "playlists", "media", "screens"]) run(`DELETE FROM ${t} WHERE customer_id = ?`, c.id);
    run("DELETE FROM customers WHERE id = ?", c.id);
  });
  for (const f of files) fs.rm(path.join(DATA_DIR, "media", f.file), { force: true }, () => {});
  // Don't add them back from the billing app.
  billing.ignore(c.billing_client_id);
  res.json({ ok: true });
});

// ---------- users ----------
// Staff admins manage staff (switcher on "All customers") or a customer's users (customer picked).
// A customer's admin manages only their own customer's users.
const userCols = "u.id, u.email, u.name, u.role, u.customer_id, u.created_at, u.skip_code, c.name AS customer_name";
const userOut = u => ({ ...auth.publicUser(u), createdAt: u.created_at, skipCode: !!u.skip_code });
const userQuery = `SELECT ${userCols} FROM users u LEFT JOIN customers c ON c.id = u.customer_id`;

function loadManagedUser(req, id) {
  const u = get(userQuery + " WHERE u.id = ?", id);
  if (!u || (u.customer_id || null) !== (req.cid || null)) throw notFound("User");
  return u;
}
const staffAdmins = () => get("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND customer_id IS NULL").n;

router.get("/users", auth.requireAdmin, (req, res) => {
  const rows = req.cid ? all(userQuery + " WHERE u.customer_id = ? ORDER BY u.email", req.cid)
    : all(userQuery + " WHERE u.customer_id IS NULL ORDER BY u.email");
  res.json(rows.map(userOut));
});

router.post("/users", auth.requireAdmin, (req, res) => {
  const email = str(req.body.email, 200, "Email").toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad("Enter a valid email.");
  const password = String(req.body.password || "");
  if (password.length < 8) throw bad("Password must be at least 8 characters.");
  const role = req.body.role === "admin" ? "admin" : "editor";
  if (get("SELECT id FROM users WHERE email = ?", email)) throw bad("A user with that email already exists.");
  const r = run("INSERT INTO users (email, name, password_hash, role, customer_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    email, str(req.body.name, 100, "Name"), auth.hashPassword(password), role, req.cid || null, now());
  res.status(201).json(userOut(get(userQuery + " WHERE u.id = ?", r.lastInsertRowid)));
});

router.patch("/users/:id", auth.requireAdmin, (req, res) => {
  const u = loadManagedUser(req, intId(req.params.id));
  tx(() => {
    if (req.body.name !== undefined) run("UPDATE users SET name = ? WHERE id = ?", str(req.body.name, 100, "Name"), u.id);
    // Only your team's admins can turn the login code off, and only for a client's login.
    if (req.body.skipCode !== undefined && req.isStaff && u.customer_id) run("UPDATE users SET skip_code = ? WHERE id = ?", req.body.skipCode ? 1 : 0, u.id);
    if (req.body.role !== undefined) {
      const role = req.body.role === "admin" ? "admin" : "editor";
      if (u.role === "admin" && role !== "admin") {
        if (!u.customer_id && staffAdmins() <= 1) throw bad("There must be at least one admin.");
        if (u.id === req.user.id) throw bad("You can't remove your own admin rights.");
      }
      run("UPDATE users SET role = ? WHERE id = ?", role, u.id);
    }
    if (req.body.password) {
      if (String(req.body.password).length < 8) throw bad("Password must be at least 8 characters.");
      run("UPDATE users SET password_hash = ? WHERE id = ?", auth.hashPassword(String(req.body.password)), u.id);
      run("DELETE FROM sessions WHERE user_id = ?", u.id);
      twostep.forgetDevices(u.id);
    }
  });
  res.json(userOut(get(userQuery + " WHERE u.id = ?", u.id)));
});

router.delete("/users/:id", auth.requireAdmin, (req, res) => {
  const u = loadManagedUser(req, intId(req.params.id));
  if (u.id === req.user.id) throw bad("You can't delete your own login.");
  run("DELETE FROM users WHERE id = ?", u.id);
  res.json({ ok: true });
});

// ---------- dashboard ----------
function screenSummary(s) {
  let status = {};
  try { status = JSON.parse(s.status_json || "{}"); } catch (_) {}
  return {
    id: s.id, name: s.name, location: s.location, notes: s.notes,
    customerId: s.customer_id, customerName: s.customer_name || null,
    playlistId: s.playlist_id, playlistName: s.playlist_name || null,
    orientation: s.orientation, volume: s.volume,
    model: s.model, appVersion: s.app_version, ip: s.ip,
    online: !s.planned && isOnline(s), lastSeen: s.last_seen, pairedAt: s.planned ? null : s.paired_at, planned: !!s.planned,
    status,
    screenshot: s.screenshot_file ? "/screenshots/" + s.screenshot_file : null, screenshotAt: s.screenshot_at,
    scheduleCount: s.schedule_count || 0,
    lat: s.lat, lng: s.lng, address: s.address || "", timeZone: s.time_zone || "",
    channelId: s.channel_id || null, channelName: s.channel_name || null,
    wallId: s.wall_id || null, wallName: s.wall_name || null, wallCol: s.wall_col, wallRow: s.wall_row,
    // In a wall that only adds effects: the screen still shows (and is designed with) its own design.
    wallOwn: !!s.wall_id && s.wall_mode === "own",
    // Which design layers are on (for the Design page).
    layersOn: (l => ["video", "specials", "text", "effects"].filter(k => l[k].enabled))(parseLayers(s.layers_json))
  };
}
const screenQuery = `SELECT s.*, p.name AS playlist_name, cu.name AS customer_name, ch.name AS channel_name, wl.name AS wall_name, wl.mode AS wall_mode,
  (SELECT COUNT(*) FROM schedules sc WHERE sc.screen_id = s.id) AS schedule_count
  FROM screens s LEFT JOIN playlists p ON p.id = s.playlist_id LEFT JOIN customers cu ON cu.id = s.customer_id
  LEFT JOIN channels ch ON ch.id = s.channel_id LEFT JOIN walls wl ON wl.id = s.wall_id
  WHERE s.paired_at IS NOT NULL`;

router.get("/dashboard", (req, res) => {
  const [w, p] = scope(req, "s");
  const screens = all(screenQuery + w + " ORDER BY s.name", ...p).map(screenSummary);
  const [mw, mp] = scope(req);
  const m = get("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM media WHERE 1=1" + mw, ...mp);
  res.json({
    screens: screens.length,
    online: screens.filter(s => s.online).length,
    offline: screens.filter(s => !s.online && !s.planned),
    planned: screens.filter(s => s.planned),
    noContent: screens.filter(s => (!s.wallId || s.wallOwn) && !(s.layersOn || []).some(k => k !== "video")),
    media: m.n, mediaBytes: m.bytes,
    playlists: get("SELECT COUNT(*) n FROM playlists WHERE 1=1" + mw, ...mp).n,
    customers: req.isStaff && !req.cid ? get("SELECT COUNT(*) n FROM customers").n : null
  });
});

// ---------- screens ----------
router.get("/screens", (req, res) => {
  const [w, p] = scope(req, "s");
  res.json(all(screenQuery + w + " ORDER BY cu.name, s.name, s.id", ...p).map(screenSummary));
});

function loadScreen(req, id) {
  const [w, p] = scope(req, "s");
  const s = get(screenQuery + " AND s.id = ?" + w, id, ...p);
  if (!s) throw notFound("Screen");
  return s;
}

router.get("/screens/:id", (req, res) => {
  const s = loadScreen(req, intId(req.params.id));
  const schedules = all(`SELECT sc.*, p.name AS playlist_name FROM schedules sc JOIN playlists p ON p.id = sc.playlist_id
                         WHERE sc.screen_id = ? ORDER BY sc.position, sc.id`, s.id)
    .map(x => ({ id: x.id, playlistId: x.playlist_id, playlistName: x.playlist_name, days: x.days, start: x.start_time, end: x.end_time }));
  const pending = all("SELECT type, created_at FROM commands WHERE screen_id = ? AND delivered_at IS NULL ORDER BY id", s.id);
  res.json({ ...screenSummary(s), schedules, pendingCommands: pending, layers: layersOut(s) });
});

// ---------- channels: one playlist + layers design for many screens ----------
function checkChannel(id, customerId) {
  if (id === null || id === "" || id === undefined) return null;
  const n = intId(id);
  if (!get("SELECT id FROM channels WHERE id = ? AND customer_id = ?", n, customerId)) throw bad("That channel doesn't belong to this client.");
  return n;
}
const channelQuery = `SELECT c.*, p.name AS playlist_name, cu.name AS customer_name FROM channels c
  LEFT JOIN playlists p ON p.id = c.playlist_id LEFT JOIN customers cu ON cu.id = c.customer_id WHERE 1=1`;
function loadChannel(req, id) {
  const [w, p] = scope(req, "c");
  const c = get(channelQuery + " AND c.id = ?" + w, id, ...p);
  if (!c) throw notFound("Channel");
  return c;
}
function channelOut(c, full) {
  const layers = parseLayers(c.layers_json);
  const out = {
    id: c.id, name: c.name, customerId: c.customer_id, customerName: c.customer_name,
    playlistId: c.playlist_id, playlistName: c.playlist_name || null, updatedAt: c.updated_at,
    layersOn: ["video", "specials", "text", "effects"].filter(k => layers[k].enabled),
    screens: all("SELECT id, name, last_seen FROM screens WHERE channel_id = ? AND paired_at IS NOT NULL ORDER BY name", c.id)
      .map(s => ({ id: s.id, name: s.name, online: isOnline(s) }))
  };
  if (full) out.layers = withImages(layers, clientImage(c.customer_id), clientWidget(c.customer_id), clientVideo(c.customer_id));
  return out;
}

router.get("/channels", (req, res) => {
  const [w, p] = scope(req, "c");
  res.json(all(channelQuery + w + " ORDER BY c.name COLLATE NOCASE", ...p).map(c => channelOut(c)));
});

router.post("/channels", (req, res) => {
  const cid = targetCustomer(req);
  const name = str(req.body.name, 100, "Name");
  if (!name) throw bad("Give the channel a name.");
  const r = run("INSERT INTO channels (customer_id, name, playlist_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    cid, name, checkPlaylist(req.body.playlistId, cid), now(), now());
  res.status(201).json(channelOut(loadChannel({ cid: null }, r.lastInsertRowid), true));
});

router.get("/channels/:id", (req, res) => res.json(channelOut(loadChannel(req, intId(req.params.id)), true)));

router.patch("/channels/:id", (req, res) => {
  const c = loadChannel(req, intId(req.params.id));
  const name = req.body.name !== undefined ? str(req.body.name, 100, "Name") : c.name;
  if (!name) throw bad("Give the channel a name.");
  const pl = req.body.playlistId !== undefined ? checkPlaylist(req.body.playlistId, c.customer_id) : c.playlist_id;
  run("UPDATE channels SET name = ?, playlist_id = ?, updated_at = ? WHERE id = ?", name, pl, now(), c.id);
  res.json(channelOut(loadChannel(req, c.id), true));
});

router.put("/channels/:id/layers", (req, res) => {
  const c = loadChannel(req, intId(req.params.id));
  const img = clientImage(c.customer_id);
  run("UPDATE channels SET layers_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(sanitizeLayers(req.body, clientMedia(c.customer_id))), now(), c.id);
  res.json(channelOut(loadChannel(req, c.id), true).layers);
});

// The screens on this channel: exactly the ones listed (others are taken off it).
router.put("/channels/:id/screens", (req, res) => {
  const c = loadChannel(req, intId(req.params.id));
  const ids = (Array.isArray(req.body.screenIds) ? req.body.screenIds : []).map(intId);
  for (const id of ids) if (!get("SELECT id FROM screens WHERE id = ? AND customer_id = ? AND paired_at IS NOT NULL", id, c.customer_id)) throw bad("A screen in that list doesn't belong to this client.");
  tx(() => {
    run("UPDATE screens SET channel_id = NULL WHERE channel_id = ?", c.id);
    ids.forEach(id => run("UPDATE screens SET channel_id = ? WHERE id = ?", c.id, id));
  });
  res.json(channelOut(loadChannel(req, c.id)));
});

router.delete("/channels/:id", (req, res) => {
  const c = loadChannel(req, intId(req.params.id));
  tx(() => { run("UPDATE screens SET channel_id = NULL WHERE channel_id = ?", c.id); run("DELETE FROM channels WHERE id = ?", c.id); });
  res.json({ ok: true });
});

// ---------- price list: prices designs show with tags like {price:ribeye} ----------
const prices = require("./prices");
const byWho = req => req.user.name || req.user.email;
router.get("/prices", (req, res) => {
  const cid = targetCustomer(req);
  res.json({ prices: prices.listPrices(cid), keys: req.user.role === "admin" ? prices.listKeys(cid) : null });
});
router.post("/prices", (req, res) => res.status(201).json(prices.createPrice(targetCustomer(req), req.body, byWho(req))));
router.post("/prices/import", (req, res) => res.json(prices.importPrices(targetCustomer(req), req.body, byWho(req))));
router.patch("/prices/:id", (req, res) => res.json(prices.updatePrice(req.cid || null, intId(req.params.id), req.body, byWho(req))));
router.delete("/prices/:id", (req, res) => { prices.deletePrice(req.cid || null, intId(req.params.id)); res.json({ ok: true }); });
// Store keys let a store program (the inventory app on the store's PC) read and change this client's prices only.
router.post("/price-keys", auth.requireAdmin, (req, res) => res.status(201).json(prices.createKey(targetCustomer(req), req.body.name)));
router.delete("/price-keys/:id", auth.requireAdmin, (req, res) => { prices.deleteKey(targetCustomer(req), intId(req.params.id)); res.json({ ok: true }); });
// Register connections (Acadia POS): the portal reads the prices from the register's API every few minutes.
const posSync = require("./posSync");
router.get("/pos-links", auth.requireAdmin, (req, res) => res.json(posSync.listLinks(targetCustomer(req))));
router.post("/pos-links/acadia/preview", auth.requireAdmin, async (req, res) => res.json(await posSync.previewLink(targetCustomer(req), req.body)));
router.put("/pos-links/acadia", auth.requireAdmin, async (req, res) => res.json(await posSync.saveLink(targetCustomer(req), req.body, byWho(req))));
router.post("/pos-links/acadia/sync", auth.requireAdmin, async (req, res) => res.json(await posSync.syncNow(targetCustomer(req))));
router.patch("/pos-links/acadia", auth.requireAdmin, (req, res) => res.json(posSync.setEnabled(targetCustomer(req), req.body.enabled !== false)));
router.delete("/pos-links/acadia", auth.requireAdmin, (req, res) => { posSync.deleteLink(targetCustomer(req)); res.json({ ok: true }); });

// ---------- video walls: one big picture across several screens ----------
const wallQuery = `SELECT w.*, p.name AS playlist_name, cu.name AS customer_name FROM walls w
  LEFT JOIN playlists p ON p.id = w.playlist_id LEFT JOIN customers cu ON cu.id = w.customer_id WHERE 1=1`;
function loadWall(req, id) {
  const [w, p] = scope(req, "w");
  const x = get(wallQuery + " AND w.id = ?" + w, id, ...p);
  if (!x) throw notFound("Video wall");
  return x;
}
function wallOut(w) {
  return {
    id: w.id, name: w.name, customerId: w.customer_id, customerName: w.customer_name,
    cols: w.cols, rows: w.rows, bezel: w.bezel, fit: w.fit, mode: w.mode === "own" ? "own" : "wall", effects: wallEffects(w),
    playlistId: w.playlist_id, playlistName: w.playlist_name || null, updatedAt: w.updated_at,
    layersOn: (l => ["specials", "text", "effects"].filter(k => l[k].enabled))(parseLayers(w.layers_json)),
    tiles: all("SELECT id, name, wall_col, wall_row, last_seen, planned FROM screens WHERE wall_id = ? AND paired_at IS NOT NULL ORDER BY wall_row, wall_col", w.id)
      .map(s => ({ screenId: s.id, name: s.name, col: s.wall_col, row: s.wall_row, online: !s.planned && isOnline(s), planned: !!s.planned }))
  };
}
function wallFields(body, cur) {
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const name = body.name !== undefined ? str(body.name, 100, "Name") : cur.name;
  if (!name) throw bad("Give the video wall a name.");
  const bz = body.bezel !== undefined ? Number(body.bezel) : cur.bezel;
  return {
    name, cols: body.cols !== undefined ? int(body.cols, 1, 6, cur.cols) : cur.cols, rows: body.rows !== undefined ? int(body.rows, 1, 6, cur.rows) : cur.rows,
    bezel: Number.isFinite(bz) ? Math.min(10, Math.max(0, Math.round(bz * 100) / 100)) : 0,
    fit: (body.fit !== undefined ? body.fit : cur.fit) === "fit" ? "fit" : "fill",
    mode: (body.mode !== undefined ? body.mode : cur.mode) === "own" ? "own" : "wall"
  };
}

router.get("/walls", (req, res) => {
  const [w, p] = scope(req, "w");
  res.json(all(wallQuery + w + " ORDER BY w.name COLLATE NOCASE", ...p).map(wallOut));
});

router.post("/walls", (req, res) => {
  const cid = targetCustomer(req);
  const f = wallFields(req.body || {}, { name: "", cols: 2, rows: 1, bezel: 0, fit: "fill", mode: "wall" });
  const r = run("INSERT INTO walls (customer_id, name, cols, rows, playlist_id, bezel, fit, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    cid, f.name, f.cols, f.rows, checkPlaylist(req.body.playlistId, cid), f.bezel, f.fit, f.mode, now(), now());
  res.status(201).json(wallOut(loadWall({ cid: null }, r.lastInsertRowid)));
});

router.get("/walls/:id", (req, res) => {
  const w = loadWall(req, intId(req.params.id));
  // With its design (for the designer): pictures and widgets attached.
  res.json({ ...wallOut(w), layers: withImages(parseLayers(w.layers_json), clientImage(w.customer_id), clientWidget(w.customer_id), clientVideo(w.customer_id)) });
});

// The wall's design: one design across all its screens.
router.put("/walls/:id/layers", (req, res) => {
  const w = loadWall(req, intId(req.params.id));
  const clean = sanitizeLayers(req.body, clientMedia(w.customer_id));
  run("UPDATE walls SET layers_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(clean), now(), w.id);
  res.json(withImages(clean, clientImage(w.customer_id), clientWidget(w.customer_id), clientVideo(w.customer_id)));
});

router.patch("/walls/:id", (req, res) => {
  const w = loadWall(req, intId(req.params.id));
  const f = wallFields(req.body || {}, w);
  const pl = req.body.playlistId !== undefined ? checkPlaylist(req.body.playlistId, w.customer_id) : w.playlist_id;
  const fx = req.body.effects !== undefined ? JSON.stringify(sanitizeLayers({ effects: req.body.effects || {} }, id => !!clientImage(w.customer_id)(id)).effects) : w.effects_json;
  tx(() => {
    run("UPDATE walls SET name = ?, cols = ?, rows = ?, playlist_id = ?, bezel = ?, fit = ?, mode = ?, effects_json = ?, updated_at = ? WHERE id = ?", f.name, f.cols, f.rows, pl, f.bezel, f.fit, f.mode, fx, now(), w.id);
    // A smaller grid lets go of the screens that no longer fit.
    run("UPDATE screens SET wall_id = NULL, wall_col = NULL, wall_row = NULL WHERE wall_id = ? AND (wall_col >= ? OR wall_row >= ?)", w.id, f.cols, f.rows);
  });
  res.json(wallOut(loadWall(req, w.id)));
});

// Which screen sits where: exactly the tiles listed (other screens leave the wall). A screen can be in one wall only.
router.put("/walls/:id/screens", (req, res) => {
  const w = loadWall(req, intId(req.params.id));
  const tiles = (Array.isArray(req.body.tiles) ? req.body.tiles : []).map(t => ({ screenId: intId(t && t.screenId), col: Math.round(Number(t && t.col)), row: Math.round(Number(t && t.row)) }));
  const cells = new Set(), ids = new Set();
  for (const t of tiles) {
    if (!(t.col >= 0 && t.col < w.cols && t.row >= 0 && t.row < w.rows)) throw bad("A screen is placed outside the wall's grid.");
    if (cells.has(t.col + ":" + t.row)) throw bad("Two screens are in the same spot.");
    if (ids.has(t.screenId)) throw bad("A screen can only be in one spot.");
    if (!get("SELECT id FROM screens WHERE id = ? AND customer_id = ? AND paired_at IS NOT NULL", t.screenId, w.customer_id)) throw bad("A screen in that list doesn't belong to this client.");
    cells.add(t.col + ":" + t.row); ids.add(t.screenId);
  }
  tx(() => {
    run("UPDATE screens SET wall_id = NULL, wall_col = NULL, wall_row = NULL WHERE wall_id = ?", w.id);
    tiles.forEach(t => run("UPDATE screens SET wall_id = ?, wall_col = ?, wall_row = ? WHERE id = ?", w.id, t.col, t.row, t.screenId));
    run("UPDATE walls SET updated_at = ? WHERE id = ?", now(), w.id);
  });
  res.json(wallOut(loadWall(req, w.id)));
});

router.delete("/walls/:id", (req, res) => {
  const w = loadWall(req, intId(req.params.id));
  tx(() => { run("UPDATE screens SET wall_id = NULL, wall_col = NULL, wall_row = NULL WHERE wall_id = ?", w.id); run("DELETE FROM walls WHERE id = ?", w.id); });
  res.json({ ok: true });
});

// ---------- screen layers (video, specials, text, effects) ----------
// A client's own pictures and videos, plus global media (shared with every client). customerId null = global media only.
const clientImage = customerId => id => get("SELECT id, file, sha256, size, name FROM media WHERE id = ? AND kind = 'image' AND (customer_id = ? OR is_global = 1)", id, customerId);
/** A client's widget (not a design slide), for widgets placed on a design. */
const clientWidget = customerId => id => get("SELECT id, name, widget_json FROM media WHERE id = ? AND kind = 'widget' AND customer_id = ? AND widget_json NOT LIKE '%\"type\":\"design\"%'", id, customerId);
/** Checks a picture or widget id used in a design belongs to the client. */
const clientVideo = customerId => id => get("SELECT id, file, sha256, size, name FROM media WHERE id = ? AND kind = 'video' AND (customer_id = ? OR is_global = 1)", id, customerId);
const clientMedia = customerId => { const img = clientImage(customerId), wid = clientWidget(customerId), vid = clientVideo(customerId); return (id, kind) => !!(kind === "widget" ? wid(id) : kind === "video" ? vid(id) : img(id)); };
const layersOut = s => withImages(parseLayers(s.layers_json), clientImage(s.customer_id), clientWidget(s.customer_id), clientVideo(s.customer_id));

router.get("/screens/:id/layers", (req, res) => res.json(layersOut(loadScreen(req, intId(req.params.id)))));

router.put("/screens/:id/layers", (req, res) => {
  const s = loadScreen(req, intId(req.params.id));
  const img = clientImage(s.customer_id);
  const clean = sanitizeLayers(req.body, clientMedia(s.customer_id));
  run("UPDATE screens SET layers_json = ? WHERE id = ?", JSON.stringify(clean), s.id);
  res.json(layersOut(loadScreen(req, s.id)));
});

/** A playlist id (or empty) that must belong to the given customer. */
function checkPlaylist(id, customerId) {
  if (id === null || id === "" || id === undefined) return null;
  const n = intId(id);
  if (!get("SELECT id FROM playlists WHERE id = ? AND customer_id = ?", n, customerId)) throw bad("That playlist doesn't belong to this customer.");
  return n;
}

function checkScreenLimit(cid) {
  const c = loadCustomer(cid);
  if (c.screen_limit === null) return;
  const used = get("SELECT COUNT(*) n FROM screens WHERE customer_id = ? AND paired_at IS NOT NULL", cid).n;
  const tr = trial.trialState(c);
  if (tr === "on") {
    if (used < trial.TRIAL_SCREENS) return;
    throw bad("Your free trial includes " + trial.TRIAL_SCREENS + " screen. To add more, set up your monthly payment under Billing.");
  }
  if (tr === "over") throw bad("Your free trial has ended. Set up your monthly payment under Billing to keep using your TVs.");
  if (c.screen_limit === 0 && c.self_signup) throw bad("Set up your monthly payment under Billing first. Then you can connect your TVs (it can take a few minutes after you finish).");
  if (used >= c.screen_limit) throw bad(`${c.name} already has ${used} of ${c.screen_limit} screens. To add more, choose more screens under Billing (or your provider can raise the limit).`);
}

/** A screen set up ahead of time: name, playlist and layers, with no TV yet. A TV is connected later with its code. */
router.post("/screens/plan", (req, res) => {
  const cid = targetCustomer(req);
  checkScreenLimit(cid);
  const name = str(req.body.name, 100, "Name");
  if (!name) throw bad("Give the screen a name.");
  // Placeholder device id and a token hash no real token can match (real hashes are 64 hex characters).
  const r = run(`INSERT INTO screens (device_id, token_hash, paired_at, planned, customer_id, name, location, playlist_id, channel_id, created_at)
    VALUES (?, 'planned', ?, 1, ?, ?, ?, ?, ?, ?)`, "planned-" + crypto.randomUUID(), now(), cid, name,
    str(req.body.location, 200, "Location"), checkPlaylist(req.body.playlistId, cid), checkChannel(req.body.channelId, cid), now());
  res.status(201).json(screenSummary(loadScreen({ cid: null }, r.lastInsertRowid)));
});

/**
 * Pair the TV showing this code. With screenId, the TV takes over that screen (a planned one, or an existing
 * screen whose TV is being replaced) and keeps its name, playlist, schedule and layers.
 */
router.post("/screens/pair", (req, res) => {
  const cid = targetCustomer(req);
  const code = String(req.body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length !== 6) throw bad("Enter the 6-character code shown on the TV.");
  const target = req.body.screenId ? loadScreen(req, intId(req.body.screenId)) : null;
  if (target && target.customer_id !== cid) throw bad("That screen belongs to another client.");
  const s = get("SELECT * FROM screens WHERE pairing_code = ? AND paired_at IS NULL", code);
  if (!s) throw bad("No screen is showing that code. Check the TV and try again.");
  if (target) {
    tx(() => {
      // The waiting TV's row goes; its device id and token move onto the prepared screen.
      run("DELETE FROM screens WHERE id = ?", s.id);
      run(`UPDATE screens SET device_id = ?, token_hash = ?, model = ?, app_version = ?, ip = ?, last_seen = ?, status_json = ?,
        screenshot_file = NULL, screenshot_at = NULL, planned = 0, paired_at = ? WHERE id = ?`,
        s.device_id, s.token_hash, s.model, s.app_version, s.ip, s.last_seen, s.status_json, now(), target.id);
      run("DELETE FROM commands WHERE screen_id = ? AND delivered_at IS NULL", target.id);
    });
    if (target.screenshot_file) fs.rm(path.join(DATA_DIR, "screenshots", target.screenshot_file), { force: true }, () => {});
    return res.status(201).json(screenSummary(loadScreen({ cid: null }, target.id)));
  }
  checkScreenLimit(cid);
  const name = str(req.body.name, 100, "Name") || "Screen " + code;
  run("UPDATE screens SET paired_at = ?, pairing_code = NULL, customer_id = ?, name = ?, location = ?, playlist_id = ? WHERE id = ?",
    now(), cid, name, str(req.body.location, 200, "Location"), checkPlaylist(req.body.playlistId, cid), s.id);
  res.status(201).json(screenSummary(loadScreen({ cid: null }, s.id)));
});

router.patch("/screens/:id", (req, res) => {
  const s = loadScreen(req, intId(req.params.id));
  const b = req.body;
  const f = {
    name: b.name !== undefined ? str(b.name, 100, "Name") || s.name : s.name,
    location: b.location !== undefined ? str(b.location, 200, "Location") : s.location,
    notes: b.notes !== undefined ? str(b.notes, 2000, "Notes") : s.notes,
    playlist_id: b.playlistId !== undefined ? checkPlaylist(b.playlistId, s.customer_id) : s.playlist_id,
    orientation: b.orientation !== undefined ? Number(b.orientation) : s.orientation,
    volume: b.volume !== undefined ? Math.round(Number(b.volume)) : s.volume
  };
  if (![0, 90, 180, 270].includes(f.orientation)) throw bad("Orientation must be 0, 90, 180 or 270.");
  if (!(f.volume >= 0 && f.volume <= 100)) throw bad("Volume must be 0 to 100.");
  // Map position: both numbers, or both empty to remove the pin.
  let lat = s.lat, lng = s.lng, address = s.address || "";
  if (b.lat !== undefined || b.lng !== undefined) {
    if (b.lat === null || b.lat === "") { lat = null; lng = null; }
    else {
      lat = Number(b.lat); lng = Number(b.lng);
      if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) throw bad("That map position isn't valid.");
    }
  }
  if (b.address !== undefined) address = str(b.address, 300, "Address");
  let timeZone = s.time_zone || "";
  if (b.timeZone !== undefined) {
    timeZone = String(b.timeZone || "").trim().slice(0, 64);
    if (timeZone) { try { new Intl.DateTimeFormat("en-US", { timeZone }); } catch (_) { throw bad("That time zone isn't valid."); } }
  }
  const channelId = b.channelId !== undefined ? checkChannel(b.channelId, s.customer_id) : s.channel_id;
  run("UPDATE screens SET name=?, location=?, notes=?, playlist_id=?, orientation=?, volume=?, lat=?, lng=?, address=?, channel_id=?, time_zone=? WHERE id=?",
    f.name, f.location, f.notes, f.playlist_id, f.orientation, f.volume, lat, lng, address, channelId, timeZone, s.id);
  res.json(screenSummary(loadScreen(req, s.id)));
});

router.post("/screens/bulk-assign", (req, res) => {
  const ids = (Array.isArray(req.body.screenIds) ? req.body.screenIds : []).map(intId);
  if (!ids.length) throw bad("Pick at least one screen.");
  const screens = ids.map(id => loadScreen(req, id));
  const owners = new Set(screens.map(s => s.customer_id));
  if (owners.size > 1 && req.body.playlistId) throw bad("Those screens belong to different customers. Pick screens of one customer.");
  const pl = checkPlaylist(req.body.playlistId, screens[0].customer_id);
  tx(() => screens.forEach(s => run("UPDATE screens SET playlist_id = ? WHERE id = ?", pl, s.id)));
  res.json({ ok: true, updated: screens.length });
});

/**
 * Staff admins only: move a screen (and its TV) to another client. The TV stays connected. Everything that
 * belonged to the old client is cleared: its playlist, schedule, channel, video wall place, design and screenshot.
 */
router.post("/screens/:id/move", auth.requireStaff, auth.requireAdmin, (req, res) => {
  const s = loadScreen({ cid: null }, intId(req.params.id));
  const to = intId(req.body.customerId);
  if (!to) throw bad("Choose the client to move it to.");
  loadCustomer(to);
  if (to === s.customer_id) throw bad("The screen already belongs to that client.");
  checkScreenLimit(to);
  tx(() => {
    run(`UPDATE screens SET customer_id = ?, playlist_id = NULL, channel_id = NULL, wall_id = NULL, wall_col = NULL, wall_row = NULL,
      layers_json = NULL, screenshot_file = NULL, screenshot_at = NULL WHERE id = ?`, to, s.id);
    run("DELETE FROM schedules WHERE screen_id = ?", s.id);
    if (!s.planned && !get("SELECT id FROM commands WHERE screen_id = ? AND type = 'reload' AND delivered_at IS NULL", s.id))
      run("INSERT INTO commands (screen_id, type, created_at) VALUES (?, 'reload', ?)", s.id, now());
  });
  if (s.screenshot_file) fs.rm(path.join(DATA_DIR, "screenshots", s.screenshot_file), { force: true }, () => {});
  res.json(screenSummary(loadScreen({ cid: null }, s.id)));
});

router.delete("/screens/:id", (req, res) => {
  const s = loadScreen(req, intId(req.params.id));
  run("DELETE FROM screens WHERE id = ?", s.id);
  if (s.screenshot_file) fs.rm(path.join(DATA_DIR, "screenshots", s.screenshot_file), { force: true }, () => {});
  res.json({ ok: true });
});

const COMMANDS = ["reload", "restart_app", "screenshot", "clear_cache", "identify", "reboot", "release_owner"];
router.post("/screens/:id/commands", (req, res) => {
  if (loadScreen(req, intId(req.params.id)).planned) throw bad("No TV is connected to this screen yet.");
  const s = loadScreen(req, intId(req.params.id));
  const type = String(req.body.type || "");
  if (!COMMANDS.includes(type)) throw bad("Unknown command.");
  // One pending command of each type is enough.
  if (!get("SELECT id FROM commands WHERE screen_id = ? AND type = ? AND delivered_at IS NULL", s.id, type))
    run("INSERT INTO commands (screen_id, type, created_at) VALUES (?, ?, ?)", s.id, type, now());
  res.status(202).json({ ok: true, online: isOnline(s) });
});

// The same command for every screen in view (e.g. "take screenshots of all").
router.post("/screens-commands", (req, res) => {
  const type = String(req.body.type || "");
  if (!["screenshot", "reload", "identify"].includes(type)) throw bad("Unknown command.");
  const [w, p] = scope(req, "s");
  const ids = all("SELECT s.id FROM screens s WHERE s.paired_at IS NOT NULL AND s.planned = 0" + w, ...p).map(r => r.id);
  tx(() => ids.forEach(id => {
    if (!get("SELECT id FROM commands WHERE screen_id = ? AND type = ? AND delivered_at IS NULL", id, type))
      run("INSERT INTO commands (screen_id, type, created_at) VALUES (?, ?, ?)", id, type, now());
  }));
  res.status(202).json({ ok: true, screens: ids.length });
});

// ---------- screen monitoring ----------
router.get("/monitoring", (req, res) => {
  const [w, p] = scope(req, "s");
  const screens = all(screenQuery + " AND s.planned = 0" + w + " ORDER BY cu.name, s.name", ...p).map(screenSummary);
  const nowHour = Math.floor(now() / 3600e3);
  const out = screens.map(s => {
    const rows = all("SELECT hour, minutes FROM screen_uptime WHERE screen_id = ? AND hour > ?", s.id, nowHour - 24 * 7);
    const byHour = new Map(rows.map(r => [r.hour, r.minutes]));
    // Only count time since the screen was paired, so a new screen isn't "90% down".
    const since = Math.floor((s.pairedAt || now()) / 3600e3);
    const pct = hours => {
      let have = 0, possible = 0;
      for (let hr = nowHour - hours + 1; hr <= nowHour; hr++) {
        if (hr < since) continue;
        possible += hr === nowHour ? Math.max(1, new Date(now()).getUTCMinutes()) : 60;
        have += byHour.get(hr) || 0;
      }
      return possible ? Math.min(100, Math.round(have / possible * 1000) / 10) : null;
    };
    const last24 = [];
    for (let hr = nowHour - 23; hr <= nowHour; hr++) last24.push(hr < since ? null : (byHour.get(hr) || 0));
    return { ...s, uptime24h: pct(24), uptime7d: pct(24 * 7), last24 };
  });
  res.json(out);
});

// ---------- reports (proof of play) ----------
/** from/to are YYYY-MM-DD in the viewer's time zone; tz = minutes behind UTC (JavaScript getTimezoneOffset). */
function reportRange(req) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const tz = Math.max(-840, Math.min(840, Math.round(Number(req.query.tz) || 0)));
  const today = new Date(now() - tz * 60e3).toISOString().slice(0, 10);
  const to = day.test(req.query.to || "") ? req.query.to : today;
  const from = day.test(req.query.from || "") ? req.query.from : new Date(Date.parse(to) - 6 * 864e5).toISOString().slice(0, 10);
  if (from > to) throw bad("The start date is after the end date.");
  if (Date.parse(to) - Date.parse(from) > 400 * 864e5) throw bad("Pick a range of at most 13 months.");
  const start = Date.parse(from + "T00:00:00Z") + tz * 60e3, end = Date.parse(to + "T00:00:00Z") + 864e5 + tz * 60e3;
  const where = [" WHERE pl.started_at >= ? AND pl.started_at < ?"], params = [start, end];
  if (req.cid) { where.push("pl.customer_id = ?"); params.push(req.cid); }
  if (req.query.screenId) { where.push("pl.screen_id = ?"); params.push(intId(req.query.screenId)); }
  return { from, to, tz, start, end, where: where.join(" AND "), params };
}

router.get("/reports", (req, res) => {
  const r = reportRange(req);
  const base = `FROM plays pl JOIN screens s ON s.id = pl.screen_id LEFT JOIN customers c ON c.id = pl.customer_id` + r.where;
  const totals = get(`SELECT COUNT(*) plays, COALESCE(SUM(pl.seconds),0) seconds, COUNT(DISTINCT pl.screen_id) screens, COUNT(DISTINCT pl.media_id) items ${base}`, ...r.params);
  const byDay = all(`SELECT date((pl.started_at / 1000) - ? * 60, 'unixepoch') day, COUNT(*) plays, SUM(pl.seconds) seconds ${base} GROUP BY day ORDER BY day`, r.tz, ...r.params);
  const byMedia = all(`SELECT pl.media_id mediaId, MAX(pl.media_name) name, MAX(pl.kind) kind, COUNT(*) plays, SUM(pl.seconds) seconds, COUNT(DISTINCT pl.screen_id) screens,
    MAX(c.name) customerName ${base} GROUP BY pl.media_id ORDER BY plays DESC LIMIT 500`, ...r.params);
  const byScreen = all(`SELECT pl.screen_id screenId, s.name, s.customer_id customerId, c.name customerName, COUNT(*) plays, SUM(pl.seconds) seconds,
    MAX(pl.started_at) lastPlay ${base} GROUP BY pl.screen_id ORDER BY plays DESC`, ...r.params);
  // Fill in days with no plays so the chart has no gaps.
  const days = [];
  for (let t = Date.parse(r.from); t <= Date.parse(r.to); t += 864e5) {
    const d = new Date(t).toISOString().slice(0, 10);
    days.push(byDay.find(x => x.day === d) || { day: d, plays: 0, seconds: 0 });
  }
  res.json({ from: r.from, to: r.to, totals, byDay: days, byMedia, byScreen });
});

const csvCell = v => { const s = v == null ? "" : String(v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? '"' + s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"' : s; };
router.get("/reports.csv", (req, res) => {
  const r = reportRange(req);
  const rows = all(`SELECT pl.started_at, pl.seconds, pl.media_name, pl.kind, pl.playlist_name, s.name screen, c.name client
    FROM plays pl JOIN screens s ON s.id = pl.screen_id LEFT JOIN customers c ON c.id = pl.customer_id ${r.where} ORDER BY pl.started_at LIMIT 200000`, ...r.params);
  const local = ms => new Date(ms - r.tz * 60e3).toISOString().replace("T", " ").slice(0, 19);
  const lines = [["Played at (local)", "Seconds", "Content", "Type", "Playlist", "Screen", "Client"].join(",")]
    .concat(rows.map(x => [local(x.started_at), x.seconds, x.media_name, x.kind, x.playlist_name, x.screen, x.client].map(csvCell).join(",")));
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="proof-of-play-${r.from}-to-${r.to}.csv"`);
  res.send("﻿" + lines.join("\r\n"));
});

// ---------- address search for the screen map (OpenStreetMap Nominatim) ----------
// Their rules: identify the app, at most 1 request per second, cache results.
const geoCache = new Map();
let geoLast = 0;
router.get("/geocode", async (req, res) => {
  const q = str(req.query.q, 200, "Address");
  if (q.length < 3) throw bad("Type an address first.");
  if (geoCache.has(q)) return res.json(geoCache.get(q));
  const wait = geoLast + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  geoLast = Date.now();
  let list;
  try {
    const r = await fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=" + encodeURIComponent(q), {
      headers: { "User-Agent": "SignagePortal/1.0 (self-hosted digital signage portal)", "Accept-Language": "en" },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    list = (await r.json()).map(x => ({ label: x.display_name, lat: Number(x.lat), lng: Number(x.lon) }));
  } catch (e) {
    throw new HttpError(502, "Address search isn't available right now. You can click the map instead.");
  }
  if (geoCache.size > 500) geoCache.clear();
  geoCache.set(q, list);
  res.json(list);
});

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
router.put("/screens/:id/schedules", (req, res) => {
  const s = loadScreen(req, intId(req.params.id));
  const list = Array.isArray(req.body) ? req.body : req.body.schedules;
  if (!Array.isArray(list) || list.length > 50) throw bad("Send a list of schedule slots.");
  const rows = list.map((x, i) => {
    const days = Number(x.days);
    if (!Number.isInteger(days) || days < 1 || days > 127) throw bad(`Slot ${i + 1}: pick at least one day.`);
    if (!TIME_RE.test(x.start) || !TIME_RE.test(x.end)) throw bad(`Slot ${i + 1}: times must be HH:MM.`);
    if (x.start === x.end) throw bad(`Slot ${i + 1}: start and end can't be the same.`);
    const pl = checkPlaylist(x.playlistId, s.customer_id);
    if (!pl) throw bad(`Slot ${i + 1}: pick a playlist.`);
    return [s.id, pl, days, x.start, x.end, i];
  });
  tx(() => {
    run("DELETE FROM schedules WHERE screen_id = ?", s.id);
    rows.forEach(r => run("INSERT INTO schedules (screen_id, playlist_id, days, start_time, end_time, position) VALUES (?,?,?,?,?,?)", ...r));
  });
  res.json({ ok: true });
});

// ---------- media ----------
const MEDIA_DIR = path.join(DATA_DIR, "media");
const EXT_OK = /^\.(jpe?g|png|gif|webp|bmp|mp4|m4v|webm|mkv|mov|3gp)$/i;
const upload = multer({
  storage: multer.diskStorage({
    destination: MEDIA_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString("hex") + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 2 * 1024 ** 3, files: 20 },
  fileFilter: (req, file, cb) => {
    const ok = /^(image|video)\//.test(file.mimetype) && EXT_OK.test(path.extname(file.originalname));
    cb(ok ? null : bad(`"${file.originalname}" isn't a supported image or video.`), ok);
  }
});

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", d => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

const mediaQuery = `SELECT m.id, m.name, m.kind, m.file, m.url, m.mime, m.size, m.sha256, m.created_at, m.customer_id, m.widget_json, m.category, m.is_global, c.name AS customer_name
  FROM media m LEFT JOIN customers c ON c.id = m.customer_id WHERE 1=1`;
const parseWidget = m => { try { return JSON.parse(m.widget_json || "null"); } catch (_) { return null; } };
/** Design slides (a template as a playlist slide): attach the pictures so the portal can show them. */
const designOut = (w, cid) => w && w.type === "design" && w.config
  ? { ...w, config: { ...w.config, layers: withImages(parseLayers(JSON.stringify(w.config.layers || null)), clientImage(cid), clientWidget(cid), clientVideo(cid)) } } : w;
/** Library categories. Videos, web pages and widgets go by their kind; pictures can be moved between these. */
const PICTURE_CATEGORIES = ["picture", "background", "png", "shape"];
const mediaCategory = m => m.kind === "image" ? (PICTURE_CATEGORIES.includes(m.category) ? m.category : m.mime === "image/png" ? "png" : "picture") : m.kind === "widget" && m.widget_json && /"type":"design"/.test(m.widget_json) ? "slide" : m.kind;
const pictureCategory = v => PICTURE_CATEGORIES.includes(v) ? v : null;
const mediaOut = m => ({ ...m, category: mediaCategory(m), widget_json: undefined, is_global: undefined, global: !!m.is_global, widget: m.kind === "widget" ? designOut(parseWidget(m), m.customer_id) : undefined,
  customerId: m.customer_id, customerName: m.customer_name, src: m.kind === "web" ? m.url : m.kind === "widget" ? "widget:" + m.id : "/media/" + m.file,
  usedIn: all("SELECT DISTINCT p.id, p.name FROM playlist_items pi JOIN playlists p ON p.id = pi.playlist_id WHERE pi.media_id = ?", m.id) });

/** Global media (shared with every client) is managed by your team's admins only. */
const globalAdmin = req => req.isStaff && req.user.role === "admin";
/** A media item this login may change: the client's own; your team also reaches global media. */
function loadMedia(req, id) {
  const [w, p] = req.cid && req.isStaff ? [" AND (m.customer_id = ? OR m.is_global = 1)", [req.cid]] : scope(req, "m");
  const m = get(mediaQuery + " AND m.id = ?" + w, id, ...p);
  if (!m) throw notFound("Media");
  if (m.is_global && req.user && req.method !== "GET" && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can change global media.");
  return m;
}

// A client's media library: their own media plus global media (shared with every client).
router.get("/media", (req, res) => {
  const [w, p] = req.cid ? [" AND (m.customer_id = ? OR m.is_global = 1)", [req.cid]] : ["", []];
  res.json(all(mediaQuery + w + " ORDER BY m.created_at DESC, m.id DESC", ...p).map(mediaOut).map(m => m.global && req.cid
    // Global media: only list where this client uses it (other clients' playlists stay private).
    ? { ...m, usedIn: all("SELECT DISTINCT p.id, p.name FROM playlist_items pi JOIN playlists p ON p.id = pi.playlist_id WHERE pi.media_id = ? AND p.customer_id = ?", m.id, req.cid) } : m));
});

// Check the customer before accepting the upload, so files aren't saved for nothing.
// ?global=1: your team's admins upload to global media (every client sees it); otherwise it's the client's own.
router.post("/media", (req, res, next) => {
  req.toGlobal = req.query.global === "1";
  if (req.toGlobal && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can upload global media.");
  req.targetCid = req.toGlobal ? null : targetCustomer(req);
  next();
}, upload.array("files", 20), async (req, res) => {
  const files = req.files || [];
  if (!files.length) throw bad("Choose at least one file.");
  const out = [];
  for (const f of files) {
    const sum = await hashFile(f.path);
    const kind = f.mimetype.startsWith("video/") ? "video" : "image";
    // The same file is already in global media: use that one instead of keeping a second copy (saves space).
    const same = !req.toGlobal && get("SELECT id FROM media WHERE is_global = 1 AND sha256 = ? AND kind = ? ORDER BY id LIMIT 1", sum, kind);
    if (same) { fs.rm(f.path, { force: true }, () => {}); out.push({ ...mediaOut(loadMedia({ cid: null }, same.id)), reused: true }); continue; }
    const name = path.basename(f.originalname, path.extname(f.originalname)).slice(0, 200) || f.filename;
    // Uploaded from a category tab (Backgrounds, Shapes…): pictures go into that category.
    const r = run("INSERT INTO media (name, kind, file, mime, size, sha256, customer_id, created_at, category, is_global) VALUES (?,?,?,?,?,?,?,?,?,?)",
      name, kind, f.filename, f.mimetype, f.size, sum, req.targetCid, now(), kind === "image" ? pictureCategory(req.body && req.body.category) : null, req.toGlobal ? 1 : 0);
    out.push(mediaOut(loadMedia({ cid: null }, r.lastInsertRowid)));
  }
  res.status(201).json(out);
});

// ---------- fonts (uploaded for designs) ----------
// A client's own fonts plus global ones (your team's admins upload those with ?global=1). Files: WOFF2, WOFF, TTF, OTF.
const FONT_EXT = /^\.(woff2|woff|ttf|otf)$/i;
const MAX_FONTS = 60;
const fontUpload = multer({
  storage: multer.diskStorage({
    destination: MEDIA_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString("hex") + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 15 * 1024 ** 2, files: 20 },
  fileFilter: (req, file, cb) => {
    const ok = FONT_EXT.test(path.extname(file.originalname));
    cb(ok ? null : bad(`"${file.originalname}" isn't a font file. Use TTF, OTF, WOFF or WOFF2.`), ok);
  }
});
/** The first bytes of a real font file (so a renamed picture or document isn't accepted). */
function isFontFile(file) {
  const fd = fs.openSync(file, "r"), b = Buffer.alloc(4);
  try { fs.readSync(fd, b, 0, 4, 0); } finally { fs.closeSync(fd); }
  const sig = b.toString("latin1");
  return ["wOF2", "wOFF", "OTTO", "true", "ttcf"].includes(sig) || b.readUInt32BE(0) === 0x00010000;
}
const fontOut = f => ({ id: f.id, name: f.name, family: "SOC " + f.id, src: "/media/" + f.file, size: f.size, global: !f.customer_id, value: "c:" + f.id, createdAt: f.created_at });
function loadFont(req, id) {
  const cid = req.cid || null;
  const f = get("SELECT * FROM fonts WHERE id = ? AND (customer_id IS NULL OR customer_id = ? OR ?)", id, cid || 0, req.isStaff && !req.cid ? 1 : 0);
  if (!f) throw notFound("Font");
  if (req.method !== "GET" && !f.customer_id && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can change global fonts.");
  return f;
}
router.get("/fonts", (req, res) => {
  const cid = req.cid || 0;
  res.json(all("SELECT * FROM fonts WHERE customer_id IS NULL OR customer_id = ? ORDER BY customer_id IS NULL, name COLLATE NOCASE", cid).map(fontOut));
});
router.post("/fonts", (req, res, next) => {
  req.toGlobal = req.query.global === "1";
  if (req.toGlobal && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can upload global fonts.");
  req.targetCid = req.toGlobal ? null : targetCustomer(req);
  next();
}, fontUpload.array("files", 20), async (req, res) => {
  const files = req.files || [];
  const drop = () => files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
  if (!files.length) throw bad("Choose a font file (TTF, OTF, WOFF or WOFF2).");
  const have = get("SELECT COUNT(*) n FROM fonts WHERE " + (req.toGlobal ? "customer_id IS NULL" : "customer_id = ?"), ...(req.toGlobal ? [] : [req.targetCid])).n;
  if (have + files.length > MAX_FONTS) { drop(); throw bad(`You can keep up to ${MAX_FONTS} fonts. Delete some first.`); }
  const badOne = files.find(f => !isFontFile(f.path));
  if (badOne) { drop(); throw bad(`"${badOne.originalname}" isn't a working font file.`); }
  const out = [];
  for (const f of files) {
    const sum = await hashFile(f.path);
    // Already uploaded (same file): keep the one there is.
    const same = get("SELECT * FROM fonts WHERE sha256 = ? AND " + (req.toGlobal ? "customer_id IS NULL" : "(customer_id = ? OR customer_id IS NULL)"), sum, ...(req.toGlobal ? [] : [req.targetCid]));
    if (same) { fs.rm(f.path, { force: true }, () => {}); out.push({ ...fontOut(same), reused: true }); continue; }
    const name = path.basename(f.originalname, path.extname(f.originalname)).replace(/[_-]+/g, " ").trim().slice(0, 80) || "Font";
    const r = run("INSERT INTO fonts (customer_id, name, file, sha256, size, created_at) VALUES (?,?,?,?,?,?)", req.targetCid, name, f.filename, sum, f.size, now());
    out.push(fontOut(get("SELECT * FROM fonts WHERE id = ?", r.lastInsertRowid)));
  }
  res.status(201).json(out);
});
router.patch("/fonts/:id", (req, res) => {
  const f = loadFont(req, intId(req.params.id));
  const name = str(req.body.name, 80, "Name").trim();
  if (!name) throw bad("Give the font a name.");
  run("UPDATE fonts SET name = ? WHERE id = ?", name, f.id);
  res.json(fontOut(get("SELECT * FROM fonts WHERE id = ?", f.id)));
});
router.delete("/fonts/:id", (req, res) => {
  const f = loadFont(req, intId(req.params.id));
  run("DELETE FROM fonts WHERE id = ?", f.id);
  // Keep the file if another font row still uses it (never, today), then remove it.
  if (!get("SELECT id FROM fonts WHERE file = ?", f.file)) fs.rm(path.join(MEDIA_DIR, f.file), { force: true }, () => {});
  res.json({ ok: true });
});

function checkUrl(u) {
  let url;
  try { url = new URL(String(u || "").trim()); } catch (_) { throw bad("Enter a full web address starting with https://"); }
  if (!/^https?:$/.test(url.protocol)) throw bad("Only http(s) web pages are supported.");
  return url.toString();
}

router.post("/media/web", (req, res) => {
  const cid = targetCustomer(req);
  const url = checkUrl(req.body.url);
  const name = str(req.body.name, 200, "Name") || new URL(url).hostname;
  const r = run("INSERT INTO media (name, kind, url, customer_id, created_at) VALUES (?, 'web', ?, ?, ?)", name, url, cid, now());
  res.status(201).json(mediaOut(loadMedia({ cid: null }, r.lastInsertRowid)));
});

router.post("/media/widget", async (req, res) => {
  const cid = targetCustomer(req);
  const type = String(req.body.type || "");
  const config = await cleanWidget(type, req.body.config, cid);
  const name = str(req.body.name, 200, "Name") || (type === "design" ? "Design slide" : type[0].toUpperCase() + type.slice(1));
  const r = run("INSERT INTO media (name, kind, widget_json, customer_id, created_at) VALUES (?, 'widget', ?, ?, ?)", name, JSON.stringify({ type, config }), cid, now());
  res.status(201).json(mediaOut(loadMedia({ cid: null }, r.lastInsertRowid)));
});

/** A design slide: a full-screen design (specials, text, pictures, effects) shown as a playlist item. No video layer. */
function cleanDesign(c, cid) {
  c = c && typeof c === "object" ? c : {};
  const img = clientImage(cid);
  const layers = sanitizeLayers(c.layers || {}, clientMedia(cid));
  layers.video = { enabled: false, region: "full" };
  return { bg: /^#[0-9a-f]{6}$/i.test(String(c.bg || "")) ? c.bg : "#0f172a", layers };
}
async function cleanWidget(type, config, cid) {
  if (type === "design") return cleanDesign(config, cid);
  try { return await widgets.sanitizeWidget(type, config); }
  catch (e) { if (e instanceof widgets.WidgetError) throw bad(e.message); throw e; }
}
async function liveData(type, config) {
  try { return await widgets.widgetData(type, config); }
  catch (e) { throw new HttpError(502, e instanceof widgets.WidgetError ? e.message : "Couldn't get live data right now. Try again in a minute."); }
}

// Live data for a saved widget (preview in the portal).
router.get("/media/:id/widget-data", async (req, res) => {
  const m = loadMedia(req, intId(req.params.id));
  const w = m.kind === "widget" && parseWidget(m);
  if (!w) throw notFound("Widget");
  res.json({ data: await liveData(w.type, w.config) });
});

// Live data while designing a widget that isn't saved yet.
router.post("/widget-preview", async (req, res) => {
  const type = String(req.body.type || "");
  const config = await cleanWidget(type, req.body.config, req.cid || null);
  res.json({ config, data: type === "design" ? null : await liveData(type, config) });
});

router.patch("/media/:id", async (req, res) => {
  const m = loadMedia(req, intId(req.params.id));
  if (req.body.config !== undefined && m.kind === "widget") {
    const w = parseWidget(m);
    run("UPDATE media SET widget_json = ? WHERE id = ?", JSON.stringify({ type: w.type, config: await cleanWidget(w.type, req.body.config, m.customer_id) }), m.id);
  }
  if (req.body.name !== undefined) run("UPDATE media SET name = ? WHERE id = ?", str(req.body.name, 200, "Name") || m.name, m.id);
  // Move a picture to another category ("auto" = back to what its file type says).
  if (req.body.category !== undefined && m.kind === "image") {
    if (req.body.category !== "auto" && !pictureCategory(req.body.category)) throw bad("Unknown category.");
    run("UPDATE media SET category = ? WHERE id = ?", pictureCategory(req.body.category), m.id);
  }
  if (req.body.url !== undefined && m.kind === "web") run("UPDATE media SET url = ? WHERE id = ?", checkUrl(req.body.url), m.id);
  res.json(mediaOut(loadMedia(req, m.id)));
});

// Design slides open in the designer: their layers (with pictures) and background.
function loadSlide(req) {
  const m = loadMedia(req, intId(req.params.id));
  const w = m.kind === "widget" && parseWidget(m);
  if (!w || w.type !== "design") throw notFound("Design slide");
  return { m, w };
}
const slideOut = (m, w) => ({ id: m.id, name: m.name, slide: true, bg: w.config.bg, layers: designOut(w, m.customer_id).config.layers,
  usedIn: all("SELECT DISTINCT p.id, p.name FROM playlist_items pi JOIN playlists p ON p.id = pi.playlist_id WHERE pi.media_id = ?", m.id) });
router.get("/slides/:id", (req, res) => { const { m, w } = loadSlide(req); res.json(slideOut(m, w)); });
router.put("/slides/:id/layers", (req, res) => {
  const { m, w } = loadSlide(req);
  const config = cleanDesign({ bg: req.body && req.body.bg !== undefined ? req.body.bg : w.config.bg, layers: req.body && req.body.layers ? req.body.layers : req.body }, m.customer_id);
  run("UPDATE media SET widget_json = ? WHERE id = ?", JSON.stringify({ type: "design", config }), m.id);
  res.json(designOut({ type: "design", config }, m.customer_id).config.layers);
});

router.delete("/media/:id", (req, res) => {
  const m = loadMedia(req, intId(req.params.id));
  run("DELETE FROM media WHERE id = ?", m.id);
  if (m.file) fs.rm(path.join(MEDIA_DIR, m.file), { force: true }, () => {});
  res.json({ ok: true });
});

// ---------- playlists ----------
function playlistOut(p, withItems) {
  const items = all(`SELECT pi.id, pi.media_id, pi.duration, m.name, m.kind, m.file, m.url, m.size, m.widget_json
                     FROM playlist_items pi JOIN media m ON m.id = pi.media_id
                     WHERE pi.playlist_id = ? ORDER BY pi.position, pi.id`, p.id);
  const out = {
    id: p.id, name: p.name, createdAt: p.created_at, updatedAt: p.updated_at,
    customerId: p.customer_id, customerName: p.customer_name || null,
    itemCount: items.length,
    videoCount: items.filter(i => i.kind === "video").length,
    // Videos play their full length, so they're not in this number.
    loopSeconds: items.filter(i => i.kind !== "video").reduce((a, i) => a + i.duration, 0),
    screens: all("SELECT id, name FROM screens WHERE playlist_id = ? AND paired_at IS NOT NULL ORDER BY name", p.id),
    scheduledOn: get("SELECT COUNT(DISTINCT screen_id) n FROM schedules WHERE playlist_id = ?", p.id).n
  };
  if (withItems) out.items = items.map(i => ({ id: i.id, mediaId: i.media_id, duration: i.duration, name: i.name, kind: i.kind,
    src: i.kind === "web" ? i.url : i.kind === "widget" ? "widget:" + i.media_id : "/media/" + i.file, size: i.size,
    widget: i.kind === "widget" ? parseWidget(i) : undefined }));
  return out;
}
const playlistQuery = "SELECT p.*, c.name AS customer_name FROM playlists p LEFT JOIN customers c ON c.id = p.customer_id WHERE 1=1";

router.get("/playlists", (req, res) => {
  const [w, p] = scope(req, "p");
  res.json(all(playlistQuery + w + " ORDER BY c.name COLLATE NOCASE, p.name COLLATE NOCASE", ...p).map(x => playlistOut(x)));
});

router.post("/playlists", (req, res) => {
  const cid = targetCustomer(req);
  const name = str(req.body.name, 100, "Name");
  if (!name) throw bad("Give the playlist a name.");
  const r = run("INSERT INTO playlists (name, customer_id, created_at, updated_at) VALUES (?, ?, ?, ?)", name, cid, now(), now());
  res.status(201).json(playlistOut(loadPlaylist({ cid: null }, r.lastInsertRowid), true));
});

function loadPlaylist(req, id) {
  const [w, p] = scope(req, "p");
  const pl = get(playlistQuery + " AND p.id = ?" + w, id, ...p);
  if (!pl) throw notFound("Playlist");
  return pl;
}

router.get("/playlists/:id", (req, res) => res.json(playlistOut(loadPlaylist(req, intId(req.params.id)), true)));

router.put("/playlists/:id", (req, res) => {
  const p = loadPlaylist(req, intId(req.params.id));
  const name = req.body.name !== undefined ? str(req.body.name, 100, "Name") : p.name;
  if (!name) throw bad("Give the playlist a name.");
  const items = req.body.items;
  if (items !== undefined && (!Array.isArray(items) || items.length > 500)) throw bad("Items must be a list.");
  tx(() => {
    run("UPDATE playlists SET name = ?, updated_at = ? WHERE id = ?", name, now(), p.id);
    if (items) {
      run("DELETE FROM playlist_items WHERE playlist_id = ?", p.id);
      items.forEach((it, i) => {
        const mid = intId(it.mediaId);
        if (!get("SELECT id FROM media WHERE id = ? AND (customer_id = ? OR is_global = 1)", mid, p.customer_id))
          throw bad("A media item in this playlist was deleted or belongs to another customer. Reload and try again.");
        const d = Math.round(Number(it.duration) || 10);
        if (d < 1 || d > 86400) throw bad("Durations must be 1 second to 24 hours.");
        run("INSERT INTO playlist_items (playlist_id, media_id, position, duration) VALUES (?,?,?,?)", p.id, mid, i, d);
      });
    }
  });
  res.json(playlistOut(loadPlaylist(req, p.id), true));
});

router.post("/playlists/:id/duplicate", (req, res) => {
  const p = loadPlaylist(req, intId(req.params.id));
  const id = tx(() => {
    const r = run("INSERT INTO playlists (name, customer_id, created_at, updated_at) VALUES (?, ?, ?, ?)", (p.name + " (copy)").slice(0, 100), p.customer_id, now(), now());
    run(`INSERT INTO playlist_items (playlist_id, media_id, position, duration)
         SELECT ?, media_id, position, duration FROM playlist_items WHERE playlist_id = ?`, r.lastInsertRowid, p.id);
    return r.lastInsertRowid;
  });
  res.status(201).json(playlistOut(loadPlaylist(req, id), true));
});

router.delete("/playlists/:id", (req, res) => {
  const p = loadPlaylist(req, intId(req.params.id));
  run("DELETE FROM playlists WHERE id = ?", p.id);
  res.json({ ok: true });
});

// ---------- billing (read from the Premier Signage Billing app) ----------
const billing = require("./billingLink");
/** What a client's own login may see about their billing. */
// Only their form of payment (last 4 digits) and whether the account is active.
const clientView = b => b && ({ status: b.status, payMethod: b.payMethod, last4: b.last4 || "", cardBrand: b.cardBrand || "", achBank: b.achBank || "", autopay: !!b.autopay });

/** A client who signed up on their own: open their billing setup page (choose screens, set up monthly payment). */
router.post("/billing/setup", auth.requireAdmin, async (req, res) => {
  if (req.isStaff) throw bad("This is for a client's own login.");
  const c = loadCustomer(req.cid);
  if (!c.self_signup) throw bad("Please contact us to change your plan.");
  const r = await billing.selfSignup({ signageId: c.id, name: c.name, contactName: c.contact_name, email: c.email, phone: c.phone,
    lang: ["es", "pt"].includes(req.body.lang) ? req.body.lang : "en" });
  if (r.id && c.billing_client_id !== r.id) run("UPDATE customers SET billing_client_id = ? WHERE id = ?", r.id, c.id);
  res.json({ url: r.portalUrl, setupDone: !!r.setupDone });
});

router.get("/billing", async (req, res) => {
  const st = await billing.billingStatus();
  billing.syncClients(st);
  billing.syncScreenLimits(st);
  const byId = new Map(st.clients.map(b => [b.id, b]));
  const customers = req.cid ? [get("SELECT * FROM customers WHERE id = ?", req.cid)] : all("SELECT * FROM customers ORDER BY name COLLATE NOCASE");
  const rows = customers.map(c => {
    const b = c.billing_client_id ? byId.get(c.billing_client_id) || null : null;
    // Suggest a billing client with the same name when not linked yet.
    const suggest = !c.billing_client_id && req.isStaff ? st.clients.find(x => x.name.trim().toLowerCase() === c.name.trim().toLowerCase()) : null;
    const lim = get("SELECT screen_limit FROM customers WHERE id = ?", c.id);
    const tr = trial.trialState(c);
    return { customerId: c.id, name: c.name, linked: !!c.billing_client_id, screenLimit: lim ? lim.screen_limit : null,
      trial: tr, trialEnds: c.trial_ends || null, trialDaysLeft: tr === "on" ? trial.daysLeft(c) : 0, trialScreens: trial.TRIAL_SCREENS,
      // Their own login may open the setup page until monthly payment is running.
      canSetup: !req.isStaff && !!c.self_signup && req.user.role === "admin" && (!b || b.status === "pending"), missing: !!c.billing_client_id && !b && st.ok,
      billing: req.isStaff ? b : clientView(b), suggest: suggest ? { id: suggest.id, name: suggest.name } : null };
  });
  const linkedIds = new Set(all("SELECT billing_client_id id FROM customers WHERE billing_client_id IS NOT NULL").map(r => r.id));
  res.json({
    configured: st.configured, ok: st.ok, error: req.isStaff ? st.error || null : (st.ok ? null : "Billing details aren't available right now."),
    stale: !!st.stale, at: st.at || null,
    billingUrl: req.isStaff ? billing.billingUrl() || null : null,
    rows,
    unlinked: req.isStaff && !req.cid ? st.clients.filter(b => !linkedIds.has(b.id)).map(b => ({ id: b.id, name: b.name, status: b.status })) : undefined,
    choices: req.isStaff ? st.clients.map(b => ({ id: b.id, name: b.name })) : undefined
  });
});

router.put("/customers/:id/billing-link", auth.requireStaff, auth.requireAdmin, (req, res) => {
  const c = loadCustomer(intId(req.params.id));
  const id = req.body.billingClientId ? String(req.body.billingClientId).replace(/[^\w-]/g, "").slice(0, 60) : null;
  run("UPDATE customers SET billing_client_id = ? WHERE id = ?", id || null, c.id);
  // Unlinked by hand: don't link it again automatically. Linked by hand: fine to match again later.
  if (!id) billing.ignore(c.billing_client_id); else billing.unignore(id);
  res.json(customerOut(loadCustomer(c.id)));
});

// ---------- white label (your team's admins) ----------
const brand = require("./branding");
router.put("/branding", auth.requireStaff, auth.requireAdmin, (req, res) => {
  const name = str(req.body.name, 40, "Portal name");
  if (!name) throw bad("Give the portal a name.");
  const color = String(req.body.color || "");
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw bad("Pick a main color.");
  brand.setSetting("brand_name", name);
  brand.setSetting("brand_color", color.toLowerCase());
  if (req.body.iconWord !== undefined) brand.setSetting("icon_word", String(req.body.iconWord || "").trim().slice(0, 14));
  res.json(brand.branding());
});
router.post("/branding/logo", auth.requireStaff, auth.requireAdmin,
  express.raw({ type: Object.keys(brand.LOGO_TYPES), limit: "2mb" }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad("Use a PNG, JPG or WebP image (up to 2 MB).");
    try { brand.saveLogo(req.body, req.get("content-type").split(";")[0]); } catch (e) { throw bad(e.message); }
    res.status(201).json(brand.branding());
  });
router.delete("/branding/logo", auth.requireStaff, auth.requireAdmin, (req, res) => { brand.removeLogo(); res.json(brand.branding()); });
// Home-screen icons drawn by an admin's browser: { key, icons: { "512": "data:image/png;base64,…", … } }.
router.post("/branding/icons", auth.requireStaff, auth.requireAdmin, express.json({ limit: "4mb" }), (req, res) => {
  const b = req.body || {}, icons = {};
  for (const s of brand.ICON_SIZES) {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String((b.icons || {})[s] || ""));
    if (!m) throw bad("The icon pictures aren't valid PNG files.");
    icons[s] = Buffer.from(m[1], "base64");
  }
  try { brand.saveIcons(icons, String(b.key || "").slice(0, 600)); } catch (e) { throw bad(e.message); }
  res.status(201).json(brand.branding());
});

// ---------- player app download info ----------
const { latestApk, installApk } = require("./apk");
// Crashes the player apps reported (newest first), with the screen's name when the device is paired.
router.get("/app-crashes", auth.requireStaff, auth.requireAdmin, (req, res) => {
  res.json(all(`SELECT c.*, s.name AS screen_name, cu.name AS customer_name FROM app_crashes c
    LEFT JOIN screens s ON s.device_id = c.device_id LEFT JOIN customers cu ON cu.id = s.customer_id ORDER BY c.id DESC LIMIT 30`)
    .map(c => ({ id: c.id, deviceId: c.device_id, appVersion: c.app_version, android: c.android, model: c.model, error: c.error, trace: c.trace,
      stopped: !!c.stopped, at: c.created_at, screenName: c.screen_name || null, customerName: c.customer_name || null })));
});

router.get("/apk", (req, res) => {
  const a = latestApk();
  res.json(a ? { available: true, file: a.file, size: a.size, updatedAt: a.updatedAt, url: "/download/player.apk" } : { available: false });
});

// Your staff admins upload a new player build; older ones are removed so only the latest is offered.
const apkUpload = multer({
  storage: multer.diskStorage({
    destination: path.join(DATA_DIR, "apk"),
    filename: (req, file, cb) => cb(null, "upload-" + Date.now() + ".apk.part")
  }),
  limits: { fileSize: 200 * 1024 ** 2, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = /\.apk$/i.test(file.originalname);
    cb(ok ? null : bad("Choose an .apk file."), ok);
  }
});
router.post("/apk", auth.requireStaff, auth.requireAdmin, apkUpload.single("file"), (req, res) => {
  const f = req.file;
  if (!f) throw bad("Choose an .apk file.");
  const a = installApk(f.path, f.originalname);
  if (!a) throw bad("That file isn't a valid Android app.");
  res.status(201).json({ available: true, file: a.file, size: a.size, updatedAt: a.updatedAt, url: "/download/player.apk" });
});

// ---------- layout templates and the AI designer ----------
const ai = require("./ai");
const { TEMPLATES } = require("./templates");
// Two kinds of templates:
// - global (every client): the ready-made ones plus designs your team's admins saved for everyone (customer_id NULL);
// - a client's own: designs saved as templates for that client.
// Only your team's admins add or remove global templates (ready-made ones are hidden, and can be brought back).
function savedTemplateOut(t, req) {
  const layers = parseLayers(t.layers_json);
  return {
    id: "saved-" + t.id, savedId: t.id, name: t.name, description: t.description,
    category: t.customer_id ? "My templates" : "Global templates",
    shared: !t.customer_id, global: !t.customer_id,
    canDelete: t.customer_id ? req.isStaff || t.customer_id === req.cid : globalAdmin(req),
    // Shared templates keep global pictures only (clientImage(null) = global media).
    layers: withImages(layers, clientImage(t.customer_id || null), clientWidget(t.customer_id || null), clientVideo(t.customer_id || null))
  };
}
const hiddenBuiltIns = () => new Set(all("SELECT id FROM hidden_templates").map(r => r.id));
router.get("/layer-templates", (req, res) => {
  const saved = all("SELECT * FROM saved_templates WHERE customer_id IS NULL OR customer_id = ? ORDER BY customer_id IS NULL, name COLLATE NOCASE", req.cid || -1);
  const hidden = hiddenBuiltIns(), admin = globalAdmin(req);
  const builtIn = TEMPLATES.filter(t => !hidden.has(t.id)).map(t => ({ ...t, global: true, builtIn: true, canDelete: admin }));
  // Admins also get the removed ready-made ones, to bring them back.
  const removed = admin ? TEMPLATES.filter(t => hidden.has(t.id)).map(t => ({ id: t.id, name: t.name, category: t.category })) : [];
  res.json(req.query.withRemoved === "1" ? { templates: [...saved.map(t => savedTemplateOut(t, req)), ...builtIn], removed } : [...saved.map(t => savedTemplateOut(t, req)), ...builtIn]);
});
// Remove a ready-made template from the global templates (admins), or bring it back.
router.delete("/layer-templates/builtin/:id", (req, res) => {
  if (!globalAdmin(req)) throw new HttpError(403, "Only your team's admins can remove global templates.");
  if (!TEMPLATES.some(t => t.id === req.params.id)) throw notFound("Template");
  run("INSERT OR IGNORE INTO hidden_templates (id, hidden_at) VALUES (?, ?)", req.params.id, now());
  res.json({ ok: true });
});
router.post("/layer-templates/builtin/:id/restore", (req, res) => {
  if (!globalAdmin(req)) throw new HttpError(403, "Only your team's admins can change global templates.");
  run("DELETE FROM hidden_templates WHERE id = ?", req.params.id);
  res.json({ ok: true });
});

/** Save a design as a template: for this client, or (your team's admins) global for every client. Global ones drop the client's own pictures. */
router.post("/layer-templates", (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 60, "Name");
  if (!name) throw bad("Give the template a name.");
  const shared = !!(b.global || b.shared);
  if (shared && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can add global templates.");
  const cid = shared ? null : targetCustomer(req);
  // A global template is complete for every client: the client's own pictures and videos in it are copied into
  // Global media (or the same file already there is used). Clients who use the template get their own copy of the
  // design; their changes never touch the template or the global files.
  let copied = 0, input = b.layers;
  if (shared && input && typeof input === "object") {
    input = JSON.parse(JSON.stringify(input));
    const map = new Map();
    const toGlobal = id => {
      const n = Number(id);
      if (!Number.isInteger(n) || n <= 0) return id;
      if (map.has(n)) return map.get(n);
      const m = get("SELECT * FROM media WHERE id = ? AND kind IN ('image', 'video')", n);
      let out = n;
      if (m && !m.is_global && m.file) {
        const same = m.sha256 && get("SELECT id FROM media WHERE is_global = 1 AND sha256 = ? AND kind = ? ORDER BY id LIMIT 1", m.sha256, m.kind);
        if (same) out = same.id;
        else {
          // Its own file, so deleting the client's original later doesn't remove the global one.
          const file = crypto.randomBytes(12).toString("hex") + path.extname(m.file).toLowerCase();
          try {
            fs.copyFileSync(path.join(MEDIA_DIR, m.file), path.join(MEDIA_DIR, file));
            out = Number(run("INSERT INTO media (name, kind, file, mime, size, sha256, customer_id, created_at, category, is_global) VALUES (?,?,?,?,?,?,NULL,?,?,1)",
              m.name, m.kind, file, m.mime, m.size, m.sha256, now(), m.category).lastInsertRowid);
            copied++;
          } catch (e) { console.error("Copying media " + n + " to global media failed:", e.message); }
        }
      }
      map.set(n, out);
      return out;
    };
    const fix = x => { if (x && typeof x === "object" && x.mediaId) x.mediaId = toGlobal(x.mediaId); };
    if (input.specials && Array.isArray(input.specials.items)) input.specials.items.forEach(fix);
    if (input.text && Array.isArray(input.text.blocks)) input.text.blocks.forEach(x => { if (x && (x.kind === "image" || x.kind === "video")) fix(x); });
    fix(input.effects);
    if (input.effects && Array.isArray(input.effects.items)) input.effects.items.forEach(fix);
    if (Array.isArray(input.holidays)) input.holidays.forEach(fix);
  }
  // Global templates keep only global pictures and videos.
  let layers = sanitizeLayers(input, clientMedia(shared ? null : cid));
  if (shared) {
    const glob = id => !!clientImage(null)(id);
    layers.specials.items.forEach(x => { if (!glob(x.mediaId)) x.mediaId = null; });
    layers.text.blocks = layers.text.blocks.filter(x => x.kind !== "image" || glob(x.mediaId));
    if (!glob(layers.effects.mediaId)) layers.effects.mediaId = null;
    layers.effects.items.forEach(x => { if (!glob(x.mediaId)) x.mediaId = null; });
  }
  if (!shared && get("SELECT COUNT(*) AS n FROM saved_templates WHERE customer_id = ?", cid).n >= 100) throw bad("This client already has 100 saved templates. Delete some first.");
  const r = run("INSERT INTO saved_templates (customer_id, name, description, layers_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    cid, name, String(b.description || "").slice(0, 200), JSON.stringify(layers), req.user.id, now());
  res.status(201).json({ ...savedTemplateOut(get("SELECT * FROM saved_templates WHERE id = ?", r.lastInsertRowid), req), copiedToGlobal: copied });
});

router.delete("/layer-templates/:id", (req, res) => {
  const t = get("SELECT * FROM saved_templates WHERE id = ?", intId(req.params.id));
  if (!t || !(t.customer_id ? req.isStaff || t.customer_id === req.cid : req.isStaff)) throw notFound("Template");
  if (!t.customer_id && !globalAdmin(req)) throw new HttpError(403, "Only your team's admins can remove global templates.");
  run("DELETE FROM saved_templates WHERE id = ?", t.id);
  res.json({ ok: true });
});

const today = () => new Date().toISOString().slice(0, 10);
const aiUsed = cid => (get("SELECT count FROM ai_usage WHERE customer_id = ? AND day = ?", cid, today()) || { count: 0 }).count;
router.get("/ai/status", (req, res) => {
  const limit = ai.dailyLimit();
  res.json({ enabled: ai.enabled(), limit, left: req.cid ? Math.max(0, limit - aiUsed(req.cid)) : null });
});

/** Claude designs the screen (mode "design") or rewrites the words of the current design (mode "content"). Nothing is saved. */
router.post("/ai/design", async (req, res) => {
  const cid = targetCustomer(req);
  const prompt = str(req.body.prompt, 2000, "Request").trim();
  if (!prompt) throw bad("Describe what the screen should show.");
  const mode = req.body.mode === "content" ? "content" : "design";
  if (!ai.enabled()) throw new ai.AiError(503, "The AI designer isn't set up yet. Add ANTHROPIC_API_KEY on the server.");
  if (aiUsed(cid) >= ai.dailyLimit()) throw new HttpError(429, `This client has used all ${ai.dailyLimit()} AI requests for today. Try again tomorrow.`);
  // Counted before the call: a request costs money even when its answer isn't used.
  run(`INSERT INTO ai_usage (customer_id, day, count) VALUES (?, ?, 1)
    ON CONFLICT (customer_id, day) DO UPDATE SET count = count + 1`, cid, today());
  const img = clientImage(cid);
  const check = clientMedia(cid);
  const current = sanitizeLayers(req.body.current, check);
  const images = all("SELECT id, name FROM media WHERE customer_id = ? AND kind = 'image' ORDER BY id DESC LIMIT 60", cid);
  const out = await ai.design({ prompt, mode, current, businessName: loadCustomer(cid).name, images });
  const clean = sanitizeLayers(mode === "content" ? ai.mergeWords(current, out.layers) : out.layers, check);
  res.json({ layers: withImages(clean, img, clientWidget(cid), clientVideo(cid)), summary: String(out.summary || "").slice(0, 500), left: Math.max(0, ai.dailyLimit() - aiUsed(cid)) });
});

// ---------- AI help (the ? button on every page) ----------
const helpUsed = uid => (get("SELECT count FROM ai_help_usage WHERE user_id = ? AND day = ?", uid, today()) || { count: 0 }).count;
/** AI picture editing: the picture (as the editor has it now) and an optional request; answers with text found and edits. Counts toward the client's daily AI limit. */
router.post("/ai/picture", async (req, res) => {
  const cid = targetCustomer(req);
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.image || ""));
  if (!m) throw bad("That picture can't be read. Use a JPG or PNG.");
  if (m[2].length * 0.75 > 5 * 1024 * 1024) throw bad("That picture is too big (5 MB at most).");
  const request = str(req.body.request, 1000, "Request").trim();
  if (!ai.enabled()) throw new ai.AiError(503, "AI picture editing isn't set up yet. Add ANTHROPIC_API_KEY on the server.");
  if (aiUsed(cid) >= ai.dailyLimit()) throw new HttpError(429, `This client has used all ${ai.dailyLimit()} AI requests for today. Try again tomorrow.`);
  run(`INSERT INTO ai_usage (customer_id, day, count) VALUES (?, ?, 1)
    ON CONFLICT (customer_id, day) DO UPDATE SET count = count + 1`, cid, today());
  const out = await ai.pictureEdit({ pic: { mediaType: m[1], data: m[2] }, request, lang: ["es", "pt"].includes(req.body.lang) ? req.body.lang : "en" });
  res.json(Object.assign(out, { left: Math.max(0, ai.dailyLimit() - aiUsed(cid)) }));
});

router.get("/ai/help", (req, res) => {
  const limit = ai.helpDailyLimit();
  res.json({ enabled: ai.enabled(), limit, left: Math.max(0, limit - helpUsed(req.user.id)) });
});
router.post("/ai/help", async (req, res) => {
  const b = req.body || {};
  const question = str(b.question, 1500, "Question").trim();
  const lang = ["es", "pt"].includes(b.lang) ? b.lang : "en";
  if (!question) throw bad("Type a question.");
  if (!ai.enabled()) throw new ai.AiError(503, "AI help isn't set up yet. Add ANTHROPIC_API_KEY on the server.");
  const limit = ai.helpDailyLimit();
  if (helpUsed(req.user.id) >= limit) throw new HttpError(429, `You've asked ${limit} questions today, the daily limit. Try again tomorrow.`);
  // Earlier turns of this chat: user / assistant taking turns, starting with the user, last 10 at most.
  const raw = Array.isArray(b.history) ? b.history.slice(-10) : [];
  const history = [];
  for (const m of raw) {
    const role = m && m.role === "assistant" ? "assistant" : "user";
    const content = String((m && m.content) || "").slice(0, 3000).trim();
    if (!content || (history.length ? history[history.length - 1].role === role : role !== "user")) continue;
    history.push({ role, content });
  }
  if (history.length && history[history.length - 1].role === "user") history.pop();
  // Pictures: one the person attached (a data: URL) and/or the latest screenshot of a screen they can see.
  const images = [];
  if (b.image) {
    const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
    if (!m) throw bad("That picture can't be read. Use a JPG or PNG screenshot or photo.");
    if (m[2].length * 0.75 > 5 * 1024 * 1024) throw bad("That picture is too big (5 MB at most).");
    images.push({ mediaType: m[1], data: m[2], label: "a screenshot or photo the person added (first picture)" });
  }
  let screenNote = "";
  if (b.screenId) {
    const s = loadScreen(req, intId(b.screenId));
    const file = s.screenshot_file && path.join(DATA_DIR, "screenshots", s.screenshot_file);
    if (file && fs.existsSync(file)) {
      const mins = Math.max(0, Math.round((now() - s.screenshot_at) / 60000));
      images.push({ mediaType: /\.png$/i.test(file) ? "image/png" : "image/jpeg", data: fs.readFileSync(file).toString("base64"),
        label: `the latest screenshot from the TV "${s.name}" (taken ${mins < 1 ? "just now" : mins < 120 ? mins + " minutes ago" : Math.round(mins / 60) + " hours ago"}; it shows what that TV was displaying)` });
    } else screenNote = `\n[They wanted the AI to see the TV "${s.name}", but it has no screenshot yet. Suggest 📷 Take screenshot on the screen's page, then ask again.]`;
  }
  run(`INSERT INTO ai_help_usage (user_id, day, count) VALUES (?, ?, 1)
    ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1`, req.user.id, today());
  const role = req.isStaff ? "staff of the signage company" : "a client login" + (req.user.role === "admin" ? " (client admin)" : "");
  const clientName = req.cid ? (get("SELECT name FROM customers WHERE id = ?", req.cid) || {}).name : null;
  const answer = await ai.help({ question: question + screenNote, history, images, context: { page: String(b.page || "").slice(0, 80), role, clientName, lang } });
  res.json({ answer: answer.slice(0, 6000), left: Math.max(0, limit - helpUsed(req.user.id)) });
});

// ---------- errors ----------
router.use((req, res) => res.status(404).json({ error: "Not found." }));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "That file is too big." : "Upload failed: " + err.message;
    return res.status(400).json({ error: msg });
  }
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON." });
  const status = err.status || 500;
  if (status >= 500 && !(err instanceof ai.AiError)) console.error(err);
  // Clean up half-finished uploads.
  for (const f of [].concat(req.files || [], req.file || [])) fs.rm(f.path, { force: true }, () => {});
  res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) && !(err instanceof ai.AiError) && !err.expose ? "Something went wrong on the server." : err.message });
});

/** Tests swap in a fake email sender. */
const setMailer = m => { mailer = m; };
module.exports = { router, latestApk, setMailer };
