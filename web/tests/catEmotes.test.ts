import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CAT_EMOTES,
  CAT_EMOTE_BY_CODE,
  ICED_COFFEE_EMOTE_ID,
  SYSTEM_EMOJIS,
  backspaceEmoteOrChar,
  getVisibleCatEmotes,
  isStickerOnlyMessage,
  splitTextWithCatEmotes,
} from "../src/lib/catEmotes.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

test("all cozy cat emotes (50 default + 1 secret) have unique codes and matching WebP files on disk", () => {
  assert.equal(CAT_EMOTES.length, 51);
  assert.equal(CAT_EMOTE_BY_CODE.size, 51);
  assert.equal(getVisibleCatEmotes().length, 50);
  assert.equal(getVisibleCatEmotes(new Set([ICED_COFFEE_EMOTE_ID])).length, 51);
  assert.ok(!getVisibleCatEmotes().some((e) => e.id === ICED_COFFEE_EMOTE_ID));
  assert.ok(getVisibleCatEmotes(new Set([ICED_COFFEE_EMOTE_ID])).some((e) => e.id === ICED_COFFEE_EMOTE_ID));
  const ids = new Set<string>();
  for (const em of CAT_EMOTES) {
    assert.ok(!ids.has(em.id), `duplicate emote id ${em.id}`);
    ids.add(em.id);
    assert.ok(em.code.startsWith("[") && em.code.endsWith("]"));
    const diskPath = path.join(PUBLIC_DIR, em.url.replace(/^\/+/, ""));
    assert.ok(fs.existsSync(diskPath), `missing emote asset ${diskPath}`);
    const stat = fs.statSync(diskPath);
    assert.ok(stat.size > 500 && stat.size < 40 * 1024, `unexpected asset size for ${em.id}: ${stat.size}`);
  }
  assert.ok(SYSTEM_EMOJIS.length >= 40);
});

test("splitTextWithCatEmotes parses known shortcodes (including secret [冰美式]) and leaves unknown brackets untouched", () => {
  assert.equal(splitTextWithCatEmotes("plain text without brackets"), null);
  assert.equal(splitTextWithCatEmotes("array[0] and [unknown] stay literal"), null);

  const segs = splitTextWithCatEmotes("早安[捂脸][旺猫] 喝杯[喝咖啡][冰美式] [not-an-emote]!");
  assert.ok(segs);
  assert.deepEqual(
    segs.map((s) => (s.kind === "text" ? s.text : s.emote.id)),
    ["早安", "facepalm", "smirk", " 喝杯", "coffee", "iced-coffee", " [not-an-emote]!"],
  );
});

test("backspaceEmoteOrChar deletes an entire known shortcode atomically", () => {
  assert.equal(backspaceEmoteOrChar("哈哈[捂脸]"), "哈哈");
  assert.equal(backspaceEmoteOrChar("来杯[冰美式]"), "来杯");
  assert.equal(backspaceEmoteOrChar("哈哈[未知]"), "哈哈[未知");
  assert.equal(backspaceEmoteOrChar("hi😂"), "hi");
  assert.equal(backspaceEmoteOrChar(""), "");
});

test("isStickerOnlyMessage detects frameless sticker messages accurately", () => {
  const stickerAtt = { isImage: true, isSticker: true, url: "/api/v1/topics/t1/attachments/stk_1" };
  const plainImg = { isImage: true, isSticker: false, url: "/api/v1/topics/t1/attachments/img_1" };
  assert.equal(isStickerOnlyMessage("", [stickerAtt]), true);
  assert.equal(isStickerOnlyMessage("   ", [stickerAtt]), true);
  assert.equal(isStickerOnlyMessage("hello", [stickerAtt]), false);
  assert.equal(isStickerOnlyMessage("", [plainImg]), false);
  assert.equal(isStickerOnlyMessage("", [stickerAtt, plainImg]), false);
  assert.equal(isStickerOnlyMessage("", []), false);
});
