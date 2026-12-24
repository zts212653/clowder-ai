import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

// The only simulated boundary is the ACP wire of a MiniMax Code agent that advertises the
// "Thinking effort" session option (category thought_level) the way mcode 0.8.8 does for M4.
// Session leases, the provider turn and the session-configuration writes are production code.

type Sent = { session: string; configId: string; value: string };

function mcode(advertisesEffort: boolean) {
  const efforts = new Map<string, string>();
  const sent: Sent[] = [];
  const opened: string[] = [];
  let counter = 0;
  const configOptions = (id: string) =>
    advertisesEffort
      ? [
          {
            id: 'reasoning_effort',
            name: 'Thinking effort',
            category: 'thought_level',
            currentValue: efforts.get(id),
            options: ['default', 'low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({
              value,
              name: value,
            })),
          },
        ]
      : [];
  const client = {
    async initialize() {},
    async close() {},
    async newSession(_cwd: string, _tools: unknown) {
      const id = `native-${counter++}`;
      opened.push(id);
      efforts.set(id, 'default');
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
      efforts.set(id, value);
      return { configOptions: configOptions(id) };
    },
    async *promptStream(id: string, prompt: string) {
      yield {
        sessionId: id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `echo:${prompt}` },
        },
      };
      return 'end_turn';
    },
    cancelSession() {},
  };
  // Each build is one provider instance over the same agent; the fixture resolves `sessionId` as the
  // native session to resume, so a later instance can reopen what an earlier one left behind.
  const build = () => {
    const member = scriptedAcpMember({
      config: { id: 'mcode-m4-test', clientId: 'acp', defaultModel: 'minimax/MiniMax-M4', mcpSupport: false },
      client,
      projectRoot: '/tmp',
    });
    const invoke = async (reasoningEffortOverride?: string, resume?: string) => {
      const events: Array<{ type: string; content?: string }> = [];
      for await (const event of member.invoke('hello', {
        sessionId: resume ?? 'thread-session',
        ...(reasoningEffortOverride ? { reasoningEffortOverride } : {}),
      }))
        events.push(event);
      return events;
    };
    return { ...member, invoke };
  };
  return { ...build(), reopen: build, sent, opened };
}

// The provider reports it through the session `warning` channel, which the bridge projects as system_info.
const notices = (events: Array<{ type: string; content?: string }>) =>
  events.flatMap((event) => {
    if (event.type !== 'system_info') return [];
    try {
      const parsed = JSON.parse(String(event.content));
      return parsed.type === 'warning' && /Thread effort override "high" was not applied/.test(parsed.message)
        ? [parsed]
        : [];
    } catch {
      return [];
    }
  });

test('a thread effort override reaches the agent option on a new session and follows later changes', async () => {
  const f = mcode(true);
  try {
    const first = await f.invoke('high');
    assert.equal(
      first.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(f.sent, [{ session: 'native-0', configId: 'reasoning_effort', value: 'high' }]);

    // A resumed session already carries the override: nothing is written again.
    await f.invoke('high');
    assert.equal(f.sent.length, 1);

    // A changed override applies from the next reply on the same session.
    await f.invoke('max');
    assert.deepEqual(f.sent.at(-1), { session: 'native-0', configId: 'reasoning_effort', value: 'max' });
  } finally {
    await f.stop();
  }
});

test('without an override the agent default is left alone', async () => {
  const f = mcode(true);
  try {
    const events = await f.invoke();
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.opened, ['native-0']);
  } finally {
    await f.stop();
  }
});

test('clearing the override restores the agent default on the session that carried it', async () => {
  const f = mcode(true);
  try {
    await f.invoke('high');
    const events = await f.invoke();
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(f.sent.at(-1), { session: 'native-0', configId: 'reasoning_effort', value: 'default' });
    // The default is read from one untouched probe session, never assumed by the Host.
    assert.equal(f.opened.length, 2);
  } finally {
    await f.stop();
  }
});

test('a tier written before a Host restart does not outlive its override', async () => {
  const f = mcode(true);
  await f.invoke('high');
  // The Host process goes away; the agent keeps the session with the tier written into it.
  await f.stop();
  const restarted = f.reopen();
  try {
    const events = await restarted.invoke(undefined, 'native-0');
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(f.sent.at(-1), { session: 'native-0', configId: 'reasoning_effort', value: 'default' });
  } finally {
    await restarted.stop();
  }
});

test('a resumed session that already sits at the agent default is not rewritten', async () => {
  const f = mcode(true);
  await f.invoke();
  await f.stop();
  const restarted = f.reopen();
  try {
    const events = await restarted.invoke(undefined, 'native-0');
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
    );
    assert.deepEqual(f.sent, []);
  } finally {
    await restarted.stop();
  }
});

test('an override the agent cannot take keeps the turn and says so', async () => {
  const f = mcode(false);
  try {
    const events = await f.invoke('high');
    assert.deepEqual(f.sent, []);
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(notices(events).length, 1);
  } finally {
    await f.stop();
  }
});
