import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSafeDownloadHref,
  computeSheetDragOffset,
  computeSheetScrimOpacity,
  isRelayTunneledMediaPath,
  isLocalGroupFile,
  isStalePostSendEcho,
  isUncertainSendError,
  parseFileRefRange,
  resolveSheetDragRelease,
} from "../src/lib/mobileSheet.ts";

test("computeSheetDragOffset handles downward drag, non-dismissible resistance, and upward expand", () => {
  // Normal downward drag follows finger 1:1
  assert.equal(
    computeSheetDragOffset(84, { dismissible: true, expandable: true, expanded: false }),
    84,
  );
  // Non-dismissible sheet resists downward drag and clamps at 40px
  assert.equal(
    computeSheetDragOffset(100, { dismissible: false, expandable: true, expanded: false }),
    22,
  );
  assert.equal(
    computeSheetDragOffset(400, { dismissible: false, expandable: true, expanded: false }),
    40,
  );
  // Expandable non-expanded sheet allows free upward travel up to 96px then rubber-bands
  assert.equal(
    computeSheetDragOffset(-60, { dismissible: true, expandable: true, expanded: false }),
    -60,
  );
  assert.equal(
    computeSheetDragOffset(-196, { dismissible: true, expandable: true, expanded: false }),
    -114,
  );
  // Already expanded or non-expandable sheet rubber-bands upward drag and caps at -28px
  assert.equal(
    computeSheetDragOffset(-300, { dismissible: true, expandable: true, expanded: true }),
    -28,
  );
  assert.equal(
    computeSheetDragOffset(Number.NaN, { dismissible: true, expandable: true, expanded: false }),
    0,
  );
});

test("resolveSheetDragRelease covers dismiss, flick, expand, collapse, and snap thresholds", () => {
  // Slow pull past distance threshold dismisses
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 140,
      velocityPxPerMs: 0.1,
      sheetHeight: 500,
      dismissible: true,
      expandable: true,
      expanded: false,
    }),
    { action: "dismiss" },
  );
  // Fast downward flick dismisses even with modest distance
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 36,
      velocityPxPerMs: 0.6,
      sheetHeight: 500,
      dismissible: true,
      expandable: true,
      expanded: false,
    }),
    { action: "dismiss" },
  );
  // Small downward tug snaps back
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 35,
      velocityPxPerMs: 0.12,
      sheetHeight: 500,
      dismissible: true,
      expandable: true,
      expanded: false,
    }),
    { action: "snap" },
  );
  // Non-dismissible sheet never dismisses
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 220,
      velocityPxPerMs: 1.5,
      sheetHeight: 500,
      dismissible: false,
      expandable: false,
      expanded: false,
    }),
    { action: "snap" },
  );
  // Upward pull expands when expandable and not yet expanded
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: -55,
      velocityPxPerMs: -0.2,
      sheetHeight: 500,
      dismissible: true,
      expandable: true,
      expanded: false,
    }),
    { action: "expand" },
  );
  // Moderate pull while expanded collapses back to default detent instead of closing
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 80,
      velocityPxPerMs: 0.25,
      sheetHeight: 700,
      dismissible: true,
      expandable: true,
      expanded: true,
    }),
    { action: "collapse" },
  );
  // Deep or very fast pull while expanded dismisses straight away
  assert.deepEqual(
    resolveSheetDragRelease({
      offsetY: 260,
      velocityPxPerMs: 0.2,
      sheetHeight: 700,
      dismissible: true,
      expandable: true,
      expanded: true,
    }),
    { action: "dismiss" },
  );
});

test("computeSheetScrimOpacity stays 1 when dragging up and fades down to 0.15 floor", () => {
  assert.equal(computeSheetScrimOpacity(0, 500), 1);
  assert.equal(computeSheetScrimOpacity(-40, 500), 1);
  const half = computeSheetScrimOpacity(250, 500);
  assert.ok(half > 0.5 && half < 0.7);
  assert.equal(computeSheetScrimOpacity(1000, 500), 0.18);
});

