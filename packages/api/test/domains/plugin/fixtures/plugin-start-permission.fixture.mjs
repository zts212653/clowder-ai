// Run only inside the Node permission fence by plugin-start-restricted-permission.test.js.
// Reproduces the real failure mode: a builtin plugin declares a skill, so activation tries to
// publish provider symlinks. `fs.symlink` requires full fs.write under Node's permission model,
// which the narrow fence deliberately withholds. Publication must degrade to a reported warning
// instead of rejecting plugin activation.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const run = process.env.PERMISSION_RUN;
const dist = process.env.API_DIST;
if (!run || !dist) throw new Error('PERMISSION_RUN and API_DIST are required');

const { activateDeclaredSkills } = await import(
  pathToFileURL(join(dist, 'domains/plugin/declared/declared-static-resources.js')).href
);

const pluginId = 'dev.clowder.permission-skill-fixture';
const packageDigest = 'sha512-permission-fixture';
const packageRoot = join(run, 'tmp/plugin-package');
const projectRoot = join(run, 'state/project');
await mkdir(join(packageRoot, 'skills/persistent-skill'), { recursive: true });
await mkdir(projectRoot, { recursive: true });
await writeFile(join(packageRoot, 'skills/persistent-skill/SKILL.md'), '# Persistent Skill\n');
const manifest = {
  pluginId,
  version: '1.0.0',
  contractVersion: '0.1.0',
  name: 'Permission Skill Fixture',
  contributions: [{ type: 'skill', id: 'declared-skill-id', path: 'skills/persistent-skill' }],
  features: [
    {
      id: 'main',
      name: 'Main',
      resources: [],
      contributions: [{ type: 'skill', id: 'declared-skill-id' }],
      capabilities: [],
    },
  ],
  runtime: { transport: 'builtin', entrypoint: 'dist/plugin.js' },
};

const failures = [];
const host = {
  projectRoot,
  persistCapabilities: true,
  packages: {
    resolveInstalledPackage: async () => ({
      rootDir: packageRoot,
      manifest,
      verifyIntegrity: async () => {},
      release: async () => {},
    }),
  },
  configuration: {},
  onSkillPublicationFailure: (reportedPluginId, error) => failures.push({ reportedPluginId, error }),
};
const admission = {
  instance: { pluginId, pluginInstanceId: 'pi_permission_fixture', packageDigest, lifecycleState: 'installed' },
  packageRecord: { pluginId, packageDigest, packageState: 'installed', manifest },
};

try {
  await activateDeclaredSkills(admission, host);
  if (failures.length !== 1 || failures[0].reportedPluginId !== pluginId) {
    throw new Error(`expected one reported publication failure, got ${failures.length}`);
  }
  const { error } = failures[0];
  if (error?.code !== 'ERR_ACCESS_DENIED') {
    throw new Error(`expected the real ERR_ACCESS_DENIED cause, got ${error?.code ?? String(error)}`);
  }
  // The fixed Node permission text names the denied API; a bare code loses that.
  if (!/requires full fs\.read and fs\.write permissions/u.test(error.message ?? '')) {
    throw new Error(`expected the Node permission message, got ${JSON.stringify(error.message)}`);
  }
  await new Promise((resolve, reject) =>
    process.stdout.write(`SKILL_ACTIVATION_DEGRADED_OK ${error.code}\n`, (writeError) =>
      writeError ? reject(writeError) : resolve(),
    ),
  );
  process.exit(0);
} catch (error) {
  console.error('SKILL_ACTIVATION_FAILED', error?.stack ?? error);
  process.exit(1);
}
