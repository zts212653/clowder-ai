import { GATEWAY } from "./config.js";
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
import { captureSnapshot } from "./snapshot.js";

const ALARM_KEEPALIVE = "clowder-browser-keepalive";
const VERSION = chrome.runtime.getManifest().version || "0.1.0";
const HUMAN_TAKEOVER_MS = 4000;

let ws = null;
let connected = false;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
let badgeFlashTimer = null;
let captureSeq = 0;

// Pending capture acknowledgements & connection waiters
const pendingCaptures = new Map(); // reqId -> { resolve, reject, timer }
const connectWaiters = [];

// Ownership & session state (only tabs created by agents live here)
const ownedTabs = new Map(); // tabId -> { sessionId, groupId, createdAt, lastUsedAt }
const sessionGroups = new Map(); // sessionId -> groupId
const sessionActiveTab = new Map(); // sessionId -> tabId
const sessionOrder = []; // ordered sessionIds for group naming ("Clowder", "Clowder 2"...)

// Per-tab CDP state
const attachedTabs = new Set(); // tabId
const tabRefs = new Map(); // tabId -> Map<ref, meta>
const tabConsole = new Map(); // tabId -> Array<{ kind, level, text, url, ts }>
const tabDialogs = new Map(); // tabId -> { type, message, defaultPrompt }
const tabNextDialogAction = new Map(); // tabId -> { accept, promptText }

// Human focus timer: if user actively stays on an agent tab for >= HUMAN_TAKEOVER_MS, hand ownership to user
const focusTimers = new Map(); // tabId -> timeoutId

function browserName() {
  const ua = navigator.userAgent || "";
  const brands = (navigator.userAgentData && Array.isArray(navigator.userAgentData.brands))
    ? navigator.userAgentData.brands.map((b) => String(b.brand || "")).join(" ")
    : "";
  if (ua.includes("Edg/") || brands.includes("Edge")) return "Edge";
  if (ua.includes("Brave") || brands.includes("Brave") || (typeof navigator.brave !== "undefined")) return "Brave";
  if (ua.includes("Vivaldi") || brands.includes("Vivaldi")) return "Vivaldi";
  if (ua.includes("OPR/") || brands.includes("Opera")) return "Opera";
  if (ua.includes("Arc/") || brands.includes("Arc")) return "Arc";
  return "Chrome";
}

function sendWS(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function pushStatus() {
  const managed = [];
  for (const [tabId, meta] of ownedTabs.entries()) {
    managed.push({
      tabId,
      sessionId: meta.sessionId,
      lastUsedAt: meta.lastUsedAt,
    });
  }
  sendWS({
    type: "status",
    managedCount: ownedTabs.size,
    managedTabs: managed,
  });
  updateBadge();
}

function updateBadge() {
  const count = ownedTabs.size;
  if (!connected) {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
    return;
  }
  if (count > 0) {
    chrome.action.setBadgeText({ text: String(count) }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#171715" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
  }
}

function releaseOwnership(tabId, reason = "user") {
  if (!ownedTabs.has(tabId)) return false;
  const meta = ownedTabs.get(tabId);
  ownedTabs.delete(tabId);
  const timer = focusTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    focusTimers.delete(tabId);
  }
  if (meta && sessionActiveTab.get(meta.sessionId) === tabId) {
    sessionActiveTab.delete(meta.sessionId);
  }
  sendWS({ type: "tab_released", tabId, sessionId: meta?.sessionId || "", reason });
  pushStatus();
  return true;
}

// ============================================================================
// Chrome lifecycle & human anti-accident guardrails
// ============================================================================

chrome.tabs.onRemoved.addListener((tabId) => {
  const timer = focusTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    focusTimers.delete(tabId);
  }
  attachedTabs.delete(tabId);
  tabRefs.delete(tabId);
  tabConsole.delete(tabId);
  tabDialogs.delete(tabId);
  tabNextDialogAction.delete(tabId);
  if (ownedTabs.has(tabId)) {
    const meta = ownedTabs.get(tabId);
    ownedTabs.delete(tabId);
    if (meta && sessionActiveTab.get(meta.sessionId) === tabId) {
      sessionActiveTab.delete(meta.sessionId);
    }
    pushStatus();
  }
});

