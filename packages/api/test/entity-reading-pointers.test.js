import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { rememberTools } from '../../../../integrations/test/mcp-server/tools/remember-tool.mjs';

const pointer = {
  source: 'cat-proposed',
  sourcePath: 'docs/stories/shared-work.md',
  threadId: 'thread-origin',
  messageId: 'message-origin',
  note: '了解共同做作品的起因、分工与当时的限制',
};
const payload = {
  entityId: 'cat:reading-fixture',
  entityType: 'cat',
  canonicalName: '一起做作品的伙伴',
  aliases: ['小画家'],
  stance: 'unknown',
  visibilityScope: 'workspace',
  provenance: [pointer],
  rationale: '主人希望名字能带出可读的过往',
  clientRequestId: 'reading-pointer',
};

test('remember entity schema keeps authored reading coordinates and purpose', () => {
  const parsed = z
    .object(rememberTools[0].inputSchema)
    .parse({ items: [{ itemId: 'one', target: 'entity', payload }] });
  assert.deepEqual(parsed.items[0].payload.provenance, [pointer]);
});
