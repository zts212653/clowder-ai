import assert from "node:assert/strict";
import test from "node:test";
import {
  isAutoAuthorizedGroupReply,
  type FriendView,
  type RelayStatusView,
} from "../src/lib/api.ts";
import {
  formatManagedRelayHint,
  shouldShowManagedRelayRow,
} from "../src/components/general/managedRelay.ts";
import { buildFriendDirectTargets, inspectFriendDirectDraft } from "../src/lib/friendDirect.ts";
import {
  isAutoAuthorizedFriendOutbound,
  isFriendOutboundAlreadyResent,
  isHumanDirectAlreadyResent,
  parseFriendEventTopicKey,
  resolveFriendOutboundResendInfo,
  resolveHumanDirectOutboundInfo,
} from "../src/lib/friendDm.ts";
import {
  buildReplyPolicyTransition,
} from "../src/components/friends/friendsUtils.ts";
import {
  effectiveReplyPolicy,
  isFlatFriendTopicMessage,
  openFriendTopicIfHostActive,
  parseFriendDeviceIdFromPeerTopic,
  resolveFriendOutboundAvatar,
} from "../src/lib/friendPrivacy.ts";
import { makeAgent, makeMessage, makeTopic } from "./_helpers.ts";

const LOCAL_AGENTS = [
  makeAgent({ id: "banban", name: "斑斑", displayName: "斑斑", adapter: "antigravity", aliases: ["ban"] }),
  makeAgent({ id: "yanyan", name: "砚砚", displayName: "砚砚", adapter: "codex" }),
];

function makeFriend(overrides: Partial<FriendView> = {}): FriendView {
  return {
    deviceId: "dev-azhe",
    friendId: "AZHE-1234",
    fingerprint: "fp",
    name: "阿哲",
    lanAddrs: [],
    manualLanAddrs: [],
    cats: [
      { id: "meiqiu", name: "煤球", role: "代码审查", color: "#475569", isDefault: false },
      { id: "xiaoju", name: "小橘", role: "日常接待", color: "#d97724", isDefault: true },
    ],
    status: "lan",
    latencyMs: 18,
    addedAt: "2026-12-22T00:00:00Z",
    ...overrides,
  };
}

function makeFriendDM(overrides: Parameters<typeof makeMessage>[0] = {}) {
  return makeMessage({
    id: "m1",
    channel: "dm",
    senderType: "agent",
    senderName: "斑斑",
    agentId: "banban",
    peerTopicId: "friend:dev-peer-1",
    peerTopicTitle: "泽丰 · 砚砚 (当前离线)",
    peerDirection: "out",
    content: "【未送达 · 泽丰 当前离线，消息未送达】\n帮我看下 PR #248 的细节\n第二行内容",
    eventMeta: {
      sourceId: "friend:dev-peer-1",
      sourceName: "泽丰",
      eventType: "friend_message",
      topicKey: "ft_thread_1|via=offline|cat=砚砚",
    },
    ...overrides,
  });
}

