import { GATEWAY } from "./config.js";
import { sendCDP, waitForTabComplete } from "./cdp.js";
import { captureSnapshot } from "./snapshot.js";
import { executeTool } from "./tools.js";
import {
  MENU_CAPTURE_PAGE,
  MENU_CAPTURE_SELECTION,
  captureActiveTab,
  captureTabAndSend,
  extractTabContent,
  isCapturableURL,
  setupContextMenus,
} from "./capture.js";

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
  if (!connected || count <= 0) {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
    return;
  }
  chrome.action.setBadgeText({ text: String(count) }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#171715" }).catch(() => {});
}

function clearFocusTimer(tabId) {
  const timer = focusTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    focusTimers.delete(tabId);
  }
}

function dropOwnershipState(tabId) {
  const meta = ownedTabs.get(tabId);
  ownedTabs.delete(tabId);
  clearFocusTimer(tabId);
  if (meta && sessionActiveTab.get(meta.sessionId) === tabId) {
    sessionActiveTab.delete(meta.sessionId);
  }
  return meta;
}

function releaseOwnership(tabId, reason = "user") {
  if (!ownedTabs.has(tabId)) return false;
  const meta = dropOwnershipState(tabId);
  sendWS({ type: "tab_released", tabId, sessionId: meta?.sessionId || "", reason });
  pushStatus();
  return true;
}

function appendTabLog(tabId, kind, level, text) {
  const list = tabConsole.get(tabId) || [];
  list.push({ kind, level, text, ts: Date.now() });
  if (list.length > 200) list.splice(0, list.length - 200);
  tabConsole.set(tabId, list);
}

// ============================================================================
// Chrome lifecycle & human anti-accident guardrails
// ============================================================================

chrome.tabs.onRemoved.addListener((tabId) => {
  clearFocusTimer(tabId);
  attachedTabs.delete(tabId);
  tabRefs.delete(tabId);
  tabConsole.delete(tabId);
  tabDialogs.delete(tabId);
  tabNextDialogAction.delete(tabId);
  if (ownedTabs.has(tabId)) {
    dropOwnershipState(tabId);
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
    const text = (params.args || [])
      .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
      .join(" ");
    appendTabLog(tabId, "console", params.type || "log", text);
  } else if (method === "Runtime.exceptionThrown") {
    const text =
      params.exceptionDetails?.exception?.description ||
      params.exceptionDetails?.text ||
      "Uncaught exception";
    appendTabLog(tabId, "error", "error", text);
  } else if (method === "Network.loadingFailed") {
    appendTabLog(tabId, "network", "error", `${params.errorText || "Network error"} (${params.type || "resource"})`);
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
  const groupId = sessionGroups.get(sessionId);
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
  ownedTabs.set(tabId, { sessionId, refSession: sessionId, groupId, createdAt: now, lastUsedAt: now });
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
  const id = await selectSessionTab(sessionId, requestedTabArg);
  const meta = ownedTabs.get(id);
  if (meta && meta.refSession !== sessionId) {
    tabRefs.delete(id);
    meta.refSession = sessionId;
  }
  return id;
}

async function selectSessionTab(sessionId, requestedTabArg) {
  const reqId = parseTabId(requestedTabArg);
  if (reqId) {
    if (ownedTabs.has(reqId)) {
      ownedTabs.get(reqId).lastUsedAt = Date.now();
      sessionActiveTab.set(sessionId, reqId);
      return reqId;
    }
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

  return openOwnedTab(sessionId, "about:blank", false);
}

async function closeOwnedTabIds(tabIds) {
  const closed = [];
  for (const tabId of tabIds) {
    if (!ownedTabs.has(tabId)) continue;
    dropOwnershipState(tabId);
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

async function snapshotOfTab(tabId, opts = {}) {
  await ensureAttached(tabId);
  const tab = await chrome.tabs.get(tabId);
  const prevRefs = tabRefs.get(tabId) || new Map();
  const mode = "interactive" in opts ? { interactive: opts.interactive, maxChars: opts.maxChars } : prevRefs.mode || {};
  const start = Date.now();
  const snap = await captureSnapshot((m, p) => sendCDP(tabId, m, p), {
    ...mode,
    ...opts,
    prevRefs,
  });
  if (snap.error) {
    throw Object.assign(new Error(snap.error.message), { code: snap.error.code });
  }
  if (!opts.ref) {
    snap.refs.mode = mode;
    tabRefs.set(tabId, snap.refs);
  } else {
    for (const [ref, meta] of snap.refs) prevRefs.set(ref, meta);
  }
  return {
    tabId,
    url: tab.url || "",
    title: tab.title || "",
    snapshot: snap.text,
    mode: JSON.stringify([!!mode.interactive, mode.maxChars || 0]),
    scoped: !!opts.ref,
    timing: [0, 0, Date.now() - start],
    dialog: tabDialogs.get(tabId) || null,
  };
}

const toolContext = {
  ownedTabs,
  sessionActiveTab,
  tabRefs,
  tabConsole,
  tabDialogs,
  tabNextDialogAction,
  ensureAttached,
  openOwnedTab,
  resolveSessionTab,
  closeOwnedTabIds,
  snapshotOfTab,
  normalizeURL,
  parseTabId,
};

// ============================================================================
// WebSocket Bridge to Local Clowder Server
// ============================================================================

async function handleWSMessage(msg) {
  if (msg.type === "ping") {
    sendWS({ type: "pong" });
    return;
  }
  if (msg.type === "capture_ack") {
    const pending = pendingCaptures.get(msg.id);
    if (!pending) return;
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
      const start = Date.now();
      const result = await executeTool(toolContext, msg.sessionId || "default", msg.tool, msg.args || {});
      result.timing ??= [0, 0, 0];
      const navigation = msg.tool === "browser_navigate" || (msg.tool === "browser_tabs" && msg.args?.action === "new");
      result.timing[navigation ? 0 : 1] = Date.now() - start - result.timing[2];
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
}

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
    await handleWSMessage(msg);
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
// Capture Transport & Popup Wiring
// ============================================================================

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

const captureIO = { sendCapture: sendCaptureToClowder, flashBadge };

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_CAPTURE_PAGE && info.menuItemId !== MENU_CAPTURE_SELECTION) {
      return;
    }
    try {
      const sel = info.menuItemId === MENU_CAPTURE_SELECTION ? String(info.selectionText || "").trim() : "";
      await captureTabAndSend(tab, captureIO, {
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
      await captureActiveTab(captureIO);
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
    captureActiveTab(captureIO, { note: msg.note || "", preview: msg, selectionOverride: msg.selection })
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
