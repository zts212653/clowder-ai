import type { Locale } from "../../lib/api.ts";
import { tr } from "../../lib/i18n.ts";

export type VisualResourceKind = "script" | "style";
export type VisualResourceStatus = "offline" | "failed" | "blocked" | "timeout";

export interface VisualResourceNotice {
  status: VisualResourceStatus;
  kind: VisualResourceKind;
}

/** Time budget for an external script/stylesheet inside the sandbox before warning. */
export const VISUAL_RESOURCE_TIMEOUT_MS = 8000;

/**
 * Validates resource-warning messages coming from the sandboxed preview iframe.
 * The caller must additionally verify `MessageEvent.source` matches the live iframe window.
 */
export function parseVisualResourceNotice(
  data: unknown,
  frameId: string,
): VisualResourceNotice | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.__clowderVisual !== true || msg.id !== frameId || msg.type !== "resource") return null;
  if (msg.kind !== "script" && msg.kind !== "style") return null;
  if (
    msg.status !== "offline" &&
    msg.status !== "failed" &&
    msg.status !== "blocked" &&
    msg.status !== "timeout"
  ) {
    return null;
  }
  return { status: msg.status, kind: msg.kind };
}

export function formatVisualResourceNotice(
  notice: VisualResourceNotice,
  locale?: Locale,
): string {
  const isScript = notice.kind === "script";
  if (notice.status === "offline") {
    return isScript
      ? tr(
          "当前处于离线状态，外部脚本未能加载，预览可能不完整。",
          "You're offline — external script could not load, so the preview may be incomplete.",
          locale,
        )
      : tr(
          "当前处于离线状态，外部样式未能加载，预览可能不完整。",
          "You're offline — external stylesheet could not load, so the preview may be incomplete.",
          locale,
        );
  }
  if (notice.status === "blocked") {
    return isScript
      ? tr(
          "外部脚本被安全策略拦截，预览可能不完整。",
          "External script was blocked by the security policy, so the preview may be incomplete.",
          locale,
        )
      : tr(
          "外部样式被安全策略拦截，预览可能不完整。",
          "External stylesheet was blocked by the security policy, so the preview may be incomplete.",
          locale,
        );
  }
  if (notice.status === "timeout") {
    return isScript
      ? tr(
          "外部脚本加载超时，预览可能不完整。",
          "External script timed out while loading, so the preview may be incomplete.",
          locale,
        )
      : tr(
          "外部样式加载超时，预览可能不完整。",
          "External stylesheet timed out while loading, so the preview may be incomplete.",
          locale,
        );
  }
  return isScript
    ? tr(
        "外部脚本加载失败，预览可能不完整。",
        "External script failed to load, so the preview may be incomplete.",
        locale,
      )
    : tr(
        "外部样式加载失败，预览可能不完整。",
        "External stylesheet failed to load, so the preview may be incomplete.",
        locale,
      );
}

