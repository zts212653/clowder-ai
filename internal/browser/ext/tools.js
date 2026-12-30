// Browser automation tool handlers for the Clowder Browser MV3 extension.
import {
  captureScreenshot,
  dispatchKeyChord,
  dispatchMouseClick,
  evaluateScript,
  resolveRef,
  sendCDP,
  sleep,
  typeIntoElement,
  waitForPageSettle,
  waitForTabComplete,
} from "./cdp.js";

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

async function resolveTabRef(ctx, tabId, ref) {
  const refMeta = ctx.tabRefs.get(tabId)?.get(ref);
  return resolveRef(tabId, refMeta);
}

async function settleAndSnapshot(ctx, tabId, { screenshot = false, delayMs = 0 } = {}) {
  if (delayMs > 0) {
    await sleep(delayMs);
  } else {
    await waitForPageSettle(tabId);
  }
  const res = await ctx.snapshotOfTab(tabId);
  if (screenshot) res.image = await captureScreenshot(tabId);
  return { ...res, ownedTabId: tabId };
}

async function handleTabs(ctx, sessionId, args) {
  const action = args.action || "list";
  if (action === "new") {
    const tabId = await ctx.openOwnedTab(sessionId, args.url || "about:blank", Boolean(args.front));
    const res = await ctx.snapshotOfTab(tabId);
    return { ...res, ownedTabId: tabId, fullSnapshot: true };
  }
  if (action === "select") {
    const tabId = await ctx.resolveSessionTab(sessionId, args.tab);
    const res = await ctx.snapshotOfTab(tabId);
    return { ...res, ownedTabId: tabId, fullSnapshot: true };
  }
  if (action === "close") {
    const reqId = ctx.parseTabId(args.tab) || ctx.sessionActiveTab.get(sessionId);
    if (!reqId) {
      throw codedError("No active agent tab to close.", "BAD_ARGS");
    }
    if (!ctx.ownedTabs.has(reqId)) {
      throw codedError("Cannot close a user tab; agents may only close tabs they opened.", "BAD_ARGS");
    }
    await ctx.closeOwnedTabIds([reqId]);
    return { text: `Closed tab t${reqId}.`, closedTabIds: [reqId] };
  }
  const tabs = await chrome.tabs.query({});
  const lines = tabs.map((t) => {
    const meta = ctx.ownedTabs.get(t.id);
    const marker = meta ? (meta.sessionId === sessionId ? "* " : "~ ") : "  ";
    return `${marker}t${t.id} ${t.active ? "[active] " : ""}${t.title || "(untitled)"} — ${t.url || ""}`;
  });
  return {
    text: lines.length ? lines.join("\n") : "(no tabs)",
    managedCount: ctx.ownedTabs.size,
  };
}

async function handleSnapshot(ctx, sessionId, args) {
  const tabId = await ctx.resolveSessionTab(sessionId, args.tab);
  const res = await ctx.snapshotOfTab(tabId, {
    interactive: Boolean(args.interactive),
    ref: args.ref,
    maxChars: args.maxChars,
  });
  return { ...res, ownedTabId: tabId, fullSnapshot: true };
}

async function handleNavigate(ctx, tabId, args) {
  if (args.go === "back") {
    await chrome.tabs.goBack(tabId).catch(() => {});
  } else if (args.go === "forward") {
    await chrome.tabs.goForward(tabId).catch(() => {});
  } else if (args.go === "reload") {
    await chrome.tabs.reload(tabId);
  } else if (args.url) {
    await chrome.tabs.update(tabId, { url: ctx.normalizeURL(args.url) });
  } else {
    throw codedError("Provide url or go (back/forward/reload).", "BAD_ARGS");
  }
  await waitForTabComplete(tabId);
  ctx.tabRefs.delete(tabId);
  const res = await ctx.snapshotOfTab(tabId);
  return { ...res, ownedTabId: tabId, fullSnapshot: true };
}

