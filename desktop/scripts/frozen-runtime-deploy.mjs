import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleDesktopApi } from './bundle-desktop-api.mjs';
import { bundleRuntimePackages } from './bundle-runtime-packages.mjs';
import { exportFrozenRuntime } from './frozen-runtime-export.mjs';
import { readFrozenRuntimeInputs } from './frozen-runtime-inputs.mjs';
import { pruneFrozenRuntimeRedundancy } from './frozen-runtime-prune.mjs';
import { profileDesktopStartup } from './profile-desktop-startup.mjs';
import { rebuildFrozenDependencies } from './rebuild-frozen-dependencies.mjs';

const args = process.argv.slice(2);
const source = path.resolve(args[0] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const out = path.resolve(args[1] ?? path.join(source, 'bundled/deploy'));
const packages = args.slice(2).length ? args.slice(2) : ['api', 'web', 'mcp-server'];
if (packages.some((name) => !/^[a-z][a-z0-9-]*$/.test(name))) throw new Error('Invalid runtime package');
if (fs.existsSync(out)) throw new Error('Use a new packaging output, preserving previous artifacts');
fs.mkdirSync(path.dirname(out), { recursive: true });
const workspace = fs.mkdtempSync(path.join(path.dirname(out), '.frozen-workspace-'));
try {
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', 'tsconfig.base.json'])
    fs.copyFileSync(path.join(source, name), path.join(workspace, name));
  // Only tracked source inputs and explicitly built dist outputs enter the artifact.
  const tracked = await readFrozenRuntimeInputs(source);
  for (const relative of tracked) {
    const from = path.resolve(source, relative),
      target = path.resolve(workspace, relative);
    if (!from.startsWith(source + path.sep) || !target.startsWith(workspace + path.sep))
      throw new Error('Input path escape');
    if (fs.lstatSync(from).isSymbolicLink()) throw new Error(`Linked source input: ${relative}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(from, target);
  }
  for (const name of fs.readdirSync(path.join(source, 'packages'))) {
    const dist = path.join(source, 'packages', name, 'dist');
    if (fs.existsSync(dist)) fs.cpSync(dist, path.join(workspace, 'packages', name, 'dist'), { recursive: true });
  }
  const command = os.platform() === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const run = (arguments_) =>
    spawnSync(command, arguments_, {
      cwd: workspace,
      stdio: 'inherit',
      shell: os.platform() === 'win32',
      env: { ...process.env, CI: '1', CAT_CAFE_SKIP_NODE_RUNTIME_GUARD: '1' },
    });
  // Workspace prepare hooks need dev compilers; compiled workspace artifacts are supplied by the build.
  // Dependency install hooks (native ABI) run without rerunning workspace prepare.
  const result = run(['install', '--prod', '--frozen-lockfile', '--config.node-linker=hoisted', '--ignore-scripts']);
  if (result.status !== 0)
    throw new Error(`Frozen production install failed (${result.status}): ${result.error ?? ''}`);
  await rebuildFrozenDependencies(workspace);
  const receipt = exportFrozenRuntime(workspace, out, packages, path.join(source, 'pnpm-lock.yaml'), {
    sharedDependencies: os.platform() === 'win32',
    builtWebSource: packages.includes('web') ? path.join(source, 'packages/web') : undefined,
    pruneWebBuildDependencies: os.platform() === 'win32' && packages.includes('web'),
    expectedWebBuildCommit:
      os.platform() === 'win32' && packages.includes('web')
        ? (process.env.CAT_CAFE_BUILD_COMMIT ??
          execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim())
        : undefined,
  });
  // Packaging redundancy removal happens here, before startup profiling, so the
  // installer archive and the portable zip share one file set. Only the shared
  // Windows export layout has `dependencies/`; other layouts must not enter it.
  if (os.platform() === 'win32' && fs.existsSync(path.join(out, 'dependencies'))) {
    receipt.frozenPrune = pruneFrozenRuntimeRedundancy(path.join(out, 'dependencies'), {
      swc: process.env.CAT_CAFE_PRUNE_SWC === '1',
      platform: process.env.CAT_CAFE_PRUNE_PLATFORM === '1',
      maps: process.env.CAT_CAFE_PRUNE_MAPS === '1',
    });
  }
  if (os.platform() === 'win32' && packages.includes('api')) {
    receipt.runtimePackages = await bundleRuntimePackages(out);
    receipt.desktopApi = await bundleDesktopApi(path.join(out, 'api'), { includeWindowsJobInterop: true });
    if (!receipt.desktopApi.agentHooks) throw new Error('Frozen API requires its dedicated installer hooks bundle');
    receipt.startupReadAhead = await profileDesktopStartup(source, out);
  }
  // The workspace only staged this export: exportFrozenRuntime materializes every
  // runtime file into `out` through fs.copyFileSync, so nothing in `out` links back
  // to it. Retaining it would add roughly 1.4 GB to every build on the machine.
  let workspacePruned = false;
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
    workspacePruned = true;
  } catch {
    // A native build artifact still held open must not fail packaging; the
    // receipt records the path so the leftover can be reclaimed later.
  }
  receipt.workspacePruned = workspacePruned;
  fs.writeFileSync(path.join(out, 'frozen-install.json'), JSON.stringify({ ...receipt, workspace }, null, 2));
  console.log(JSON.stringify({ out, ...receipt }));
} catch (error) {
  // A failed export keeps its staging tree: it holds the installed dependency
  // layout that reproduces the failure, and this message is the only pointer to it.
  if (error instanceof Error) error.message += `\nFrozen workspace retained for inspection: ${workspace}`;
  throw error;
}
