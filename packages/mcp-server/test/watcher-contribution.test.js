import assert from 'node:assert/strict';
import test from 'node:test';
import { createWatcherNativeBridge } from '../dist/watcher-native-bridge.js';
import { pairedContribution } from './helpers/paired-tools.mjs';

test('watcher and panel narrow optional tools to the allowed names and discard a stale activation', async (t) => {
  const name = 'cat_cafe_search_evidence';
  const credentials = { invocationId: 'isolated', callbackToken: 'test-only', apiUrl: 'https://invalid.invalid' };
  const input = { credentials, allowedToolNames: [name], admit: async () => 'accepted' };
  const absent = await createWatcherNativeBridge(input);
  t.after(() => absent.close());
  assert.deepEqual(absent.tools, []);
  await assert.rejects(absent.call(name, {}, 'missing'), /not allowed/);
  for (const mode of [undefined, 'panel']) {
    const activation = new AbortController();
    const bridge = await createWatcherNativeBridge({
      ...input,
      mode,
      contribution: pairedContribution(activation.signal),
    });
    t.after(() => bridge.close());
    assert.deepEqual(
      bridge.tools.map((tool) => tool.name),
      [name],
    );
    activation.abort();
    assert.deepEqual(bridge.tools, []);
    await assert.rejects(bridge.call(name, {}, 'stale'), /not allowed/);
  }
});
