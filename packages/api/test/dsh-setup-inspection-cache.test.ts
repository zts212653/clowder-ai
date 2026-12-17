import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { dshDesktopAdapterRef } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';
import { DSH_DESKTOP_RUNTIME } from '../src/routes/dsh-desktop-runtime.js';
import {
  type DshDesktopInspection,
  type DshDesktopSource,
  prepareDshDesktopSetup,
} from '../src/routes/dsh-desktop-setup.js';
import { registerDshSetupRoutes } from '../src/routes/dsh-setup-route.js';

function syntheticInspection(
  root: string,
  revision = 'a'.repeat(64),
): { source: DshDesktopSource; inspection: DshDesktopInspection } {
  const managed = join(root, '.cat-cafe', 'dsh-desktop');
  mkdirSync(managed, { recursive: true });
  const script = join(managed, 'credentials-fixture.mjs');
  writeFileSync(script, DSH_DESKTOP_RUNTIME);
  const nativeScope = join(root, 'native-scope');
  const nativeHome = join(root, 'native-home');
  const nativeCwd = join(nativeHome, 'profiles', 'desktop');
  const source: DshDesktopSource = { command: join(root, 'dsh.cmd'), cwd: root, nativeHome, nativeCwd };
  const providers = [
    {
      id: 'fixture',
      credential: 'configured' as const,
      models: [{ id: 'fixture-model', label: 'Fixture Model' }],
    },
  ];
  const inspection: DshDesktopInspection = {
    source,
    state: {
      source: { nativeScope, nativeHome, nativeCwd },
      credentialPath: join(nativeHome, '.credentials.yaml'),
      officialFields: ['apiKeyEnv'],
      officialInject: [],
      customInject: ['credentials'],
      llm: {
        providers: {
          fixture: {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:1/v1',
            apiKeyEnv: 'FIXTURE_REF',
            models: [{ id: 'fixture-model', name: 'Fixture Model' }],
          },
        },
      },
      providers,
      revision,
      provider: 'fixture',
      model: 'fixture-model',
    },
    runtime: { directory: managed, script, executable: source.command, nativeScope },
    view: { desktop: true, providers, provider: 'fixture', model: 'fixture-model', revision },
  };
  return { source, inspection };
}

test('prepareDshDesktopSetup reuses a matching pre-inspected state without spawning the inspector', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prepare-reuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { source, inspection } = syntheticInspection(root);
  const existingHome = join(inspection.runtime.directory, randomUUID());
  mkdirSync(existingHome, { recursive: true });
  const prepared = await prepareDshDesktopSetup(
    source,
    inspection.state.revision,
    'fixture',
    'fixture-model',
    existingHome,
    { inspected: inspection },
  );
  assert.equal(prepared.provider, 'fixture');
  assert.equal(prepared.model, 'fixture-model');
  assert.equal(prepared.launch.env?.DSH_HOME, existingHome);
  assert.ok(existsSync(prepared.path));
  assert.equal('desktop' in prepared, true);
});

test('prepareDshDesktopSetup rejects a stale draft revision and a changed runtime script with dsh_setup_changed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prepare-stale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { source, inspection } = syntheticInspection(root);
  await assert.rejects(
    prepareDshDesktopSetup(source, 'b'.repeat(64), 'fixture', 'fixture-model', undefined, { inspected: inspection }),
    { message: 'dsh_setup_changed' },
  );
  writeFileSync(inspection.runtime.script, 'tampered bridge');
  await assert.rejects(
    prepareDshDesktopSetup(source, inspection.state.revision, 'fixture', 'fixture-model', undefined, {
      inspected: inspection,
    }),
    { message: 'dsh_setup_changed' },
  );
});

test('prepareDshDesktopSetup falls back to a fresh inspection when the offered source does not match', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prepare-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { source, inspection } = syntheticInspection(root);
  const otherSource: DshDesktopSource = { ...source, nativeHome: join(root, 'other-native-home') };
  // The fixture command is not a real Desktop launcher, so a fresh inspection fails before any
  // spawn is attempted. Reusing the mismatched inspection would have succeeded instead.
  await assert.rejects(
    prepareDshDesktopSetup(otherSource, inspection.state.revision, 'fixture', 'fixture-model', undefined, {
      inspected: inspection,
    }),
    { message: 'dsh_setup_custom_startup' },
  );
});

