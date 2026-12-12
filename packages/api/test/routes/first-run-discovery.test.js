import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentAccessDetectionSchema } from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { configOnboardingRoutes } from '../../dist/routes/config-onboarding.js';

test('an enabled adapter publishes its setup and runtime choices, which disappear when disabled', async (t) => {
  const ref = 'plugin:example.agent/cli';
  const binding = { ref, pluginInstanceId: 'fixture-instance', packageDigest: 'fixture-digest', lifecycleRevision: 6 };
  const instance = {
    ...binding,
    pluginId: 'example.agent',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const metadata = {
    configuredModel: 'local-model',
    configuredEffort: 'medium',
    configurationMode: 'custom',
    requiresSetup: true,
    requiresExplicitModel: true,
    defaultCarrier: 'cli',
    supportedCarriers: ['cli'],
    capabilities: {
      carriers: ['cli'],
      serviceTiers: ['standard'],
      effortOptions: [{ label: 'Medium', value: 'medium' }],
    },
  };
  let enabled = true;
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner-user';
  });
  registerAgentAccessRoutes(app, {
    agentAdaptersV2: {
      list: async () => [binding],
      detectWithBinding: async () => ({ binding, status: 'ready', ...metadata }),
      describe: async () => ({ title: 'Local Fixture' }),
      declaration: () => ({
        protocolVersion: 2,
        adapters: [
          {
            id: 'cli',
            clientId: 'acp',
            carriers: ['cli'],
            operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
          },
        ],
      }),
    },
    inventory: {
      readCurrentAuthority: async () => (enabled ? { instance } : undefined),
    },
    readCustomAcp: () => [],
  });
  const detect = (refresh = false) =>
    app.inject({ method: 'POST', url: '/api/agent-access/v1/detect', payload: { refresh } });
  const response = await detect();
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(agentAccessDetectionSchema.parse(response.json()).candidates, [
    {
      id: ref,
      label: 'Local Fixture',
      clientId: 'acp',
      memberCarriers: ['cli'],
      installed: true,
      models: [],
      ...metadata,
    },
  ]);
  enabled = false;
  assert.deepEqual((await detect(true)).json().candidates, []);
});

test('an empty catalog can auto-open the first-run entry', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'first-run-route-'));
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(projectRoot, { recursive: true });
  });
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = 'owner-user';
  });
  await app.register(configOnboardingRoutes, { projectRoot });
  const response = await app.inject('/api/config/onboarding/entry');
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().autoEligible, true);
});
