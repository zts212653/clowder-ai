import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeKimiWorkspaceFile } from '../src/domains/plugin/declared/agent-adapter-native/kimi-workspace-write.js';

test('Kimi file creation only writes the exact approved bytes in the current physical workspace', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-')));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await symlink(outside, join(workspace, 'linked'), 'junction');
  await mkdir(join(workspace, '.git'));
  await writeFile(join(workspace, 'existing.txt'), 'preserve');

  const signal = new AbortController().signal;
  const input = { path: 'qa.txt', content: '你好\r\nKimi\n' };
  const approve = t.mock.fn(async () => false);
  const scope = { workspace, signal, approve };
  assert.equal(await writeKimiWorkspaceFile(input, scope), false);
  assert.equal(approve.mock.callCount(), 1);
  await assert.rejects(readFile(join(workspace, input.path)), { code: 'ENOENT' });

  for (const path of ['../outside/qa.txt', 'linked/qa.txt', '.git/qa.txt', '.env', 'existing.txt', 'qa.txt:stream']) {
    await assert.rejects(writeKimiWorkspaceFile({ ...input, path }, scope));
  }
  assert.equal(approve.mock.callCount(), 1, 'invalid effects never prompt for approval');

  let approved: unknown;
  const written = await writeKimiWorkspaceFile(input, {
    ...scope,
    approve: async (entry) => {
      approved = entry;
      return true;
    },
  });
  assert.equal(written, true);
  assert.deepEqual(approved, { target: join(workspace, 'qa.txt'), content: input.content });
  assert.deepEqual(await readFile(join(workspace, input.path)), Buffer.from(input.content));
  assert.equal(await readFile(join(workspace, 'existing.txt'), 'utf8'), 'preserve');
});

test('Kimi cannot write after the current turn is canceled during approval', async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-cancel-')));
  t.after(async () => rm(workspace, { recursive: true, force: true }));
  const controller = new AbortController();
  const input = { path: 'qa.txt', content: 'fixture' };
  await assert.rejects(
    writeKimiWorkspaceFile(input, {
      workspace,
      signal: controller.signal,
      approve: async () => {
        controller.abort();
        return true;
      },
    }),
    { name: 'AbortError' },
  );
  await assert.rejects(readFile(join(workspace, input.path)), { code: 'ENOENT' });
});
