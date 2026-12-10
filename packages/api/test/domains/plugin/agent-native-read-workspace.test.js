import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isAgentReadWorkspaceSeparated } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';

test('native Read excludes any workspace overlapping Host accounts, runtime data, or protected paths', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-read-boundary-')));
  const oldConfig = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  const oldData = process.env.CAT_CAFE_DATA_DIR;
  t.after(async () => {
    if (oldConfig === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = oldConfig;
    if (oldData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = oldData;
    await rm(root, { recursive: true, force: true });
  });
  const project = join(root, 'project');
  const accountStore = join(project, '.cat-cafe');
  const workspace = join(project, 'workspace');
  const data = join(root, 'data');
  await Promise.all([accountStore, workspace, data].map((path) => mkdir(path, { recursive: true })));
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = project;
  process.env.CAT_CAFE_DATA_DIR = data;
  assert.equal(await isAgentReadWorkspaceSeparated(workspace, project, []), true);
  assert.equal(await isAgentReadWorkspaceSeparated(project, project, []), false);
  assert.equal(await isAgentReadWorkspaceSeparated(accountStore, project, []), false);
  assert.equal(await isAgentReadWorkspaceSeparated(data, project, []), false);
  assert.equal(await isAgentReadWorkspaceSeparated(workspace, project, [join(workspace, 'transcripts')]), false);
});
