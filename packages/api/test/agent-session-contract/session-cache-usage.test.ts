import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterV2EventSchema } from '@clowder-ai/agent-contract';
import { mergeTokenUsage } from '../../src/domains/cats/services/types.js';

test('declared Worker cache tiers survive turn usage validation and Host merge', () => {
  const first = agentAdapterV2EventSchema.parse({
    type: 'done',
    outcome: 'completed',
    messageUsage: { cacheCreation1hTokens: 300, cacheCreation5mTokens: 0 },
  });
  const second = agentAdapterV2EventSchema.parse({
    type: 'done',
    outcome: 'completed',
    messageUsage: { cacheCreation5mTokens: 70 },
  });
  assert.equal(first.type, 'done');
  assert.equal(second.type, 'done');
  assert.equal(first.messageUsage?.cacheCreation5mTokens, 0);
  const merged = mergeTokenUsage(first.messageUsage, second.messageUsage);
  assert.equal(merged?.cacheCreation1hTokens, 300);
  assert.equal(merged?.cacheCreation5mTokens, 70);
});
