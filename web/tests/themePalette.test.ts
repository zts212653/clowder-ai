import assert from "node:assert/strict";
import test from "node:test";
import { accentColors, applyThemeEdits, contrast } from "../src/lib/themePalette.ts";

test("theme contrast composites translucent foreground over its surface", () => {
  assert.equal(contrast("#ffffff", "#000000"), 21);
  assert.equal(contrast("#00000000", "#ffffff"), 1);
  assert.ok(contrast("#00000080", "#ffffff") < 4.5);
});
test("each accent preserves the chosen color, derives mode tints and a legible button", () => {
  for (const color of ["#126048", "#82e0c2", "#ffffff", "#ffff0088"]) {
    const light = accentColors(color, false),
      dark = accentColors(color, true);
    assert.equal(light.blue, color.slice(0, 7));
    assert.notEqual(light["blue-tint"], dark["blue-tint"]);
    for (const pal of [light, dark]) {
      assert.ok(contrast(pal["blue-on-solid"], pal["blue-solid"]) >= 4.5);
      for (const c of Object.values(pal)) assert.match(c, /^#[a-f0-9]{6}([a-f0-9]{2})?$/);
    }
  }
});

test("a stale copy takes untouched fields from the latest source across both modes", () => {
  const edits = { dark: accentColors("#83294e", true) };
  const source = {
    light: { paper: "#e6f0ff" },
    dark: { ink: "#eeeeee", blue: "#00ffee" },
    font: "serif",
    radius: "large",
    unlinkAccent: true,
  };
  const first = applyThemeEdits(undefined, edits);
  const merged = applyThemeEdits(source, edits);
  assert.deepEqual(first.light, {});
  assert.deepEqual(merged, { ...source, dark: { ink: "#eeeeee", ...edits.dark } });
  assert.equal(source.dark.blue, "#00ffee");
  const latest = applyThemeEdits({ ...source, light: { card: "#123456" }, dark: {} }, edits);
  assert.deepEqual(latest.light, { card: "#123456" });
  assert.equal(latest.dark.ink, undefined);
  assert.equal(latest.dark.blue, "#83294e");
});
test("resetting a mode releases edits, but explicit defaults override concurrent changes", () => {
  const source = {
    light: { ink: "#123123", paper: "#ffffff" },
    dark: { ink: "#eeeeee" },
    font: "serif",
    radius: "large",
    unlinkAccent: true,
  };
  const merged = applyThemeEdits(source, { light: { ink: "#cc3344" }, dark: {}, font: "", unlinkAccent: false });
  assert.deepEqual(merged.light, { ink: "#cc3344", paper: "#ffffff" });
  assert.deepEqual(merged.dark, source.dark);
  assert.equal(merged.font, "");
  assert.equal(merged.radius, "large");
  assert.equal(merged.unlinkAccent, false);
});
