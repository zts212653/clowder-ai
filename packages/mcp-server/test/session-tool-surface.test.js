import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANONICAL_TOOL_REGISTRY } from '../dist/canonical-server-tools.js';
import { parseToolsetEnv } from '../dist/server-toolsets.js';

const expectedCore = [
  'cat_cafe_ack_mentions',
  'cat_cafe_admit_entrusted_work',
  'cat_cafe_close_entrusted_work',
  'cat_cafe_create_task',
  'cat_cafe_cross_post_message',
  'cat_cafe_get_hold_status',
  'cat_cafe_get_message',
  'cat_cafe_get_pending_mentions',
  'cat_cafe_get_thread_cats',
  'cat_cafe_get_thread_context',
  'cat_cafe_hold_ball',
  'cat_cafe_list_tasks',
  'cat_cafe_list_threads',
  'cat_cafe_multi_mention',
  'cat_cafe_post_message',
  'cat_cafe_propose_thread',
  'cat_cafe_read_entrusted_work',
  'cat_cafe_read_memory',
  'cat_cafe_search_evidence',
  'cat_cafe_update_entrusted_work',
  'cat_cafe_update_task',
  'cat_cafe_withdraw_thread_proposal',
];

test('the canonical always-visible policy defines the adopted core in registry order', () => {
  const core = CANONICAL_TOOL_REGISTRY.filter((tool) => tool.policy.schemaDelivery.policy === 'always-visible');
  assert.deepEqual(
    core.map((tool) => tool.name),
    expectedCore,
  );
  assert.deepEqual(
    core.filter((tool) => tool.serverFamily === 'memory').map((tool) => tool.name),
    ['cat_cafe_read_memory', 'cat_cafe_search_evidence'],
  );
  assert.equal(core.filter((tool) => tool.serverFamily === 'collab').length, 20);
  assert.ok(core.every((tool) => tool.policy.runtimeProfiles.includes('full')));
});

test('visible tool names parse from env and reject unknown names', () => {
  const env = parseToolsetEnv({ CAT_CAFE_VISIBLE_TOOL_NAMES: JSON.stringify(expectedCore) });
  assert.deepEqual(env.visibleToolNames, expectedCore);
  assert.throws(
    () => parseToolsetEnv({ CAT_CAFE_VISIBLE_TOOL_NAMES: JSON.stringify(['not_a_tool']) }),
    /Invalid visible tool surface/,
  );
});
