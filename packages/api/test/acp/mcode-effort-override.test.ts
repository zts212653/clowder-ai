import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';
import {
  createFakeMcode,
  type HostAppliedEfforts,
  type HostEffortConfirmation,
  M4,
  M31,
  MCODE_LAUNCH,
} from '../helpers/mcode-effort-fake-agent.js';

// The only simulated boundary is the ACP wire of a MiniMax Code agent (see mcode-effort-fake-agent).
// Session leases, the provider turn and the session-configuration writes are production code. The
// thread's persisted record of the Host-written tier stands in for the thread store the way the
// invocation pipeline uses it: read before the turn, written by the provider's confirmation.

type Launch = 'mcode' | 'other';
type Event = { type: string; content?: string };
let nextId = 0;

function mcode(
  target: string,
  {
    modelGate = true,
    advertisesEffort = true,
    launch = 'mcode',
  }: { modelGate?: boolean; advertisesEffort?: boolean; launch?: Launch } = {},
) {
  const catId = `mcode-effort-${nextId++}`;
  const agent = createFakeMcode({ target, modelGate, advertisesEffort });
  // One member id per agent, so the thread-scoped record never crosses tests.
  const persisted: { applied: HostAppliedEfforts | undefined } = { applied: undefined };
  const recorded: HostEffortConfirmation[] = [];
  // Each build is one provider instance over the same agent; the fixture resolves `sessionId` as the
  // native session to resume, so a later instance can reopen what an earlier one left behind.
  const build = () => {
    const member = scriptedAcpMember({
      config: { id: catId, clientId: 'acp', defaultModel: target, mcpSupport: false },
      client: agent.client,
      acpConfig: launch === 'mcode' ? MCODE_LAUNCH : { command: 'different-acp' },
      projectRoot: '/tmp',
    });
    const invoke = async (reasoningEffortOverride?: string, resume?: string) => {
      const events: Event[] = [];
      for await (const event of member.invoke('hello', {
        sessionId: resume ?? 'thread-session',
        ...(reasoningEffortOverride ? { reasoningEffortOverride } : {}),
        hostAppliedEffort: persisted.applied,
        recordHostEffortApplied: (nativeSessionId, effort) => {
          const next = { ...persisted.applied };
          if (effort === null) delete next[nativeSessionId];
          else next[nativeSessionId] = effort;
          persisted.applied = Object.keys(next).length > 0 ? next : undefined;
          recorded.push({ nativeSessionId, effort });
        },
      }))
        events.push(event);
      return events;
    };
    return { ...member, invoke };
  };
  return { ...build(), reopen: build, agent, persisted, recorded };
}

// The provider reports through the session `warning` channel, which the bridge projects as system_info.
const notices = (events: Event[]) =>
  events.flatMap((event) => {
    if (event.type !== 'system_info') return [];
    try {
      const parsed = JSON.parse(String(event.content)) as { type?: string; message?: string };
      return parsed.type === 'warning' ? [String(parsed.message)] : [];
    } catch {
      return [];
    }
  });
const writes = (f: { agent: { sent: Array<{ session: string; configId: string; value: string }> } }, session: string) =>
  f.agent.sent.filter((write) => write.session === session).map((write) => [write.configId, write.value] as const);

for (const target of [M4, M31]) {
  test(`${target}: a new thread's override is written once the model switch made the tier available`, async () => {
    const f = mcode(target);
    try {
      const events = await f.invoke('high');
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(f.agent.state.efforts['native-0'], 'high');
      assert.deepEqual(writes(f, 'native-0'), [
        ['model', target],
        ['thinkingEffort', 'high'],
      ]);
      // What the thread remembers is the write, bound to the native session it went to.
      assert.deepEqual(f.recorded, [{ nativeSessionId: 'native-0', effort: 'high' }]);
      assert.deepEqual(notices(events), []);
    } finally {
      await f.stop();
    }
  });
}

