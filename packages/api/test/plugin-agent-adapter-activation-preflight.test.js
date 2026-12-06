import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { preflightAgentAdapterActivation } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-activation-preflight.js';
import { AGENT_ADAPTER_FILE } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';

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
