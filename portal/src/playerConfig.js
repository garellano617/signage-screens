"use strict";
const crypto = require("node:crypto");
const { all, get, now } = require("./db");
const { parseLayers, withImages, sanitizeLayers, attachImage, applyHolidays, withFonts } = require("./layers");
const Holidays = require("../public/holidays");
const trial = require("./trial");
const { fillPrices } = require("./prices");

/** Today's date on this TV: its own time zone (from its check-ins), or BUSINESS_TZ, or US Eastern. */
function screenToday(screen) {
  let zone = screen.time_zone || "";
  if (!zone) try { zone = String(JSON.parse(screen.status_json || "{}").timeZone || "").split(" (")[0]; } catch (_) {}
  return Holidays.today(zone, process.env.BUSINESS_TZ || "America/New_York");
}
/** The saved design as it shows today (a holiday background swapped in while one is on). */
const designToday = (json, screen) => applyHolidays(parseLayers(json), screenToday(screen));

/** A video wall's effects layer (snow, Santa's sleigh…), cleaned like any layers. */
const wallEffects = w => {
  let raw = null; try { raw = JSON.parse(w.effects_json || "null"); } catch (_) {}
  // The banner logo must be one of the wall's client's pictures.
  const pic = id => get("SELECT id, file, sha256, size, name FROM media WHERE id = ? AND kind = 'image' AND (customer_id = ? OR is_global = 1)", id, w.customer_id);
  const fx = attachImage(sanitizeLayers({ effects: raw || {} }, () => true).effects, pic);
  fx.items = fx.items.map(x => attachImage(x, pic));
  return fx;
};

const imageMedia = id => get("SELECT id, file, sha256, size, name FROM media WHERE id = ? AND kind = 'image'", id);
/** Widgets placed on a design (checked to be the client's when the design was saved). */
const widgetMedia = id => get("SELECT id, name, widget_json FROM media WHERE id = ? AND kind = 'widget'", id);
const videoMedia = id => get("SELECT id, file, sha256, size, name FROM media WHERE id = ? AND kind = 'video'", id);

const ONLINE_WINDOW_MS = 90e3;
/** The time zone chosen in the portal for this TV (the TV sets its clock to it when it's a device owner). */
const tzOf = screen => (screen.time_zone ? { timeZone: screen.time_zone } : {});

const isOnline = screen => !!screen.last_seen && now() - screen.last_seen < ONLINE_WINDOW_MS;

/** Design slides: pictures attached (src, sha256, size) so the player downloads them and can show them offline. */
function forPlayer(w) {
  if (!w || w.type !== "design" || !w.config) return w;
  return { ...w, config: { ...w.config, layers: withImages(parseLayers(JSON.stringify(w.config.layers || null)), imageMedia, widgetMedia, videoMedia) } };
}

/** A screen set to volume 0 plays its videos muted. */
const muteIfSilent = (layers, screen) => { if (!screen.volume) layers.text.blocks.forEach(b => { if (b.kind === "video") b.sound = false; }); return layers; };
/** A screen's design with no video layer underneath (there's no playlist to play). */
const designOnly = layers => ({ ...layers, video: { enabled: false, region: "full" } });

/**
 * A wall screen's layers: the wall's design drawn across the whole wall (view = this screen's part of it; design =
 * there's a design to stretch), the wall's effects (or the design's own when the wall has none), and the wall's
 * pictures / videos underneath only if it has some.
 */
/** Uploaded fonts this client may use: their own and global ones. */
const fontFor = cid => id => get("SELECT id, name, file, sha256, size FROM fonts WHERE id = ? AND (customer_id IS NULL OR customer_id = ?)", id, cid || 0);

function wallLayers(wall, screen) {
  const d = withFonts(withImages(designToday(wall.layers_json, screen), imageMedia, widgetMedia, videoMedia), fontFor(wall.customer_id));
  // Video sound only from the top-left TV (the others would echo it).
  if (screen.wall_col !== 0 || screen.wall_row !== 0) d.text.blocks.forEach(b => { if (b.kind === "video") b.sound = false; });
  const fx = wallEffects(wall);
  const design = d.specials.enabled || d.text.enabled;
  return Object.assign(d, {
    video: { enabled: !!wall.playlist_id, region: "full" },
    effects: fx.enabled ? fx : d.effects,
    view: { cols: wall.cols, rows: wall.rows, col: screen.wall_col, row: screen.wall_row, gap: wall.bezel / 100, design }
  });
}

/**
 * A screen in an "effects only" wall: its own design stays; the wall's effects (when it has some) replace the design's
 * own and are drawn from the portal's clock across the whole wall (view, with no wall design to stretch).
 * Effect times are dropped: each TV's design has its own length, so the effects run all the time to stay in step.
 */
function ownWallEffects(layers, wall, screen) {
  const fx = wallEffects(wall);
  if (!fx.enabled) return layers;
  const untimed = x => { const y = { ...x }; delete y.from; delete y.to; return y; };
  layers.effects = { ...untimed(fx), items: (fx.items || []).map(untimed) };
  layers.view = { cols: wall.cols, rows: wall.rows, col: screen.wall_col, row: screen.wall_row, gap: wall.bezel / 100, design: false };
  return layers;
}