test('a thread override reaches the agent option and follows later changes', async () => {
  const f = mcode(M4, { modelGate: false });
  try {
    const first = await f.invoke('high');
    assert.equal(
      first.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(writes(f, 'native-0'), [['thinkingEffort', 'high']]);

    // A resumed session already carries the override: nothing is written, nothing is re-recorded.
    await f.invoke('high');
    assert.equal(f.agent.sent.length, 1);
    assert.equal(f.recorded.length, 1);

    // A changed override applies from the next reply on the same session.
    await f.invoke('max');
    assert.deepEqual(writes(f, 'native-0').at(-1), ['thinkingEffort', 'max']);
    assert.deepEqual(f.persisted.applied, { 'native-0': 'max' });
  } finally {
    await f.stop();
  }
});

test('without an override the agent default is left alone', async () => {
  const f = mcode(M4);
  try {
    const events = await f.invoke();
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    // No probe session: a session the Host opened never received a tier.
    assert.deepEqual(f.agent.opened, ['native-0']);
    assert.deepEqual(f.recorded, []);
  } finally {
    await f.stop();
  }
});

test('clearing the override restores the agent default read for the session’s own model', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    // A probe session starts on the account default model, which has no tier: the default is readable
    // only after the resumed session's model is selected on it.
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'default');
    assert.deepEqual(writes(f, 'native-0'), [
      ['model', M4],
      ['thinkingEffort', 'high'],
      ['thinkingEffort', 'default'],
    ]);
    assert.deepEqual(writes(f, 'native-1'), [['model', M4]]);
    assert.equal(f.agent.state.efforts['native-1'], undefined);
    assert.deepEqual(f.recorded.at(-1), { nativeSessionId: 'native-0', effort: null });
    assert.deepEqual(notices(events), []);
  } finally {
    await f.stop();
  }
});

for (const rebuilt of [false, true]) {
  test(`clearing restores the default whether or not the provider was rebuilt (${rebuilt})`, async () => {
    const f = mcode(M4);
    await f.invoke();
    await f.invoke('high');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    if (rebuilt) await f.stop();
    const active = rebuilt ? f.reopen() : f;
    try {
      const events = await active.invoke(undefined, rebuilt ? 'native-0' : undefined);
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(f.agent.state.efforts['native-0'], 'default');
    } finally {
      await active.stop();
    }
  });
}

test('a tier written by an earlier Host process is undone by the next one', async () => {
  // Two independent Node processes run the production carrier over one serialized agent; only the
  // thread's persisted record crosses over.
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = mkdtempSync(join(tmpdir(), 'mcode-effort-host-'));
  const statePath = join(dir, 'state.json');
  writeFileSync(statePath, JSON.stringify({ agent: { counter: 0, efforts: {}, selected: {} }, applied: null }));
  const runHostProcess = (phase: 'write' | 'clear', resume?: string) => {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        './test/helpers/setup-cat-registry.js',
        'test/helpers/mcode-effort-host-process.mts',
        statePath,
        phase,
        ...(resume ? [resume] : []),
      ],
      { cwd: packageRoot, encoding: 'utf8', env: process.env },
    );
    assert.equal(child.status, 0, child.stderr);
    const line = child.stdout.split('\n').findLast((entry) => entry.startsWith('__RESULT__'));
    assert.ok(line, child.stdout);
    return JSON.parse(line.slice('__RESULT__'.length)) as {
      last: string;
      sent: Array<{ session: string; configId: string; value: string }>;
      applied: HostAppliedEfforts | null;
    };
  };
  try {
    const first = runHostProcess('write');
    assert.equal(first.last, 'done');
    assert.deepEqual(first.applied, { 'native-0': 'high' });
    const written = JSON.parse(readFileSync(statePath, 'utf8')) as { agent: { efforts: Record<string, string> } };
    assert.equal(written.agent.efforts['native-0'], 'high');

    const second = runHostProcess('clear', 'native-0');
    assert.equal(second.last, 'done');
    assert.equal(second.applied, null);
    assert.deepEqual(
      second.sent.map((write) => [write.session, write.configId, write.value]),
      [
        ['native-1', 'model', M4],
        ['native-0', 'thinkingEffort', 'default'],
      ],
    );
    const cleared = JSON.parse(readFileSync(statePath, 'utf8')) as { agent: { efforts: Record<string, string> } };
    assert.equal(cleared.agent.efforts['native-0'], 'default');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unrelated ACP client keeps its own selected tier when no Hub override exists', async () => {
  const f = mcode(M4, { modelGate: false, launch: 'other' });
  try {
    await f.invoke();
    f.agent.state.efforts['native-0'] = 'high';
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    assert.deepEqual(f.agent.sent, []);
    assert.deepEqual(f.recorded, []);
  } finally {
    await f.stop();
  }
});

