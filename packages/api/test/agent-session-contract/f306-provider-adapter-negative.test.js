import assert from 'node:assert/strict';
import { test } from 'node:test';

const [{ isProviderSemanticEvent }, { parseAgyStreamJsonLine }, acp] = await Promise.all([
  import('@cat-cafe/shared'),
  import('../../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js'),
  import('../../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js'),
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
  const adapted = [
    parseAgyStreamJsonLine(JSON.stringify(geminiWire)),
    acp.transformAcpEvent(acpWire, catId, metadata, acp.createAcpSessionState()),
  ];

  assert.equal(adapted[0].kind, 'unknown');
  assert.equal(isProviderSemanticEvent(adapted[0]), false);
  assert.equal(adapted[1], null);
  for (const wire of [claudeWire, geminiWire, acpWire]) {
    assert.equal(isProviderSemanticEvent(wire), false);
  }
});
