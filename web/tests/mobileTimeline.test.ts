import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CatGroupMember, CatGroupView } from "../src/lib/api/groups.ts";
import type { Message } from "../src/lib/api.ts";
import { buildGroupTimelineMentionAgents } from "../src/lib/groupMentions.ts";
import type { TimelineItem } from "../src/lib/messagePresentation.ts";
import {
  annotateMobileTimelineItems,
  buildMobileQuoteDraft,
  formatMobileDividerTime,
  shouldIgnoreBubbleTap,
} from "../src/lib/mobileTimeline.ts";
import { makeAgent, makeMessage, makeTopic, withViteSSR } from "./_helpers.ts";

function groupHumanMsg(
  id: string,
  seq: number,
  createdAt: string,
  dev: string,
  owner: string,
  content: string,
) {
  return makeMessage({
    id,
    seq,
    createdAt,
    senderType: "event",
    senderName: owner,
    content,
    eventMeta: {
      eventType: "group_message",
      title: `kind=human|dev=${dev}|owner=${owner}`,
    },
  });
}

function groupCatMsg(
  id: string,
  seq: number,
  createdAt: string,
  dev: string,
  owner: string,
  cat: string,
  content: string,
) {
  return makeMessage({
    id,
    seq,
    createdAt,
    senderType: "event",
    senderName: cat,
    content,
    eventMeta: {
      eventType: "group_message",
      title: `kind=cat|dev=${dev}|owner=${owner}|cat=${cat}`,
    },
  });
}

test("formatMobileDividerTime formats today, yesterday, same-year, earlier-year, and invalid values", () => {
  const now = new Date(2026, 11, 27, 23, 30, 0);
  const today = new Date(2026, 11, 27, 23, 14, 0).toISOString();
  const yesterday = new Date(2026, 11, 26, 9, 5, 0).toISOString();
  const sameYear = new Date(2026, 10, 8, 14, 20, 0).toISOString();
  const lastYear = new Date(2025, 0, 3, 8, 0, 0).toISOString();

  assert.equal(formatMobileDividerTime(today, "zh", now), "23:14");
  assert.equal(formatMobileDividerTime(yesterday, "zh", now), "昨天 09:05");
  assert.equal(formatMobileDividerTime(yesterday, "en", now), "Yesterday 09:05");
  assert.equal(formatMobileDividerTime(sameYear, "zh", now), "11/8 14:20");
  assert.equal(formatMobileDividerTime(lastYear, "zh", now), "2025/1/3 08:00");
  assert.equal(formatMobileDividerTime("", "zh", now), "");
  assert.equal(formatMobileDividerTime("not-a-date", "zh", now), "");
});

test("annotateMobileTimelineItems inserts 5-minute/day dividers and merges consecutive human bubbles", () => {
  const now = new Date(2026, 11, 27, 23, 30, 0);
  const t = (day: number, hh: number, mm: number, ss = 0) =>
    new Date(2026, 11, day, hh, mm, ss).toISOString();

  const items: TimelineItem[] = [
    { kind: "message", message: makeMessage({ id: "u1", seq: 1, senderType: "user", createdAt: t(26, 23, 59, 0), content: "跨天前" }) },
    // Only 2 min later, but calendar day rolled over -> must emit new divider and NOT merge.
    { kind: "message", message: makeMessage({ id: "u2", seq: 2, senderType: "user", createdAt: t(27, 0, 1, 0), content: "跨天后" }) },
    // 4m59s later -> same cluster, no divider.
    { kind: "message", message: makeMessage({ id: "u3", seq: 3, senderType: "user", createdAt: t(27, 0, 5, 59), content: "紧跟着补一句" }) },
    // Exact 5m00s after last divider (00:01 -> 00:06) -> new divider, breaks cluster.
    { kind: "message", message: groupHumanMsg("p1", 4, t(27, 0, 6, 0), "dev-c", "chenkehao", "第一句") },
    { kind: "message", message: groupHumanMsg("p2", 5, t(27, 0, 6, 20), "dev-c", "chenkehao", "第二句") },
    { kind: "message", message: groupHumanMsg("p3", 6, t(27, 0, 6, 40), "dev-c", "chenkehao", "第三句") },
    // Different human speaker starts a fresh single header.
    { kind: "message", message: groupHumanMsg("p4", 7, t(27, 0, 7, 0), "dev-l", "Landy", "我也来了") },
    // Same speaker again after 6 min gap -> new divider and header restored.
    { kind: "message", message: groupHumanMsg("p5", 8, t(27, 0, 13, 0), "dev-l", "Landy", "隔了六分钟") },
  ];

  const out = annotateMobileTimelineItems(items, { locale: "zh" }, now);
  assert.equal(out[0].dividerTime, "昨天 23:59");
  assert.equal(out[0].groupPosition, "single");

  assert.equal(out[1].dividerTime, "00:01");
  assert.equal(out[1].groupPosition, "first");
  assert.equal(out[1].tightFollow, false);

  assert.equal(out[2].dividerTime, "");
  assert.equal(out[2].groupPosition, "last");
  assert.equal(out[2].tightFollow, true);

  assert.equal(out[3].dividerTime, "00:06");
  assert.equal(out[3].groupPosition, "first");
  assert.equal(out[3].showSenderHeader, true);
  assert.equal(out[3].tightFollow, false);

  assert.equal(out[4].dividerTime, "");
  assert.equal(out[4].groupPosition, "middle");
  assert.equal(out[4].showSenderHeader, false);
  assert.equal(out[4].tightFollow, true);

  assert.equal(out[5].dividerTime, "");
  assert.equal(out[5].groupPosition, "last");
  assert.equal(out[5].showSenderHeader, false);
  assert.equal(out[5].tightFollow, true);

  assert.equal(out[6].dividerTime, "");
  assert.equal(out[6].groupPosition, "single");
  assert.equal(out[6].showSenderHeader, true);

  assert.equal(out[7].dividerTime, "00:13");
  assert.equal(out[7].groupPosition, "single");
  assert.equal(out[7].showSenderHeader, true);
});