async function handleClick(ctx, tabId, args) {
  let cx;
  let cy;
  if (args.ref) {
    if (args.x !== undefined || args.y !== undefined) {
      throw codedError("Provide either ref or x/y coordinates, not both.", "BAD_ARGS");
    }
    const target = await resolveTabRef(ctx, tabId, args.ref);
    if (!target.box) {
      throw codedError(`Element ${args.ref} has no visible bounding box.`, "UNACTIONABLE");
    }
    cx = target.box.cx;
    cy = target.box.cy;
  } else if (
    typeof args.x === "number" && Number.isFinite(args.x) && args.x >= 0 &&
    typeof args.y === "number" && Number.isFinite(args.y) && args.y >= 0
  ) {
    cx = args.x;
    cy = args.y;
  } else {
    throw codedError("Provide either ref or non-negative viewport coordinates x and y.", "BAD_ARGS");
  }
  await dispatchMouseClick(tabId, cx, cy, {
    double: Boolean(args.double),
    button: args.button || "left",
    modifiers: args.modifiers,
  });
  return settleAndSnapshot(ctx, tabId, { screenshot: Boolean(args.screenshot) });
}

async function handleType(ctx, tabId, args) {
  const target = await resolveTabRef(ctx, tabId, args.ref);
  await typeIntoElement(tabId, target, args.text, {
    clear: args.clear !== false,
    slowly: Boolean(args.slowly),
    submit: Boolean(args.submit),
  });
  return settleAndSnapshot(ctx, tabId, { screenshot: Boolean(args.screenshot) });
}

async function handlePress(ctx, tabId, args) {
  if (args.ref) {
    const target = await resolveTabRef(ctx, tabId, args.ref);
    if (target.box) await dispatchMouseClick(tabId, target.box.cx, target.box.cy);
  }
  await dispatchKeyChord(tabId, args.key);
  return settleAndSnapshot(ctx, tabId);
}

async function handleHover(ctx, tabId, args) {
  const target = await resolveTabRef(ctx, tabId, args.ref);
  if (!target.box) {
    throw codedError(`Element ${args.ref} is not visible.`, "UNACTIONABLE");
  }
  await sendCDP(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: target.box.cx,
    y: target.box.cy,
  });
  return settleAndSnapshot(ctx, tabId, { delayMs: 180 });
}

async function handleSelect(ctx, tabId, args) {
  const target = await resolveTabRef(ctx, tabId, args.ref);
  const values = Array.isArray(args.values) ? args.values.map(String) : [];
  await sendCDP(tabId, "Runtime.callFunctionOn", {
    objectId: target.objectId,
    arguments: [{ value: values }],
    functionDeclaration: `function(vals) {
      const set = new Set(vals);
      for (const opt of this.options || []) {
        opt.selected = set.has(opt.value) || set.has(opt.text);
      }
      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }`,
  });
  return settleAndSnapshot(ctx, tabId);
}

async function handleScroll(ctx, tabId, args) {
  const direction = args.direction || "down";
  const amount = Number(args.amount) || 560;
  const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
  if (args.ref) {
    const target = await resolveTabRef(ctx, tabId, args.ref);
    if (args.direction) {
      await sendCDP(tabId, "Runtime.callFunctionOn", {
        objectId: target.objectId,
        arguments: [{ value: dx }, { value: dy }],
        functionDeclaration: `function(x, y) { this.scrollBy(x, y); }`,
      });
    }
  } else {
    await sendCDP(tabId, "Runtime.evaluate", {
      expression: `window.scrollBy(${dx}, ${dy})`,
    });
  }
  return settleAndSnapshot(ctx, tabId, { delayMs: 160 });
}

async function handleUpload(ctx, tabId, args) {
  const target = await resolveTabRef(ctx, tabId, args.ref);
  const files = Array.isArray(args.paths) ? args.paths.map(String) : [];
  await sendCDP(tabId, "DOM.setFileInputFiles", {
    backendNodeId: target.backendDOMNodeId,
    files,
  });
  return settleAndSnapshot(ctx, tabId);
}

async function handleWait(ctx, tabId, args) {
  if (args.seconds) {
    const sec = Math.min(60, Math.max(0.1, Number(args.seconds)));
    return settleAndSnapshot(ctx, tabId, { delayMs: sec * 1000 });
  }
  const timeoutMs = Math.min(60000, Math.max(1000, (Number(args.timeout) || 10) * 1000));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (args.url && (tab.url || "").includes(args.url)) break;
    if (args.text || args.textGone) {
      const textVal = await evaluateScript(tabId, `() => document.body?.innerText || ""`).catch(() => "");
      const bodyStr = String(textVal || "");
      if (args.text && bodyStr.includes(args.text)) break;
      if (args.textGone && !bodyStr.includes(args.textGone)) break;
    }
    await sleep(250);
  }
  const res = await ctx.snapshotOfTab(tabId);
  return { ...res, ownedTabId: tabId };
}

