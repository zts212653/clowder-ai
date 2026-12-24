import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

// The only simulated boundary is the ACP wire of a MiniMax Code agent, in the shape mcode 0.8.8
// reports it: the "Thinking effort" session option (id thinkingEffort, category thought_level) is
// advertised only while an effort-capable model is the session's selected model, so a new session on
// the account's default model gets it with the reply to the model write. Session leases, the provider
// turn and the session-configuration writes are production code.

type Sent = { session: string; configId: string; value: string };
type Launch = 'mcode' | 'other' | 'none';

const M4 = 'minimax/MiniMax-M4';
const M31 = 'minimax/MiniMax-M3.1-Flash';
const ACCOUNT_DEFAULT = 'custom_provider:example/glm-5.4';
const TIERS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

type Event = { type: string; content?: string };
let nextId = 0;

function mcode(
  target: string,
  {
    advertisesEffort = true,
    modelGate = true,
    launch = 'mcode',
  }: { advertisesEffort?: boolean; modelGate?: boolean; launch?: Launch } = {},
) {
  // One member id per agent, so the process-scoped record of Host-written tiers never crosses tests.
  const catId = `mcode-effort-${nextId++}`;
  const selected = new Map<string, string>();
  const efforts = new Map<string, string>();
  const sent: Sent[] = [];
  const opened: string[] = [];
  // Agent-side faults: the next N thinking-effort writes are rejected, the next N new sessions fail.
  const faults = { effortWrites: 0, newSessions: 0 };
  let counter = 0;
  const configOptions = (id: string) => [
    {
      id: 'model',
      category: 'model',
      currentValue: selected.get(id),
      options: [ACCOUNT_DEFAULT, target].map((value) => ({ value, name: value })),
    },
    ...(advertisesEffort && (!modelGate || selected.get(id) === target)
      ? [
          {
            id: 'thinkingEffort',
            name: 'Thinking effort',
            category: 'thought_level',
            currentValue: efforts.get(id),
            options: TIERS.map((value) => ({ value, name: value })),
          },
        ]
      : []),
  ];
  const client = {
    async initialize() {},
    async close() {},
    async newSession() {
      if (faults.newSessions > 0) {
        faults.newSessions -= 1;
        throw new Error('agent overloaded');
      }
      const id = `native-${counter++}`;
      opened.push(id);
      efforts.set(id, 'default');
      selected.set(id, modelGate ? ACCOUNT_DEFAULT : target);
      return { sessionId: id, configOptions: configOptions(id) };
    },
    async loadSession(id: string) {
      if (!efforts.has(id)) throw new Error(`no such session: ${id}`);
      return { sessionId: id, configOptions: configOptions(id) };
    },
    async closeSession(id: string) {
      efforts.delete(id);
    },
    async setSessionConfigOption(id: string, configId: string, value: string) {
      sent.push({ session: id, configId, value });
      if (configId === 'thinkingEffort' && faults.effortWrites > 0) {
        faults.effortWrites -= 1;
        throw new Error('option rejected');
      }
      if (configId === 'model') selected.set(id, value);
      else efforts.set(id, value);
      return { configOptions: configOptions(id) };
    },
    async *promptStream(id: string, prompt: string) {
      yield {
        sessionId: id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${prompt}` } },
      };
      return 'end_turn';
    },
    cancelSession() {},
  };
  // Each build is one provider instance over the same agent; the fixture resolves `sessionId` as the
  // native session to resume, so a later instance can reopen what an earlier one left behind.
  const build = () => {
    const member = scriptedAcpMember({
      config: { id: catId, clientId: 'acp', defaultModel: target, mcpSupport: false },
      client,
      acpConfig:
        launch === 'mcode'
          ? { command: 'node', startupArgs: ['/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'] }
          : launch === 'other'
            ? { command: 'different-acp' }
            : {},
      projectRoot: '/tmp',
    });
    const invoke = async (reasoningEffortOverride?: string, resume?: string) => {
      const events: Event[] = [];
      for await (const event of member.invoke('hello', {
        sessionId: resume ?? 'thread-session',
        ...(reasoningEffortOverride ? { reasoningEffortOverride } : {}),
      }))
        events.push(event);
      return events;
    };
    return { ...member, invoke };
  };
  return { ...build(), reopen: build, sent, opened, efforts, faults };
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
const writes = (f: { sent: Sent[] }, session: string) =>
  f.sent.filter((write) => write.session === session).map((write) => [write.configId, write.value] as const);

for (const target of [M4, M31]) {
  test(`${target}: a new thread's override is written once the model switch made the tier available`, async () => {
    const f = mcode(target);
    try {
      const events = await f.invoke('high');
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(f.efforts.get('native-0'), 'high');
      assert.deepEqual(writes(f, 'native-0'), [
        ['model', target],
        ['thinkingEffort', 'high'],
      ]);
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

    // A resumed session already carries the override: nothing is written again.
    await f.invoke('high');
    assert.equal(f.sent.length, 1);

    // A changed override applies from the next reply on the same session.
    await f.invoke('max');
    assert.deepEqual(writes(f, 'native-0').at(-1), ['thinkingEffort', 'max']);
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
    assert.deepEqual(f.opened, ['native-0']);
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
    assert.equal(f.efforts.get('native-0'), 'default');
    assert.deepEqual(writes(f, 'native-0'), [
      ['model', M4],
      ['thinkingEffort', 'high'],
      ['thinkingEffort', 'default'],
    ]);
    assert.deepEqual(writes(f, 'native-1'), [['model', M4]]);
    assert.equal(f.efforts.has('native-1'), false);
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
    assert.equal(f.efforts.get('native-0'), 'high');
    if (rebuilt) await f.stop();
    const active = rebuilt ? f.reopen() : f;
    try {
      const events = await active.invoke(undefined, rebuilt ? 'native-0' : undefined);
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(f.efforts.get('native-0'), 'default');
    } finally {
      await active.stop();
    }
  });
}

test('an unrelated ACP client keeps its own selected tier when no Hub override exists', async () => {
  const f = mcode(M4, { modelGate: false, launch: 'other' });
  try {
    await f.invoke();
    f.efforts.set('native-0', 'high');
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.efforts.get('native-0'), 'high');
    assert.deepEqual(f.sent, []);
  } finally {
    await f.stop();
  }
});

test('a tier changed behind the Host is reconciled back to the thread override', async () => {
  const f = mcode(M4, { modelGate: false });
  try {
    await f.invoke('high');
    f.efforts.set('native-0', 'medium');
    await f.invoke('high');
    assert.equal(f.efforts.get('native-0'), 'high');
  } finally {
    await f.stop();
  }
});

test('a rejected restore is reported and retried on the next reply', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    f.faults.effortWrites = 1;
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.efforts.get('native-0'), 'high');
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /still runs "high"/);

    const retry = await f.invoke();
    assert.equal(f.efforts.get('native-0'), 'default');
    assert.deepEqual(notices(retry), []);
  } finally {
    await f.stop();
  }
});

test('a failed default probe is reported and retried on the next reply', async () => {
  const f = mcode(M4);
  try {
    await f.invoke('high');
    f.faults.newSessions = 1;
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.efforts.get('native-0'), 'high');
    assert.equal(notices(events).length, 1);

    await f.invoke();
    assert.equal(f.efforts.get('native-0'), 'default');
  } finally {
    await f.stop();
  }
});

test('a tier no Host run has on record is reported once and left untouched', async () => {
  const f = mcode(M4);
  try {
    await f.invoke();
    // Written by an earlier Host process, whose record of Host-written tiers is gone.
    f.efforts.set('native-0', 'high');
    const events = await f.invoke();
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(f.efforts.get('native-0'), 'high');
    assert.deepEqual(writes(f, 'native-0'), [['model', M4]]);
    assert.equal(notices(events).length, 1);
    assert.match(notices(events)[0], /did not set in this run/);

    const again = await f.invoke();
    assert.deepEqual(notices(again), []);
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
  } finally {
    await f.stop();
  }
});
