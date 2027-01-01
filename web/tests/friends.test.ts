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
import { buildGroupComposerAgents } from "../src/lib/groupMentions.ts";
import { classifyTimelineMessage } from "../src/lib/messagePresentation.ts";
import { buildVirtualDirectFriendGroup } from "../src/lib/sidebarCatGroups.ts";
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
  createFriendChatOpener,
  effectiveReplyPolicy,
  formatOpenFriendChatError,
  isFlatFriendTopicMessage,
  openFriendTopicIfHostActive,
  parseFriendDeviceIdFromPeerTopic,
  resolveFriendOutboundAvatar,
  resolveFriendThreadPeer,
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

test("P2P 1v1 direct chat reuses unified virtual direct-group model, composer mentions, and timeline speaker classification", () => {
  const friend = makeFriend({ replyPolicy: "auto", exposedCatIds: ["banban"] });
  const topic = makeTopic({ id: "t-p2p", title: "好友 · 阿哲", externalKey: "clowder:friend:dev-azhe" });
  const vg = buildVirtualDirectFriendGroup({
    topic,
    friend,
    myDeviceId: "dev-me",
    myName: "政东",
    localAgents: LOCAL_AGENTS,
    globalExposedCatIds: ["banban", "yanyan"],
  });
  assert.ok(vg);
  assert.equal(vg.isDirect, true);
  assert.equal(vg.wakePolicy, "friends");
  assert.deepEqual(vg.myCatIds, ["banban"]);
  const composerAgents = buildGroupComposerAgents(vg, "dev-me", LOCAL_AGENTS);
  assert.deepEqual(composerAgents.map((a) => a.name), ["斑斑", "阿哲/煤球", "阿哲/小橘"]);

  // Incoming friend_direct messages classify as group_human / group_cat (sharing GroupSpeakerRow).
  const peerHuman = makeMessage({
    senderType: "event",
    senderName: "阿哲",
    content: "晚上吃啥",
    eventMeta: { sourceId: "friend:dev-azhe", eventType: "friend_direct", title: "kind=human|owner=阿哲|dev=dev-azhe" },
  });
  const peerCat = makeMessage({
    senderType: "event",
    senderName: "阿哲 · 小橘",
    content: "推荐火锅",
    eventMeta: { sourceId: "friend:dev-azhe", eventType: "friend_direct", title: "kind=cat|owner=阿哲|cat=小橘|auth=auto|dev=dev-azhe" },
  });
  assert.equal(classifyTimelineMessage(peerHuman, { topicExternalKey: topic.externalKey, groupMembers: vg.members }).kind, "group_human");
  assert.equal(classifyTimelineMessage(peerCat, { topicExternalKey: topic.externalKey, groupMembers: vg.members }).kind, "group_cat");
  assert.equal(isAutoAuthorizedGroupReply(peerCat), true);

  // Delivered friend_direct user messages render cleanly without legacy outbound badges; offline ones expose resend.
  const deliveredDirect = makeMessage({
    senderType: "user",
    peerTopicId: "friend:dev-azhe",
    peerDirection: "out",
    content: "在吗",
    eventMeta: { sourceId: "friend:dev-azhe", sourceName: "阿哲", eventType: "friend_direct", topicKey: "|via=lan|cat=|src=human" },
  });
  assert.equal(resolveHumanDirectOutboundInfo(deliveredDirect), null);
  const offlineDirect = {
    ...deliveredDirect,
    errorText: "阿哲 当前离线",
    eventMeta: { ...deliveredDirect.eventMeta!, topicKey: "|via=offline|cat=|src=human" },
  };
  const offInfo = resolveHumanDirectOutboundInfo(offlineDirect);
  assert.equal(offInfo?.offline, true);
  assert.equal(offInfo?.isDirectChat, true);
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

  // P2P friend_direct preserves 【...】 text verbatim and distinguishes attachment-only resends.
  const bracketedOffline = makeMessage({
    id: "fd-b1",
    senderType: "user",
    peerTopicId: "friend:dev-peer-1",
    peerDirection: "out",
    content: "【会议纪要】",
    errorText: "阿哲 当前离线",
    eventMeta: { sourceId: "friend:dev-peer-1", sourceName: "阿哲", eventType: "friend_direct", topicKey: "|via=offline|cat=|src=human" },
  });
  assert.equal(resolveHumanDirectOutboundInfo(bracketedOffline)?.text, "【会议纪要】");
  const attA = { id: "a1", name: "A.png", mimeType: "image/png", size: 100, path: "/tmp/a.png", isImage: true, isText: false, url: "/a" };
  const attB = { ...attA, id: "b1", name: "B.png", size: 200 };
  const offlineImgA = makeMessage({
    id: "fd-img-1",
    senderType: "user",
    peerTopicId: "friend:dev-peer-1",
    peerDirection: "out",
    content: "",
    attachments: [attA],
    errorText: "阿哲 当前离线",
    eventMeta: { sourceId: "friend:dev-peer-1", sourceName: "阿哲", eventType: "friend_direct", topicKey: "|via=offline|cat=|src=human" },
  });
  const imgInfoA = resolveHumanDirectOutboundInfo(offlineImgA)!;
  const deliveredImgB = {
    ...offlineImgA,
    id: "fd-img-2",
    seq: 2,
    attachments: [attB],
    errorText: undefined,
    eventMeta: { ...offlineImgA.eventMeta!, topicKey: "|via=lan|cat=|src=human" },
  };
  assert.equal(isHumanDirectAlreadyResent([offlineImgA, deliveredImgB], "fd-img-1", imgInfoA), false);
  assert.equal(isHumanDirectAlreadyResent([offlineImgA, { ...deliveredImgB, attachments: [attA] }], "fd-img-1", imgInfoA), true);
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

test("resolveFriendThreadPeer and formatOpenFriendChatError handle normal, loading, removed, online, and offline states", () => {
  const felix = makeFriend({ deviceId: "dev-felix", name: "Felix", status: "relay" });
  const offlinePeer = makeFriend({ deviceId: "dev-off", name: "  ", deviceName: "Yuki-PC", status: "offline" });
  const threadTopic = makeTopic({ id: "t-ft", title: "PPT审阅", externalKey: "clowder:friend-thread:dev-felix:ft_1" });

  assert.deepEqual(resolveFriendThreadPeer(makeTopic({ id: "t-normal" }), [felix]), { kind: "none" });
  assert.deepEqual(resolveFriendThreadPeer(makeTopic({ id: "t-p2p", externalKey: "clowder:friend:dev-felix" }), [felix]), { kind: "none" });
  assert.deepEqual(resolveFriendThreadPeer(makeTopic({ id: "t-bad", externalKey: "clowder:friend-thread:nocolon" }), [felix]), { kind: "none" });
  assert.deepEqual(resolveFriendThreadPeer(threadTopic, null), { kind: "loading", deviceId: "dev-felix" });
  assert.deepEqual(resolveFriendThreadPeer(threadTopic, []), { kind: "removed", deviceId: "dev-felix" });

  const byArray = resolveFriendThreadPeer(threadTopic, [felix]);
  assert.equal(byArray.kind, "friend");
  if (byArray.kind === "friend") {
    assert.equal(byArray.name, "Felix");
    assert.equal(byArray.online, true);
  }
  const byMap = resolveFriendThreadPeer(
    makeTopic({ id: "t-off", externalKey: "clowder:friend-thread:dev-off:ft_2" }),
    new Map([[offlinePeer.deviceId, offlinePeer]]),
  );
  assert.equal(byMap.kind, "friend");
  if (byMap.kind === "friend") {
    assert.equal(byMap.name, "Yuki-PC");
    assert.equal(byMap.online, false);
  }

  const Lzh = (zh: string, _en: string) => zh;
  const Len = (_zh: string, en: string) => en;
  assert.equal(formatOpenFriendChatError(new Error("friend not found"), Lzh), "该好友已移除，无法打开对话");
  assert.equal(formatOpenFriendChatError(new Error("friend not found"), Len), "This friend was removed and can't be opened.");
  assert.equal(formatOpenFriendChatError(new Error("relay down"), Lzh), "relay down");
  assert.equal(formatOpenFriendChatError(null, Len), "Failed to open friend chat. Please try again.");
});

test("createFriendChatOpener dedupes same recipient, lets newer recipient/host supersede even across async onOpened, and suppresses stale errors", async () => {
  let activeHost = "host-a";
  const busyTrace: Array<string | null> = [];
  const opened: Array<{ topicId: string; hostId: string; sourceTopicId?: string }> = [];
  const errors: unknown[] = [];

  const pendingEnsure = new Map<string, { res: (tp: ReturnType<typeof makeTopic>) => void; rej: (err: Error) => void }>();
  let releaseFelixRefresh: (() => void) | null = null;
  const ensureCalls: string[] = [];

  const opener = createFriendChatOpener({
    ensureFriendTopic: (deviceId) => {
      ensureCalls.push(deviceId);
      if (deviceId === "dev-slow" || deviceId === "dev-slow-err") {
        return new Promise((res, rej) => { pendingEnsure.set(deviceId, { res, rej }); });
      }
      if (deviceId === "dev-err") {
        return Promise.reject(new Error("friend not found"));
      }
      return Promise.resolve(makeTopic({ id: `chat-${deviceId}`, externalKey: `clowder:friend:${deviceId}` }));
    },
    getActiveHostId: () => activeHost,
    onOpened: async (tp, reqHost, isCurrent, sourceTopicId) => {
      if (tp.id === "chat-dev-felix-refresh") {
        await new Promise<void>((r) => { releaseFelixRefresh = r; });
      }
      if (isCurrent()) opened.push({ topicId: tp.id, hostId: reqHost, sourceTopicId });
    },
    onError: (err) => { errors.push(err); },
    onBusyChange: (id) => { busyTrace.push(id); },
  });

  // 1. Same-recipient duplicate click is deduped while in flight, while keeping the latest sourceTopicId.
  const slowP = opener.open("dev-slow", "tp-src-felix");
  assert.equal(await opener.open("dev-slow", "tp-src-felix-2"), false);
  assert.deepEqual(ensureCalls, ["dev-slow"]);

  // 1b. Same-recipient dedupe resolves with the updated sourceTopicId when not superseded.
  pendingEnsure.get("dev-slow")!.res(makeTopic({ id: "chat-felix", externalKey: "clowder:friend:dev-slow" }));
  assert.equal(await slowP, true);
  assert.deepEqual(opened, [{ topicId: "chat-felix", hostId: "host-a", sourceTopicId: "tp-src-felix-2" }]);
  opened.length = 0;

  // 2. Selecting a DIFFERENT recipient supersedes Felix: Yuki opens with Yuki's sourceTopicId and late Felix is ignored.
  const slowP2 = opener.open("dev-slow", "tp-src-felix");
  assert.equal(await opener.open("dev-yuki", "tp-src-yuki"), true);
  assert.deepEqual(ensureCalls, ["dev-slow", "dev-slow", "dev-yuki"]);
  assert.deepEqual(opened, [{ topicId: "chat-dev-yuki", hostId: "host-a", sourceTopicId: "tp-src-yuki" }]);

  pendingEnsure.get("dev-slow")!.res(makeTopic({ id: "chat-stale-felix", externalKey: "clowder:friend:dev-slow" }));
  assert.equal(await slowP2, false);
  assert.deepEqual(opened, [{ topicId: "chat-dev-yuki", hostId: "host-a", sourceTopicId: "tp-src-yuki" }]);

  // 3. Stale rejection from superseded recipient does not surface an error.
  const slowErrP = opener.open("dev-slow-err");
  assert.equal(await opener.open("dev-yuki"), true);
  pendingEnsure.get("dev-slow-err")!.rej(new Error("stale timeout"));
  assert.equal(await slowErrP, false);
  assert.equal(errors.length, 0);

  // 4. Async onOpened refresh check: if Yuki supersedes Felix mid-refresh, Felix never hijacks navigation.
  const felixRefreshP = opener.open("dev-felix-refresh", "tp-src-felix2");
  await Promise.resolve();
  assert.equal(await opener.open("dev-yuki2"), true);
  releaseFelixRefresh!();
  assert.equal(await felixRefreshP, false);
  assert.deepEqual(
    opened.map((o) => o.topicId),
    ["chat-dev-yuki", "chat-dev-yuki", "chat-dev-yuki2"],
  );

  // 5. Switching hosts unblocks calls on new host and drops stale host results/errors.
  const hostASlowP = opener.open("dev-slow");
  activeHost = "host-b";
  assert.equal(await opener.open("dev-b"), true);
  assert.deepEqual(opened.at(-1), { topicId: "chat-dev-b", hostId: "host-b", sourceTopicId: undefined });
  pendingEnsure.get("dev-slow")!.res(makeTopic({ id: "chat-stale-host-a", externalKey: "clowder:friend:dev-slow" }));
  assert.equal(await hostASlowP, false);
  assert.deepEqual(opened.at(-1), { topicId: "chat-dev-b", hostId: "host-b", sourceTopicId: undefined });

  // 6. Active-host error surfaces once; error after reset is suppressed.
  assert.equal(await opener.open("dev-err"), false);
  assert.equal(errors.length, 1);

  const lateErrP = opener.open("dev-slow-err");
  opener.reset();
  pendingEnsure.get("dev-slow-err")!.rej(new Error("stale after reset"));
  assert.equal(await lateErrP, false);
  assert.equal(errors.length, 1);
  assert.equal(busyTrace.at(-1), null);
});
