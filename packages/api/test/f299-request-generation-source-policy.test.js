import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

let requestGenerationSourceKey;
let encodeMemoryCueSourceRef;
let encodeProfileSourceRef;
let requestGenerationMessageSourceRefs;
let requestGenerationPresentations;
let resolveRequestGenerationSourceStates;
let codexActiveWorkContext;

before(async () => {
  ({ codexActiveWorkContext } = await import(
    '../dist/domains/cats/services/agents/providers/codex-active-work-context.js'
  ));
  ({
    encodeMemoryCueSourceRef,
    encodeProfileSourceRef,
    requestGenerationSourceKey,
    resolveRequestGenerationSourceStates,
  } = await import('../dist/domains/cats/services/session/transcript-index/request-generation-source-policy.js'));
  ({ requestGenerationMessageSourceRefs, requestGenerationPresentations } = await import(
    '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
  ));
});

describe('F299 request-generation source policy', () => {
  it('resolves native-compaction source coordinates through the same message owner policy', async () => {
    const context = codexActiveWorkContext({
      threadId: 'thread-1',
      invocationId: 'inv-1',
      promptMessageIds: ['source'],
    });
    assert.deepEqual(context.sourceRefs, [{ owner: 'message', ref: 'thread-1:source' }]);
    assert.match(context.body, /"promptMessageIds":\["source"\]/);
    for (const [state, message] of [
      ['available', { id: 'source', threadId: 'thread-1', userId: 'owner-1' }],
      ['deleted', { id: 'source', threadId: 'thread-1', userId: 'owner-1', _tombstone: true }],
      ['redacted', { id: 'source', threadId: 'thread-1', userId: 'another-owner' }],
    ]) {
      const states = await resolveRequestGenerationSourceStates(context.sourceRefs, {
        userId: 'owner-1',
        threadId: 'thread-1',
        invocationId: 'inv-1',
        messageStore: { getById: async () => message },
      });
      assert.equal([...states.values()][0], state);
    }
  });
  it('inherits message hard-delete, soft-delete, and owner scope without inventing absence truth', async () => {
    const messages = new Map([
      ['available', { id: 'available', threadId: 'thread-1', userId: 'owner-1' }],
      ['soft', { id: 'soft', threadId: 'thread-1', userId: 'owner-1', deletedAt: 10 }],
      ['hard', { id: 'hard', threadId: 'thread-1', userId: 'owner-1', deletedAt: 11, _tombstone: true }],
      ['foreign', { id: 'foreign', threadId: 'thread-1', userId: 'other-owner' }],
    ]);
    const refs = ['available', 'soft', 'hard', 'foreign', 'missing'].map((id) => ({
      owner: 'message',
      ref: `thread-1:${id}`,
    }));
    const states = await resolveRequestGenerationSourceStates(refs, {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
      messageStore: { getById: async (id) => messages.get(id) ?? null },
    });

    assert.deepEqual(
      refs.map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['available', 'redacted', 'deleted', 'redacted', 'unknown'],
    );
  });

  it('asks canonical registry, profile, and memory owners instead of using unconditional available refs', async () => {
    const profileDigest = `hmac-sha256:${'b'.repeat(64)}`;
    const refs = [
      { owner: 'system_prompt', ref: 'registry:cat-cafe-owned' },
      { owner: 'system_prompt', ref: 'registry-revision:42' },
      { owner: 'home_state', ref: encodeProfileSourceRef('capsule', profileDigest) },
      {
        owner: 'memory',
        ref: encodeMemoryCueSourceRef({ family: 'person_memory', anchor: 'person-memory:p-1', revision: 'rev-1' }),
      },
      {
        owner: 'memory',
        ref: encodeMemoryCueSourceRef({
          family: 'person_memory',
          anchor: 'person-memory:forgotten',
          revision: 'rev-2',
        }),
      },
    ];
    const states = await resolveRequestGenerationSourceStates(refs, {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
      catId: 'codex-sol',
      keyedContentDigest: async () => profileDigest,
      readProfile: async () => ({ content: 'current capsule', path: '/private/capsule' }),
      readPersonCueAvailability: async ({ anchor }) =>
        anchor.endsWith('forgotten')
          ? { status: 'not_available', invalidationReason: 'source_forgotten' }
          : { status: 'ok' },
    });
    assert.deepEqual(
      refs.map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['available', 'unknown', 'available', 'available', 'deleted'],
    );
  });

  it('projects historical Person availability from canonical status', async () => {
    const outcomes = new Map([
      ['person_available', { status: 'ok' }],
      ['person_forgotten', { status: 'not_available', invalidationReason: 'source_forgotten' }],
      ['person_corrected', { status: 'not_available', invalidationReason: 'source_corrected' }],
      ['person_revoked', { status: 'not_available', invalidationReason: 'scope_revoked' }],
      ['person_unavailable', { status: 'not_available' }],
    ]);
    const refs = [...outcomes.keys()].map((id) => ({
      owner: 'memory',
      ref: encodeMemoryCueSourceRef({ family: 'person_memory', anchor: `person-memory:${id}`, revision: 'revision' }),
    }));
    const states = await resolveRequestGenerationSourceStates(refs, {
      userId: 'owner-1',
      threadId: 'default',
      invocationId: 'inv-1',
      readPersonCueAvailability: async ({ anchor, revision }) => {
        assert.equal(revision, 'revision');
        return outcomes.get(anchor.slice('person-memory:'.length));
      },
    });
    assert.deepEqual(
      refs.map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['available', 'deleted', 'redacted', 'redacted', 'unknown'],
    );
  });

  it('projects historical Taste availability from canonical status', async () => {
    const ref = {
      owner: 'memory',
      ref: encodeMemoryCueSourceRef({
        family: 'taste',
        anchor: 'taste-dimensions:cognitive-honesty',
        revision: 'old-revision',
      }),
    };
    const input = {
      userId: 'owner-1',
      threadId: 'default',
      invocationId: 'inv',
    };
    for (const [availability, expected] of [
      [{ status: 'ok' }, 'available'],
      [{ status: 'not_available', invalidationReason: 'source_forgotten' }, 'deleted'],
      [{ status: 'not_available', invalidationReason: 'source_corrected' }, 'redacted'],
      [{ status: 'not_available' }, 'unknown'],
    ]) {
      const states = await resolveRequestGenerationSourceStates([ref], {
        ...input,
        readTasteCueAvailability: async ({ revision }) => {
          assert.equal(revision, 'old-revision');
          return availability;
        },
      });
      assert.equal(states.get(requestGenerationSourceKey(ref)), expected);
    }
  });

  it('records lifecycle presentations under their declaring plugin as opaque runtime context', () => {
    const sourceRef = 'memory-plugin-receipt:v1:fixture';
    const [presentation] = requestGenerationPresentations([
      { binding: { pluginId: 'dev.fixture' }, fragment: { sourceRefs: [sourceRef] } },
    ]);
    assert.deepEqual(presentation, {
      owner: 'dev.fixture',
      kind: 'runtime_context',
      sourceRefs: [{ owner: 'runtime_context', ref: sourceRef }],
      decision: 'admitted',
    });
  });

  it('resolves previously recorded memory cue coordinates before reveal', async () => {
    const refs = [
      { family: 'person_memory', anchor: 'person-memory:p-1', revision: 'rev-1' },
      { family: 'evidence', anchor: 'feature:F299', revision: 'rev-2' },
      { family: 'owned_seed', anchor: 'owned-seed:codex-sol:seed_1', revision: 'rev-seed' },
    ].map((coordinate) => ({ owner: 'memory', ref: encodeMemoryCueSourceRef(coordinate) }));
    const reads = [];
    const record =
      (family) =>
      async ({ anchor, revision }) => {
        reads.push({ family, anchor, revision });
        return { status: 'ok' };
      };
    const states = await resolveRequestGenerationSourceStates(refs, {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
      catId: 'codex-sol',
      readPersonCueAvailability: record('person_memory'),
      readEvidenceCueAvailability: record('evidence'),
      readOwnedSeedCueAvailability: record('owned_seed'),
    });

    assert.deepEqual(reads, [
      { family: 'person_memory', anchor: 'person-memory:p-1', revision: 'rev-1' },
      { family: 'evidence', anchor: 'feature:F299', revision: 'rev-2' },
      { family: 'owned_seed', anchor: 'owned-seed:codex-sol:seed_1', revision: 'rev-seed' },
    ]);
    assert.deepEqual(
      refs.map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['available', 'available', 'available'],
    );
  });

  it('attributes submitted message bytes only to admitted presentations and concrete assembly owners', () => {
    const refs = requestGenerationMessageSourceRefs({
      threadId: 'thread-1',
      invocationId: 'inv-1',
      promptMessageIds: ['message-1'],
      presentations: [
        {
          owner: 'memory/private',
          kind: 'memory',
          decision: 'admitted',
          sourceRefs: [{ owner: 'memory', ref: 'cue:admitted' }],
        },
        {
          owner: 'memory/private',
          kind: 'memory',
          decision: 'omitted',
          sourceRefs: [{ owner: 'memory', ref: 'cue:omitted' }],
          reason: 'presentation_not_admitted',
        },
      ],
      injectSystemPrompt: true,
      hasContextHint: true,
      hasStagingPrepend: true,
      hasMissionPrefix: true,
    });

    assert.deepEqual(refs, [
      { owner: 'message', ref: 'thread-1:message-1' },
      { owner: 'memory', ref: 'cue:admitted' },
      { owner: 'system_prompt', ref: 'registry:cat-cafe-owned' },
      { owner: 'runtime_context', ref: 'context-management-hint:inv-1' },
      { owner: 'system_prompt', ref: 'staging:adr-038' },
      { owner: 'home_state', ref: 'thread-mission:thread-1' },
      { owner: 'runtime_context', ref: 'transcript-path-hints:thread-1' },
    ]);
  });

  it('uses the owning status reader for retained Cue sources and preserves revocation and supersession', async () => {
    const families = ['evidence', 'profile', 'owned_seed', 'event', 'matter', 'thread_overview'];
    const refs = families.map((family) => ({
      owner: 'memory',
      ref: encodeMemoryCueSourceRef({ family, anchor: family + '-source', revision: 'retained' }),
    }));
    const read =
      (family, result) =>
      async ({ anchor, revision }) => {
        assert.deepEqual([anchor, revision], [family + '-source', 'retained']);
        return result;
      };
    const states = await resolveRequestGenerationSourceStates(refs, {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
      catId: 'codex-sol',
      readEvidenceCueAvailability: read('evidence', { status: 'not_available', invalidationReason: 'superseded' }),
      readProfileCueAvailability: read('profile', { status: 'not_available', invalidationReason: 'source_corrected' }),
      readOwnedSeedCueAvailability: read('owned_seed', {
        status: 'not_available',
        invalidationReason: 'source_forgotten',
      }),
      readEventCueAvailability: read('event', { status: 'not_available', invalidationReason: 'expired' }),
      readMatterCueAvailability: read('matter', { status: 'not_available', invalidationReason: 'scope_revoked' }),
      readThreadOverviewCueAvailability: read('thread_overview', { status: 'ok' }),
    });
    assert.deepEqual(
      refs.map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['redacted', 'redacted', 'deleted', 'redacted', 'redacted', 'available'],
    );
  });

  it('keeps a routing projection bound to its exact invocation', async () => {
    const current = { owner: 'runtime_context', ref: 'routing-context:inv-1' };
    const foreign = { owner: 'runtime_context', ref: 'routing-context:inv-2' };
    const states = await resolveRequestGenerationSourceStates([current, foreign], {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
    });

    assert.deepEqual(
      [current, foreign].map((ref) => states.get(requestGenerationSourceKey(ref))),
      ['available', 'redacted'],
    );
  });

  it('redacts an older capsule revision and marks a forgotten capsule deleted', async () => {
    const expectedDigest = `hmac-sha256:${'a'.repeat(64)}`;
    const currentDigest = `hmac-sha256:${'b'.repeat(64)}`;
    const ref = { owner: 'home_state', ref: encodeProfileSourceRef('capsule', expectedDigest) };
    const base = {
      userId: 'owner-1',
      threadId: 'thread-1',
      invocationId: 'inv-1',
      catId: 'codex-sol',
      keyedContentDigest: async () => currentDigest,
    };
    const changed = await resolveRequestGenerationSourceStates([ref], {
      ...base,
      readProfile: async () => ({ content: 'new capsule', path: '/private/capsule' }),
    });
    const forgotten = await resolveRequestGenerationSourceStates([ref], {
      ...base,
      readProfile: async () => null,
    });

    assert.equal(changed.get(requestGenerationSourceKey(ref)), 'redacted');
    assert.equal(forgotten.get(requestGenerationSourceKey(ref)), 'deleted');
  });
});
