import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, CatGroupMember, CatGroupView, Message } from "../src/lib/api.ts";
import {
  clampContextMenuPosition,
  closeContextMenu,
  getContextMenuState,
  isTextInputType,
  normalizeContextMenuEntries,
  notifyExternalContextMenuOpened,
  openContextMenu,
  openContextMenuFromEvent,
  resolveContextMenuKeyEvent,
  resolveFallbackContextMenuDecision,
  shouldAllowNativeContextMenu,
  subscribeExternalContextMenuClose,
  type ContextMenuEntry,
} from "../src/lib/contextMenu.ts";
import { buildMessageContextMenuItems } from "../src/lib/messageContextMenu.ts";
import { buildWorkContextMenuItems } from "../src/lib/works.ts";

const noop = () => {};

function itemIds(entries: readonly ContextMenuEntry[]): string[] {
  return entries.filter((e) => e.kind === "item").map((e) => e.id);
}

test("normalizeContextMenuEntries trims stray separators and collapses separator-only lists", () => {
  assert.deepEqual(normalizeContextMenuEntries([{ kind: "separator" }, { kind: "separator" }]), []);

  const normalized = normalizeContextMenuEntries([
    { kind: "separator" },
    { kind: "item", id: "a", label: "A", onSelect: noop },
    { kind: "separator" },
    { kind: "separator" },
    { kind: "item", id: "b", label: "B", onSelect: noop },
    { kind: "separator" },
  ]);
  assert.deepEqual(
    normalized.map((e) => (e.kind === "item" ? e.id : e.kind)),
    ["a", "separator", "b"],
  );
});

test("shouldAllowNativeContextMenu only allows Alt+Shift escape", () => {
  assert.equal(shouldAllowNativeContextMenu({ altKey: false, shiftKey: false }), false);
  assert.equal(shouldAllowNativeContextMenu({ altKey: false, shiftKey: true }), false);
  assert.equal(shouldAllowNativeContextMenu({ altKey: true, shiftKey: false }), false);
  assert.equal(shouldAllowNativeContextMenu({ altKey: true, shiftKey: true }), true);
});

test("isTextInputType distinguishes editable text inputs from buttons/checkboxes", () => {
  for (const t of ["text", "search", "email", "url", "password", "number", "", null, undefined]) {
    assert.equal(isTextInputType(t), true, `expected editable: ${String(t)}`);
  }
  for (const t of ["checkbox", "radio", "button", "submit", "file", "range", "color"]) {
    assert.equal(isTextInputType(t), false, `expected non-editable: ${t}`);
  }
});

