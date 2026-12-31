import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  FAMILY_AVATARS,
  FAMILY_AVATAR_SUBGROUPS,
  getInitialAvatarGroup,
  isFamilyAvatar,
  normalizeAvatarUrl,
} from "../src/lib/avatarCatalog.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "../public");

test("guard: every family avatar catalog entry is unique and backed by a valid WebP asset on disk", () => {
  const ids = new Set<string>();
  const srcs = new Set<string>();

  for (const subgroup of FAMILY_AVATAR_SUBGROUPS) {
    assert.ok(subgroup.title.trim().length > 0 && subgroup.titleEn.trim().length > 0, subgroup.id);
    assert.ok(subgroup.items.length > 0, `empty subgroup ${subgroup.id}`);

    for (const item of subgroup.items) {
      assert.ok(!ids.has(item.id), `duplicate family avatar id: ${item.id}`);
      assert.ok(!srcs.has(item.src), `duplicate family avatar src: ${item.src}`);
      ids.add(item.id);
      srcs.add(item.src);

      assert.match(item.src, /^\/avatars\/family\/[a-z0-9-]+\.webp$/);
      assert.ok(item.label.trim().length > 0 && item.labelEn.trim().length > 0, item.id);

      const diskPath = path.join(publicDir, item.src.replace(/^\/+/, ""));
      assert.ok(fs.existsSync(diskPath), `missing WebP asset on disk: ${diskPath}`);
      const bytes = fs.readFileSync(diskPath);
      assert.ok(bytes.length > 12, `empty WebP asset: ${diskPath}`);
      assert.equal(bytes.subarray(0, 4).toString("ascii"), "RIFF", `invalid RIFF header: ${diskPath}`);
      assert.equal(bytes.subarray(8, 12).toString("ascii"), "WEBP", `invalid WEBP header: ${diskPath}`);
    }
  }

  assert.equal(FAMILY_AVATARS.length, ids.size);

  // Reverse check: every WebP under public/avatars/family must be registered in the catalog.
  const familyDir = path.join(publicDir, "avatars/family");
  const unregistered = fs
    .readdirSync(familyDir)
    .filter((name) => name.endsWith(".webp"))
    .map((name) => `/avatars/family/${name}`)
    .filter((src) => !srcs.has(src));
  assert.deepEqual(unregistered, [], `unregistered family WebP assets: ${unregistered.join(", ")}`);
});

test("getInitialAvatarGroup recognizes current .webp and legacy .png family avatars", () => {
  assert.equal(isFamilyAvatar("/avatars/family/opus55.webp"), true);
  assert.equal(isFamilyAvatar("/avatars/family/opus55.png"), true);
  assert.equal(isFamilyAvatar("/avatars/family/nonexistent.png"), false);
  assert.equal(isFamilyAvatar("/avatars/cats/claude.jpg"), false);
  assert.equal(isFamilyAvatar("data:image/webp;base64,abc"), false);

  assert.equal(getInitialAvatarGroup("/avatars/family/opus55.webp"), "family");
  assert.equal(getInitialAvatarGroup("/avatars/family/codex61-sol.png"), "family");
  assert.equal(getInitialAvatarGroup("/avatars/cats/claude.jpg"), "builtin");
  assert.equal(getInitialAvatarGroup(undefined), "builtin");
  assert.equal(normalizeAvatarUrl("/avatars/family/opus.png"), "/avatars/family/opus.webp");
  assert.equal(normalizeAvatarUrl("/avatars/cats/claude.jpg"), "/avatars/cats/claude.jpg");
});
