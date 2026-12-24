export interface SvgSize {
  width: number;
  height: number;
}

export interface PreparedSvg {
  html: string;
  width: number | null;
  height: number | null;
}

const SVG_OPEN_TAG_RE = /<svg\b[^>]*>/i;

function parseNumericLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  // Reject relative units like %, em, rem, vw, vh, auto.
  const m = trimmed.match(/^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:px)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getTagAttr(openTag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = openTag.match(re);
  if (!m) return undefined;
  return m[1] ?? m[2];
}

function parseViewBox(raw: string | undefined): SvgSize | null {
  if (!raw) return null;
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [, , w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { width: w, height: h };
}

/**
 * Extract the natural pixel dimensions of an SVG snippet from its root `<svg>` tag.
 * Handles explicit px `width`/`height`, `viewBox`-only SVGs, and Mermaid's
 * `width="100%" viewBox="..." style="max-width: ...px"` output.
 */
export function extractSvgSize(svgHtml: string): SvgSize | null {
  const match = svgHtml.match(SVG_OPEN_TAG_RE);
  if (!match) return null;
  const openTag = match[0];

  const attrW = parseNumericLength(getTagAttr(openTag, "width"));
  const attrH = parseNumericLength(getTagAttr(openTag, "height"));
  const vb = parseViewBox(getTagAttr(openTag, "viewBox"));

  if (attrW && attrH) {
    return { width: attrW, height: attrH };
  }
  if (vb) {
    if (attrW) return { width: attrW, height: (attrW * vb.height) / vb.width };
    if (attrH) return { width: (attrH * vb.width) / vb.height, height: attrH };
    return vb;
  }
  return null;
}

function stripRootSizingFromStyle(styleVal: string): string {
  return styleVal
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const colon = part.indexOf(":");
      if (colon < 0) return true;
      const prop = part.slice(0, colon).trim().toLowerCase();
      return (
        prop !== "width" &&
        prop !== "height" &&
        prop !== "max-width" &&
        prop !== "max-height" &&
        prop !== "min-width" &&
        prop !== "min-height"
      );
    })
    .join("; ");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Suffix every `id` and matching internal reference (`url(#id)`, `href="#id"`,
 * `xlink:href="#id"`, `<style>#id ...`) inside an SVG so inline and lightbox
 * instances rendered simultaneously never collide on DOM IDs (which breaks
 * markers/arrowheads/gradients in WebKit/Safari).
 */
export function scopeSvgIds(svgHtml: string, suffix: string): string {
  if (!suffix) return svgHtml;

  const ids = new Set<string>();
  for (const m of svgHtml.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/g)) {
    const id = m[1] ?? m[2];
    if (id) ids.add(id);
  }
  if (ids.size === 0) return svgHtml;

  const sorted = Array.from(ids).sort((a, b) => b.length - a.length);
  const alt = sorted.map(escapeRegExp).join("|");

  // 1. Rewrite `id="..."` / `id='...'`
  let out = svgHtml.replace(
    new RegExp(`(\\bid\\s*=\\s*)(["'])(${alt})\\2`, "g"),
    (_m, pre: string, q: string, id: string) => `${pre}${q}${id}${suffix}${q}`,
  );

  // 2. Rewrite `url(#id)`, `url('#id')`, `url("#id")`
  out = out.replace(
    new RegExp(`url\\(\\s*(["']?)#(${alt})\\1\\s*\\)`, "g"),
    (_m, q: string, id: string) => `url(${q}#${id}${suffix}${q})`,
  );

  // 3. Rewrite `href="#id"` and `xlink:href="#id"`
  out = out.replace(
    new RegExp(`(\\b(?:xlink:)?href\\s*=\\s*)(["'])#(${alt})\\2`, "g"),
    (_m, pre: string, q: string, id: string) => `${pre}${q}#${id}${suffix}${q}`,
  );

  // 4. Rewrite `#id` selectors inside `<style>...</style>` blocks
  const styleSelectorRe = new RegExp(`#(${alt})(?![a-zA-Z0-9_-])`, "g");
  out = out.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_m, open: string, css: string, close: string) =>
      `${open}${css.replace(styleSelectorRe, (_sm, id: string) => `#${id}${suffix}`)}${close}`,
  );

  return out;
}

/**
 * Normalize an SVG's root `<svg>` tag so its container controls exact layout dimensions:
 * - Extracts natural `{ width, height }`.
 * - Ensures `viewBox` exists whenever explicit px dimensions are present.
 * - Strips inline `max-width` / `width` / `height` overrides (such as Mermaid's
 *   `style="max-width: 1580px"`) and sets `width="100%" height="100%"` so the SVG
 *   fills its sized wrapper cleanly without collapsing to 300x150 or clipping.
 * - Optionally scopes internal IDs via `idSuffix` for simultaneous lightbox rendering.
 */
export function prepareSvgForCanvas(
  svgHtml: string,
  opts?: { idSuffix?: string },
): PreparedSvg {
  if (!svgHtml) return { html: "", width: null, height: null };

  const size = extractSvgSize(svgHtml);
  const match = svgHtml.match(SVG_OPEN_TAG_RE);
  if (!match) {
    return {
      html: opts?.idSuffix ? scopeSvgIds(svgHtml, opts.idSuffix) : svgHtml,
      width: null,
      height: null,
    };
  }

  let openTag = match[0];
  const hasViewBox = Boolean(parseViewBox(getTagAttr(openTag, "viewBox")));

  // Remove existing root width/height attributes.
  openTag = openTag.replace(/\s+\b(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");

  // Clean sizing declarations from root inline style while preserving other styles.
  openTag = openTag.replace(
    /\s+\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    (_m, dVal?: string, sVal?: string) => {
      const cleaned = stripRootSizingFromStyle(dVal ?? sVal ?? "");
      return cleaned ? ` style="${cleaned.replace(/"/g, "&quot;")}"` : "";
    },
  );

  const injectedAttrs: string[] = [];
  if (!hasViewBox && size) {
    injectedAttrs.push(`viewBox="0 0 ${size.width} ${size.height}"`);
  }
  injectedAttrs.push('width="100%"', 'height="100%"');

  openTag = openTag.replace(/(\s*\/?)>$/, ` ${injectedAttrs.join(" ")}$1>`);

  let html = svgHtml.replace(SVG_OPEN_TAG_RE, openTag);
  if (opts?.idSuffix) {
    html = scopeSvgIds(html, opts.idSuffix);
  }

  return {
    html,
    width: size?.width ?? null,
    height: size?.height ?? null,
  };
}

/**
 * Compute an initial fit-to-stage scale for a media/diagram item so wide or tall
 * items fill the available viewport cleanly without clipping, while small items
 * stay at natural 100% size rather than awkwardly upscaling.
 */
export function computeFitScale(
  naturalWidth: number,
  naturalHeight: number,
  availableWidth: number,
  availableHeight: number,
  { minScale = 0.2, maxFitScale = 1 }: { minScale?: number; maxFitScale?: number } = {},
): number {
  if (
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    availableWidth <= 0 ||
    availableHeight <= 0
  ) {
    return 1;
  }
  const raw = Math.min(availableWidth / naturalWidth, availableHeight / naturalHeight);
  return Math.max(minScale, Math.min(maxFitScale, raw));
}
