import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverAdditionalRuntimes } from '../dist/routes/native-additional-runtimes.js';

test('native discovery detects only the Kimi command and leaves its catalog to the adapter', () => {
  const lookups = [];
  const [runtime] = discoverAdditionalRuntimes((command) => {
    lookups.push(command);
    return 'kimi-fixture';
  });
  assert.deepEqual(lookups, ['kimi']);
  assert.deepEqual(runtime, {
    id: 'kimi',
    label: 'Kimi',
    clientId: 'kimi',
    command: 'kimi-fixture',
    installed: true,
    models: [],
    catalogAdapter: { pluginId: 'official.agent-kimi', contributionId: 'kimi' },
    defaultsStatus: 'session_only',
    transport: 'stream_json',
  });
});