// If user drags an agent tab out of its Clowder tab group, immediately transfer ownership to user.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!ownedTabs.has(tabId)) return;
  const meta = ownedTabs.get(tabId);
  if (
    typeof changeInfo.groupId === "number" &&
    meta.groupId !== undefined &&
    meta.groupId !== null &&
    changeInfo.groupId !== meta.groupId
  ) {
    releaseOwnership(tabId, "ungrouped_by_user");
  }
});

// If user switches to an agent tab and stays looking at it, transfer ownership so we never close it under their eyes.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  // Clear timers for tabs the user just left
  for (const [id, tid] of focusTimers.entries()) {
    if (id !== tabId) {
      clearTimeout(tid);
      focusTimers.delete(id);
    }
  }
  if (!ownedTabs.has(tabId)) return;
  const timer = setTimeout(async () => {
    focusTimers.delete(tabId);
    if (!ownedTabs.has(tabId)) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      const win = await chrome.windows.get(tab.windowId);
      if (tab.active && win.focused) {
        releaseOwnership(tabId, "focused_by_user");
      }
    } catch {
      // ignore
    }
  }, HUMAN_TAKEOVER_MS);
  focusTimers.set(tabId, timer);
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) {
    attachedTabs.delete(source.tabId);
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;

  if (method === "Runtime.consoleAPICalled") {
    const list = tabConsole.get(tabId) || [];
    const text = (params.args || [])
      .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
      .join(" ");
    list.push({ kind: "console", level: params.type || "log", text, ts: Date.now() });
    if (list.length > 200) list.splice(0, list.length - 200);
    tabConsole.set(tabId, list);
  } else if (method === "Runtime.exceptionThrown") {
    const list = tabConsole.get(tabId) || [];
    const text =
      params.exceptionDetails?.exception?.description ||
      params.exceptionDetails?.text ||
      "Uncaught exception";
    list.push({ kind: "error", level: "error", text, ts: Date.now() });
    if (list.length > 200) list.splice(0, list.length - 200);
    tabConsole.set(tabId, list);
  } else if (method === "Network.loadingFailed") {
    const list = tabConsole.get(tabId) || [];
    list.push({
      kind: "network",
      level: "error",
      text: `${params.errorText || "Network error"} (${params.type || "resource"})`,
      ts: Date.now(),
    });
    if (list.length > 200) list.splice(0, list.length - 200);
    tabConsole.set(tabId, list);
  } else if (method === "Page.javascriptDialogOpening") {
    const preset = tabNextDialogAction.get(tabId);
    if (preset) {
      tabNextDialogAction.delete(tabId);
      sendCDP(tabId, "Page.handleJavaScriptDialog", {
        accept: preset.accept !== false,
        promptText: preset.promptText,
      }).catch(() => {});
    } else {
      tabDialogs.set(tabId, {
        type: params.type || "alert",
        message: params.message || "",
        defaultPrompt: params.defaultPrompt || "",
      });
    }
  } else if (method === "Page.javascriptDialogClosed") {
    tabDialogs.delete(tabId);
  }
});

// ============================================================================
// Debugger & Tab Helpers
// ============================================================================

async function ensureAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    const msg = String(err?.message || err);
    if (!msg.includes("Already attached")) {
      throw Object.assign(new Error(`Cannot attach debugger to tab: ${msg}`), { code: "PAGE_BLOCKED" });
    }
  }
  attachedTabs.add(tabId);
  await Promise.allSettled([
    sendCDP(tabId, "Page.enable"),
    sendCDP(tabId, "DOM.enable"),
    sendCDP(tabId, "Runtime.enable"),
    sendCDP(tabId, "Accessibility.enable"),
    sendCDP(tabId, "Network.enable"),
  ]);
}

