/**
 * Remark plugin that tightens GFM autolink literal boundaries for CJK / mixed-language prose.
 *
 * `remark-gfm` (`micromark-extension-gfm-autolink-literal` + `mdast-util-gfm-autolink-literal`)
 * only stops bare `http://`, `https://`, and `www.` autolinks at ASCII whitespace or `<`,
 * so trailing fullwidth punctuation (`（https://...）。`), CJK separators (`，、；：！？【】《》「」“”`),
 * adjacent Chinese text (`访问http://localhost:3030查看`), and backtick code spans get swallowed
 * into the link href and corrupt following Markdown syntax.
 *
 * This plugin applies a single RFC 3986 ASCII boundary (`0x21`..`0x7E` excluding `<`, `>`, `` ` ``)
 * to bare autolink literals at both layers:
 * 1. Replaces `protocolAutolink` and `wwwAutolink` in `micromarkExtensions` so tokenization stops
 *    before CJK punctuation/text and never corrupts subsequent `**bold**`, `` `code` ``, or `[a](b)`.
 * 2. Trims any fallback autolink literal created by `mdast-util-gfm-autolink-literal` (e.g. after
 *    decoded HTML entities like `&nbsp;www.example.com）。`) without touching explicit `[text](url)`
 *    or `<url>` links (which keep full Unicode IRI support).
 */

import {
  isAutolinkTrailPunctuation,
  isAutolinkUrlBoundary,
  trimAutolinkTrailingPunctuation,
} from "../../lib/autolinkBoundary.ts";

export { isAutolinkUrlBoundary, trimAutolinkTrailingPunctuation };

type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | undefined;

interface MicromarkToken {
  type: string;
  _balanced?: boolean;
  _gfmAutolinkLiteralWalkedInto?: boolean;
}

type MicromarkEvent = [string, MicromarkToken, unknown];

interface MicromarkEffects {
  enter(type: string): MicromarkToken;
  exit(type: string): MicromarkToken;
  consume(code: MicromarkCode): void;
  check(construct: MicromarkConstruct, ok: MicromarkState, nok?: MicromarkState): MicromarkState;
  attempt(construct: MicromarkConstruct, ok: MicromarkState, nok?: MicromarkState): MicromarkState;
}

interface MicromarkTokenizeContext {
  previous: MicromarkCode;
  events: MicromarkEvent[];
}

interface MicromarkConstruct {
  name?: string;
  partial?: boolean;
  tokenize: (
    this: MicromarkTokenizeContext,
    effects: MicromarkEffects,
    ok: MicromarkState,
    nok: MicromarkState,
  ) => MicromarkState;
  previous?: (this: MicromarkTokenizeContext, code: MicromarkCode) => boolean;
}

interface MicromarkExtension {
  text?: Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined>;
  [key: string]: unknown;
}

interface MdastPosition {
  start?: { offset?: number };
  end?: { offset?: number };
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
  position?: MdastPosition;
}

const NON_ASCII_DELIMITER_RE = /[\p{P}\p{S}\s]/u;

function isAsciiAlpha(code: MicromarkCode): boolean {
  return code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122));
}

function isAsciiAlphanumeric(code: MicromarkCode): boolean {
  return code !== null && ((code >= 48 && code <= 57) || isAsciiAlpha(code));
}

function isTrailPunctuation(code: MicromarkCode): boolean {
  return isAutolinkTrailPunctuation(code);
}

function isNonAsciiDelimiter(code: number): boolean {
  return NON_ASCII_DELIMITER_RE.test(String.fromCodePoint(code));
}

function previousWww(code: MicromarkCode): boolean {
  if (code === null || code <= 32) return true;
  if (
    code === 40 || // (
    code === 42 || // *
    code === 95 || // _
    code === 91 || // [
    code === 93 || // ]
    code === 126 // ~
  ) {
    return true;
  }
  if (code > 126) return isNonAsciiDelimiter(code);
  return false;
}

function previousProtocol(code: MicromarkCode): boolean {
  return !isAsciiAlpha(code);
}

function previousUnbalanced(events: MicromarkEvent[]): boolean {
  let index = events.length;
  let result = false;
  while (index--) {
    const token = events[index][1];
    if ((token.type === "labelLink" || token.type === "labelImage") && !token._balanced) {
      result = true;
      break;
    }
    if (token._gfmAutolinkLiteralWalkedInto) {
      result = false;
      break;
    }
  }
  if (events.length > 0 && !result) {
    events[events.length - 1][1]._gfmAutolinkLiteralWalkedInto = true;
  }
  return result;
}

const wwwPrefix: MicromarkConstruct = {
  tokenize: tokenizeWwwPrefix,
  partial: true,
};
const domain: MicromarkConstruct = {
  tokenize: tokenizeDomain,
  partial: true,
};
const path: MicromarkConstruct = {
  tokenize: tokenizePath,
  partial: true,
};
const trail: MicromarkConstruct = {
  tokenize: tokenizeTrail,
  partial: true,
};

const wwwAutolink: MicromarkConstruct = {
  name: "wwwAutolink",
  tokenize: tokenizeWwwAutolink,
  previous: previousWww,
};

