import assert from "node:assert/strict";
import test from "node:test";
import {
  AVATAR_UPLOAD_MAX_BYTES,
  AVATAR_UPLOAD_TARGET_BYTES,
  extractHumanInitial,
  isRasterAvatarDataURL,
  parseHumanAvatar,
  resizeImageToAvatarDataURL,
  resizeImageToHumanAvatarDataURL,
} from "../src/lib/humanAvatar.ts";

test("extractHumanInitial handles Chinese, Latin, emoji, and empty names", () => {
  assert.equal(extractHumanInitial("刘政东"), "刘");
  assert.equal(extractHumanInitial("alex"), "A");
  assert.equal(extractHumanInitial("  bob  "), "B");
  assert.equal(extractHumanInitial(""), "我");
  assert.equal(extractHumanInitial("", "?"), "?");
});

test("parseHumanAvatar defaults to theme-tinted initial and preserves image/legacy formats", () => {
  const def = parseHumanAvatar("", "刘政东");
  assert.deepEqual(def, { kind: "mono", initial: "刘", tone: "theme" });

  const img = parseHumanAvatar("data:image/webp;base64,UklGRh4AAABXRUJQ", "刘政东");
  assert.deepEqual(img, { kind: "image", src: "data:image/webp;base64,UklGRh4AAABXRUJQ" });

  const em = parseHumanAvatar("emoji:🧑‍💻", "刘政东");
  assert.deepEqual(em, { kind: "emoji", emoji: "🧑‍💻" });

  const mono = parseHumanAvatar("mono:sage", "刘政东");
  assert.deepEqual(mono, { kind: "mono", initial: "刘", tone: "sage" });

  // Unsupported SVG / unknown tone cleanly fall back to theme-tinted initial.
  const svgFallback = parseHumanAvatar("data:image/svg+xml,<svg/>", "政东");
  assert.deepEqual(svgFallback, { kind: "mono", initial: "政", tone: "theme" });

  const badToneFallback = parseHumanAvatar("mono:neon", "Alex");
  assert.deepEqual(badToneFallback, { kind: "mono", initial: "A", tone: "theme" });
});

test("isRasterAvatarDataURL and shared upload budget match backend raster constraints", () => {
  assert.equal(isRasterAvatarDataURL("data:image/webp;base64,UklGRh4AAABXRUJQ"), true);
  assert.equal(isRasterAvatarDataURL("data:image/jpeg;base64,/9j/4AAQ"), true);
  assert.equal(isRasterAvatarDataURL("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isRasterAvatarDataURL("data:image/svg+xml,<svg/>"), false);
  assert.equal(isRasterAvatarDataURL("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isRasterAvatarDataURL("/avatars/cats/claude.jpg"), false);
  assert.equal(resizeImageToAvatarDataURL, resizeImageToHumanAvatarDataURL);
  assert.ok(AVATAR_UPLOAD_TARGET_BYTES <= AVATAR_UPLOAD_MAX_BYTES);
  assert.ok(AVATAR_UPLOAD_MAX_BYTES <= 32 * 1024);
});
