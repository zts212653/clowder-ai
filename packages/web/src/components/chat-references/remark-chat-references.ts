import {
  isChatCommitCandidate,
  isChatPathCandidate,
  normalizeChatLocalFileUrl,
  parseChatLineFragment,
  parseLegacyChatPathReference,
  projectMarkdownReadableText,
} from '@cat-cafe/shared';
import type { Link, LinkReference, PhrasingContent, Root, RootContent } from 'mdast';
import { attachReferenceAffixes } from './chat-reference-affixes';

const token =
  /(^|[\s（(「『【《，。；：、“‘])((?:(?:https?|file):\/\/[^\s<>[\]）)」』】》，。；、“‘]+)|(?:[~.]?\/[^\s<>[\]）)」』】》，。；、“‘]+)|(?:[\p{L}\p{N}_@.-]+\/[^\s<>[\]）)」』】》，。；、“‘]*)|(?:[\p{L}\p{N}_@.-]+\.[a-zA-Z0-9]{1,12}(?::[1-9]\d*(?::[1-9]\d*)?)?)|(?:[a-fA-F0-9]{7,40}))(?=\[wt:|$|[\s）)」』】》，。；、“‘.,;:!?！？：])/gu;
const candidate = (value: string) =>
  /^https?:\/\//.test(value) || isChatPathCandidate(value) || isChatCommitCandidate(value);

