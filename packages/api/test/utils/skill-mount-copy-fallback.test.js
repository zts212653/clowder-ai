import assert from 'node:assert/strict';
import fs, { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyMountPath } from '../../dist/skills/skill-sync-engine.js';
import {
  createSkillSymlink,
  ensureSharedSkillRefsMount,
  inspectSkillSymlink,
  isManagedSkillCopy,
  MANAGED_SKILL_COPY_MARKER,
  removeManagedSkillMount,
  removeSharedSkillRefsMount,
  SHARED_SKILL_REFS_ALIAS,
} from '../../dist/utils/skill-mount.js';

test('a denied symlink and junction publication falls back to a managed directory copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-copy-fallback-'));
  const skillsSource = join(root, 'cat-cafe-skills');
  const source = join(skillsSource, 'paas');
  const mountDir = join(root, '.claude', 'skills');
  const linkPath = join(mountDir, 'paas');
  const denied = async () => {
    throw Object.assign(new Error('fs.symlink API requires full fs.read and fs.write permissions.'), {
      code: 'ERR_ACCESS_DENIED',
    });
  };
  try {
    await mkdir(source, { recursive: true });
    await mkdir(mountDir, { recursive: true });
    await writeFile(join(source, 'SKILL.md'), '# PaaS\n', 'utf8');

    await createSkillSymlink(source, linkPath, denied);

    const info = await lstat(linkPath);
    assert.equal(info.isSymbolicLink(), false);
    assert.equal(info.isDirectory(), true);
    assert.equal(await readFile(join(linkPath, 'SKILL.md'), 'utf8'), '# PaaS\n');
    const marker = JSON.parse(await readFile(join(linkPath, MANAGED_SKILL_COPY_MARKER), 'utf8'));
    assert.equal(marker.version, 1);
    assert.equal(marker.source, source);
    assert.equal(await isManagedSkillCopy(linkPath, source), true);
    assert.equal(await classifyMountPath(linkPath, skillsSource, 'paas'), 'managed');
    assert.equal((await inspectSkillSymlink(linkPath, source)).state, 'correct');

    await removeManagedSkillMount(linkPath);
    await assert.rejects(lstat(linkPath), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'a Windows junction reported as a directory survives restart and unmounts without touching its source',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'skill-junction-'));
    const source = join(root, 'source');
    const mount = join(root, 'mount');
    const skill = join(source, 'sample');
    const refs = join(source, 'refs');
    const link = join(mount, 'sample');
    const alias = join(mount, SHARED_SKILL_REFS_ALIAS);
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(skill, { recursive: true });
    await mkdir(refs);
    await mkdir(mount);
    await writeFile(join(skill, 'SKILL.md'), '# Sample');
    await writeFile(join(refs, 'rules.md'), 'Rules');
    await symlink(skill, link, 'junction');
    await symlink(refs, alias, 'junction');
    // Some Windows junctions look like directories to lstat, but remain links in the parent listing.
    const nativeLstat = fs.lstat;
    t.mock.method(fs, 'lstat', (path) => (path === link || path === alias ? fs.stat(path) : nativeLstat(path)));
    syncBuiltinESMExports();
    assert.equal(await classifyMountPath(link, source, 'sample'), 'managed');
    assert.equal((await inspectSkillSymlink(link, skill)).state, 'correct');
    assert.equal(await ensureSharedSkillRefsMount(mount, source), 'existing');
    assert.equal(await classifyMountPath(link, source, 'refs'), 'conflict');
    assert.equal(await removeSharedSkillRefsMount(mount, root), false);
    assert.equal(await removeSharedSkillRefsMount(mount, source), true);
    await removeManagedSkillMount(link);
    await assert.rejects(lstat(link), { code: 'ENOENT' });
    await assert.rejects(lstat(alias), { code: 'ENOENT' });
    assert.equal(await readFile(join(skill, 'SKILL.md'), 'utf8'), '# Sample');
    assert.equal(await readFile(join(refs, 'rules.md'), 'utf8'), 'Rules');
  },
);
