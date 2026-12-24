import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCompanionSidebarStatus,
  buildCompanionSidebarTooltip,
  buildCompanionTopbarTooltip,
  formatCompanionOrganizeError,
  isProactiveRoutingNote,
  parseProactiveRoutingNote,
  sanitizeCompanionReadinessReason,
} from "../src/lib/companionDisplay.ts";
import { parseTooltipContent } from "../src/lib/tooltip.ts";

test("companion sidebar tooltip keeps Companion/伙伴 on first line regardless of member name length", () => {
  const longName = "DeepSeek RD opencode — Ultra Long Engineering Agent Name";

  const zhRaw = buildCompanionSidebarTooltip({
    displayName: longName,
    statusText: buildCompanionSidebarStatus({ unread: true, isEn: false }),
    isEn: false,
  });
  assert.deepEqual(parseTooltipContent(zhRaw), {
    main: "伙伴",
    sub: `常驻主猫：${longName} · 有未读消息`,
  });

  const enRaw = buildCompanionSidebarTooltip({
    displayName: longName,
    statusText: buildCompanionSidebarStatus({ organizing: true, isEn: true }),
    isEn: true,
  });
  assert.deepEqual(parseTooltipContent(enRaw), {
    main: "Companion",
    sub: `Main Cat: ${longName} · Organizing memories…`,
  });
});

test("companion sidebar status reflects dynamic warm subtitle priority without follow-up counts", () => {
  assert.equal(
    buildCompanionSidebarStatus({ organizing: true, working: true, unread: true, isEn: false }),
    "正在整理记忆…",
  );
  assert.equal(
    buildCompanionSidebarStatus({ working: true, unread: true, isEn: true }),
    "Working…",
  );
  assert.equal(
    buildCompanionSidebarStatus({ unread: true, lastOrganizeSummary: "扫描 2 个话题", isEn: false }),
    "有未读消息",
  );
  assert.equal(
    buildCompanionSidebarStatus({
      lastOrganizeSummary: "扫描 2 个话题 · 更新 1 条记忆",
      isEn: false,
    }),
    "扫描 2 个话题 · 更新 1 条记忆",
  );
  assert.equal(
    buildCompanionSidebarStatus({ lastOrganizeSummary: "   ", isEn: false }),
    "平时聊聊天，我来记住你",
  );
  assert.equal(
    buildCompanionSidebarStatus({ isEn: true }),
    "Chat anytime — I'll remember for you",
  );
});

test("companion sidebar tooltip handles empty member setup state and multiline names", () => {
  const zhEmpty = buildCompanionSidebarTooltip({ displayName: null, isEn: false });
  assert.deepEqual(parseTooltipContent(zhEmpty), {
    main: "伙伴",
    sub: "尚未配置主猫 · 点击去配置添加成员",
  });

  const enEmpty = buildCompanionSidebarTooltip({ displayName: "", isEn: true });
  assert.deepEqual(parseTooltipContent(enEmpty), {
    main: "Companion",
    sub: "No Main Cat yet · Set up a member to start",
  });

  const weirdName = buildCompanionSidebarTooltip({
    displayName: "DeepSeek\nRD\t opencode",
    statusText: buildCompanionSidebarStatus({ working: true, isEn: false }),
    isEn: false,
  });
  assert.deepEqual(parseTooltipContent(weirdName), {
    main: "伙伴",
    sub: "常驻主猫：DeepSeek RD opencode · 回复中…",
  });
});

test("companion topbar tooltip shows partner + main cat on first line and switch hint on second line", () => {
  assert.deepEqual(
    parseTooltipContent(buildCompanionTopbarTooltip("DeepSeek RD opencode", false)),
    {
      main: "伙伴 · DeepSeek RD opencode",
      sub: "点击切换常驻主猫",
    },
  );
  assert.deepEqual(
    parseTooltipContent(buildCompanionTopbarTooltip("DeepSeek RD opencode", true)),
    {
      main: "Companion · DeepSeek RD opencode",
      sub: "Click to switch Main Cat",
    },
  );
});

