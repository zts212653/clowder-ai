/**
 * targetCats resolver tests (F229 Phase B)
 *
 * Verifies the fail-closed resolution order:
 * 1. Explicit → direct use
 * 2. Thread participants → auto if 1, selection if >1
 * 3. None → selection required
 */

import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it } from 'node:test';

async function loadResolver() {
  const { resolveTargetCats } = await import('../dist/domains/concierge/concierge-target-cats-resolver.js');
  return resolveTargetCats;
}

/** Minimal stub deps for tests */
function stubDeps(participants = []) {
  return {
    messageStore: { getByThread: async () => [] },
    threadStore: {
      getParticipants: async () => participants,
    },
  };
}

describe('resolveTargetCats', () => {
  it('returns explicit cats directly', async () => {
    const resolve = await loadResolver();
    const result = await resolve(['codex', 'opus'], 'thread-1', stubDeps());
    assert.deepStrictEqual(result.targetCats, ['codex', 'opus']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'explicit');
  });

  it('auto-selects when exactly 1 participant', async () => {
    const resolve = await loadResolver();
    const result = await resolve(undefined, 'thread-1', stubDeps(['codex']));
    assert.deepStrictEqual(result.targetCats, ['codex']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'participant');
  });

  it('requires selection when >1 participants', async () => {
    const resolve = await loadResolver();
    const result = await resolve(undefined, 'thread-1', stubDeps(['codex', 'opus', 'sonnet']));
    assert.deepStrictEqual(result.targetCats, ['codex', 'opus', 'sonnet']);
    assert.strictEqual(result.needsSelection, true);
    assert.strictEqual(result.source, 'ambiguous');
  });

  it('requires selection when 0 participants', async () => {
    const resolve = await loadResolver();
    const result = await resolve(undefined, 'thread-1', stubDeps([]));
    assert.deepStrictEqual(result.targetCats, []);
    assert.strictEqual(result.needsSelection, true);
    assert.strictEqual(result.source, 'none');
  });

  it('requires selection when no threadId', async () => {
    const resolve = await loadResolver();
    const result = await resolve(undefined, undefined, stubDeps());
    assert.deepStrictEqual(result.targetCats, []);
    assert.strictEqual(result.needsSelection, true);
    assert.strictEqual(result.source, 'none');
  });

  it('explicit cats take priority over participants', async () => {
    const resolve = await loadResolver();
    const result = await resolve(['opus'], 'thread-1', stubDeps(['codex', 'sonnet']));
    assert.deepStrictEqual(result.targetCats, ['opus']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'explicit');
  });

  it('filters out system participant', async () => {
    const resolve = await loadResolver();
    const result = await resolve(undefined, 'thread-1', stubDeps(['system', 'codex']));
    // Should have 1 non-system participant → auto-select
    assert.deepStrictEqual(result.targetCats, ['codex']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'participant');
  });
});

