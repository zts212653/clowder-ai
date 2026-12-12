import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('an isolated native profile can be created without write access to its existing ancestors', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-file-instance-root-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = join(root, 'instance');
  await mkdir(instance);
  const resources = new URL(
    '../../../dist/domains/plugin/declared/agent-adapter/agent-file-resources.js',
    import.meta.url,
  );
  const profiles = new URL('../../../dist/config/native-accounts/instance-native-profile-root.js', import.meta.url);
  const result = execFileSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=*',
      `--allow-fs-write=${instance}`,
      '--input-type=module',
      '-e',
      `
      import { parse, relative } from 'node:path';
      import { ensureAgentProfileDirectory } from ${JSON.stringify(resources.href)};
      import { instanceNativeProfileRoot } from ${JSON.stringify(profiles.href)};
      const profile = instanceNativeProfileRoot(${JSON.stringify(join(root, 'login-home'))}, '.cat-cafe/profiles', 'member');
      const { root } = parse(profile);
      console.log(await ensureAgentProfileDirectory(root, relative(root, profile).split(/[/\\\\]/).join('/')));
    `,
    ],
    { encoding: 'utf8', env: { ...process.env, CAT_CAFE_DESKTOP_INSTANCE_ROOT: instance } },
  );
  assert.equal(result.trim(), join(instance, '.cat-cafe', 'profiles'));
});
