import assert from "node:assert/strict";
import test from "node:test";
import {
  extractFriendOutboundBody,
  isFriendOutboundAlreadyResent,
  isHumanDirectAlreadyResent,
  parseFriendEventTopicKey,
  resolveFriendOutboundResendInfo,
  resolveHumanDirectOutboundInfo,
} from "../src/lib/friendDm.ts";
import { isFriendTopic, type Message } from "../src/lib/api/topicsTypes.ts";

function makeFriendDM(overrides: Partial<Message> = {}): Message {
  return {
    id: "m1",
    topicId: "t1",
    seq: 1,
    channel: "dm",
    senderType: "agent",
    senderName: "斑斑",
    agentId: "banban",
    peerTopicId: "friend:dev-peer-1",
    peerTopicTitle: "泽丰 · 砚砚 (当前离线)",
    peerDirection: "out",
    content: "【未送达 · 泽丰 当前离线，消息未送达】\n帮我看下 PR #248 的细节\n第二行内容",
    status: "complete",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      sourceName: "泽丰",
      eventType: "friend_message",
      topicKey: "ft_thread_1|via=offline|cat=砚砚",
    },
    createdAt: "2026-12-22T12:00:00Z",
    ...overrides,
  };
}

test("parseFriendEventTopicKey extracts threadId, via, catName, src, and reply", () => {
  assert.deepEqual(parseFriendEventTopicKey("ft_123|via=offline|cat=砚砚"), {
    threadId: "ft_123",
    via: "offline",
    catName: "砚砚",
    src: "",
    reply: "",
  });
  assert.deepEqual(parseFriendEventTopicKey("ft_456|via=RELAY|cat=|src=human|reply=direct"), {
    threadId: "ft_456",
    via: "relay",
    catName: "",
    src: "human",
    reply: "direct",
  });
  assert.deepEqual(parseFriendEventTopicKey(undefined), {
    threadId: "",
    via: "",
    catName: "",
    src: "",
    reply: "",
  });
});

test("extractFriendOutboundBody strips leading failure header while preserving multiline body", () => {
  assert.equal(
    extractFriendOutboundBody("【未送达 · 泽丰 当前离线，消息未送达】\n第一行\n第二行"),
    "第一行\n第二行",
  );
  assert.equal(extractFriendOutboundBody("普通消息内容"), "普通消息内容");
  assert.equal(extractFriendOutboundBody("【仅标题无正文】\n   "), "");
});

test("resolveFriendOutboundResendInfo only returns payload for undelivered outgoing friend DMs", () => {
  const undelivered = makeFriendDM();
  assert.deepEqual(resolveFriendOutboundResendInfo(undelivered), {
    friendDeviceId: "dev-peer-1",
    threadId: "ft_thread_1",
    targetCat: "砚砚",
    text: "帮我看下 PR #248 的细节\n第二行内容",
    agentId: "banban",
  });

  // Delivered outgoing friend DM must not show resend.
  assert.equal(
    resolveFriendOutboundResendInfo(
      makeFriendDM({
        content: "已送达正文",
        eventMeta: {
          sourceId: "friend:dev-peer-1",
          eventType: "friend_message",
          topicKey: "ft_thread_1|via=relay|cat=砚砚",
        },
      }),
    ),
    null,
  );

  // Incoming friend DM must not show resend.
  assert.equal(
    resolveFriendOutboundResendInfo(makeFriendDM({ peerDirection: "in" })),
    null,
  );

  // File-only undelivered outgoing friend DM preserves attachment paths for resend.
  const fileOnlyUndelivered = makeFriendDM({
    content: "【未送达 · 泽丰 当前离线，消息未送达】",
    attachments: [
      {
        id: "att-1",
        name: "report.pdf",
        mimeType: "application/pdf",
        size: 1024,
        path: "/tmp/topic/att-1__report.pdf",
        isImage: false,
        isText: false,
        url: "/api/v1/topics/t1/attachments/att-1",
      },
    ],
  });
  assert.deepEqual(resolveFriendOutboundResendInfo(fileOnlyUndelivered), {
    friendDeviceId: "dev-peer-1",
    threadId: "ft_thread_1",
    targetCat: "砚砚",
    text: "",
    filePaths: ["/tmp/topic/att-1__report.pdf"],
    agentId: "banban",
  });

  const differentFile = makeFriendDM({
    content: "",
    attachments: [{ ...fileOnlyUndelivered.attachments![0], name: "other.pdf" }],
    eventMeta: { ...fileOnlyUndelivered.eventMeta!, topicKey: "ft_thread_1|via=lan|cat=砚砚" },
  });
  const retry = resolveFriendOutboundResendInfo(fileOnlyUndelivered)!;
  assert.equal(isFriendOutboundAlreadyResent([fileOnlyUndelivered, differentFile], 0, retry), false);
  assert.equal(isFriendOutboundAlreadyResent([fileOnlyUndelivered,
    { ...differentFile, attachments: fileOnlyUndelivered.attachments }], 0, retry), true);

  // Non-friend cross-topic DM must not show resend.
  assert.equal(
    resolveFriendOutboundResendInfo(
      makeFriendDM({
        peerTopicId: "topic-other",
        eventMeta: undefined,
      }),
    ),
    null,
  );
});

