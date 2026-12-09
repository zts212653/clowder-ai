import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { EventAuditLog } from '../../dist/domains/cats/services/orchestration/EventAuditLog.js';

import { workspaceRoutes } from '../../dist/routes/workspace.js';
import { asLocalOwner } from '../helpers/workspace-owner.js';

test('workspace discovery orders only the owner’s existing, permitted project directories', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-projects-')));
  const current = join(root, 'current');
  const newest = join(root, 'north', 'same-name');
  const older = join(root, 'south', 'same-name');
  const denied = join(root, 'denied');
  const privateDir = join(root, 'private');
  await Promise.all([current, newest, older, denied, privateDir].map((path) => mkdir(path, { recursive: true })));
  await writeFile(join(newest, 'selected.txt'), 'historical project file');
  const original = {
    CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR,
    PROJECT_DENIED_ROOTS: process.env.PROJECT_DENIED_ROOTS,
  };
  process.env.CAT_CAFE_DATA_DIR = join(root, 'state');
  process.env.PROJECT_DENIED_ROOTS = denied;
  const app = asLocalOwner(Fastify());
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const row = (id, projectPath, lastActiveAt, createdBy = 'operator') => ({
    id,
    projectPath,
    lastActiveAt,
    createdBy,
    title: id,
    createdAt: lastActiveAt,
    participants: [],
  });
  await app.register(workspaceRoutes, {
    auditLog: new EventAuditLog({ auditDir: join(root, 'audit') }),
    threadStore: {
      get: async () => null,
      list: async (userId) => {
        assert.equal(userId, 'operator');
        return [
          row('older', older, 10),
          row('newer', newest, 20),
          row('duplicate', newest, 5),
          row('other-owner', privateDir, 40, 'someone-else'),
          row('default', 'default', 50),
          row('denied', denied, 70),
          row('missing', join(root, 'gone'), 80),
        ];
      },
    },
  });
  const headers = { 'x-cat-cafe-user': 'operator' };
  const list = (repoRoot) =>
    app.inject({ url: `/api/workspace/worktrees?${new URLSearchParams({ repoRoot })}`, headers });
  const first = await list(current);
  assert.equal(first.statusCode, 200, first.body);
  const discovery = first.json().worktrees;
  const projects = discovery.filter((entry) => entry.sourceKind === 'project');
  assert.deepEqual(
    projects.map((entry) => entry.root),
    [newest, older],
  );
  assert.notEqual(projects[0].id, projects[1].id);
  assert.equal(
    (await app.inject({ url: `/api/workspace/tree?worktreeId=${projects[0].id}`, headers })).statusCode,
    404,
    'discovering a directory must not register an alias',
  );

  const selected = await list(newest);
  assert.equal(selected.statusCode, 200, selected.body);
  const coordinate = selected.json().worktrees.find((entry) => entry.root === newest);
  assert.equal(coordinate.sourceKind, 'worktree');
  const tree = await app.inject({ url: `/api/workspace/tree?worktreeId=${coordinate.id}`, headers });
  assert.equal(tree.statusCode, 200, tree.body);
  assert.match(tree.body, /selected\.txt/);
});
