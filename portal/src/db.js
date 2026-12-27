"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "..", "data"));
for (const d of ["", "media", "screenshots", "apk"]) fs.mkdirSync(path.join(DATA_DIR, d), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "signage.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin','editor')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image','video','web')),
  file TEXT,
  url TEXT,
  mime TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS playlists (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_items (
  id INTEGER PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  duration INTEGER NOT NULL DEFAULT 10
);
CREATE TABLE IF NOT EXISTS screens (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  pairing_code TEXT,
  paired_at INTEGER,
  name TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
  orientation INTEGER NOT NULL DEFAULT 0 CHECK (orientation IN (0,90,180,270)),
  volume INTEGER NOT NULL DEFAULT 100,
  model TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  status_json TEXT NOT NULL DEFAULT '{}',
  last_seen INTEGER,
  screenshot_file TEXT,
  screenshot_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS screens_pairing_code ON screens(pairing_code) WHERE pairing_code IS NOT NULL;
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  days INTEGER NOT NULL DEFAULT 127,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS commands (
  id INTEGER PRIMARY KEY,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
`);

// ---- Customer sub-accounts ----
// users.customer_id NULL = your own staff (see every customer). Otherwise the user belongs to that customer only.
db.exec(`
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  screen_limit INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
`);
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
for (const t of ["users", "media", "playlists", "screens"]) {
  if (!hasColumn(t, "customer_id")) db.exec(`ALTER TABLE ${t} ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${t}_customer ON ${t}(customer_id)`);
}
// Widgets (clock, weather, …) are media too: kind 'widget' with their settings in widget_json.
// SQLite can't change a CHECK rule in place, so the media table is rebuilt once (playlist items are kept).
if (!/'widget'/.test(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'media'").get().sql)) {
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN");
  try {
    const cols = db.prepare("PRAGMA table_info(media)").all().map(c => c.name);
    db.exec(`CREATE TABLE media_new (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image','video','web','widget')),
      file TEXT, url TEXT, mime TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      created_at INTEGER NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      widget_json TEXT
    )`);
    const keep = cols.filter(c => c !== "widget_json").join(", ");
    db.exec(`INSERT INTO media_new (${keep}) SELECT ${keep} FROM media`);
    db.exec("DROP TABLE media");
    db.exec("ALTER TABLE media_new RENAME TO media");
    db.exec("CREATE INDEX IF NOT EXISTS media_customer ON media(customer_id)");
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  finally { db.exec("PRAGMA foreign_keys = ON"); }
}

// Screen design layers (see layers.js).
if (!hasColumn("screens", "layers_json")) db.exec("ALTER TABLE screens ADD COLUMN layers_json TEXT");
// Media library category for pictures: picture / background / png / shape (NULL = automatic from the file type).
if (!hasColumn("media", "category")) db.exec("ALTER TABLE media ADD COLUMN category TEXT");
// Global media: pictures and videos your team shares with every client (no customer, is_global = 1).
if (!hasColumn("media", "is_global")) db.exec("ALTER TABLE media ADD COLUMN is_global INTEGER NOT NULL DEFAULT 0");

// Channels: a reusable playlist + layers design shared by many screens.
db.exec(`
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
  layers_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);
if (!hasColumn("screens", "channel_id")) db.exec("ALTER TABLE screens ADD COLUMN channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL");

// Video walls: several screens side by side showing one big picture. Each screen has a tile (column, row).
// bezel = gap between neighbouring screens in % of a screen's width; fit = "fill" (crop to fill) or "fit".
db.exec(`
CREATE TABLE IF NOT EXISTS walls (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cols INTEGER NOT NULL DEFAULT 2,
  rows INTEGER NOT NULL DEFAULT 1,
  playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
  bezel REAL NOT NULL DEFAULT 0,
  fit TEXT NOT NULL DEFAULT 'fill',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);
if (!hasColumn("walls", "effects_json")) db.exec("ALTER TABLE walls ADD COLUMN effects_json TEXT");
// A video wall's own design, stretched across all its screens (each shows its part).
if (!hasColumn("walls", "layers_json")) db.exec("ALTER TABLE walls ADD COLUMN layers_json TEXT");
// What the wall's TVs show: "wall" = one picture / design across them all; "own" = each TV keeps its own design and
// only the wall's effects move across all of them on top.
if (!hasColumn("walls", "mode")) db.exec("ALTER TABLE walls ADD COLUMN mode TEXT NOT NULL DEFAULT 'wall'");
for (const [col, type] of [["wall_id", "INTEGER REFERENCES walls(id) ON DELETE SET NULL"], ["wall_col", "INTEGER"], ["wall_row", "INTEGER"]])
  if (!hasColumn("screens", col)) db.exec("ALTER TABLE screens ADD COLUMN " + col + " " + type);

// Reports (proof of play): one row per item played on a screen.
db.exec(`
CREATE TABLE IF NOT EXISTS plays (
  id INTEGER PRIMARY KEY,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL,
  media_id INTEGER,
  media_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  playlist_name TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS plays_once ON plays(screen_id, started_at, media_id);
CREATE INDEX IF NOT EXISTS plays_customer_time ON plays(customer_id, started_at);
`);

// Portal-wide settings (white label branding, billing link).
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
fs.mkdirSync(path.join(DATA_DIR, "branding"), { recursive: true });
// Link to the client's record in the Premier Signage Billing app.
if (!hasColumn("customers", "billing_client_id")) db.exec("ALTER TABLE customers ADD COLUMN billing_client_id TEXT");
// Signed up on their own (sign-up page): they choose screens and set up payment themselves on the billing app.
// Same client details as the billing app: business type, language, cell for texts (and consent), address.
for (const [col, type] of [["biz_type", "TEXT NOT NULL DEFAULT 'restaurant'"], ["lang", "TEXT NOT NULL DEFAULT 'en'"], ["cell", "TEXT NOT NULL DEFAULT ''"],
  ["sms_ok", "INTEGER NOT NULL DEFAULT 0"], ["address", "TEXT NOT NULL DEFAULT ''"]])
  if (!hasColumn("customers", col)) db.exec(`ALTER TABLE customers ADD COLUMN ${col} ${type}`);
if (!hasColumn("customers", "self_signup")) db.exec("ALTER TABLE customers ADD COLUMN self_signup INTEGER NOT NULL DEFAULT 0");
// Free trial (see trial.js): when it ends (ms). Null = no trial.
if (!hasColumn("customers", "trial_ends")) db.exec("ALTER TABLE customers ADD COLUMN trial_ends INTEGER");
// Two-step login (client accounts): cell number and how codes are sent; codes; remembered devices.
// skip_code = 1: your staff turned off the login code for this one login (e.g. an app-store reviewer's demo login).
for (const [col, type] of [["cell", "TEXT NOT NULL DEFAULT ''"], ["code_via", "TEXT NOT NULL DEFAULT 'email'"], ["skip_code", "INTEGER NOT NULL DEFAULT 0"]])
  if (!hasColumn("users", col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${type}`);
db.exec(`CREATE TABLE IF NOT EXISTS login_codes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pending_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  via TEXT NOT NULL DEFAULT 'email',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS login_codes_pending ON login_codes(pending_hash);
CREATE TABLE IF NOT EXISTS trusted_devices (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);`);
// Forgot password: one-time links (only a hash of the link is kept).
db.exec(`CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
)`);

// Screen map: where each screen is.
// planned = 1: set up in the portal before a TV is connected (no device yet).
// time_zone: chosen in the portal for this TV (IANA name); empty = the TV's own setting.
for (const [col, type] of [["lat", "REAL"], ["lng", "REAL"], ["address", "TEXT"], ["last_minute", "INTEGER"], ["planned", "INTEGER NOT NULL DEFAULT 0"], ["time_zone", "TEXT NOT NULL DEFAULT ''"]])
  if (!hasColumn("screens", col)) db.exec(`ALTER TABLE screens ADD COLUMN ${col} ${type}`);

// AI designer requests per client per day (YYYY-MM-DD), for the daily limit.
db.exec("CREATE TABLE IF NOT EXISTS ai_usage (customer_id INTEGER NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (customer_id, day))");

// Screen monitoring: minutes online per screen per hour (hour = Unix time / 3600000).
db.exec(`
CREATE TABLE IF NOT EXISTS screen_uptime (
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  minutes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (screen_id, hour)
);
`);

// Content made before sub-accounts existed moves into one customer so nothing is lost.
{
  const notGlobal = t => t === "media" ? " AND is_global = 0" : "";
  const orphan = ["media", "playlists"].some(t => db.prepare(`SELECT 1 FROM ${t} WHERE customer_id IS NULL${notGlobal(t)} LIMIT 1`).get())
    || db.prepare("SELECT 1 FROM screens WHERE customer_id IS NULL AND paired_at IS NOT NULL LIMIT 1").get();
  if (orphan) {
    const r = db.prepare("INSERT INTO customers (name, created_at) VALUES ('Premier Computer', ?)").run(Date.now());
    for (const t of ["media", "playlists"]) db.prepare(`UPDATE ${t} SET customer_id = ? WHERE customer_id IS NULL${notGlobal(t)}`).run(r.lastInsertRowid);
    db.prepare("UPDATE screens SET customer_id = ? WHERE customer_id IS NULL AND paired_at IS NOT NULL").run(r.lastInsertRowid);
  }
}

const all = (sql, ...p) => db.prepare(sql).all(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);

// Designs saved as templates. customer_id NULL = shared with every client (made by staff, without pictures).
db.exec(`
CREATE TABLE IF NOT EXISTS saved_templates (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  layers_json TEXT NOT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL
);
`);

// Ready-made (built-in) templates your team's admins removed from the global templates (they can bring them back).
db.exec("CREATE TABLE IF NOT EXISTS hidden_templates (id TEXT PRIMARY KEY, hidden_at INTEGER NOT NULL)");
// Fonts a client uploaded for their designs (customer_id NULL = global: every client can use it). The file sits with the media.
db.exec(`CREATE TABLE IF NOT EXISTS fonts (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  file TEXT NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
)`);
db.exec("CREATE INDEX IF NOT EXISTS fonts_customer ON fonts(customer_id)");

// AI help questions per login per day (each one costs money, so there's a daily limit).
db.exec(`
CREATE TABLE IF NOT EXISTS ai_help_usage (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
`);

// Crash reports sent by the player app (also before a TV is paired), newest kept.
db.exec(`
CREATE TABLE IF NOT EXISTS app_crashes (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL,
  app_version TEXT NOT NULL DEFAULT '',
  android TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  trace TEXT NOT NULL DEFAULT '',
  stopped INTEGER NOT NULL DEFAULT 0,
  ip TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`);

// Price list: prices a design shows with a tag like {price:ribeye}. A store program (with a store key) can keep them
// in step with the store's register; linked_code / linked_name say which register item a price comes from.
db.exec(`
CREATE TABLE IF NOT EXISTS price_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  cents INTEGER,
  dollar INTEGER NOT NULL DEFAULT 1,
  suffix TEXT NOT NULL DEFAULT '',
  linked_code TEXT,
  linked_name TEXT,
  changed_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (customer_id, key)
);
CREATE TABLE IF NOT EXISTS price_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  hint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS price_keys_customer ON price_keys(customer_id);
`);
// Where a price comes from when it was imported from a file (e.g. "Shift4 Dine"); empty = typed here or the register (PCA).
if (!hasColumn("price_items", "source")) db.exec("ALTER TABLE price_items ADD COLUMN source TEXT NOT NULL DEFAULT ''");
// Register connections: the portal reads a client's prices from their register program's API (Acadia POS).
// token_enc is the client's API key, encrypted with POS_LINK_SECRET; token_hint is its last 4 characters.
db.exec(`
CREATE TABLE IF NOT EXISTS pos_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  host TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  token_hint TEXT NOT NULL DEFAULT '',
  add_new INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sync_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_counts TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  UNIQUE (customer_id, source)
);
`);

/** Runs fn inside a transaction (rolls back if it throws). */
function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

const now = () => Date.now();

module.exports = { db, all, get, run, tx, now, DATA_DIR };
