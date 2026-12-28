import type { Agent, CatCafePreset } from "./api.ts";
import {
  ALL_GROUP_MENTION_TOKENS,
  buildMentionAliasTable,
  findInlineTokensInText,
  type InlineTokenMatch,
  type MentionAliasEntry,
} from "./composerHighlight.ts";

const ALL_GROUP_TOKENS = ALL_GROUP_MENTION_TOKENS;

export interface DraftMentionState {
  aliasTable: MentionAliasEntry[];
  tokens: InlineTokenMatch[];
  mentionedAll: boolean;
  mentionedAgentIds: Set<string>;
}

/**
 * Inspects explicit `@member` and `@all`/`@全体` mentions in a draft using the
 * shared longest-alias-first, code/URL/email-aware scanner (`composerHighlight.ts`),
 * matching `internal/engine/mention.go` so prefix names (e.g. `斑斑` vs `斑斑·丰`)
 * never collide or falsely select each other.
 */
export function inspectDraftMentions(
  draft: string,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
): DraftMentionState {
  const aliasTable = buildMentionAliasTable(agents, presets, { includeUnavailable: false });
  const tokens = findInlineTokensInText(draft, aliasTable, { maskCode: true });
  let mentionedAll = false;
  const mentionedAgentIds = new Set<string>();

  for (const tok of tokens) {
    if (tok.kind === "group") {
      const groupName = draft.slice(tok.start + 1, tok.end).toLowerCase();
      if (ALL_GROUP_TOKENS.has(groupName)) {
        mentionedAll = true;
      }
    } else if (tok.kind === "mention" && tok.agent) {
      mentionedAgentIds.add(tok.agent.id);
    }
  }

  return { aliasTable, tokens, mentionedAll, mentionedAgentIds };
}

function removeTokenSpans(
  draft: string,
  spans: readonly Pick<InlineTokenMatch, "start" | "end">[],
): string {
  if (spans.length === 0) return draft;
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let next = draft;
  for (const span of sorted) {
    let before = next.slice(0, span.start);
    let after = next.slice(span.end);
    if (before.length === 0 || before.endsWith("\n") || before.endsWith("\r")) {
      after = after.replace(/^[ \t]+/, "");
    } else if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) {
      before = before.replace(/[ \t]+$/, "");
      after = " " + after.replace(/^[ \t]+/, "");
    } else if (
      /[ \t]$/.test(before) &&
      (after.length === 0 || after.startsWith("\n") || after.startsWith("\r"))
    ) {
      before = before.replace(/[ \t]+$/, "");
    }
    next = before + after;
  }
  return next;
}

export function insertMentionHandle(
  draft: string,
  handle: string,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
): string {
  const cleanHandle = handle.trim().replace(/^@+/, "");
  if (!cleanHandle) return draft;
  if (!draft.trim()) {
    return `@${cleanHandle} `;
  }
  const { tokens } = inspectDraftMentions(draft, agents, presets);
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.kind !== "mention" && tok.kind !== "group") break;
    const gap = draft.slice(cursor, tok.start);
    if (!/^[ \t]*$/.test(gap)) break;
    cursor = tok.end;
  }
  if (cursor > 0) {
    const prefix = draft.slice(0, cursor).trimEnd();
    const rest = draft.slice(cursor).replace(/^[ \t]+/, "");
    return rest ? `${prefix} @${cleanHandle} ${rest}` : `${prefix} @${cleanHandle} `;
  }
  return `@${cleanHandle} ${draft.replace(/^[ \t]+/, "")}`;
}

export function toggleAgentMentionInDraft(
  draft: string,
  agent: Agent,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
): string {
  const state = inspectDraftMentions(draft, agents, presets);
  if (state.mentionedAgentIds.has(agent.id)) {
    const spans = state.tokens.filter(
      (tok) => tok.kind === "mention" && tok.agent?.id === agent.id,
    );
    return removeTokenSpans(draft, spans);
  }
  const base = state.mentionedAll
    ? removeTokenSpans(
        draft,
        state.tokens.filter(
          (tok) =>
            tok.kind === "group" &&
            ALL_GROUP_TOKENS.has(draft.slice(tok.start + 1, tok.end).toLowerCase()),
        ),
      )
    : draft;
  return insertMentionHandle(base, agent.name || agent.displayName, agents, presets);
}

export function toggleAllMentionInDraft(
  draft: string,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
  allHandle = "all",
): string {
  const state = inspectDraftMentions(draft, agents, presets);
  if (state.mentionedAll) {
    const spans = state.tokens.filter(
      (tok) =>
        tok.kind === "group" &&
        ALL_GROUP_TOKENS.has(draft.slice(tok.start + 1, tok.end).toLowerCase()),
    );
    return removeTokenSpans(draft, spans);
  }
  const base = removeTokenSpans(
    draft,
    state.tokens.filter((tok) => tok.kind === "mention"),
  );
  return insertMentionHandle(base, allHandle, agents, presets);
}

export function clearMentionsInDraft(
  draft: string,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
): string {
  const state = inspectDraftMentions(draft, agents, presets);
  const spans = state.tokens.filter(
    (tok) => tok.kind === "mention" || tok.kind === "group",
  );
  return removeTokenSpans(draft, spans);
}
