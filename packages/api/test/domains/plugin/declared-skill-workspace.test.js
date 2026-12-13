import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readCapabilitiesConfig,
  writeCapabilitiesConfig,
} from '../../../dist/config/capabilities/capability-orchestrator.js';
import {
  activateDeclaredSkills,
  removeDeclaredSkills,
} from '../../../dist/domains/plugin/declared/declared-static-resources.js';

async function workspace(t, persistCapabilities = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'declared-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, 'owner');
  const work = persistCapabilities ? projectRoot : join(root, 'work');
  const rootDir = join(root, 'package');
  const pluginId = 'test.workspace-guide';
  const manifest = { contributions: [{ type: 'skill', path: 'skills/guide' }] };
  const source = join(rootDir, 'skills/guide');
  await mkdir(projectRoot);
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'SKILL.md'), '# Guide');
  const host = {
    projectRoot,
    skillWorkspace: { root: work, mounted: new Map() },
    persistCapabilities,
    resourcesRoot: join(root, 'materialized'),
    packages: {
      resolveInstalledPackage: async () => ({
        rootDir,
        manifest,
        verifyIntegrity: async () => {},
        release: async () => {},
      }),
    },
  };
  return {
    projectRoot,
    work,
    pluginId,
    source,
    activate: (hash = 'a') =>
      activateDeclaredSkills(
        { packageRecord: { pluginId, packageDigest: `sha256:${hash.repeat(64)}`, manifest } },
        host,
      ),
    remove: () => removeDeclaredSkills(pluginId, host),
  };
}

for (const persist of [false, true]) {
  test(`declared skills follow the shared agent workspace through update and removal (persist=${persist})`, async (t) => {
    const f = await workspace(t, persist);
    const file = join(f.work, '.agents/skills/guide/SKILL.md');
    await f.activate();
    assert.equal(await readFile(file, 'utf8'), '# Guide');
    assert.equal(await readFile(join(f.work, '.codex/skills/guide/SKILL.md'), 'utf8'), '# Guide');
    if (!persist) {
      assert.equal(await readCapabilitiesConfig(f.projectRoot), null);
      await assert.rejects(readFile(join(f.projectRoot, '.agents/skills/guide/SKILL.md')), { code: 'ENOENT' });
    }
    await writeFile(join(f.source, 'SKILL.md'), '# Updated');
    await f.activate('b');
    assert.equal(await readFile(file, 'utf8'), '# Updated');
    await f.remove();
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });
}

for (const persist of [false, true]) {
  test(`explicit project rules, mount choices and disabled skills stay authoritative (persist=${persist})`, async (t) => {
    const f = await workspace(t, persist);
    const file = join(f.work, '.agents/skills/guide/SKILL.md');
    const entry = { type: 'skill', pluginId: f.pluginId, id: 'guide', source: 'cat-cafe', enabled: true };
    for (const policy of [
      { capabilities: [{ ...entry, mountPaths: ['codex'] }] },
      { capabilities: [{ ...entry, mountPaths: [] }] },
      { capabilities: [{ ...entry, enabled: false }] },
      { capabilities: [], mountRules: [{ name: 'agents', path: '.agents/skills', enabled: false }] },
      { capabilities: [], defaultMountRules: [{ name: 'agent-tools', path: 'custom/skills', enabled: true }] },
    ]) {
      await writeCapabilitiesConfig(f.projectRoot, { version: 2, ...policy });
      await f.activate();
      await assert.rejects(readFile(file), { code: 'ENOENT' });
      if (policy.defaultMountRules) {
        assert.equal(await readFile(join(f.work, 'custom/skills/guide/SKILL.md'), 'utf8'), '# Guide');
      }
      await f.remove();
    }
    await assert.rejects(readFile(join(f.work, 'custom/skills/guide/SKILL.md')), { code: 'ENOENT' });
  });
}

for (const persist of [false, true]) {
  test(`disabling a published skill withdraws its mounts (persist=${persist})`, async (t) => {
    const f = await workspace(t, persist);
    await f.activate();
    const current = await readCapabilitiesConfig(f.projectRoot);
    const entry = current?.capabilities[0] ?? { type: 'skill', pluginId: f.pluginId, id: 'guide', source: 'cat-cafe' };
    await writeCapabilitiesConfig(f.projectRoot, {
      version: 2,
      capabilities: [{ ...entry, enabled: false, globalEnabled: false }],
    });
    await f.activate();
    for (const dir of ['.agents', '.codex']) {
      await assert.rejects(readFile(join(f.work, dir, 'skills/guide/SKILL.md')), { code: 'ENOENT' });
    }
    assert.equal((await readCapabilitiesConfig(f.projectRoot)).capabilities[0].globalEnabled, false);
  });

  test(`refresh withdraws the shared mount after switching to explicit rules (persist=${persist})`, async (t) => {
    const f = await workspace(t, persist);
    const file = join(f.work, '.agents/skills/guide/SKILL.md');
    await f.activate();
    assert.equal(await readFile(file, 'utf8'), '# Guide');
    const current = await readCapabilitiesConfig(f.projectRoot);
    await writeCapabilitiesConfig(f.projectRoot, {
      version: 2,
      capabilities: current?.capabilities ?? [],
      mountRules: [{ name: 'agents', path: '.agents/skills', enabled: false }],
    });
    await f.activate();
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });
}

test('an existing workspace guide is never replaced or removed', async (t) => {
  const f = await workspace(t);
  const dir = join(f.work, '.agents/skills/guide');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(file, '# User guide');
  await f.activate();
  assert.equal(await readFile(file, 'utf8'), '# User guide');
  await f.remove();
  assert.equal(await readFile(file, 'utf8'), '# User guide');
});
