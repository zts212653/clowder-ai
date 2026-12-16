import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installMcpCapability } from '../../../dist/config/capabilities/capability-mcp-service.js';

test('a stalled cross-project MCP cascade cannot stretch plugin activation past its budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-cascade-budget-'));
  let cascadeStarted = false;
  const io = {
    readConfig: async () => ({ version: 2, capabilities: [] }),
    writeAndRegenCli: async () => {},
    withLock: (fn) => fn(),
    syncProjects: () => {
      cascadeStarted = true;
      return new Promise(() => {});
    },
  };
  try {
    const started = Date.now();
    await installMcpCapability(
      root,
      { id: 'budget-mcp', type: 'mcp', enabled: true, source: 'external', mcpServer: { command: 'node' } },
      io,
      { userId: 'budget-owner', cascadeWaitMs: 25 },
    );
    assert.equal(cascadeStarted, true);
    assert.ok(Date.now() - started < 1_000, 'the mutation must settle without waiting for the cascade');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
