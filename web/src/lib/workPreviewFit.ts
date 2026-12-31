/**
 * Adaptive width-fit layout & sandboxed overflow-probe utilities for HTML work previews.
 *
 * Keeps the iframe strictly sandboxed (`allow-scripts allow-downloads`, never `allow-same-origin`)
 * while measuring whether a wide HTML prototype overflows or squishes inside a narrow right pane.
 */

import { tr } from "./i18n.ts";

export type WorkPreviewFitMode = "auto" | "fit1280" | "fit1024" | "actual";

export interface WorkPreviewMetrics {
  viewportWidth: number;
  naturalWidth: number;
  naturalHeight: number;
  overflow: boolean;
  squished: boolean;
  suggestedWidth: number | null;
}

export interface WorkPreviewFitInput {
  mode: WorkPreviewFitMode;
  stageWidth: number;
  stageHeight: number;
  windowExpanded: boolean;
  detectedWideWidth: number | null;
  measuredHeight: number;
}

export interface WorkPreviewFitLayout {
  scaled: boolean;
  scale: number;
  virtualWidth: number | null;
  virtualHeight: number | null;
  scaledWidth: number | null;
  scaledHeight: number | null;
  isOverflowing: boolean;
  autoApplied: boolean;
  label: string;
  showQuietHint: "auto-scaled" | "overflow-actual" | null;
}

export const WORK_FIT_DESKTOP_WIDTH = 1280;
export const WORK_FIT_MEDIUM_WIDTH = 1024;
const WORK_FIT_MIN_DETECTED_WIDTH = 1024;
const WORK_FIT_MAX_DETECTED_WIDTH = 1440;
const WORK_FIT_STAGE_PAD_PX = 24;
const WORK_FIT_MIN_SCALE = 0.25;
const WORK_FIT_OVERFLOW_TOLERANCE_PX = 16;
const WORK_FIT_MAX_VIRTUAL_HEIGHT = 16000;

/** Mirrors server `visualHTMLCSP` so srcDoc previews enforce the exact same strict CSP. */
export const WORK_HTML_PREVIEW_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; " +
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.googleapis.com; " +
  "font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; " +
  "img-src 'self' data: blob: http://127.0.0.1:* http://localhost:* https:; " +
  "connect-src 'none';";

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function isPositiveFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/**
 * Merges a new metrics report into the sticky `detectedWideWidth` without oscillation.
 *
 * Once a page is known to require a wide desktop canvas, switching the iframe to a scaled
 * virtual width (`viewportWidth >= 960`) makes `overflow` become false; we preserve the
 * detected width so dragging the pane narrower/wider stays smooth without feedback loops.
 */
export function mergeDetectedWideWidth(
  prev: number | null,
  metrics: WorkPreviewMetrics,
  currentlyScaled: boolean,
): number | null {
  if (metrics.overflow || metrics.squished) {
    const candidate =
      metrics.suggestedWidth ??
      (metrics.naturalWidth > WORK_FIT_MIN_DETECTED_WIDTH
        ? metrics.naturalWidth
        : WORK_FIT_DESKTOP_WIDTH);
    const clamped = clamp(
      Math.ceil(candidate),
      WORK_FIT_MIN_DETECTED_WIDTH,
      WORK_FIT_MAX_DETECTED_WIDTH,
    );
    return prev ? Math.max(prev, clamped) : clamped;
  }
  if (currentlyScaled || metrics.viewportWidth >= 960) {
    return prev;
  }
  return prev;
}

function unscaledFitLayout(
  isOverflowing: boolean,
  showQuietHint: WorkPreviewFitLayout["showQuietHint"] = null,
): WorkPreviewFitLayout {
  return {
    scaled: false, scale: 1, virtualWidth: null, virtualHeight: null,
    scaledWidth: null, scaledHeight: null, isOverflowing,
    autoApplied: false, label: "100%", showQuietHint,
  };
}

