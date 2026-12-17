import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { projectSessionEvent } from '../../src/domains/cats/services/agents/session-contract/event-projection.js';
import type { AgentSessionEvent } from '../../src/domains/cats/services/agents/session-contract/types.js';

const catId = createCatId('fixture');
const context = (model: string, seq: number): AgentSessionEvent => ({
  type: 'context',
  scope: 'session',
  sessionId: 'host-session',
  seq,
  model,
});
const completed = (seq: number): AgentSessionEvent => ({
  type: 'done',
  outcome: 'completed',
  scope: 'turn',
  sessionId: 'host-session',
  turn: { invocationId: 'invocation' },
  seq,
});

test('a blank ACP context model never erases the model the turn already carries', () => {
  for (const blank of ['', '   ']) {
    const metadata = { provider: 'acp', model: 'member-selected-model' };
    projectSessionEvent(context(blank, 1), { catId, metadata });
    const [done] = projectSessionEvent(completed(2), { catId, metadata });
    assert.equal(done.metadata?.model, 'member-selected-model');
  }
});

test('a non-blank runtime context model is still adopted', () => {
  const metadata = { provider: 'acp', model: 'stale' };
  projectSessionEvent(context('reported-model', 1), { catId, metadata });
  assert.equal(metadata.model, 'reported-model');
});

test('a blank context model does not suppress the independent upstream served-model signal', () => {
  const metadata = { provider: 'acp', model: 'requested-model' };
  projectSessionEvent(context('', 1), { catId, metadata });
  const projected = projectSessionEvent(
    {
      ...completed(2),
      nativeServedModel: {
        provider: 'acp',
        carrier: 'exec',
        eventType: 'response.completed',
        servedModel: 'served-model',
        servedResponseId: 'response-1',
        servedModelSource: 'sse_response_object',
      },
    },
    { catId, metadata },
  );
  assert.deepEqual(
    projected.map((message) => message.type),
    ['provider_signal', 'done'],
  );
  const done = projected[1];
  assert.ok(done?.metadata);
  assert.equal(done.metadata.servedModel, 'served-model');
  assert.equal(done.metadata.modelVerified, true);
});