function setupRouteApp(
  root: string,
  state: {
    source: DshDesktopSource;
    inspection: DshDesktopInspection;
    generation: string;
    inspections: number;
    onInspect?: () => void;
  },
) {
  const app = Fastify();
  app.decorateRequest('sessionUserId', 'fixture-owner');
  const prepareCalls: Array<{
    desktop: DshDesktopSource;
    revision: string | undefined;
    inspected: DshDesktopInspection | undefined;
  }> = [];
  registerDshSetupRoutes(app, {
    readDshAdapterDesktop: async () => ({
      id: dshDesktopAdapterRef,
      label: 'DeepSeek Desktop',
      clientId: 'acp',
      models: [],
      installed: true,
      dshDesktop: true,
      command: state.source.command,
    }),
    resolveDesktopLaunch: async () => state.source,
    readDesktop: async () => {
      state.inspections += 1;
      state.onInspect?.();
      return state.inspection;
    },
    prepareDesktop: async (desktop, revision, provider, model, _home, options) => {
      prepareCalls.push({ desktop, revision, inspected: options?.inspected });
      const id = randomUUID();
      const path = join(root, `member-${id}.patch.yml`);
      return {
        id,
        path,
        patchHash: 'hash',
        provider: provider ?? 'fixture',
        model: model ?? 'fixture-model',
        desktop,
        launch: {
          command: desktop.command,
          args: ['--profile', 'acp', '--patch', path],
          cwd: desktop.cwd,
          profileIndex: 1,
          env: { DSH_HOME: join(root, 'home', id) },
        },
      };
    },
    readConnectionGenerationDetail: async () => ({ generation: state.generation }),
    audit: async () => {},
  });
  return { app, prepareCalls };
}

test('the setup route reuses a cached inspection only for the same owner, revision, source and generation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-route-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { source, inspection } = syntheticInspection(root);
  const state = { source, inspection, generation: 'gen-1', inspections: 0 };
  const { app, prepareCalls } = setupRouteApp(root, state);
  t.after(() => app.close());
  const revision = inspection.state.revision;
  const inspect = () =>
    app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/inspect',
      payload: { runtimeId: dshDesktopAdapterRef },
    });
  const prepare = (payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/prepare',
      payload: { runtimeId: dshDesktopAdapterRef, revision, provider: 'fixture', model: 'fixture-model', ...payload },
    });

  const inspected = await inspect();
  assert.equal(inspected.statusCode, 200, inspected.body);
  assert.equal(state.inspections, 1);

  const prepared = await prepare();
  assert.equal(prepared.statusCode, 200, prepared.body);
  assert.equal(state.inspections, 1, 'prepare must not inspect again');
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0]!.inspected, inspection);

  // A changed source cannot reuse the cached inspection.
  state.source = { ...source, nativeHome: join(root, 'other-native-home') };
  const changedSource = await prepare();
  assert.equal(changedSource.statusCode, 200, changedSource.body);
  assert.equal(prepareCalls.at(-1)!.inspected, undefined);
  state.source = source;

  // A changed adapter generation cannot reuse the cached inspection.
  state.generation = 'gen-2';
  const changedGeneration = await prepare();
  assert.equal(changedGeneration.statusCode, 200, changedGeneration.body);
  assert.equal(prepareCalls.at(-1)!.inspected, undefined);
  state.generation = 'gen-1';

  // A different draft revision cannot reuse the cached inspection.
  const changedRevision = await prepare({ revision: 'b'.repeat(64) });
  assert.equal(changedRevision.statusCode, 200, changedRevision.body);
  assert.equal(prepareCalls.at(-1)!.inspected, undefined);
  assert.equal(state.inspections, 1, 'prepare never calls the inspector itself');
});

test('the setup route still reports dsh_setup_changed when the adapter generation drifts during inspect', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-route-drift-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { source, inspection } = syntheticInspection(root);
  const state: {
    source: DshDesktopSource;
    inspection: DshDesktopInspection;
    generation: string;
    inspections: number;
    onInspect?: () => void;
  } = { source, inspection, generation: 'gen-1', inspections: 0 };
  state.onInspect = () => {
    state.generation = 'gen-2';
  };
  const { app } = setupRouteApp(root, state);
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST',
    url: '/api/cats/dsh-setup/inspect',
    payload: { runtimeId: dshDesktopAdapterRef },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.deepEqual(response.json(), { error: 'dsh_setup_changed' });
});
