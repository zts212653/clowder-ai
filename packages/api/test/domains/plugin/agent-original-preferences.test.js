import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  projectOriginalPreferences,
  readAgentOriginalPreferences,
} from '../../../dist/domains/plugin/declared/agent-adapter/agent-original-preferences.js';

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

test('the native configuration projection uses the admitted binding in both ACP modes', async (t) => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'adapter-legacy-configuration-'));
  const root = await realpath(directory.path);
  const previous = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
  });
  const mounted = 'legacy-adapter-preferences';
  await mkdir(join(root, mounted));
  const nativeId = 'native';
  const key = createHash('sha256')
    .update(JSON.stringify(['role', 'role', root, 'owner', 'account', nativeId]))
    .digest('hex');
  await writeFile(join(root, mounted, `${key}.json`), JSON.stringify({ model: true, effort: false }));
  const scope = {
    sessionId: 'host',
    cwd: root,
    resumeNativeSessionId: nativeId,
    nativeSessionId: nativeId,
    hostOptions: { auditContext: { userId: 'owner' }, executionAccount: { accountRef: 'account' } },
  };
  const signal = new AbortController().signal;
  const projected = { provenance: 'legacy_record', modelOverridden: true, effortOverridden: false };
  const requested = { hostSessionId: scope.sessionId, resumeNativeSessionId: nativeId, instructions: '' };
  const prepare = projectOriginalPreferences(
    { prepare: async () => ({ cwd: root }) },
    mounted,
    'role',
    'openSession',
    scope,
    signal,
  );
  assert.deepEqual(await prepare.prepare(requested, signal), { cwd: root, originalPreferences: projected });
  await assert.rejects(
    prepare.prepare({ ...requested, resumeNativeSessionId: 'foreign' }, signal),
    /outside its admitted session/,
  );
  const state = { nativeSessionId: nativeId, preferenceScope: 'local' };
  const acp = projectOriginalPreferences(
    { acp: { readConfiguration: async () => state } },
    mounted,
    'role',
    'startTurn',
    scope,
    signal,
  );
  assert.deepEqual(await acp.acp.readConfiguration(scope.sessionId, signal), {
    ...state,
    originalPreferences: projected,
  });
  state.nativeSessionId = 'foreign';
  await assert.rejects(acp.acp.readConfiguration(scope.sessionId, signal), /outside its admitted session/);
});
