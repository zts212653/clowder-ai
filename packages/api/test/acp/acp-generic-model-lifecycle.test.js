import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';

test('generic ACP selects a declared session model and keeps the conversation open between turns', async () => {
  const calls = [];
  const sessionId = 'generic-acp-session';
  const client = {
    async newSession() {
      calls.push('new');
      return { sessionId, configOptions: [{ id: 'model', currentValue: 'default', options: ['default', 'selected'] }] };
    },
    async loadSession(id) {
      calls.push(['load', id]);
      return { sessionId: id };
    },
    async setSessionModel(...args) {
      calls.push(['legacy-select', ...args]);
    },
    async setSessionConfigOption(...args) {
      calls.push(['select', ...args]);
    },
    async closeSession(id) {
      calls.push(['close', id]);
    },
    async *promptStream(id) {
      yield { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } };
    },
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
  };
  const poolKey = { projectPath: process.cwd(), providerProfile: 'generic-acp-fixture' };
  const service = new AcpAgentService({
    catId: 'generic-acp-fixture',
    pool: {
      async acquire() {
        return { client, poolKey, release() {} };
      },
    },
    poolKey,
    projectRoot: process.cwd(),
    sessionModel: 'selected',
  });
  const first = await Array.fromAsync(service.invoke('hello'));
  const continued = await Array.fromAsync(service.invoke('continue', { sessionId }));
  assert.ok(first.some(({ type }) => type === 'text'));
  assert.ok(continued.some(({ type }) => type === 'text'));
  assert.deepEqual(calls, ['new', ['select', sessionId, 'model', 'selected'], ['load', sessionId]]);
});
