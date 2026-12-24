import assert from "node:assert/strict";
import test from "node:test";
import {
  computeTooltipPosition,
  formatShortcutKeycap,
  isShortcutToken,
  parseTooltipContent,
  shouldInterceptTooltipElement,
} from "../src/lib/tooltip.ts";

test("parseTooltipContent handles empty and whitespace-only text", () => {
  assert.deepEqual(parseTooltipContent(""), { main: "" });
  assert.deepEqual(parseTooltipContent("   \n\t  "), { main: "" });
});

test("parseTooltipContent splits real parenthetical subtitles cleanly", () => {
  assert.deepEqual(parseTooltipContent("归档话题（隐藏但可搜索）"), {
    main: "归档话题",
    sub: "隐藏但可搜索",
  });
  assert.deepEqual(parseTooltipContent("关闭窗口（隐藏到系统托盘）"), {
    main: "关闭窗口",
    sub: "隐藏到系统托盘",
  });
  assert.deepEqual(parseTooltipContent("收件箱（待审批 · 方案拍板 · @ 我 · 报错）"), {
    main: "收件箱",
    sub: "待审批 · 方案拍板 · @ 我 · 报错",
  });
  assert.deepEqual(parseTooltipContent("主工作目录（Agent 默认在此目录运行）"), {
    main: "主工作目录",
    sub: "Agent 默认在此目录运行",
  });
});

test("parseTooltipContent extracts cross-platform keyboard shortcut keycaps", () => {
  assert.deepEqual(parseTooltipContent("全局搜索消息（Ctrl+K）"), {
    main: "全局搜索消息",
    kbd: "Ctrl K",
  });
  assert.deepEqual(parseTooltipContent("全局搜索消息（\u2318K）"), {
    main: "全局搜索消息",
    kbd: "\u2318K",
  });
  assert.deepEqual(parseTooltipContent("复制链接（Ctrl+Shift+C）"), {
    main: "复制链接",
    kbd: "Ctrl Shift C",
  });
  assert.deepEqual(parseTooltipContent("关闭 (Esc)"), {
    main: "关闭",
    kbd: "Esc",
  });
  assert.deepEqual(parseTooltipContent("缩小 (-)"), {
    main: "缩小",
    kbd: "-",
  });
  assert.deepEqual(parseTooltipContent("放大 (+)"), {
    main: "放大",
    kbd: "+",
  });
  assert.deepEqual(parseTooltipContent("适应窗口 (0)"), {
    main: "适应窗口",
    kbd: "0",
  });
  assert.deepEqual(parseTooltipContent("上一条（↑）"), {
    main: "上一条",
    kbd: "↑",
  });
  assert.deepEqual(parseTooltipContent("立刻插入 (↵)"), {
    main: "立刻插入",
    kbd: "↵",
  });
  assert.deepEqual(parseTooltipContent("排入队列 (\u2318↵)"), {
    main: "排入队列",
    kbd: "\u2318↵",
  });
  assert.deepEqual(parseTooltipContent("排入队列 (Ctrl+↵)"), {
    main: "排入队列",
    kbd: "Ctrl ↵",
  });
});

test("parseTooltipContent avoids mis-splitting short qualifiers, currency labels, and enumerations", () => {
  assert.deepEqual(parseTooltipContent("猫猫共享 SQLite 数据（只读）"), {
    main: "猫猫共享 SQLite 数据（只读）",
  });
  assert.deepEqual(parseTooltipContent("点击右侧头像指定本话题统筹（可选）"), {
    main: "点击右侧头像指定本话题统筹（可选）",
  });
  assert.deepEqual(parseTooltipContent("自定义该模型的每百万 Token 单价（USD）"), {
    main: "自定义该模型的每百万 Token 单价（USD）",
  });
  assert.deepEqual(parseTooltipContent("切换显示币种（USD / CNY）"), {
    main: "切换显示币种",
    sub: "USD / CNY",
  });
  assert.deepEqual(parseTooltipContent("指令集 · Skills · MCP · 项目配置"), {
    main: "指令集 · Skills · MCP · 项目配置",
  });
  assert.deepEqual(
    parseTooltipContent(
      "超过设定天数无新消息的话题自动移入已归档（保留消息、附件与检索，发消息可自动恢复）；自动跳过置顶、运行中、待回复与定时复用话题",
    ),
    {
      main: "超过设定天数无新消息的话题自动移入已归档（保留消息、附件与检索，发消息可自动恢复）；自动跳过置顶、运行中、待回复与定时复用话题",
    },
  );
});

test("parseTooltipContent handles single dot separator and multi-line text", () => {
  assert.deepEqual(parseTooltipContent("将发给斑斑（上次回复） · 点击切换或 @ 指定成员"), {
    main: "将发给斑斑（上次回复）",
    sub: "点击切换或 @ 指定成员",
  });
  assert.deepEqual(
    parseTooltipContent("5 小时窗口已用 68%（节奏偏快）\r\n当前消耗快于时间进度 14%\n预计 1 小时后触达上限"),
    {
      main: "5 小时窗口已用 68%（节奏偏快）",
      sub: "当前消耗快于时间进度 14%\n预计 1 小时后触达上限",
    },
  );
});

test("isShortcutToken and formatShortcutKeycap validate boundary inputs", () => {
  assert.equal(isShortcutToken("USD"), false);
  assert.equal(isShortcutToken("可选"), false);
  assert.equal(isShortcutToken("Shift 连选多行"), false);
  assert.equal(isShortcutToken("Ctrl+\\"), true);
  assert.equal(isShortcutToken("F12"), true);
  assert.equal(formatShortcutKeycap("Ctrl + Shift + K"), "Ctrl Shift K");
  assert.equal(formatShortcutKeycap("+"), "+");
});

test("shouldInterceptTooltipElement skips semantic non-tooltip elements and opt-outs", () => {
  assert.equal(shouldInterceptTooltipElement("IFRAME", false), false);
  assert.equal(shouldInterceptTooltipElement("title", false), false);
  assert.equal(shouldInterceptTooltipElement("OPTION", false), false);
  assert.equal(shouldInterceptTooltipElement("BUTTON", true), false);
  assert.equal(shouldInterceptTooltipElement("BUTTON", false), true);
  assert.equal(shouldInterceptTooltipElement("svg", false), true);
});

test("computeTooltipPosition prefers top placement and clamps/flips cleanly at viewport edges", () => {
  // Centered with ample top room -> top placement
  assert.deepEqual(
    computeTooltipPosition(
      { top: 200, left: 400, width: 28, height: 28, bottom: 228 },
      { width: 140, height: 34 },
      { width: 1200, height: 800 },
    ),
    { x: 344, y: 159, placement: "top" },
  );

  // Near top edge -> flips below anchor
  assert.deepEqual(
    computeTooltipPosition(
      { top: 10, left: 400, width: 28, height: 28, bottom: 38 },
      { width: 140, height: 34 },
      { width: 1200, height: 800 },
    ),
    { x: 344, y: 45, placement: "bottom" },
  );

  // Near left edge -> clamps to padding
  const leftEdge = computeTooltipPosition(
    { top: 200, left: 4, width: 24, height: 24, bottom: 224 },
    { width: 160, height: 30 },
    { width: 1200, height: 800 },
  );
  assert.equal(leftEdge.x, 8);

  // Near right edge -> clamps within viewport
  const rightEdge = computeTooltipPosition(
    { top: 200, left: 1170, width: 24, height: 24, bottom: 224 },
    { width: 160, height: 30 },
    { width: 1200, height: 800 },
  );
  assert.equal(rightEdge.x, 1032);
});
