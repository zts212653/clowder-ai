import assert from 'node:assert/strict';
import { test } from 'node:test';

const [{ isProviderSemanticEvent }, acp] = await Promise.all([
  import('@cat-cafe/shared'),
  import('../../dist/domains/cats/services/agents/session-contract/acp-event-projection.js'),
]);

const catId = 'codex';
const metadata = { provider: 'fixture', model: 'fixture' };

test('non-Codex wire types cannot cross the semantic-event contract', () => {
  const claudeWire = {
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: '{"method":"review/start"}' },
    },
  };
  const geminiWire = {
    event: 'review_start',
    review_mode: 'base_branch',
    target: 'origin/main',
  };
  const acpWire = {
    sessionId: 'acp-session-1',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'review' },
  };
  assert.equal(acp.transformAcpEvent(acpWire, catId, metadata, acp.createAcpSessionState()), null);
  for (const wire of [claudeWire, geminiWire, acpWire]) {
    assert.equal(isProviderSemanticEvent(wire), false);
  }
});
