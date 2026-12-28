import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Agent, CatGroupMember, Message } from "../src/lib/api.ts";
import {
  EMPTY_DRAFT,
  getTopicDraft,
  mergeRestoredDraft,
  resetDraftStoreForTest,
  setTopicDraftQuote,
  updateTopicDraft,
} from "../src/lib/draftStore.ts";
import {
  buildQuoteFromMessage,
  resolveQuoteDisplay,
  resolveQuoteJumpTargetId,
} from "../src/lib/messageQuote.ts";

function makeMessage(partial: Partial<Message> & Pick<Message, "id" | "seq" | "senderType" | "content">): Message {
  return {
    topicId: "tp_1",
    status: "complete",
    createdAt: "2026-12-28T10:00:00Z",
    ...partial,
  };
}

describe("messageQuote", () => {
  const members: CatGroupMember[] = [
    {
      groupId: "rg_1",
      deviceId: "dev_me",
      displayName: "刘政东",
      cats: [{ id: "antigravity", name: "斑斑" }],
      online: true,
      joinedAt: "",
    },
    {
      groupId: "rg_1",
      deviceId: "dev_peer",
      displayName: "泽丰（新昵称）",
      cats: [{ id: "haiyan", name: "海盐" }],
      online: true,
      joinedAt: "",
    },
  ];
  const agentMap = new Map<string, Agent>([
    [
      "antigravity",
      {
        id: "antigravity",
        name: "斑斑",
        displayName: "斑斑",
        avatar: "",
        color: "#3186FF",
        adapter: "antigravity",
        model: "",
        reasoningEffort: "",
        aliases: [],
        available: true,
        createdAt: "",
        updatedAt: "",
      },
    ],
  ]);

  it("builds quotes across normal topics, group peers, group cats, attachments, and selection snippets", () => {
    const peerHuman = makeMessage({
      id: "local_1",
      seq: 5,
      senderType: "event",
      senderName: "泽丰",
      content: "第一段话\n第二段话",
      eventMeta: {
        sourceId: "group:rg_1",
        eventType: "group_message",
        externalId: "gm_abc123",
        topicKey: "group_seq:42",
        title: "kind=human|owner=泽丰|cat=|color=|adapter=|replyTo=|dev=dev_peer",
      },
    });
    const q1 = buildQuoteFromMessage(peerHuman, {
      groupMembers: members,
      myDeviceId: "dev_me",
      selectedText: "只引用第二段话",
    });
    assert.deepEqual(q1, {
      messageId: "local_1",
      groupMsgId: "gm_abc123",
      seq: 42,
      senderKind: "human",
      senderDeviceId: "dev_peer",
      senderName: "泽丰（新昵称）",
      snippet: "只引用第二段话",
    });

    const imageMsg = makeMessage({
      id: "local_2",
      seq: 6,
      senderType: "agent",
      agentId: "antigravity",
      content: "",
      attachments: [
        {
          id: "att_1",
          name: "arch.png",
          mimeType: "image/png",
          size: 1024,
          isImage: true,
        },
      ],
    });
    const q2 = buildQuoteFromMessage(imageMsg, { agentMap });
    assert.equal(q2.senderKind, "agent");
    assert.equal(q2.senderName, "斑斑");
    assert.equal(q2.attKind, "image");
    assert.equal(q2.snippet, "arch.png");

    const disp = resolveQuoteDisplay(
      {
        groupMsgId: "gm_abc123",
        senderKind: "cat",
        senderDeviceId: "dev_peer",
        senderName: "旧名字",
        catName: "海盐",
        attKind: "sticker",
      },
      members,
      "zh-CN",
    );
    assert.equal(disp.senderLabel, "泽丰（新昵称） · 海盐");
    assert.equal(disp.previewText, "[表情]");
  });

  it("resolves cross-host jump targets strictly without local-seq or mismatched-ID downgrades", () => {
    const msgs: Message[] = [
      makeMessage({
        id: "local_m1",
        seq: 3,
        senderType: "event",
        content: "hello",
        eventMeta: {
          sourceId: "group:rg_1",
          eventType: "group_message",
          externalId: "gm_xyz",
          topicKey: "group_seq:19",
        },
      }),
      makeMessage({
        id: "local_m2",
        seq: 9,
        senderType: "event",
        content: "unrelated peer msg",
        eventMeta: {
          sourceId: "friend:dev_peer",
          eventType: "friend_direct",
          topicKey: "via=lan",
          title: "kind=human|owner=泽丰|cat=|color=|adapter=|replyTo=|dev=dev_peer",
        },
      }),
    ];
    const byId = new Map(msgs.map((m) => [m.id, m]));
    assert.equal(resolveQuoteJumpTargetId({ messageId: "local_m1" }, byId, msgs), "local_m1");
    assert.equal(resolveQuoteJumpTargetId({ groupMsgId: "gm_xyz" }, byId, msgs), "local_m1");
    assert.equal(resolveQuoteJumpTargetId({ seq: 19 }, byId, msgs), "local_m1");
    // Mismatched global groupMsgId must NOT downgrade to group_seq:19 whose externalId is gm_xyz.
    assert.equal(resolveQuoteJumpTargetId({ groupMsgId: "gm_missing", seq: 19 }, byId, msgs), null);
    // Peer rooms must NEVER jump by local SQLite seq (seq=9 belongs to unrelated local_m2).
    assert.equal(resolveQuoteJumpTargetId({ seq: 9, senderDeviceId: "dev_peer" }, byId, msgs), null);
    // Building a quote in a 1:1 friend direct chat must omit local msg.seq.
    const directQuote = buildQuoteFromMessage(msgs[1], {
      topicExternalKey: "clowder:friend:dev_peer",
      groupMembers: members,
    });
    assert.equal(directQuote.seq, undefined);
  });

  it("persists and clears structured draft quote inside draftStore", () => {
    resetDraftStoreForTest();
    setTopicDraftQuote("tp_q", {
      messageId: "m_1",
      senderName: "泽丰",
      snippet: "测试引用",
    });
    assert.equal(getTopicDraft("tp_q").quote?.messageId, "m_1");

    const merged = mergeRestoredDraft(EMPTY_DRAFT, {
      text: "补充一句",
      attachments: [],
      quote: { messageId: "m_1", senderName: "泽丰", snippet: "测试引用" },
    });
    assert.equal(merged.quote?.messageId, "m_1");

    setTopicDraftQuote("tp_q", null);
    assert.equal(getTopicDraft("tp_q").quote, undefined);
    updateTopicDraft("tp_q", EMPTY_DRAFT);
  });
});
