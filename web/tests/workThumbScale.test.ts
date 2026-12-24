import assert from "node:assert/strict";
import test from "node:test";
import { computeHtmlThumbLayout } from "../src/lib/workThumbScale.ts";

test("recent works and gallery previews cover fractional tracks without stretching", () => {
  for (const [width, height] of [
    [221.34, 124.5], [392, 200], [314.67, 177], [328, 184.5],
    [178, 108], [230, 129.375], [485.98, 200],
    ...[1600, 2560].map(w => [(Math.min(w, 1240) - 20) / 3 - 12, 200]),
  ]) {
    const layout = computeHtmlThumbLayout(width, height);
    assert.ok(layout);
    const { frameWidth, frameHeight, scale } = layout;
    assert.equal(frameWidth, 960);
    assert.ok(scale > 0 && scale <= 1);
    assert.ok(frameWidth * scale >= width && frameWidth * scale < width + 1);
    assert.ok(frameHeight * scale >= height && frameHeight * scale < Math.ceil(height) + 1);
  }
});

test("wide previews expand their viewport without upscaling", () => {
  for (const width of [960, 1024.25, 1440]) {
    assert.deepEqual(computeHtmlThumbLayout(width, 200), {
      frameWidth: Math.ceil(width), frameHeight: 200, scale: 1,
    });
  }
  assert.equal(computeHtmlThumbLayout(320, 180, 1280)?.scale, 0.25);
});

test("unmeasured or invalid dimensions have no layout", () => {
  for (const n of [0, -1, NaN, Infinity]) {
    assert.equal(computeHtmlThumbLayout(n, 200), null);
    assert.equal(computeHtmlThumbLayout(392, n), null);
    assert.equal(computeHtmlThumbLayout(392, 200, n), null);
  }
});