test("resolveFallbackContextMenuDecision routes editable, link, selection, and blank chrome", () => {
  assert.deepEqual(
    resolveFallbackContextMenuDecision({
      editable: {
        tagName: "INPUT",
        inputType: "text",
        readOnly: false,
        disabled: false,
        hasSelection: true,
        hasValue: true,
      },
      selectedText: "",
    }),
    { kind: "editable", canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
  );

  assert.deepEqual(
    resolveFallbackContextMenuDecision({
      editable: {
        tagName: "TEXTAREA",
        readOnly: true,
        disabled: false,
        hasSelection: true,
        hasValue: true,
      },
      selectedText: "",
    }),
    { kind: "editable", canCut: false, canCopy: true, canPaste: false, canSelectAll: true },
  );

  assert.deepEqual(
    resolveFallbackContextMenuDecision({
      editable: {
        tagName: "INPUT",
        inputType: "checkbox",
        readOnly: false,
        disabled: false,
        hasSelection: false,
        hasValue: false,
      },
      selectedText: "  hello world  ",
    }),
    { kind: "selection", text: "  hello world  " },
  );

  assert.deepEqual(
    resolveFallbackContextMenuDecision({
      editable: null,
      linkUrl: "https://example.com/docs",
      selectedText: "docs",
    }),
    { kind: "link", url: "https://example.com/docs", selectedText: "docs" },
  );

  assert.deepEqual(
    resolveFallbackContextMenuDecision({ editable: null, selectedText: "   \n  " }),
    { kind: "suppress" },
  );
});

test("resolveContextMenuKeyEvent activates focused menu item on Enter and swallows Enter when unfocused", () => {
  const mkEvent = (key: string, mods?: { ctrlKey?: boolean; metaKey?: boolean }) => ({
    key,
    ...mods,
    prevented: false,
    stopped: false,
    immediateStopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    stopImmediatePropagation() {
      this.immediateStopped = true;
    },
  });

  const enterFocused = mkEvent("Enter");
  assert.deepEqual(resolveContextMenuKeyEvent(enterFocused, true), { kind: "activate-focused" });
  assert.equal(enterFocused.prevented && enterFocused.stopped && enterFocused.immediateStopped, true);

  const enterUnfocused = mkEvent("Enter");
  assert.deepEqual(resolveContextMenuKeyEvent(enterUnfocused, false), { kind: "swallow" });
  assert.equal(enterUnfocused.prevented && enterUnfocused.stopped && enterUnfocused.immediateStopped, true);

  const cmdC = mkEvent("c", { metaKey: true });
  assert.equal(resolveContextMenuKeyEvent(cmdC, false), null);
  assert.equal(cmdC.prevented, false);
});

test("clampContextMenuPosition keeps menus inside viewport margins", () => {
  const vp = { width: 1000, height: 700 };
  const sz = { width: 200, height: 180 };
  assert.deepEqual(clampContextMenuPosition(950, 650, sz, vp), { left: 792, top: 512 });
  assert.deepEqual(clampContextMenuPosition(-20, 2, sz, vp), { left: 8, top: 8 });
  assert.deepEqual(clampContextMenuPosition(120, 240, sz, vp), { left: 120, top: 240 });
});

test("context menu store enforces single-active mutual exclusion and Alt+Shift bypass", () => {
  closeContextMenu();
  let externalA = 0;
  let externalB = 0;
  const closeA = () => {
    externalA += 1;
  };
  const closeB = () => {
    externalB += 1;
  };
  const unsubA = subscribeExternalContextMenuClose(closeA);
  const unsubB = subscribeExternalContextMenuClose(closeB);
  try {
    const opened = openContextMenu({
      x: 50,
      y: 60,
      items: [{ kind: "item", id: "x", label: "X", onSelect: noop }],
    });
    assert.equal(opened, true);
    assert.equal(externalA, 1);
    assert.equal(externalB, 1);
    assert.equal(getContextMenuState()?.items.length, 1);

    // Specialized external menu A opening closes global menu and sibling B, but not itself.
    notifyExternalContextMenuOpened(closeA);
    assert.equal(getContextMenuState(), null);
    assert.equal(externalA, 1);
    assert.equal(externalB, 2);

    // Alt+Shift+Right-Click leaves event un-prevented so native browser menu opens.
    let prevented = false;
    let stopped = false;
    const okBypass = openContextMenuFromEvent(
      {
        clientX: 10,
        clientY: 20,
        altKey: true,
        shiftKey: true,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      },
      [{ kind: "item", id: "y", label: "Y", onSelect: noop }],
    );
    assert.equal(okBypass, false);
    assert.equal(prevented, false);
    assert.equal(stopped, false);
    assert.equal(getContextMenuState(), null);
  } finally {
    unsubA();
    unsubB();
    closeContextMenu();
  }
});

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: "m1",
    topicId: "t1",
    seq: 1,
    channel: "public",
    senderType: "user",
    senderName: "Alice",
    content: "hello",
    status: "done",
    createdAt: "2026-12-29T00:00:00Z",
    ...overrides,
  };
}

