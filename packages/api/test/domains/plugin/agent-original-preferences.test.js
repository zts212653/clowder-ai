import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposable, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAgentOriginalPreferences } from '../../../dist/domains/plugin/declared/agent-adapter/agent-original-preferences.js';

test('legacy preference handoff returns only the exact admitted binding and treats invalid records as unverified', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'adapter-legacy-preferences-'));
  const root = await realpath(directory.path);
  const scope = ['role', 'profile', root, 'user', 'account', 'saved-native'];
  const path = join(root, `${createHash('sha256').update(JSON.stringify(scope)).digest('hex')}.json`);
  const defaults = { base: { model: 'base', effort: 'high' }, modelEfforts: [['alternative', 'low']] };
  const active = new AbortController().signal;
  await writeFile(path, JSON.stringify({ model: true, effort: false, defaults }));
  assert.deepEqual(await readAgentOriginalPreferences(root, scope, active), {
    provenance: 'legacy_record',
    modelOverridden: true,
    effortOverridden: false,
    baseline: { model: 'base', effort: 'high', modelEfforts: [['alternative', 'low']] },
  });
  for (const index of [0, 1, 2, 3, 4, 5]) {
    const other = scope.with(index, 'foreign');
    assert.equal(await readAgentOriginalPreferences(root, other, active), undefined);
  }
  await writeFile(path, JSON.stringify({ model: true, effort: false, defaults, private: 'fixture sentinel' }));
  assert.deepEqual(await readAgentOriginalPreferences(root, scope, active), { provenance: 'unverified' });
  await assert.rejects(readAgentOriginalPreferences(root, scope, AbortSignal.abort()), {
    name: 'AbortError',
  });
});
