import assert from 'node:assert/strict';
import fs, { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { EventAuditLog } from '../../dist/domains/cats/services/orchestration/EventAuditLog.js';
import { workspaceRoutes } from '../../dist/routes/workspace.js';
import { asLocalOwner } from '../helpers/workspace-owner.js';

test('absolute navigation coalesces equal alias path checks while rechecking the opened file', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-file-rechecks-')));
  const file = join(root, 'report.md');
  await writeFile(file, '# Fixture');
  const originalRoots = process.env.WORKSPACE_LINKED_ROOTS;
  const originalData = process.env.CAT_CAFE_DATA_DIR;
  process.env.WORKSPACE_LINKED_ROOTS = `file_rechecks:${root}`;
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
  const app = asLocalOwner(Fastify());
  t.after(async () => {
    await app.close();
    if (originalRoots === undefined) delete process.env.WORKSPACE_LINKED_ROOTS;
    else process.env.WORKSPACE_LINKED_ROOTS = originalRoots;
    if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = originalData;
    await rm(root, { recursive: true, force: true });
  });
  await app.register(workspaceRoutes, { auditLog: new EventAuditLog({ auditDir: join(root, 'audit') }) });
  let checks = 0;
  const original = fs.realpath;
  fs.realpath = (path, ...options) => {
    if (typeof path === 'string' && resolve(path) === file) checks += 1;
    return original(path, ...options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.realpath = original;
    syncBuiltinESMExports();
  });
  const result = await app.inject({
    method: 'POST',
    url: '/api/workspace/resolve-file-source',
    headers: { 'x-cat-cafe-user': 'default-user' },
    payload: { path: file },
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.match(result.json().worktreeId, /^f063_root_v1_[a-f0-9]{64}$/);
  assert.equal(result.json().path, 'report.md');
  assert.equal(checks, 5, 'one shared route comparison plus the initial path fence and fresh content-source checks');
});
