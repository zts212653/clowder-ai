import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Agent, CatCafePreset, CatGroupView } from "../src/lib/api.ts";
import { buildMentionAliasTable, findInlineTokensInText } from "../src/lib/composerHighlight.ts";
import {
  buildGroupComposerAgents,
  buildGroupTimelineMentionAgents,
  isGroupHumanAgent,
  isGroupRemoteCatAgent,
  isGroupSelfHumanAgent,
} from "../src/lib/groupMentions.ts";
import { inspectDraftMentions } from "../src/lib/mentionDraft.ts";

function makeAgent(partial: Partial<Agent> & Pick<Agent, "id" | "name" | "displayName" | "adapter">): Agent {
  return {
    avatar: "",
    color: "#3186FF",
    model: "",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
    ...partial,
  };
}

const PRESETS: CatCafePreset[] = [
  {
    adapter: "antigravity",
    nickname: "斑斑",
    nicknameZh: "斑斑",
    nicknameEn: "Bambi",
    minimalName: "Antigravity",
    color: "#3186FF",
  },
  {
    adapter: "codex",
    nickname: "砚砚",
    nicknameZh: "砚砚",
    nicknameEn: "Inky",
    minimalName: "Codex",
    color: "#171715",
  },
];

describe("buildGroupComposerAgents", () => {
  it("excludes local agents not brought into the group and supports both bare and owner/cat mentions", () => {
    const localAgents: Agent[] = [
      makeAgent({ id: "antigravity", name: "斑斑", displayName: "斑斑", adapter: "antigravity" }),
      makeAgent({ id: "fb14f044", name: "斑斑·丰", displayName: "斑斑·丰", adapter: "antigravity", customName: true }),
      makeAgent({ id: "codex", name: "砚砚", displayName: "砚砚", adapter: "codex" }),
    ];
    const group: CatGroupView = {
      id: "rg_1",
      topicId: "tp_1",
      hubUrl: "https://example.com",
      name: "猫猫观察局",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["fb14f044"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_1",
          deviceId: "dev_me",
          displayName: "刘政东",
          cats: [{ id: "fb14f044", name: "斑斑·丰", adapter: "antigravity" }],
          online: true,
        },
        {
          groupId: "rg_1",
          deviceId: "dev_peer",
          displayName: "老王",
          cats: [{ id: "xiaoju", name: "小橘", adapter: "claude" }],
          online: true,
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const scoped = buildGroupComposerAgents(group, "dev_me", localAgents);
    assert.deepEqual(
      scoped.map((a) => a.id),
      ["group-human:dev_peer", "fb14f044", "group-cat:dev_peer:xiaoju"],
    );
    assert.equal(isGroupHumanAgent(scoped[0]), true);
    assert.equal(isGroupRemoteCatAgent(scoped[1]), false);
    assert.equal(isGroupRemoteCatAgent(scoped[2]), true);

    // Mentioning a peer human matches the human entry without matching their cat.
    const humanMention = inspectDraftMentions("@老王 看下这个方案", scoped, PRESETS);
    assert.deepEqual(Array.from(humanMention.mentionedAgentIds), ["group-human:dev_peer"]);

    // Uninvited local cat @斑斑 is NOT recognized as a mention target.
    const uninvited = inspectDraftMentions("@斑斑 在嘛？", scoped, PRESETS);
    assert.equal(uninvited.mentionedAgentIds.size, 0);

    // Invited local cat works via both @斑斑·丰 and @刘政东/斑斑·丰.
    const localBare = inspectDraftMentions("@斑斑·丰 帮看下", scoped, PRESETS);
    assert.deepEqual(Array.from(localBare.mentionedAgentIds), ["fb14f044"]);
    const localQualified = inspectDraftMentions("@刘政东/斑斑·丰 帮看下", scoped, PRESETS);
    assert.deepEqual(Array.from(localQualified.mentionedAgentIds), ["fb14f044"]);

    // Remote cat works via @老王/小橘 and unique @小橘.
    const remote = inspectDraftMentions("@老王/小橘 接力测一下", scoped, PRESETS);
    assert.deepEqual(Array.from(remote.mentionedAgentIds), ["group-cat:dev_peer:xiaoju"]);
  });

  it("disambiguates same-name cats across members and prevents remote cat from hijacking local presets", () => {
    const localAgents: Agent[] = [
      makeAgent({ id: "antigravity", name: "斑斑", displayName: "斑斑", adapter: "antigravity" }),
      makeAgent({ id: "fb14f044", name: "斑斑·丰", displayName: "斑斑·丰", adapter: "antigravity", customName: true }),
    ];
    const group: CatGroupView = {
      id: "rg_2",
      topicId: "tp_2",
      hubUrl: "https://example.com",
      name: "重名群",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["antigravity", "fb14f044"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_2",
          deviceId: "dev_me",
          displayName: "刘政东",
          cats: [
            { id: "antigravity", name: "斑斑", adapter: "antigravity" },
            { id: "fb14f044", name: "斑斑·丰", adapter: "antigravity" },
          ],
          online: true,
        },
        {
          groupId: "rg_2",
          deviceId: "dev_peer",
          displayName: "老王",
          cats: [{ id: "peer_ag", name: "小橘", adapter: "codex" }],
          online: true,
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const scoped = buildGroupComposerAgents(group, "dev_me", localAgents);
    // Remote cat using adapter "codex" must NOT match local preset "@砚砚".
    const presetHijack = inspectDraftMentions("@砚砚 在吗", scoped, PRESETS);
    assert.equal(presetHijack.mentionedAgentIds.size, 0);

    // Prefix collision: @斑斑·丰 must NOT select antigravity ("斑斑").
    const prefixCheck = inspectDraftMentions("@斑斑·丰 来看看", scoped, PRESETS);
    assert.deepEqual(Array.from(prefixCheck.mentionedAgentIds), ["fb14f044"]);
  });

  it("prevents bare @斑斑 and preset aliases from colliding when peer also has a cat named 斑斑", () => {
    const localAgents: Agent[] = [
      makeAgent({
        id: "antigravity",
        name: "斑斑",
        displayName: "斑斑",
        adapter: "antigravity",
        customName: false,
        aliases: ["bb"],
      }),
    ];
    const group: CatGroupView = {
      id: "rg_same_cat",
      topicId: "tp_same_cat",
      hubUrl: "https://example.com",
      name: "双斑斑群",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["antigravity"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_same_cat",
          deviceId: "121d69be",
          displayName: "刘政东",
          cats: [{ id: "antigravity", name: "斑斑", adapter: "antigravity" }],
          online: true,
        },
        {
          groupId: "rg_same_cat",
          deviceId: "9a8b77cc",
          displayName: "老王",
          cats: [{ id: "antigravity", name: "斑斑", adapter: "antigravity" }],
          online: true,
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const scoped = buildGroupComposerAgents(group, "121d69be", localAgents);
    assert.deepEqual(
      scoped.map((a) => a.name),
      ["老王", "刘政东/斑斑", "老王/斑斑"],
    );

    // Ambiguous bare @斑斑, preset @Antigravity, and local-only alias @bb must NOT highlight/match.
    assert.equal(inspectDraftMentions("@斑斑 在吗", scoped, PRESETS).mentionedAgentIds.size, 0);
    assert.equal(inspectDraftMentions("@Antigravity 在吗", scoped, PRESETS).mentionedAgentIds.size, 0);
    assert.equal(inspectDraftMentions("@bb 在吗", scoped, PRESETS).mentionedAgentIds.size, 0);

    // Qualified @owner/cat routes cleanly to the exact host's cat.
    assert.deepEqual(
      Array.from(inspectDraftMentions("@刘政东/斑斑 看下", scoped, PRESETS).mentionedAgentIds),
      ["antigravity"],
    );
    assert.deepEqual(
      Array.from(inspectDraftMentions("@老王/斑斑 看下", scoped, PRESETS).mentionedAgentIds),
      ["group-cat:9a8b77cc:antigravity"],
    );
  });

  it("appends deterministic device suffix when two hosts share the same display name", () => {
    const localAgents: Agent[] = [
      makeAgent({ id: "antigravity", name: "斑斑", displayName: "斑斑", adapter: "antigravity" }),
    ];
    const group: CatGroupView = {
      id: "rg_same_owner",
      topicId: "tp_same_owner",
      hubUrl: "https://example.com",
      name: "默认名撞车群",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["antigravity"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_same_owner",
          deviceId: "121d69be26afd92f",
          displayName: "我的猫咖",
          cats: [{ id: "antigravity", name: "斑斑", adapter: "antigravity" }],
          online: true,
        },
        {
          groupId: "rg_same_owner",
          deviceId: "9a8b77cc11223344",
          displayName: "我的猫咖",
          cats: [{ id: "antigravity", name: "斑斑", adapter: "antigravity" }],
          online: true,
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const scoped = buildGroupComposerAgents(group, "121d69be26afd92f", localAgents);
    assert.deepEqual(
      scoped.map((a) => a.name),
      ["我的猫咖-9a8b", "我的猫咖-121d/斑斑", "我的猫咖-9a8b/斑斑"],
    );
    assert.equal(inspectDraftMentions("@我的猫咖/斑斑 在吗", scoped, PRESETS).mentionedAgentIds.size, 0);
    assert.deepEqual(
      Array.from(inspectDraftMentions("@我的猫咖-9a8b/斑斑 在吗", scoped, PRESETS).mentionedAgentIds),
      ["group-cat:9a8b77cc11223344:antigravity"],
    );
    assert.deepEqual(
      Array.from(inspectDraftMentions("@我的猫咖-9a8b 在吗", scoped, PRESETS).mentionedAgentIds),
      ["group-human:9a8b77cc11223344"],
    );
  });

  it("hyphenates local non-unique cat handles containing spaces just like remote handles", () => {
    const localAgents: Agent[] = [
      makeAgent({
        id: "ag_pm",
        name: "Antigravity PM",
        displayName: "Antigravity PM",
        adapter: "antigravity",
        customName: true,
      }),
    ];
    const group: CatGroupView = {
      id: "rg_space_cat",
      topicId: "tp_space_cat",
      hubUrl: "https://example.com",
      name: "猫猫观察局",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["ag_pm"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_space_cat",
          deviceId: "dev_me",
          displayName: "刘政东",
          cats: [{ id: "ag_pm", name: "Antigravity PM", adapter: "antigravity" }],
          online: true,
          joinedAt: "",
        },
        {
          groupId: "rg_space_cat",
          deviceId: "dev_felix",
          displayName: "Felix",
          cats: [{ id: "pm", name: "Antigravity PM", adapter: "antigravity" }],
          online: true,
          joinedAt: "",
        },
      ],
      createdAt: "",
      updatedAt: "",
    };
    const scoped = buildGroupComposerAgents(group, "dev_me", localAgents);
    assert.deepEqual(
      scoped.map((a) => a.name),
      ["Felix", "刘政东/Antigravity-PM", "Felix/Antigravity-PM"],
    );
  });

  it("drops bare cat alias when a human shares the same name and omits human entries in 1:1 direct chats", () => {
    const localAgents: Agent[] = [
      makeAgent({ id: "xiaohei", name: "小黑", displayName: "小黑", adapter: "claude", customName: true }),
    ];
    const group: CatGroupView = {
      id: "rg_collision",
      topicId: "tp_collision",
      hubUrl: "https://example.com",
      name: "同名测试群",
      epoch: 1,
      lastSyncedSeq: 1,
      myCatIds: ["xiaohei"],
      wakePolicy: "confirm",
      members: [
        {
          groupId: "rg_collision",
          deviceId: "dev_me",
          displayName: "刘政东",
          cats: [{ id: "xiaohei", name: "小黑", adapter: "claude" }],
          online: true,
          joinedAt: "",
        },
        {
          groupId: "rg_collision",
          deviceId: "dev_peer",
          displayName: "小黑",
          cats: [],
          online: true,
          joinedAt: "",
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const multi = buildGroupComposerAgents(group, "dev_me", localAgents);
    assert.deepEqual(
      multi.map((a) => ({ id: a.id, name: a.name })),
      [
        { id: "group-human:dev_peer", name: "小黑" },
        { id: "xiaohei", name: "刘政东/小黑" },
      ],
    );
    // Bare @小黑 resolves ONLY to the human, never the cat.
    assert.deepEqual(
      Array.from(inspectDraftMentions("@小黑 你看下", multi, PRESETS).mentionedAgentIds),
      ["group-human:dev_peer"],
    );
    // Qualified @刘政东/小黑 resolves ONLY to the cat, never the human.
    assert.deepEqual(
      Array.from(inspectDraftMentions("@刘政东/小黑 帮查下", multi, PRESETS).mentionedAgentIds),
      ["xiaohei"],
    );
    // @所有人 is recognized as mentionedAll.
    assert.equal(inspectDraftMentions("@所有人 开会了", multi, PRESETS).mentionedAll, true);
    // Unknown cat under human prefix (@小黑/不存在) never falsely matches human @小黑.
    assert.equal(inspectDraftMentions("@小黑/不存在 测一下", multi, PRESETS).mentionedAgentIds.size, 0);

    // 1:1 direct chat omits peer human picker entries AND still reserves @所有人 so a cat named
    // "所有人" cannot match bare @所有人.
    const direct = buildGroupComposerAgents(
      {
        ...group,
        isDirect: true,
        myCatIds: ["xiaohei", "kitty_all"],
        members: [
          {
            ...group.members[0],
            cats: [
              { id: "xiaohei", name: "小黑", adapter: "claude" },
              { id: "kitty_all", name: "所有人", adapter: "claude" },
            ],
          },
          group.members[1],
        ],
      },
      "dev_me",
      [
        ...localAgents,
        makeAgent({ id: "kitty_all", name: "所有人", displayName: "所有人", adapter: "claude", customName: true }),
      ],
    );
    assert.equal(direct.some(isGroupHumanAgent), false);
    const allCat = direct.find((a) => a.id === "kitty_all");
    assert.equal(allCat?.name, "刘政东/所有人");
    assert.equal(inspectDraftMentions("@所有人 你好", direct, PRESETS).mentionedAgentIds.size, 0);
    assert.deepEqual(
      Array.from(inspectDraftMentions("@刘政东/所有人 你好", direct, PRESETS).mentionedAgentIds),
      ["kitty_all"],
    );

    // Timeline includes self human with self prefix so incoming @me renders highlighted.
    const timeline = buildGroupTimelineMentionAgents(group, "dev_me", localAgents);
    const selfHuman = timeline.find(isGroupSelfHumanAgent);
    assert.equal(selfHuman?.displayName, "刘政东");
  });
});

describe("buildGroupTimelineMentionAgents", () => {
  it("resolves remote @Owner/Cat, space-to-hyphen, apostrophe owners, and non-colliding historical local cats without matching npm packages", () => {
    const localAgents: Agent[] = [
      makeAgent({ id: "banban", name: "斑斑", displayName: "斑斑", adapter: "antigravity" }),
      makeAgent({ id: "codex_local", name: "砚砚", displayName: "砚砚", adapter: "codex" }),
      makeAgent({ id: "old_cat", name: "老猫", displayName: "老猫", adapter: "claude", customName: true }),
    ];
    const group: CatGroupView = {
      id: "rg_obs",
      topicId: "tp_obs",
      hubUrl: "https://example.com",
      name: "猫猫观察局",
      epoch: 1,
      lastSyncedSeq: 2,
      myCatIds: ["banban"],
      wakePolicy: "all",
      members: [
        {
          groupId: "rg_obs",
          deviceId: "dev_me",
          displayName: "刘政东",
          cats: [{ id: "banban", name: "斑斑", adapter: "antigravity" }],
          online: true,
          joinedAt: "",
        },
        {
          groupId: "rg_obs",
          deviceId: "dev_felix",
          displayName: "Felix",
          cats: [
            {
              id: "ag_pm",
              name: "Antigravity PM",
              adapter: "antigravity",
              color: "#D97757",
              avatar: "preset:ragdoll",
            },
          ],
          online: true,
          joinedAt: "",
        },
        {
          groupId: "rg_obs",
          deviceId: "dev_yuki",
          displayName: "Yuki's MBP",
          cats: [{ id: "yanyan", name: "砚砚", adapter: "codex", color: "#0f7b6c" }],
          online: true,
          joinedAt: "",
        },
      ],
      createdAt: "",
      updatedAt: "",
    };

    const timelineAgents = buildGroupTimelineMentionAgents(group, "dev_me", localAgents);
    const table = buildMentionAliasTable(timelineAgents, PRESETS, { includeUnavailable: true });

    // Exact screenshot scenario: @Felix/Antigravity-PM resolves to remote cat with real avatar & displayName.
    const text =
      "@Felix/Antigravity-PM 有个PR#269还没有Review，@Yuki's MBP/砚砚 和 @砚砚 也看下，顺便忽略 @types/react 以及历史 @老猫";
    const hits = findInlineTokensInText(text, table);
    assert.deepEqual(
      hits.map((h) => ({
        raw: text.slice(h.start, h.end),
        id: h.agent?.id,
        displayName: h.agent?.displayName,
      })),
      [
        {
          raw: "@Felix/Antigravity-PM",
          id: "group-cat:dev_felix:ag_pm",
          displayName: "Felix · Antigravity PM",
        },
        {
          raw: "@Yuki's MBP/砚砚",
          id: "group-cat:dev_yuki:yanyan",
          displayName: "Yuki's MBP · 砚砚",
        },
        {
          // Uninvited local 砚砚 MUST NOT shadow active remote 砚砚!
          raw: "@砚砚",
          id: "group-cat:dev_yuki:yanyan",
          displayName: "Yuki's MBP · 砚砚",
        },
        {
          // Non-colliding historical local cat still renders cleanly.
          raw: "@老猫",
          id: "old_cat",
          displayName: "老猫",
        },
      ],
    );
  });
});