test('a tier changed behind the Host is reconciled back to the thread override', async () => {
  const f = mcode(M4, { modelGate: false });
  try {
    await f.invoke('high');
    f.agent.state.efforts['native-0'] = 'medium';
    await f.invoke('high');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
  } finally {
    await f.stop();
  }
});

test('matching a tier the session already carried is not authorship', async () => {
  const f = mcode(M4, { modelGate: false });
  try {
    // Someone else put the thread's session on `medium`; the thread then happens to select `medium` too.
    await f.invoke();
    f.agent.state.efforts['native-0'] = 'medium';
    const events = await f.invoke('medium');
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'medium');
    assert.deepEqual(writes(f, 'native-0'), []);
    assert.deepEqual(f.recorded, []);

    // Clearing leaves that tier alone: the Host never wrote it.
    await f.invoke();
    assert.equal(f.agent.state.efforts['native-0'], 'medium');
    assert.deepEqual(writes(f, 'native-0'), []);
    assert.deepEqual(f.recorded, []);
  } finally {
    await f.stop();
  }
});

test('a Host-written tier that the session no longer carries is not restored over', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    assert.deepEqual(f.persisted.applied, { 'native-0': 'high' });
    // The agent moved on to `max` after the Host's write.
    f.agent.state.efforts['native-0'] = 'max';
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'max');
    assert.deepEqual(writes(f, 'native-0'), [
      ['model', M4],
      ['thinkingEffort', 'high'],
    ]);
    // The stale record is dropped: the Host's tier is gone from the session.
    assert.deepEqual(f.recorded.at(-1), { nativeSessionId: 'native-0', effort: null });
    assert.equal(f.persisted.applied, undefined);
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /did not set/);
  } finally {
    await f.stop();
  }
});

test('a rejected restore is reported and retried on the next reply', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    f.agent.faults.effortWrites = 1;
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /still runs "high"/);
    // The record stays, so the next reply retries.
    assert.deepEqual(f.persisted.applied, { 'native-0': 'high' });

    const retry = await f.invoke();
    assert.equal(f.agent.state.efforts['native-0'], 'default');
    assert.deepEqual(notices(retry), []);
    assert.equal(f.persisted.applied, undefined);
  } finally {
    await f.stop();
  }
});

test('a failed default probe is reported and retried on the next reply', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    f.agent.faults.newSessions = 1;
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    assert.equal(notices(events).length, 1);

    await f.invoke();
    assert.equal(f.agent.state.efforts['native-0'], 'default');
  } finally {
    await f.stop();
  }
});

test('a tier no Host run has on record is reported once and left untouched', async () => {
  const f = mcode(M4);
  try {
    await f.invoke();
    f.agent.state.efforts['native-0'] = 'high';
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /did not set/);
    assert.deepEqual(f.recorded, []);

    const again = await f.invoke();
    assert.deepEqual(notices(again), []);
  } finally {
    await f.stop();
  }
});

test('a record that names another native session is no credential for this one', async () => {
  const f = mcode(M4);
  try {
    f.persisted.applied = { 'native-elsewhere': 'high' };
    await f.invoke();
    f.agent.state.efforts['native-0'] = 'high';
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.agent.state.efforts['native-0'], 'high');
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    assert.equal(notices(events).length, 1);
    // Not this session's record: it is left as it is.
    assert.deepEqual(f.recorded, []);
  } finally {
    await f.stop();
  }
});

test('a resumed session that already sits at the agent default is not rewritten', async () => {
  const f = mcode(M4);
  await f.invoke();
  await f.stop();
  const restarted = f.reopen();
  try {
    const events = await restarted.invoke(undefined, 'native-0');
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    assert.deepEqual(notices(events), []);
    assert.deepEqual(f.recorded, []);
  } finally {
    await restarted.stop();
  }
});

test('an override the agent cannot take keeps the turn and says so', async () => {
  const f = mcode(M4, { advertisesEffort: false });
  try {
    const events = await f.invoke('high');
    assert.equal(events.at(-1)?.type, 'done');
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /was not applied/);
    assert.deepEqual(f.recorded, []);
  } finally {
    await f.stop();
  }
});