const VISUAL_MEASURE_BRIDGE_SNIPPET = `  function post(type, payload) {
    try {
      window.parent.postMessage(Object.assign({ __clowderVisual: true, id: FRAME_ID, type: type }, payload || {}), "*");
    } catch (e) {}
  }
  var lastH = null;
  var viewportStage = false;
  function hasViewportLayout(body, preview) {
    // A fixed stage may contribute nothing to body height. Check its bounds to exclude toolbars.
    var clipped = window.getComputedStyle(document.documentElement).overflowY === "hidden" ||
      window.getComputedStyle(body).overflowY === "hidden";
    for (var node of [body].concat(Array.from(body.children))) {
      var rect = node.getBoundingClientRect();
      if (rect.width < window.innerWidth * 0.8 || !rect.height) continue;
      var css = window.getComputedStyle(node);
      if (css.position === "fixed" && Math.abs(rect.top) <= 1 && Math.abs(rect.height - window.innerHeight) <= 1) return true;
      if (clipped && css.overflowY === "hidden" && node.scrollHeight > node.clientHeight && rect.height < preview) return true;
    }
    // Computed heights lose their units. Check matched declarations, not examples or unused CSS.
    function viewportUnits(style) {
      return /^100[dsl]?vh$/i.test(style.height) || /^100[dsl]?vh$/i.test(style.minHeight);
    }
    function visibleStage(el) {
      // During a width change the old viewport height persists until the parent resizes.
      return el.offsetWidth >= window.innerWidth * 0.8 && el.offsetHeight > 0 &&
        (el.offsetHeight <= preview || (viewportStage && el.offsetHeight === window.innerHeight));
    }
    for (var el of document.querySelectorAll("[style]")) {
      if (viewportUnits(el.style) && visibleStage(el)) return true;
    }
    for (var sheet of document.styleSheets) {
      if (!sheet.ownerNode || sheet.ownerNode.tagName !== "STYLE" || sheet.disabled) continue;
      for (var rule of sheet.cssRules) {
        if (!rule.selectorText || !rule.style || !viewportUnits(rule.style)) continue;
        if (Array.from(document.querySelectorAll(rule.selectorText)).some(visibleStage)) return true;
      }
    }
    return false;
  }
  function measure() {
    var body = document.body;
    if (!body) return;
    var rectH = body.getBoundingClientRect ? body.getBoundingClientRect().height : 0;
    var h = Math.ceil(Math.max(body.scrollHeight, body.offsetHeight, rectH));
    // Feeding 100vh + a footer back as the next viewport height would grow on every resize.
    var preview = Math.max(420, Math.ceil(window.innerWidth * 9 / 16));
    viewportStage = hasViewportLayout(body, preview);
    if (viewportStage) h = preview;
    if (lastH === null || Math.abs(h - lastH) > 1) {
      lastH = h;
      post("resize", { height: h });
    }
  }
  window.addEventListener("resize", measure);
  window.clowder = {
    fill: function (text) {
      if (typeof text === "string" && text.trim()) post("fill", { text: text });
    },
    send: function (text) {
      if (typeof text === "string" && text.trim()) post("send", { text: text });
    },
    notifyHeight: measure
  };
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var d = ev.data;
    if (d && d.__clowderTheme && typeof d.css === "string") {
      var el = document.getElementById("clowder-theme-vars");
      if (el) el.textContent = d.css;
    }
  });
  window.addEventListener("DOMContentLoaded", function () {
    measure();
    if (typeof ResizeObserver !== "undefined" && document.body) {
      new ResizeObserver(measure).observe(document.body);
    }
    setTimeout(measure, 120);
    setTimeout(measure, 500);
  });
  window.addEventListener("load", function () {
    measure();
    setTimeout(measure, 250);
  });`;

