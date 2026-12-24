/**
 * Lightweight runtime layout overflow probe & pseudo-long-text stress helper.
 *
 * Loaded lazily in dev mode or when the URL contains `?layout-audit` / `?stress=long`.
 * Exposes `window.__clowderLayoutAudit` for manual or browser-MCP automated sweeps.
 */

export type OverflowKind = "vertical-clip" | "horizontal-overflow" | "viewport-clip";

export interface ElementLayoutMetrics {
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  overflowX: string;
  overflowY: string;
  textOverflow: string;
  webkitLineClamp: string;
  position: string;
  zIndex: number;
  rectLeft: number;
  rectRight: number;
  rectWidth: number;
  rectHeight: number;
  viewportWidth: number;
  hasTextContent: boolean;
}

export interface LayoutIssue {
  kind: OverflowKind;
  selector: string;
  text: string;
  detail: string;
  element?: HTMLElement;
}

const OVERFLOW_TOLERANCE_PX = 2;

function isScrollableOverflow(val: string): boolean {
  return val === "auto" || val === "scroll" || val === "overlay";
}

function isLineClamped(metrics: ElementLayoutMetrics): boolean {
  const clamp = metrics.webkitLineClamp.trim();
  return clamp !== "" && clamp !== "none" && clamp !== "0";
}

/**
 * Pure overflow classifier used by both the DOM probe and unit tests.
 */
export function classifyElementOverflow(m: ElementLayoutMetrics): OverflowKind | null {
  if (m.rectWidth < 4 || m.rectHeight < 4 || m.clientWidth < 4 || m.clientHeight < 4) {
    return null;
  }

  // 1. Floating popover/menu/tooltip extending outside the viewport horizontally.
  if (
    (m.position === "fixed" || m.position === "absolute") &&
    m.zIndex >= 40 &&
    m.rectWidth < m.viewportWidth &&
    (m.rectLeft < -1 || m.rectRight > m.viewportWidth + 1)
  ) {
    return "viewport-clip";
  }

  if (!m.hasTextContent) return null;

  // 2. Non-scrolling box whose text wrapped or grew past its rigid height.
  if (
    !isScrollableOverflow(m.overflowY) &&
    !isLineClamped(m) &&
    m.scrollHeight > m.clientHeight + OVERFLOW_TOLERANCE_PX
  ) {
    return "vertical-clip";
  }

  // 3. Non-scrolling, non-ellipsized box whose text spills horizontally past its box.
  const isEllipsis = m.textOverflow === "ellipsis" && m.overflowX === "hidden";
  if (
    !isScrollableOverflow(m.overflowX) &&
    !isEllipsis &&
    m.overflowX !== "clip" &&
    m.scrollWidth > m.clientWidth + OVERFLOW_TOLERANCE_PX
  ) {
    return "horizontal-overflow";
  }

  return null;
}

/**
 * Deterministically stretches UI text (~1.6x with a long token) to surface
 * narrow containers and fixed-height wrapping bugs during dev sweeps.
 */
export function expandPseudoLongText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return raw;
  // Skip pure numbers, version-only counters, and already-long paragraphs.
  if (/^[\d.,:%+\-/\s]+$/.test(trimmed) || trimmed.length > 64) return raw;
  const lead = raw.match(/^\s*/)?.[0] ?? "";
  const tail = raw.match(/\s*$/)?.[0] ?? "";
  const isCJK = /[\u4e00-\u9fff]/.test(trimmed);
  const suffix = isCJK ? ` · ${trimmed.slice(0, 6)}${trimmed.slice(0, 4)}` : " (LongTestLabel)";
  return `${lead}${trimmed}${suffix}${tail}`;
}

const AUDIT_ATTR = "data-clowder-layout-audit";
const OVERLAY_ID = "clowder-layout-audit-bar";
const STYLE_ID = "clowder-layout-audit-style";