test("buildMobileQuoteDraft and shouldIgnoreBubbleTap enforce selection and interactive child guards", () => {
  assert.equal(buildMobileQuoteDraft("chenkehao", "  什么  手机群聊\n看不了图片? ", "zh"), "> chenkehao：什么 手机群聊 看不了图片?\n");
  assert.equal(buildMobileQuoteDraft("Me", "hello world", "en"), "> Me: hello world\n");
  assert.equal(buildMobileQuoteDraft("Me", "   ", "zh"), "");

  const longText = "a".repeat(60);
  const quoted = buildMobileQuoteDraft("我", longText, "zh");
  assert.equal(quoted, `> 我：${"a".repeat(40)}…\n`);

  assert.equal(shouldIgnoreBubbleTap(null, "selected words"), true);
  assert.equal(shouldIgnoreBubbleTap({ closest: (sel: string) => (sel.includes("a") ? {} : null) } as unknown as EventTarget, ""), true);
  assert.equal(shouldIgnoreBubbleTap({ closest: () => null } as unknown as EventTarget, ""), false);
});

test("MobileTimelineView renders Scheme A silent bubbles, merged peer headers, popovers, and cat footer", async () => {
  await withViteSSR(async (vite) => {
    const { MobileTimelineView } = (await vite.ssrLoadModule("/src/components/mobile/MobileTimelineView.tsx")) as typeof import("../src/components/mobile/MobileTimelineView.tsx");
    const { MobileDmGroupRow, MobileMessageItem } = (await vite.ssrLoadModule("/src/components/mobile/MobileMessageItem.tsx")) as typeof import("../src/components/mobile/MobileMessageItem.tsx");
    const { TimelineDmGroupRow } = (await vite.ssrLoadModule("/src/components/ChatTimelineDmGroup.tsx")) as typeof import("../src/components/ChatTimelineDmGroup.tsx");
    const { ChatTimelineProvider } = (await vite.ssrLoadModule("/src/components/ChatTimelineContext.tsx")) as typeof import("../src/components/ChatTimelineContext.tsx");
    const now = new Date();
    const atMin = (offsetMin: number) => new Date(now.getTime() + offsetMin * 60_000).toISOString();

    const catAgent = makeAgent({ id: "banban", name: "banban", displayName: "斑斑" });
    const agentById = new Map([[catAgent.id, catAgent]]);
    const groupMembers: CatGroupMember[] = [
      { deviceId: "dev-c", displayName: "chenkehao", cats: [] },
      { deviceId: "dev-l", displayName: "Landy", cats: [{ id: "salt", name: "海盐", color: "#5887c8" }] },
    ];
    const selfMsg = makeMessage({ id: "u1", seq: 1, senderType: "user", createdAt: atMin(-12), content: "确实" });
    const peerMsg1 = groupHumanMsg("p1", 2, atMin(-2), "dev-c", "chenkehao", "什么 手机群聊 居然看不了图片?");
    const peerMsg2 = groupHumanMsg("p2", 3, atMin(-2), "dev-c", "chenkehao", "我又再提PR了");
    const agentMsg = makeMessage({
      id: "a1",
      seq: 4,
      senderType: "agent",
      agentId: "banban",
      createdAt: atMin(-2),
      content: "我看了一眼，群聊图片走本地路径。",
      usage: { inputTokens: 1200, outputTokens: 80 },
    });
    const remoteCatMsg = groupCatMsg("c1", 5, atMin(-1), "dev-l", "Landy", "海盐", "桌面端这边正常。");

    const timelineItems: TimelineItem[] = [
      { kind: "message", message: selfMsg },
      { kind: "message", message: peerMsg1 },
      { kind: "message", message: peerMsg2 },
      { kind: "message", message: agentMsg },
      { kind: "message", message: remoteCatMsg },
    ];

    const html = renderToStaticMarkup(
      React.createElement(MobileTimelineView, {
        activeHost: { deviceId: "mac", deviceName: "MacMini", online: true, statusKnown: true } as never,
        activeTopic: makeTopic({ id: "tp-g", title: "好友群" }),
        agents: [catAgent],
        groupMembers,
        harnesses: [],
        agentById,
        worksById: new Map(),
        agentRuntimeMetaById: new Map(),
        activeAgentStates: {},
        topicApprovals: {},
        timelineItems,
        hasLoadedContent: true,
        hostConnecting: false,
        hostConfirmedOffline: false,
        hostLoadError: "",
        messagesLoading: false,
        hasMoreMessages: false,
        loadingOlder: false,
        showJumpToBottom: false,
        hasUnreadBelow: false,
        composerFocused: false,
        effectiveActiveAgents: [],
        recentResponderId: "",
        isWorking: false,
        topicQueue: null,
        externalFillRequest: null,
        timelineRef: { current: null },
        timelineInnerRef: () => {},
        topSentinelRef: { current: null },
        L: (zh: string) => zh,
        onScroll: () => {},
        onJumpToBottom: () => {},
        onLoadOlder: () => {},
        onOpenDevices: () => {},
        onOpenNewTopic: () => {},
        onRetryConnection: () => {},
        onSelectTopic: () => {},
        onResolveApproval: async () => {},
        onOpenFile: () => {},
        onFillComposer: () => {},
        onOpenLightbox: () => {},
        onToast: () => {},
        onChangeAgentEfforts: async () => {},
        onQueueChange: () => {},
        onSend: async () => ({ queued: false }),
        onCancel: async () => {},
        onComposerFocusChange: () => {},
      }),
    );

    // 1. Centered time dividers appear only at time boundaries (u1 at -12m, p1 at -2m => 2).
    assert.equal((html.match(/class="m-time-divider"/g) ?? []).length, 2);

    // 2. Resting state removes permanent user footers, head action buttons, and popovers.
    assert.equal(html.includes("m-msg-user-foot"), false);
    assert.equal(html.includes("m-msg-head-btn"), false);
    assert.equal(html.includes("m-msg-popover"), false);

    // 3. Consecutive chenkehao bubbles render 1 merged sender header and tight-follow second row.
    assert.equal((html.match(/class="m-peer-head"/g) ?? []).length, 1);
    assert.equal((html.match(/is-tight-follow/g) ?? []).length, 1);
    assert.equal(html.includes("is-group-first"), true);
    assert.equal(html.includes("is-group-last"), true);

    // 4. Both local agent and remote group cat render quiet bottom action footers + swipe-time labels.
    assert.equal((html.match(/class="m-msg-cat-footer"/g) ?? []).length, 2);
    assert.equal((html.match(/m-swipe-time/g) ?? []).length, 5);

    // 5. Open floating popover for self bubble exposes Copy / Edit / Quote + exact time; peer bubble exposes Copy / Mention / Quote.
    const baseItemProps = {
      isLead: false,
      topicId: "tp-g",
      groupMembers,
      agents: [catAgent],
      agentById,
      isActionOpen: true,
      onResolveApproval: async () => {},
      onOpenFile: () => {},
      onFillComposer: () => {},
      onOpenLightbox: () => {},
      onToast: () => {},
    };
    const selfPopHtml = renderToStaticMarkup(React.createElement(MobileMessageItem, { ...baseItemProps, msg: selfMsg }));
    assert.match(selfPopHtml, /role="menu"/);
    assert.match(selfPopHtml, /复制|Copy/);
    assert.match(selfPopHtml, /重编|Edit/);
    assert.match(selfPopHtml, /引用|Quote/);
    assert.match(selfPopHtml, /m-msg-pop-time/);

    const peerPopHtml = renderToStaticMarkup(React.createElement(MobileMessageItem, { ...baseItemProps, msg: peerMsg1 }));
    assert.match(peerPopHtml, /role="menu"/);
    assert.match(peerPopHtml, /点名|Mention/);
    assert.match(peerPopHtml, /引用|Quote/);
    assert.equal(peerPopHtml.includes("重编"), false);

    // 6. Friend relay and non-switchable device DM chips render as static spans (never fake topic-jump buttons),
    // while local cross-topic DM chips stay clickable buttons on both desktop and mobile.
    const friendDm = makeMessage({
      id: "dm-friend",
      channel: "dm",
      senderType: "agent",
      agentId: "banban",
      peerTopicId: "friend:dev-peer",
      peerTopicTitle: "久梦未觉 · 斑斑 (腾讯云中继 · 40ms)",
      peerDirection: "out",
      content: "帮我看一眼",
      eventMeta: { sourceId: "friend:dev-peer", eventType: "friend_message", topicKey: "ft_1|via=relay" },
    });
    const deviceDm = makeMessage({
      id: "dm-device",
      channel: "dm",
      senderType: "agent",
      agentId: "banban",
      peerTopicId: "device:dev-win",
      peerTopicTitle: "Windows 主机",
      peerDirection: "out",
      content: "跑一下测试",
      eventMeta: { sourceId: "device:dev-win", eventType: "device_message" },
    });
    const localDm = makeMessage({
      id: "dm-local",
      channel: "dm",
      senderType: "agent",
      agentId: "banban",
      peerTopicId: "tp-other",
      peerTopicTitle: "关联工作话题",
      peerDirection: "out",
      content: "同步一下结论",
    });

    const mobileDmHtml = renderToStaticMarkup(
      React.createElement(MobileDmGroupRow, {
        messages: [friendDm, deviceDm, localDm],
        topicId: "tp-g",
        agents: [catAgent],
        agentById,
        onOpenFile: () => {},
        onOpenLightbox: () => {},
        onFillComposer: () => {},
        onSelectTopic: () => {},
      }),
    );
    assert.match(mobileDmHtml, /<span class="m-dm-peer-btn"[^>]*>久梦未觉 · 斑斑 \(腾讯云中继 · 40ms\)<\/span>/);
    assert.match(mobileDmHtml, /<span class="m-dm-peer-btn is-device">/);
    assert.match(mobileDmHtml, /<button type="button" class="m-dm-peer-btn">关联工作话题<\/button>/);
    assert.equal(mobileDmHtml.includes("打开与"), false);

    const desktopProps = {
      actions: {
        onToggleBody: () => {},
        onOpenFile: () => {},
        onFillComposer: () => {},
        onSendFromVisual: () => {},
        onCopyContent: () => {},
        onCopyUserMessage: () => {},
        onReuseUserMessage: () => {},
        onJumpToMessage: () => {},
        onOpenWork: () => {},
        onOpenLightbox: () => {},
        onSelectTopic: () => {},
      },
      env: {
        topicId: "tp-g",
        replyFoldMode: "none",
        agents: [catAgent],
        mentionAgents: [catAgent],
        agentMap: agentById,
        works: [],
        worksById: new Map(),
        canQuoteMessage: false,
        canMentionGroupMember: false,
        canResolveApproval: false,
        canRequestLogin: false,
        canSpawnFromMessage: false,
        canSelectTopic: true,
        canTightenFriendPolicy: false,
        canTightenGroupWakePolicy: false,
        canOpenGroupSafetySettings: false,
      },
    };
    const desktopDmHtml = renderToStaticMarkup(
      React.createElement(
        ChatTimelineProvider,
        desktopProps,
        React.createElement(TimelineDmGroupRow, {
          groupId: "g-dm",
          messages: [friendDm, localDm],
          highlightedDmId: null,
        }),
      ),
    );
    assert.match(desktopDmHtml, /<span class="dm-peer-topic"[^>]*>久梦未觉 · 斑斑 \(腾讯云中继 · 40ms\)<\/span>/);
    assert.match(desktopDmHtml, /<button type="button" class="dm-peer-topic"[^>]*>关联工作话题<\/button>/);
    assert.equal(desktopDmHtml.includes("打开与"), false);

    // Desktop group rows: avatar and name @mention people and cats alike; cats out of reach say why instead.
    const { TimelineMessageRow } = (await vite.ssrLoadModule("/src/components/ChatTimelineRow.tsx")) as typeof import("../src/components/ChatTimelineRow.tsx");
    const speakerTitles = (message: Message, overrides: Partial<CatGroupView> | null) => {
      const activeGroup = overrides && ({ myCatIds: ["banban"], members: groupMembers, ...overrides } as CatGroupView);
      const env = {
        ...desktopProps.env,
        activeGroup,
        groupMembers: activeGroup?.members,
        myDeviceId: "dev-me",
        mentionAgents: activeGroup ? buildGroupTimelineMentionAgents(activeGroup, "dev-me", [catAgent]) : [catAgent],
        canMentionGroupMember: true,
      };
      const row = React.createElement(TimelineMessageRow, {
        message, isLead: false, isHighlighted: false, isCopied: false, searchHit: false,
      });
      const rowHtml = renderToStaticMarkup(React.createElement(ChatTimelineProvider, { ...desktopProps, env }, row));
      return [...rowHtml.matchAll(/<(?:button type="button"|span) class="msg-(?:speaker-avatar|sender)[^"]*" title="([^"]+)"/g)].map((hit) => hit[1]);
    };
    const myCliMsg = groupCatMsg("c2", 6, atMin(-1), "dev-me", "我", "斑斑", "用命令发到群里。");
    const withMe = (cats: CatGroupMember["cats"]) => [...groupMembers, { deviceId: "dev-me", displayName: "我", cats }];
    const mentionCases: [string, Message, Partial<CatGroupView> | null, string][] = [
      ["peer human", peerMsg1, {}, "点击 @chenkehao"],
      ["peer cat", remoteCatMsg, {}, "点击 @Landy/海盐"],
      ["my cat", agentMsg, {}, "点击 @斑斑"],
      ["my cat via CLI send", myCliMsg, { members: withMe([{ id: "banban", name: "斑斑" }]) }, "点击 @斑斑"],
      ["my cat via CLI send, since removed", myCliMsg, { members: withMe([]), myCatIds: [] }, "这只猫不在群聊内"],
      ["peer cat in 1:1", remoteCatMsg, { isDirect: true }, "点击 @Landy/海盐"],
      ["peer human in 1:1", peerMsg1, { isDirect: true }, ""],
      ["peer cat that left", remoteCatMsg, { members: groupMembers.slice(0, 1) }, "这只猫不在群聊内"],
      ["my cat that left", agentMsg, { myCatIds: [] }, "这只猫不在群聊内"],
      ["my cat closed in 1:1", agentMsg, { myCatIds: [], isDirect: true }, "这只猫不在对话内"],
      ["cat in a work topic", agentMsg, null, ""],
    ];
    for (const [label, message, overrides, title] of mentionCases) {
      assert.deepEqual(speakerTitles(message, overrides), title ? [title, title] : [], label);
    }

    // Offline 1v1 P2P direct user message must surface errorText + red "!" + resend action on mobile.
    const { MobileUserMessage } = (await vite.ssrLoadModule("/src/components/mobile/MobileUserMessage.tsx")) as {
      MobileUserMessage: React.ComponentType<Record<string, unknown>>;
    };
    const offlineMsg = makeMessage({
      id: "m-offline-direct",
      topicId: "tp-friend",
      seq: 3,
      senderType: "user",
      peerTopicId: "friend:peer-b",
      peerDirection: "out",
      content: "Review message",
      eventMeta: { sourceId: "friend:peer-b", sourceName: "B", eventType: "friend_direct", topicKey: "|via=offline|cat=|src=human" },
      errorText: "B 当前离线，消息未送达",
    });
    const offlineHtml = renderToStaticMarkup(
      React.createElement(MobileUserMessage, {
        msg: offlineMsg,
        topicId: "tp-friend",
        agents: [],
        copied: false,
        workPreview: null,
        openWork: () => {},
        onOpenFile: () => {},
        onFillComposer: () => {},
        onOpenLightbox: () => {},
        onCopyText: () => {},
        onCopyUserMsg: () => {},
        orderedMessages: [offlineMsg],
      }),
    );
    assert.ok(offlineHtml.includes("msg-send-fail-btn"));
    assert.ok(offlineHtml.includes("B 当前离线，消息未送达"));
    assert.ok(offlineHtml.includes("m-direct-resend-btn"));
  });
});
