import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyMountPath } from '../../dist/skills/skill-sync-engine.js';
import {
  createSkillSymlink,
  inspectSkillSymlink,
  isManagedSkillCopy,
  MANAGED_SKILL_COPY_MARKER,
  removeManagedSkillMount,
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