export function resolveWorkPreviewFit(input: WorkPreviewFitInput): WorkPreviewFitLayout {
  const { mode, stageWidth, stageHeight, windowExpanded, detectedWideWidth, measuredHeight } = input;
  if (!isPositiveFinite(stageWidth)) return unscaledFitLayout(false);

  const detectedTarget =
    detectedWideWidth !== null && Number.isFinite(detectedWideWidth)
      ? clamp(Math.ceil(detectedWideWidth), WORK_FIT_MIN_DETECTED_WIDTH, WORK_FIT_MAX_DETECTED_WIDTH)
      : null;
  const isOverflowing = detectedTarget !== null && detectedTarget > stageWidth + WORK_FIT_OVERFLOW_TOLERANCE_PX;

  let targetWidth: number | null = null;
  let autoApplied = false;
  if (mode === "fit1280") targetWidth = WORK_FIT_DESKTOP_WIDTH;
  else if (mode === "fit1024") targetWidth = WORK_FIT_MEDIUM_WIDTH;
  else if (mode === "auto" && isOverflowing && detectedTarget !== null) {
    targetWidth = detectedTarget;
    autoApplied = true;
  }

  if (targetWidth === null || stageWidth >= targetWidth) {
    return unscaledFitLayout(isOverflowing, mode === "actual" && isOverflowing && !windowExpanded ? "overflow-actual" : null);
  }

  const usableWidth = Math.max(200, stageWidth - WORK_FIT_STAGE_PAD_PX);
  const scale = clamp(usableWidth / targetWidth, WORK_FIT_MIN_SCALE, 1);
  if (scale >= 0.99) return unscaledFitLayout(isOverflowing);

  const pct = Math.round(scale * 100);
  const usableHeight = isPositiveFinite(stageHeight) ? Math.max(240, stageHeight - WORK_FIT_STAGE_PAD_PX) : 520;
  const minVirtualH = Math.ceil(usableHeight / scale);
  const contentH = isPositiveFinite(measuredHeight)
    ? clamp(Math.ceil(measuredHeight), 240, WORK_FIT_MAX_VIRTUAL_HEIGHT)
    : minVirtualH;
  const virtualHeight = Math.max(minVirtualH, contentH);
  return {
    scaled: true,
    scale,
    virtualWidth: targetWidth,
    virtualHeight,
    scaledWidth: Math.max(1, Math.round(targetWidth * scale)),
    scaledHeight: Math.max(1, Math.round(virtualHeight * scale)),
    isOverflowing: true,
    autoApplied,
    label: mode === "fit1024" ? `1024 · ${pct}%` : tr(`适配 ${pct}%`, `Fit ${pct}%`),
    showQuietHint: autoApplied && !windowExpanded ? "auto-scaled" : null,
  };
}

export function parseWorkPreviewMetrics(
  raw: unknown,
  expectedFrameId: string,
): WorkPreviewMetrics | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.__clowderWorkMetrics !== true || msg.id !== expectedFrameId) return null;
  if (!isPositiveFinite(msg.viewportWidth) || !isPositiveFinite(msg.naturalWidth)) return null;
  const naturalHeight = isPositiveFinite(msg.naturalHeight) ? msg.naturalHeight : 0;
  const overflow = msg.overflow === true;
  const squished = msg.squished === true;
  const suggestedWidth = isPositiveFinite(msg.suggestedWidth)
    ? clamp(Math.ceil(msg.suggestedWidth), WORK_FIT_MIN_DETECTED_WIDTH, WORK_FIT_MAX_DETECTED_WIDTH)
    : null;
  return {
    viewportWidth: msg.viewportWidth,
    naturalWidth: msg.naturalWidth,
    naturalHeight,
    overflow,
    squished,
    suggestedWidth,
  };
}

/**
 * Resolves a work preview/raw URL to an absolute http(s) URL suitable for Quick Browser
 * or the OS default browser. Returns null for blob:/data: URLs (e.g. relay E2EE blobs).
 */