async function safeDetach(tabId) {
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

function normalizeURL(raw) {
  const s = String(raw || "").trim();
  if (!s) return "about:blank";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  return "https://" + s;
}

function groupTitleForSession(sessionId) {
  let idx = sessionOrder.indexOf(sessionId);
  if (idx < 0) {
    sessionOrder.push(sessionId);
    idx = sessionOrder.length - 1;
  }
  return idx === 0 ? "Clowder" : `Clowder ${idx + 1}`;
}

async function assignTabToSessionGroup(tabId, sessionId) {
  let groupId = sessionGroups.get(sessionId);
  if (groupId !== undefined) {
    try {
      await chrome.tabGroups.get(groupId);
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      return groupId;
    } catch {
      sessionGroups.delete(sessionId);
    }
  }
  try {
    const newGroupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(newGroupId, {
      title: groupTitleForSession(sessionId),
      color: "blue",
      collapsed: false,
    });
    sessionGroups.set(sessionId, newGroupId);
    return newGroupId;
  } catch {
    return null;
  }
}

async function openOwnedTab(sessionId, url, front = false) {
  const created = await chrome.tabs.create({
    url: normalizeURL(url),
    active: Boolean(front),
  });
  const tabId = created.id;
  const groupId = await assignTabToSessionGroup(tabId, sessionId);
  const now = Date.now();
  ownedTabs.set(tabId, { sessionId, groupId, createdAt: now, lastUsedAt: now });
  sessionActiveTab.set(sessionId, tabId);
  if (url && url !== "about:blank") {
    await waitForTabComplete(tabId).catch(() => {});
  }
  pushStatus();
  return tabId;
}

function parseTabId(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const n = Number(s.startsWith("t") ? s.slice(1) : s);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Resolve which tab a session acts on.
 * Never mutates the user's own tab: if an agent names a non-owned tab, opens a clone
 * with the same URL (sharing signed-in cookies) in the agent's own tab group.
 */
async function resolveSessionTab(sessionId, requestedTabArg) {
  const reqId = parseTabId(requestedTabArg);
  if (reqId) {
    if (ownedTabs.has(reqId)) {
      const meta = ownedTabs.get(reqId);
      meta.lastUsedAt = Date.now();
      sessionActiveTab.set(sessionId, reqId);
      return reqId;
    }
    // User's own tab requested: open a fresh owned tab with the same URL so user's tab is untouched
    try {
      const userTab = await chrome.tabs.get(reqId);
      return await openOwnedTab(sessionId, userTab.url || "about:blank", false);
    } catch {
      throw Object.assign(new Error(`Tab t${reqId} not found`), { code: "BAD_ARGS" });
    }
  }

  const currentId = sessionActiveTab.get(sessionId);
  if (currentId && ownedTabs.has(currentId)) {
    try {
      await chrome.tabs.get(currentId);
      ownedTabs.get(currentId).lastUsedAt = Date.now();
      return currentId;
    } catch {
      ownedTabs.delete(currentId);
      sessionActiveTab.delete(sessionId);
    }
  }

  // Open a blank owned tab in this session's group
  return await openOwnedTab(sessionId, "about:blank", false);
}

async function closeOwnedTabIds(tabIds) {
  const closed = [];
  for (const tabId of tabIds) {
    if (!ownedTabs.has(tabId)) continue;
    const meta = ownedTabs.get(tabId);
    ownedTabs.delete(tabId);
    const timer = focusTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      focusTimers.delete(tabId);
    }
    if (meta && sessionActiveTab.get(meta.sessionId) === tabId) {
      sessionActiveTab.delete(meta.sessionId);
    }
    await safeDetach(tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
    closed.push(tabId);
  }
  pushStatus();
  return closed;
}

async function reapSession(sessionId) {
  const toClose = [];
  for (const [tabId, meta] of ownedTabs.entries()) {
    if (meta.sessionId === sessionId) toClose.push(tabId);
  }
  sessionGroups.delete(sessionId);
  sessionActiveTab.delete(sessionId);
  const idx = sessionOrder.indexOf(sessionId);
  if (idx >= 0) sessionOrder.splice(idx, 1);
  return closeOwnedTabIds(toClose);
}

async function cleanAllOwnedTabs() {
  const all = Array.from(ownedTabs.keys());
  sessionGroups.clear();
  sessionActiveTab.clear();
  sessionOrder.length = 0;
  return closeOwnedTabIds(all);
}

// ============================================================================
// Tool Execution
// ============================================================================

async function snapshotOfTab(tabId, opts = {}) {
  await ensureAttached(tabId);
  const tab = await chrome.tabs.get(tabId);
  const prevRefs = tabRefs.get(tabId) || new Map();
  const snap = await captureSnapshot((m, p) => sendCDP(tabId, m, p), {
    ...opts,
    prevRefs,
  });
  if (snap.error) {
    throw Object.assign(new Error(snap.error.message), { code: snap.error.code });
  }
  if (!opts.ref) {
    tabRefs.set(tabId, snap.refs);
  }
  const dialog = tabDialogs.get(tabId);
  return {
    tabId,
    url: tab.url || "",
    title: tab.title || "",
    snapshot: snap.text,
    dialog: dialog || null,
  };
}

async function executeTool(sessionId, tool, args = {}) {
  switch (tool) {
    case "browser_tabs": {
      const action = args.action || "list";
      if (action === "new") {
        const tabId = await openOwnedTab(sessionId, args.url || "about:blank", Boolean(args.front));
        const res = await snapshotOfTab(tabId);
        return { ...res, ownedTabId: tabId, fullSnapshot: true };
      }
      if (action === "select") {
        const tabId = await resolveSessionTab(sessionId, args.tab);
        const res = await snapshotOfTab(tabId);
        return { ...res, ownedTabId: tabId, fullSnapshot: true };
      }
      if (action === "close") {
        const reqId = parseTabId(args.tab) || sessionActiveTab.get(sessionId);
        if (!reqId) {
          throw Object.assign(new Error("No active agent tab to close."), { code: "BAD_ARGS" });
        }
        if (!ownedTabs.has(reqId)) {
          throw Object.assign(
            new Error("Cannot close a user tab; agents may only close tabs they opened."),
            { code: "BAD_ARGS" },
          );
        }
        await closeOwnedTabIds([reqId]);
        return { text: `Closed tab t${reqId}.`, closedTabIds: [reqId] };
      }
      // Default: list
      const tabs = await chrome.tabs.query({});
      const lines = tabs.map((t) => {
        const meta = ownedTabs.get(t.id);
        const marker = meta
          ? meta.sessionId === sessionId
            ? "* "
            : "~ "
          : "  ";
        return `${marker}t${t.id} ${t.active ? "[active] " : ""}${t.title || "(untitled)"} — ${t.url || ""}`;
      });
      return {
        text: lines.length ? lines.join("\n") : "(no tabs)",
        managedCount: ownedTabs.size,
      };
    }

    case "browser_navigate": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      if (args.go === "back") {
        await chrome.tabs.goBack(tabId).catch(() => {});
      } else if (args.go === "forward") {
        await chrome.tabs.goForward(tabId).catch(() => {});
      } else if (args.go === "reload") {
        await chrome.tabs.reload(tabId);
      } else if (args.url) {
        await chrome.tabs.update(tabId, { url: normalizeURL(args.url) });
      } else {
        throw Object.assign(new Error("Provide url or go (back/forward/reload)."), { code: "BAD_ARGS" });
      }
      await waitForTabComplete(tabId);
      tabRefs.delete(tabId);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId, fullSnapshot: true };
    }

    case "browser_snapshot": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      const res = await snapshotOfTab(tabId, {
        interactive: Boolean(args.interactive),
        ref: args.ref,
        maxChars: args.maxChars,
      });
      return { ...res, ownedTabId: tabId, fullSnapshot: true };
    }

    case "browser_click": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      let cx;
      let cy;
      if (args.ref) {
        if (args.x !== undefined || args.y !== undefined) {
          throw Object.assign(new Error("Provide either ref or x/y coordinates, not both."), { code: "BAD_ARGS" });
        }
        const refMeta = tabRefs.get(tabId)?.get(args.ref);
        const target = await resolveRef(tabId, refMeta);
        if (!target.box) {
          throw Object.assign(new Error(`Element ${args.ref} has no visible bounding box.`), { code: "UNACTIONABLE" });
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
        throw Object.assign(new Error("Provide either ref or non-negative viewport coordinates x and y."), { code: "BAD_ARGS" });
      }
      await dispatchMouseClick(tabId, cx, cy, {
        double: Boolean(args.double),
        button: args.button || "left",
        modifiers: args.modifiers,
      });
      await waitForPageSettle(tabId);
      const res = await snapshotOfTab(tabId);
      if (args.screenshot) res.image = await captureScreenshot(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_type": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const refMeta = tabRefs.get(tabId)?.get(args.ref);
      const target = await resolveRef(tabId, refMeta);
      await typeIntoElement(tabId, target, args.text, {
        clear: args.clear !== false,
        slowly: Boolean(args.slowly),
        submit: Boolean(args.submit),
      });
      await waitForPageSettle(tabId);
      const res = await snapshotOfTab(tabId);
      if (args.screenshot) res.image = await captureScreenshot(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_press": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      if (args.ref) {
        const refMeta = tabRefs.get(tabId)?.get(args.ref);
        const target = await resolveRef(tabId, refMeta);
        if (target.box) await dispatchMouseClick(tabId, target.box.cx, target.box.cy);
      }
      await dispatchKeyChord(tabId, args.key);
      await waitForPageSettle(tabId);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_hover": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const refMeta = tabRefs.get(tabId)?.get(args.ref);
      const target = await resolveRef(tabId, refMeta);
      if (!target.box) {
        throw Object.assign(new Error(`Element ${args.ref} is not visible.`), { code: "UNACTIONABLE" });
      }
      await sendCDP(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: target.box.cx,
        y: target.box.cy,
      });
      await sleep(180);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_select": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const refMeta = tabRefs.get(tabId)?.get(args.ref);
      const target = await resolveRef(tabId, refMeta);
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
      await waitForPageSettle(tabId);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_scroll": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const direction = args.direction || "down";
      const amount = Number(args.amount) || 560;
      const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
      const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
      if (args.ref) {
        const refMeta = tabRefs.get(tabId)?.get(args.ref);
        const target = await resolveRef(tabId, refMeta);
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
      await sleep(160);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_upload": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const refMeta = tabRefs.get(tabId)?.get(args.ref);
      const target = await resolveRef(tabId, refMeta);
      const files = Array.isArray(args.paths) ? args.paths.map(String) : [];
      await sendCDP(tabId, "DOM.setFileInputFiles", {
        backendNodeId: target.backendDOMNodeId,
        files,
      });
      await waitForPageSettle(tabId);
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_wait": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      if (args.seconds) {
        const sec = Math.min(60, Math.max(0.1, Number(args.seconds)));
        await sleep(sec * 1000);
        const res = await snapshotOfTab(tabId);
        return { ...res, ownedTabId: tabId };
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
      const res = await snapshotOfTab(tabId);
      return { ...res, ownedTabId: tabId };
    }

    case "browser_screenshot": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      let clip;
      if (args.ref) {
        const refMeta = tabRefs.get(tabId)?.get(args.ref);
        const target = await resolveRef(tabId, refMeta);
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

    case "browser_evaluate": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      let objectId;
      if (args.ref) {
        const refMeta = tabRefs.get(tabId)?.get(args.ref);
        const target = await resolveRef(tabId, refMeta);
        objectId = target.objectId;
      }
      const value = await evaluateScript(tabId, args.script, objectId);
      return {
        ownedTabId: tabId,
        tabId,
        text: value === undefined ? "undefined" : JSON.stringify(value, null, 2),
      };
    }

    case "browser_text": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const maxChars = Math.max(500, Math.min(200000, Number(args.maxChars) || 40000));
      const val = await evaluateScript(tabId, `() => document.body?.innerText || ""`);
      const text = String(val || "");
      return {
        ownedTabId: tabId,
        tabId,
        text: text.length > maxChars ? text.slice(0, maxChars) + "\n... (truncated)" : text,
      };
    }

    case "browser_console": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const level = args.level || "all";
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      let items = tabConsole.get(tabId) || [];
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

    case "browser_dialog": {
      const tabId = await resolveSessionTab(sessionId, args.tab);
      await ensureAttached(tabId);
      const accept = args.accept !== false;
      const promptText = args.promptText;
      if (tabDialogs.has(tabId)) {
        await sendCDP(tabId, "Page.handleJavaScriptDialog", { accept, promptText });
        tabDialogs.delete(tabId);
        await waitForPageSettle(tabId);
        const res = await snapshotOfTab(tabId);
        return { ...res, ownedTabId: tabId };
      }
      tabNextDialogAction.set(tabId, { accept, promptText });
      return { ownedTabId: tabId, tabId, text: "Armed handler for the next dialog." };
    }

    default:
      throw Object.assign(new Error(`Unknown browser tool: ${tool}`), { code: "BAD_ARGS" });
  }
}

