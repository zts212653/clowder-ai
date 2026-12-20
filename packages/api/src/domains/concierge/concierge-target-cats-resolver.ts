/**
 * targetCats resolver (F229 Phase B)
 *
 * Resolves which cat(s) should receive a relay or propose_thread dispatch.
 *
 * Priority order (砚砚 P1: fail-closed, never blind-post):
 * 1. User explicitly specified targetCats → resolve against registry (catId / mentionPatterns / unique displayName)
 * 2. Thread recent participants (last 3 non-system messages) → candidates (relay only)
 * 3. feat_index attribution → candidates
 * 4. Candidates > 1 or == 0 → return candidates with needsSelection=true
 *    (UI shows selection card, user picks)
 * 5. Exactly 1 candidate → auto-select
 */

import type { CatId } from '@cat-cafe/shared';
import { catRegistry } from '@cat-cafe/shared';
import type { IMessageStore } from '../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../cats/services/stores/ports/ThreadStore.js';

export interface TargetCatsResult {
  /** Resolved target cats (empty if needsSelection + no candidates) */
  targetCats: string[];
  /** True if user must manually select (ambiguous or empty candidates) */
  needsSelection: boolean;
  /** Source of resolution for audit trail */
  source: 'explicit' | 'participant' | 'feat_index' | 'ambiguous' | 'none';
}

export interface TargetCatsResolverDeps {
  messageStore: IMessageStore;
  threadStore: IThreadStore;
}

export type CatTokenResolution =
  | { status: 'resolved'; catId: string }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'unknown' };

export interface ExplicitTargetCatsResolution {
  /** Unambiguously resolved canonical catIds (deduplicated, order-preserved). */
  targetCats: string[];
  /** Candidate catIds from ambiguous tokens (deduplicated, order-preserved). */
  candidateCats: string[];
  /** Tokens that matched no registered cat (normalized without leading @). */
  invalidTokens: string[];
}

function normalizeToken(raw: string): string {
  return raw.trim().replace(/^@/, '');
}

function findCaseInsensitiveCatId(allIds: readonly string[], lower: string): string | undefined {
  return allIds.find((id) => id.toLowerCase() === lower);
}

function findPatternMatches(
  configs: Record<string, { mentionPatterns?: readonly string[] } | undefined>,
  lower: string,
): string[] {
  const matches: string[] = [];
  for (const [id, config] of Object.entries(configs)) {
    const patterns = config?.mentionPatterns;
    if (!Array.isArray(patterns)) continue;
    const hit = patterns.some(
      (pattern) => typeof pattern === 'string' && normalizeToken(pattern).toLowerCase() === lower,
    );
    if (hit) matches.push(id);
  }
  return matches;
}

function findNameMatches(
  configs: Record<string, { displayName?: string; name?: string } | undefined>,
  lower: string,
): string[] {
  const matches: string[] = [];
  for (const [id, config] of Object.entries(configs)) {
    const displayName = typeof config?.displayName === 'string' ? config.displayName.trim().toLowerCase() : '';
    const name = typeof config?.name === 'string' ? config.name.trim().toLowerCase() : '';
    if (displayName === lower || name === lower) {
      matches.push(id);
    }
  }
  return matches;
}

function toTokenResolution(matches: readonly string[]): CatTokenResolution | null {
  if (matches.length === 1) return { status: 'resolved', catId: matches[0] };
  if (matches.length > 1) return { status: 'ambiguous', candidates: [...matches] };
  return null;
}

/**
 * Resolve a single cat identifier (canonical catId, @mentionPattern, or unique displayName/name)
 * against the runtime catRegistry.
 *
 * Guard: when registry is empty (not yet initialized at startup, or running in isolated unit tests),
 * passes normalized tokens through unchanged (matches cat-config-loader.ts:720).
 */
export function resolveCatToken(rawToken: string): CatTokenResolution {
  const token = normalizeToken(rawToken);
  if (!token) return { status: 'unknown' };

  const allIds = catRegistry.getAllIds();
  if (allIds.length === 0) return { status: 'resolved', catId: token };
  if (catRegistry.has(token)) return { status: 'resolved', catId: token };

  const lower = token.toLowerCase();
  const ciMatch = findCaseInsensitiveCatId(allIds, lower);
  if (ciMatch) return { status: 'resolved', catId: ciMatch };

  const configs = catRegistry.getAllConfigs();
  return (
    toTokenResolution(findPatternMatches(configs, lower)) ??
    toTokenResolution(findNameMatches(configs, lower)) ?? { status: 'unknown' }
  );
}

function appendUnique(list: string[], seen: Set<string>, value: string): void {
  if (seen.has(value)) return;
  seen.add(value);
  list.push(value);
}

/**
 * Resolve an explicit list of user/model-provided cat identifiers into canonical catIds,
 * ambiguous candidates, and invalid tokens.
 */
export function resolveExplicitTargetCats(explicitCats: readonly string[]): ExplicitTargetCatsResolution {
  const targetCats: string[] = [];
  const candidateCats: string[] = [];
  const invalidTokens: string[] = [];
  const seenTargets = new Set<string>();
  const seenCandidates = new Set<string>();

  for (const raw of explicitCats) {
    const token = normalizeToken(raw);
    if (!token) continue;
    const resolution = resolveCatToken(token);
    if (resolution.status === 'resolved') {
      appendUnique(targetCats, seenTargets, resolution.catId);
    } else if (resolution.status === 'ambiguous') {
      for (const candidate of resolution.candidates) {
        appendUnique(candidateCats, seenCandidates, candidate);
      }
    } else {
      invalidTokens.push(token);
    }
  }

  return { targetCats, candidateCats, invalidTokens };
}

