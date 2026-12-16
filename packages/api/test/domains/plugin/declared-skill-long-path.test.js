import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pluginResourceRoot } from '../../../dist/domains/plugin/declared/declared-resource-paths.js';
import { activateDeclaredSkills } from '../../../dist/domains/plugin/declared/declared-static-resources.js';
import { packageDirectoryName } from '../../../dist/domains/plugin/external-runtime/filesystem-package-locator.js';

test(
  'materializes a declared skill under a deep Windows resources path',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-skill-'));
    try {
      const packageRoot = join(root, 'package');
      const skillPath = 'skills/sample-skill';
      const markdown = '# Sample skill\n';
      await mkdir(join(packageRoot, skillPath), { recursive: true });
      await writeFile(join(packageRoot, skillPath, 'SKILL.md'), markdown);
      const pluginId = 'test.sample-skill';
      const packageDigest = `sha256:${'1'.repeat(64)}`;
      const manifest = { contributions: [{ type: 'skill', path: skillPath }] };
      const host = {
        projectRoot: root,
        resourcesRoot: join(root, 'isolated-'.repeat(12), 'state-'.repeat(12)),
        persistCapabilities: false,
        packages: {
          resolveInstalledPackage: async () => ({
            rootDir: packageRoot,
            manifest,
            verifyIntegrity: async () => {},
            release: async () => {},
          }),
        },
      };
      const pluginRoot = pluginResourceRoot(host, pluginId);
      assert.ok(pluginRoot.length > 247);
      await activateDeclaredSkills({ packageRecord: { pluginId, packageDigest, manifest } }, host);
      const stableDirectory = packageDirectoryName(packageDigest);
      assert.equal(await readFile(join(pluginRoot, stableDirectory, skillPath, 'SKILL.md'), 'utf8'), markdown);
      assert.deepEqual(await readdir(pluginRoot), [stableDirectory]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