// The credential follows the native session, not the member: a thread that moved on to a newer session
// and then restored an older one (「恢复为当前」) must still be able to clear what the Host wrote to the
// older one, and what it wrote to the newer one must stay untouched. Production SessionChainStore and
// ThreadStore; the thread store is wired the way the invocation pipeline wires it.
test('clearing an older session restored as current undoes its own tier and leaves the newer session’s tier alone', async () => {
  const { SessionChainStore } = await import('../../dist/domains/cats/services/stores/ports/SessionChainStore.js');
  const { ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js');
  const userId = 'effort-session-switch';
  const catId = `mcode-effort-${nextId++}`;
  const agent = createFakeMcode({ target: M4 });
  const member = scriptedAcpMember({
    config: { id: catId, clientId: 'acp', defaultModel: M4, mcpSupport: false },
    client: agent.client,
    acpConfig: MCODE_LAUNCH,
    projectRoot: '/tmp',
  });
  const threadStore = new ThreadStore();
  const threadId = threadStore.create(userId, 'effort-session-switch').id;
  const chain = new SessionChainStore();
  const turn = async (hostSessionId: string, nativeSessionId?: string) => {
    const events: Event[] = [];
    for await (const event of member.invoke('hello', {
      hostSessionId,
      sessionId: nativeSessionId,
      reasoningEffortOverride: threadStore.getMemberEffort(threadId, catId, userId),
      hostAppliedEffort: threadStore.getMemberEffortApplied(threadId, catId, userId),
      recordHostEffortApplied: (native, effort) =>
        threadStore.updateMemberEffortApplied(threadId, catId, native, effort),
    }))
      events.push(event);
    assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events));
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
      JSON.stringify(events),
    );
    return events;
  };
  try {
    const sessionA = chain.create({ catId, threadId, userId, cliSessionId: 'native-0' });
    threadStore.updateMemberEffort(threadId, catId, 'high');
    await turn(sessionA.id);
    assert.equal(agent.state.efforts['native-0'], 'high');

    // The thread moves on: A is sealed, B takes over with another tier.
    chain.update(sessionA.id, { status: 'sealed', sealReason: 'threshold', sealedAt: Date.now() });
    const sessionB = chain.create({ catId, threadId, userId, cliSessionId: 'native-1' });
    threadStore.updateMemberEffort(threadId, catId, 'max');
    await turn(sessionB.id);
    assert.equal(agent.state.efforts['native-1'], 'max');
    assert.deepEqual(threadStore.getMemberEffortApplied(threadId, catId, userId), {
      'native-0': 'high',
      'native-1': 'max',
    });

    // 「恢复为当前」 brings A back; clearing the override must undo A's tier only.
    const restored = chain.restoreActiveSession({
      targetSessionId: sessionA.id,
      expectedActiveSessionId: sessionB.id,
      displacedSealReason: 'manual_session_switch',
    });
    assert.equal(restored.status, 'restored');
    threadStore.updateMemberEffort(threadId, catId, null);
    const active = chain.getActive(catId, threadId, userId);
    assert.equal(active?.id, sessionA.id);
    const events = await turn(active.id, active.cliSessionId);
    assert.deepEqual(notices(events), []);
    assert.equal(agent.state.efforts['native-0'], 'default');
    assert.equal(agent.state.efforts['native-1'], 'max');
    assert.deepEqual(threadStore.getMemberEffortApplied(threadId, catId, userId), { 'native-1': 'max' });
  } finally {
    await member.stop();
  }
});

// The tier is already in the session when the provider confirms it; the confirmation is only what a
// later clear needs. A thread store that never answers must not outlast the operator's stop.
test('stopping after the agent adopted the tier does not wait for a stalled credential write', async () => {
  const agent = createFakeMcode({ target: M4 });
  const member = scriptedAcpMember({
    config: { id: `mcode-effort-${nextId++}`, clientId: 'acp', defaultModel: M4, mcpSupport: false },
    client: agent.client,
    acpConfig: MCODE_LAUNCH,
    projectRoot: '/tmp',
  });
  const entered = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  const controller = new AbortController();
  const events: Event[] = [];
  const result = (async () => {
    for await (const event of member.invoke('hello', {
      signal: controller.signal,
      reasoningEffortOverride: 'high',
      recordHostEffortApplied: async () => {
        entered.resolve();
        await stalled.promise;
      },
    }))
      events.push(event);
    return events;
  })();
  try {
    await entered.promise;
    assert.equal(agent.state.efforts['native-0'], 'high');
    controller.abort('user_cancel');
    const outcome = await Promise.race([result.then(() => 'stopped'), delay(500, 'waiting')]);
    assert.equal(outcome, 'stopped', 'stop cannot finish until the storage promise settles');
    assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events));
  } finally {
    stalled.resolve();
    await result;
    await member.stop();
  }
});