function makeAgent(id: string, name: string, displayName = name): Agent {
  return {
    id,
    name,
    displayName,
    customName: true,
    avatar: "",
    color: "#2383e2",
    adapter: "claude",
    accountId: "",
    model: "",
    reasoningEffort: "",
    profile: {
      summary: "",
      strengths: "",
      cautions: "",
      personality: "",
      moments: "",
      autoUpdate: false,
      sources: [],
    },
    available: true,
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}

test("buildMessageContextMenuItems covers Cat Group human/cat messages, exact cat disambiguation, selection quote, and work topic messages", () => {
  const members: CatGroupMember[] = [
    {
      deviceId: "dev-me",
      displayName: "政东",
      cats: [],
      joinedAt: "",
      online: true,
    },
    {
      deviceId: "dev-peer",
      displayName: "小王",
      cats: [
        { id: "c-luo", name: "罗小黑", avatar: "", color: "#000", adapter: "claude" },
        { id: "c-hei", name: "小黑", avatar: "", color: "#000", adapter: "claude" },
      ],
      joinedAt: "",
      online: true,
    },
  ];
  const group: CatGroupView = {
    id: "g1",
    name: "测试猫群",
    topicId: "t1",
    myCatIds: [],
    members,
    wakePolicy: "confirm",
    createdAt: "",
    updatedAt: "",
  };
  const luoCatAgent = makeAgent("group-cat:dev-peer:c-luo", "小王/罗小黑", "小王 · 罗小黑");
  const heiCatAgent = makeAgent("group-cat:dev-peer:c-hei", "小王/小黑", "小王 · 小黑");
  const localCatAgent = makeAgent("antigravity", "斑斑", "斑斑");
  const agentMap = new Map([[localCatAgent.id, localCatAgent]]);

  // 1. Group human message with text selection: selection actions first, then quote/copy/@peer/spawn.
  const groupHumanMsg = makeMessage({
    senderType: "event",
    senderName: "小王",
    content: "晚上一起测试群聊右键引用吧",
    eventMeta: {
      sourceId: "group",
      eventType: "group_message",
      title: "kind=human|dev=dev-peer|owner=小王",
    },
  });
  let quotedText = "";
  let mentioned = "";
  const groupHumanItems = buildMessageContextMenuItems({
    message: groupHumanMsg,
    topicExternalKey: "clowder:group:g1",
    locale: "zh-CN",
    agentMap,
    mentionAgents: [luoCatAgent, heiCatAgent],
    groupMembers: members,
    activeGroup: group,
    myDeviceId: "dev-me",
    isOptimistic: false,
    selectedText: "群聊右键引用",
    actions: {
      onCopySelectedText: noop,
      onQuoteSelectedText: (txt) => {
        quotedText = txt;
      },
      onQuoteMessage: noop,
      onCopyContent: noop,
      onMention: (h) => {
        mentioned = h;
      },
      onSpawnFromMessage: noop,
    },
  });
  assert.deepEqual(itemIds(groupHumanItems), [
    "msg-quote-selection",
    "msg-copy-selection",
    "msg-quote",
    "msg-copy",
    "msg-mention",
    "msg-spawn",
  ]);
  const quoteSel = groupHumanItems.find((e) => e.kind === "item" && e.id === "msg-quote-selection");
  if (quoteSel?.kind === "item") quoteSel.onSelect();
  assert.equal(quotedText, "群聊右键引用");
  const mentionEntry = groupHumanItems.find((e) => e.kind === "item" && e.id === "msg-mention");
  if (mentionEntry?.kind === "item") {
    assert.equal(mentionEntry.label, "@小王");
    mentionEntry.onSelect();
  }
  assert.equal(mentioned, "小王");

  // 2. Same peer exposes both "罗小黑" and "小黑": right-clicking "小黑" must NOT match "罗小黑".
  const groupCatMsg = makeMessage({
    senderType: "event",
    senderName: "小黑",
    content: "收到，安排！",
    eventMeta: {
      sourceId: "group",
      eventType: "group_message",
      title: "kind=cat|dev=dev-peer|owner=小王|cat=小黑",
    },
  });
  const groupCatItems = buildMessageContextMenuItems({
    message: groupCatMsg,
    topicExternalKey: "clowder:group:g1",
    locale: "zh-CN",
    agentMap,
    mentionAgents: [luoCatAgent, heiCatAgent],
    groupMembers: members,
    activeGroup: group,
    myDeviceId: "dev-me",
    isOptimistic: false,
    actions: {
      onQuoteMessage: noop,
      onCopyContent: noop,
      onMention: noop,
    },
  });
  assert.deepEqual(itemIds(groupCatItems), ["msg-quote", "msg-copy", "msg-mention"]);
  const catMention = groupCatItems.find((e) => e.kind === "item" && e.id === "msg-mention");
  assert.equal(catMention?.kind === "item" ? catMention.label : "", "@小王/小黑");

  // 3. Direct 1:1 friend message quotes & copies cleanly without redundant @human mention.
  const directGroup: CatGroupView = { ...group, isDirect: true };
  const directItems = buildMessageContextMenuItems({
    message: groupHumanMsg,
    topicExternalKey: "clowder:friend:dev-peer",
    locale: "en-US",
    agentMap,
    groupMembers: members,
    activeGroup: directGroup,
    myDeviceId: "dev-me",
    isOptimistic: false,
    actions: {
      onQuoteMessage: noop,
      onCopyContent: noop,
      onMention: noop,
    },
  });
  assert.deepEqual(itemIds(directItems), ["msg-quote", "msg-copy"]);

  // 4. Streaming / optimistic / DM messages hide unsafe actions.
  const streamingAgent = makeMessage({ senderType: "agent", agentId: "antigravity", status: "streaming" });
  assert.deepEqual(
    itemIds(
      buildMessageContextMenuItems({
        message: streamingAgent,
        locale: "zh-CN",
        agentMap,
        isOptimistic: false,
        actions: { onQuoteMessage: noop, onCopyContent: noop, onSpawnFromMessage: noop },
      }),
    ),
    ["msg-copy"],
  );

  const dmMsg = makeMessage({ channel: "dm", senderType: "agent", agentId: "antigravity" });
  assert.deepEqual(
    itemIds(
      buildMessageContextMenuItems({
        message: dmMsg,
        locale: "zh-CN",
        agentMap,
        isOptimistic: false,
        actions: { onQuoteMessage: noop, onCopyContent: noop, onSpawnFromMessage: noop },
      }),
    ),
    ["msg-copy"],
  );
});

test("buildWorkContextMenuItems returns open, quote, jump, and copy entries", () => {
  const items = buildWorkContextMenuItems({
    title: "设计稿",
    slug: "design-v2",
    version: 3,
    topicId: "t-1",
    locale: "zh-CN",
    onOpen: noop,
    onQuote: noop,
    onJumpToTopic: noop,
  });
  assert.deepEqual(itemIds(items), [
    "work-open",
    "work-quote",
    "work-jump-topic",
    "work-copy-title",
    "work-copy-token",
  ]);
});
