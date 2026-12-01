import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const helper = join(root, 'desktop', 'test-helpers', 'persistent-store-env.cjs');

function probe(mode, envCase) {
  const scratch = mkdtempSync(join(tmpdir(), 'desktop-store-roots-'));
  try {
    const previous = join(scratch, 'C-previous');
    const selected = join(scratch, 'D-selected');
    const native = join(previous, 'native-client');
    for (const directory of [previous, selected, native]) mkdirSync(directory, { recursive: true });
    const profile = realpathSync.native(selected);
    const clientHome = realpathSync.native(native);
    writeFileSync(join(profile, 'client-homes.json'), JSON.stringify({ codex: clientHome }));
    const stale = Object.fromEntries(
      ['EVIDENCE_DB', 'WORLD_DB', 'TASK_OUTCOME_DB', 'GLOBAL_KNOWLEDGE_DB', 'EVENT_MEMORY_DB', 'LISTEN_MODE_DB'].map(
        (key) => [key, join(previous, `${key}.sqlite`)],
      ),
    );
    stale.ANNOTATION_DATA_DIR = join(previous, 'annotations');
    stale.SIGNALS_ROOT_DIR = join(previous, 'signals');
    stale.TRANSCRIPT_DIR = join(previous, 'meeting-transcripts');
    stale.CAT_CAFE_WATCHER_BACKFILL_MANIFEST_PATH = join(previous, 'backfill-manifest.json');
    stale.CAT_CAFE_MCP_CREDS_DIR = join(previous, 'session-credentials');
    stale.CAT_CAFE_AGY_PROFILE_ROOT = join(previous, 'staged-agy-profiles');
    stale.CAT_CAFE_AGY_CWD_ROOT = join(previous, 'agy-sandboxes');
    stale.CAT_CAFE_CONFIG_ROOT = join(previous, 'config');
    stale.CAT_CAFE_GLOBAL_CONFIG_ROOT = join(previous, 'global-config');
    stale.ALLOWED_WORKSPACE_DIRS = join(previous, 'workspace');
    stale.NODE_PATH = join(previous, 'node_modules');
    stale.MEMORY_STORE = '1';
    stale.CAT_CAFE_INVOCATION_REGISTRY = 'memory';
    const externalInputs = { OPENCODE_DB: join(native, 'opencode.db'), DOCS_ROOT: join(previous, 'authorized-docs') };
    const capture = join(scratch, 'capture.json');
    const fixture = join(scratch, 'fixture.json');
    writeFileSync(fixture, JSON.stringify({ mode, envCase, root, profile, capture, stateKeys: Object.keys(stale) }));
    // The helper receives no runtime/provider/callback credentials.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC'].includes(key.toUpperCase()),
      ),
    );
    const inherited = Object.fromEntries(
      Object.entries(stale).map(([key, value]) => [
        envCase === 'mixed' ? key.toLowerCase().replace(/^./, (first) => first.toUpperCase()) : key,
        value,
      ]),
    );
    Object.assign(env, inherited, externalInputs, {
      HOME: previous,
      USERPROFILE: previous,
      LOCALAPPDATA: previous,
      APPDATA: previous,
      TEMP: scratch,
      TMP: scratch,
      CODEX_HOME: clientHome,
      OPENAI_API_KEY: 'fake-provider-option',
    });
    const child = spawnSync(process.execPath, [helper, fixture], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(child.status, 0, child.error?.message ?? `${child.stdout}\n${child.stderr}`);
    const result = JSON.parse(readFileSync(capture, 'utf8'));
    assert.notEqual(result.pid, child.pid, 'the real ServiceManager must spawn the API probe');
    const oldSignalWritten = existsSync(join(stale.SIGNALS_ROOT_DIR, 'config', 'sources.yaml'));
    return { result, profile, clientHome, stale, externalInputs, oldSignalWritten };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const envCase of ['upper', 'mixed']) {
  for (const mode of ['install', 'external']) {
    test(`${mode} data root owns stores and Signal output with ${envCase}-case inherited overrides`, () => {
      const { result, profile, clientHome, externalInputs, oldSignalWritten } = probe(mode, envCase);
      assert.deepEqual(result.paths, {
        evidence: join(result.business, 'evidence.sqlite'),
        world: join(result.repoRoot, 'world.sqlite'),
        taskOutcome: join(result.repoRoot, 'task-outcome-episodes.sqlite'),
        global: join(profile, '.cat-cafe', 'global_knowledge.sqlite'),
        event: join(result.business, 'event-memory.sqlite'),
        listen: join(profile, '.cat-cafe', 'listen-mode.sqlite'),
      });
      assert.equal(result.signals.root, join(profile, '.cat-cafe', 'signals'));
      assert.equal(result.signals.written, true);
      assert.equal(oldSignalWritten, false, 'Signal workspace must not write sources.yaml into the old root');
      assert.equal(
        Object.keys(result.stateOverrides).every((key) => key === key.toUpperCase()),
        true,
      );
      assert.equal(
        Object.values(result.stateOverrides).some((value) => value.includes('C-previous')),
        false,
      );
      assert.equal(result.stateOverrides.MEMORY_STORE, undefined);
      assert.equal(result.stateOverrides.CAT_CAFE_INVOCATION_REGISTRY, undefined);
      assert.equal(result.annotationOverride, null);
      assert.equal(result.codexHome, clientHome, 'intentional native client binding remains outside the data root');
      assert.equal(result.opencodeDb, externalInputs.OPENCODE_DB, 'OpenCode database belongs to the native client');
      assert.equal(result.docsRoot, externalInputs.DOCS_ROOT, 'authorized external documents remain inputs');
      assert.equal(result.providerOption, 'fake-provider-option');
    });
  }
}

for (const envCase of ['upper', 'mixed']) {
  test(`unmarked desktop keeps intentional ${envCase}-case database overrides`, () => {
    const { result, stale, oldSignalWritten } = probe('unmarked', envCase);
    assert.deepEqual(result.paths, {
      evidence: join(result.business, 'evidence.sqlite'),
      world: stale.WORLD_DB,
      taskOutcome: stale.TASK_OUTCOME_DB,
      global: stale.GLOBAL_KNOWLEDGE_DB,
      event: stale.EVENT_MEMORY_DB,
      listen: stale.LISTEN_MODE_DB,
    });
    assert.equal(result.annotationOverride, stale.ANNOTATION_DATA_DIR);
    assert.equal(result.signals.root, stale.SIGNALS_ROOT_DIR);
    assert.equal(oldSignalWritten, true);
  });

  test(`isolated desktop keeps stores local with ${envCase}-case inherited overrides`, () => {
    const { result, profile, oldSignalWritten } = probe('isolated', envCase);
    assert.deepEqual(result.paths, {
      evidence: join(profile, 'evidence.sqlite'),
      world: join(result.repoRoot, 'world.sqlite'),
      taskOutcome: join(result.repoRoot, 'task-outcome-episodes.sqlite'),
      global: join(profile, 'data', 'global_knowledge.sqlite'),
      event: join(profile, 'event-memory.sqlite'),
      listen: join(profile, 'data', 'listen-mode.sqlite'),
    });
    assert.equal(result.annotationOverride, null);
    assert.equal(result.opencodeDb, null);
    assert.equal(result.signals.root, join(profile, 'home', '.cat-cafe', 'signals'));
    assert.equal(result.signals.written, true);
    assert.equal(oldSignalWritten, false);
  });
}
