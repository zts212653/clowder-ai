import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { AGENT_ADAPTER_FILE } from '@clowder-ai/agent-contract';
import { preflightAgentAdapterActivation } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-activation-preflight.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

test('candidate Agent actions are checked in a Worker without the live Host or parent environment', async (t) => {
  const parent = resolve(tmpdir());
  const rootDir = await mkdtemp(join(parent, 'agent-runtime-preflight-'));
  t.after(() => {
    assert.equal(dirname(rootDir), parent);
    return rm(rootDir, { force: true, recursive: true, maxRetries: 3 });
  });
  const key = 'CLOWDER_PREFLIGHT_SYNTHETIC_PARENT_ENV';
  const previous = process.env[key];
  process.env[key] = 'synthetic-parent-value';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });

  const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
  const declaration = {
    protocolVersion: 2,
    adapters: [{ id: 'probe', clientId: 'acp', carriers: ['acp'], operations }],
  };
  await writeFile(join(rootDir, AGENT_ADAPTER_FILE), JSON.stringify(declaration));
  const manifest = {
    pluginId: 'fixture.agent-runtime-preflight',
    version: '1.0.0',
    runtime: { transport: 'builtin', entrypoint: 'source.mjs' },
  };
  let verified = 0;
  const located = {
    manifest,
    rootDir,
    verifyIntegrity: async () => {
      verified++;
    },
  };
  const source = (release) =>
    [
      'export default { create() { return {',
      'preStart() { throw new Error("Unexpected real activation"); },',
      'start(host) {',
      'if (Object.keys(host).length) throw new Error("Live Host leaked");',
      'if (Object.keys(process.env).length) throw new Error("Parent environment leaked");',
      'return { actions: {',
      ...operations
        .filter((operation) => release || operation !== 'release')
        .map((operation) => `"probe.${operation}"() {},`),
      '}, stop() {} }; }',
      '}; } };',
    ].join('\n');
  await writeFile(join(rootDir, 'source.mjs'), source(true));
  await preflightAgentAdapterActivation(located);
  await writeFile(join(rootDir, 'source.mjs'), source(false));
  await assert.rejects(preflightAgentAdapterActivation(located), {
    code: 'INVALID_ENTRYPOINT',
    message: 'Agent adapter lacks declared operation probe.release',
  });
  assert.equal(verified, 2);
});

test('only an admitted official contribution may leave a Host-owned fork out of its Worker actions', async (t) => {
  const rootDir = await mkdtemp(join(resolve(tmpdir()), 'agent-native-control-preflight-'));
  t.after(() => rm(rootDir, { force: true, recursive: true, maxRetries: 3 }));
  const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
  const located = {
    rootDir,
    manifest: {
      pluginId: 'official.agent-opencode',
      version: '0.2.0-alpha.999',
      runtime: { transport: 'builtin', entrypoint: 'source.mjs' },
    },
    verifyIntegrity: async () => {},
  };
  const archive = {
    pluginId: located.manifest.pluginId,
    version: located.manifest.version,
    packageDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
    provenance: { kind: 'catalog', catalogId: 'official.agent-opencode', packageName: '@clowder-ai/agent-opencode' },
  };
  const { declaration } = officialAgentArchiveFixture(archive.pluginId, 'opencode');
  const forkPlan = declaration.launchPlan.find(({ action }) => action === 'fork');
  assert.ok(forkPlan);
  const adapter = {
    id: declaration.id,
    clientId: declaration.clientId,
    carriers: declaration.carriers,
    operations: [...operations, 'fork'],
    nativeControls: declaration.nativeControls,
    profileScope: declaration.profileScope,
    launchPlan: [{ ...forkPlan, carrier: undefined }],
  };
  const declare = (entry) =>
    writeFile(join(rootDir, AGENT_ADAPTER_FILE), JSON.stringify({ protocolVersion: 2, adapters: [entry] }));
  await writeFile(
    join(rootDir, 'source.mjs'),
    `export default {create() {return {start() {return {actions: {
      ${operations.map((op) => `"opencode.${op}"() {}`).join(',')}
    }, stop() {}};}};}};`,
  );
  await declare(adapter);
  await preflightAgentAdapterActivation(located, archive);
  await assert.rejects(
    preflightAgentAdapterActivation(located, { ...archive, provenance: { kind: 'local-archive' } }),
    {
      code: 'INVALID_ENTRYPOINT',
      message: 'Agent adapter lacks declared operation opencode.fork',
    },
  );
  await declare({ ...adapter, launchPlan: undefined, profileScope: undefined });
  await assert.rejects(preflightAgentAdapterActivation(located, archive), {
    code: 'INVALID_ENTRYPOINT',
    message: 'Agent adapter lacks declared operation opencode.fork',
  });
  await declare({ ...adapter, carriers: ['cli'] });
  await assert.rejects(preflightAgentAdapterActivation(located, archive), {
    code: 'INVALID_ENTRYPOINT',
    message: 'Agent adapter lacks declared operation opencode.fork',
  });
});
