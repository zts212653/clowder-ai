/**
 * Fallback (no capabilities.json) MCP resolution contract.
 *
 * The expected family set and the materialized server set must come from
 * different inputs: expectation from the shared constant, materialization from
 * the files that actually exist. Deriving both from `existsSync` hides a
 * missing compiled entrypoint from the caller's reconciliation and lets a
 * member start silently short one collaboration tool (Astra 6.3 review,
 * 2026-12-12).
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CAT_CAFE_SPLIT_ENTRYPOINTS } from '@cat-cafe/mcp-server/dist/mcp-launch-contract.js';
import { resolveProviderMcpConfigResolution } from '../dist/domains/cats/services/agents/providers/provider-mcp-config.js';

const AMBIENT_KEYS = [
  'CAT_CAFE_CONFIG_ROOT',
  'CAT_CAFE_RUNTIME_ROOT',
  'CAT_CAFE_WORKSPACE_ROOT',
  'CAT_CAFE_DEPLOYMENT_ID',
];

test('fallback reports the shared expected family set while only existing entrypoints materialize', async () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-mcp-fallback-'));
  const binary = join(root, 'binary');
  const dist = join(binary, 'packages', 'mcp-server', 'dist');
  const workspace = join(root, 'workspace');
  mkdirSync(dist, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  // The isolated standalone Astra 6.3 tested: no explicit configuration root,
  // no project/global capabilities.json, and the dist is missing collab.js.
  for (const [name, entrypoint] of CAT_CAFE_SPLIT_ENTRYPOINTS) {
    if (name === 'cat-cafe-collab') continue;
    writeFileSync(join(dist, entrypoint), '// not executed\n');
  }
  const saved = Object.fromEntries(AMBIENT_KEYS.map((key) => [key, process.env[key]]));
  for (const key of AMBIENT_KEYS) delete process.env[key];
  try {
    const result = await resolveProviderMcpConfigResolution({
      callbackEnv: { CAT_CAFE_CAT_ID: 'qoder' },
      workingDirectory: workspace,
      mcpServerPath: join(dist, 'memory.js'),
    });
    assert.equal(result.source, 'fallback');
    assert.deepEqual(
      [...result.familyServerNames].sort(),
      [...CAT_CAFE_SPLIT_ENTRYPOINTS.keys()].sort(),
      'the expected set is the shared default family surface, not the files that happen to exist',
    );
    assert.equal(result.servers['cat-cafe-collab'], undefined, 'the missing entrypoint is not materialized');
    assert.ok(result.servers['cat-cafe-memory'], 'existing entrypoints still materialize');
    assert.deepEqual(
      result.familyServerNames.filter((name) => !(name in result.servers)),
      ['cat-cafe-collab'],
      'the caller can still see exactly what is missing',
    );
  } finally {
    for (const key of AMBIENT_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
