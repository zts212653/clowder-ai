import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntime } from '../src/plugins/index.mjs';

test('empty plugin root supports diagnostics without attempting a client or service', async () => {
  const runtime = await createRuntime({ root: mkdtempSync(join(tmpdir(), 'empty-plugins-')) });
  assert.deepEqual(runtime.list(), []);
  assert.deepEqual(runtime.providers(), []);
  assert.deepEqual(runtime.skills(), []);
  assert.deepEqual(runtime.tools(), []);
  assert.deepEqual(runtime.panels(), []);
  await assert.rejects(runtime.invoke({ member: { provider: 'missing' } }), /Provider unavailable/);
  await assert.rejects(runtime.webhook('user', 'missing', {}), /Plugin unavailable/);
  await runtime.close();
});
