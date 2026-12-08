import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectAgentAdapterPorts } from '../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import {
  agentAdapterDetection,
  agentAdapterOptions,
} from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';

test('V2 adapter results accept optional public native metadata and reject credential fields', () => {
  const evidence = {
    status: 'ready',
    configuredModel: 'my-local-model',
    configuredEffort: 'medium',
    configurationMode: 'custom',
    capabilities: { carriers: ['cli'] },
  };
  assert.deepEqual(agentAdapterDetection.parse(evidence), evidence);
  assert.equal(agentAdapterDetection.safeParse({ ...evidence, env: { FIXTURE_TOKEN: 'secret' } }).success, false);
  const options = {
    models: [{ label: 'My local model', value: 'my-local-model', serviceTiers: ['standard'] }],
    effortOptions: [],
    configuredModel: 'my-local-model',
    serviceTiers: ['standard'],
  };
  assert.deepEqual(agentAdapterOptions.parse(options), options);
});

test('native launch extension strips Host-owned environment keys and is scoped to native execution', async () => {
  const entry = { id: 'fixture', clientId: 'test-client', operations: [], carriers: ['cli'] };
  const signal = new AbortController().signal;
  const calls = [];
  const runtime = {
    launchPreferences: { source: 'native_tool', serviceTier: 'fast' },
    async run(input) {
      calls.push(input);
      return (async function* () {})();
    },
  };
  const nativeLaunch = {
    env: { PATH: 'shadow', hOmE: 'shadow', cat_cafe_flag: 'shadow', CLOWDER_TEST: 'shadow', FIXTURE_TOKEN: 'value' },
    serviceTier: 'fast',
  };
  const active = projectAgentAdapterPorts(entry, 'startTurn', signal, runtime);
  const run = { hostSessionId: 'fixture-member', args: [], nativeLaunch };
  await active.run(run, signal);
  assert.deepEqual(calls[0].nativeLaunch, { env: { FIXTURE_TOKEN: 'value' }, serviceTier: 'fast' });
  const managed = projectAgentAdapterPorts(entry, 'startTurn', signal, {
    ...runtime,
    launchPreferences: { source: 'managed_account' },
  });
  await managed.run(run, signal);
  assert.equal(calls[1].nativeLaunch, undefined);
});
