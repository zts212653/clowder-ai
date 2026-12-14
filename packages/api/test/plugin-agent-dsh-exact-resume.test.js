import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, saved, savedNativeQueueProvider, startDshQueue } from './helpers/dsh-exact-resume-fixture.js';

const cwd = process.cwd();
const zipBlocks = [
  { type: 'file', fileName: 'changes.zip', mimeType: 'application/zip', url: '/uploads/changes.zip', fileSize: 22 },
];

test('a ZIP rejected by the DSH Host settles the original response and releases its queue slot', async (t) => {
  await import('./helpers/setup-cat-registry.js');
  const answer = 'DSH accepted the next text turn';
  const f = fixture(t, { catId: 'opus', nativeSessions: ['original'], answer });
  t.after(() => f.service.releaseAll('fixture-ended'));
  const provider = savedNativeQueueProvider(f);
  await Array.fromAsync(provider.invoke('warm the existing session', { invocationId: 'warm' }));
  const { send, parentStatus } = startDshQueue(provider, 'dsh-zip-thread', 'dsh-zip-owner');

  const reply = await send('zip-only', '', zipBlocks);
  assert.equal(reply?.lifecycle?.status, 'failed');
  assert.match(reply.content, /仅支持文本/);
  assert.equal(parentStatus(), 'failed');
  assert.deepEqual(f.workerTurns, ['warm']);
  assert.deepEqual(f.calls, [
    ['resume', 'original'],
    ['prompt', 'original', 'warm the existing session'],
  ]);

  const next = await send('next-text', 'continue after the unsupported ZIP');
  assert.equal(next?.lifecycle?.status, 'completed');
  assert.equal(next.content, answer);
  assert.equal(parentStatus(), 'succeeded');
  assert.deepEqual(f.workerTurns, ['warm', 'journey-2']);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2].slice(0, 2), ['prompt', 'original']);

  const cold = await Array.fromAsync(
    f.service.invoke('reject before opening a second host session', {
      ...f.options,
      hostSessionId: 'separate-cold-host',
      invocationId: 'cold-zip',
      sessionId: 'original',
      contentBlocks: zipBlocks,
    }),
  );
  assert.deepEqual(
    cold.map(({ type, providerTeardown }) => [type, providerTeardown]),
    [
      ['error', undefined],
      ['done', undefined],
    ],
  );
  assert.match(cold[0].error, /仅支持文本/);
  assert.deepEqual(f.workerResumes, [{ nativeSessionId: 'original', onUnavailable: 'fail' }]);
  assert.equal(f.calls.length, 3);
});

test('a DSH ACP idle failure settles the queued reply and the same native session accepts a follow-up', async (t) => {
  await import('./helpers/setup-cat-registry.js');
  const answer = 'DSH resumed the original session';
  const f = fixture(t, { catId: 'opus', nativeSessions: ['original'], answer, idleFailure: true });
  t.after(() => f.service.releaseAll('fixture-ended'));
  const { send, parentStatus, turns } = startDshQueue(savedNativeQueueProvider(f), 'dsh-idle-thread', 'dsh-idle-owner');

  const stalled = await send('stall-first-event', 'fixture idle');
  assert.equal(stalled?.lifecycle?.status, 'failed');
  assert.match(stalled.content, /Stream idle: no events for 90018ms after 0 events received/);
  assert.equal(parentStatus(), 'failed');
  const child = await turns.get(stalled.lifecycle.invocationId);
  assert.equal(child.status, 'failed');
  assert.ok(child.providerTeardownAt);
  assert.deepEqual(
    f.calls.map(([kind, native]) => [kind, native]),
    [
      ['resume', 'original'],
      ['prompt', 'original'],
      ['close', undefined],
    ],
  );

  const followup = await send('after-stall', 'conclude the original session');
  assert.equal(followup?.lifecycle?.status, 'completed');
  assert.equal(followup.content, answer);
  assert.equal(parentStatus(), 'succeeded');
  assert.deepEqual(
    f.calls.slice(-2).map(([kind, native]) => [kind, native]),
    [
      ['resume', 'original'],
      ['prompt', 'original'],
    ],
  );
  assert.equal(
    f.calls.some(([kind]) => kind === 'new'),
    false,
  );
});

