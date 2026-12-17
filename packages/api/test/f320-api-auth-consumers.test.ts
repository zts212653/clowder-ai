import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { finalizeCodexAccountEnvironment } from '../src/config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../src/config/codex-account-launch.js';
import { fixtureCodexCliAccount } from './f320-native-api-routing.fixture.js';
import { installAmbientCodexAccount } from './helpers/f320-auth-environment.js';

test('API fixture owns a temporary data root independently of the outer wrapper', async (t) => {
  const inherited = await realpath(await mkdtemp(join(tmpdir(), 'f320-external-data-')));
  const previous = process.env.CAT_CAFE_DATA_DIR;
  const cleanups: Array<() => void> = [];
  t.after(() => rm(inherited, { recursive: true, force: true }));
  process.env.CAT_CAFE_DATA_DIR = inherited;
  try {
    installAmbientCodexAccount({ after: (cleanup: () => void) => cleanups.push(cleanup) });
    assert.notEqual(process.env.CAT_CAFE_DATA_DIR, inherited, 'fixture must not use the inherited data root');
    assert.ok(process.env.CAT_CAFE_DATA_DIR?.includes('f320-account-data-'));
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
  }
});

test('the official CLI uses the selected gateway key and a distinct account home', async (t) => {
  const f = await fixtureCodexCliAccount(t);
  const gateway = 'http://127.0.0.1:1/v1';
  const runs = [
    await f.run('selected-a', 'synthetic-key-a', gateway),
    await f.run('selected-b', 'synthetic-key-b', gateway),
  ];
  assert.notEqual(runs[0].home, runs[1].home);
  for (const [index, result] of runs.entries()) {
    assert.deepEqual(result.frames.at(-1), { kind: 'exit', code: 0 });
    assert.deepEqual(result.frames[0], { kind: 'record', value: { chosen: true } });
    const record = result.receipt as { env: Record<string, unknown>; argv: string[] };
    const physicalHome = await realpath(result.home);
    assert.equal(record.env.OPENAI_API_KEY, index === 0 ? 'synthetic-key-a' : 'synthetic-key-b');
    assert.equal(record.env.CODEX_HOME, physicalHome);
    assert.equal(record.env.CODEX_SQLITE_HOME, physicalHome);
    for (const key of [
      'CODEX_API_KEY',
      'CODEX_ACCESS_TOKEN',
      'OPENAI_ORGANIZATION',
      'OPENAI_PROJECT',
      'OPENAI_ORG_ID',
      'OPENAI_BASE_URL',
      'F320_MCP_TOKEN',
    ])
      assert.equal(record.env[key], undefined, key);
    assert.ok(record.argv.some((item) => item.includes(gateway)));
  }
});

test('the shared API account planner preserves only the selected routing fields', async (t) => {
  installAmbientCodexAccount(t);
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'f320-api-account-plan-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const descriptor = resolveCodexAccountLaunch({ id: 'fixture', authType: 'api_key' }, { cwd, env: { HOME: cwd } });
  const selected = { OPENAI_API_KEY: 'synthetic-key-b', OPENAI_PROJECT: 'selected-project' };
  const env = finalizeCodexAccountEnvironment(descriptor, {
    cwd,
    env: { OPENAI_PROJECT: 'ambient-project', OPENAI_ORGANIZATION: 'ambient-org' },
    selectedApiEnv: selected,
    args: [],
  });
  assert.equal(env.OPENAI_API_KEY, selected.OPENAI_API_KEY);
  assert.equal(env.OPENAI_PROJECT, selected.OPENAI_PROJECT);
  assert.equal(env.OPENAI_ORGANIZATION, null);
});