function playlistForPlayer(playlistId) {
  if (!playlistId) return null;
  const pl = get("SELECT id, name FROM playlists WHERE id = ?", playlistId);
  if (!pl) return null;
  const items = all(`SELECT pi.id, pi.duration, m.id AS media_id, m.name, m.kind, m.file, m.url, m.sha256, m.size, m.widget_json
                     FROM playlist_items pi JOIN media m ON m.id = pi.media_id
                     WHERE pi.playlist_id = ? ORDER BY pi.position, pi.id`, playlistId);
  return {
    id: pl.id,
    name: pl.name,
    items: items.map(i => ({
      id: i.id,
      mediaId: i.media_id,
      name: i.name,
      kind: i.kind,
      src: i.kind === "web" ? i.url : i.kind === "widget" ? "widget:" + i.media_id : "/media/" + i.file,
      widget: i.kind === "widget" ? forPlayer(JSON.parse(i.widget_json || "null")) : undefined,
      sha256: i.sha256 || null,
      size: i.size || 0,
      // Videos play to their end; duration is used for images and web pages.
      duration: i.duration
    }))
  };
}

/** What a TV shows when its client's free trial ended and monthly payment isn't set up yet. */
function trialOverLayers() {
  const block = (text, y, fs, color) => ({ kind: "text", text, position: "center", x: 5, y, w: 90, size: "m", fs, font: "sans",
    align: "center", bold: true, italic: false, color, bg: "#000000", bgOpacity: 0, from: 0, to: 0 });
  return sanitizeLayers({
    video: { enabled: false, region: "full" },
    specials: { enabled: false, items: [] },
    holidays: [],
    text: { enabled: true, cycle: 0, ticker: { enabled: false, text: "" }, blocks: [
      block("Your free trial has ended", 30, 6, "#ffffff"),
      block("To keep showing your designs, log in to the portal and set up your monthly payment under Billing.", 52, 3, "#d1d5db")
    ] },
    effects: { enabled: false, type: "snow" }
  }, () => false);
}

/** Everything a player needs, plus a version hash so it only re-downloads when something changed. */
function buildConfig(screen) {
  if (!screen.paired_at) return { paired: false, pairingCode: screen.pairing_code, version: "unpaired-" + screen.pairing_code };
  // Free trial over and not paying yet: only the "trial ended" message.
  const owner = screen.customer_id ? get("SELECT self_signup, trial_ends, screen_limit FROM customers WHERE id = ?", screen.customer_id) : null;
  if (trial.trialState(owner) === "over") {
    const cfg = { paired: true, screen: { id: screen.id, name: screen.name, orientation: screen.orientation, volume: 0, ...tzOf(screen) },
      defaultPlaylist: null, schedules: [], layers: trialOverLayers(), trialOver: true };
    cfg.version = crypto.createHash("sha1").update(JSON.stringify(cfg)).digest("hex");
    return cfg;
  }
  // Playlists and schedules aren't used for screens any more: each screen shows its design. (The data is kept.)
  const schedules = [];
  // A screen in a video wall plays the wall's playlist, cropped to its tile, in step with the other screens.
  const wall = screen.wall_id ? get("SELECT * FROM walls WHERE id = ?", screen.wall_id) : null;
  const inWall = wall && screen.wall_col < wall.cols && screen.wall_row < wall.rows;
  if (inWall && wall.mode !== "own") {
    const first = screen.wall_col === 0 && screen.wall_row === 0;
    const cfg = {
      paired: true,
      // Sound comes from the top-left screen only, so the screens don't echo.
      screen: { id: screen.id, name: screen.name, orientation: 0, volume: first ? screen.volume : 0, ...tzOf(screen) },
      defaultPlaylist: playlistForPlayer(wall.playlist_id),
      schedules: [],
      layers: wallLayers(wall, screen),
      wall: { id: wall.id, cols: wall.cols, rows: wall.rows, col: screen.wall_col, row: screen.wall_row, bezel: wall.bezel, fit: wall.fit }
    };
    fillPrices(cfg, screen.customer_id);
    cfg.version = crypto.createHash("sha1").update(JSON.stringify(cfg)).digest("hex");
    return cfg;
  }
  // A screen on a channel takes the channel's main playlist and layers (its own schedule still applies).
  const channel = screen.channel_id ? get("SELECT playlist_id, layers_json FROM channels WHERE id = ?", screen.channel_id) : null;
  const cfg = {
    paired: true,
    screen: { id: screen.id, name: screen.name, orientation: screen.orientation, volume: screen.volume, ...tzOf(screen) },
    defaultPlaylist: null,
    schedules,
    layers: withFonts(muteIfSilent(designOnly(withImages(designToday(channel ? channel.layers_json : screen.layers_json, screen), imageMedia, widgetMedia, videoMedia)), screen), fontFor(screen.customer_id))
  };
  // A wall that only adds effects: this TV keeps its own design, and the wall's effects move across all its TVs on top.
  if (inWall) ownWallEffects(cfg.layers, wall, screen);
  fillPrices(cfg, screen.customer_id);
  cfg.version = crypto.createHash("sha1").update(JSON.stringify(cfg)).digest("hex");
  return cfg;
}

module.exports = { fontFor, screenToday, buildConfig, isOnline, ONLINE_WINDOW_MS, imageMedia, wallEffects };
