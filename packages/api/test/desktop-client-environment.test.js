import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const helper = join(root, 'desktop', 'test-helpers', 'persistent-store-env.cjs');
const bindings = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  dsh: 'DSH_HOME',
  kimi: 'KIMI_CODE_HOME',
  pi: 'PI_CODING_AGENT_DIR',
  gemini: 'GEMINI_CLI_HOME',
  npmCache: 'npm_config_cache',
};

function probe(mode, { envCase = 'canonical', mapped = false, memoryMode = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'desktop-client-env-'));
  try {
    const previous = join(scratch, 'C-previous');
    const profile = join(scratch, 'D-selected');
    const host = {};
    const selected = {};
    for (const [client, key] of Object.entries(bindings)) {
      for (const [directory, target] of [
        [join(previous, client), host],
        [join(profile, client), selected],
      ]) {
        mkdirSync(directory, { recursive: true });
        target[key] = realpathSync.native(directory);
      }
    }
    if (mapped) {
      const mapping = Object.fromEntries(Object.entries(bindings).map(([client, key]) => [client, selected[key]]));
      writeFileSync(join(profile, 'client-homes.json'), JSON.stringify(mapping));
    }
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC'].includes(key.toUpperCase()),
      ),
    );
    Object.assign(env, { HOME: previous, USERPROFILE: previous, LOCALAPPDATA: previous, TEMP: scratch, TMP: scratch });
    for (const [key, value] of Object.entries(host)) {
      const alias = envCase === 'mixed' ? key.toLowerCase().replace(/^./, (first) => first.toUpperCase()) : key;
      env[envCase === 'upper' || (mapped && key === 'npm_config_cache') ? key.toUpperCase() : alias] = value;
    }
    env.Redis_url = 'redis://stale.invalid:6379';
    const capture = join(scratch, 'capture.json');
    const fixture = join(scratch, 'fixture.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        mode,
        root,
        profile,
        capture,
        clientsOnly: true,
        clientKeys: Object.values(bindings),
        memoryMode,
      }),
    );
    const child = spawnSync(process.execPath, [helper, fixture], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(child.status, 0, child.error?.message ?? `${child.stdout}\n${child.stderr}`);
    const result = JSON.parse(readFileSync(capture, 'utf8'));
    assert.notEqual(result.pid, child.pid, 'inspect the API child spawned by the real ServiceManager');
    return { result, host, selected };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const envCase of ['upper', 'mixed']) {
  test(`external root without mappings excludes ${envCase}-case host client bindings`, () => {
    assert.deepEqual(probe('external', { envCase }).result.clients, {});
  });
}

for (const mode of ['install', 'external']) {
  test(`${mode} explicit client mappings replace aliases and the conflicting uppercase npm cache`, () => {
    const { result, selected } = probe(mode, { envCase: 'mixed', mapped: true });
    assert.deepEqual(result.clients, selected);
  });
}

for (const mode of ['install', 'unmarked']) {
  test(`${mode} launch retains the original account's native client directories`, () => {
    const { result, host } = probe(mode);
    assert.deepEqual(result.clients, host);
    assert.deepEqual(result.redisUrls, { REDIS_URL: 'redis://localhost:6367' });
  });
}

test('isolated launch without mappings excludes mixed-case host client bindings', () => {
  assert.deepEqual(probe('isolated', { envCase: 'mixed' }).result.clients, {});
});

test('an already authorized memory launch excludes every inherited Redis URL alias', () => {
  const { result } = probe('unmarked', { memoryMode: true });
  assert.equal(result.memoryStore, '1');
  assert.equal(result.invocationRegistry, 'memory');
  assert.deepEqual(result.redisUrls, {});
});
