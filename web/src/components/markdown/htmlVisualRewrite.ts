export interface VisualAssetUrlBuilders {
  visualUrl: (topicId: string, fileName: string) => string;
  fileRawUrl: (topicId: string, filePath: string) => string;
}

const DEFAULT_URL_BUILDERS: VisualAssetUrlBuilders = {
  visualUrl: (topicId, fileName) =>
    `/api/v1/topics/${encodeURIComponent(topicId)}/visuals/${encodeURIComponent(fileName)}`,
  fileRawUrl: (topicId, filePath) =>
    `/api/v1/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(filePath)}&raw=1`,
};

const TEMPLATE_EXPR_RE = /\$\{|\{\{|<%|%>|\}\}|[\r\n]/;
const VISUAL_IMAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/**
 * Splits HTML into preserved blocks (<script>, <textarea>, HTML comments) and
 * static markup/style segments so regex rewrites never corrupt JavaScript
 * template literals (e.g. `<img src="${AVATAR_URI}">` or `new URL(...)`).
 */
const SKIP_OR_STYLE_BLOCK_RE =
  /(<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)|<textarea\b[^>]*>[\s\S]*?(?:<\/textarea\s*>|$)|<!--[\s\S]*?(?:-->|$)|<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$))/gi;

function isSkippableUrl(trimmed: string): boolean {
  if (!trimmed) return true;
  if (TEMPLATE_EXPR_RE.test(trimmed)) return true;
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/api/")
  );
}

/**
 * Rewrites static relative image references inside file-backed HTML visuals to
 * absolute API URLs so they load cleanly inside a null-origin srcDoc sandbox iframe.
 */
export function rewriteLocalAssetUrls(
  html: string,
  topicId?: string,
  origin?: string,
  builders: VisualAssetUrlBuilders = DEFAULT_URL_BUILDERS,
): string {
  const resolvedOrigin = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  if (!topicId || !resolvedOrigin) return html;

  const resolveAsset = (raw: string): string => {
    const trimmed = raw.trim();
    if (isSkippableUrl(trimmed)) {
      return raw;
    }
    if (trimmed.startsWith("file://") || trimmed.startsWith("/")) {
      return `${resolvedOrigin}${builders.fileRawUrl(topicId, trimmed)}`;
    }
    const cleanRel = trimmed.replace(/^\.\//, "");
    if (VISUAL_IMAGE_FILE_RE.test(cleanRel)) {
      return `${resolvedOrigin}${builders.visualUrl(topicId, cleanRel)}`;
    }
    return `${resolvedOrigin}${builders.fileRawUrl(topicId, trimmed)}`;
  };

  const rewriteCssUrls = (css: string): string =>
    css.replace(
      /(^|[^A-Za-z0-9_$-])url\(\s*(["']?)([^)"']+)\2\s*\)/gi,
      (_m, lead: string, quote: string, src: string) =>
        `${lead}url(${quote}${resolveAsset(src)}${quote})`,
    );

  const rewriteMarkupSegment = (segment: string): string => {
    let out = segment.replace(
      /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
      (_m, prefix: string, quote: string, src: string) =>
        `${prefix}${quote}${resolveAsset(src)}${quote}`,
    );
    out = out.replace(
      /(\bstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
      (_m, prefix: string, doubleVal: string | undefined, singleVal: string | undefined) => {
        if (doubleVal !== undefined) {
          return `${prefix}"${rewriteCssUrls(doubleVal)}"`;
        }
        return `${prefix}'${rewriteCssUrls(singleVal ?? "")}'`;
      },
    );
    return out;
  };

  let result = "";
  let lastIndex = 0;
  SKIP_OR_STYLE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = SKIP_OR_STYLE_BLOCK_RE.exec(html)) !== null) {
    const start = match.index;
    const block = match[0];
    if (start > lastIndex) {
      result += rewriteMarkupSegment(html.slice(lastIndex, start));
    }
    if (/^<style\b/i.test(block)) {
      result += block.replace(
        /^(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>|$)$/i,
        (_m, open: string, css: string, close: string) =>
          `${open}${rewriteCssUrls(css)}${close}`,
      );
    } else {
      // Preserve <script>, <textarea>, and <!-- ... --> verbatim.
      result += block;
    }
    lastIndex = start + block.length;
  }

  if (lastIndex < html.length) {
    result += rewriteMarkupSegment(html.slice(lastIndex));
  }

  return result;
}
