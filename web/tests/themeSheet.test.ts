import assert from "node:assert/strict";
import test from "node:test";
import { themeSource } from "../src/lib/themeSheet.ts";

const root = ':root[data-air-theme="linen"]';
test("theme sheets resolve only bundled resources, once per asset", () => {
  const css = root + ' { background:url("assets/paper.webp") }';
  assert.deepEqual(themeSource(css.repeat(2), "linen").files, ["assets/paper.webp"]);
  assert.deepEqual(themeSource(root+' { color: red }', "linen").files, []);
  assert.throws(() => themeSource(css, "other"));
});
test("theme sheets reject unsupported resource declarations", () => {
  for (const value of ['url("assets/a.js")','url(https://example.org)','image-set("file.png" 1x)', 'url("subdir/paper.png")']) {
    assert.throws(() => themeSource(root + " {background:" + value + "}", "linen"));
  }
  assert.throws(() => themeSource('@import "other.css";' + root + "{}", "linen"));
});

test("packaged font sources never fall back to local() on this machine", () => {
  const face = (src: string) => root + "{--blue:#126048}@font-face{font-family:f;src:" + src + "}";
  for (const local of ['local("Arial")', 'LoCaL/**/(Arial), url("assets/ink.woff2")']) {
    assert.throws(() => themeSource(face(local), "linen"));
  }
  assert.deepEqual(themeSource(face('url("assets/ink.woff2") format("woff2")'), "linen").files, ["assets/ink.woff2"]);
});
