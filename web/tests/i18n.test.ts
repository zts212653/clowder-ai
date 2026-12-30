import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTranslator,
  MESSAGES_EN,
  MESSAGES_ZH,
  normalizeLocalePref,
  readCachedLocale,
  translate,
  type MessageKey,
} from "../src/lib/i18n.ts";
import { buildMentionAliasTable, findInlineTokensInText } from "../src/lib/composerHighlight.ts";
import { computeDraftRoutingPreview } from "../src/lib/routingPreview.ts";
import { buildMemberUpdatePayload } from "../src/lib/memberDraft.ts";
import type { Agent, CatCafePreset } from "../src/lib/api.ts";

describe("i18n foundation", () => {
  it("keeps zh-CN and en dictionaries 1:1 with matching interpolation placeholders", () => {
    const zhKeys = Object.keys(MESSAGES_ZH) as MessageKey[];
    const enKeys = Object.keys(MESSAGES_EN) as MessageKey[];
    assert.deepEqual(enKeys.sort(), zhKeys.sort());

    const placeholderRe = /\{([a-zA-Z0-9_]+)\}/g;
    for (const k of zhKeys) {
      assert.ok(MESSAGES_ZH[k].trim().length > 0, `empty zh message for ${k}`);
      assert.ok(MESSAGES_EN[k].trim().length > 0, `empty en message for ${k}`);
      const zhVars = Array.from(MESSAGES_ZH[k].matchAll(placeholderRe), (m) => m[1]).sort();
      const enVars = Array.from(MESSAGES_EN[k].matchAll(placeholderRe), (m) => m[1]).sort();
      assert.deepEqual(enVars, zhVars, `placeholder mismatch for ${k}`);
    }

    const tEn = createTranslator("en");
    const tZh = createTranslator("zh-CN");
    assert.equal(tEn("nav.works"), "Works");
    assert.equal(tZh("nav.works"), "作品");
    assert.equal(tEn("nav.data"), "Data & Memory");
    assert.equal(tZh("nav.data"), "数据与记忆");
    assert.equal(
      translate("en", "general.language.hintAuto", { resolved: "English" }),
      "Follows host (active: English)",
    );
    assert.equal(
      tZh("general.language.hintAuto", { resolved: "简体中文" }),
      "跟随主机（当前：简体中文）",
    );
    assert.equal(normalizeLocalePref(undefined), "zh-CN");
    assert.equal(normalizeLocalePref(""), "zh-CN");
    assert.equal(normalizeLocalePref("auto"), "auto");
    assert.equal(normalizeLocalePref("en"), "en");
    assert.deepEqual(readCachedLocale("local"), { locale: "zh-CN", resolvedLocale: "zh-CN" });
  });

  it("aligns mention highlighting and draft routing preview across locales & custom names", () => {
    const presets: CatCafePreset[] = [
      {
        adapter: "codex",
        nickname: "Inky",
        nicknameZh: "砚砚",
        nicknameEn: "Inky",
        breed: "Maine Coon",
        breedEn: "Maine Coon",
        minimalName: "Codex",
        avatar: "/avatars/cats/codex.jpg",
        accentColor: "#5B8C5A",
      },
      {
        adapter: "claude",
        nickname: "Clover",
        nicknameZh: "宪宪",
        nicknameEn: "Clover",
        breed: "Ragdoll",
        breedEn: "Ragdoll",
        minimalName: "Claude",
        avatar: "/avatars/cats/claude.jpg",
        accentColor: "#9B7EBD",
      },
    ];
    const codexDefault: Agent = {
      id: "codex",
      name: "Inky",
      displayName: "Inky",
      customName: false,
      avatar: "",
      color: "#5B8C5A",
      adapter: "codex",
      model: "",
      aliases: [],
      available: true,
    };
    const claudeCustomInky: Agent = {
      id: "claude",
      name: "Inky",
      displayName: "Inky",
      customName: true,
      avatar: "",
      color: "#9B7EBD",
      adapter: "claude",
      model: "",
      aliases: [],
      available: true,
    };

    // Highlighting & draft routing preview share the same single-source-of-truth parser:
    // @Inky -> custom-named claude, @砚砚 -> codex (never falls back to lead).
    const table = buildMentionAliasTable([codexDefault, claudeCustomInky], presets);
    const hits = findInlineTokensInText("ask @Inky and @砚砚", table);
    const mentions = hits.filter((h) => h.kind === "mention");
    assert.equal(mentions.length, 2);
    assert.equal(mentions[0].agent?.id, "claude", "@Inky must match custom-named claude");
    assert.equal(mentions[1].agent?.id, "codex", "@砚砚 must still route to codex");

    const preview = computeDraftRoutingPreview(
      "@砚砚 please review",
      [codexDefault, claudeCustomInky],
      "claude",
      presets,
    );
    assert.equal(preview.explicit, true);
    assert.deepEqual(preview.targetAgentIds, ["codex"]);
  });

  it("omits untouched default name fields on save and sets customName=true on explicit rename", () => {
    const saved: Agent = {
      id: "codex",
      name: "Inky",
      displayName: "Inky",
      customName: false,
      avatar: "",
      color: "#5B8C5A",
      adapter: "codex",
      model: "gpt-5",
      aliases: [],
      available: true,
    };

    const modelOnly = buildMemberUpdatePayload({ ...saved, model: "gpt-6" }, "", saved);
    assert.equal(modelOnly.ok, true);
    if (modelOnly.ok) {
      assert.equal(modelOnly.payload.name, undefined);
      assert.equal(modelOnly.payload.displayName, undefined);
      assert.equal(modelOnly.payload.customName, undefined);
      assert.equal(modelOnly.payload.model, "gpt-6");
    }

    const explicitRename = buildMemberUpdatePayload(
      { ...saved, name: "砚砚", displayName: "砚砚" },
      "",
      saved,
    );
    assert.equal(explicitRename.ok, true);
    if (explicitRename.ok) {
      assert.equal(explicitRename.payload.name, "砚砚");
      assert.equal(explicitRename.payload.displayName, "砚砚");
      assert.equal(explicitRename.payload.customName, true);
    }
  });
});
