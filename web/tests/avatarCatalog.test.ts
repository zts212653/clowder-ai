import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FAMILY_AVATARS,
  FAMILY_AVATAR_SUBGROUPS,
  getInitialAvatarGroup,
  isFamilyAvatar,
  localizeFamilyAvatarLabel,
  localizeFamilySubgroupTitle,
} from "../src/lib/avatarCatalog.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "../public");

const CLOWDER_AI_CANONICAL_IDS = [
  "opus55",
  "opus5",
  "opus-47",
  "fable-5",
  "sonnet",
  "opus",
  "opus-45",
  "codex61-sol",
  "codex6-sol",
  "codex-sol",
  "codex-astra",
  "codex-luna",
  "codex6-luna",
  "codex-terra",
  "gpt-pro",
  "codex",
  "spark",
  "gemini38",
  "gemini",
  "gemini25",
  "kimi",
  "dsh",
  "glm52",
  "antigravity",
  "antig-opus",
  "opencode",
];

test("family avatar catalog includes every canonical clowder-ai avatar with valid WebP assets", () => {
  const ids = new Set<string>();
  const srcs = new Set<string>();

  for (const subgroup of FAMILY_AVATAR_SUBGROUPS) {
    assert.ok(subgroup.title.trim().length > 0, `subgroup ${subgroup.id} missing zh title`);
    assert.ok(subgroup.titleEn.trim().length > 0, `subgroup ${subgroup.id} missing en title`);
    assert.ok(subgroup.items.length > 0, `subgroup ${subgroup.id} should not be empty`);
    assert.equal(localizeFamilySubgroupTitle(subgroup, "zh-CN"), subgroup.title);
    assert.equal(localizeFamilySubgroupTitle(subgroup, "en"), subgroup.titleEn);

    for (const item of subgroup.items) {
      assert.ok(!ids.has(item.id), `duplicate family avatar id: ${item.id}`);
      assert.ok(!srcs.has(item.src), `duplicate family avatar src: ${item.src}`);
      ids.add(item.id);
      srcs.add(item.src);

      assert.match(item.src, /^\/avatars\/family\/[a-z0-9-]+\.webp$/);
      assert.ok(item.label.trim().length > 0, `avatar ${item.id} missing zh label`);
      assert.ok(item.labelEn.trim().length > 0, `avatar ${item.id} missing en label`);
      assert.equal(localizeFamilyAvatarLabel(item, "zh-CN"), item.label);
      assert.equal(localizeFamilyAvatarLabel(item, "en"), item.labelEn);

      const diskPath = path.join(publicDir, item.src.replace(/^\/+/, ""));
      assert.ok(fs.existsSync(diskPath), `missing WebP asset on disk: ${diskPath}`);
      const bytes = fs.readFileSync(diskPath);
      assert.ok(bytes.length > 12, `empty WebP asset: ${diskPath}`);
      assert.equal(bytes.subarray(0, 4).toString("ascii"), "RIFF", `invalid RIFF header: ${diskPath}`);
      assert.equal(bytes.subarray(8, 12).toString("ascii"), "WEBP", `invalid WEBP header: ${diskPath}`);
    }
  }

  assert.equal(FAMILY_AVATARS.length, ids.size);
  for (const canonicalId of CLOWDER_AI_CANONICAL_IDS) {
    assert.ok(ids.has(canonicalId), `missing migrated clowder-ai avatar: ${canonicalId}`);
  }
});

test("getInitialAvatarGroup selects family tab for current .webp and legacy .png family avatars", () => {
  assert.equal(isFamilyAvatar("/avatars/family/opus55.webp"), true);
  assert.equal(isFamilyAvatar("/avatars/family/codex.webp"), true);
  assert.equal(isFamilyAvatar("/avatars/family/opus55.png"), true);
  assert.equal(isFamilyAvatar("/avatars/family/codex.png"), true);
  assert.equal(isFamilyAvatar("/avatars/family/nonexistent.png"), false);
  assert.equal(isFamilyAvatar("/avatars/cats/claude.jpg"), false);
  assert.equal(isFamilyAvatar(""), false);
  assert.equal(isFamilyAvatar("glyph:"), false);
  assert.equal(isFamilyAvatar("data:image/webp;base64,abc"), false);

  assert.equal(getInitialAvatarGroup("/avatars/family/opus55.webp"), "family");
  assert.equal(getInitialAvatarGroup("/avatars/family/opus55.png"), "family");
  assert.equal(getInitialAvatarGroup("/avatars/family/codex61-sol.png"), "family");
  assert.equal(getInitialAvatarGroup("/avatars/cats/claude.jpg"), "builtin");
  assert.equal(getInitialAvatarGroup(""), "builtin");
  assert.equal(getInitialAvatarGroup("glyph:"), "builtin");
  assert.equal(getInitialAvatarGroup(undefined), "builtin");
});

test("role avatars and the original Finn logo open in their family groups", () => {
  const expected = {
    "ragdoll": ["clover-pm", "clover-ux", "clover-rd"],
    "maine-coon": ["inky-se", "inky-ux", "inky-rd"],
    "little-whale": ["dsh-pm", "dsh-se", "dsh-ux", "dsh-rd", "dsh-official", "dsh"],
    "siamese": ["pi-se"],
    "other": ["claude-se", "swe-rd"],
  };
  for (const [groupId, ids] of Object.entries(expected)) {
    const group = FAMILY_AVATAR_SUBGROUPS.find((entry) => entry.id === groupId);
    assert.ok(group, groupId);
    for (const id of ids) {
      const src = `/avatars/family/${id}.webp`;
      assert.equal(group.items.find((item) => item.id === id)?.src, src);
      assert.equal(isFamilyAvatar(src), true);
      assert.equal(getInitialAvatarGroup(src), "family");
      assert.equal(isFamilyAvatar(`/avatars/family/${id}.png`), true);
    }
  }
});