async function handleScreenshot(ctx, tabId, args) {
  let clip;
  if (args.ref) {
    const target = await resolveTabRef(ctx, tabId, args.ref);
    if (target.box) {
      clip = {
        x: target.box.x,
        y: target.box.y,
        width: target.box.width,
        height: target.box.height,
      };
    }
  }
  const image = await captureScreenshot(tabId, {
    fullPage: Boolean(args.fullPage),
    png: Boolean(args.png),
    width: args.width,
    height: args.height,
    scale: args.scale,
    mobile: Boolean(args.mobile),
    clip,
  });
  const tab = await chrome.tabs.get(tabId);
  return {
    ownedTabId: tabId,
    tabId,
    url: tab.url || "",
    title: tab.title || "",
    image,
  };
}

async function handleEvaluate(ctx, tabId, args) {
  let objectId;
  if (args.ref) {
    const target = await resolveTabRef(ctx, tabId, args.ref);
    objectId = target.objectId;
  }
  const value = await evaluateScript(tabId, args.script, objectId);
  return {
    ownedTabId: tabId,
    tabId,
    text: value === undefined ? "undefined" : JSON.stringify(value, null, 2),
  };
}

async function handleText(_ctx, tabId, args) {
  const maxChars = Math.max(500, Math.min(200000, Number(args.maxChars) || 40000));
  const val = await evaluateScript(tabId, `() => document.body?.innerText || ""`);
  const text = String(val || "");
  return {
    ownedTabId: tabId,
    tabId,
    text: text.length > maxChars ? text.slice(0, maxChars) + "\n... (truncated)" : text,
  };
}

async function handleConsole(ctx, tabId, args) {
  const level = args.level || "all";
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
  let items = ctx.tabConsole.get(tabId) || [];
  if (level === "errors") {
    items = items.filter((i) => i.level === "error" || i.kind === "error");
  } else if (level === "network") {
    items = items.filter((i) => i.kind === "network");
  }
  const slice = items.slice(-limit);
  const text = slice.length
    ? slice.map((i) => `[${i.kind}/${i.level}] ${i.text}`).join("\n")
    : "(no console messages)";
  return { ownedTabId: tabId, tabId, text };
}

async function handleDialog(ctx, tabId, args) {
  const accept = args.accept !== false;
  const promptText = args.promptText;
  if (ctx.tabDialogs.has(tabId)) {
    await sendCDP(tabId, "Page.handleJavaScriptDialog", { accept, promptText });
    ctx.tabDialogs.delete(tabId);
    return settleAndSnapshot(ctx, tabId);
  }
  ctx.tabNextDialogAction.set(tabId, { accept, promptText });
  return { ownedTabId: tabId, tabId, text: "Armed handler for the next dialog." };
}

const ATTACHED_HANDLERS = {
  browser_navigate: handleNavigate,
  browser_click: handleClick,
  browser_type: handleType,
  browser_press: handlePress,
  browser_hover: handleHover,
  browser_select: handleSelect,
  browser_scroll: handleScroll,
  browser_upload: handleUpload,
  browser_wait: handleWait,
  browser_screenshot: handleScreenshot,
  browser_evaluate: handleEvaluate,
  browser_text: handleText,
  browser_console: handleConsole,
  browser_dialog: handleDialog,
};

export async function executeTool(ctx, sessionId, tool, args = {}) {
  if (tool === "browser_tabs") return handleTabs(ctx, sessionId, args);
  if (tool === "browser_snapshot") return handleSnapshot(ctx, sessionId, args);
  const handler = ATTACHED_HANDLERS[tool];
  if (!handler) {
    throw codedError(`Unknown browser tool: ${tool}`, "BAD_ARGS");
  }
  const tabId = await ctx.resolveSessionTab(sessionId, args.tab);
  await ctx.ensureAttached(tabId);
  return handler(ctx, tabId, args);
}