test("isRelayTunneledMediaPath and buildSafeDownloadHref handle daemon vs blob/external URLs", () => {
  assert.equal(isRelayTunneledMediaPath("/api/v1/attachments/abc"), true);
  assert.equal(isRelayTunneledMediaPath("/api/v1/works/w1/v1/raw"), true);
  assert.equal(isRelayTunneledMediaPath("blob:https://clowder.example/123"), false);
  assert.equal(isRelayTunneledMediaPath("https://example.com/a.png"), false);
  assert.equal(isRelayTunneledMediaPath("data:image/png;base64,abc"), false);
  assert.equal(isRelayTunneledMediaPath(""), false);
  assert.equal(isRelayTunneledMediaPath(undefined), false);

  assert.equal(
    buildSafeDownloadHref("/api/v1/attachments/abc"),
    "/api/v1/attachments/abc?download=1",
  );
  assert.equal(
    buildSafeDownloadHref("/api/v1/topics/t1/file?path=a.png&raw=1"),
    "/api/v1/topics/t1/file?path=a.png&raw=1&download=1",
  );
  // Must NOT append query params to blob: or data: URLs
  assert.equal(
    buildSafeDownloadHref("blob:https://clowder.example/uuid-1"),
    "blob:https://clowder.example/uuid-1",
  );
  assert.equal(
    buildSafeDownloadHref("data:image/png;base64,AAAA"),
    "data:image/png;base64,AAAA",
  );
});

test("isStalePostSendEcho suppresses IME/dictation echo including trailing punctuation variants", () => {
  assert.equal(isStalePostSendEcho("你好世界", "你好世界", 1050, 1900), true);
  assert.equal(isStalePostSendEcho("  你好世界\n", "你好世界", 1899, 1900), true);
  // Voice dictation frequently appends terminal punctuation right after tapping send
  assert.equal(isStalePostSendEcho("手机端发送还是有一个问题。", "手机端发送还是有一个问题", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("真的吗？！", "真的吗", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("hello world.", "hello world", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("你好世界", "你好世界。", 1400, 1900), true);
  // New text typed immediately after sending must not be dropped (even prefix/suffix edits)
  assert.equal(isStalePostSendEcho("再补一句", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好世界2", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好", "你好世界", 1050, 1900), false);
  // Punctuation-only input must not match empty normalized string
  assert.equal(isStalePostSendEcho("。", "！", 1050, 1900), false);
  // After guard window expires, even identical text is accepted
  assert.equal(isStalePostSendEcho("你好世界", "你好世界", 1901, 1900), false);
  // Empty input is never flagged
  assert.equal(isStalePostSendEcho("", "你好世界", 1050, 1900), false);
});

test("isUncertainSendError flags all relay/transport disconnects and timeouts", () => {
  const uncertainCases = [
    "relay_disconnected",
    "session_closed",
    "host_offline",
    "remote_closed",
    "中继连接已断开",
    "无法连接到中继服务器",
    "与目标电脑握手超时",
    "远程请求超时",
    "远程会话已断开，正在重连",
    "远程加密会话异常，正在重连",
    "远程连接异常，请稍后重试",
    "目标电脑当前离线",
    "响应解压失败",
    "TypeError: Failed to fetch",
    "Load failed",
    "HTTP 502",
    "HTTP 503",
    "HTTP 504",
  ];
  for (const msg of uncertainCases) {
    assert.equal(isUncertainSendError(msg), true, `expected uncertain for: ${msg}`);
  }
  const definiteCases = ["当前没有选中的话题", "消息内容不能为空", "HTTP 400", "HTTP 404"];
  for (const msg of definiteCases) {
    assert.equal(isUncertainSendError(msg), false, `expected definite for: ${msg}`);
  }
});

test("parseFileRefRange extracts clean paths and optional line ranges", () => {
  assert.deepEqual(parseFileRefRange("web/src/App.tsx:42-68"), {
    path: "web/src/App.tsx",
    startLine: 42,
    endLine: 68,
  });
  assert.deepEqual(parseFileRefRange("`internal/engine/engine.go:142`"), {
    path: "internal/engine/engine.go",
    startLine: 142,
    endLine: 142,
  });
  assert.deepEqual(parseFileRefRange("README.md#L10-L25"), {
    path: "README.md",
    startLine: 10,
    endLine: 25,
  });
  // Windows drive letter path must not be split at C:
  assert.deepEqual(parseFileRefRange("C:/Users/demo/file.ts"), {
    path: "C:/Users/demo/file.ts",
  });
  assert.deepEqual(parseFileRefRange("web/src/main.tsx"), {
    path: "web/src/main.tsx",
  });
});

test("mobile group files stay out of the relay image viewer", () => {
  assert.equal(isLocalGroupFile("/api/v1/groups/g/files/p?download=1"), true);
  assert.equal(isLocalGroupFile("/api/v1/topics/t/attachments/p"), false);
  assert.equal(isLocalGroupFile("/api/v1/attachments/p"), false);
  assert.equal(isLocalGroupFile(undefined), false);
});