const protocolAutolink: MicromarkConstruct = {
  name: "protocolAutolink",
  tokenize: tokenizeProtocolAutolink,
  previous: previousProtocol,
};

function tokenizeWwwAutolink(
  this: MicromarkTokenizeContext,
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
): MicromarkState {
  const self = this;
  return wwwStart;

  function wwwStart(code: MicromarkCode): MicromarkState | undefined {
    if (
      (code !== 87 && code !== 119) ||
      !previousWww(self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code);
  }

  function wwwAfter(code: MicromarkCode): MicromarkState | undefined {
    effects.exit("literalAutolinkWww");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeProtocolAutolink(
  this: MicromarkTokenizeContext,
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
): MicromarkState {
  const self = this;
  let buffer = "";
  let seen = false;
  return protocolStart;

  function protocolStart(code: MicromarkCode): MicromarkState | undefined {
    if (
      (code === 72 || code === 104) &&
      previousProtocol(self.previous) &&
      !previousUnbalanced(self.events)
    ) {
      effects.enter("literalAutolink");
      effects.enter("literalAutolinkHttp");
      buffer += String.fromCodePoint(code);
      effects.consume(code);
      return protocolPrefixInside;
    }
    return nok(code);
  }

  function protocolPrefixInside(code: MicromarkCode): MicromarkState | undefined {
    if (isAsciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code as number);
      effects.consume(code);
      return protocolPrefixInside;
    }
    if (code === 58) {
      const protocol = buffer.toLowerCase();
      if (protocol === "http" || protocol === "https") {
        effects.consume(code);
        return protocolSlashesInside;
      }
    }
    return nok(code);
  }

  function protocolSlashesInside(code: MicromarkCode): MicromarkState | undefined {
    if (code === 47) {
      effects.consume(code);
      if (seen) {
        return afterProtocol;
      }
      seen = true;
      return protocolSlashesInside;
    }
    return nok(code);
  }

  function afterProtocol(code: MicromarkCode): MicromarkState | undefined {
    if (!isAsciiAlphanumeric(code) && code !== 95) {
      return nok(code);
    }
    return effects.attempt(domain, effects.attempt(path, protocolAfter), nok)(code);
  }

  function protocolAfter(code: MicromarkCode): MicromarkState | undefined {
    effects.exit("literalAutolinkHttp");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeWwwPrefix(
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
): MicromarkState {
  let size = 0;
  return wwwPrefixInside;

  function wwwPrefixInside(code: MicromarkCode): MicromarkState | undefined {
    if ((code === 87 || code === 119) && size < 3) {
      size++;
      effects.consume(code);
      return wwwPrefixInside;
    }
    if (code === 46 && size === 3) {
      effects.consume(code);
      return wwwPrefixAfter;
    }
    return nok(code);
  }

  function wwwPrefixAfter(code: MicromarkCode): MicromarkState | undefined {
    return isAsciiAlphanumeric(code) || code === 95 ? ok(code) : nok(code);
  }
}

function tokenizeDomain(
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
): MicromarkState {
  let underscoreInLastSegment: boolean | undefined;
  let underscoreInLastLastSegment: boolean | undefined;
  let seen: boolean | undefined;
  return domainInside;

  function domainInside(code: MicromarkCode): MicromarkState | undefined {
    if (code === 46 || code === 95) {
      return effects.check(trail, domainAfter, domainAtPunctuation)(code);
    }
    if (!isAsciiAlphanumeric(code) && code !== 45) {
      return domainAfter(code);
    }
    seen = true;
    effects.consume(code);
    return domainInside;
  }

  function domainAtPunctuation(code: MicromarkCode): MicromarkState | undefined {
    if (code === 95) {
      underscoreInLastSegment = true;
    } else {
      underscoreInLastLastSegment = underscoreInLastSegment;
      underscoreInLastSegment = undefined;
    }
    effects.consume(code);
    return domainInside;
  }

  function domainAfter(code: MicromarkCode): MicromarkState | undefined {
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      return nok(code);
    }
    return ok(code);
  }
}

function tokenizePath(effects: MicromarkEffects, ok: MicromarkState): MicromarkState {
  let sizeOpen = 0;
  let sizeClose = 0;
  return pathInside;

  function pathInside(code: MicromarkCode): MicromarkState | undefined {
    if (code === 40) {
      sizeOpen++;
      effects.consume(code);
      return pathInside;
    }

    if (code === 41 && sizeClose < sizeOpen) {
      return pathAtPunctuation(code);
    }

    if (isTrailPunctuation(code) || code === 38 || code === 93) {
      return effects.check(trail, ok, pathAtPunctuation)(code);
    }

    if (isAutolinkUrlBoundary(code)) {
      return ok(code);
    }

    effects.consume(code);
    return pathInside;
  }

  function pathAtPunctuation(code: MicromarkCode): MicromarkState | undefined {
    if (code === 41) {
      sizeClose++;
    }
    effects.consume(code);
    return pathInside;
  }
}

function tokenizeTrail(
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
): MicromarkState {
  return trailState;

  function trailState(code: MicromarkCode): MicromarkState | undefined {
    if (isTrailPunctuation(code)) {
      effects.consume(code);
      return trailState;
    }
    if (code === 38) {
      effects.consume(code);
      return trailCharacterReferenceStart;
    }
    if (code === 93) {
      effects.consume(code);
      return trailBracketAfter;
    }
    if (isAutolinkUrlBoundary(code)) {
      return ok(code);
    }
    return nok(code);
  }

  function trailBracketAfter(code: MicromarkCode): MicromarkState | undefined {
    if (code === 40 || code === 91 || isAutolinkUrlBoundary(code)) {
      return ok(code);
    }
    return trailState(code);
  }

  function trailCharacterReferenceStart(code: MicromarkCode): MicromarkState | undefined {
    return isAsciiAlpha(code) ? trailCharacterReferenceInside(code) : nok(code);
  }

  function trailCharacterReferenceInside(code: MicromarkCode): MicromarkState | undefined {
    if (code === 59) {
      effects.consume(code);
      return trailState;
    }
    if (isAsciiAlpha(code)) {
      effects.consume(code);
      return trailCharacterReferenceInside;
    }
    return nok(code);
  }
}

function isAutolinkLiteralNode(node: MdastNode): boolean {
  if (node.type !== "link" || node.title != null || !node.url) return false;
  if (!Array.isArray(node.children) || node.children.length !== 1) return false;
  const child = node.children[0];
  if (child.type !== "text" || typeof child.value !== "string") return false;
  const isHttpOrWww =
    node.url === child.value ||
    (child.value.toLowerCase().startsWith("www.") && node.url === `http://${child.value}`);
  if (!isHttpOrWww) return false;

  // Explicit `[url](url)` and `<url>` have outer delimiters so node.position spans strictly wider
  // than child.position. Autolink literals from micromark have identical offsets, while those from
  // mdast-util-gfm-autolink-literal have `position === undefined`.
  if (node.position === undefined) return true;
  const ns = node.position.start?.offset;
  const ne = node.position.end?.offset;
  const cs = child.position?.start?.offset;
  const ce = child.position?.end?.offset;
  return ns !== undefined && ne !== undefined && ns === cs && ne === ce;
}

function splitAutolinkTextAtBoundary(text: string): [string, string] | null {
  let cutIdx = -1;
  for (let i = 0; i < text.length; i++) {
    if (isAutolinkUrlBoundary(text.charCodeAt(i))) {
      cutIdx = i;
      break;
    }
  }
  if (cutIdx === -1) return null;
  const head = text.slice(0, cutIdx);
  const tail = text.slice(cutIdx);
  const [cleanHead, trimmedPunct] = trimAutolinkTrailingPunctuation(head);
  return [cleanHead, trimmedPunct + tail];
}

function hasValidAutolinkBody(text: string): boolean {
  if (/^https?:\/\//i.test(text)) {
    return text.replace(/^https?:\/\//i, "").length > 0;
  }
  if (/^www\./i.test(text)) {
    return text.slice(4).length > 0;
  }
  return false;
}

function normalizeFallbackAutolinks(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (isAutolinkLiteralNode(child)) {
      const textNode = child.children![0];
      const rawText = textNode.value ?? "";
      const split = splitAutolinkTextAtBoundary(rawText);
      if (split) {
        const [cleanText, trailingText] = split;
        if (!hasValidAutolinkBody(cleanText)) {
          node.children[i] = { type: "text", value: rawText };
        } else {
          const isWww =
            rawText.toLowerCase().startsWith("www.") && child.url === `http://${rawText}`;
          child.url = isWww ? `http://${cleanText}` : cleanText;
          textNode.value = cleanText;
          if (trailingText) {
            node.children.splice(i + 1, 0, { type: "text", value: trailingText });
            i++;
          }
        }
        continue;
      }
    }
    normalizeFallbackAutolinks(child);
  }
}

export function remarkAutolinkBoundary(this: { data: () => unknown }) {
  const data = this.data() as { micromarkExtensions?: MicromarkExtension[] } | undefined;
  const extensions = data?.micromarkExtensions;
  if (Array.isArray(extensions)) {
    const patchedKeys = [72, 104, 87, 119] as const;
    for (let i = 0; i < extensions.length; i++) {
      const ext = extensions[i];
      if (!ext?.text) continue;
      let clonedText: Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined> | null =
        null;
      for (const key of patchedKeys) {
        const entry = ext.text[key];
        if (!entry) continue;
        const list = Array.isArray(entry) ? entry : [entry];
        let changed = false;
        const nextList = list.map((item) => {
          if (item?.name === "protocolAutolink") {
            changed = true;
            return protocolAutolink;
          }
          if (item?.name === "wwwAutolink") {
            changed = true;
            return wwwAutolink;
          }
          return item;
        });
        if (changed) {
          if (!clonedText) clonedText = { ...ext.text };
          clonedText[key] = nextList;
        }
      }
      if (clonedText) {
        extensions[i] = { ...ext, text: clonedText };
      }
    }
  }

  return (tree: MdastNode) => {
    normalizeFallbackAutolinks(tree);
  };
}
