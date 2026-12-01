const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const fixture = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  // The platform-specific marker/SID boundary has its own native coverage.
  // Supply its validated result; exercise the real environment builder/spawn.
  require('../runtime-config').resolveDesktopRuntime = () => ({
    instanceRoot: fixture.mode === 'isolated' ? fixture.profile : null,
    dataRoot: ['install', 'external'].includes(fixture.mode) ? fixture.profile : undefined,
    useInstallDataRoot: fixture.mode === 'install',
    frontendPort: 5158,
    apiPort: 3158,
    redisPort: 6367,
  });
  const ServiceManager = require('../service-manager');
  const manager = new ServiceManager(fixture.root, { frontendPort: 5158, apiPort: 3158, redisPort: 6367 });
  // Memory consent is validated separately; this probe covers its child env.
  manager.memoryMode = fixture.memoryMode === true;
  const business = manager._getUserDataDir();
  const project = path.join(business, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), 'packages: []\n');
  const apiDist = path.join(fixture.root, 'packages', 'api', 'dist');
  const moduleUrl = (file) => JSON.stringify(pathToFileURL(path.join(apiDist, file)).href);
  const probe = fixture.clientsOnly
    ? `
    import { writeFileSync } from 'node:fs';
    const names = ${JSON.stringify(fixture.clientKeys)}.map((key) => key.toUpperCase());
    writeFileSync(${JSON.stringify(fixture.capture)}, JSON.stringify({
      pid: process.pid,
      clients: Object.fromEntries(Object.entries(process.env).filter(([key]) => names.includes(key.toUpperCase()))),
      redisUrls: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'REDIS_URL')),
      memoryStore: process.env.MEMORY_STORE,
      invocationRegistry: process.env.CAT_CAFE_INVOCATION_REGISTRY,
    }));
  `
    : `
    import { existsSync, writeFileSync } from 'node:fs';
    import { resolveApiDatabasePaths, resolveMemoryStoragePaths } from ${moduleUrl('utils/memory-paths.js')};
    import { resolveMemoryRepoPaths } from ${moduleUrl('utils/memory-root.js')};
    import { resolveDocumentListenStatePath } from ${moduleUrl('domains/cats/services/tts/document-listen-paths.js')};
    import { resolveSignalPaths } from ${moduleUrl('domains/signals/config/signal-paths.js')};
    import { ensureSignalWorkspace } from ${moduleUrl('domains/signals/config/sources-loader.js')};
    const stateKeys = ${JSON.stringify(fixture.stateKeys)};
    const stateOverrides = Object.fromEntries(Object.entries(process.env).filter(([key]) => stateKeys.includes(key.toUpperCase())));
    const modeledWindowsCase = ${JSON.stringify(fixture.envCase)} === 'mixed' && process.platform !== 'win32';
    if (modeledWindowsCase) {
      // Keep the real child snapshot; model only Node's Windows resolver lookup.
      const folded = {};
      for (const key of Object.keys(process.env).sort()) {
        if (!Object.hasOwn(folded, key.toUpperCase())) folded[key.toUpperCase()] = process.env[key];
      }
      Object.assign(process.env, folded);
    }
    const { repoRoot, docsRoot } = resolveMemoryRepoPaths(process.cwd());
    const api = resolveApiDatabasePaths(repoRoot);
    const memory = resolveMemoryStoragePaths({ sqlitePath: api.evidence, dataDir: process.env.CAT_CAFE_DATA_DIR });
    const signals = resolveSignalPaths();
    await ensureSignalWorkspace(signals);
    writeFileSync(${JSON.stringify(fixture.capture)}, JSON.stringify({
      pid: process.pid, business: ${JSON.stringify(business)}, repoRoot, docsRoot,
      paths: { ...api, global: memory.globalPath, event: memory.eventPath, listen: resolveDocumentListenStatePath() },
      signals: { root: signals.rootDir, sourcesFile: signals.sourcesFile, written: existsSync(signals.sourcesFile) },
      stateOverrides, modeledWindowsCase,
      annotationOverride: process.env.ANNOTATION_DATA_DIR ?? null,
      codexHome: process.env.CODEX_HOME,
      opencodeDb: process.env.OPENCODE_DB ?? null,
      providerOption: process.env.OPENAI_API_KEY ?? null,
    }));
  `;
  manager._startProcess('api', process.execPath, ['--input-type=module', '-e', probe], {
    cwd: project,
    envOverrides: manager._buildApiEnv(business),
  });
  const child = manager.procs.api;
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  if (code !== 0) throw new Error(`API path probe exited ${code}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
