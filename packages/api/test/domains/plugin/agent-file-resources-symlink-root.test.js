import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createAgentFilePorts,
  readAgentResourceFile,
} from '../../../dist/domains/plugin/declared/agent-adapter/agent-file-resources.js';

// macOS keeps user data under /var, which is a legitimate system link to /private/var: a trusted
// root reached through it must normalize once and read, while links inside the root stay refused.

test('a trusted root behind a system link reads physically while links inside the root stay refused', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-file-link-root-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const physical = join(root, 'physical-home');
  await mkdir(physical);
  await writeFile(join(physical, 'config.json'), '{"ok":true}');
  const alias = join(root, 'aliased-home');
  await symlink(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const { signal } = t;

  // Direct API: the aliased root is accepted and reads its real file.
  const text = await readAgentResourceFile(alias, 'config.json', signal, (handle) => handle.readFile('utf8'));
  assert.equal(text, '{"ok":true}');
  // Escaping the normalized root is refused.
  assert.equal(
    await readAgentResourceFile(alias, '../config.json', signal, (handle) => handle.readFile('utf8')),
    undefined,
  );

  // A file link inside the root never reads through either spelling of the root.
  await writeFile(join(root, 'outside.json'), '{"outside":true}');
  await symlink(join(root, 'outside.json'), join(physical, 'linked.json'));
  for (const spelling of [physical, alias]) {
    assert.equal(
      await readAgentResourceFile(spelling, 'linked.json', signal, (handle) => handle.readFile('utf8')),
      undefined,
    );
  }

  // The ports layer normalizes the trusted root the same way for reads.
  const resources = [{ id: 'config', root: 'profile', access: 'file', path: 'config.json' }];
  const ports = createAgentFilePorts(resources, { profile: alias }, async () => {});
  const read = await ports.readNativeFile({ resourceId: 'config' }, signal);
  assert.equal(read, '{"ok":true}');
});