function describeElement(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : "";
  const classes = Array.from(el.classList)
    .filter((c) => !c.startsWith("clowder-audit"))
    .slice(0, 3)
    .map((c) => `.${c}`)
    .join("");
  return `${tag}${id}${classes}`;
}

function hasDirectVisibleText(el: HTMLElement): boolean {
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 0) {
      return true;
    }
  }
  // Ignore wrapper elements whose only overflow comes from hidden absolute popovers (e.g. hover tips).
  for (const child of Array.from(el.children)) {
    const childStyle = window.getComputedStyle(child);
    if (childStyle.position === "absolute" && (childStyle.opacity === "0" || childStyle.visibility === "hidden")) {
      return false;
    }
  }
  // Also allow inline wrappers like <button><span>text</span></button> when small leaf-like controls.
  if (el.children.length <= 4 && (el.innerText ?? "").trim().length > 0) {
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "A" || tag === "LABEL" || tag === "SPAN") {
      return true;
    }
  }
  return false;
}

function isHiddenOrIgnored(el: HTMLElement): boolean {
  if (el.id === OVERLAY_ID || el.closest(`#${OVERLAY_ID}`)) return true;
  if (el.closest("svg, pre, code, .cm-editor, .katex, .mermaid, textarea, input")) return true;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return true;
  }
  return false;
}