// ============================================================================
// WebSocket Bridge to Local Clowder Server
// ============================================================================

function connectWS() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const url = `${GATEWAY.replace(/\/$/, "")}/api/v1/browser/ws`;
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    connected = true;
    reconnectDelayMs = 1000;
    sendWS({
      type: "hello",
      version: VERSION,
      browser: browserName(),
      managedCount: ownedTabs.size,
    });
    pushStatus();
    while (connectWaiters.length > 0) {
      const fn = connectWaiters.shift();
      try { fn(true); } catch { /* ignore */ }
    }
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "ping") {
      sendWS({ type: "pong" });
      return;
    }

    if (msg.type === "capture_ack") {
      const pending = pendingCaptures.get(msg.id);
      if (pending) {
        pendingCaptures.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve({
            ok: true,
            captureId: msg.captureId || "",
            deduplicated: Boolean(msg.deduplicated),
          });
        } else {
          pending.reject(new Error(msg.error || "猫咖未能收下这条见闻"));
        }
      }
      return;
    }

    if (msg.type === "reap_session") {
      const closed = await reapSession(msg.sessionId);
      if (msg.id) sendWS({ type: "result", id: msg.id, result: { closedTabIds: closed } });
      return;
    }

    if (msg.type === "reap_tabs") {
      const closed = await closeOwnedTabIds(msg.tabIds || []);
      if (msg.id) sendWS({ type: "result", id: msg.id, result: { closedTabIds: closed } });
      return;
    }

    if (msg.type === "clean_all") {
      const closed = await cleanAllOwnedTabs();
      if (msg.id) sendWS({ type: "result", id: msg.id, result: { closedTabIds: closed } });
      return;
    }

    if (msg.type === "call") {
      try {
        const result = await executeTool(msg.sessionId || "default", msg.tool, msg.args || {});
        sendWS({ type: "result", id: msg.id, result });
      } catch (err) {
        sendWS({
          type: "result",
          id: msg.id,
          error: {
            code: err?.code || "SCRIPT_ERROR",
            message: String(err?.message || err),
          },
        });
      }
    }
  };

  ws.onclose = () => {
    connected = false;
    ws = null;
    for (const [id, pending] of pendingCaptures.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("与本机猫咖连接已断开"));
      pendingCaptures.delete(id);
    }
    updateBadge();
    scheduleReconnect();
  };

  ws.onerror = () => {
    ws?.close();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelayMs = Math.min(10000, Math.round(reconnectDelayMs * 1.5));
    connectWS();
  }, reconnectDelayMs);
}