test("isFriendOutboundAlreadyResent detects a subsequent delivered resend in the same group", () => {
  const failed = makeFriendDM({ id: "m1" });
  const info = resolveFriendOutboundResendInfo(failed)!;

  const failedAgain = makeFriendDM({ id: "m2" });
  assert.equal(isFriendOutboundAlreadyResent([failed, failedAgain], 0, info), false);

  const deliveredOtherText = makeFriendDM({
    id: "m3",
    content: "别的消息",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      eventType: "friend_message",
      topicKey: "ft_thread_1|via=relay|cat=砚砚",
    },
  });
  assert.equal(isFriendOutboundAlreadyResent([failed, deliveredOtherText], 0, info), false);

  const deliveredSame = makeFriendDM({
    id: "m4",
    content: "帮我看下 PR #248 的细节\n第二行内容",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      eventType: "friend_message",
      topicKey: "ft_thread_1|via=relay|cat=砚砚",
    },
  });
  assert.equal(isFriendOutboundAlreadyResent([failed, deliveredSame], 0, info), true);
});

test("isFriendTopic identifies dedicated friend topics cleanly", () => {
  assert.equal(isFriendTopic({ externalKey: "clowder:friend:dev-123" }), true);
  assert.equal(isFriendTopic({ externalKey: "friend:dev-123" }), true);
  assert.equal(isFriendTopic({ externalKey: "clowder:companion:daily" }), false);
  assert.equal(isFriendTopic({ externalKey: "" }), false);
  assert.equal(isFriendTopic(null), false);
});

test("resolveHumanDirectOutboundInfo and isHumanDirectAlreadyResent handle human direct bubbles", () => {
  const failedDirect: Message = {
    id: "u1",
    topicId: "t1",
    seq: 1,
    channel: "public",
    senderType: "user",
    peerTopicId: "friend:dev-peer-1",
    peerTopicTitle: "阿哲 · 小橘 (当前离线)",
    peerDirection: "out",
    content: "帮我看下 8080 端口",
    errorText: "阿哲 当前离线，消息未送达",
    status: "complete",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      sourceName: "阿哲",
      eventType: "friend_message",
      topicKey: "ft_direct_1|via=offline|cat=小橘|src=human",
    },
    createdAt: "2026-12-22T12:00:00Z",
  };
  const info = resolveHumanDirectOutboundInfo(failedDirect);
  assert.deepEqual(info, {
    friendDeviceId: "dev-peer-1",
    friendName: "阿哲",
    targetCat: "小橘",
    via: "offline",
    threadId: "ft_direct_1",
    offline: true,
    text: "帮我看下 8080 端口",
    peerTitle: "阿哲 · 小橘 (当前离线)",
  });

  // Regular human message without friend outbound metadata returns null.
  assert.equal(
    resolveHumanDirectOutboundInfo({
      ...failedDirect,
      peerDirection: "",
      peerTopicId: undefined,
      eventMeta: undefined,
    }),
    null,
  );

  const deliveredRetry: Message = {
    ...failedDirect,
    id: "u2",
    seq: 2,
    errorText: undefined,
    peerTopicTitle: "阿哲 · 小橘 (内网直连 · 18ms)",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      sourceName: "阿哲",
      eventType: "friend_message",
      topicKey: "ft_direct_1|via=lan|cat=小橘|src=human",
    },
  };
  assert.equal(isHumanDirectAlreadyResent([failedDirect], "u1", info!), false);
  assert.equal(isHumanDirectAlreadyResent([failedDirect, deliveredRetry], "u1", info!), true);
});