export function scanLayoutOverflows(root: HTMLElement = document.body): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const vw = window.innerWidth;
  const nodes = root.querySelectorAll<HTMLElement>("*");

  for (const el of Array.from(nodes)) {
    if (isHiddenOrIgnored(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;

    const cs = window.getComputedStyle(el);
    const zIndex = Number.parseInt(cs.zIndex, 10);
    const kind = classifyElementOverflow({
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
      overflowX: cs.overflowX,
      overflowY: cs.overflowY,
      textOverflow: cs.textOverflow,
      webkitLineClamp: (cs as CSSStyleDeclaration & { webkitLineClamp?: string }).webkitLineClamp ?? "",
      position: cs.position,
      zIndex: Number.isFinite(zIndex) ? zIndex : 0,
      rectLeft: rect.left,
      rectRight: rect.right,
      rectWidth: rect.width,
      rectHeight: rect.height,
      viewportWidth: vw,
      hasTextContent: hasDirectVisibleText(el),
    });

    if (!kind) continue;
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const detail =
      kind === "vertical-clip"
        ? `scrollH=${el.scrollHeight} > clientH=${el.clientHeight}`
        : kind === "horizontal-overflow"
          ? `scrollW=${el.scrollWidth} > clientW=${el.clientWidth}`
          : `rect=[${Math.round(rect.left)}, ${Math.round(rect.right)}] vs vw=${vw}`;

    issues.push({
      kind,
      selector: describeElement(el),
      text,
      detail,
      element: el,
    });
  }

  return issues;
}

class LayoutAuditController {
  private active = false;
  private stressEnabled = false;
  private originalTexts = new Map<Text, string>();
  private observer: MutationObserver | null = null;
  private timer: number | null = null;
  private bar: HTMLDivElement | null = null;

  private ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      [${AUDIT_ATTR}] {
        outline: 2px dashed #e11d48 !important;
        outline-offset: -1px !important;
      }
      [${AUDIT_ATTR}="viewport-clip"] {
        outline-color: #d97706 !important;
      }
      #${OVERLAY_ID} {
        position: fixed;
        right: 12px;
        bottom: 12px;
        z-index: 99999;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 8px;
        background: rgba(24, 24, 27, 0.92);
        color: #f4f4f5;
        font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, sans-serif;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
      }
      #${OVERLAY_ID} button {
        border: 1px solid rgba(255,255,255,0.2);
        background: rgba(255,255,255,0.08);
        color: #fff;
        border-radius: 5px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
      }
      #${OVERLAY_ID} button:hover {
        background: rgba(255,255,255,0.18);
      }
    `;
    document.head.appendChild(style);
  }

  private clearMarks() {
    for (const el of Array.from(document.querySelectorAll(`[${AUDIT_ATTR}]`))) {
      el.removeAttribute(AUDIT_ATTR);
    }
  }

  private renderBar(count: number) {
    if (!this.bar) {
      const bar = document.createElement("div");
      bar.id = OVERLAY_ID;
      document.body.appendChild(bar);
      this.bar = bar;
    }
    this.bar.innerHTML = "";
    const status = document.createElement("span");
    status.textContent = `Layout Audit: ${count} issue${count === 1 ? "" : "s"}`;
    status.style.color = count > 0 ? "#fda4af" : "#86efac";

    const stressBtn = document.createElement("button");
    stressBtn.type = "button";
    stressBtn.textContent = this.stressEnabled ? "Stress: ON" : "Stress: OFF";
    stressBtn.onclick = () => this.toggleStress();

    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.textContent = "Rescan";
    scanBtn.onclick = () => this.scan(true);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.onclick = () => this.stop();

    this.bar.append(status, stressBtn, scanBtn, closeBtn);
  }

  scan(logToConsole = false): LayoutIssue[] {
    this.clearMarks();
    const issues = scanLayoutOverflows(document.body);
    if (this.active) {
      for (const issue of issues) {
        issue.element?.setAttribute(AUDIT_ATTR, issue.kind);
      }
      this.renderBar(issues.length);
    }
    if (logToConsole) {
      console.table(
        issues.map(({ kind, selector, detail, text }) => ({ kind, selector, detail, text })),
      );
    }
    return issues;
  }

  toggleStress(force?: boolean): boolean {
    const next = force ?? !this.stressEnabled;
    if (next === this.stressEnabled) return this.stressEnabled;
    this.stressEnabled = next;
    if (next) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const textNode = node as Text;
        const parent = textNode.parentElement;
        if (
          parent &&
          !isHiddenOrIgnored(parent) &&
          !this.originalTexts.has(textNode) &&
          textNode.nodeValue
        ) {
          const stretched = expandPseudoLongText(textNode.nodeValue);
          if (stretched !== textNode.nodeValue) {
            this.originalTexts.set(textNode, textNode.nodeValue);
            textNode.nodeValue = stretched;
          }
        }
        node = walker.nextNode();
      }
    } else {
      for (const [textNode, orig] of this.originalTexts.entries()) {
        if (textNode.isConnected) {
          textNode.nodeValue = orig;
        }
      }
      this.originalTexts.clear();
    }
    this.scheduleScan();
    return this.stressEnabled;
  }

  private scheduleScan = () => {
    if (!this.active) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.scan(false);
    }, 160);
  };

  start(withStress = false) {
    this.ensureStyle();
    this.active = true;
    if (!this.observer) {
      this.observer = new MutationObserver(this.scheduleScan);
      this.observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style", "open"],
      });
      window.addEventListener("resize", this.scheduleScan);
    }
    if (withStress) {
      this.toggleStress(true);
    } else {
      this.scan(false);
    }
  }

  stop() {
    this.active = false;
    if (this.stressEnabled) this.toggleStress(false);
    this.clearMarks();
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    window.removeEventListener("resize", this.scheduleScan);
    this.bar?.remove();
    this.bar = null;
  }
}

declare global {
  interface Window {
    __clowderLayoutAudit?: LayoutAuditController;
  }
}

export function initLayoutAudit(): LayoutAuditController {
  if (!window.__clowderLayoutAudit) {
    window.__clowderLayoutAudit = new LayoutAuditController();
  }
  const params = new URLSearchParams(window.location.search);
  const wantStress = params.get("stress") === "long";
  const wantAudit = params.has("layout-audit") || wantStress;
  if (wantAudit) {
    window.setTimeout(() => window.__clowderLayoutAudit?.start(wantStress), 350);
  }
  return window.__clowderLayoutAudit;
}
