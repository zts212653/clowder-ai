import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeCliVersion } from '../src/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';

test('the opt-in version probe uses the selected parser and excludes ambient runtime options', async (t) => {
  const saved = process.env.NODE_OPTIONS;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
  process.env.NODE_OPTIONS = '--clowder-synthetic-invalid-node-option';
  const signal = new AbortController().signal;
  assert.equal(await probeCliVersion(process.execPath, signal), undefined);
  assert.equal(
    await probeCliVersion(process.execPath, signal, (banner) => banner.trim(), { isolatedEnv: true }),
    process.version,
  );
});