function resolveLinkReference(value: string): string | null {
  if (/^https?:\/\//.test(value)) return value;
  if (/^file:\/\//i.test(value)) return normalizeChatLocalFileUrl(value);
  const hashIndex = value.indexOf('#');
  const rawPath = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const fragment = hashIndex >= 0 ? value.slice(hashIndex + 1) : undefined;
  if (!rawPath || (!isChatPathCandidate(rawPath) && !isChatCommitCandidate(rawPath))) return null;
  const line = parseChatLineFragment(fragment);
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const resolved = line !== null ? `${decoded}:${line}` : decoded;
  return isChatPathCandidate(resolved) || isChatCommitCandidate(resolved) ? resolved : null;
}
function link(
  value: string,
  format: 'text' | 'code' | 'link',
  children?: PhrasingContent[],
  sourceText: string = value,
): Link {
  return {
    type: 'link',
    url: value,
    children: children ?? [{ type: 'text', value }],
    data: {
      hProperties: { 'data-chat-reference': value, 'data-chat-format': format, 'data-chat-source-text': sourceText },
    },
  };
}
function normalizeInlineReference(value: string): string | null {
  if (/^file:\/\//i.test(value)) return normalizeChatLocalFileUrl(value);
  return candidate(value) ? value : null;
}

function splitText(value: string, node: PhrasingContent, source: string | undefined): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  let end = 0;
  const sourceStart = node.position?.start.offset;
  const sourceEnd = node.position?.end.offset;
  const exactText =
    source !== undefined && sourceStart != null && sourceEnd != null && source.slice(sourceStart, sourceEnd) === value;
  for (const match of value.matchAll(token)) {
    const reference = match[2].replace(/[.,;:!?，。；：、！？]+$/u, '');
    const normalizedReference = normalizeInlineReference(reference);
    if (!normalizedReference) continue;
    const start = match.index + match[1].length;
    if (start > end) result.push({ type: 'text', value: value.slice(end, start) });
    const resolved = link(normalizedReference, 'text', [{ type: 'text', value: reference }], reference);
    if (/^https?:/.test(reference) && exactText && sourceStart != null) {
      const point = (offset: number) => {
        const lines = source.slice(0, offset).split('\n');
        return { offset, line: lines.length, column: lines[lines.length - 1].length + 1 };
      };
      const offset = sourceStart + start;
      resolved.position = { start: point(offset), end: point(offset + reference.length) };
    }
    result.push(resolved);
    end = start + reference.length;
  }
  if (end < value.length) result.push({ type: 'text', value: value.slice(end) });
  return result.length ? result : [{ type: 'text', value }];
}

type Node = Root | RootContent | PhrasingContent;
function markReference(node: Link, source: string | undefined, original: Link | LinkReference = node) {
  const resolved = resolveLinkReference(node.url);
  if (!resolved) return;
  const start = original.children[0]?.position?.start.offset,
    end = original.children.at(-1)?.position?.end.offset;
  node.data = {
    ...node.data,
    hProperties: {
      ...node.data?.hProperties,
      'data-chat-reference': resolved,
      'data-chat-format': 'link',
      // Project the label's source, so reference-style links and entities retain their spelling.
      'data-chat-source-text':
        source === undefined || start === undefined || end === undefined
          ? undefined
          : projectMarkdownReadableText(source.slice(start, end)),
    },
  };
}
function markStandaloneGroup(node: Node, children: Array<RootContent | PhrasingContent>) {
  if (node.type !== 'paragraph' && node.type !== 'listItem') return;
  const meaningful = children.filter(
    (child) => child.type !== 'break' && !(child.type === 'text' && !child.value.trim()),
  );
  if (
    !meaningful.length ||
    !meaningful.every((child) => child.type === 'link' && child.data?.hProperties?.['data-chat-reference'])
  )
    return;
  node.data = {
    ...node.data,
    hProperties: {
      ...node.data?.hProperties,
      'data-chat-reference-group': meaningful.length > 1 ? 'grid' : 'single',
      'data-chat-reference-candidates': meaningful.map((child) =>
        String(child.data?.hProperties?.['data-chat-reference']),
      ),
    },
  };
  for (const child of meaningful)
    child.data = { ...child.data, hProperties: { ...child.data?.hProperties, 'data-chat-layout': 'card' } };
}
function visit(node: Node, definitions: Map<string, string>, source: string | undefined): void {
  if (node.type === 'code' || node.type === 'image' || node.type === 'linkReference') return;
  if (node.type === 'link') {
    markReference(node, source);
    return;
  }
  if (!('children' in node)) return;
  const children = node.children as Array<RootContent | PhrasingContent>;
  const transformed = children.flatMap((child): Array<RootContent | PhrasingContent> => {
    // GFM's decoded autolink can lose its position; a standalone link occupies the exact paragraph span.
    if (node.type === 'paragraph' && children.length === 1 && child.type === 'link' && !child.position)
      child.position = node.position;
    if (child.type === 'inlineCode') {
      const fileUrl = /^file:\/\//i.test(child.value) ? normalizeChatLocalFileUrl(child.value) : null;
      if (fileUrl)
        return [
          {
            ...link(fileUrl, 'code', [{ type: 'text', value: child.value }], child.value),
            position: child.position,
          },
        ];
      if (candidate(child.value))
        return [
          {
            ...link(child.value, 'code', [
              { type: 'text', value: parseLegacyChatPathReference(child.value).reference },
            ]),
            position: child.position,
          },
        ];
    }
    if (child.type === 'linkReference') {
      const href = definitions.get(child.identifier);
      if (!href || !resolveLinkReference(href)) return [child];
      const resolved = link(href, 'link', child.children);
      resolved.position = child.position;
      markReference(resolved, source, child);
      return [resolved];
    }
    if (child.type === 'text') return splitText(child.value, child, source);
    visit(child, definitions, source);
    return [child];
  });
  // Historical messages can select a registered worktree; no current producer emits these tags.
  for (let index = 0; index + 1 < transformed.length; index++) {
    const path = transformed[index],
      suffix = transformed[index + 1];
    if (path.type !== 'link' || suffix.type !== 'text' || /^https?:/.test(path.url)) continue;
    const hint = /^\s*\[wt:([a-zA-Z0-9_/-]+)\]/.exec(suffix.value);
    if (!hint || !path.data?.hProperties?.['data-chat-reference']) continue;
    path.data.hProperties['data-chat-reference'] += ` [wt:${hint[1]}]`;
    if (typeof path.data.hProperties['data-chat-source-text'] === 'string')
      path.data.hProperties['data-chat-source-text'] += hint[0];
    suffix.value = suffix.value.slice(hint[0].length);
  }
  children.splice(0, children.length, ...attachReferenceAffixes(transformed));
  markStandaloneGroup(node, children);
}
/** Parse only Markdown prose. Fenced/indented code, images and existing-link children remain literal. */
export function remarkChatReferences() {
  return (tree: Root, file: { value: unknown }) => {
    const definitions = new Map<string, string>();
    function collect(node: Node) {
      if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      if ('children' in node) for (const child of node.children) collect(child);
    }
    collect(tree);
    visit(tree, definitions, typeof file.value === 'string' ? file.value : undefined);
  };
}