// ---------------------------------------------------------------------------
// Cloud P2 fix: explicit cats validation against catRegistry
// ---------------------------------------------------------------------------
describe('resolveTargetCats — registry validation (cloud P2)', () => {
  let resolveTargetCats;
  let catRegistry;

  before(async () => {
    const resolverMod = await import('../dist/domains/concierge/concierge-target-cats-resolver.js');
    resolveTargetCats = resolverMod.resolveTargetCats;
    const sharedMod = await import('@cat-cafe/shared');
    catRegistry = sharedMod.catRegistry;
  });

  beforeEach(() => {
    // Clear harness-preloaded cats so each test controls its own registry state.
    // Without this, `catRegistry.register('opus', ...)` throws "already registered"
    // under `pnpm --filter @cat-cafe/api test` which preloads the full cat config.
    catRegistry.reset();
  });

  afterEach(() => {
    catRegistry.reset();
  });

  it('filters out unknown catIds when registry is populated', async () => {
    // Register only 'opus' — 'notacat' is hallucinated
    catRegistry.register('opus', { displayName: 'Opus', clientId: 'anthropic', model: 'claude-opus-4-6' });
    const result = await resolveTargetCats(['opus', 'notacat'], 'thread-1', stubDeps());
    assert.deepStrictEqual(result.targetCats, ['opus']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'explicit');
  });

  it('falls through when ALL explicit cats are unknown', async () => {
    catRegistry.register('opus', { displayName: 'Opus', clientId: 'anthropic', model: 'claude-opus-4-6' });
    // Both explicit cats are invalid → fall through to participant resolution
    const result = await resolveTargetCats(['notacat', 'fakeid'], 'thread-1', stubDeps(['opus']));
    // Should auto-select from participants since all explicit cats were invalid
    assert.deepStrictEqual(result.targetCats, ['opus']);
    assert.strictEqual(result.source, 'participant');
  });

  it('passes explicit cats through when registry is empty (unit test guard)', async () => {
    // Registry is empty (reset in afterEach) — should pass all through
    const result = await resolveTargetCats(['anything', 'goes'], undefined, stubDeps());
    assert.deepStrictEqual(result.targetCats, ['anything', 'goes']);
    assert.strictEqual(result.needsSelection, false);
    assert.strictEqual(result.source, 'explicit');
  });

  it('resolves mentionPatterns handles and unique displayNames to canonical catIds', async () => {
    const { resolveExplicitTargetCats, extractMentionedCatsFromText } = await import(
      '../dist/domains/concierge/concierge-target-cats-resolver.js'
    );
    catRegistry.register('codex-sol', {
      displayName: '砚砚',
      mentionPatterns: ['@codex-sol', '@砚砚', '@缅因猫'],
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
    });
    catRegistry.register('opus-1', {
      displayName: '布偶猫',
      mentionPatterns: ['@opus1'],
      clientId: 'anthropic',
      defaultModel: 'claude-opus-4-6',
    });
    catRegistry.register('opus-2', {
      displayName: '布偶猫',
      mentionPatterns: ['@opus2'],
      clientId: 'anthropic',
      defaultModel: 'claude-opus-4-6',
    });

    // Mention pattern resolves to canonical catId
    const byHandle = resolveExplicitTargetCats(['@砚砚', 'codex-sol']);
    assert.deepStrictEqual(byHandle.targetCats, ['codex-sol']);
    assert.deepStrictEqual(byHandle.candidateCats, []);
    assert.deepStrictEqual(byHandle.invalidTokens, []);

    // Ambiguous displayName does NOT guess — returns candidateCats
    const ambiguous = resolveExplicitTargetCats(['布偶猫']);
    assert.deepStrictEqual(ambiguous.targetCats, []);
    assert.deepStrictEqual(ambiguous.candidateCats, ['opus-1', 'opus-2']);

    // Unknown token is reported in invalidTokens
    const unknown = resolveExplicitTargetCats(['@ghost-cat']);
    assert.deepStrictEqual(unknown.targetCats, []);
    assert.deepStrictEqual(unknown.invalidTokens, ['ghost-cat']);

    // Text mention extraction resolves explicit @mentions and ignores emails
    const extracted = extractMentionedCatsFromText('请 @砚砚 和 @opus1 跟进，联系 user@codex-sol.com');
    assert.deepStrictEqual(extracted, ['codex-sol', 'opus-1']);
  });

  it('extractMentionedCatsFromText fails closed on duplicate ambiguous mentionPatterns', async () => {
    const { extractMentionedCatsFromText } = await import(
      '../dist/domains/concierge/concierge-target-cats-resolver.js'
    );
    catRegistry.register('cat-a', {
      displayName: '猫A',
      mentionPatterns: ['@shared-alias', '@cat-a'],
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
    });
    catRegistry.register('cat-b', {
      displayName: '猫B',
      mentionPatterns: ['@shared-alias', '@cat-b'],
      clientId: 'anthropic',
      defaultModel: 'claude-opus-4-6',
    });

    assert.deepStrictEqual(extractMentionedCatsFromText('请 @shared-alias 来处理'), []);
    assert.deepStrictEqual(extractMentionedCatsFromText('请 @shared-alias 和 @cat-b 来处理'), ['cat-b']);
  });
});