test("friend privacy: fail-closed reply policy, cross-friend DM isolation, and outbound-only local avatar", () => {
  assert.equal(effectiveReplyPolicy("auto"), "auto");
  for (const v of [undefined, "", "ask_before_send", "future"]) {
    assert.equal(effectiveReplyPolicy(v), "ask_before_send");
  }

  // Bidirectional policy transition confirmation helpers (both directions require explicit confirmation; same-value is a no-op).
  assert.equal(buildReplyPolicyTransition("阿哲", undefined, "ask_before_send"), null);
  assert.equal(buildReplyPolicyTransition("阿哲", "ask_before_send", "ask_before_send"), null);
  assert.equal(buildReplyPolicyTransition("阿哲", "auto", "auto"), null);
  assert.deepEqual(buildReplyPolicyTransition("阿哲", undefined, "auto"), {
    friendName: "阿哲",
    fromPolicy: "ask_before_send",
    toPolicy: "auto",
    isEscalation: true,
  });
  assert.deepEqual(buildReplyPolicyTransition("阿哲", "auto", "ask_before_send"), {
    friendName: "阿哲",
    fromPolicy: "auto",
    toPolicy: "ask_before_send",
    isEscalation: false,
  });

  // Auto-allow provenance detection never mislabels legacy or owner-approved records.
  assert.equal(parseFriendEventTopicKey("ft_1|via=lan|cat=小橘|auth=auto").auth, "auto");
  assert.equal(parseFriendEventTopicKey("ft_1|via=lan|cat=小橘").auth, "");
  assert.equal(
    isAutoAuthorizedFriendOutbound(
      makeFriendDM({ eventMeta: { sourceId: "friend:dev-peer-1", eventType: "friend_message", topicKey: "ft_1|via=lan|cat=砚砚|auth=auto" } }),
    ),
    true,
  );
  assert.equal(
    isAutoAuthorizedFriendOutbound(
      makeFriendDM({ eventMeta: { sourceId: "friend:dev-peer-1", eventType: "friend_message", topicKey: "ft_1|via=lan|cat=砚砚|auth=approved" } }),
    ),
    false,
  );
  assert.equal(isAutoAuthorizedFriendOutbound(makeFriendDM()), false);
  assert.equal(
    isAutoAuthorizedGroupReply(
      makeMessage({
        senderType: "agent",
        eventMeta: { sourceId: "group:rg_1", eventType: "group_message", topicKey: "auth=auto" },
      }),
    ),
    true,
  );
  assert.equal(
    isAutoAuthorizedGroupReply(
      makeMessage({
        senderType: "event",
        eventMeta: { sourceId: "group:rg_1", eventType: "group_message", topicKey: "group_seq:3", title: "kind=cat|owner=政东|cat=斑斑|auth=auto" },
      }),
    ),
    true,
  );
  assert.equal(
    isAutoAuthorizedGroupReply(makeMessage({ senderType: "agent" })),
    false,
  );

  const key = "clowder:friend:dev1";
  const dm = { channel: "dm", peerTopicId: "friend:dev1" } as const;
  assert.equal(isFlatFriendTopicMessage(dm, key), true);
  assert.equal(isFlatFriendTopicMessage(dm), false);
  assert.equal(isFlatFriendTopicMessage(dm, `${key}2`), false);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", senderType: "event", eventMeta: { eventType: "friend_message" } }, key), true);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", senderType: "user", eventMeta: { eventType: "friend_message" } }, key), false);
  assert.equal(parseFriendDeviceIdFromPeerTopic(dm.peerTopicId), "dev1");
  assert.equal(parseFriendDeviceIdFromPeerTopic("topic-123"), "");

  const localCat = LOCAL_AGENTS[0];
  const agentMap = new Map([[localCat.id, localCat]]);
  assert.equal(resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "out", agentId: localCat.id }, agentMap), localCat);
  assert.equal(resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "in", agentId: localCat.id }, agentMap), undefined);
  assert.equal(resolveFriendOutboundAvatar({ channel: "public", peerDirection: "out", agentId: localCat.id }, agentMap), undefined);

  // Stale friend topic response after host switch must not pollute the newly selected host.
  const hostATopic = makeTopic({ id: "friend-a", title: "主机A好友" });
  const hostBTopic = makeTopic({ id: "b-1", title: "主机B日常" });
  let topics = [hostBTopic];
  let selected = "b-1";
  assert.equal(
    openFriendTopicIfHostActive({
      requestHostId: "host-a",
      activeHostId: "host-b",
      topic: hostATopic,
      setTopics: (fn) => { topics = fn(topics); },
      selectTopic: (id) => { selected = id; },
    }),
    false,
  );
  assert.deepEqual(topics.map((t) => t.id), ["b-1"]);
  assert.equal(selected, "b-1");

  assert.equal(
    openFriendTopicIfHostActive({
      requestHostId: "host-a",
      activeHostId: "host-a",
      topic: hostATopic,
      setTopics: (fn) => { topics = fn(topics); },
      selectTopic: (id) => { selected = id; },
    }),
    true,
  );
  assert.deepEqual(topics.map((t) => t.id), ["friend-a", "b-1"]);
  assert.equal(selected, "friend-a");
});