const VISUAL_RESOURCE_GUARD_BODY = `    var reported = false;
    var pending = [];
    var started = false;

    function postResource(status, kind) {
      if (reported) return;
      reported = true;
      post("resource", { status: status, kind: kind });
    }

    function isOffline() {
      try {
        return typeof navigator !== "undefined" && !!navigator && navigator.onLine === false;
      } catch (e) {
        return false;
      }
    }

    function describeResource(el) {
      if (!el || el.nodeType !== 1) return null;
      var tag = String(el.tagName || "").toLowerCase();
      function getAttr(name) {
        try {
          return el.getAttribute ? el.getAttribute(name) : el[name];
        } catch (e) {
          return null;
        }
      }
      if (tag === "script") {
        var type = String(getAttr("type") || "").trim().toLowerCase();
        if (
          type &&
          type !== "module" &&
          type !== "text/javascript" &&
          type !== "application/javascript" &&
          type !== "text/ecmascript" &&
          type !== "application/ecmascript"
        ) {
          return null;
        }
        var src = getAttr("src");
        if (src !== null && src !== undefined && String(src).trim()) {
          return { kind: "script", url: String(src).trim() };
        }
        return null;
      }
      if (tag === "link") {
        var rel = String(getAttr("rel") || "").toLowerCase();
        var href = getAttr("href");
        if (
          rel.indexOf("stylesheet") !== -1 &&
          href !== null &&
          href !== undefined &&
          String(href).trim()
        ) {
          return { kind: "style", url: String(href).trim() };
        }
      }
      return null;
    }

    function track(el) {
      var info = describeResource(el);
      if (!info) return;
      for (var i = 0; i < pending.length; i++) {
        if (pending[i].el === el) return;
      }
      var entry = { el: el, kind: info.kind, done: false, timer: 0 };
      pending.push(entry);
      function clearTimer() {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = 0;
        }
      }
      if (el.addEventListener) {
        el.addEventListener("load", function () {
          if (entry.done) return;
          entry.done = true;
          clearTimer();
        });
        el.addEventListener("error", function () {
          if (entry.done) return;
          entry.done = true;
          clearTimer();
          postResource(isOffline() ? "offline" : "failed", info.kind);
        });
      }
      entry.timer = setTimeout(function () {
        if (entry.done) return;
        entry.done = true;
        entry.timer = 0;
        postResource(isOffline() ? "offline" : "timeout", info.kind);
      }, TIMEOUT_MS);
    }

    function scanNode(node) {
      if (!node) return;
      if (node.nodeType === 1) {
        track(node);
      }
      try {
        if (node.querySelectorAll) {
          var list = node.querySelectorAll("script[src], link[rel]");
          for (var i = 0; i < list.length; i++) track(list[i]);
        }
      } catch (e) {}
    }

    function startObserver() {
      if (started) return;
      started = true;
      try {
        if (typeof MutationObserver !== "undefined") {
          var mo = new MutationObserver(function (records) {
            for (var i = 0; i < records.length; i++) {
              var added = records[i].addedNodes || [];
              for (var j = 0; j < added.length; j++) scanNode(added[j]);
            }
          });
          mo.observe(document, { childList: true, subtree: true });
        }
      } catch (e) {}
      if (typeof MutationObserver === "undefined" && document.addEventListener) {
        document.addEventListener("DOMContentLoaded", function () {
          scanNode(document);
        });
      }
    }

    window.addEventListener("error", function (ev) {
      var info = describeResource(ev && ev.target);
      if (info) postResource(isOffline() ? "offline" : "failed", info.kind);
    }, true);

    function onPolicyViolation(ev) {
      try {
        var directive = String(
          (ev && (ev.effectiveDirective || ev.violatedDirective)) || "",
        ).toLowerCase();
        var kind =
          directive.indexOf("script-src") === 0
            ? "script"
            : directive.indexOf("style-src") === 0
              ? "style"
              : "";
        if (!kind) return;
        postResource("blocked", kind);
      } catch (e) {}
    }
    if (document.addEventListener) {
      document.addEventListener("securitypolicyviolation", onPolicyViolation, true);
    }
    window.addEventListener("securitypolicyviolation", onPolicyViolation, true);

    startObserver();
    scanNode(document);`;

/**
 * Builds the sandboxed preview prelude script: height measurement, clowder bridge,
 * theme sync, and the passive resource guard for external scripts/styles.
 *
 * The guard only observes events/DOM inside its own iframe and `navigator.onLine`;
 * it never probes the network and never reads cross-origin DOM.
 */
export function buildVisualBridgeScript(frameId: string): string {
  const safeId = JSON.stringify(frameId).replace(/</g, "\\u003c");
  return `(function () {
  var FRAME_ID = ${safeId};
${VISUAL_MEASURE_BRIDGE_SNIPPET}

  /* Passive offline/failure guard for external scripts and stylesheets. */
  (function () {
    var TIMEOUT_MS = ${VISUAL_RESOURCE_TIMEOUT_MS};
${VISUAL_RESOURCE_GUARD_BODY}
  })();
})()`;
}