// MV3 keepalive alarm
chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_KEEPALIVE) {
    if (!connected) connectWS();
    else sendWS({ type: "ping" });
  }
});

// ============================================================================
// Silent Input Capture (page / selection / quick note)
// ============================================================================

const MENU_CAPTURE_PAGE = "clowder-capture-page";
const MENU_CAPTURE_SELECTION = "clowder-capture-selection";

function setupContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_CAPTURE_PAGE,
      title: "收进猫咖见闻（整页）",
      contexts: ["page"],
      documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
    chrome.contextMenus.create({
      id: MENU_CAPTURE_SELECTION,
      title: "将选中段落收进猫咖见闻",
      contexts: ["selection"],
      documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
  });
}

function isCapturableURL(raw) {
  return /^https?:\/\//i.test(String(raw || "").trim());
}

function flashBadge(text, color) {
  if (badgeFlashTimer) {
    clearTimeout(badgeFlashTimer);
    badgeFlashTimer = null;
  }
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  badgeFlashTimer = setTimeout(() => {
    badgeFlashTimer = null;
    updateBadge();
  }, 2400);
}

function ensureConnected(timeoutMs = 3500) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(true);
  }
  connectWS();
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      const idx = connectWaiters.indexOf(done);
      if (idx >= 0) connectWaiters.splice(idx, 1);
      done(Boolean(ws && ws.readyState === WebSocket.OPEN));
    }, timeoutMs);
    connectWaiters.push(done);
  });
}

