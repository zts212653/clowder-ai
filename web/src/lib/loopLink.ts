import { tr } from "./i18n.ts";

export const LOOP_LINK_PREFIX = "clowder://loop/";

const LOOP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BARE_LOOP_LINK_EXACT_RE = /^clowder:\/\/loop\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/i;
const MD_LOOP_LINK_EXACT_RE =
  /^\[((?:\\.|[^\]\\\r\n])*)\]\((clowder:\/\/loop\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}))\)$/i;

export const RE_MD_LOOP_LINK =
  /\[((?:\\.|[^\]\\\r\n])+)\]\((clowder:\/\/loop\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}))\)/gi;
export const RE_BARE_LOOP_LINK = /clowder:\/\/loop\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})/gi;

export interface LoopLinkRef {
  loopId: string;
  raw: string;
  label?: string;
}

function cleanLoopId(rawId: string): string {
  return rawId.trim().replace(/\.+$/, "");
}

export function buildLoopDeepLink(loopId: string): string {
  const clean = cleanLoopId(loopId);
  return `${LOOP_LINK_PREFIX}${clean}`;
}

export function buildLoopMarkdownLink(loopId: string, title: string): string {
  const cleanTitle = (title || "").trim() || formatLoopChipFallbackLabel(loopId);
  const escapedTitle = cleanTitle.replace(/[[\]\\]/g, "\\$&");
  return `[${escapedTitle}](${buildLoopDeepLink(loopId)})`;
}

export function formatLoopChipFallbackLabel(loopId: string): string {
  const clean = cleanLoopId(loopId);
  return clean.length > 10
    ? tr(`挂念 ${clean.slice(0, 8)}`, `Follow-up ${clean.slice(0, 8)}`)
    : tr(`挂念 ${clean || "?"}`, `Follow-up ${clean || "?"}`);
}

/**
 * Parses either a bare `clowder://loop/<id>` URI or a Markdown `[title](clowder://loop/<id>)`
 * token into a structured LoopLinkRef.
 */
export function parseLoopDeepLink(raw: string | undefined): LoopLinkRef | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const md = MD_LOOP_LINK_EXACT_RE.exec(trimmed);
  if (md) {
    const loopId = cleanLoopId(md[3]);
    if (!LOOP_ID_RE.test(loopId)) return null;
    const label = md[1].replace(/\\([[\]\\])/g, "$1").trim();
    return {
      loopId,
      raw: buildLoopDeepLink(loopId),
      label: label || undefined,
    };
  }

  const bare = BARE_LOOP_LINK_EXACT_RE.exec(trimmed);
  if (bare) {
    const loopId = cleanLoopId(bare[1]);
    if (!LOOP_ID_RE.test(loopId)) return null;
    return {
      loopId,
      raw: buildLoopDeepLink(loopId),
    };
  }
  return null;
}

/**
 * If clipboard text consists exclusively of one or more `clowder://loop/<id>` or
 * `[title](clowder://loop/<id>)` links (separated by whitespace), returns their canonical
 * tokens (preserving embedded markdown titles when present) so the Composer can insert
 * and fold them into chips immediately.
 */
export function extractPastedLoopLinks(rawPlain: string): string[] | null {
  const trimmed = rawPlain.trim();
  if (!trimmed || !trimmed.toLowerCase().includes("clowder://loop/")) {
    return null;
  }

  const single = parseLoopDeepLink(trimmed);
  if (single) {
    return [single.label ? buildLoopMarkdownLink(single.loopId, single.label) : single.raw];
  }

  const tokenRe =
    /\[(?:\\.|[^\]\\\r\n])+\]\(clowder:\/\/loop\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\)|clowder:\/\/loop\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}/gi;
  const tokens: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    if (trimmed.slice(cursor, m.index).trim() !== "") {
      return null;
    }
    const parsed = parseLoopDeepLink(m[0]);
    if (!parsed) return null;
    tokens.push(parsed.label ? buildLoopMarkdownLink(parsed.loopId, parsed.label) : parsed.raw);
    cursor = m.index + m[0].length;
  }
  if (tokens.length === 0 || trimmed.slice(cursor).trim() !== "") {
    return null;
  }
  return tokens;
}
