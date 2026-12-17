import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { firstRunQuestRoutes } from '../dist/routes/first-run-quest.js';

const savedEnv = {
  inline: process.env.CLOWDER_TEAM_DEFAULTS_POLICY,
  file: process.env.CLOWDER_TEAM_DEFAULTS_POLICY_FILE,
};
afterEach(() => {
  for (const [key, value] of [
    ['CLOWDER_TEAM_DEFAULTS_POLICY', savedEnv.inline],
    ['CLOWDER_TEAM_DEFAULTS_POLICY_FILE', savedEnv.file],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createApp() {
  const app = Fastify();
  await app.register(firstRunQuestRoutes, { threadStore: {} });
  return app;
}

test('team defaults policy requires identity', async () => {
  const app = await createApp();
  try {
    const response = await app.inject({ method: 'GET', url: '/api/first-run/team-defaults' });
    assert.equal(response.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('team defaults policy exposes the parsed deployment policy and null when absent', async () => {
  const app = await createApp();
  try {
    process.env.CLOWDER_TEAM_DEFAULTS_POLICY = JSON.stringify({
      preferredClient: 'example-client',
      modelTiers: [{ endsWith: 'ExampleModel' }],
    });
    const headers = { 'x-cat-cafe-user': 'policy-owner' };
    const response = await app.inject({ method: 'GET', url: '/api/first-run/team-defaults', headers });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      policy: { preferredClient: 'example-client', modelTiers: [{ endsWith: 'ExampleModel' }] },
    });

    delete process.env.CLOWDER_TEAM_DEFAULTS_POLICY;
    process.env.CLOWDER_TEAM_DEFAULTS_POLICY_FILE = join(process.cwd(), 'missing-team-defaults-policy.json');
    const absent = await app.inject({ method: 'GET', url: '/api/first-run/team-defaults', headers });
    assert.equal(absent.statusCode, 200);
    assert.deepEqual(absent.json(), { policy: null });
  } finally {
    await app.close();
  }
});