const EMAIL_PREFIX_CHAR_RE = /[A-Za-z0-9._%+-]/;
const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9_-]/;

interface MentionHandleEntry {
  handleLower: string;
  catId: string;
  isAsciiTail: boolean;
}

function buildMentionHandleEntries(allIds: readonly string[]): MentionHandleEntry[] {
  const configs = catRegistry.getAllConfigs();
  const ownersByHandle = new Map<string, Set<string>>();
  const exactIdByLower = new Map<string, string>();

  const registerHandle = (rawHandle: string, catId: string) => {
    const normalized = normalizeToken(rawHandle).toLowerCase();
    if (!normalized) return;
    let owners = ownersByHandle.get(normalized);
    if (!owners) {
      owners = new Set<string>();
      ownersByHandle.set(normalized, owners);
    }
    owners.add(catId);
  };

  for (const id of allIds) {
    exactIdByLower.set(id.toLowerCase(), id);
    registerHandle(id, id);
    const patterns = configs[id]?.mentionPatterns;
    if (!Array.isArray(patterns)) continue;
    for (const pattern of patterns) {
      if (typeof pattern === 'string') registerHandle(pattern, id);
    }
  }

  const entries: MentionHandleEntry[] = [];
  for (const [handleLower, owners] of ownersByHandle) {
    const exactId = exactIdByLower.get(handleLower);
    const resolvedCatId = exactId ?? (owners.size === 1 ? [...owners][0] : undefined);
    if (!resolvedCatId) continue; // Fail-closed on ambiguous duplicate mention pattern
    entries.push({
      handleLower,
      catId: resolvedCatId,
      isAsciiTail: ASCII_TOKEN_CHAR_RE.test(handleLower[handleLower.length - 1] ?? ''),
    });
  }

  // Longest-match-first so `@codex-sol` wins over `@codex`
  return entries.sort((a, b) => b.handleLower.length - a.handleLower.length);
}

function matchHandleAt(
  lower: string,
  start: number,
  entries: readonly MentionHandleEntry[],
): { catId: string; endIndex: number } | null {
  for (const entry of entries) {
    if (!lower.startsWith(entry.handleLower, start)) continue;
    const afterPos = start + entry.handleLower.length;
    const nextChar = lower[afterPos];
    // Prevent partial ASCII token match (`@codex` matching `@codex-sol` or `@codex.com`)
    if (entry.isAsciiTail && nextChar && (ASCII_TOKEN_CHAR_RE.test(nextChar) || nextChar === '.')) {
      continue;
    }
    return { catId: entry.catId, endIndex: afterPos - 1 };
  }
  return null;
}

/**
 * Extract registered catIds explicitly @-mentioned in free text (longest-match-first).
 * Ignores email-like substrings (e.g. `user@codex.com`), ambiguous handles, and unregistered handles (e.g. `@co-creator`).
 * Returns empty array when catRegistry is empty.
 */
export function extractMentionedCatsFromText(text: string): string[] {
  if (!text) return [];
  const allIds = catRegistry.getAllIds();
  if (allIds.length === 0) return [];

  const handleEntries = buildMentionHandleEntries(allIds);
  const lower = text.toLowerCase();
  const matched: string[] = [];
  const seenCats = new Set<string>();

  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== '@') continue;
    // Skip email addresses like `user@codex.com`
    if (i > 0 && EMAIL_PREFIX_CHAR_RE.test(lower[i - 1])) continue;
    const hit = matchHandleAt(lower, i + 1, handleEntries);
    if (!hit) continue;
    appendUnique(matched, seenCats, hit.catId);
    i = hit.endIndex;
  }

  return matched;
}

/**
 * Resolve target cats for a relay intent.
 *
 * @param explicitCats - User-specified target cats (e.g. from @mention in their message)
 * @param threadId - Target thread to relay to
 * @param deps - Store dependencies
 */
export async function resolveTargetCats(
  explicitCats: string[] | undefined,
  threadId: string | undefined,
  deps: TargetCatsResolverDeps,
): Promise<TargetCatsResult> {
  // 1. User explicitly specified — validate & normalize against registry (cloud P2 fix).
  //    Filter out hallucinated/unknown catIds so they don't reach confirm card.
  if (explicitCats && explicitCats.length > 0) {
    const resolved = resolveExplicitTargetCats(explicitCats);
    if (resolved.targetCats.length > 0) {
      return { targetCats: resolved.targetCats, needsSelection: false, source: 'explicit' };
    }
    if (resolved.candidateCats.length > 0) {
      return { targetCats: resolved.candidateCats, needsSelection: true, source: 'ambiguous' };
    }
    // All explicit cats invalid → fall through to participant/none resolution
  }

  // 2. Thread participant resolution
  if (threadId) {
    const participants = await resolveFromParticipants(threadId, deps);
    if (participants.length === 1) {
      return { targetCats: participants, needsSelection: false, source: 'participant' };
    }
    if (participants.length > 1) {
      return { targetCats: participants, needsSelection: true, source: 'ambiguous' };
    }
  }

  // 3. No candidates found
  return { targetCats: [], needsSelection: true, source: 'none' };
}

/**
 * Get recent non-system cat participants from a thread.
 * Returns unique catIds from the last 3 cat messages.
 */
async function resolveFromParticipants(threadId: string, deps: TargetCatsResolverDeps): Promise<string[]> {
  try {
    const participants = await deps.threadStore.getParticipants(threadId);
    // Filter out empty/system entries
    return (participants as CatId[]).filter((id) => id && id !== 'system');
  } catch {
    return [];
  }
}