test("formatCompanionOrganizeError sanitizes raw Go/env errors and preserves friendly errors with diagnostics", () => {
  const rawDeepSeek =
    'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service, or export DEEPSEEK_API_KEY (key=sk-testsecret12345678)';

  const zh = formatCompanionOrganizeError(rawDeepSeek, undefined, false);
  assert.match(zh.message, /未配置有效凭证/);
  assert.doesNotMatch(zh.message, /DEEPSEEK_API_KEY|Internal error|turn failed|sk-testsecret/);
  assert.match(zh.diagnostic, /\[REDACTED\]/);
  assert.doesNotMatch(zh.diagnostic, /sk-testsecret12345678/);

  const en = formatCompanionOrganizeError(rawDeepSeek, undefined, true);
  assert.match(en.message, /missing valid credentials/i);
  assert.doesNotMatch(en.message, /DEEPSEEK_API_KEY|Internal error|turn failed/);

  const tlsNoise = formatCompanionOrganizeError(
    "Internal error: Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' ... error: EPIPE",
    undefined,
    false,
  );
  assert.doesNotMatch(tlsNoise.message, /登录或鉴权已失效/);

  const alreadyFriendly = formatCompanionOrganizeError(
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
    "llm-deepseek: no API key",
    false,
  );
  assert.equal(
    alreadyFriendly.message,
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
  );
  assert.equal(alreadyFriendly.diagnostic, "llm-deepseek: no API key");

  assert.equal(
    sanitizeCompanionReadinessReason("未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY", false),
    "未登录或缺少有效凭证",
  );
  assert.equal(
    sanitizeCompanionReadinessReason("未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY", true),
    "Not signed in or missing valid credentials",
  );
  assert.equal(sanitizeCompanionReadinessReason("CLI 未安装", false), "CLI 未安装");
});

test("companion unready guidance reflects main agent unavailability in sidebar status", () => {
  assert.equal(
    buildCompanionSidebarStatus({ mainAgentUnavailable: true, isEn: false }),
    "主猫未就绪 · 自动整理已暂停",
  );
  assert.equal(
    buildCompanionSidebarStatus({ mainAgentUnavailable: true, isEn: true }),
    "Main Cat not ready · auto-organize paused",
  );
});

test("parseProactiveRoutingNote resolves known loop/topic IDs and hides raw internal IDs", () => {
  const lookup = {
    loopTitles: new Map([["loop_d4a6e01f80ad", "搬家话题空转检查"]]),
    topicTitles: new Map([["11111111-2222-3333-4444-555555555555", "搬家话题"]]),
  };

  assert.equal(isProactiveRoutingNote("proactive"), true);
  assert.equal(isProactiveRoutingNote("proactive:头疼回访"), true);
  assert.equal(isProactiveRoutingNote("proactive_other"), false);
  assert.equal(isProactiveRoutingNote("无穷模式第 2 轮"), false);

  assert.deepEqual(parseProactiveRoutingNote("proactive:loop_d4a6e01f80ad", lookup), {
    isProactive: true,
    cue: "搬家话题空转检查",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:loop_d4a6e01f80ad"), {
    isProactive: true,
    cue: "",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:clowder://loop/loop_d4a6e01f80ad", lookup), {
    isProactive: true,
    cue: "搬家话题空转检查",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:[搬家进度](clowder://loop/loop_missing)"), {
    isProactive: true,
    cue: "搬家进度",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:topic:11111111-2222-3333-4444-555555555555", lookup), {
    isProactive: true,
    cue: "搬家话题",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:11111111-2222-3333-4444-555555555555"), {
    isProactive: true,
    cue: "",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:mem_abcdef123456"), {
    isProactive: true,
    cue: "",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive:头疼回访", lookup), {
    isProactive: true,
    cue: "头疼回访",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("proactive", lookup), {
    isProactive: true,
    cue: "",
    plainNote: "",
  });
  assert.deepEqual(parseProactiveRoutingNote("无穷模式第 2 轮", lookup), {
    isProactive: false,
    cue: "",
    plainNote: "无穷模式第 2 轮",
  });
});