for (const closeFails of [false, true]) {
  test(`approved saved DSH does not replace a missing ID when shutdown ${closeFails ? 'times out' : 'succeeds'}`, async (t) => {
    const f = fixture(t, { closeFails });
    const events = await Array.fromAsync(
      f.service.invoke('must not prompt a replacement', { ...f.options, sessionId: 'original' }),
    );
    assert.deepEqual(f.calls, [['resume', 'original'], ['close']]);
    assert.deepEqual(
      events.map(({ type, errorCode }) => [type, errorCode]),
      [
        ['error', 'resume_unavailable'],
        ['done', 'resume_unavailable'],
      ],
    );
    assert.ok(events.every(({ metadata }) => !metadata?.sessionId));
    assert.deepEqual(f.seen, [{ nativeId: 'original', policy: 'fail', saved }]);
    assert.deepEqual(f.workerResumes, [{ nativeSessionId: 'original', onUnavailable: 'fail' }]);
  });
}

test('a DSH local archive cannot register the reserved official provider', (t) => {
  const f = fixture(t, { localArchive: true });
  assert.equal(f.provider, undefined);
  assert.deepEqual(f.calls, []);
});

test('fresh and absent saved-launch cases retain existing ACP open policy', async (t) => {
  for (const [config, resume] of [
    [{}, false],
    [{ useSavedRole: false }, true],
  ]) {
    const f = fixture(t, config);
    assert.deepEqual(
      await f.provider.openSession(
        {
          sessionId: 'fixture-host',
          cwd,
          instructions: 'fixture',
          hostOptions: f.options,
          ...(resume ? { resume: { nativeSessionId: 'original', onUnavailable: 'start_new' } } : {}),
        },
        new AbortController().signal,
      ),
      {
        ok: true,
        binding: { state: 'bound', nativeSessionId: 'replacement' },
        ...(resume ? { resumeFallback: { previousSessionId: 'original', reason: 'unavailable' } } : {}),
      },
    );
    assert.deepEqual(f.calls, resume ? [['resume', 'original'], ['close'], ['new']] : [['new']]);
    assert.equal(f.seen[0].policy, resume ? 'start_new' : undefined);
  }
});

for (const replacementExists of [false, true]) {
  test(`approved saved DSH follows a changed binding to a ${replacementExists ? 'valid' : 'missing'} ID`, async (t) => {
    const f = fixture(t, { nativeSessions: replacementExists ? ['original', 'other'] : ['original'] });
    t.after(() => f.service.releaseAll('fixture-ended'));
    for (const prompt of ['first', 'warm']) {
      const events = await Array.fromAsync(
        f.service.invoke(prompt, { ...f.options, sessionId: 'original', invocationId: prompt }),
      );
      assert.deepEqual(
        events.map(({ type, errorCode, metadata }) => [type, errorCode, metadata.sessionId]),
        [['done', undefined, 'original']],
      );
    }
    assert.deepEqual(f.calls, [
      ['resume', 'original'],
      ['prompt', 'original', 'first'],
      ['prompt', 'original', 'warm'],
    ]);

    const events = await Array.fromAsync(
      f.service.invoke('after rebind', {
        ...f.options,
        sessionId: 'other',
        invocationId: 'rebound',
        ...(replacementExists ? { systemPrompt: 'instructions changed too' } : {}),
      }),
    );
    assert.deepEqual(
      events.map(({ type, errorCode, metadata }) => [type, errorCode, metadata.sessionId]),
      replacementExists
        ? [['done', undefined, 'other']]
        : [
            ['error', 'resume_unavailable', undefined],
            ['done', 'resume_unavailable', undefined],
          ],
    );
    assert.deepEqual(f.calls.slice(3), [
      ['close'],
      ['resume', 'other'],
      ...(replacementExists ? [['prompt', 'other', 'after rebind']] : [['close']]),
    ]);
    assert.deepEqual(f.workerResumes, [
      { nativeSessionId: 'original', onUnavailable: 'fail' },
      { nativeSessionId: 'other', onUnavailable: 'fail' },
    ]);
  });
}
