import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { materializeAgyNativeSkills } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-skills.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native-skills-'));
  const profileHome = join(root, 'profile'),
    workspace = join(root, 'workspace'),
    userHome = join(root, 'user');
  for (const dir of [profileHome, workspace, userHome]) mkdirSync(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = (home, name, text) => {
    const path = join(home, '.gemini/skills', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), text);
    return path;
  };
  return {
    root,
    profileHome,
    workspace,
    userHome,
    skill,
    materialize: () => materializeAgyNativeSkills({ profileHome, workspace, userHome, runtimeRoot: process.cwd() }),
    mounted: (name) => join(profileHome, '.gemini/antigravity-cli/skills', name),
  };
}

test('reopening a configured profile reuses the published skills pointers', async (t) => {
  const f = fixture(t);
  f.skill(f.workspace, 'example', 'available across restarts');
  await f.materialize();
  const config = join(f.profileHome, '.gemini/config');
  const legacy = join(f.profileHome, '.gemini/antigravity-cli');
  const target = readlinkSync(join(config, 'skills'));
  const alias = readlinkSync(join(legacy, 'skills'));
  await f.materialize();
  assert.equal(readlinkSync(join(config, 'skills')), target);
  assert.equal(readlinkSync(join(legacy, 'skills')), alias);
  assert.equal(
    [...readdirSync(config), ...readdirSync(legacy)].some((name) => name.includes('skills-pointer')),
    false,
  );
  assert.equal(readFileSync(join(f.mounted('example'), 'SKILL.md'), 'utf8'), 'available across restarts');
});

test('Native sees canonical project and opted-in user skills; project wins and later disable removes its view', async (t) => {
  const f = fixture(t);
  f.skill(f.userHome, 'shared', 'user');
  const project = f.skill(f.workspace, 'shared', 'project');
  f.skill(f.userHome, 'global-only', 'global');
  await f.materialize();
  const config = join(f.profileHome, '.gemini/config');
  const pointer = join(config, 'skills');
  const previous = realpathSync(pointer);
  assert.equal(realpathSync(f.mounted('shared')), realpathSync(project));
  assert.equal(readFileSync(join(f.mounted('global-only'), 'SKILL.md'), 'utf8'), 'global');
  mkdirSync(join(f.workspace, '.cat-cafe'), { recursive: true });
  writeFileSync(
    join(f.workspace, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: [],
      mountRules: [{ name: 'gemini', path: '.gemini/skills', enabled: false }],
    }),
  );
  await f.materialize();
  assert.notEqual(realpathSync(pointer), previous);
  assert.equal(readFileSync(join(previous, 'shared', 'SKILL.md'), 'utf8'), 'project');
  assert.equal(
    readdirSync(config).some((name) => name.includes('skills-pointer')),
    false,
  );
  assert.equal(existsSync(f.mounted('shared')), false);
  assert.equal(existsSync(f.mounted('global-only')), false);
  assert.equal(readFileSync(join(project, 'SKILL.md'), 'utf8'), 'project', 'source is never changed');
});

test(
  'Windows restores the previous skill view and removes the unpublished pointer on a failed swap',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const f = fixture(t);
    f.skill(f.workspace, 'original', 'still readable');
    await f.materialize();
    const config = join(f.profileHome, '.gemini/config');
    const pointer = join(config, 'skills');
    const previous = readlinkSync(pointer);
    f.skill(f.workspace, 'added', 'visible on retry');
    const originalRename = renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === pointer && !from.endsWith('-previous')) throw new Error('fixture publish failure');
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.materialize(), /fixture publish failure/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readlinkSync(pointer), previous);
    assert.equal(readFileSync(join(f.mounted('original'), 'SKILL.md'), 'utf8'), 'still readable');
    assert.equal(
      readdirSync(config).some((name) => name.includes('skills-pointer')),
      false,
    );
    await f.materialize();
    assert.equal(readFileSync(join(f.mounted('added'), 'SKILL.md'), 'utf8'), 'visible on retry');
  },
);

test(
  'Windows keeps the new skill view available when an obsolete pointer cannot be removed',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const f = fixture(t);
    f.skill(f.workspace, 'original', 'original');
    await f.materialize();
    f.skill(f.workspace, 'added', 'published');
    const originalRemove = rmSync;
    t.mock.method(fs, 'rmSync', (path, options) => {
      if (path.endsWith('-previous')) throw new Error('fixture cleanup failure');
      return originalRemove(path, options);
    });
    syncBuiltinESMExports();
    try {
      await f.materialize();
      assert.equal(readFileSync(join(f.mounted('added'), 'SKILL.md'), 'utf8'), 'published');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

test('Native refuses modified profile skill links and preserves unrelated user files', async (t) => {
  const f = fixture(t);
  f.skill(f.workspace, 'example', 'canonical');
  await f.materialize();
  rmSync(f.mounted('example'));
  symlinkSync(f.root, f.mounted('example'));
  await assert.rejects(f.materialize(), /changed outside|conflict|unexpected/i);
  assert.equal(realpathSync(f.mounted('example')), realpathSync(f.root));
});

test('an API crash while publishing skills can be recovered without operator file repair', async (t) => {
  const f = fixture(t);
  f.skill(f.workspace, 'example', 'canonical after restart');
  const moduleUrl = new URL(
    '../dist/domains/cats/services/agents/providers/agy-native/agy-native-skills.js',
    import.meta.url,
  ).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const createLink = fs.symlinkSync;
    fs.symlinkSync = (...args) => { createLink(...args); process.exit(73); };
    syncBuiltinESMExports();
    const { materializeAgyNativeSkills } = await import(process.argv[1]);
    await materializeAgyNativeSkills(JSON.parse(process.argv[2]));
  `,
      moduleUrl,
      JSON.stringify({
        profileHome: f.profileHome,
        workspace: f.workspace,
        userHome: f.userHome,
        runtimeRoot: process.cwd(),
      }),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 73, child.stderr);
  await f.materialize();
  assert.equal(readFileSync(join(f.mounted('example'), 'SKILL.md'), 'utf8'), 'canonical after restart');
});
