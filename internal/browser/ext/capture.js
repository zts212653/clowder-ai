// Silent input capture (page / selection / quick note) for Clowder Browser extension.

export const MENU_CAPTURE_PAGE = "clowder-capture-page";
export const MENU_CAPTURE_SELECTION = "clowder-capture-selection";

export function setupContextMenus() {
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

export function isCapturableURL(raw) {
  return /^https?:\/\//i.test(String(raw || "").trim());
}

// Executed inside the target tab via chrome.scripting.executeScript (must remain self-contained).
function scrapePageInTab(onlySelection) {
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
}

export async function extractTabContent(tabId, { selectionOnly = false } = {}) {
  if (!tabId || !chrome.scripting) {
    return { title: "", selection: "", excerpt: "" };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [Boolean(selectionOnly)],
      func: scrapePageInTab,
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

export async function captureTabAndSend(
  tab,
  { sendCapture, flashBadge },
  { note = "", selectionOverride = "", kindOverride = "", urlFallback = "" } = {},
) {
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
  const res = await sendCapture({ kind, url: rawURL, title, selection, excerpt, note: trimmedNote });
  flashBadge("✓", "#0f7b6c");
  return res;
}

export async function captureActiveTab(io, opts = {}) {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    opts.preview &&
    (active?.id !== opts.preview.tabId ||
      (isCapturableURL(active?.url) ? active.url : "") !== opts.preview.url)
  ) {
    throw new Error("页面已变化，请重新打开扩展确认");
  }
  return captureTabAndSend(active, io, opts);
}
