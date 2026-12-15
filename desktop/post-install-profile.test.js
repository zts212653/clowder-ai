const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const AGENT_DIRS = ['.claude', '.codex', '.gemini', '.kimi'];

function createAppSlot(appDir, marker) {
  const skills = path.join(appDir, 'cat-cafe-skills');
  fs.mkdirSync(skills, { recursive: true });
  fs.writeFileSync(path.join(skills, 'slot.txt'), marker);
  fs.writeFileSync(path.join(appDir, '.env'), 'REDIS_URL=redis://127.0.0.1:6330\n');
  for (const file of [
    'packages/api/dist/index.js',
    'node_modules/@cat-cafe/shared/dist/index.js',
    'node_modules/.runtime-lock.json',
    'node_modules/next/dist/bin/next',
  ]) {
    const target = path.join(appDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{}');
  }
  fs.mkdirSync(path.join(appDir, 'packages/web/.next'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'node_modules/zod'), { recursive: true });
  return skills;
}

function runPostInstall(appDir, profileRoot) {
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(__dirname, 'scripts/post-install-offline.ps1'),
      '-AppDir',
      appDir,
      '-UserProfileRoot',
      profileRoot,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
}

function assertClowderSkillsLink(linkPath, expectedSource) {
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, `${linkPath} should be a junction or symlink`);
  assert.equal(fs.statSync(linkPath).isDirectory(), true, `${linkPath} should resolve to a directory`);
  const target = path.resolve(fs.readlinkSync(linkPath).replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  assert.equal(path.basename(target).toLowerCase(), 'cat-cafe-skills');
  assert.equal(
    fs.realpathSync.native(target),
    fs.realpathSync.native(expectedSource),
    `${linkPath} should resolve to ${expectedSource}`,
  );
  return target;
}

function assertRealSkillsDir(skillsDir, expectedContent) {
  assert.equal(fs.lstatSync(skillsDir).isSymbolicLink(), false, `${skillsDir} must stay a real directory`);
  assert.equal(fs.lstatSync(skillsDir).isDirectory(), true, `${skillsDir} must stay a directory`);
  assert.equal(fs.readFileSync(path.join(skillsDir, 'keep.txt'), 'utf8'), expectedContent);
}

function removeSkillsLink(linkPath) {
  try {
    if (fs.lstatSync(linkPath).isSymbolicLink()) {
      spawnSync('cmd.exe', ['/c', 'rmdir', linkPath], { encoding: 'utf8', windowsHide: true });
    }
  } catch {}
}

function removeProfileLinks(profileRoot) {
  for (const agent of AGENT_DIRS) {
    removeSkillsLink(path.join(profileRoot, agent, 'skills'));
  }
}

test(
  'an isolated installer without explicit UserProfileRoot keeps hook writes out of the real client home',
  { skip: process.platform !== 'win32' },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-isolated-hooks-'));
    const instance = path.join(base, 'instance');
    const result = path.join(base, 'target.json');
    fs.mkdirSync(path.join(base, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(instance, 'home'), { recursive: true });
    fs.writeFileSync(
      path.join(base, 'desktop-instance.json'),
      JSON.stringify({ CAT_CAFE_DESKTOP_INSTANCE_ROOT: instance }),
    );
    fs.writeFileSync(
      path.join(base, 'scripts/sync-agent-hooks-offline.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify(process.argv.slice(2)));`,
    );
    try {
      const run = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          path.join(__dirname, 'scripts/post-install-offline.ps1'),
          '-AppDir',
          base,
          '-AgentHooksOnly',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(run.status, 0, run.stderr);
      const args = JSON.parse(fs.readFileSync(result, 'utf8'));
      assert.equal(fs.realpathSync.native(args[3]), fs.realpathSync.native(path.join(instance, 'home')));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'installer hook sync targets an explicit owned profile, including original-user execution',
  { skip: process.platform !== 'win32' },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-profile-'));
    const profile = path.join(base, 'profile');
    const result = path.join(base, 'target.json');
    fs.mkdirSync(path.join(base, 'scripts'), { recursive: true });
    fs.mkdirSync(profile);
    fs.writeFileSync(
      path.join(base, 'scripts/sync-agent-hooks-offline.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify(process.argv.slice(2)));`,
    );
    try {
      const run = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          path.join(__dirname, 'scripts/post-install-offline.ps1'),
          '-AppDir',
          base,
          '-AgentHooksOnly',
          '-UserProfileRoot',
          profile,
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(run.status, 0, run.stderr);
      const args = JSON.parse(fs.readFileSync(result, 'utf8'));
      assert.equal(args[0], '--project-root');
      assert.equal(args[2], '--target-root');
      assert.equal(args.length, 4);
      // Windows PowerShell expands a short 8.3 TEMP spelling to the same long path.
      const identity = (directory) => {
        const stat = fs.statSync(directory, { bigint: true });
        return { device: stat.dev, inode: stat.ino };
      };
      assert.deepEqual(identity(args[1]), identity(base));
      assert.deepEqual(identity(args[3]), identity(profile));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test('post-install verification accepts shared workspace dependencies', { skip: process.platform !== 'win32' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-shared-'));
  try {
    for (const file of [
      '.env',
      'packages/api/dist/index.js',
      'node_modules/@cat-cafe/shared/dist/index.js',
      'node_modules/.runtime-lock.json',
      'node_modules/next/dist/bin/next',
    ]) {
      const target = path.join(base, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file === '.env' ? 'REDIS_URL=redis://127.0.0.1:6330\n' : '{}');
    }
    fs.mkdirSync(path.join(base, 'packages/web/.next'), { recursive: true });
    fs.mkdirSync(path.join(base, 'node_modules/zod'), { recursive: true });
    const run = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(__dirname, 'scripts/post-install-offline.ps1'),
        '-AppDir',
        base,
        '-UserProfileRoot',
        path.join(base, 'home'),
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Clowder AI configured!/);
    assert.doesNotMatch(run.stdout, /packages\/api\/node_modules\/@cat-cafe\/shared\/dist\/index.js - missing/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test(
  'post-install rebinds Clowder skills links from v1 to v2 and is idempotent',
  { skip: process.platform !== 'win32' },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-skills-upgrade-'));
    const profile = path.join(base, 'profile');
    const v1 = path.join(base, 'app-v1');
    const v2 = path.join(base, 'app-v2');
    try {
      fs.mkdirSync(profile, { recursive: true });
      const v1Skills = createAppSlot(v1, 'v1');
      const v2Skills = createAppSlot(v2, 'v2');

      const first = runPostInstall(v1, profile);
      assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
      for (const agent of AGENT_DIRS) {
        const linkPath = path.join(profile, agent, 'skills');
        assertClowderSkillsLink(linkPath, v1Skills);
        assert.equal(fs.readFileSync(path.join(linkPath, 'slot.txt'), 'utf8'), 'v1');
      }

      const second = runPostInstall(v2, profile);
      assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
      for (const agent of AGENT_DIRS) {
        const linkPath = path.join(profile, agent, 'skills');
        assertClowderSkillsLink(linkPath, v2Skills);
        assert.equal(fs.readFileSync(path.join(linkPath, 'slot.txt'), 'utf8'), 'v2');
      }
      // Explicitly verify the v2 target for .claude\skills and that v1 content survived.
      assert.equal(
        fs.realpathSync.native(path.join(profile, '.claude', 'skills')),
        fs.realpathSync.native(path.join(v2, 'cat-cafe-skills')),
      );
      assert.equal(fs.readFileSync(path.join(v1Skills, 'slot.txt'), 'utf8'), 'v1');

      const before = AGENT_DIRS.map((agent) => fs.readlinkSync(path.join(profile, agent, 'skills')));
      const third = runPostInstall(v2, profile);
      assert.equal(third.status, 0, `${third.stdout}\n${third.stderr}`);
      const after = AGENT_DIRS.map((agent) => fs.readlinkSync(path.join(profile, agent, 'skills')));
      assert.deepEqual(after, before);
      assert.equal((third.stdout.match(/Skills link already current:/g) || []).length, 4);
      assert.doesNotMatch(third.stdout, /Skills linked:/);
      for (const agent of AGENT_DIRS) {
        assertClowderSkillsLink(path.join(profile, agent, 'skills'), v2Skills);
      }
    } finally {
      removeProfileLinks(profile);
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'post-install preserves a user-created real skills directory across v1 to v2',
  { skip: process.platform !== 'win32' },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-skills-user-dir-'));
    const profile = path.join(base, 'profile');
    const v1 = path.join(base, 'app-v1');
    const v2 = path.join(base, 'app-v2');
    try {
      fs.mkdirSync(profile, { recursive: true });
      const v1Skills = createAppSlot(v1, 'v1');
      const v2Skills = createAppSlot(v2, 'v2');
      const codexSkills = path.join(profile, '.codex', 'skills');
      fs.mkdirSync(codexSkills, { recursive: true });
      fs.writeFileSync(path.join(codexSkills, 'keep.txt'), 'user-owned');

      for (const [appDir, expectedSkills] of [
        [v1, v1Skills],
        [v2, v2Skills],
      ]) {
        const run = runPostInstall(appDir, profile);
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assertClowderSkillsLink(path.join(profile, '.claude', 'skills'), expectedSkills);
        assertClowderSkillsLink(path.join(profile, '.gemini', 'skills'), expectedSkills);
        assertClowderSkillsLink(path.join(profile, '.kimi', 'skills'), expectedSkills);
        assertRealSkillsDir(codexSkills, 'user-owned');
      }
      assert.equal(fs.existsSync(path.join(codexSkills, 'slot.txt')), false);
    } finally {
      removeProfileLinks(profile);
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'post-install repairs a broken Clowder link and leaves foreign links and files untouched',
  { skip: process.platform !== 'win32' },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-skills-broken-'));
    const profile = path.join(base, 'profile');
    const oldSlot = path.join(base, 'old-slot');
    const v2 = path.join(base, 'app-v2');
    const foreignSkills = path.join(base, 'foreign-skills');
    try {
      fs.mkdirSync(profile, { recursive: true });
      fs.mkdirSync(foreignSkills, { recursive: true });
      fs.writeFileSync(path.join(foreignSkills, 'foreign.txt'), 'foreign-owned');
      fs.mkdirSync(path.join(profile, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(profile, '.gemini'), { recursive: true });
      fs.mkdirSync(path.join(profile, '.kimi'), { recursive: true });
      fs.writeFileSync(path.join(profile, '.kimi', 'skills'), 'user-file');

      const oldSkills = createAppSlot(oldSlot, 'old');
      const v2Skills = createAppSlot(v2, 'v2');
      const brokenLink = path.join(profile, '.claude', 'skills');
      const foreignLink = path.join(profile, '.gemini', 'skills');
      for (const [linkPath, target] of [
        [brokenLink, oldSkills],
        [foreignLink, foreignSkills],
      ]) {
        const made = spawnSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, target], {
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(made.status, 0, made.stderr);
      }
      fs.rmSync(oldSlot, { recursive: true, force: true });

      const run = runPostInstall(v2, profile);
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
      assertClowderSkillsLink(brokenLink, v2Skills);
      assertClowderSkillsLink(path.join(profile, '.codex', 'skills'), v2Skills);

      // A link whose leaf is not cat-cafe-skills belongs to someone else.
      assert.equal(fs.lstatSync(foreignLink).isSymbolicLink(), true);
      assert.equal(fs.realpathSync.native(foreignLink), fs.realpathSync.native(foreignSkills));
      assert.equal(fs.readFileSync(path.join(foreignLink, 'foreign.txt'), 'utf8'), 'foreign-owned');

      // A regular file named skills is not a Clowder link either.
      assert.equal(fs.lstatSync(path.join(profile, '.kimi', 'skills')).isFile(), true);
      assert.equal(fs.readFileSync(path.join(profile, '.kimi', 'skills'), 'utf8'), 'user-file');
    } finally {
      removeProfileLinks(profile);
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);
