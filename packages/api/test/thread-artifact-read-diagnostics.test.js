import assert from 'node:assert/strict';
import { test } from 'node:test';

const { observeThreadArtifactRead, observeGlobalArtifactRead } = await import(
  '../dist/domains/cats/services/agents/routing/thread-artifact-read-diagnostics.js'
);

test('global phase observation does not arm a CPU profiler or expose foreign diagnostic fields', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setTimeout', () => {
    assert.fail('global observation must not arm CPU sampling');
  });
  const entries = [];
  const value = { privatePayload: 'private-canary' };
  assert.equal(
    await observeGlobalArtifactRead({ info: (entry) => entries.push(entry) }, async (measure, _work, recordLineage) => {
      recordLineage('private-canary', 100);
      recordLineage('identity', Number.NaN);
      recordLineage('identity', 30);
      return measure('threads', () => {
        clock += 1500;
        return value;
      });
    }),
    value,
  );
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].lineagePhases, { identity: 30 });
  assert.deepEqual(entries[0].stages, { threads: 1500 });
  assert.doesNotMatch(JSON.stringify(entries), /private-canary|privatePayload/);
});

test('lineage observation separates identity, candidate lookup and final landing checks without changing authority', async (t) => {
  const { GlobalArtifactWorkLineageResolver } = await import(
    '../dist/domains/video-studio/content-owner/global-artifact-work-lineage.js'
  );
  let clock = 0;
  let identities = 0;
  t.mock.method(performance, 'now', () => clock);
  const resolver = new GlobalArtifactWorkLineageResolver({
    access: {
      authorizeThread: async () => {
        clock += 10;
      },
    },
    owner: {
      findSourcePublicationsBatch: async () => {
        clock += 30;
        return new Map([['artifact:0', []]]);
      },
    },
    sources: {
      messageIdentity: async () => {
        identities++;
        clock += 20;
        return {
          matchingItemCount: 1,
          publication: { sourceRef: 'private-source', artifactRef: 'private-url', revision: '1' },
        };
      },
    },
    media: {},
  });
  const input = {
    ownerUserId: 'private-owner',
    artifacts: [
      {
        catId: 'sonnet',
        type: 'image',
        threadId: 'private-thread',
        sourceMessageId: 'private-message',
        url: '/uploads/private.png',
        createdAt: 1,
        publicationItem: { kind: 'content-block', index: 0 },
      },
    ],
  };
  const phases = [];
  assert.deepEqual(await resolver.resolve(input, (phase, elapsedMs) => phases.push({ phase, elapsedMs })), [undefined]);
  assert.deepEqual(phases, [
    { phase: 'identity', elapsedMs: 30 },
    { phase: 'candidates', elapsedMs: 30 },
    { phase: 'landing', elapsedMs: 20 },
  ]);
  assert.equal(identities, 2, 'the final source identity remains a fresh authority check');
  assert.doesNotMatch(JSON.stringify(phases), /private/);
  assert.deepEqual(
    await resolver.resolve(input, () => {
      throw new Error('diagnostic sink unavailable');
    }),
    [undefined],
  );
  assert.equal(identities, 4, 'a failed observer never bypasses or replaces the fresh source checks');
});