async function extractTabContent(tabId, { selectionOnly = false } = {}) {
  if (!tabId || !chrome.scripting) {
    return { title: "", selection: "", excerpt: "" };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [Boolean(selectionOnly)],
      func: (onlySelection) => {
        const title = String(document.title || "").trim().slice(0, 200);
        const selection = String(window.getSelection?.()?.toString() || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 4000);
        // When user explicitly selected text (or caller asked for selection-only preview),
        // never scrape neighboring page content or full DOM.
        if (onlySelection || selection) {
          return { title, selection, excerpt: "" };
        }
        const root =
          document.querySelector("#js_content") ||
          document.querySelector("article") ||
          document.querySelector("main") ||
          document.querySelector("[role='main']") ||
          document.body;
        if (!root) {
          return { title, selection: "", excerpt: "" };
        }
        const SKIP_TAGS = new Set([
          "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "NAV", "FOOTER", "ASIDE",
          "IFRAME", "TEMPLATE", "OBJECT", "EMBED",
        ]);
        const BLOCK_TAGS = new Set([
          "P", "DIV", "SECTION", "ARTICLE", "H1", "H2", "H3", "H4", "H5", "H6",
          "LI", "TR", "BLOCKQUOTE", "PRE", "BR", "HR", "DT", "DD", "FIGCAPTION",
        ]);
        const isHiddenEl = (el) => {
          if (!el || el.nodeType !== 1) return false;
          if (SKIP_TAGS.has(el.tagName)) return true;
          if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
          const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (!st) return false;
          return (
            st.display === "none" ||
            st.visibility === "hidden" ||
            st.visibility === "collapse" ||
            Number(st.opacity) === 0
          );
        };
        for (let anc = root; anc && anc.nodeType === 1; anc = anc.parentElement) {
          if (isHiddenEl(anc)) {
            return { title, selection: "", excerpt: "" };
          }
        }
        const walker = document.createTreeWalker(
          root,
          NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
          {
            acceptNode(node) {
              if (node.nodeType === 1) {
                return isHiddenEl(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
              }
              return NodeFilter.FILTER_ACCEPT;
            },
          },
        );
        const parts = [];
        let total = 0;
        let lastBlock = null;
        while (walker.nextNode() && total < 6400) {
          const text = String(walker.currentNode.nodeValue || "").replace(/\s+/g, " ").trim();
          if (!text) continue;
          let block = walker.currentNode.parentElement;
          while (block && block !== root && !BLOCK_TAGS.has(block.tagName)) {
            block = block.parentElement;
          }
          if (parts.length > 0) {
            parts.push(block !== lastBlock ? "\n" : " ");
          }
          parts.push(text);
          total += text.length + 1;
          lastBlock = block;
        }
        const excerpt = parts
          .join("")
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim()
          .slice(0, 6000);
        return { title, selection: "", excerpt };
      },
    });
    const first = results?.[0]?.result;
    if (first && typeof first === "object") {
      return {
        title: String(first.title || ""),
        selection: String(first.selection || ""),
        excerpt: String(first.excerpt || ""),
      };
    }
  } catch {
    // Restricted pages or transient injection errors fall back to tab metadata.
  }
  return { title: "", selection: "", excerpt: "" };
}

