import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectPluginMcpSchema } from '../../../dist/domains/plugin/declared/mcp-schema-admission.js';
import type { SharedMcpFactory } from '../../../dist/domains/plugin/declared/shared-mcp-factory.js';

test('a shared MCP factory that never finishes connecting cannot hold activation open', async () => {
  const factory = (() => ({
    connect: () => new Promise<void>(() => {}),
    close: async () => {},
  })) as unknown as SharedMcpFactory;
  const started = Date.now();
  await assert.rejects(inspectPluginMcpSchema(factory, 40));
  assert.ok(Date.now() - started < 1_000, 'the schema probe must be bounded by its deadline');
});