export function resolveWorkOpenExternalUrl(
  rawUrl: string | undefined,
  origin?: string,
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(blob:|data:|javascript:|file:)/i.test(trimmed)) return null;
  try {
    const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Builds an unobtrusive read-only measurement probe script injected into sandboxed HTML work
 * srcDoc previews. Detects both explicit horizontal overflow (`scrollWidth > innerWidth`)
 * and flex/grid column squishing (narrow vertical text ribbons clipped by `overflow: hidden`).
 */
export function buildWorkMetricsProbeScript(frameId: string): string {
  const safeId = JSON.stringify(frameId);
  return `(function(){
  var FRAME_ID=${safeId};
  var timer=null;
  function measure(){
    try{
      var docEl=document.documentElement;
      var body=document.body;
      if(!docEl||!body)return;
      var vw=window.innerWidth||docEl.clientWidth||0;
      if(vw<=0)return;
      var maxW=Math.max(docEl.scrollWidth||0,body.scrollWidth||0);
      var maxH=Math.max(docEl.scrollHeight||0,body.scrollHeight||0);
      var squished=false;
      var suggested=0;
      var nodes=body.querySelectorAll("div,section,main,aside,article,table,pre");
      var limit=Math.min(nodes.length,140);
      for(var i=0;i<limit;i++){
        var el=nodes[i];
        var sw=el.scrollWidth||0;
        var cw=el.clientWidth||0;
        if(sw>cw+24&&sw>=820){
          if(sw>maxW)maxW=sw;
        }
        var rect=el.getBoundingClientRect();
        if(rect.right>vw+18&&rect.right>maxW){
          maxW=Math.ceil(rect.right);
        }
        if(vw<960&&rect.width>10&&rect.width<92&&rect.height>220&&rect.height/rect.width>3.2){
          var txt=(el.innerText||"").trim();
          if(txt.length>=18){
            var parent=el.parentElement;
            if(parent&&parent.children&&parent.children.length>=2){
              var pStyle=window.getComputedStyle(parent);
              if(pStyle&&(pStyle.display.indexOf("flex")!==-1||pStyle.display.indexOf("grid")!==-1)){
                squished=true;
                if(suggested<1280)suggested=1280;
              }
            }
          }
        }
      }
      var overflow=maxW>vw+16;
      if(overflow&&maxW>suggested){
        suggested=Math.max(1024,Math.min(1440,Math.ceil(maxW+24)));
      }
      window.parent.postMessage({
        __clowderWorkMetrics:true,
        id:FRAME_ID,
        viewportWidth:vw,
        naturalWidth:Math.ceil(maxW),
        naturalHeight:Math.ceil(maxH),
        overflow:overflow,
        squished:squished,
        suggestedWidth:suggested>0?suggested:null
      },"*");
    }catch(_e){}
  }
  function schedule(){
    if(timer)clearTimeout(timer);
    timer=setTimeout(measure,120);
  }
  window.addEventListener("load",function(){
    measure();
    setTimeout(measure,350);
  });
  window.addEventListener("resize",schedule);
  if(typeof ResizeObserver!=="undefined"){
    try{
      var ro=new ResizeObserver(schedule);
      ro.observe(document.documentElement);
    }catch(_e){}
  }
  if(document.readyState==="complete"||document.readyState==="interactive"){
    schedule();
  }
})();`;
}

/**
 * Wraps raw work HTML into a strictly sandboxed `srcDoc` with an unobtrusive layout probe.
 * Does NOT inject opinionated reset styles so the author's design renders verbatim.
 */
export function buildWorkPreviewSrcDoc(
  rawHtml: string,
  frameId: string,
  origin?: string,
  harmony = false,
): string {
  const safeOrigin =
    origin && /^https?:\/\/[^/\s]+$/i.test(origin.trim()) ? origin.trim() : "";
  const hasBaseTag = /<base\b/i.test(rawHtml);
  const baseTag =
    safeOrigin && !harmony && !hasBaseTag ? `<base href="${escapeHtmlAttr(safeOrigin)}/">\n` : "";
  const helper = harmony && safeOrigin === "https://clowder.localhost" ? safeOrigin + "/harmony-preview.js" : "";
  const policy = helper ? WORK_HTML_PREVIEW_CSP.replace("script-src ", "script-src " + helper + " ") : WORK_HTML_PREVIEW_CSP;
  const handler = helper ? `<script src="${helper}"></script>` : "";
  const prelude = `<meta http-equiv="Content-Security-Policy" content="${policy}">\n${baseTag}${handler}<script>${buildWorkMetricsProbeScript(frameId)}</script>`;

  const trimmed = rawHtml.trim();
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, (_m, attrs: string) => `<head${attrs}>\n${prelude}\n`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(
      /<html([^>]*)>/i,
      (_m, attrs: string) => `<html${attrs}><head>\n${prelude}\n</head>`,
    );
  }
  return `<!doctype html><html><head>\n${prelude}\n</head><body>\n${trimmed}\n</body></html>`;
}