async function sendCaptureToClowder(payload) {
  const ready = await ensureConnected(3500);
  if (!ready || !ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("未连接到本机猫咖服务，请确认 clowder 正在运行");
  }
  const reqId = `cap_${Date.now()}_${++captureSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCaptures.delete(reqId);
      reject(new Error("保存见闻超时，请确认本机猫咖服务正常"));
    }, 5000);
    pendingCaptures.set(reqId, { resolve, reject, timer });
    sendWS({ type: "capture", id: reqId, capture: payload });
  });
}

async function captureTabAndSend(tab, { note = "", selectionOverride = "", kindOverride = "", urlFallback = "" } = {}) {
  const trimmedNote = String(note || "").trim();
  const rawURL = isCapturableURL(tab?.url || urlFallback) ? String(tab?.url || urlFallback).trim() : "";
  if (!rawURL && !trimmedNote) {
    throw new Error("当前页面不支持采集，请切到网页或输入一句附言");
  }
  let title = rawURL ? String(tab?.title || "").trim().slice(0, 200) : "";
  let selection = String(selectionOverride || "").trim().slice(0, 4000);
  let excerpt = "";
  const isExplicitSelection = kindOverride === "selection" || Boolean(selection);
  if (rawURL && tab?.id && !isExplicitSelection) {
    const extracted = await extractTabContent(tab.id, { selectionOnly: false });
    if (!title && extracted.title) title = extracted.title;
    if (extracted.selection) {
      selection = extracted.selection;
    } else {
      excerpt = extracted.excerpt;
    }
  }
  const kind = kindOverride || (selection ? "selection" : rawURL ? "page" : "note");
  const res = await sendCaptureToClowder({ kind, url: rawURL, title, selection, excerpt, note: trimmedNote });
  flashBadge("✓", "#0f7b6c");
  return res;
}

async function captureActiveTab(opts = {}) {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (opts.preview && (active?.id !== opts.preview.tabId ||
      (isCapturableURL(active?.url) ? active.url : "") !== opts.preview.url)) {
    throw new Error("页面已变化，请重新打开扩展确认");
  }
  return captureTabAndSend(active, opts);
}

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_CAPTURE_PAGE && info.menuItemId !== MENU_CAPTURE_SELECTION) {
      return;
    }
    try {
      const sel = info.menuItemId === MENU_CAPTURE_SELECTION ? String(info.selectionText || "").trim() : "";
      await captureTabAndSend(tab, {
        selectionOverride: sel,
        kindOverride: sel ? "selection" : "page",
        urlFallback: info.pageUrl || "",
      });
    } catch {
      flashBadge("!", "#d94343");
    }
  });
}

if (chrome.commands) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "capture-active-page") return;
    try {
      await captureActiveTab();
    } catch {
      flashBadge("!", "#d94343");
    }
  });
}

// Popup messages
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "popup_status") {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([active]) => {
      const activeManaged = Boolean(active && ownedTabs.has(active.id));
      const capturable = Boolean(active && isCapturableURL(active.url));
      let selection = "";
      if (capturable && active.id) {
        const extracted = await extractTabContent(active.id, { selectionOnly: true });
        selection = extracted.selection;
      }
      sendResponse({
        connected,
        version: VERSION,
        gateway: GATEWAY,
        managedCount: ownedTabs.size,
        activeTabId: active?.id || null,
        activeManaged,
        activeTab: {
          capturable,
          url: capturable ? String(active.url || "") : "",
          title: capturable ? String(active.title || "") : "",
          selection,
        },
      });
    });
    return true;
  }
  if (msg?.type === "popup_capture") {
    captureActiveTab({ note: msg.note || "", preview: msg, selectionOverride: msg.selection })
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg?.type === "popup_keep_active") {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([active]) => {
      if (active && ownedTabs.has(active.id)) {
        releaseOwnership(active.id, "kept_via_popup");
        await chrome.tabs.ungroup([active.id]).catch(() => {});
      }
      sendResponse({ ok: true, managedCount: ownedTabs.size });
    });
    return true;
  }
  if (msg?.type === "popup_clean_all") {
    cleanAllOwnedTabs().then((closed) => {
      sendResponse({ ok: true, closedCount: closed.length, managedCount: ownedTabs.size });
    });
    return true;
  }
  if (msg?.type === "popup_reconnect") {
    connectWS();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
  connectWS();
});
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  connectWS();
});
setupContextMenus();
connectWS();
