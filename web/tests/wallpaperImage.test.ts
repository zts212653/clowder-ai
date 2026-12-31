import test from "node:test";
import assert from "node:assert/strict";
import { checkWallpaper } from "../src/lib/wallpaperImage.ts";

function image(type: string, bytes: number[]) {
  return new Blob([Uint8Array.from(bytes)], { type });
}

test("local backgrounds check the file signature and declared type before decoding", async () => {
  for (const blob of [
    image("image/png", [137, 80, 78, 71, 13, 10, 26, 10]),
    image("image/jpeg", [255, 216, 255]),
    new Blob(["RIFF1234WEBP"], { type: "image/webp" }),
  ]) {
    assert.equal(await checkWallpaper(blob), undefined);
  }
  assert.equal(await checkWallpaper(new Blob(["<svg/>"], { type: "image/png" })), "type");
  assert.equal(await checkWallpaper(image("image/png", [255, 216, 255])), "type");
  assert.equal(await checkWallpaper(new Blob(["RIFF1234WAVE"], { type: "image/webp" })), "type");
});

test("local backgrounds reject empty and oversized selections", async () => {
  assert.equal(await checkWallpaper(new Blob([])), "invalid");
  const part = new Blob([new Uint8Array(1024 * 1024)]);
  assert.equal(await checkWallpaper(new Blob(Array(21).fill(part))), "size");
});
