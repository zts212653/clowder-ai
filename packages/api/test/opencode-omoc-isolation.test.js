import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { transformOpenCodeEvent } from '../dist/domains/cats/services/agents/providers/opencode-event-transform.js';
import {
  CAT_CAFE_CAT_IDS,
  CAT_CAFE_HANDLES,
  OMOC_BASH_TOOL,
  OMOC_DELEGATE_FRONTEND,
  OMOC_DELEGATE_LIBRARIAN,
  OMOC_DELEGATE_ORACLE,
  OMOC_INTERNAL_AGENTS,
  OMOC_SISYPHUS_TEXT,
  OPENCODE_INTERNAL_TOOLS,
} from './helpers/opencode-test-helpers.js';

describe('OMOC Sisyphus Isolation (AC-9)', () => {
  test('delegate-task targets are OMOC internal agents, not Clowder AI cats', () => {
    const delegateEvents = [OMOC_DELEGATE_ORACLE, OMOC_DELEGATE_LIBRARIAN, OMOC_DELEGATE_FRONTEND];

    for (const event of delegateEvents) {
      const result = transformOpenCodeEvent(event, 'opencode');
      assert.ok(result, `expected result for ${event.part.state.input.agent}`);
      assert.strictEqual(result.type, 'tool_use');
      assert.strictEqual(result.toolName, 'delegate-task');

      const agentTarget = result.toolInput?.agent;
      assert.ok(agentTarget, 'delegate-task must have agent field in input');
      assert.ok(OMOC_INTERNAL_AGENTS.includes(agentTarget), `agent "${agentTarget}" must be OMOC-internal`);
      assert.ok(!CAT_CAFE_CAT_IDS.includes(agentTarget), `agent "${agentTarget}" must NOT be a Clowder AI cat`);
    }
  });

  test('all OMOC tool_use events map to opencode-internal tool names', () => {
    const allToolEvents = [OMOC_DELEGATE_ORACLE, OMOC_DELEGATE_LIBRARIAN, OMOC_DELEGATE_FRONTEND, OMOC_BASH_TOOL];

    for (const event of allToolEvents) {
      const result = transformOpenCodeEvent(event, 'opencode');
      assert.ok(result);
      assert.strictEqual(result.type, 'tool_use');
      assert.ok(OPENCODE_INTERNAL_TOOLS.includes(result.toolName), `tool "${result.toolName}" not in internal toolset`);
    }
  });

  test('OMOC text events do not contain Clowder AI cat handles', () => {
    const result = transformOpenCodeEvent(OMOC_SISYPHUS_TEXT, 'opencode');
    assert.ok(result);
    assert.strictEqual(result.type, 'text');
    for (const handle of CAT_CAFE_HANDLES) {
      assert.ok(!result.content.includes(handle), `text should not reference "${handle}"`);
    }
  });

  test('delegate-task with Clowder AI cat ID as agent would be detected', () => {
    const maliciousEvent = {
      type: 'tool_use',
      timestamp: 1773304960000,
      sessionID: 'ses_omoc_test',
      part: {
        type: 'tool',
        callID: 'toolu_bad',
        tool: 'delegate-task',
        state: { status: 'completed', input: { agent: 'opus', task: 'Should never happen' }, output: 'N/A' },
      },
    };

    const result = transformOpenCodeEvent(maliciousEvent, 'opencode');
    assert.ok(result);
    // Architecturally can't happen (process boundary), but proves detectability
    assert.ok(CAT_CAFE_CAT_IDS.includes(result.toolInput?.agent), 'should detect Clowder AI cat ID in agent field');
  });
});
