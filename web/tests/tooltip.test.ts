import assert from "node:assert/strict";
import { test } from "node:test";
import { computeTooltipPosition } from "../src/lib/tooltip.ts";

const box = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  bottom,
  width: right - left,
  height: bottom - top,
});

test("tooltips flip below the anchor instead of sliding under the macOS window buttons", () => {
  const viewport = { width: 1280, height: 800 };
  const buttons = { right: 84, bottom: 38 };
  const companion = box(56, 86, 288, 138);
  const cases = [
    { name: "companion card", anchor: companion, tip: { width: 296, height: 61 }, buttons, want: { x: 24, y: 145, placement: "bottom" } },
    { name: "library rail icon", anchor: box(8, 80, 42, 114), tip: { width: 135, height: 46 }, buttons, want: { x: 8, y: 121, placement: "bottom" } },
    { name: "above, clear of the buttons", anchor: box(8, 118, 42, 152), tip: { width: 164, height: 29 }, buttons, want: { x: 8, y: 82, placement: "top" } },
    { name: "above, right of the buttons", anchor: box(58, 44, 286, 76), tip: { width: 56, height: 29 }, buttons, want: { x: 144, y: 8, placement: "top" } },
    { name: "no native buttons", anchor: companion, tip: { width: 296, height: 61 }, buttons: null, want: { x: 24, y: 18, placement: "top" } },
  ];
  for (const c of cases) {
    assert.deepEqual(computeTooltipPosition(c.anchor, c.tip, viewport, c.buttons), c.want, c.name);
  }
});
