import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';

const { resolvePersistentStateRoot } = await import('../dist/utils/state/state-root.js');
const { resolveAccountProjectRoot } = await import('../dist/routes/accounts-project-root.js');
const { projectSetupRoute } = await import('../dist/routes/projects-setup.js');
const { mountRulesRoutes } = await import('../dist/routes/mount-rules.js');
const { skillsWriteRoutes } = await import('../dist/routes/skills-write.js');

test('a clean packaged install resolves its state root explicitly and registers routes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'clean-install-state-root-'));
  const runtime = join(root, 'runtime');
  const project = join(runtime, 'user-state', 'sid-1', 'data', 'project');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'pnpm-workspace.yaml'), 'packages: []\n');
  const previousCwd = process.cwd();
  const previous = {
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_STATE_ROOT: process.env.CAT_CAFE_STATE_ROOT,
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
    CAT_TEMPLATE_PATH: process.env.CAT_TEMPLATE_PATH,
  };
  process.chdir(project);
  process.env.CAT_CAFE_RUNTIME_ROOT = runtime;
  process.env.CAT_CAFE_STATE_ROOT = project;
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_TEMPLATE_PATH;
  process.env.CAT_CAFE_WORKSPACE_ROOT = join(root, 'workspace');
  t.after(async () => {
    process.chdir(previousCwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(await resolvePersistentStateRoot(), project);
  assert.equal(await resolveAccountProjectRoot(), project);
  const app = Fastify();
  try {
    // The packaged desktop used to crash in app.register() for every route that
    // mapped its state root through the external workspace.
    await app.register(projectSetupRoute, {});
    await app.register(mountRulesRoutes, {});
    await app.register(skillsWriteRoutes, {});
    const setup = await app.inject({
      method: 'POST',
      url: '/api/projects/setup',
      headers: { 'x-cat-cafe-user': 'fixture-user' },
      payload: {},
    });
    assert.notEqual(setup.statusCode, 500, setup.body);
  } finally {
    await app.close();
  }
});
