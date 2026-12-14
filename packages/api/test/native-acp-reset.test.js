import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import {
  applySessionConfiguration,
  captureNativeDefaults,
  defaultsForNativeResume,
} from '../dist/domains/cats/services/agents/providers/acp/session-configuration.js';
import { scriptedAcpMember } from './helpers/configured-acp-member.js';

for (const [kind, category] of [
  ['effort', 'thought_level'],
  ['model', 'model'],
])
  test(`restoring a native empty-string ${kind} default sends the opaque sentinel to the original session`, async () => {
    const session = (value) => ({
      sessionId: 'history',
      configOptions: [{ id: kind, category, currentValue: value, options: [{ value: '' }, { value: 'override' }] }],
    });
    const calls = [];
    const client = {
      async setSessionConfigOption(id, key, value) {
        calls.push([id, key, value]);
        return session(value);
      },
    };
    await captureNativeDefaults(client, session(''), '/project');
    const defaults = await defaultsForNativeResume(client, '/project', {}, async () => {
      throw new Error('unexpected probe');
    });
    const adopted = await applySessionConfiguration(client, session('override'), defaults);
    assert.deepEqual(calls, [['history', kind, '']]);
    assert.equal(adopted.configOptions[0].currentValue, '');
  });

test('does not persist Pi unknown/unknown as a native model default', async () => {
  const client = {};
  await captureNativeDefaults(
    client,
    {
      sessionId: 'pi-unknown',
      configOptions: [{ id: 'model', category: 'model', currentValue: '["unknown","unknown"]' }],
    },
    '/pi-project',
  );
  const defaults = await defaultsForNativeResume(client, '/pi-project', {}, async () => {
    throw new Error('unexpected probe');
  });
  assert.deepEqual(defaults, {});
});

test('resetting native ACP preferences restores defaults on the original conversation after child replacement', async (t) => {
  const id = 'native-reset-test';
  const base = {
    ...catRegistry.tryGet('opus').config,
    id,
    clientId: 'acp',
    configurationSource: 'native_tool',
    defaultModel: 'pro',
    cli: { effort: 'low' },
  };

  const sessions = new Map();
  const prompts = [];
  let seq = 0;
  const describe = (sessionId) => ({
    sessionId,
    configOptions: Object.entries(sessions.get(sessionId)).map(([key, currentValue]) => ({
      id: key,
      category: key === 'model' ? 'model' : 'thought_level',
      currentValue,
      options: (key === 'model' ? ['flash', 'pro'] : ['low', 'high']).map((value) => ({ value })),
    })),
  });
  const makeClient = () => ({
    recentCapacitySignal: null,
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
    cancelSession() {},
    async newSession() {
      const sessionId = `s${++seq}`;
      sessions.set(sessionId, { model: 'flash', effort: 'high' });
      return describe(sessionId);
    },
    async loadSession(sessionId) {
      return describe(sessionId);
    },
    async setSessionConfigOption(sessionId, key, value) {
      sessions.get(sessionId)[key] = value;
      return describe(sessionId);
    },
    async *promptStream(sessionId) {
      prompts.push(sessionId);
      yield { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } };
      return 'end_turn';
    },
  });
  const makeService = () => {
    const service = scriptedAcpMember({ config: base, client: makeClient(), projectRoot: tmpdir() });
    t.after(() => service.stop());
    return service;
  };
  let preferences = { configurationSource: 'native_tool', model: 'pro', effort: 'low' };
  const invoke = async (service, sessionId) => {
    const messages = await Array.fromAsync(
      service.invoke('continue', { sessionId, executionPreferences: preferences }),
    );
    assert.equal(
      messages.some((message) => message.type === 'error'),
      false,
      JSON.stringify(messages),
    );
    return prompts.at(-1);
  };
  let service = makeService();
  const sessionId = await invoke(service);
  assert.deepEqual(sessions.get(sessionId), { model: 'pro', effort: 'low' });
  preferences = { ...preferences, effort: undefined };
  await invoke(service, sessionId);
  assert.deepEqual(sessions.get(sessionId), { model: 'pro', effort: 'high' });
  preferences = { ...preferences, model: '' };
  await invoke(service, sessionId);
  assert.deepEqual(sessions.get(sessionId), { model: 'flash', effort: 'high' });
  sessions.set(sessionId, { model: 'pro', effort: 'low' });
  service = makeService();
  await invoke(service, sessionId);
  assert.deepEqual(sessions.get(sessionId), { model: 'flash', effort: 'high' });
  assert.deepEqual(prompts, [sessionId, sessionId, sessionId, sessionId]);
  assert.equal(seq, 2, 'only the replacement child probes native defaults');
});
