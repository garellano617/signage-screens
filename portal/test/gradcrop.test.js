"use strict";
// Colour mixes (gradients), cropped pictures and Backgrounds-tab backgrounds survive saving, and bad values are dropped.
const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gradcrop-"));
const { sanitizeLayers } = require("../src/layers");

const one = b => sanitizeLayers({ text: { enabled: true, blocks: [b] } }, () => true).text.blocks[0];

test("colour mix on shapes and text", () => {
  const g = { type: "linear", angle: 450, stops: [["#FF0000", 0], ["#00ff00", 55.55], ["bad", 30], ["#0000ff", 140]] };
  const s = one({ kind: "shape", shape: "square", x: 0, y: 0, w: 100, h: 56.25, grad: g, bgl: true });
  assert.deepStrictEqual(s.grad, { type: "linear", angle: 90, stops: [["#ff0000", 0], ["#00ff00", 55.6], ["#0000ff", 100]] });
  assert.strictEqual(s.bgl, true);
  const t = one({ kind: "text", text: "Hi", grad: { type: "radial", angle: 33, stops: [["#ffffff", 0], ["#000000", 100]] } });
  assert.deepStrictEqual(t.grad, { type: "radial", angle: 0, stops: [["#ffffff", 0], ["#000000", 100]] });
  // One colour isn't a mix; pictures don't get one; nine colours become eight.
  assert.strictEqual(one({ kind: "text", text: "Hi", grad: { stops: [["#ffffff", 0]] } }).grad, undefined);
  assert.strictEqual(one({ kind: "image", mediaId: 1, grad: g }).grad, undefined);
  const many = Array.from({ length: 9 }, (_, k) => ["#123456", k * 10]);
  assert.strictEqual(one({ kind: "shape", grad: { stops: many } }).grad.stops.length, 8);
  // bgl only on shapes
  assert.strictEqual(one({ kind: "text", text: "Hi", bgl: true }).bgl, undefined);
});

test("cropped pictures", () => {
  const p = one({ kind: "image", mediaId: 1, w: 30, h: 20, crop: [0.1, 0.2, 0.3, 0.05] });
  assert.deepStrictEqual(p.crop, [0.1, 0.2, 0.3, 0.05]);
  // Needs its own height; nothing cut off = no crop; too much cut off = no crop.
  assert.strictEqual(one({ kind: "image", mediaId: 1, w: 30, crop: [0.1, 0, 0, 0] }).crop, undefined);
  assert.strictEqual(one({ kind: "image", mediaId: 1, w: 30, h: 20, crop: [0, 0, 0, 0] }).crop, undefined);
  assert.strictEqual(one({ kind: "image", mediaId: 1, w: 30, h: 20, crop: [0.5, 0, 0.5, 0] }).crop, undefined);
  assert.strictEqual(one({ kind: "shape", h: 20, crop: [0.1, 0, 0, 0] }).crop, undefined);
});