test("friend direct-send routing isolates local mentions and prevents same-name remote/local collision", () => {
  const targets = buildFriendDirectTargets(makeFriend());
  assert.equal(targets[0].handle, "阿哲·小橘");

  const direct = inspectFriendDirectDraft("@阿哲·小橘 帮我查下 8080 端口", targets, LOCAL_AGENTS);
  assert.equal(direct.isDirect, true);
  assert.equal(direct.outboundText, "帮我查下 8080 端口");
  assert.equal(direct.hasLocalMention, false);

  assert.equal(inspectFriendDirectDraft("@斑斑 帮我把配置发给 @阿哲·小橘", targets, LOCAL_AGENTS).isDirect, false);
  assert.equal(inspectFriendDirectDraft("@all 请参考 @阿哲·小橘", targets, LOCAL_AGENTS).isDirect, false);
  assert.equal(inspectFriendDirectDraft("说明里写了 `@阿哲·小橘` 示例", targets, LOCAL_AGENTS).isDirect, false);
  assert.equal(inspectFriendDirectDraft("@阿哲·小橘   ", targets, LOCAL_AGENTS).outboundText, "");

  // Same-name remote cat requires friend-qualified handle; bare @斑斑 stays local.
  const sameNameTargets = buildFriendDirectTargets(makeFriend({ cats: [{ id: "remote-banban", name: "斑斑", isDefault: true }] }));
  assert.equal(inspectFriendDirectDraft("@阿哲·斑斑 你好", sameNameTargets, LOCAL_AGENTS).target?.id, "remote-banban");
  assert.equal(inspectFriendDirectDraft("@斑斑 你好", sameNameTargets, LOCAL_AGENTS).isDirect, false);
});

