import { isRelayTunneledMediaPath } from "../../lib/mobileSheet.ts";
import { resolveMarkdownImageSrc } from "../../lib/topicImages.ts";

export interface HastLikeNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const MEDIA_TAGS = new Set(["img", "picture", "svg"]);

/**
 * Generates a GitHub-compatible heading slug (matching `github-slugger` behavior):
 * lowercases text, removes punctuation/symbols while keeping Unicode letters/numbers,
 * underscores, hyphens, and spaces, then converts each space to `-`.
 */
export function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-");
}

function extractHastText(node: HastLikeNode | null | undefined): string {
  if (!node) return "";
  if (node.type === "text" && typeof node.value === "string") {
    return node.value;
  }
  if (!Array.isArray(node.children)) return "";
  let out = "";
  for (const child of node.children) {
    out += extractHastText(child);
  }
  return out;
}

/**
 * Rehype plugin that assigns GitHub-style slug `id`s to headings lacking an explicit `id`.
 * Runs after `rehype-sanitize` so generated IDs are never clobbered with extra prefixes.
 */
export function rehypeGithubHeadingSlugs() {
  return (tree: HastLikeNode) => {
    const used = new Map<string, number>();

    const walk = (node: HastLikeNode | null | undefined) => {
      if (!node) return;
      if (node.type === "element" && node.tagName && HEADING_TAGS.has(node.tagName)) {
        const props = (node.properties ??= {});
        const existingId = typeof props.id === "string" ? props.id.trim() : "";
        if (existingId) {
          used.set(existingId, (used.get(existingId) ?? 0) + 1);
        } else {
          const base = githubHeadingSlug(extractHastText(node));
          if (base) {
            const count = used.get(base) ?? 0;
            const slug = count === 0 ? base : `${base}-${count}`;
            used.set(base, count + 1);
            if (slug !== base) {
              used.set(slug, (used.get(slug) ?? 0) + 1);
            }
            props.id = slug;
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          walk(child);
        }
      }
    };

    walk(tree);
  };
}

/**
 * Returns true when an `<a>` HAST element wraps only media (`<img>`, `<picture>`, `<svg>`)
 * and optional whitespace, such as shields.io badges (`<a href="LICENSE"><img ... /></a>`).
 */
export function isMediaOnlyHastElement(node: HastLikeNode | undefined): boolean {
  if (!node || !Array.isArray(node.children) || node.children.length === 0) {
    return false;
  }
  let hasMedia = false;
  for (const child of node.children) {
    if (child.type === "text" && !(child.value ?? "").trim()) {
      continue;
    }
    if (child.type === "element" && child.tagName && MEDIA_TAGS.has(child.tagName)) {
      hasMedia = true;
      continue;
    }
    return false;
  }
  return hasMedia;
}

/**
 * Resolves relative/local image URLs inside an HTML `<source srcset="...">` attribute
 * while preserving width/density descriptors (`1x`, `2x`, `800w`).
 * When `skipRelayPaths` is true (E2EE mobile relay mode), returns `undefined` if any
 * candidate resolves to a relay-tunneled media path so `<picture>` falls back cleanly
 * to the inner `<RelayImage>` which decrypts the asset.
 */
export function resolveImageSrcSet(
  srcSet: string | undefined,
  topicId?: string,
  basePath?: string,
  skipRelayPaths = false,
  allowLocal = true,
): string | undefined {
  if (!srcSet) return undefined;
  const trimmed = srcSet.trim();
  if (!trimmed) return undefined;

  // Split srcset candidates on `,` after a width/density descriptor (`1x`, `800w`)
  // or `,` followed by whitespace, preserving commas embedded inside URLs (e.g. CDN transforms).
  const entries = trimmed.split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,\s*|\s*,\s+/);
  const resolvedEntries: string[] = [];

  for (const entry of entries) {
    const part = entry.trim();
    if (!part) continue;
    const match = part.match(/^(\S+)([\s\S]*)$/);
    if (!match) continue;
    const rawUrl = match[1];
    const descriptor = match[2].trim();
    const resolved = resolveMarkdownImageSrc(rawUrl, topicId, basePath, { allowLocal });
    if (!resolved) continue;
    if (skipRelayPaths && isRelayTunneledMediaPath(resolved.url)) {
      return undefined;
    }
    resolvedEntries.push(descriptor ? `${resolved.url} ${descriptor}` : resolved.url);
  }

  return resolvedEntries.length > 0 ? resolvedEntries.join(", ") : undefined;
}

/**
 * Decodes the fragment identifier from an in-page anchor href (`#...`).
 */
export function decodeAnchorTargetId(href: string | undefined): string {
  if (!href || !href.startsWith("#")) return "";
  const raw = href.slice(1);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Finds the target element for an in-page anchor (`#...`) scoped to a Markdown container,
 * matching exact ID, case-insensitive slug, and GitHub's `user-content-` prefix fallback.
 */
export function findAnchorTargetInRoot(
  root: HTMLElement | null,
  href: string | undefined,
): HTMLElement | null {
  if (!root) return null;
  const targetId = decodeAnchorTargetId(href);
  if (!targetId) return null;

  const lower = targetId.toLowerCase();
  const prefixed = targetId.startsWith("user-content-") ? targetId : `user-content-${targetId}`;
  const unprefixed = targetId.startsWith("user-content-")
    ? targetId.slice("user-content-".length)
    : targetId;

  const candidates = root.querySelectorAll<HTMLElement>("[id]");
  let caseInsensitiveMatch: HTMLElement | null = null;
  let fallbackMatch: HTMLElement | null = null;

  for (const el of candidates) {
    const id = el.getAttribute("id");
    if (!id) continue;
    if (id === targetId) return el;
    if (!caseInsensitiveMatch && id.toLowerCase() === lower) {
      caseInsensitiveMatch = el;
    } else if (
      !fallbackMatch &&
      (id === prefixed ||
        id === unprefixed ||
        id.toLowerCase() === prefixed.toLowerCase() ||
        id.toLowerCase() === unprefixed.toLowerCase())
    ) {
      fallbackMatch = el;
    }
  }

  return caseInsensitiveMatch ?? fallbackMatch;
}
