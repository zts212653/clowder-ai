import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANONICAL_TOOL_REGISTRY } from '../dist/canonical-server-tools.js';
import { parseToolsetEnv } from '../dist/server-toolsets.js';
import { CORE_11_TOOL_NAMES, resolveSessionToolSurface } from '../dist/session-tool-surface.js';

test('core 11 stays in its locked order regardless of bundle order', () => {
  const surface = resolveSessionToolSurface({
    bundles: [
      { id: 'bundle:z', toolNames: ['cat_cafe_cross_post_message'] },
      { id: 'bundle:a', toolNames: ['cat_cafe_list_tasks', 'cat_cafe_get_thread_metadata'] },
    ],
  });
  assert.deepEqual(surface.visibleToolNames.slice(0, 11), [...CORE_11_TOOL_NAMES]);
  assert.deepEqual(surface.visibleToolNames.slice(11), ['cat_cafe_get_thread_metadata', 'cat_cafe_cross_post_message']);
  assert.deepEqual(surface.taskBundles, ['bundle:a', 'bundle:z']);
  assert.equal(surface.visibleToolNames.filter((name) => name === 'cat_cafe_list_tasks').length, 1);
});

test('authorization only shrinks the surface', () => {
  const surface = resolveSessionToolSurface({
    authorizedToolNames: ['cat_cafe_get_thread_context', 'cat_cafe_hold_ball'],
    bundles: [{ id: 'bundle:a', toolNames: ['cat_cafe_cross_post_message'] }],
  });
  assert.deepEqual(surface.visibleToolNames, ['cat_cafe_get_thread_context', 'cat_cafe_hold_ball']);
});

test('surface cache key is stable and changes only with visibility inputs', () => {
  const base = { projectId: 'p', memberAuthDigest: 'm', pluginActivationRev: 'r', projectionRev: 'v' };
  const first = resolveSessionToolSurface(base);
  const second = resolveSessionToolSurface({ ...base });
  assert.equal(first.surfaceCacheKey, second.surfaceCacheKey);
  assert.notEqual(first.surfaceCacheKey, resolveSessionToolSurface({ ...base, projectionRev: 'v2' }).surfaceCacheKey);
  assert.notEqual(
    first.surfaceCacheKey,
    resolveSessionToolSurface({
      ...base,
      bundles: [{ id: 'bundle:a', toolNames: ['cat_cafe_cross_post_message'] }],
    }).surfaceCacheKey,
  );
});

test('core 11 splits across exactly the collab and memory servers', () => {
  const families = new Map(CANONICAL_TOOL_REGISTRY.map((tool) => [tool.name, tool.serverFamily]));
  assert.equal(CORE_11_TOOL_NAMES.length, 11);
  assert.deepEqual(
    CORE_11_TOOL_NAMES.filter((name) => families.get(name) === 'memory'),
    ['cat_cafe_search_evidence', 'cat_cafe_read_memory'],
    'DSH toolOrder must prefix exactly these two with mcp__cat-cafe-memory__',
  );
  assert.deepEqual(
    CORE_11_TOOL_NAMES.filter((name) => families.get(name) === 'collab'),
    CORE_11_TOOL_NAMES.filter((name) => name !== 'cat_cafe_search_evidence' && name !== 'cat_cafe_read_memory'),
  );
});

test('visible tool names parse from env and reject unknown names', () => {
  const env = parseToolsetEnv({ CAT_CAFE_VISIBLE_TOOL_NAMES: JSON.stringify([...CORE_11_TOOL_NAMES]) });
  assert.deepEqual(env.visibleToolNames, [...CORE_11_TOOL_NAMES]);
  assert.deepEqual(env.visibleToolNames, [...CORE_11_TOOL_NAMES]);
  assert.throws(
    () => parseToolsetEnv({ CAT_CAFE_VISIBLE_TOOL_NAMES: JSON.stringify(['not_a_tool']) }),
    /Invalid visible tool surface/,
  );
});