test('lineage observation preserves real read failures and the non-landing authorization result', async (t) => {
  const { GlobalArtifactWorkLineageResolver } = await import(
    '../dist/domains/video-studio/content-owner/global-artifact-work-lineage.js'
  );
  const { MediaOwnerError } = await import('../dist/domains/video-studio/content-owner/media-errors.js');
  const phases = ['identity', 'candidates', 'landing'];
  const input = {
    ownerUserId: 'owner',
    artifacts: [
      {
        catId: 'sonnet',
        type: 'image',
        threadId: 'T',
        sourceMessageId: 'M',
        url: '/uploads/x.png',
        createdAt: 1,
        publicationItem: { kind: 'content-block', index: 0 },
      },
    ],
  };
  for (const phase of [...phases, 'denied']) {
    await t.test(phase, async () => {
      const failure = phase === 'denied' ? new MediaOwnerError('access_denied') : new Error(`${phase}-read-failed`);
      const resolver = () => {
        let identities = 0;
        return new GlobalArtifactWorkLineageResolver({
          access: {
            authorizeThread: async () => {
              if (phase === 'denied') throw failure;
            },
          },
          owner: {
            findSourcePublicationsBatch: async () => {
              if (phase === 'candidates') throw failure;
              return new Map([['artifact:0', []]]);
            },
          },
          sources: {
            messageIdentity: async () => {
              identities++;
              if (phase === 'identity' || (phase === 'landing' && identities === 2)) throw failure;
              return {
                matchingItemCount: 1,
                publication: { sourceRef: 'source', artifactRef: 'artifact', revision: '1' },
              };
            },
          },
          media: {},
        });
      };
      const observed = [];
      const record = (name, elapsedMs) => observed.push({ phase: name, elapsedMs });
      if (phase === 'denied') {
        assert.deepEqual(await resolver().resolve(input), [undefined], 'unobserved authorization control');
        assert.deepEqual(await resolver().resolve(input, record), [undefined]);
      } else {
        await assert.rejects(resolver().resolve(input), (error) => error === failure, 'unobserved read control');
        await assert.rejects(
          resolver().resolve(input, record),
          (error) => error === failure,
          'the observer must propagate the identical read error',
        );
      }
      assert.deepEqual(
        observed.map((entry) => entry.phase),
        phase === 'denied' ? ['identity'] : phases.slice(0, phases.indexOf(phase) + 1),
      );
      assert.ok(observed.every((entry) => Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0));
    });
  }
});

test('slow artifact diagnostics attribute actual stages without payloads and preserve failures', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const entries = [];
  const logger = { info: (entry, message) => entries.push({ entry, message }) };
  const canary = { content: 'private-payload-canary', sourceMessageId: 'private-coordinate-canary' };
  assert.equal(
    await observeThreadArtifactRead(logger, async (measure) => {
      return measure('messages', () => {
        clock += 10;
        return canary;
      });
    }),
    canary,
  );
  assert.deepEqual(entries, [], 'fast reads emit no diagnostic');
  const result = await observeThreadArtifactRead(logger, async (measure) => {
    await measure('messages', async () => {
      clock += 20;
    });
    return measure('liveFiles', async () => {
      clock += 1200;
      return canary;
    });
  });
  assert.equal(result, canary);
  assert.deepEqual(entries[0].entry, {
    handlerElapsedMs: 1220,
    stages: { messages: 20, liveFiles: 1200 },
    status: 'success',
  });
  const failure = new Error('private-failure-canary');
  await assert.rejects(
    observeThreadArtifactRead(logger, async (measure) => {
      return measure('lineage', () => {
        clock += 2000;
        throw failure;
      });
    }),
    (error) => error === failure,
  );
  assert.deepEqual(entries[1].entry, { handlerElapsedMs: 2000, stages: { lineage: 2000 }, status: 'failed' });
  assert.ok(!JSON.stringify(entries).includes('canary'));
  assert.equal(
    await observeThreadArtifactRead(
      {
        info() {
          throw failure;
        },
      },
      async (measure) => {
        return measure('tasks', () => {
          clock += 1500;
          return canary;
        });
      },
    ),
    canary,
    'logging failure does not change an otherwise successful read',
  );
});

test('slow request logs the request-local Work phases including the final fence without payloads', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const entries = [];
  const report = {
    outcome: 'success',
    elapsedMs: 1500,
    phases: {
      admission: 0,
      discovery: 700,
      visibility: 100,
      selectedVersions: 200,
      manifestValidation: 400,
      finalAuthorization: 100,
    },
    counts: { pages: 2, heads: 12, selectedVersions: 12, returned: 12 },
    mainLoop: { activeMs: 10, idleMs: 1490, utilization: 10 / 1500 },
    privatePayload: 'private-payload-canary',
  };
  const result = await observeThreadArtifactRead(
    { info: (entry) => entries.push(entry) },
    async (_measure, recordWorkRead) => {
      recordWorkRead(report);
      clock += 1500;
      return 'unchanged';
    },
  );
  assert.equal(result, 'unchanged');
  assert.equal(entries.length, 1);
  const { privatePayload: _removed, ...expected } = report;
  assert.deepEqual(entries[0].independentWorkRead, expected);
  assert.doesNotMatch(JSON.stringify(entries), /private-payload-canary|privatePayload/);
});