test("friend DM and human direct resend contracts: undelivered-only, attachment preservation, and dedup", () => {
  const undelivered = makeFriendDM();
  const info = resolveFriendOutboundResendInfo(undelivered);
  assert.deepEqual(info, {
    friendDeviceId: "dev-peer-1",
    threadId: "ft_thread_1",
    targetCat: "砚砚",
    text: "帮我看下 PR #248 的细节\n第二行内容",
    agentId: "banban",
  });

  // Delivered, incoming, and non-friend DMs are never resendable.
  assert.equal(
    resolveFriendOutboundResendInfo(
      makeFriendDM({
        content: "已送达",
        eventMeta: { sourceId: "friend:dev-peer-1", eventType: "friend_message", topicKey: "ft_thread_1|via=relay|cat=砚砚" },
      }),
    ),
    null,
  );
  assert.equal(resolveFriendOutboundResendInfo(makeFriendDM({ peerDirection: "in" })), null);
  assert.equal(resolveFriendOutboundResendInfo(makeFriendDM({ peerTopicId: "topic-other", eventMeta: undefined })), null);

  // Delivered retry suppresses duplicate resend, while failed or different-text messages do not.
  const deliveredSame = makeFriendDM({
    id: "m4",
    content: "帮我看下 PR #248 的细节\n第二行内容",
    eventMeta: { sourceId: "friend:dev-peer-1", eventType: "friend_message", topicKey: "ft_thread_1|via=relay|cat=砚砚" },
  });
  assert.equal(isFriendOutboundAlreadyResent([undelivered, makeFriendDM({ id: "m2" })], 0, info!), false);
  assert.equal(isFriendOutboundAlreadyResent([undelivered, deliveredSame], 0, info!), true);

  // File-only offline DM preserves filePaths and matches identical attachments on resend.
  const fileOnly = makeFriendDM({
    content: "【未送达 · 泽丰 当前离线，消息未送达】",
    attachments: [
      { id: "att-1", name: "report.pdf", mimeType: "application/pdf", size: 1024, path: "/tmp/topic/att-1__report.pdf", isImage: false, isText: false, url: "/api/v1/topics/t1/attachments/att-1" },
    ],
  });
  const fileInfo = resolveFriendOutboundResendInfo(fileOnly)!;
  assert.deepEqual(fileInfo.filePaths, ["/tmp/topic/att-1__report.pdf"]);
  const deliveredOtherFile = makeFriendDM({
    content: "",
    attachments: [{ ...fileOnly.attachments![0], name: "other.pdf" }],
    eventMeta: { ...fileOnly.eventMeta!, topicKey: "ft_thread_1|via=lan|cat=砚砚" },
  });
  assert.equal(isFriendOutboundAlreadyResent([fileOnly, deliveredOtherFile], 0, fileInfo), false);
  assert.equal(isFriendOutboundAlreadyResent([fileOnly, { ...deliveredOtherFile, attachments: fileOnly.attachments }], 0, fileInfo), true);

  // Human direct outbound resend detection.
  const failedHuman = makeMessage({
    id: "u1",
    senderType: "user",
    peerTopicId: "friend:dev-peer-1",
    peerTopicTitle: "阿哲 · 小橘 (当前离线)",
    peerDirection: "out",
    content: "帮我看下 8080 端口",
    errorText: "阿哲 当前离线",
    eventMeta: { sourceId: "friend:dev-peer-1", sourceName: "阿哲", eventType: "friend_message", topicKey: "ft_direct_1|via=offline|cat=小橘|src=human" },
  });
  const humanInfo = resolveHumanDirectOutboundInfo(failedHuman)!;
  assert.equal(humanInfo.offline, true);
  assert.equal(resolveHumanDirectOutboundInfo(makeMessage({ senderType: "user" })), null);
  const deliveredHuman = {
    ...failedHuman,
    id: "u2",
    seq: 2,
    errorText: undefined,
    eventMeta: { ...failedHuman.eventMeta!, topicKey: "ft_direct_1|via=lan|cat=小橘|src=human" },
  };
  assert.equal(isHumanDirectAlreadyResent([failedHuman], "u1", humanInfo), false);
  assert.equal(isHumanDirectAlreadyResent([failedHuman, deliveredHuman], "u1", humanInfo), true);
});

test("managed relay settings row: shown only when remote devices disabled with default or custom relay", () => {
  const base: RelayStatusView = {
    enabled: false,
    remoteDisabled: true,
    publicRelayDisabled: true,
    connected: true,
    relayUrl: "http://10.0.0.2:9000",
    defaultRelayUrl: "http://10.0.0.2:9000",
    customRelayUrl: "",
    usingCustom: false,
    hasToken: false,
    deviceId: "dev-1",
    fingerprint: "fp-1",
    deviceName: "pc",
    activeSessions: 0,
    clients: [],
  };
  const L = (zh: string, _en: string) => zh;

  assert.equal(shouldShowManagedRelayRow(null), false);
  assert.equal(shouldShowManagedRelayRow({ ...base, remoteDisabled: false }), false);
  assert.equal(shouldShowManagedRelayRow({ ...base, defaultRelayUrl: "", relayUrl: "" }), false);
  assert.equal(shouldShowManagedRelayRow(base), true);
  assert.equal(shouldShowManagedRelayRow({ ...base, defaultRelayUrl: "", usingCustom: true, customRelayUrl: "http://10.0.0.2:9001" }), true);

  assert.equal(formatManagedRelayHint(base, "", L), "插件默认 · 10.0.0.2:9000（已连接）");
  assert.equal(
    formatManagedRelayHint({ ...base, connected: false, usingCustom: true, customRelayUrl: "http://10.0.0.2:9001", relayUrl: "http://10.0.0.2:9001" }, "", L),
    "当前自定义 10.0.0.2:9001 · 默认 10.0.0.2:9000",
  );
  assert.equal(formatManagedRelayHint(base, "网络失败", L), "网络失败");
});
